import { record } from './json';

export const maxModelRetries = 5;
export const maxRetryDelayMs = 60_000;

const retryableStatuses = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524, 529]);

export function retryableModelError(cause: unknown): cause is { code: string; status?: number; retryAfterMs?: number } {
  if (!record(cause)) return false;
  if (cause.code === 'RESPONSE_FAILED') return true;
  return cause.code === 'REQUEST_FAILED'
    && (cause.status === undefined || (typeof cause.status === 'number' && retryableStatuses.has(cause.status)));
}

export function computeRetryDelayMs(attemptIndex: number, cause: { retryAfterMs?: number }): number {
  const baseDelayMs = 1000 * 2 ** attemptIndex;
  if (typeof cause.retryAfterMs === 'number' && Number.isFinite(cause.retryAfterMs) && cause.retryAfterMs >= 0) {
    return Math.min(maxRetryDelayMs, Math.max(baseDelayMs, Math.ceil(cause.retryAfterMs)));
  }
  return baseDelayMs;
}

export function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, delayMs);
    signal.addEventListener('abort', abort, { once: true });
  });
}
