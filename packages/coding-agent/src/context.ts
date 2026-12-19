import type { ToolContext } from '@alpha/adk/core';
import type { CodingContext, CodingContextOptions, CodingEvent } from './contracts';
import { createLocalHandsBackend } from './hands';
import { createBackgroundCommandManager } from './process/background-commands';
import { selectShell } from './process/shell';
import { failure, positive } from './internal';
import { validateSkillMetadata } from './skills/read';
import { normalizeSessionPlan } from './tools/update-plan';
import { maxArtifactBytes } from '@alpha/adk-artifact';

export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
export const DEFAULT_COMMAND_MAX_TIMEOUT_MS = 600_000;

export function createCodingContext<C = undefined>(options: CodingContextOptions<C>): CodingContext<C> {
  if (options.skills !== undefined && !Array.isArray(options.skills)) throw failure('SKILL_INVALID_METADATA');
  const names = new Set<string>();
  const skills = Object.freeze((options.skills ?? []).map(skill => {
    validateSkillMetadata(skill);
    if (names.has(skill.name)) throw failure('SKILL_DUPLICATE_NAME');
    names.add(skill.name);
    return Object.freeze({ ...skill });
  }));
  const budget = Math.min(48 * 1024, positive(options.maxResultBytes ?? 128 * 1024, 'RESULT_LIMIT'));
  if (budget < 4096) throw failure('RESULT_BUDGET_TOO_SMALL');
  const fileAccess = options.fileAccess ?? 'workspace';
  if (fileAccess !== 'workspace' && fileAccess !== 'host') throw failure('INVALID_FILE_ACCESS');
  const commandTimeoutMs = options.commandTimeoutMs === null
    ? null
    : positive(options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS, 'COMMAND_TIMEOUT', 2_147_483_647);
  const commandMaxTimeoutMs = commandTimeoutMs === null
    ? null
    : options.commandMaxTimeoutMs === null
      ? null
      : positive(
          Math.max(commandTimeoutMs, options.commandMaxTimeoutMs ?? Math.max(commandTimeoutMs, DEFAULT_COMMAND_MAX_TIMEOUT_MS)),
          'COMMAND_TIMEOUT',
          2_147_483_647,
        );
  const artifacts = options.artifacts ? Object.freeze({ store: options.artifacts.store, scope: Object.freeze({ ...options.artifacts.scope }),
    maxOutputBytes: positive(options.artifacts.maxOutputBytes ?? maxArtifactBytes, 'ARTIFACT_LIMIT', maxArtifactBytes) }) : undefined;
  const shell = options.hands
    ? (options.hands.shell ?? null)
    : selectShell({ configured: options.shell });
  const bgOpts = typeof options.backgroundCommands === 'object' ? options.backgroundCommands : undefined;
  const backgroundManager = !options.hands && options.backgroundCommands
    ? createBackgroundCommandManager({
      ...bgOpts,
      onEvent(event) {
        bgOpts?.onEvent?.(event);
        try { void Promise.resolve(options.onEvent?.(Object.freeze({ type: 'background.event', event }))).catch(() => { /* Observation only. */ }); }
        catch { /* Observation only. */ }
      },
      onChanged(tasks) {
        bgOpts?.onChanged?.(tasks);
        try { void Promise.resolve(options.onEvent?.(Object.freeze({ type: 'background.changed', tasks }))).catch(() => { /* Observation only. */ }); }
        catch { /* Observation only. */ }
      },
    })
    : undefined;
  if (backgroundManager) {
    try { bgOpts?.onReady?.(backgroundManager); } catch { /* Observation only. */ }
  }
  const hands = options.hands ?? createLocalHandsBackend(
    options.cwd,
    shell,
    fileAccess,
    commandTimeoutMs,
    options.commandInterceptor,
    options.commandEnv,
    backgroundManager,
  );
  return Object.freeze({
    artifacts, readContext: options.readContext ?? (artifacts ? request => artifacts.store.read(artifacts.scope, request) : undefined),
    skills,
    fileAccess, commandTimeoutMs, commandMaxTimeoutMs,
    cwd: options.cwd, shell, hands,
    ...(backgroundManager ? { backgroundCommands: backgroundManager } : {}),
    ...(options.subagentRunner ? { subagentRunner: options.subagentRunner } : {}),
    data: options.appContext as C,
    controls: Object.freeze({ policy: options.policy, approve: options.approve, onEvent: options.onEvent }),
    state: { budget, plans: new Map(), observations: new Map(), skillReads: new Map(), plan: normalizeSessionPlan(options.initialPlan), used: false },
  });
}

export const callKey = (ctx: Pick<ToolContext<unknown>, 'agentId' | 'runId' | 'assistantId' | 'callId'>) =>
  JSON.stringify([ctx.agentId, ctx.runId, ctx.assistantId, ctx.callId]);

export function emitCodingEvent(context: CodingContext, event: CodingEvent): void {
  try { void Promise.resolve(context.controls.onEvent?.(Object.freeze(event))).catch(() => { /* Observation only. */ }); }
  catch { /* Observation cannot rewrite an effect. */ }
}
