import { randomUUID } from "node:crypto";
import type {
  PersonalScheduleRecord,
  PersonalScheduleRunStatus,
  PersonalScheduleView,
  PersonalTaskRecord,
} from "./contracts";
import type { PersonalOrchestrator, WorkerEventNotice } from "./orchestrator";
import type { PersonalStore } from "./store";

const defaultPollIntervalMs = 30_000;
const minIntervalMinutes = 5;
const maxIntervalMinutes = 7 * 24 * 60;
const maxCronSearchDays = 366;

const weekdayAliases: Readonly<Record<string, number>> = Object.freeze({
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
});

const weekdayCanonical = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

export type ParsedScheduleKind = "interval" | "daily" | "weekdays" | "weekends" | "weekly" | "cron";

export type ParsedSchedule =
  | {
      readonly ok: true;
      readonly kind: "interval";
      readonly canonical: string;
      readonly intervalMinutes: number;
    }
  | {
      readonly ok: true;
      readonly kind: "daily" | "weekdays" | "weekends" | "weekly";
      readonly canonical: string;
      readonly hour: number;
      readonly minute: number;
      readonly weekdays: ReadonlySet<number>;
    }
  | {
      readonly ok: true;
      readonly kind: "cron";
      readonly canonical: string;
      readonly minutes: ReadonlySet<number>;
      readonly hours: ReadonlySet<number>;
      readonly daysOfMonth: ReadonlySet<number>;
      readonly months: ReadonlySet<number>;
      readonly daysOfWeek: ReadonlySet<number>;
      readonly domWildcard: boolean;
      readonly dowWildcard: boolean;
    };

export type ParseScheduleResult = ParsedSchedule | { readonly ok: false; readonly error: string };

interface SchedulePayload {
  expression: string;
  lastRunStatus?: PersonalScheduleRunStatus;
  lastTaskId?: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function parseTimeOfDay(raw: string): { hour: number; minute: number } | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return undefined;
  }
  return { hour, minute };
}

function parseCronToken(token: string, min: number, max: number, isDow: boolean): number | undefined {
  const lower = token.toLowerCase();
  if (isDow && Object.hasOwn(weekdayAliases, lower)) {
    return weekdayAliases[lower];
  }
  if (!/^\d+$/.test(token)) return undefined;
  const num = Number(token);
  if (isDow && num === 7) return 0;
  if (!Number.isInteger(num) || num < min || num > max) return undefined;
  return num;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  isDow = false,
): { values: Set<number>; wildcard: boolean } | undefined {
  const values = new Set<number>();
  const trimmed = field.trim();
  if (!trimmed) return undefined;
  const wildcard = trimmed === "*";

  for (const rawPart of trimmed.split(",")) {
    const part = rawPart.trim();
    if (!part) return undefined;
    const stepParts = part.split("/");
    if (stepParts.length > 2) return undefined;

    let step = 1;
    if (stepParts.length === 2) {
      const stepStr = stepParts[1] ?? "";
      if (!/^\d+$/.test(stepStr)) return undefined;
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0 || step > max - min + 1) return undefined;
    }

    const base = stepParts[0] ?? "";
    if (base === "*") {
      for (let v = min; v <= max; v += step) {
        values.add(isDow && v === 7 ? 0 : v);
      }
      continue;
    }

    if (base.includes("-")) {
      const rangeParts = base.split("-");
      if (rangeParts.length !== 2) return undefined;
      const rawStart = rangeParts[0] ?? "";
      const rawEnd = rangeParts[1] ?? "";
      const start = parseCronToken(rawStart, min, max, isDow);
      // Allow 0-7 or 5-7 for Sunday in day-of-week ranges.
      const end = isDow && rawEnd === "7" ? 7 : parseCronToken(rawEnd, min, max, isDow);
      if (start === undefined || end === undefined || end < start) return undefined;
      for (let v = start; v <= end; v += step) {
        values.add(isDow && v === 7 ? 0 : v);
      }
      continue;
    }

    const single = parseCronToken(base, min, max, isDow);
    if (single === undefined) return undefined;
    if (stepParts.length === 2) {
      for (let v = single; v <= max; v += step) {
        values.add(isDow && v === 7 ? 0 : v);
      }
    } else {
      values.add(single);
    }
  }

  return values.size > 0 ? { values, wildcard } : undefined;
}

