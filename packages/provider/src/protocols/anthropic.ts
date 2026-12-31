import type { AnthropicPromptCacheTtl, GenerateInput, GenerateResult, Json, Message, ToolCall } from '../types';
import { inputError, parseArguments, responseError, responseFailed } from './shared';
import type { Protocol } from './shared';
import type { AnthropicMessageRequest, AnthropicMessageBlock, AnthropicToolResultBlock } from './official-types';

function messagesForAnthropic(messages: Message[]): AnthropicMessageRequest['messages'] {
  const result: AnthropicMessageRequest['messages'] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'developer') return inputError();
    const role = message.role === 'tool' ? 'user' : message.role;
    const blocks: AnthropicMessageBlock[] = message.role === 'tool'
      ? [{
        type: 'tool_result',
        tool_use_id: message.toolCallId,
        content: typeof message.content === 'string'
          ? message.content
          : message.content.map((part): AnthropicToolResultBlock => part.type === 'text'
            ? { type: 'text', text: part.text }
            : { type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } }),
      }]
      : message.role === 'assistant' && message.continuation
        ? message.continuation.content as unknown as AnthropicMessageBlock[]
      : message.role === 'assistant'
        ? [...(message.content ? [{ type: 'text' as const, text: message.content }] : []), ...(message.toolCalls ?? []).map((call) => ({ type: 'tool_use' as const, id: call.id, name: call.name, input: call.arguments }))]
        : typeof message.content === 'string'
          ? [{ type: 'text', text: message.content }]
          : message.content.map((part): AnthropicMessageBlock => part.type === 'text'
            ? { type: 'text', text: part.text }
            : { type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } });
    const previous = result.at(-1);
    if (previous?.role === role) previous.content.push(...blocks);
    else result.push({ role, content: blocks });
  }
  return result;
}

function encode(modelId: string, input: GenerateInput, defaultMaxOutputTokens?: number): Record<string, unknown> {
  const max = input.maxOutputTokens ?? defaultMaxOutputTokens;
  if (!max) inputError();
  const tools = input.tools?.length ? input.tools : undefined;
  return {
    model: modelId, messages: messagesForAnthropic(input.messages), max_tokens: max,
    ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
    ...(input.messages.some((message) => message.role === 'system') ? { system: input.messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n') } : {}),
    ...(tools ? { tools: tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema })) } : {}),
  } satisfies AnthropicMessageRequest;
}

export const ANTHROPIC_EXTENDED_CACHE_TTL_BETA = 'extended-cache-ttl-2025-04-11';

function cacheControl(ttl?: AnthropicPromptCacheTtl): { type: 'ephemeral'; ttl?: '1h' } {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
}

/**
 * Injects up to 4 Anthropic prompt-cache breakpoints:
 * 1) system prompt, 2) final tool definition, 3) final eligible block of the
 * penultimate user/tool_result turn, and 4) final eligible block of the latest
 * user/tool_result turn. Marking both penultimate and latest user turns ensures
 * rolling prefix hits even on gateways without Anthropic's 20-block lookback
 * and across large parallel tool batches.
 */
export function applyAnthropicPromptCaching(body: Record<string, unknown>, ttl?: AnthropicPromptCacheTtl): void {
  if (typeof body.system === 'string' && body.system.length > 0) {
    body.system = [{ type: 'text', text: body.system, cache_control: cacheControl(ttl) }];
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const lastTool = body.tools[body.tools.length - 1];
    if (lastTool && typeof lastTool === 'object') {
      (lastTool as Record<string, unknown>).cache_control = cacheControl(ttl);
    }
  }
  if (Array.isArray(body.messages)) {
    let placed = 0;
    for (let i = body.messages.length - 1; i >= 0 && placed < 2; i--) {
      const msg = body.messages[i] as { role?: string; content?: unknown[] } | undefined;
      if (msg?.role !== 'user' || !Array.isArray(msg.content) || msg.content.length === 0) continue;
      for (let j = msg.content.length - 1; j >= 0; j--) {
        const block = msg.content[j];
        if (block && typeof block === 'object') {
          const type = (block as { type?: unknown }).type;
          if (type === 'text' || type === 'image' || type === 'tool_result') {
            (block as Record<string, unknown>).cache_control = cacheControl(ttl);
            placed++;
            break;
          }
        }
      }
    }
  }
}

function decode(data: unknown): GenerateResult {
  const payload = data as {
    error?: unknown;
    content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: unknown }>;
    stop_reason?: string | null;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
  };
  if (!payload || typeof payload !== 'object') return responseError();
  if (payload.error) return responseFailed();
  if (!Array.isArray(payload.content) || (payload.stop_reason != null && typeof payload.stop_reason !== 'string')) return responseError();
  const reason = payload.stop_reason ?? null;
  const incomplete = reason === 'max_tokens' || reason === 'model_context_window_exceeded' || reason === 'pause_turn';
  const text: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const block of payload.content) {
    if (block.type === 'text' && typeof block.text === 'string') text.push(block.text);
    if (block.type === 'tool_use' && reason === 'tool_use') {
      if (typeof block.id !== 'string' || !block.id.trim() || typeof block.name !== 'string' || !block.name.trim()) return responseError();
      toolCalls.push({ id: block.id, name: block.name, arguments: parseArguments(block.input) });
    }
  }
  const textValue = text.join('');
  const outcome = reason === 'refusal' ? 'refused' : incomplete ? 'incomplete' : reason === 'tool_use' && toolCalls.length ? 'tool_calls' : (reason === 'end_turn' || reason === 'stop_sequence') && textValue ? 'completed' : 'unknown';
  const needsContinuation = reason === 'tool_use' && payload.content.some((block) => block.type === 'thinking' || block.type === 'redacted_thinking');
  let usage: GenerateResult['usage'];
  if (payload.usage) {
    const rawInput = payload.usage.input_tokens;
    const cacheRead = payload.usage.cache_read_input_tokens;
    const cacheWrite = payload.usage.cache_creation_input_tokens;
    // Anthropic reports input_tokens exclusive of cache_read/cache_creation; normalize to total input tokens like OpenAI.
    const totalInput = (cacheRead !== undefined || cacheWrite !== undefined)
      ? (rawInput ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
      : rawInput;
    usage = {
      ...(totalInput !== undefined ? { inputTokens: totalInput } : {}),
      ...(payload.usage.output_tokens !== undefined ? { outputTokens: payload.usage.output_tokens } : {}),
      ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    };
  }
  return { outcome, text: textValue, toolCalls, finishReason: reason, ...(needsContinuation ? { continuation: { protocol: 'anthropic-messages' as const, content: payload.content as unknown as Json[] } } : {}), ...(reason === 'refusal' && textValue ? { refusal: textValue } : {}), ...(incomplete ? { incompleteReason: reason } : {}), ...(usage ? { usage } : {}) };
}

export const anthropicProtocol: Protocol = {
  endpoint: 'messages',
  headers: (apiKey) => ({ 'anthropic-version': '2023-06-01', ...(apiKey ? { 'x-api-key': apiKey } : {}) }),
  encode,
  decode,
};
