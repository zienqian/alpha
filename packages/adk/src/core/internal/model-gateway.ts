import type { LanguageModel } from '@alpha/provider';
import type { AssistantMessage, Hooks, ModelContextProvider, Tool } from '../contracts';
import type { Run } from './run-controller';
import { Stop } from './run-controller';
import { HistoryCapacity } from './history';
import { Failure, ensure, error } from './errors';
import { bytes, createId, record, textBytes } from './json';
import { createAssistant } from './messages';
import { prepareContext } from './prepare-context';
import { estimateContextTokens } from '../model-context';
import { computeRetryDelayMs, maxModelRetries, retryableModelError, waitForRetry } from './model-retry';

const safeProviderCode = /^[A-Z][A-Z0-9_]{0,63}$/;
const safeRequestId = /^[A-Za-z0-9._:-]{1,128}$/;
const maxOutputLengthRetries = 2;
const outputLengthRetryDelayMs = 250;

function isOutputLengthTruncated(message: AssistantMessage): boolean {
  if (message.outcome !== 'incomplete') return false;
  const reason = message.incompleteReason ?? message.finishReason ?? '';
  return reason === 'length' || reason === 'max_tokens' || reason === 'max_output_tokens';
}

function sanitizeToolTag(name?: string): string | undefined {
  if (!name) return undefined;
  const cleaned = name.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64);
  return cleaned || undefined;
}

/** Safe machine diagnostics only: never echo raw provider messages or response bodies. */
function modelFailureDetails(cause: unknown): readonly string[] | undefined {
  if (!record(cause)) return undefined;
  const details: string[] = [];
  if (typeof cause.code === 'string' && safeProviderCode.test(cause.code)) details.push(cause.code);
  if (typeof cause.status === 'number' && Number.isInteger(cause.status) && cause.status >= 100 && cause.status <= 599) {
    details.push(`HTTP ${cause.status}`);
  }
  if (typeof cause.requestId === 'string' && safeRequestId.test(cause.requestId)) details.push(`requestId=${cause.requestId}`);
  return details.length ? Object.freeze(details) : undefined;
}

