import { randomUUID } from "node:crypto";
import type {
  PersonalScheduleRecord,
  PersonalScheduleRunRecord,
  PersonalScheduleRunStatus,
  PersonalScheduleView,
  PersonalTaskRecord,
} from "./contracts";
import type { PersonalOrchestrator, WorkerEventNotice } from "./orchestrator";
import type { PersonalStore } from "./store";
import { computeNextRunAt, parseScheduleExpression } from "./schedule-expression";

export { computeNextRunAt, parseScheduleExpression } from "./schedule-expression";
export type { ParsedScheduleKind, ParsedSchedule, ParseScheduleResult } from "./schedule-expression";

const defaultPollIntervalMs = 30_000;

interface SchedulePayload {
  expression: string;
  lastRunStatus?: PersonalScheduleRunStatus;
  lastTaskId?: string;
  sourceSessionId?: string;
  sourceSessionTitle?: string;
}

export function parseSchedulePayload(scheduleJson: string): SchedulePayload {
  try {
    const parsed = JSON.parse(scheduleJson) as Record<string, unknown>;
    const expression = typeof parsed.expression === "string" ? parsed.expression.trim() : "";
    const status = parsed.lastRunStatus;
    const lastRunStatus: PersonalScheduleRunStatus | undefined =
      status === "idle" || status === "running" || status === "completed" || status === "noop" || status === "failed"
        ? status
        : undefined;
    const lastTaskId = typeof parsed.lastTaskId === "string" && parsed.lastTaskId.trim() ? parsed.lastTaskId.trim() : undefined;
    const sourceSessionId = typeof parsed.sourceSessionId === "string" && parsed.sourceSessionId.trim()
      ? parsed.sourceSessionId.trim().slice(0, 120)
      : undefined;
    const sourceSessionTitle = typeof parsed.sourceSessionTitle === "string" && parsed.sourceSessionTitle.trim()
      ? parsed.sourceSessionTitle.trim().slice(0, 200)
      : undefined;
    return {
      expression,
      ...(lastRunStatus ? { lastRunStatus } : {}),
      ...(lastTaskId ? { lastTaskId } : {}),
      ...(sourceSessionId ? { sourceSessionId } : {}),
      ...(sourceSessionTitle ? { sourceSessionTitle } : {}),
    };
  } catch {
    return { expression: scheduleJson.trim() };
  }
}

export function serializeSchedulePayload(payload: SchedulePayload): string {
  return JSON.stringify({
    expression: payload.expression,
    ...(payload.lastRunStatus ? { lastRunStatus: payload.lastRunStatus } : {}),
    ...(payload.lastTaskId ? { lastTaskId: payload.lastTaskId } : {}),
    ...(payload.sourceSessionId ? { sourceSessionId: payload.sourceSessionId } : {}),
    ...(payload.sourceSessionTitle ? { sourceSessionTitle: payload.sourceSessionTitle } : {}),
  });
}

export function isScheduleNoopResult(summary: string | undefined): boolean {
  if (!summary) return false;
  const trimmed = summary.trim();
  return /^(?:\[NOOP\]|NOOP\b)/i.test(trimmed);
}

export function buildScheduledTaskGoal(schedule: PersonalScheduleRecord): string {
  const quietInstruction = schedule.autoArchiveNoop
    ? "如果检查后没有新变化或无需打扰用户的事项，请直接只回复 `[NOOP]`（可以附带一句简短原因），系统将静默归档；如果有需要关注的发现，请用 2~4 句清晰总结。"
    : "请完成检查后用 2~4 句清晰总结关键发现。";
  return [
    `[定时自动巡检：${schedule.name}]`,
    quietInstruction,
    "",
    schedule.prompt,
  ].join("\n");
}

export interface CreateScheduleInput {
  readonly name: string;
  readonly prompt: string;
  readonly expression: string;
  readonly projectId?: string;
  readonly autoArchiveNoop?: boolean;
  readonly enabled?: boolean;
  readonly sourceSessionId?: string;
  readonly sourceSessionTitle?: string;
}

