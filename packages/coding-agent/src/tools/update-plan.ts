import { createTool, type ToolContext } from '@alpha/adk/core';
import { z } from 'zod';
import type { CodingContext, PlanItem, PlanItemStatus, SessionPlan } from '../contracts';
import { emitCodingEvent } from '../context';
import { checkSignal, clip } from '../internal';
import { result, type Prepare } from './shared';

const PLAN_STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'] as const;
const MAX_PLAN_ITEMS = 20;
const MAX_STEP_CHARS = 240;
const MAX_EXPLANATION_CHARS = 400;
const MAX_ID_CHARS = 64;

function sanitizeText(value: string, maxChars: number): string {
  // eslint-disable-next-line no-control-regex -- Strip terminal/control characters from plan entries.
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  return clip(cleaned, maxChars);
}

export function isPlanItemStatus(value: unknown): value is PlanItemStatus {
  return value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'cancelled';
}

export function normalizeSessionPlan(raw: unknown): SessionPlan | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.items)) return null;
  const seen = new Set<string>();
  const items: PlanItem[] = [];
  for (let i = 0; i < record.items.length && items.length < MAX_PLAN_ITEMS; i++) {
    const entry = record.items[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.step !== 'string' || !isPlanItemStatus(item.status)) continue;
    const step = sanitizeText(item.step, MAX_STEP_CHARS);
    if (!step) continue;
    const rawId = typeof item.id === 'string' ? sanitizeText(item.id, MAX_ID_CHARS) : '';
    let id = rawId || `step-${items.length + 1}`;
    if (seen.has(id)) {
      let suffix = 2;
      while (seen.has(`${id}-${suffix}`)) suffix++;
      id = clip(`${id}-${suffix}`, MAX_ID_CHARS);
    }
    seen.add(id);
    items.push(Object.freeze({ id, step, status: item.status }));
  }
  if (items.length === 0) return null;
  const explanation = typeof record.explanation === 'string' ? sanitizeText(record.explanation, MAX_EXPLANATION_CHARS) : '';
  const updatedAt = typeof record.updatedAt === 'string' && record.updatedAt.trim()
    ? record.updatedAt.trim()
    : new Date().toISOString();
  return Object.freeze({
    ...(explanation ? { explanation } : {}),
    items: Object.freeze(items),
    updatedAt,
  });
}

export function summarizePlanCounts(items: readonly PlanItem[]) {
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  let cancelled = 0;
  for (const item of items) {
    if (item.status === 'completed') completed++;
    else if (item.status === 'in_progress') inProgress++;
    else if (item.status === 'cancelled') cancelled++;
    else pending++;
  }
  const activeTotal = items.length - cancelled;
  return { total: items.length, activeTotal, completed, inProgress, pending, cancelled };
}

export function formatPlanSummary(plan: Pick<SessionPlan, 'items'>): string {
  if (plan.items.length === 0) return 'Plan cleared.';
  const counts = summarizePlanCounts(plan.items);
  const current = plan.items.find(item => item.status === 'in_progress');
  const numerator = counts.completed;
  const denominator = counts.activeTotal > 0 ? counts.activeTotal : counts.total;
  const base = `${numerator}/${denominator} completed`;
  return current ? `${base} · In progress: ${current.step}` : base;
}

export const prepareUpdatePlan: Prepare = async (_context, args) => ({
  kind: 'read',
  args,
  preview: { type: 'custom', description: 'Update task plan' },
});

export const updatePlanTool = createTool({
  name: 'update_plan',
  effect: 'read',
  description: 'Create, update, or clear the structured task plan for the current coding session. Use for multi-step tasks (3+ steps) to track progress visibly. Keep at most one step in_progress at a time and mark steps completed immediately after verification. Pass an empty plan array to clear the plan.',
  input: z.strictObject({
    explanation: z.string().trim().max(MAX_EXPLANATION_CHARS).optional(),
    plan: z.array(z.strictObject({
      id: z.string().trim().min(1).max(MAX_ID_CHARS).optional(),
      step: z.string().trim().min(1).max(MAX_STEP_CHARS),
      status: z.enum(PLAN_STATUSES),
    })).max(MAX_PLAN_ITEMS),
  }),
  execute(args, ctx: ToolContext<CodingContext>) {
    checkSignal(ctx.signal);
    const updatedAt = new Date().toISOString();
    const explanation = args.explanation ? sanitizeText(args.explanation, MAX_EXPLANATION_CHARS) : '';
    const seen = new Set<string>();
    const items: PlanItem[] = [];
    for (let i = 0; i < args.plan.length; i++) {
      const entry = args.plan[i]!;
      const step = sanitizeText(entry.step, MAX_STEP_CHARS);
      if (!step) continue;
      const rawId = entry.id ? sanitizeText(entry.id, MAX_ID_CHARS) : '';
      let id = rawId || `step-${items.length + 1}`;
      if (seen.has(id)) {
        let suffix = 2;
        while (seen.has(`${id}-${suffix}`)) suffix++;
        id = clip(`${id}-${suffix}`, MAX_ID_CHARS);
      }
      seen.add(id);
      items.push(Object.freeze({ id, step, status: entry.status }));
    }
    const snapshot: SessionPlan = Object.freeze({
      ...(explanation ? { explanation } : {}),
      items: Object.freeze(items),
      updatedAt,
    });
    ctx.app.state.plan = items.length > 0 ? snapshot : null;
    emitCodingEvent(ctx.app, {
      type: 'plan.updated',
      runId: ctx.runId,
      callId: ctx.callId,
      plan: snapshot,
    });
    const counts = summarizePlanCounts(items);
    const warning = counts.inProgress > 1
      ? 'Multiple steps are marked in_progress; keep at most one active step at a time.'
      : undefined;
    return result(ctx, {
      ok: true,
      data: {
        updated: true,
        cleared: items.length === 0,
        summary: formatPlanSummary(snapshot),
        total: counts.total,
        completed: counts.completed,
        inProgress: counts.inProgress,
        pending: counts.pending,
        cancelled: counts.cancelled,
        ...(explanation ? { explanation } : {}),
        ...(warning ? { warning } : {}),
        items: items.map(item => ({ id: item.id, step: item.step, status: item.status })),
      },
    });
  },
});
