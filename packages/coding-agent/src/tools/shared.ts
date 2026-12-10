import type { JsonObject, ToolContext } from '@alpha/adk/core';
import type { CodingContext, CodingPlan, CodingToolResult } from '../contracts';
import { callKey, emitCodingEvent } from '../context';
import { codeOf, encode, failure, type OutputMode } from '../internal';
import { saveFileArtifact } from '../file-artifacts';

export type Prepare = (context: CodingContext, args: JsonObject, signal: AbortSignal) => Promise<CodingPlan> | CodingPlan;
export const result = (ctx: ToolContext<CodingContext>, value: CodingToolResult, mode: OutputMode = 'exact') => encode(value, ctx.app.state.budget, mode);
export const rejected = (ctx: ToolContext<CodingContext>, code: string, detail?: JsonObject) =>
  result(ctx, detail ? { ok: false, code, detail } : { ok: false, code });
export async function readResult(ctx: ToolContext<CodingContext>, operation: () => Promise<JsonObject>, mode: OutputMode = 'exact'): Promise<string> {
  try { return result(ctx, { ok: true, data: await operation() }, mode); }
  catch (cause) { return rejected(ctx, codeOf(cause, 'READ_FAILED')); }
}
export function takePlan(ctx: ToolContext<CodingContext>, kind: CodingPlan['kind']): CodingPlan {
  const key = callKey(ctx), plan = ctx.app.state.plans.get(key);
  ctx.app.state.plans.delete(key);
  if (!plan || plan.kind !== kind) throw failure('PLAN_MISSING');
  return plan;
}
export function recordObservation(observations: Map<string, string>, path: string, revision: string): void {
  observations.delete(path);
  observations.set(path, revision);
  const oldest = observations.keys().next().value;
  if (observations.size > 256 && oldest !== undefined) observations.delete(oldest);
}
export async function executeWrite(ctx: ToolContext<CodingContext>, kind: 'create' | 'edit'): Promise<string> {
  const plan = takePlan(ctx, kind);
  if (plan.rejected) return rejected(ctx, plan.rejected, plan.rejectedDetail);
  if (!plan.write) throw failure('PLAN_MISSING');
  const outcome = await ctx.app.hands.writeFile(plan.write, ctx.signal);
  if (outcome.status === 'unknown') throw failure(outcome.code);
  if (outcome.status === 'rejected') {
    const detail = outcome.code === 'FILE_CONFLICT'
      ? { path: plan.write.path, hint: 'File changed on disk before writing. Re-read with read_file and re-apply the edit.' }
      : undefined;
    return rejected(ctx, outcome.code, detail);
  }
  recordObservation(ctx.app.state.observations, plan.write.path, outcome.revision);
  emitCodingEvent(ctx.app, { type: 'file.changed', runId: ctx.runId, callId: ctx.callId,
    path: plan.write.path, beforeRevision: plan.write.expectedRevision, afterRevision: outcome.revision,
    ...(plan.beforeContent !== undefined ? { beforeContent: plan.beforeContent } : {}),
    afterContent: plan.write.content });
  const evidence = await saveFileArtifact(ctx, plan.write, outcome.revision);
  return result(ctx, { ok: true, data: kind === 'create'
    ? { path: plan.write.path, created: true, afterRevision: outcome.revision, ...evidence }
    : { path: plan.write.path, changed: true, beforeRevision: plan.write.expectedRevision, afterRevision: outcome.revision,
      ...(plan.replacements !== undefined ? { replacements: plan.replacements } : {}),
      ...(plan.editsApplied !== undefined && plan.editsApplied > 1 ? { editsApplied: plan.editsApplied } : {}),
      ...(plan.matchStrategy && plan.matchStrategy !== 'exact' ? { matchStrategy: plan.matchStrategy } : {}),
      ...evidence } });
}
