import { ProviderError } from './errors';
import { applyRequestHeaders } from './http-headers';
import { ANTHROPIC_EXTENDED_CACHE_TTL_BETA, anthropicProtocol, applyAnthropicPromptCaching } from './protocols/anthropic';
import { completionsProtocol } from './protocols/completions';
import { responsesProtocol } from './protocols/responses';
import { inputError, responseError, validateInput } from './protocols/shared';
import { readSse } from './sse';
import { createStreamCodec } from './stream-codecs';
import { applyModelPolicy } from './model-policy';
import type { ProtocolName } from './stream-codecs';
import type { AnthropicPromptCacheTtl, Fetch, GenerateInput, LanguageModel, ModelMetadata } from './types';

type HttpOptions = {
  provider: string;
  modelId: string;
  protocol: ProtocolName;
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  maxOutputTokens?: number;
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  promptCaching?: boolean;
  promptCacheTtl?: AnthropicPromptCacheTtl;
  streamIncludeUsage?: boolean;
  promptCacheKey?: string;
  streamIdleTimeoutMs?: number;
  metadata: ModelMetadata;
  fetch: Fetch;
};

const protocols = { completions: completionsProtocol, responses: responsesProtocol, anthropic: anthropicProtocol };
const contextOverflowCodes = new Set(['context_length_exceeded', 'prompt_too_long', 'input_too_long']);
const safeRequestIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;

export function parseRetryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const retryAfterMs = headers.get('retry-after-ms')?.trim();
  if (retryAfterMs && /^\d+(?:\.\d+)?$/.test(retryAfterMs)) {
    const parsed = Number(retryAfterMs);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.ceil(parsed);
  }
  const retryAfter = headers.get('retry-after')?.trim();
  if (!retryAfter) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(retryAfter)) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  }
  const timestamp = Date.parse(retryAfter);
  if (Number.isFinite(timestamp)) return Math.max(0, Math.ceil(timestamp - now));
  return undefined;
}

function extractRequestId(headers: Headers): string | undefined {
  for (const name of ['x-request-id', 'request-id', 'anthropic-request-id']) {
    const value = headers.get(name)?.trim();
    if (value && safeRequestIdPattern.test(value)) return value;
  }
  return undefined;
}

function appendAnthropicBeta(headers: Headers, feature: string): void {
  const existing = headers.get('anthropic-beta');
  const items = existing ? existing.split(',').map((item) => item.trim()).filter(Boolean) : [];
  if (!items.includes(feature)) items.push(feature);
  headers.set('anthropic-beta', items.join(','));
}

async function contextOverflow(response: Response): Promise<boolean> {
  if (![400, 413, 422].includes(response.status) || !response.body) return false;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) return false;
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    // Structured machine codes only. Generic HTTP errors and prose never trigger replay.
    return [payload?.error?.code, payload?.error?.type].some((value) => typeof value === 'string' && contextOverflowCodes.has(value));
  } catch { return false; }
  finally { try { await reader.cancel(); } catch { /* Failed response only. */ } reader.releaseLock(); }
}