export function parseScheduleExpression(raw: string): ParseScheduleResult {
  const normalized = raw.trim().replace(/\s+/g, " ");
  if (!normalized || normalized.length > 120) {
    return { ok: false, error: "Schedule expression is empty or too long." };
  }

  const lower = normalized.toLowerCase();

  if (lower === "hourly") {
    return { ok: true, kind: "interval", canonical: "every 1h", intervalMinutes: 60 };
  }

  const intervalMatch = /^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/.exec(lower);
  if (intervalMatch?.[1] && intervalMatch[2]) {
    const amount = Number(intervalMatch[1]);
    const isHour = intervalMatch[2].startsWith("h");
    const minutes = isHour ? amount * 60 : amount;
    if (!Number.isFinite(minutes) || minutes < minIntervalMinutes || minutes > maxIntervalMinutes) {
      return {
        ok: false,
        error: `Interval must be between ${minIntervalMinutes}m and ${maxIntervalMinutes / 60}h.`,
      };
    }
    const canonical = isHour ? `every ${amount}h` : `every ${amount}m`;
    return { ok: true, kind: "interval", canonical, intervalMinutes: minutes };
  }

  const dailyMatch = /^daily\s+(\d{1,2}:\d{2})$/.exec(lower);
  if (dailyMatch?.[1]) {
    const time = parseTimeOfDay(dailyMatch[1]);
    if (!time) return { ok: false, error: "Invalid time of day (expected HH:MM, 00:00–23:59)." };
    return {
      ok: true,
      kind: "daily",
      canonical: `daily ${pad2(time.hour)}:${pad2(time.minute)}`,
      hour: time.hour,
      minute: time.minute,
      weekdays: new Set([0, 1, 2, 3, 4, 5, 6]),
    };
  }

  const weekdaysMatch = /^weekdays\s+(\d{1,2}:\d{2})$/.exec(lower);
  if (weekdaysMatch?.[1]) {
    const time = parseTimeOfDay(weekdaysMatch[1]);
    if (!time) return { ok: false, error: "Invalid time of day (expected HH:MM, 00:00–23:59)." };
    return {
      ok: true,
      kind: "weekdays",
      canonical: `weekdays ${pad2(time.hour)}:${pad2(time.minute)}`,
      hour: time.hour,
      minute: time.minute,
      weekdays: new Set([1, 2, 3, 4, 5]),
    };
  }

  const weekendsMatch = /^weekends\s+(\d{1,2}:\d{2})$/.exec(lower);
  if (weekendsMatch?.[1]) {
    const time = parseTimeOfDay(weekendsMatch[1]);
    if (!time) return { ok: false, error: "Invalid time of day (expected HH:MM, 00:00–23:59)." };
    return {
      ok: true,
      kind: "weekends",
      canonical: `weekends ${pad2(time.hour)}:${pad2(time.minute)}`,
      hour: time.hour,
      minute: time.minute,
      weekdays: new Set([0, 6]),
    };
  }

  const weeklyMatch = /^weekly\s+([a-z]+)\s+(\d{1,2}:\d{2})$/.exec(lower);
  if (weeklyMatch?.[1] && weeklyMatch[2]) {
    const dow = weekdayAliases[weeklyMatch[1]];
    const time = parseTimeOfDay(weeklyMatch[2]);
    if (dow === undefined || !time) {
      return { ok: false, error: "Expected weekly <mon..sun> HH:MM (for example: weekly mon 09:00)." };
    }
    return {
      ok: true,
      kind: "weekly",
      canonical: `weekly ${weekdayCanonical[dow]} ${pad2(time.hour)}:${pad2(time.minute)}`,
      hour: time.hour,
      minute: time.minute,
      weekdays: new Set([dow]),
    };
  }

  const cronFields = normalized.split(" ");
  if (cronFields.length === 5) {
    const [minField = "", hourField = "", domField = "", monthField = "", dowField = ""] = cronFields;
    const minutes = parseCronField(minField, 0, 59, false);
    const hours = parseCronField(hourField, 0, 23, false);
    const daysOfMonth = parseCronField(domField, 1, 31, false);
    const months = parseCronField(monthField, 1, 12, false);
    const daysOfWeek = parseCronField(dowField, 0, 7, true);
    if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) {
      return { ok: false, error: "Invalid 5-field cron expression." };
    }
    return {
      ok: true,
      kind: "cron",
      canonical: cronFields.join(" "),
      minutes: minutes.values,
      hours: hours.values,
      daysOfMonth: daysOfMonth.values,
      months: months.values,
      daysOfWeek: daysOfWeek.values,
      domWildcard: daysOfMonth.wildcard,
      dowWildcard: daysOfWeek.wildcard,
    };
  }

  return {
    ok: false,
    error: "Use daily HH:MM, weekdays HH:MM, weekly <day> HH:MM, every <N>m/h, or 5-field cron.",
  };
}