export function callModel<C>(run: Run<C>, model: LanguageModel, instructions: string, tools: readonly Tool<C>[], hooks: Hooks<C>, steeringSignal: AbortSignal, provider?: ModelContextProvider): Promise<AssistantMessage | undefined> {
  return run.operate(async () => {
    const context = Object.freeze({ ...run.context, signal: AbortSignal.any([run.context.signal, steeringSignal]) });
    const check = () => { run.check(); context.signal.throwIfAborted(); };
    let modelCallId: string | undefined, candidate: AssistantMessage | undefined, deltaBytes = 0, ended = false;
    const chunks: string[] = [];
    const activityBytes = { 'tool-input': 0, reasoning: 0 };
    let sawToolInput = false, lastToolName: string | undefined;
    let activityKey = '', activityAt = -Infinity;
    const commit = (message: AssistantMessage) => {
      ensure(modelCallId, 'INTERNAL_INVARIANT');
      run.history.commitAssistant(message);
      run.recordAssistant(message);
      ended = true;
      run.emit({ type: 'model.end', modelCallId, outcome: message.outcome }, {
        assistantId: message.id, usage: message.usage,
        toolCalls: Object.freeze(message.toolCalls.map(call => Object.freeze({ callId: call.id, name: call.name }))),
      });
      run.check();
      return message;
    };
    try {
      check();
      ensure(run.history.pending.length === 0, 'INTERNAL_INVARIANT');
      const prepare = (mode: 'auto' | 'emergency') => prepareContext({ history: run.history.messages, instructions, tools, hooks, model, provider,
        context, limits: run.limits, mode, protectedIds: run.userIds, reserve: () => run.reserveModel(), usage: run.recordUsage });
      let baseInput = await prepare('auto');
      let input = baseInput;
      let retried = false, transientRetries = 0, malformedRetries = 0, emptyRetries = 0, lengthRetries = 0;
      let accumulatedText = '';
      while (true) {
        let observed = false;
        try {
          run.reserveModel();
          modelCallId = createId('model');
          ended = false;
          run.emit({ type: 'model.start', modelCallId }, { provider: model.provider, modelId: model.modelId });
          check();
          if (accumulatedText) {
            deltaBytes = textBytes(accumulatedText);
            ensure(deltaBytes <= run.limits.maxModelOutputBytes, 'MODEL_OUTPUT_TOO_LARGE');
            chunks.push(accumulatedText);
            run.emit({ type: 'model.delta', modelCallId, text: accumulatedText });
          }
          for await (const event of model.stream(input)) {
            observed = true;
            check();
            ensure(!candidate && record(event), 'MODEL_PROTOCOL');
            if (event.type === 'text-delta') {
              ensure(typeof event.text === 'string', 'MODEL_PROTOCOL');
              deltaBytes += textBytes(event.text);
              ensure(deltaBytes <= run.limits.maxModelOutputBytes, 'MODEL_OUTPUT_TOO_LARGE');
              if (event.text) chunks.push(event.text);
              run.emit({ type: 'model.delta', modelCallId, text: event.text });
              if (event.text) activityKey = '';
            } else if (event.type === 'activity') {
              const activity = event.activity;
              ensure(record(activity) && (activity.kind === 'tool-input' || activity.kind === 'reasoning')
                && Number.isSafeInteger(activity.bytes) && activity.bytes >= 0
                && (activity.toolName === undefined || (typeof activity.toolName === 'string' && activity.toolName.length <= 256)), 'MODEL_PROTOCOL');
              deltaBytes += activity.bytes;
              ensure(deltaBytes <= run.limits.maxModelOutputBytes, 'MODEL_OUTPUT_TOO_LARGE');
              activityBytes[activity.kind] += activity.bytes;
              if (activity.kind === 'tool-input') {
                sawToolInput = true;
                if (activity.toolName) lastToolName = activity.toolName;
              }
              const key = `${activity.kind}:${activity.toolName ?? ''}`, now = performance.now();
              // Do not broadcast a full session snapshot for every argument token.
              if (key !== activityKey || now - activityAt >= 250) {
                run.emit({ type: 'model.activity', modelCallId, kind: activity.kind,
                  bytes: activityBytes[activity.kind], ...(activity.toolName ? { toolName: activity.toolName } : {}) });
                activityKey = key; activityAt = now;
              }
            } else if (event.type === 'tool-call') {
              // Provider also reports these in finish. They are never a separate execution source.
            } else {
              ensure(event.type === 'finish', 'MODEL_PROTOCOL');
              candidate = createAssistant(event.result, createId('msg'), run.limits.maxToolCalls);
              const result = Object.fromEntries(Object.entries(candidate).filter(([key]) => key !== 'id' && key !== 'role'));
              ensure(bytes(result) <= run.limits.maxModelOutputBytes, 'MODEL_OUTPUT_TOO_LARGE');
            }
          }
          check();
          ensure(candidate, 'MODEL_PROTOCOL');
          // Some reasoning models occasionally finish after thinking with no visible text and no tool calls.
          if (candidate.outcome === 'unknown' && !candidate.text.trim() && candidate.toolCalls.length === 0 && emptyRetries < 1 && modelCallId) {
            emptyRetries++;
            candidate = undefined;
            ended = true;
            run.emit({ type: 'model.end', modelCallId, outcome: 'failed' }, { errorCode: 'EMPTY_RESPONSE' });
            run.emit({ type: 'model.retry', modelCallId, attempt: emptyRetries, maxAttempts: 1, delayMs: 500, errorCode: 'EMPTY_RESPONSE' });
            chunks.length = 0;
            deltaBytes = 0;
            activityBytes.reasoning = activityBytes['tool-input'] = 0;
            sawToolInput = false; lastToolName = undefined;
            activityKey = ''; activityAt = -Infinity;
            await waitForRetry(500, context.signal);
            continue;
          }
          // Automatically recover when a response hits the single-response output token limit
          // (mid-tool-call, during hidden reasoning, or mid-prose) instead of halting the turn.
          if (isOutputLengthTruncated(candidate) && lengthRetries < maxOutputLengthRetries && run.hasModelBudget() && modelCallId) {
            lengthRetries++;
            const truncatedTool = sawToolInput;
            const toolTag = sanitizeToolTag(lastToolName);
            const errorCode = truncatedTool ? 'TOOL_CALL_TRUNCATED' : 'OUTPUT_TRUNCATED';
            const limitLabel = input.maxOutputTokens ? ` (${input.maxOutputTokens} tokens)` : '';
            if (candidate.usage) {
              run.recordUsage(candidate.usage);
              try { provider?.usage?.(candidate.usage, estimateContextTokens(input)); } catch { /* Observation only. */ }
            }
            const nextText = candidate.text;
            const partialUsage = candidate.usage;
            candidate = undefined;
            ended = true;
            run.emit({ type: 'model.end', modelCallId, outcome: 'incomplete' }, { usage: partialUsage, errorCode });
            run.emit({ type: 'model.retry', modelCallId, attempt: lengthRetries, maxAttempts: maxOutputLengthRetries, delayMs: outputLengthRetryDelayMs, errorCode });
            if (truncatedTool) {
              const toolLabel = toolTag ? ` "${toolTag}"` : '';
              const guidance = [
                `[System recovery: Your previous attempt hit the single-response output token limit${limitLabel} while generating the tool call${toolLabel} and was truncated before execution.]`,
                'To succeed within the output token limit:',
                '- Keep internal reasoning very brief and direct.',
                '- Make the tool input significantly more compact, or split large content into smaller steps (for example, write a concise file first and pass its path to render_html, or write/edit in smaller chunks).',
                '- Proceed directly with the task now.',
              ].join('\n');
              input = {
                ...baseInput,
                messages: [
                  ...baseInput.messages,
                  { role: 'assistant', content: nextText || `(Truncated before completing tool call${toolLabel})` },
                  { role: 'user', content: guidance },
                ],
              };
            } else if (nextText.trim()) {
              accumulatedText += nextText;
              const guidance = `[System recovery: Your previous response was cut off at the single-response output token limit${limitLabel}. Continue directly from the exact point where you stopped without repeating earlier text.]`;
              input = {
                ...baseInput,
                messages: [
                  ...baseInput.messages,
                  { role: 'assistant', content: accumulatedText },
                  { role: 'user', content: guidance },
                ],
              };
            } else {
              const guidance = `[System recovery: Your previous response exhausted the entire output token limit${limitLabel} during internal reasoning without producing any visible answer or tool call. Keep reasoning very brief and immediately output your answer or tool call.]`;
              input = {
                ...baseInput,
                messages: [
                  ...baseInput.messages,
                  { role: 'assistant', content: '(No visible output before reaching output token limit)' },
                  { role: 'user', content: guidance },
                ],
              };
            }
            chunks.length = 0;
            deltaBytes = 0;
            activityBytes.reasoning = activityBytes['tool-input'] = 0;
            sawToolInput = false; lastToolName = undefined;
            activityKey = ''; activityAt = -Infinity;
            await waitForRetry(outputLengthRetryDelayMs, context.signal);
            continue;
          }
          if (accumulatedText || (isOutputLengthTruncated(candidate) && sawToolInput)) {
            const toolTag = isOutputLengthTruncated(candidate) && sawToolInput ? sanitizeToolTag(lastToolName) : undefined;
            const mergedIncompleteReason = isOutputLengthTruncated(candidate) && sawToolInput
              ? (toolTag ? `length:tool:${toolTag}` : 'length:tool')
              : candidate.incompleteReason;
            candidate = createAssistant({
              ...candidate,
              text: accumulatedText + candidate.text,
              ...(mergedIncompleteReason !== undefined ? { incompleteReason: mergedIncompleteReason } : {}),
            }, candidate.id, run.limits.maxToolCalls);
            const result = Object.fromEntries(Object.entries(candidate).filter(([key]) => key !== 'id' && key !== 'role'));
            ensure(bytes(result) <= run.limits.maxModelOutputBytes, 'MODEL_OUTPUT_TOO_LARGE');
          }
          if (candidate.usage) { try { provider?.usage?.(candidate.usage, estimateContextTokens(input)); } catch { /* Observation only. */ } }
          return commit(candidate);
        } catch (cause) {
          check();
          // Retry only this uncommitted model request; completed tools remain in history.
          if (!candidate && retryableModelError(cause) && transientRetries < maxModelRetries && modelCallId) {
            const delayMs = computeRetryDelayMs(transientRetries++, cause);
            ended = true;
            run.emit({ type: 'model.end', modelCallId, outcome: 'failed' }, { errorCode: cause.code });
            run.emit({ type: 'model.retry', modelCallId, attempt: transientRetries, maxAttempts: maxModelRetries,
              delayMs, errorCode: cause.code, ...(cause.status === undefined ? {} : { status: cause.status }) });
            chunks.length = 0;
            deltaBytes = 0;
            activityBytes.reasoning = activityBytes['tool-input'] = 0;
            sawToolInput = false; lastToolName = undefined;
            activityKey = ''; activityAt = -Infinity;
            await waitForRetry(delayMs, context.signal);
            continue;
          }
          // One-shot retry for malformed provider/tool JSON responses before failing the run.
          if (!candidate && record(cause) && cause.code === 'INVALID_RESPONSE' && malformedRetries < 1 && modelCallId) {
            malformedRetries++;
            ended = true;
            run.emit({ type: 'model.end', modelCallId, outcome: 'failed' }, { errorCode: 'INVALID_RESPONSE' });
            run.emit({ type: 'model.retry', modelCallId, attempt: malformedRetries, maxAttempts: 1, delayMs: 500, errorCode: 'INVALID_RESPONSE' });
            chunks.length = 0;
            deltaBytes = 0;
            activityBytes.reasoning = activityBytes['tool-input'] = 0;
            sawToolInput = false; lastToolName = undefined;
            activityKey = ''; activityAt = -Infinity;
            await waitForRetry(500, context.signal);
            continue;
          }
          if (!provider || retried || observed || (cause as { code?: string })?.code !== 'CONTEXT_LENGTH_EXCEEDED') throw cause;
          retried = true;
          if (modelCallId) run.emit({ type: 'model.end', modelCallId, outcome: 'failed' }, { errorCode: 'CONTEXT_LENGTH_EXCEEDED' });
          modelCallId = undefined;
          baseInput = await prepare('emergency');
          input = baseInput;
          accumulatedText = '';
        }
      }
    } catch (cause) {
      let failureCause = cause;
      if (!run.intent && steeringSignal.aborted && !ended) {
        try {
          // A validated terminal result is already complete, even if steering
          // arrived while its iterator was closing. Preserve that result.
          if (candidate) return commit(candidate);
          // Only visible text is portable. Partial tool arguments and opaque
          // provider continuation state must never become executable history.
          if (modelCallId) {
            const text = chunks.join('');
            const partial = text ? createAssistant({ outcome: 'incomplete', text, toolCalls: [],
              finishReason: null, incompleteReason: 'steered',
            }, createId('msg'), run.limits.maxToolCalls) : undefined;
            if (partial) { run.history.commitAssistant(partial); run.recordAssistant(partial); }
            ended = true;
            run.emit({ type: 'model.end', modelCallId, outcome: 'steered' }, { assistantId: partial?.id, usage: partial?.usage });
          }
          run.check();
          return undefined;
        } catch (failure) { failureCause = failure; }
      }
      const modelError = failureCause instanceof Failure || failureCause instanceof Stop || failureCause instanceof HistoryCapacity
        ? failureCause
        : error('MODEL_FAILED', modelFailureDetails(failureCause));
      run.fail(modelError, 'MODEL_FAILED');
      if (modelCallId && !ended) run.emit({ type: 'model.end', modelCallId, outcome: run.intent?.status === 'cancelled' ? 'cancelled' : 'failed' }, {
        errorCode: run.intent?.status === 'failed' ? run.intent.error.code : undefined,
      });
      throw new Stop();
    }
  });
}
