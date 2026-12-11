import type { Json, JsonObject, Plugin, ToolResultMessage, ValidatedCall } from '@alpha/adk/core';
import type { LoopGuardIntervention, LoopGuardOptions } from './contracts';
import { callKey } from './context';
import { clip, failure, positive } from './internal';

interface PendingCallMeta {
  readonly name: string;
  readonly effect: ValidatedCall['effect'];
  readonly fingerprint: string;
  readonly mutationEpoch: number;
  readonly targetPath?: string;
}

interface RecordedCall {
  readonly name: string;
  readonly effect: ValidatedCall['effect'];
  readonly fingerprint: string;
  readonly mutationEpoch: number;
  readonly targetPath?: string;
  readonly outcome: 'ok' | 'error' | 'denied';
  readonly errorCode?: string;
}

interface BlockedCallMeta {
  readonly toolName: string;
  readonly repeatCount: number;
  readonly lastErrorCode?: string;
  readonly guidance: string;
}

function canonicalizeJson(value: Json): Json {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => canonicalizeJson(item));
  const sorted: Record<string, Json> = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = canonicalizeJson((value as JsonObject)[key]);
  }
  return sorted;
}

function normalizeCallArguments(name: string, args: JsonObject): JsonObject {
  if (name !== 'run_command') return args;
  const normalized: Record<string, Json> = {};
  for (const [key, value] of Object.entries(args)) {
    // description is display-only metadata and must not bypass duplicate command detection.
    if (key === 'description') continue;
    normalized[key] = key === 'command' && typeof value === 'string' ? value.trim() : value;
  }
  return normalized;
}

function fingerprintCall(name: string, args: JsonObject): string {
  return JSON.stringify([name, canonicalizeJson(normalizeCallArguments(name, args))]);
}

function extractTargetPath(args: JsonObject): string | undefined {
  const path = args.path;
  return typeof path === 'string' && path.trim().length > 0 ? clip(path.trim(), 160) : undefined;
}

function classifyToolResult(result: Readonly<ToolResultMessage>): { outcome: 'ok' | 'error' | 'denied'; errorCode?: string } {
  if (result.execution === 'denied') return { outcome: 'denied', errorCode: 'DENIED' };
  if (result.execution === 'failed' || result.execution === 'outcome_unknown') {
    return { outcome: 'error', errorCode: result.execution.toUpperCase() };
  }
  if (result.execution === 'not_executed') {
    return { outcome: 'error', errorCode: 'NOT_EXECUTED' };
  }
  try {
    const parsed = JSON.parse(result.content) as { ok?: unknown; code?: unknown } | null;
    if (parsed && typeof parsed === 'object' && parsed.ok === false) {
      const code = typeof parsed.code === 'string' && parsed.code.length > 0 ? clip(parsed.code, 64) : 'TOOL_ERROR';
      return { outcome: 'error', errorCode: code };
    }
  } catch {
    // Custom tools may return non-JSON plain strings; treat succeeded non-JSON as ok.
  }
  return { outcome: 'ok' };
}

function buildPivotGuidance(toolName: string, errorCode?: string, targetPath?: string): string {
  const target = targetPath ? ` on "${targetPath}"` : '';
  switch (errorCode) {
    case 'TEXT_NOT_FOUND':
    case 'TEXT_NOT_UNIQUE':
    case 'FILE_CONFLICT':
    case 'FILE_NOT_READ':
      return `Re-read the file${target} with read_file to inspect exact current lines before retrying an edit.`;
    case 'FILE_EXISTS':
      return `The file${target} already exists; use read_file + edit_file (with oldText/newText) instead of creating it again.`;
    case 'COMMAND_EXIT_NONZERO':
      return 'Inspect stderr/exitCode and fix the root cause or run a narrower diagnostic command instead of re-running the identical command.';
    case 'RESULT_TOO_LARGE':
      return 'Narrow the requested line range, path, or glob pattern to stay within the result budget.';
    case 'DENIED':
      return `Do not retry the denied ${toolName} call without new authorization; explain the blocker or choose a permitted alternative.`;
    default:
      return 'Step back, verify your assumptions from fresh evidence, and try a genuinely different approach or tool input.';
  }
}

function matchesSameFailureEpoch(entry: RecordedCall, effect: ValidatedCall['effect'], mutationEpoch: number): boolean {
  if (entry.outcome === 'ok') return false;
  // Denied actions and failed write attempts remain stale even after unrelated writes.
  if (entry.outcome === 'denied' || effect === 'write') return true;
  // For read/command/unknown tools (e.g. re-running tests after editing a file),
  // a successful write advances mutationEpoch so legitimate TDD loops are never blocked.
  return entry.mutationEpoch === mutationEpoch;
}

function emitIntervention(handler: LoopGuardOptions['onIntervention'], event: LoopGuardIntervention): void {
  if (!handler) return;
  try {
    handler(Object.freeze(event));
  } catch {
    // Observation callbacks must never disrupt agent execution.
  }
}

/**
 * Runtime harness guard that detects repetitive tool doom loops, consecutive error streaks,
 * and approaching model-turn limits, injecting transient recovery guidance without mutating
 * durable conversation history.
 */
