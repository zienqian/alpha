import type { JsonObject } from "@alpha/adk/core";
import type { SessionTurn } from "@alpha/adk-session";
import type { PlanItem, PlanItemStatus, SessionPlan } from "../chat/contracts";
import { displayText } from "./tool-records";

const MAX_PLAN_ITEMS = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPlanItemStatus(value: unknown): value is PlanItemStatus {
  return value === "pending" || value === "in_progress" || value === "completed" || value === "cancelled";
}

export function restoreSessionPlan(raw: unknown): SessionPlan | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return undefined;
  const seen = new Set<string>();
  const items: PlanItem[] = [];
  for (let i = 0; i < raw.items.length && items.length < MAX_PLAN_ITEMS; i++) {
    const entry = raw.items[i];
    if (!isRecord(entry) || typeof entry.step !== "string" || !isPlanItemStatus(entry.status)) continue;
    const step = displayText(entry.step, 240);
    if (!step) continue;
    const rawId = typeof entry.id === "string" ? displayText(entry.id, 64) : "";
    let id = rawId || `step-${items.length + 1}`;
    if (seen.has(id)) {
      let suffix = 2;
      while (seen.has(`${id}-${suffix}`)) suffix++;
      id = `${id}-${suffix}`;
    }
    seen.add(id);
    items.push({ id, step, status: entry.status });
  }
  if (items.length === 0) return undefined;
  const explanation = typeof raw.explanation === "string" ? displayText(raw.explanation, 400) : "";
  const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt.trim()
    ? raw.updatedAt.trim()
    : new Date().toISOString();
  return {
    ...(explanation ? { explanation } : {}),
    items,
    updatedAt,
  };
}

export function serializeSessionPlan(plan: SessionPlan | undefined): JsonObject | undefined {
  if (!plan || plan.items.length === 0) return undefined;
  return {
    ...(plan.explanation ? { explanation: plan.explanation } : {}),
    items: plan.items.map(item => ({ id: item.id, step: item.step, status: item.status })),
    updatedAt: plan.updatedAt,
  };
}

/**
 * Reconstructs the latest session plan from committed turn history (newest-first).
 * Returns undefined if no update_plan call succeeded or if the latest call cleared the plan.
 */
export function extractPlanFromTurns(turns: readonly SessionTurn[]): SessionPlan | undefined {
  for (let t = turns.length - 1; t >= 0; t--) {
    const turn = turns[t]!;
    const planCallIds = new Set<string>();
    for (const message of turn.messages) {
      if (message.role === "assistant" && Array.isArray(message.toolCalls)) {
        for (const call of message.toolCalls) {
          if (call.name === "update_plan") {
            planCallIds.add(`${message.id}:${call.id}`);
          }
        }
      }
    }
    if (planCallIds.size === 0) continue;
    for (let m = turn.messages.length - 1; m >= 0; m--) {
      const message = turn.messages[m]!;
      if (message.role !== "toolResult" || message.execution !== "succeeded") continue;
      if (!planCallIds.has(`${message.assistantId}:${message.callId}`)) continue;
      try {
        const parsed = JSON.parse(message.content) as unknown;
        if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.data)) continue;
        if (parsed.data.cleared === true) return undefined;
        const restored = restoreSessionPlan({
          explanation: parsed.data.explanation,
          items: parsed.data.items,
          updatedAt: turn.committedAt,
        });
        if (restored) return restored;
      } catch {
        continue;
      }
    }
  }
  return undefined;
}
