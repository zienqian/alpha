import { ProviderError } from '../errors';
import type { GenerateInput, GenerateResult, JsonObject } from '../types';

export interface Protocol {
  readonly endpoint: string;
  headers(apiKey?: string): Record<string, string>;
  encode(modelId: string, input: GenerateInput, defaultMaxOutputTokens?: number): Record<string, unknown>;
  decode(data: unknown): GenerateResult;
}

export function inputError(): never {
  throw new ProviderError('INVALID_INPUT', 'Invalid model input.');
}

export function responseError(): never {
  throw new ProviderError('INVALID_RESPONSE', 'Provider returned an invalid or unsupported response.');
}

export function responseFailed(): never {
  throw new ProviderError('RESPONSE_FAILED', 'Provider reported a failed response.');
}

export function parseArguments(value: unknown): JsonObject {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return {};
    try { parsed = JSON.parse(trimmed); }
    catch {
      // Tolerate minor OpenAI-compatible model glitches: fenced JSON blocks or trailing commas.
      const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
      const repaired = unfenced.replace(/,\s*([}\]])/g, '$1');
      try { parsed = JSON.parse(repaired); } catch { return responseError(); }
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return responseError();
  return parsed as JsonObject;
}

export function isValidPromptCacheKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || value.length > 256) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function validateInput(input: GenerateInput): void {
  if (!input || !Array.isArray(input.messages) || input.messages.length === 0) inputError();
  if (input.maxOutputTokens !== undefined && (!Number.isInteger(input.maxOutputTokens) || input.maxOutputTokens <= 0)) inputError();
  if (input.thinkingLevel !== undefined && !['minimal', 'low', 'medium', 'high', 'xhigh'].includes(input.thinkingLevel)) inputError();
  if (input.temperature !== undefined && (typeof input.temperature !== 'number' || !Number.isFinite(input.temperature))) inputError();
  if (input.previousResponseId !== undefined && (typeof input.previousResponseId !== 'string' || !input.previousResponseId.trim())) inputError();
  if (input.promptCacheKey !== undefined && !isValidPromptCacheKey(input.promptCacheKey)) inputError();
  const names = new Set<string>();
  if (input.tools !== undefined && !Array.isArray(input.tools)) inputError();
  for (const tool of input.tools ?? []) {
    if (!tool || typeof tool.name !== 'string' || !tool.name.trim() || names.has(tool.name) || !tool.inputSchema || typeof tool.inputSchema !== 'object' || Array.isArray(tool.inputSchema)) inputError();
    names.add(tool.name);
  }
  for (const message of input.messages) {
    if (!message || !['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role)) inputError();
    if ((message.role === 'user' || message.role === 'tool') && Array.isArray(message.content)) {
      if (message.content.length === 0) inputError();
      for (const part of message.content) {
        if (!part || typeof part !== 'object') inputError();
        if (part.type === 'text') {
          if (typeof part.text !== 'string') inputError();
        } else if (part.type === 'image') {
          if (typeof part.mediaType !== 'string' || !/^image\/[a-z0-9.+-]+$/i.test(part.mediaType)
            || typeof part.data !== 'string' || !part.data) inputError();
        } else inputError();
      }
    } else if (typeof message.content !== 'string') inputError();
    if (message.role === 'tool' && (typeof message.toolCallId !== 'string' || !message.toolCallId)) inputError();
    if (message.role === 'assistant' && message.toolCalls !== undefined) {
      if (!Array.isArray(message.toolCalls)) inputError();
      for (const call of message.toolCalls) {
        if (!call || !call.id || !call.name || !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) inputError();
      }
    }
    if (message.role === 'assistant' && message.continuation !== undefined && (message.continuation.protocol !== 'anthropic-messages' || !Array.isArray(message.continuation.content))) inputError();
  }
}

export function bearerHeaders(apiKey?: string): Record<string, string> {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}
