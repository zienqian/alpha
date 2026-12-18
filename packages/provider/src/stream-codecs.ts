import { anthropicProtocol } from './protocols/anthropic';
import { completionsProtocol } from './protocols/completions';
import { responsesProtocol } from './protocols/responses';
import { responseError, responseFailed } from './protocols/shared';
import type { GenerateResult, StreamActivity } from './types';

// Wire events are untrusted and differ per protocol; validate accessed fields below.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Obj = Record<string, any>;
export type ProtocolName = 'completions' | 'responses' | 'anthropic';
export interface StreamCodec {
  push(data: string): { text?: string; activity?: StreamActivity[]; result?: GenerateResult };
  flush?(): { result?: GenerateResult };
}
const encoder = new TextEncoder();
const activity = (kind: StreamActivity['kind'], delta: string, toolName?: string): StreamActivity => ({
  kind, bytes: encoder.encode(delta).byteLength,
  ...(toolName ? { toolName: toolName.slice(0, 256) } : {}),
});

function json(data: string): Obj {
  let value: unknown;
  try { value = JSON.parse(data); } catch { return responseError(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return responseError();
  return value as Obj;
}

function completions(): StreamCodec {
  let text = '', refusal = '', reason: string | null = null;
  let usage: unknown;
  const calls = new Map<number, { id: string; name: string; arguments: string }>();
  const finalize = () => completionsProtocol.decode({
    choices: [{
      finish_reason: reason,
      message: {
        content: text,
        ...(refusal ? { refusal } : {}),
        tool_calls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => ({
          type: 'function',
          id: call.id,
          function: { name: call.name, arguments: call.arguments },
        })),
      },
    }],
    usage,
  });
  return {
    push(data) {
      if (data === '[DONE]') {
        if (reason === null) return responseError();
        return { result: finalize() };
      }
      const event = json(data);
      if (event.error) return responseFailed();
      if (event.usage && typeof event.usage === 'object' && !Array.isArray(event.usage)) usage = event.usage;
      if (event.choices == null && event.usage && typeof event.usage === 'object' && !Array.isArray(event.usage)) return {};
      if (!Array.isArray(event.choices)) return responseError();
      const choice = event.choices[0];
      if (!choice) return {};
      if (choice.finish_reason != null) { if (typeof choice.finish_reason !== 'string') return responseError(); reason = choice.finish_reason; }
      if (choice.delta == null) {
        if (choice.finish_reason != null) return {};
        return responseError();
      }
      if (typeof choice.delta !== 'object') return responseError();
      const delta = choice.delta;
      const progress: StreamActivity[] = [];
      // Common OpenAI-compatible reasoning extensions; retain metadata only.
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === 'string' && reasoning) progress.push(activity('reasoning', reasoning));
      if (delta.content != null && typeof delta.content !== 'string') return responseError();
      if (delta.refusal != null && typeof delta.refusal !== 'string') return responseError();
      if (delta.refusal) refusal += delta.refusal;
      if (delta.tool_calls != null) {
        if (!Array.isArray(delta.tool_calls)) return responseError();
        for (const part of delta.tool_calls) {
          if (!Number.isInteger(part.index) || part.index < 0) return responseError();
          const call = calls.get(part.index) ?? { id: '', name: '', arguments: '' };
          if (part.id != null) {
            if (typeof part.id !== 'string') return responseError();
            if (part.id && part.id !== call.id) call.id += part.id;
          }
          if (part.type != null && part.type !== 'function') return responseError();
          if (part.function?.name != null) {
            if (typeof part.function.name !== 'string') return responseError();
            if (part.function.name && part.function.name !== call.name) call.name += part.function.name;
          }
          if (part.function?.arguments != null) { if (typeof part.function.arguments !== 'string') return responseError(); call.arguments += part.function.arguments; }
          calls.set(part.index, call);
          progress.push(activity('tool-input', part.function?.arguments ?? '', call.name));
        }
      }
      if (delta.content) text += delta.content;
      return { ...(delta.content ? { text: delta.content } : {}), ...(progress.length ? { activity: progress } : {}) };
    },
    flush() {
      if (reason === null) return {};
      return { result: finalize() };
    },
  };
}

function responses(): StreamCodec {
  const names = new Map<string, string>();
  return { push(data) {
    if (data === '[DONE]') return responseError();
    const event = json(data);
    if (event.type === 'error' || event.type === 'response.failed') return responseFailed();
    if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      if (!event.response || event.response.status !== (event.type === 'response.completed' ? 'completed' : 'incomplete')) return responseError();
      return { result: responsesProtocol.decode(event.response) };
    }
    if (event.type === 'response.output_text.delta') {
      if (typeof event.delta !== 'string') return responseError();
      return { text: event.delta };
    }
    if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
      if (typeof event.item.name !== 'string') return responseError();
      if (typeof event.item.id === 'string') names.set(event.item.id, event.item.name);
      return { activity: [activity('tool-input', '', event.item.name)] };
    }
    if (event.type === 'response.output_item.added' && event.item?.type === 'reasoning') {
      return { activity: [activity('reasoning', '')] };
    }
    if (event.type === 'response.function_call_arguments.delta') {
      if (typeof event.delta !== 'string') return responseError();
      return { activity: [activity('tool-input', event.delta, names.get(event.item_id))] };
    }
    if (event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_text.delta') {
      if (typeof event.delta !== 'string') return responseError();
      return { activity: [activity('reasoning', event.delta)] };
    }
    if (typeof event.type !== 'string') return responseError();
    return {};
  } };
}