/** Transport owns HTTP and cancellation; protocol codecs own wire formats. */
export function createHttpModel(options: HttpOptions): LanguageModel {
  const protocol = protocols[options.protocol];
  async function request(input: GenerateInput, stream: boolean): Promise<Response> {
    validateInput(input);
    if (input.previousResponseId && options.protocol !== 'responses') inputError();
    if (input.promptCacheKey && options.protocol === 'anthropic') inputError();
    if (options.protocol !== 'anthropic' && input.messages.some((message) => message.role === 'assistant' && message.continuation)) inputError();
    if (input.signal?.aborted) throw input.signal.reason;
    const body = protocol.encode(options.modelId, input, options.maxOutputTokens);
    applyModelPolicy(body, input, options.metadata, options.protocol, options.maxOutputTokens);
    if (options.protocol === 'anthropic' && options.promptCaching !== false) {
      applyAnthropicPromptCaching(body, options.promptCacheTtl);
    }
    if (options.protocol === 'completions' || options.protocol === 'responses') {
      const promptCacheKey = input.promptCacheKey ?? options.promptCacheKey;
      if (promptCacheKey) body.prompt_cache_key = promptCacheKey;
    }
    if (options.protocol === 'completions' && options.maxTokensField === 'max_completion_tokens' && body.max_tokens !== undefined) {
      body.max_completion_tokens = body.max_tokens;
      delete body.max_tokens;
    }
    if (stream) {
      body.stream = true;
      if (options.protocol === 'completions' && options.streamIncludeUsage !== false) {
        body.stream_options = { include_usage: true };
      }
    }
    const url = new URL(`${options.baseURL.replace(/\/+$/, '')}/${protocol.endpoint}`);
    for (const [key, value] of Object.entries(options.queryParams ?? {})) url.searchParams.set(key, value);
    const headers = new Headers(options.headers);
    applyRequestHeaders(headers, input.headers, options.protocol === 'anthropic');
    if (options.protocol === 'anthropic' && options.promptCaching !== false && options.promptCacheTtl === '1h') {
      appendAnthropicBeta(headers, ANTHROPIC_EXTENDED_CACHE_TTL_BETA);
    }
    headers.set('content-type', 'application/json');
    for (const [key, value] of Object.entries(protocol.headers(options.apiKey))) headers.set(key, value);
    let response: Response;
    let headerTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const headerAbort = options.streamIdleTimeoutMs !== undefined ? new AbortController() : undefined;
    const fetchSignal = headerAbort
      ? (input.signal ? AbortSignal.any([input.signal, headerAbort.signal]) : headerAbort.signal)
      : input.signal;
    if (headerAbort && options.streamIdleTimeoutMs !== undefined) {
      headerTimer = setTimeout(() => { timedOut = true; headerAbort.abort(); }, options.streamIdleTimeoutMs);
    }
    try { response = await options.fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: fetchSignal }); }
    catch (error) {
      if (input.signal?.aborted) throw input.signal.reason ?? error;
      if (timedOut) throw new ProviderError('REQUEST_FAILED', 'Provider request timed out.');
      throw new ProviderError('REQUEST_FAILED', 'Provider request failed.');
    } finally {
      if (headerTimer !== undefined) clearTimeout(headerTimer);
    }
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers);
      const requestId = extractRequestId(response.headers);
      throw new ProviderError(
        await contextOverflow(response) ? 'CONTEXT_LENGTH_EXCEEDED' : 'REQUEST_FAILED',
        'Provider request failed.',
        {
          status: response.status,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          ...(requestId ? { requestId } : {}),
        },
      );
    }
    return response;
  }
  return {
    provider: options.provider,
    modelId: options.modelId,
    async generate(input) {
      const response = await request(input, false);
      let payload: unknown;
      try { payload = await response.json(); }
      catch (error) {
        if (input.signal?.aborted) throw input.signal.reason ?? error;
        if (error instanceof SyntaxError) return responseError();
        throw new ProviderError('REQUEST_FAILED', 'Provider response could not be read.');
      }
      try { return protocol.decode(payload); }
      catch (error) { if (error instanceof ProviderError) throw error; return responseError(); }
    },
    async *stream(input) {
      const response = await request(input, true);
      if (!response.body) return responseError();
      const codec = createStreamCodec(options.protocol);
      for await (const data of readSse(response.body, input.signal, options.streamIdleTimeoutMs)) {
        if (input.signal?.aborted) throw input.signal.reason;
        let event: ReturnType<typeof codec.push>;
        try { event = codec.push(data); }
        catch (error) { if (error instanceof ProviderError) throw error; return responseError(); }
        if (event.text) yield { type: 'text-delta', text: event.text };
        for (const activity of event.activity ?? []) yield { type: 'activity', activity };
        if (event.result) {
          for (const toolCall of event.result.toolCalls) {
            if (input.signal?.aborted) throw input.signal.reason;
            yield { type: 'tool-call', toolCall };
          }
          if (input.signal?.aborted) throw input.signal.reason;
          yield { type: 'finish', result: event.result };
          return;
        }
      }
      let flushed: ReturnType<NonNullable<typeof codec.flush>> | undefined;
      try { flushed = codec.flush?.(); }
      catch (error) { if (error instanceof ProviderError) throw error; return responseError(); }
      if (flushed?.result) {
        for (const toolCall of flushed.result.toolCalls) {
          if (input.signal?.aborted) throw input.signal.reason;
          yield { type: 'tool-call', toolCall };
        }
        if (input.signal?.aborted) throw input.signal.reason;
        yield { type: 'finish', result: flushed.result };
        return;
      }
      return responseError();
    },
  };
}
