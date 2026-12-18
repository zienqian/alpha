import type { JsonObject, Plugin, ToolResultMessage, ValidatedCall } from '@alpha/adk/core';
import { callKey } from '../context';
import { clip, failure, positive } from '../internal';
import { runProcess } from '../process/run-command';
import { commandEnv, selectShell, shellArgs } from '../process/shell';
import type {
  LifecycleHookExecution,
  LifecycleHookRule,
  LifecycleHooksOptions,
} from './contracts';
import { matchesHookTool } from './load';

interface PendingHookCall {
  readonly name: string;
  readonly effect: ValidatedCall['effect'];
  readonly arguments: JsonObject;
}

interface BlockedHookCall {
  readonly toolName: string;
  readonly hookId: string;
  readonly reason: string;
}

interface HookJsonResponse {
  readonly decision?: 'allow' | 'block' | 'deny';
  readonly reason?: string;
  readonly additionalContext?: string;
  readonly continue?: boolean;
  readonly stopReason?: string;
}

const DEFAULT_HOOK_TIMEOUT_MS = 15_000;
const DEFAULT_HOOK_MAX_OUTPUT_BYTES = 16_384;
const MAX_FEEDBACK_BYTES = 2_048;
const MAX_TOOL_RESULT_STDIN_BYTES = 16_384;

function parseHookJsonStdout(stdout: string): HookJsonResponse | undefined {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const rawDecision = typeof parsed.decision === 'string' ? parsed.decision.toLowerCase() : undefined;
    const decision = rawDecision === 'allow' || rawDecision === 'block' || rawDecision === 'deny'
      ? rawDecision
      : undefined;
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
      ? parsed.reason.trim()
      : undefined;
    const additionalContext = typeof parsed.additionalContext === 'string' && parsed.additionalContext.trim()
      ? parsed.additionalContext.trim()
      : undefined;
    const cont = typeof parsed.continue === 'boolean' ? parsed.continue : undefined;
    const stopReason = typeof parsed.stopReason === 'string' && parsed.stopReason.trim()
      ? parsed.stopReason.trim()
      : undefined;
    return { decision, reason, additionalContext, continue: cont, stopReason };
  } catch {
    return undefined;
  }
}

function resolveHookId(rule: LifecycleHookRule, index: number): string {
  return rule.id ?? `${rule.event}#${index + 1}`;
}

function emitHookEvent(
  handler: LifecycleHooksOptions['onHookEvent'],
  execution: LifecycleHookExecution,
): void {
  if (!handler) return;
  try {
    handler(Object.freeze(execution));
  } catch {
    // Observation callbacks must never disrupt agent execution.
  }
}

function attachHookFeedback(content: string, feedback: readonly string[]): string {
  if (feedback.length === 0) return content;
  try {
    const parsed = JSON.parse(content) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const existing = Array.isArray(record.hookFeedback) ? record.hookFeedback : [];
      return JSON.stringify({ ...record, hookFeedback: [...existing, ...feedback] });
    }
  } catch {
    // Non-JSON tool output: append readable feedback block below.
  }
  return `${content}\n\n[Hook Feedback]\n${feedback.map(line => `- ${line}`).join('\n')}`;
}

/**
 * Deterministic lifecycle hooks plugin supporting PreToolUse, PostToolUse, and Stop shell commands.
 * - PreToolUse runs in authorizeTool (before approval prompts); exit code 2 or JSON `{ decision: "block" }` blocks the tool cleanly.
 * - PostToolUse runs in mapToolResult after tool execution; stdout/exit-2 feedback is surfaced cleanly to the model.
 * - Stop runs asynchronously on run.end with bounded timeouts and clean disposal on agent close.
 */