export interface UpdateScheduleInput {
  readonly name?: string;
  readonly prompt?: string;
  readonly expression?: string;
  readonly projectId?: string | null;
  readonly autoArchiveNoop?: boolean;
  readonly enabled?: boolean;
}

export interface RunScheduleResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly task?: PersonalTaskRecord;
  readonly schedule?: PersonalScheduleView;
}

export interface PersonalScheduler {
  listViews(): PersonalScheduleView[];
  getView(id: string): PersonalScheduleView | undefined;
  create(input: CreateScheduleInput): PersonalScheduleView;
  update(id: string, patch: UpdateScheduleInput): PersonalScheduleView | undefined;
  remove(id: string): boolean;
  runNow(id: string): Promise<RunScheduleResult>;
  tick(now?: Date): Promise<number>;
  reconcileTask(task: PersonalTaskRecord): void;
  /** Returns true when the task event was handled and suppressed (silent NOOP archive). */
  handleTaskEvent(notice: WorkerEventNotice): { matched: boolean; suppressNotice: boolean; scheduleName?: string };
  hasRunningSchedules(): boolean;
  /** Future work keeps the server alive, but must not block an idle reload. */
  hasPendingSchedules(): boolean;
  setSuspended(suspended: boolean): void;
  close(): Promise<void>;
}