function anthropic(): StreamCodec {
  const blocks = new Map<number, Obj>();
  const stopped = new Set<number>();
  let reason: string | null = null;
  let inputTokens: number | undefined, outputTokens: number | undefined;
  let cacheReadTokens: number | undefined, cacheWriteTokens: number | undefined;
  return { push(data) {
    const event = json(data);
    if (event.type === 'error') return responseFailed();
    if (event.type === 'message_start') {
      inputTokens = event.message?.usage?.input_tokens;
      outputTokens = event.message?.usage?.output_tokens;
      cacheReadTokens = event.message?.usage?.cache_read_input_tokens;
      cacheWriteTokens = event.message?.usage?.cache_creation_input_tokens;
    }
    else if (event.type === 'content_block_start') {
      if (!Number.isInteger(event.index) || !event.content_block || blocks.has(event.index)) return responseError();
      const block = event.content_block;
      if (block.type === 'text') { if (typeof block.text !== 'string') return responseError(); blocks.set(event.index, { type: 'text', text: block.text }); if (block.text) return { text: block.text }; }
      else if (block.type === 'tool_use') {
        if (typeof block.name !== 'string') return responseError();
        blocks.set(event.index, { type: 'tool_use', id: block.id, name: block.name, input: block.input, partial: '' });
        return { activity: [activity('tool-input', '', block.name)] };
      } else {
        blocks.set(event.index, { ...block });
        if (block.type === 'thinking') return { activity: [activity('reasoning', typeof block.thinking === 'string' ? block.thinking : '')] };
      }
    } else if (event.type === 'content_block_delta') {
      const block = blocks.get(event.index), delta = event.delta;
      if (!block || stopped.has(event.index) || !delta || typeof delta.type !== 'string') return responseError();
      if (delta.type === 'text_delta') { if (block.type !== 'text' || typeof delta.text !== 'string') return responseError(); block.text += delta.text; return { text: delta.text }; }
      if (delta.type === 'input_json_delta') { if (block.type !== 'tool_use' || typeof delta.partial_json !== 'string') return responseError(); block.partial += delta.partial_json; return { activity: [activity('tool-input', delta.partial_json, block.name)] }; }
      if (delta.type === 'thinking_delta') { if (block.type !== 'thinking' || typeof delta.thinking !== 'string' || typeof block.thinking !== 'string') return responseError(); block.thinking += delta.thinking; return { activity: [activity('reasoning', delta.thinking)] }; }
      if (delta.type === 'signature_delta') { if (block.type !== 'thinking' || typeof delta.signature !== 'string') return responseError(); block.signature = (block.signature ?? '') + delta.signature; }
    } else if (event.type === 'content_block_stop') {
      if (!blocks.has(event.index) || stopped.has(event.index)) return responseError();
      stopped.add(event.index);
    } else if (event.type === 'message_delta') {
      if (event.delta?.stop_reason != null) { if (typeof event.delta.stop_reason !== 'string') return responseError(); reason = event.delta.stop_reason; }
      if (event.usage?.output_tokens != null) outputTokens = event.usage.output_tokens;
      if (event.usage?.cache_read_input_tokens != null) cacheReadTokens = event.usage.cache_read_input_tokens;
      if (event.usage?.cache_creation_input_tokens != null) cacheWriteTokens = event.usage.cache_creation_input_tokens;
    } else if (event.type === 'message_stop') {
      if (reason === null) return responseError();
      if (stopped.size !== blocks.size) return responseError();
      const content = [...blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => {
        if (block.type !== 'tool_use') return block;
        const { partial, ...rest } = block;
        let input = block.input;
        if (partial && reason === 'tool_use') { try { input = JSON.parse(partial); } catch { return responseError(); } }
        return { ...rest, input };
      });
      const usage = (inputTokens !== undefined || outputTokens !== undefined || cacheReadTokens !== undefined || cacheWriteTokens !== undefined)
        ? {
          ...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
          ...(outputTokens !== undefined ? { output_tokens: outputTokens } : {}),
          ...(cacheReadTokens !== undefined ? { cache_read_input_tokens: cacheReadTokens } : {}),
          ...(cacheWriteTokens !== undefined ? { cache_creation_input_tokens: cacheWriteTokens } : {}),
        }
        : undefined;
      return { result: anthropicProtocol.decode({ content, stop_reason: reason, ...(usage ? { usage } : {}) }) };
    } else if (typeof event.type !== 'string') return responseError();
    return {};
  } };
}

export function createStreamCodec(name: ProtocolName): StreamCodec {
  if (name === 'completions') return completions();
  if (name === 'responses') return responses();
  return anthropic();
}