export function createLoopGuardPlugin<C = unknown>(options: LoopGuardOptions = {}): Plugin<C> {
  const nudgeRepeatThreshold = positive(options.nudgeRepeatThreshold ?? 2, 'LOOP_GUARD_NUDGE_THRESHOLD', 32);
  const blockRepeatThreshold = options.blockRepeatThreshold === null
    ? null
    : positive(options.blockRepeatThreshold ?? 3, 'LOOP_GUARD_BLOCK_THRESHOLD', 64);
  if (blockRepeatThreshold !== null && blockRepeatThreshold < nudgeRepeatThreshold) {
    throw failure('INVALID_LOOP_GUARD_BLOCK_THRESHOLD');
  }
  const errorStreakThreshold = options.errorStreakThreshold === null
    ? null
    : positive(options.errorStreakThreshold ?? 3, 'LOOP_GUARD_ERROR_STREAK', 64);
  const windowSize = positive(options.windowSize ?? 16, 'LOOP_GUARD_WINDOW_SIZE', 256);
  const maxModelCalls = options.maxModelCalls ?? null;
  if (maxModelCalls !== null) positive(maxModelCalls, 'LOOP_GUARD_MAX_MODEL_CALLS', 10000);
  const budgetWarningRatio = options.budgetWarningRatio ?? 0.8;
  if (!Number.isFinite(budgetWarningRatio) || budgetWarningRatio <= 0 || budgetWarningRatio >= 1) {
    throw failure('INVALID_LOOP_GUARD_BUDGET_RATIO');
  }
  const minBudgetForWarning = positive(options.minBudgetForWarning ?? 5, 'LOOP_GUARD_MIN_BUDGET', 10000);

  let used = false;
  let modelCallsUsed = 0;
  let mutationEpoch = 0;
  let errorStreak = 0;
  let warnedBudget = false;
  let warnedFinalTurn = false;
  const recentCalls: RecordedCall[] = [];
  const pendingCalls = new Map<string, PendingCallMeta>();
  const blockedCalls = new Map<string, BlockedCallMeta>();
  const pendingNotes: string[] = [];

  const resetRunState = () => {
    modelCallsUsed = 0;
    mutationEpoch = 0;
    errorStreak = 0;
    warnedBudget = false;
    warnedFinalTurn = false;
    recentCalls.length = 0;
    pendingCalls.clear();
    blockedCalls.clear();
    pendingNotes.length = 0;
  };

  const countRepeatedFailures = (fingerprint: string, effect: ValidatedCall['effect']): { count: number; lastErrorCode?: string } => {
    let count = 0;
    let lastErrorCode: string | undefined;
    for (const entry of recentCalls) {
      if (entry.fingerprint === fingerprint && matchesSameFailureEpoch(entry, effect, mutationEpoch)) {
        count++;
        if (entry.errorCode) lastErrorCode = entry.errorCode;
      }
    }
    return { count, lastErrorCode };
  };

  const pushRecent = (entry: RecordedCall) => {
    recentCalls.push(entry);
    if (recentCalls.length > windowSize) recentCalls.shift();
  };

  const queueNote = (note: string) => {
    if (!pendingNotes.includes(note)) pendingNotes.push(note);
  };

  return {
    id: 'coding/loop-guard',
    apiVersion: 1,
    setup(api) {
      if (used) throw failure('PLUGIN_ALREADY_USED');
      used = true;

      api.observe(event => {
        if (event.type === 'run.start') {
          resetRunState();
        } else if (event.type === 'model.start') {
          modelCallsUsed++;
        } else if (event.type === 'run.end') {
          resetRunState();
        }
      });

      api.hook('authorizeTool', (call, ctx) => {
        const key = callKey({ agentId: ctx.agentId, runId: ctx.runId, assistantId: call.assistantId, callId: call.callId });
        const fingerprint = fingerprintCall(call.name, call.arguments);
        const targetPath = extractTargetPath(call.arguments);

        if (blockRepeatThreshold !== null) {
          const { count, lastErrorCode } = countRepeatedFailures(fingerprint, call.effect);
          if (count >= blockRepeatThreshold) {
            const guidance = buildPivotGuidance(call.name, lastErrorCode, targetPath);
            const message = `Blocked repeated failing call to ${call.name} (${count} prior identical failures${lastErrorCode ? `, last error: ${lastErrorCode}` : ''}). ${guidance}`;
            blockedCalls.set(key, { toolName: call.name, repeatCount: count, lastErrorCode, guidance });
            emitIntervention(options.onIntervention, {
              kind: 'repeated_call_blocked',
              runId: ctx.runId,
              toolName: call.name,
              repeatCount: count,
              errorCode: lastErrorCode,
              message,
            });
            return { action: 'deny', reason: message };
          }
        }

        pendingCalls.set(key, {
          name: call.name,
          effect: call.effect,
          fingerprint,
          mutationEpoch,
          targetPath,
        });
        return { action: 'allow' };
      });

      api.hook('mapToolResult', (result, ctx) => {
        const key = callKey({ agentId: ctx.agentId, runId: ctx.runId, assistantId: result.assistantId, callId: result.callId });
        const blocked = blockedCalls.get(key);
        if (blocked) {
          blockedCalls.delete(key);
          errorStreak++;
          queueNote(
            `Repeated failing call to "${clip(blocked.toolName, 64)}" was blocked after ${blocked.repeatCount} identical failures${blocked.lastErrorCode ? ` (${blocked.lastErrorCode})` : ''}. ${blocked.guidance}`,
          );
          return JSON.stringify({
            ok: false,
            code: 'LOOP_GUARD_BLOCKED',
            detail: {
              tool: clip(blocked.toolName, 64),
              repeatCount: blocked.repeatCount,
              ...(blocked.lastErrorCode ? { lastErrorCode: clip(blocked.lastErrorCode, 64) } : {}),
              guidance: blocked.guidance,
            },
          });
        }

        const pending = pendingCalls.get(key);
        pendingCalls.delete(key);
        const { outcome, errorCode } = classifyToolResult(result);

        if (outcome === 'ok') {
          errorStreak = 0;
          if (pending?.effect === 'write') mutationEpoch++;
          if (pending) {
            pushRecent({
              name: pending.name,
              effect: pending.effect,
              fingerprint: pending.fingerprint,
              mutationEpoch: pending.mutationEpoch,
              targetPath: pending.targetPath,
              outcome: 'ok',
            });
          }
          return result.content;
        }

        errorStreak++;
        if (pending) {
          pushRecent({
            name: pending.name,
            effect: pending.effect,
            fingerprint: pending.fingerprint,
            mutationEpoch: pending.mutationEpoch,
            targetPath: pending.targetPath,
            outcome,
            errorCode,
          });

          const { count } = countRepeatedFailures(pending.fingerprint, pending.effect);
          if (count >= nudgeRepeatThreshold) {
            const guidance = buildPivotGuidance(pending.name, errorCode, pending.targetPath);
            const message = `Tool "${clip(pending.name, 64)}" has failed ${count} times with identical arguments${errorCode ? ` (${errorCode})` : ''}. ${guidance}`;
            queueNote(message);
            emitIntervention(options.onIntervention, {
              kind: 'repeated_call_nudge',
              runId: ctx.runId,
              toolName: pending.name,
              repeatCount: count,
              errorCode,
              message,
            });
            return result.content;
          }
        }

        if (errorStreakThreshold !== null && errorStreak >= errorStreakThreshold && errorStreak % errorStreakThreshold === 0) {
          const recentErrors = recentCalls
            .slice(-errorStreakThreshold)
            .filter(entry => entry.outcome !== 'ok')
            .map(entry => `${entry.name}${entry.errorCode ? `(${entry.errorCode})` : ''}`);
          const summary = recentErrors.length > 0 ? ` Recent failures: ${recentErrors.join(', ')}.` : '';
          const message = `${errorStreak} consecutive tool calls have failed.${summary} Pause, re-examine your root-cause hypothesis from fresh evidence, and switch to a different strategy before making further edits.`;
          queueNote(message);
          emitIntervention(options.onIntervention, {
            kind: 'error_streak_nudge',
            runId: ctx.runId,
            toolName: pending?.name,
            errorStreak,
            errorCode,
            message,
          });
        }

        return result.content;
      });

      api.hook('beforeModel', (messages, ctx) => {
        if (maxModelCalls !== null && maxModelCalls >= minBudgetForWarning && modelCallsUsed > 0) {
          const remaining = maxModelCalls - modelCallsUsed;
          const threshold = Math.max(1, Math.floor(maxModelCalls * budgetWarningRatio));
          if (remaining === 1 && !warnedFinalTurn) {
            warnedFinalTurn = true;
            warnedBudget = true;
            const message = `Model turn budget nearly exhausted (${modelCallsUsed}/${maxModelCalls} used, 1 turn remaining). Avoid starting new risky edits; finalize your answer now and clearly report verified results and any remaining work.`;
            queueNote(message);
            emitIntervention(options.onIntervention, {
              kind: 'budget_warning',
              runId: ctx.runId,
              modelCallsUsed,
              maxModelCalls,
              message,
            });
          } else if (modelCallsUsed >= threshold && remaining > 1 && !warnedBudget) {
            warnedBudget = true;
            const message = `Model turn budget awareness: ${modelCallsUsed}/${maxModelCalls} model turns used (${remaining} remaining). Prioritize verifying existing changes and converging cleanly.`;
            queueNote(message);
            emitIntervention(options.onIntervention, {
              kind: 'budget_warning',
              runId: ctx.runId,
              modelCallsUsed,
              maxModelCalls,
              message,
            });
          }
        }

        if (pendingNotes.length === 0) return messages;
        const body = pendingNotes.splice(0, pendingNotes.length).map(note => `- ${note}`).join('\n');
        return [
          ...messages,
          {
            id: `loop-guard:${globalThis.crypto.randomUUID()}`,
            role: 'user',
            content: `[Harness Loop Guard]\n${body}`,
          },
        ];
      });
    },
    dispose() {
      resetRunState();
    },
  };
}