export function computeNextRunAt(raw: string, from: Date = new Date()): string | undefined {
  const parsed = parseScheduleExpression(raw);
  if (!parsed.ok) return undefined;

  if (parsed.kind === "interval") {
    return new Date(from.getTime() + parsed.intervalMinutes * 60_000).toISOString();
  }

  if (parsed.kind !== "cron") {
    for (let dayOffset = 0; dayOffset <= 14; dayOffset++) {
      const candidate = new Date(
        from.getFullYear(),
        from.getMonth(),
        from.getDate() + dayOffset,
        parsed.hour,
        parsed.minute,
        0,
        0,
      );
      if (candidate.getTime() <= from.getTime()) continue;
      if (parsed.weekdays.has(candidate.getDay())) {
        return candidate.toISOString();
      }
    }
    return undefined;
  }

  // Start at the next whole minute strictly after `from`.
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const deadline = from.getTime() + maxCronSearchDays * 24 * 60 * 60_000;
  while (cursor.getTime() <= deadline) {
    const month = cursor.getMonth() + 1;
    if (!parsed.months.has(month)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    const domMatch = parsed.daysOfMonth.has(cursor.getDate());
    const dowMatch = parsed.daysOfWeek.has(cursor.getDay());
    const dayMatches = parsed.domWildcard && parsed.dowWildcard
      ? true
      : parsed.domWildcard
        ? dowMatch
        : parsed.dowWildcard
          ? domMatch
          : domMatch || dowMatch;

    if (!dayMatches) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    if (!parsed.hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }

    if (!parsed.minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }

    return cursor.toISOString();
  }

  return undefined;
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
    return { expression, ...(lastRunStatus ? { lastRunStatus } : {}), ...(lastTaskId ? { lastTaskId } : {}) };
  } catch {
    return { expression: scheduleJson.trim() };
  }
}

export function serializeSchedulePayload(payload: SchedulePayload): string {
  return JSON.stringify({
    expression: payload.expression,
    ...(payload.lastRunStatus ? { lastRunStatus: payload.lastRunStatus } : {}),
    ...(payload.lastTaskId ? { lastTaskId: payload.lastTaskId } : {}),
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

  function toView(record: PersonalScheduleRecord): PersonalScheduleView {
    const payload = parseSchedulePayload(record.scheduleJson);
    const parsed = parseScheduleExpression(payload.expression);
    const running = runningScheduleIds.has(record.id);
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
      running,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  function backfillNextRunTimes() {
    const now = getNow();
    for (const record of options.store.listSchedules()) {
      const payload = parseSchedulePayload(record.scheduleJson);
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
      if (!record.enabled || record.nextRunAt) continue;
      const nextRunAt = computeNextRunAt(payload.expression, now);
      if (nextRunAt) {
        options.store.updateSchedule(record.id, { nextRunAt });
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
        scheduleJson: serializeSchedulePayload({ expression: payload.expression, lastRunStatus: "running", lastTaskId: taskId }),
        updatedAt: runIso,
      });
      options.onChanged();
      const task = await options.orchestrator.dispatchTask({
        taskId,
        title: record.name,
        goal: buildScheduledTaskGoal(record),
        kind: "research",
        projectId: record.projectId,
      });

      const current = options.store.getSchedule(record.id);
      if (current) {
        options.store.upsertLink({ fromId: record.id, toId: task.id, relation: "scheduled_run", createdAt: runIso });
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
        if (!schedule.nextRunAt) {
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
      const created = options.store.createSchedule({
        id: randomUUID(),
        name,
        prompt,
        ...(input.projectId?.trim() ? { projectId: input.projectId.trim() } : {}),
        scheduleJson: serializeSchedulePayload({ expression: parsed.canonical, lastRunStatus: "idle" }),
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
                expression: nextExpression,
                lastRunStatus: existingPayload.lastRunStatus,
                lastTaskId: existingPayload.lastTaskId,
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
          expression: payload.expression,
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