export function createLifecycleHooksPlugin<C = unknown>(options: LifecycleHooksOptions): Plugin<C> {
  const defaultTimeoutMs = positive(options.defaultTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS, 'HOOK_DEFAULT_TIMEOUT', 120_000);
  const maxOutputBytes = positive(options.maxOutputBytes ?? DEFAULT_HOOK_MAX_OUTPUT_BYTES, 'HOOK_OUTPUT_LIMIT', 256 * 1024);
  const shell = selectShell({ configured: options.shell });
  const preHooks = options.hooks.filter(rule => rule.event === 'PreToolUse');
  const postHooks = options.hooks.filter(rule => rule.event === 'PostToolUse');
  const stopHooks = options.hooks.filter(rule => rule.event === 'Stop');

  let used = false;
  const pendingCalls = new Map<string, PendingHookCall>();
  const blockedCalls = new Map<string, BlockedHookCall>();
  const pendingNotes: string[] = [];
  const activeStopControllers = new Set<AbortController>();
  const activeStopTasks = new Set<Promise<void>>();

  const resetRunState = () => {
    pendingCalls.clear();
    blockedCalls.clear();
    pendingNotes.length = 0;
  };

  const queueNote = (note: string) => {
    const clipped = clip(note, MAX_FEEDBACK_BYTES);
    if (clipped && !pendingNotes.includes(clipped)) pendingNotes.push(clipped);
  };

  const executeHook = async (
    rule: LifecycleHookRule,
    index: number,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    const hookId = resolveHookId(rule, index);
    if (!shell) {
      return { hookId, durationMs: 0, outcome: { status: 'not_started' as const, code: 'SHELL_UNAVAILABLE' } };
    }
    const timeoutMs = rule.timeoutMs ?? defaultTimeoutMs;
    const env = commandEnv({
      ALPHACODE_HOOK_EVENT: rule.event,
      ALPHACODE_WORKSPACE: options.cwd,
      ...(typeof payload.toolName === 'string' ? { ALPHACODE_HOOK_TOOL: payload.toolName } : {}),
      ...(typeof payload.runId === 'string' ? { ALPHACODE_RUN_ID: payload.runId } : {}),
    });
    const startedAt = Date.now();
    const commandText = shell.family === 'powershell'
      ? `$global:LASTEXITCODE = 0\n${rule.command}\n$__alphaHookOk = $?\nif ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\nif (-not $__alphaHookOk) { exit 1 }`
      : rule.command;
    const outcome = await runProcess(shell.path, shellArgs(shell, commandText), {
      cwd: options.cwd,
      env,
      stdin: JSON.stringify(payload),
      timeoutMs,
      maxOutputBytes,
      outputMode: 'head-tail',
      signal,
      windowsVerbatimArguments: shell.family === 'cmd',
    });
    return { hookId, durationMs: Math.max(0, Date.now() - startedAt), outcome };
  };

  const runStopHooks = (runId: string, status: string) => {
    if (stopHooks.length === 0 || !shell) return;
    const controller = new AbortController();
    activeStopControllers.add(controller);
    const task = (async () => {
      try {
        for (let i = 0; i < stopHooks.length; i++) {
          if (controller.signal.aborted) break;
          const rule = stopHooks[i]!;
          const { hookId, durationMs, outcome } = await executeHook(
            rule,
            i,
            { event: 'Stop', cwd: options.cwd, runId, status },
            controller.signal,
          );
          if (outcome.status === 'exited') {
            emitHookEvent(options.onHookEvent, {
              event: 'Stop',
              hookId,
              command: rule.command,
              source: rule.source,
              runId,
              durationMs,
              outcome: outcome.exitCode === 0 ? 'allow' : 'error',
              exitCode: outcome.exitCode,
              ...(outcome.exitCode !== 0 && outcome.stderr.trim()
                ? { reason: clip(outcome.stderr.trim(), 512) }
                : {}),
            });
          } else {
            const code = outcome.status === 'backgrounded' ? 'COMMAND_BACKGROUNDED' : outcome.code;
            emitHookEvent(options.onHookEvent, {
              event: 'Stop',
              hookId,
              command: rule.command,
              source: rule.source,
              runId,
              durationMs,
              outcome: code === 'COMMAND_TIMEOUT' ? 'timeout' : 'error',
              reason: code,
            });
          }
        }
      } catch {
        // Stop hooks are observational and must never crash runtime shutdown.
      } finally {
        activeStopControllers.delete(controller);
      }
    })();
    activeStopTasks.add(task);
    void task.finally(() => { activeStopTasks.delete(task); });
  };

  return {
    id: 'coding/lifecycle-hooks',
    apiVersion: 1,
    setup(api) {
      if (used) throw failure('PLUGIN_ALREADY_USED');
      used = true;

      api.observe(event => {
        if (event.type === 'run.start') {
          resetRunState();
        } else if (event.type === 'run.end') {
          resetRunState();
          runStopHooks(event.runId, event.status);
        }
      });

      api.hook('authorizeTool', async (call, ctx) => {
        const key = callKey({ agentId: ctx.agentId, runId: ctx.runId, assistantId: call.assistantId, callId: call.callId });
        if (postHooks.length > 0) {
          pendingCalls.set(key, { name: call.name, effect: call.effect, arguments: call.arguments });
        }
        if (preHooks.length === 0 || !shell) return { action: 'allow' };

        for (let i = 0; i < preHooks.length; i++) {
          const rule = preHooks[i]!;
          if (!matchesHookTool(rule.matcher, call.name)) continue;
          if (ctx.signal.aborted) return { action: 'deny', reason: 'Aborted before PreToolUse hook.' };

          const { hookId, durationMs, outcome } = await executeHook(
            rule,
            i,
            {
              event: 'PreToolUse',
              cwd: options.cwd,
              runId: ctx.runId,
              callId: call.callId,
              toolName: call.name,
              toolEffect: call.effect,
              toolInput: call.arguments,
            },
            ctx.signal,
          );

          if (outcome.status !== 'exited') {
            const code = outcome.status === 'backgrounded' ? 'COMMAND_BACKGROUNDED' : outcome.code;
            const isTimeout = code === 'COMMAND_TIMEOUT';
            const reason = isTimeout
              ? `PreToolUse hook "${hookId}" timed out.`
              : `PreToolUse hook "${hookId}" failed (${code}).`;
            emitHookEvent(options.onHookEvent, {
              event: 'PreToolUse',
              hookId,
              command: rule.command,
              source: rule.source,
              runId: ctx.runId,
              toolName: call.name,
              callId: call.callId,
              durationMs,
              outcome: isTimeout ? 'timeout' : 'error',
              reason,
            });
            if (rule.failClosed || code === 'COMMAND_CANCELLED' || code === 'CANCELLED') {
              blockedCalls.set(key, { toolName: call.name, hookId, reason });
              pendingCalls.delete(key);
              return { action: 'deny', reason };
            }
            continue;
          }

          const parsed = parseHookJsonStdout(outcome.stdout);
          const blockedByExit = outcome.exitCode === 2;
          const blockedByJson = parsed?.decision === 'block' || parsed?.decision === 'deny' || parsed?.continue === false;

          if (blockedByExit || blockedByJson) {
            const rawReason = parsed?.reason
              ?? parsed?.stopReason
              ?? (outcome.stderr.trim() || outcome.stdout.trim())
              ?? `Blocked by PreToolUse hook "${hookId}".`;
            const reason = clip(rawReason, MAX_FEEDBACK_BYTES);
            blockedCalls.set(key, { toolName: call.name, hookId, reason });
            pendingCalls.delete(key);
            emitHookEvent(options.onHookEvent, {
              event: 'PreToolUse',
              hookId,
              command: rule.command,
              source: rule.source,
              runId: ctx.runId,
              toolName: call.name,
              callId: call.callId,
              durationMs,
              outcome: 'block',
              exitCode: outcome.exitCode,
              reason,
            });
            return { action: 'deny', reason };
          }

          if (outcome.exitCode !== 0) {
            const reason = clip(
              outcome.stderr.trim() || `PreToolUse hook "${hookId}" exited with code ${outcome.exitCode}.`,
              MAX_FEEDBACK_BYTES,
            );
            emitHookEvent(options.onHookEvent, {
              event: 'PreToolUse',
              hookId,
              command: rule.command,
              source: rule.source,
              runId: ctx.runId,
              toolName: call.name,
              callId: call.callId,
              durationMs,
              outcome: 'error',
              exitCode: outcome.exitCode,
              reason,
            });
            if (rule.failClosed) {
              blockedCalls.set(key, { toolName: call.name, hookId, reason });
              pendingCalls.delete(key);
              return { action: 'deny', reason };
            }
            continue;
          }

          if (parsed?.additionalContext) {
            const contextNote = clip(parsed.additionalContext, MAX_FEEDBACK_BYTES);
            queueNote(`[PreToolUse ${hookId} on ${call.name}] ${contextNote}`);
            emitHookEvent(options.onHookEvent, {
              event: 'PreToolUse',
              hookId,
              command: rule.command,
              source: rule.source,
              runId: ctx.runId,
              toolName: call.name,
              callId: call.callId,
              durationMs,
              outcome: 'feedback',
              exitCode: 0,
              additionalContext: contextNote,
            });
          } else {
            emitHookEvent(options.onHookEvent, {
              event: 'PreToolUse',
              hookId,
              command: rule.command,
              source: rule.source,
              runId: ctx.runId,
              toolName: call.name,
              callId: call.callId,
              durationMs,
              outcome: 'allow',
              exitCode: 0,
            });
          }
        }

        return { action: 'allow' };
      });

      api.hook('mapToolResult', async (result: Readonly<ToolResultMessage>, ctx) => {
        const key = callKey({ agentId: ctx.agentId, runId: ctx.runId, assistantId: result.assistantId, callId: result.callId });
        const blocked = blockedCalls.get(key);
        if (blocked) {
          blockedCalls.delete(key);
          pendingCalls.delete(key);
          queueNote(`PreToolUse hook "${blocked.hookId}" blocked ${blocked.toolName}: ${blocked.reason}`);
          return JSON.stringify({
            ok: false,
            code: 'HOOK_BLOCKED',
            detail: {
              tool: clip(blocked.toolName, 64),
              hookId: clip(blocked.hookId, 64),
              reason: blocked.reason,
            },
          });
        }

        const pending = pendingCalls.get(key);
        pendingCalls.delete(key);

        if (postHooks.length === 0 || !shell || !pending) return result.content;
        if (result.execution === 'denied' || result.execution === 'not_executed') return result.content;

        const toolName = pending.name;
        const feedbackItems: string[] = [];
        for (let i = 0; i < postHooks.length; i++) {
          const rule = postHooks[i]!;
          if (!matchesHookTool(rule.matcher, toolName)) continue;
          if (ctx.signal.aborted) break;

          const { hookId, durationMs, outcome } = await executeHook(
            rule,
            i,
            {
              event: 'PostToolUse',
              cwd: options.cwd,
              runId: ctx.runId,
              callId: result.callId,
              toolName,
              toolEffect: pending.effect,
              toolInput: pending.arguments,
              toolExecution: result.execution,
              toolResult: clip(result.content, MAX_TOOL_RESULT_STDIN_BYTES),
            },
            ctx.signal,
          );

          if (outcome.status !== 'exited') {
            const code = outcome.status === 'backgrounded' ? 'COMMAND_BACKGROUNDED' : outcome.code;
            const isTimeout = code === 'COMMAND_TIMEOUT';
            emitHookEvent(options.onHookEvent, {
              event: 'PostToolUse',
              hookId,
              command: rule.command,
              source: rule.source,
              runId: ctx.runId,
              toolName,
              callId: result.callId,
              durationMs,
              outcome: isTimeout ? 'timeout' : 'error',
              reason: code,
            });
            continue;
          }

          const parsed = parseHookJsonStdout(outcome.stdout);
          if (outcome.exitCode === 2) {
            const text = clip(
              parsed?.additionalContext ?? parsed?.reason ?? (outcome.stderr.trim() || outcome.stdout.trim()),
              MAX_FEEDBACK_BYTES,
            );
            if (text) {
              feedbackItems.push(`[${hookId}] ${text}`);
              queueNote(`[PostToolUse ${hookId} on ${toolName}] ${text}`);
            }
            emitHookEvent(options.onHookEvent, {
              event: 'PostToolUse',
              hookId,
              command: rule.command,
              source: rule.source,
              runId: ctx.runId,
              toolName,
              callId: result.callId,
              durationMs,
              outcome: 'feedback',
              exitCode: outcome.exitCode,
              ...(text ? { additionalContext: text } : {}),
            });
            continue;
          }

          if (outcome.exitCode !== 0) {
            emitHookEvent(options.onHookEvent, {
              event: 'PostToolUse',
              hookId,
              command: rule.command,
              source: rule.source,
              runId: ctx.runId,
              toolName,
              callId: result.callId,
              durationMs,
              outcome: 'error',
              exitCode: outcome.exitCode,
              ...(outcome.stderr.trim() ? { reason: clip(outcome.stderr.trim(), 512) } : {}),
            });
            continue;
          }

          const stdoutTrimmed = outcome.stdout.trim();
          const feedbackText = parsed
            ? (parsed.additionalContext ?? parsed.reason)
            : (stdoutTrimmed && stdoutTrimmed !== '{}' ? stdoutTrimmed : undefined);
          if (feedbackText) {
            const clippedFeedback = clip(feedbackText, MAX_FEEDBACK_BYTES);
            feedbackItems.push(`[${hookId}] ${clippedFeedback}`);
            emitHookEvent(options.onHookEvent, {
              event: 'PostToolUse',
              hookId,
              command: rule.command,
              source: rule.source,
              runId: ctx.runId,
              toolName,
              callId: result.callId,
              durationMs,
              outcome: 'feedback',
              exitCode: 0,
              additionalContext: clippedFeedback,
            });
          } else {
            emitHookEvent(options.onHookEvent, {
              event: 'PostToolUse',
              hookId,
              command: rule.command,
              source: rule.source,
              runId: ctx.runId,
              toolName,
              callId: result.callId,
              durationMs,
              outcome: 'allow',
              exitCode: 0,
            });
          }
        }

        return attachHookFeedback(result.content, feedbackItems);
      });

      api.hook('beforeModel', messages => {
        if (pendingNotes.length === 0) return messages;
        const body = pendingNotes.splice(0, pendingNotes.length).map(note => `- ${note}`).join('\n');
        return [
          ...messages,
          {
            id: `lifecycle-hooks:${globalThis.crypto.randomUUID()}`,
            role: 'user',
            content: `[Lifecycle Hooks]\n${body}`,
          },
        ];
      });
    },
    async dispose() {
      resetRunState();
      for (const controller of activeStopControllers) controller.abort();
      activeStopControllers.clear();
      if (activeStopTasks.size > 0) {
        await Promise.allSettled([...activeStopTasks]);
        activeStopTasks.clear();
      }
    },
  };
}