export function createPersonalScheduler(options: {
  readonly store: PersonalStore;
  readonly orchestrator: PersonalOrchestrator;
  readonly resolveProjectName: (projectId?: string) => string | undefined;
  readonly onChanged: () => void;
  readonly onSilentNoop?: (schedule: PersonalScheduleRecord, task: PersonalTaskRecord) => void;
  readonly pollIntervalMs?: number;
  readonly now?: () => Date;
}): PersonalScheduler {
  const getNow = options.now ?? (() => new Date());
  const pollMs = options.pollIntervalMs ?? defaultPollIntervalMs;
  const activeTaskToSchedule = new Map<string, string>();
  const runningScheduleIds = new Set<string>();
  const dispatches = new Set<Promise<RunScheduleResult>>();
  let closed = false;
  let suspended = false;
  let ticking = false;
  const recoveringTaskIds = new Set(options.store.listMergeJournals().map(entry => entry.taskId));

  function taskToRunStatus(task: PersonalTaskRecord, autoArchiveNoop: boolean): PersonalScheduleRunStatus {
    if (task.status === "queued" || task.status === "running" || task.status === "waiting_confirm") return "running";
    if (task.status === "completed") {
      return autoArchiveNoop && isScheduleNoopResult(task.resultSummary) ? "noop" : "completed";
    }
    return "failed";
  }

  function toView(record: PersonalScheduleRecord): PersonalScheduleView {
    const payload = parseSchedulePayload(record.scheduleJson);
    const parsed = parseScheduleExpression(payload.expression);
    const running = runningScheduleIds.has(record.id);
    const lastTask = payload.lastTaskId ? options.store.getTask(payload.lastTaskId) : undefined;
    const lastResultSummary = lastTask?.resultSummary?.trim().slice(0, 600) || undefined;
    const links = options.store.listLinks(record.id)
      .filter(link => link.relation === "scheduled_run")
      .slice(0, 5);
    const recentRuns: PersonalScheduleRunRecord[] = [];
    for (const link of links) {
      const task = options.store.getTask(link.toId);
      if (!task) continue;
      recentRuns.push({
        taskId: task.id,
        status: taskToRunStatus(task, record.autoArchiveNoop),
        ...(task.resultSummary?.trim() ? { summary: task.resultSummary.trim().slice(0, 320) } : {}),
        ...(task.outputRef ? { outputRef: task.outputRef } : {}),
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
      });
    }
    return {
      id: record.id,
      name: record.name,
      prompt: record.prompt,
      ...(record.projectId ? { projectId: record.projectId } : {}),
      ...(record.projectId ? { projectName: options.resolveProjectName(record.projectId) } : {}),
      expression: payload.expression,
      valid: parsed.ok,
      autoArchiveNoop: record.autoArchiveNoop,
      enabled: record.enabled,
      ...(record.lastRunAt ? { lastRunAt: record.lastRunAt } : {}),
      ...(record.nextRunAt ? { nextRunAt: record.nextRunAt } : {}),
      lastRunStatus: running ? "running" : (payload.lastRunStatus ?? "idle"),
      ...(payload.lastTaskId ? { lastTaskId: payload.lastTaskId } : {}),
      ...(lastResultSummary ? { lastResultSummary } : {}),
      ...(payload.sourceSessionId ? { sourceSessionId: payload.sourceSessionId } : {}),
      ...(payload.sourceSessionTitle ? { sourceSessionTitle: payload.sourceSessionTitle } : {}),
      ...(recentRuns.length > 0 ? { recentRuns } : {}),
      running,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  function backfillNextRunTimes() {
    const now = getNow();
    for (const record of options.store.listSchedules()) {
      const payload = parseSchedulePayload(record.scheduleJson);
      const parsed = parseScheduleExpression(payload.expression);
      // The service recovers interrupted workers before creating the scheduler.
      // Never leave stale running badges or replay a previously admitted slot.
      if (payload.lastRunStatus === "running" || (payload.lastTaskId && recoveringTaskIds.has(payload.lastTaskId))) {
        const task = payload.lastTaskId ? options.store.getTask(payload.lastTaskId) : undefined;
        const lastRunStatus = task?.status === "completed"
          ? (record.autoArchiveNoop && isScheduleNoopResult(task.resultSummary) ? "noop" : "completed")
          : "failed";
        const due = record.nextRunAt ? Date.parse(record.nextRunAt) : NaN;
        options.store.updateSchedule(record.id, {
          scheduleJson: serializeSchedulePayload({ ...payload, lastRunStatus }),
          ...(!record.enabled ? { nextRunAt: null }
            : !Number.isFinite(due) || due <= now.getTime()
              ? { nextRunAt: computeNextRunAt(payload.expression, now) ?? null } : {}),
        });
      }
      if (!record.enabled || !parsed.ok) {
        if (record.nextRunAt) options.store.updateSchedule(record.id, { nextRunAt: null });
        continue;
      }
      const due = record.nextRunAt ? Date.parse(record.nextRunAt) : NaN;
      // Preserve due slots for catch-up and interval anchors. Re-evaluate future
      // calendar slots under the current timezone and corrected date semantics.
      if (!Number.isFinite(due) || (parsed.kind !== "interval" && due > now.getTime())) {
        options.store.updateSchedule(record.id, { nextRunAt: computeNextRunAt(payload.expression, now) ?? null });
      }
    }
  }

  function dispatchForSchedule(record: PersonalScheduleRecord, now: Date, manual: boolean): Promise<RunScheduleResult> {
    const work = dispatch(record, now, manual);
    dispatches.add(work);
    void work.then(() => dispatches.delete(work), () => dispatches.delete(work));
    return work;
  }

  async function dispatch(record: PersonalScheduleRecord, now: Date, manual: boolean): Promise<RunScheduleResult> {
    if (initialization) await initialization;
    if (closed || suspended) return { ok: false, code: "SCHEDULER_UNAVAILABLE" };
    if (runningScheduleIds.has(record.id)) {
      return { ok: false, code: "SCHEDULE_ALREADY_RUNNING", schedule: toView(record) };
    }
    const payload = parseSchedulePayload(record.scheduleJson);
    if (!parseScheduleExpression(payload.expression).ok) return { ok: false, code: "INVALID_SCHEDULE_EXPRESSION" };
    const nextRunAt = record.enabled ? computeNextRunAt(payload.expression, now) : record.nextRunAt;
    const taskId = randomUUID();
    runningScheduleIds.add(record.id);
    activeTaskToSchedule.set(taskId, record.id);
    const runIso = now.toISOString();

    try {
      // Claim before the first await: worker events can arrive before dispatch
      // returns, and user edits during allocation must never be overwritten.
      options.store.updateSchedule(record.id, {
        lastRunAt: runIso,
        nextRunAt: manual ? (record.enabled ? (record.nextRunAt ?? nextRunAt ?? null) : null) : (nextRunAt ?? null),
        scheduleJson: serializeSchedulePayload({ ...payload, lastRunStatus: "running", lastTaskId: taskId }),
        updatedAt: runIso,
      });
      options.onChanged();
      const task = await options.orchestrator.dispatchTask({
        taskId,
        title: record.name,
        goal: buildScheduledTaskGoal(record),
        kind: "research",
        priority: manual ? "normal" : "background",
        projectId: record.projectId,
      });

      const current = options.store.getSchedule(record.id);
      if (current) {
        options.store.upsertLink({ fromId: record.id, toId: task.id, relation: "scheduled_run", createdAt: runIso });
        options.store.upsertLink({ fromId: task.id, toId: record.id, relation: "triggered_by", createdAt: runIso });
      }
      return { ok: true, task, ...(current ? { schedule: toView(current) } : {}) };
    } catch (error) {
      if (activeTaskToSchedule.delete(taskId)) runningScheduleIds.delete(record.id);
      const code = (error as { code?: string } | undefined)?.code ?? "SCHEDULE_DISPATCH_FAILED";
      const current = options.store.getSchedule(record.id);
      const latest = current ? parseSchedulePayload(current.scheduleJson) : undefined;
      if (latest?.lastTaskId === taskId && latest.lastRunStatus === "running") {
        options.store.updateSchedule(record.id, {
          scheduleJson: serializeSchedulePayload({ ...latest, lastRunStatus: "failed" }),
        });
      }
      options.onChanged();
      return { ok: false, code, schedule: toView(options.store.getSchedule(record.id) ?? record) };
    }
  }

  // Recover Git settlement before deriving persisted schedule outcomes. Without
  // this barrier a successfully merged task is permanently labelled failed.
  let initializing = recoveringTaskIds.size > 0;
  const initialization = initializing ? options.orchestrator.ready().then(() => {
    backfillNextRunTimes();
  }).finally(() => { initializing = false; }) : undefined;
  void initialization?.catch(() => undefined);
  if (!initialization) backfillNextRunTimes();

  const timer = pollMs > 0
    ? setInterval(() => {
        if (!closed && !suspended) void tick().catch(() => { console.error("PERSONAL_SCHEDULER_TICK_FAILED"); });
      }, pollMs)
    : undefined;
  timer?.unref?.();

  async function tick(nowDate?: Date): Promise<number> {
    if (initialization) await initialization;
    if (closed || suspended || ticking) return 0;
    ticking = true;
    let triggered = 0;
    try {
      const now = nowDate ?? getNow();
      const nowMs = now.getTime();
      const schedules = options.store.listSchedules();
      for (const candidate of schedules) {
        if (closed || suspended) break;
        const schedule = options.store.getSchedule(candidate.id);
        if (!schedule) continue;
        if (!schedule.enabled || runningScheduleIds.has(schedule.id)) continue;
        const payload = parseSchedulePayload(schedule.scheduleJson);
        if (!parseScheduleExpression(payload.expression).ok) {
          if (schedule.nextRunAt) options.store.updateSchedule(schedule.id, { nextRunAt: null });
          continue;
        }
        if (!schedule.nextRunAt || !Number.isFinite(Date.parse(schedule.nextRunAt))) {
          const computed = computeNextRunAt(payload.expression, now);
          if (computed) options.store.updateSchedule(schedule.id, { nextRunAt: computed });
          continue;
        }
        const dueMs = Date.parse(schedule.nextRunAt);
        if (Number.isNaN(dueMs) || dueMs > nowMs) continue;
        const result = await dispatchForSchedule(schedule, now, false);
        if (result.ok) triggered++;
      }
    } finally {
      ticking = false;
    }
    return triggered;
  }

  return {
    listViews() {
      return options.store.listSchedules().map(toView);
    },

    getView(id) {
      const record = options.store.getSchedule(id);
      return record ? toView(record) : undefined;
    },

    create(input) {
      const name = input.name.trim().slice(0, 120);
      const prompt = input.prompt.trim().slice(0, 4000);
      if (!name || !prompt) {
        throw Object.assign(new Error("INVALID_INPUT"), { status: 400, code: "INVALID_INPUT" });
      }
      const parsed = parseScheduleExpression(input.expression);
      if (!parsed.ok) {
        throw Object.assign(new Error(parsed.error), { status: 400, code: "INVALID_SCHEDULE_EXPRESSION" });
      }
      const now = getNow();
      const nowIso = now.toISOString();
      const enabled = input.enabled ?? true;
      const nextRunAt = enabled ? computeNextRunAt(parsed.canonical, now) : undefined;
      const sourceSessionId = input.sourceSessionId?.trim().slice(0, 120) || undefined;
      const sourceSessionTitle = input.sourceSessionTitle?.trim().slice(0, 200) || undefined;
      const created = options.store.createSchedule({
        id: randomUUID(),
        name,
        prompt,
        ...(input.projectId?.trim() ? { projectId: input.projectId.trim() } : {}),
        scheduleJson: serializeSchedulePayload({
          expression: parsed.canonical,
          lastRunStatus: "idle",
          ...(sourceSessionId ? { sourceSessionId } : {}),
          ...(sourceSessionTitle ? { sourceSessionTitle } : {}),
        }),
        autoArchiveNoop: input.autoArchiveNoop ?? true,
        enabled,
        ...(nextRunAt ? { nextRunAt } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      options.onChanged();
      return toView(created);
    },

    update(id, patch) {
      const existing = options.store.getSchedule(id);
      if (!existing) return undefined;

      const existingPayload = parseSchedulePayload(existing.scheduleJson);
      let nextExpression = existingPayload.expression;
      if (patch.expression !== undefined) {
        const parsed = parseScheduleExpression(patch.expression);
        if (!parsed.ok) {
          throw Object.assign(new Error(parsed.error), { status: 400, code: "INVALID_SCHEDULE_EXPRESSION" });
        }
        nextExpression = parsed.canonical;
      }
      if (patch.enabled === true) {
        const parsed = parseScheduleExpression(nextExpression);
        if (!parsed.ok) {
          throw Object.assign(new Error(parsed.error), { status: 400, code: "INVALID_SCHEDULE_EXPRESSION" });
        }
      }

      const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 120) : existing.name;
      const nextPrompt = patch.prompt !== undefined ? patch.prompt.trim().slice(0, 4000) : existing.prompt;
      if (!nextName || !nextPrompt) {
        throw Object.assign(new Error("INVALID_INPUT"), { status: 400, code: "INVALID_INPUT" });
      }

      const nextEnabled = patch.enabled ?? existing.enabled;
      const shouldRecomputeNext = patch.expression !== undefined || patch.enabled !== undefined;
      const now = getNow();
      const nextRunAt = shouldRecomputeNext
        ? (nextEnabled ? (computeNextRunAt(nextExpression, now) ?? null) : null)
        : undefined;

      const updated = options.store.updateSchedule(id, {
        name: nextName,
        prompt: nextPrompt,
        ...(patch.projectId !== undefined ? { projectId: patch.projectId ? patch.projectId.trim() : null } : {}),
        ...(patch.expression !== undefined
          ? {
              scheduleJson: serializeSchedulePayload({
                ...existingPayload,
                expression: nextExpression,
              }),
            }
          : {}),
        ...(patch.autoArchiveNoop !== undefined ? { autoArchiveNoop: patch.autoArchiveNoop } : {}),
        enabled: nextEnabled,
        ...(nextRunAt !== undefined ? { nextRunAt } : {}),
        updatedAt: now.toISOString(),
      });
      options.onChanged();
      return updated ? toView(updated) : undefined;
    },

    remove(id) {
      const removed = options.store.deleteSchedule(id);
      if (removed) {
        runningScheduleIds.delete(id);
        for (const [taskId, scheduleId] of activeTaskToSchedule.entries()) {
          if (scheduleId === id) activeTaskToSchedule.delete(taskId);
        }
        options.onChanged();
      }
      return removed;
    },

    async runNow(id) {
      const record = options.store.getSchedule(id);
      if (!record) return { ok: false, code: "SCHEDULE_NOT_FOUND" };
      return dispatchForSchedule(record, getNow(), true);
    },

    tick,

    reconcileTask(task) {
      for (const record of options.store.listSchedules()) {
        const payload = parseSchedulePayload(record.scheduleJson);
        // A later run owns the schedule. Never overwrite its result or timing.
        if (payload.lastTaskId !== task.id) continue;
        if (task.status !== "waiting_confirm") {
          activeTaskToSchedule.delete(task.id);
          runningScheduleIds.delete(record.id);
        }
        const lastRunStatus = task.status === "completed"
          ? (record.autoArchiveNoop && isScheduleNoopResult(task.resultSummary) ? "noop" : "completed")
          : "failed";
        options.store.updateSchedule(record.id, {
          scheduleJson: serializeSchedulePayload({ ...payload, lastRunStatus }),
        });
      }
      options.onChanged();
    },

    handleTaskEvent(notice) {
      const scheduleId = activeTaskToSchedule.get(notice.task.id);
      if (!scheduleId) return { matched: false, suppressNotice: false };

      const isTerminal = notice.kind === "completed" || notice.kind === "failed" || notice.kind === "stalled" || notice.kind === "cancelled";
      if (isTerminal) {
        activeTaskToSchedule.delete(notice.task.id);
        runningScheduleIds.delete(scheduleId);
      }

      const record = options.store.getSchedule(scheduleId);
      if (!record) return { matched: true, suppressNotice: false };
      const payload = parseSchedulePayload(record.scheduleJson);
      if (payload.lastTaskId !== notice.task.id) return { matched: false, suppressNotice: false };

      const isNoop = notice.kind === "completed" && record.autoArchiveNoop && isScheduleNoopResult(notice.task.resultSummary);
      const nextStatus: PersonalScheduleRunStatus = !isTerminal
        ? "running"
        : isNoop
          ? "noop"
          : notice.kind === "completed"
            ? "completed"
            : "failed";

      options.store.updateSchedule(record.id, {
        scheduleJson: serializeSchedulePayload({
          ...payload,
          lastRunStatus: nextStatus,
          lastTaskId: notice.task.id,
        }),
      });
      options.onChanged();

      if (isNoop) {
        options.onSilentNoop?.(record, notice.task);
        return { matched: true, suppressNotice: true, scheduleName: record.name };
      }
      return { matched: true, suppressNotice: false, scheduleName: record.name };
    },

    hasRunningSchedules() {
      return initializing || dispatches.size > 0 || runningScheduleIds.size > 0;
    },

    hasPendingSchedules() {
      return !closed && options.store.listSchedules().some(record =>
        record.enabled && record.nextRunAt !== undefined && Number.isFinite(Date.parse(record.nextRunAt))
        && parseScheduleExpression(parseSchedulePayload(record.scheduleJson).expression).ok);
    },

    setSuspended(value) {
      suspended = value;
    },

    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      await initialization;
      await Promise.allSettled([...dispatches]);
    },
  };
}
