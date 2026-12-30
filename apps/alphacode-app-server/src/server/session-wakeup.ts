import { createHash, randomBytes } from "node:crypto";
import type { BackgroundCommandEvent } from "@alpha/coding-agent";
import type {
  ChatMessageTrigger,
  ChatMessageTriggerStatus,
  ChatRunStatus,
  SessionLoopKind,
  SessionLoopStatus,
  SessionLoopView,
  TimerCancelCondition,
} from "../chat/contracts";
import { computeNextRunAt, parseScheduleExpression } from "../personal/schedule-expression";
import type { SessionLoopSnapshot } from "./handoff";

export const DEFAULT_MIN_WAKEUP_SECONDS = 60;
export const DEFAULT_MAX_WAKEUP_SECONDS = 3600;
export const MAX_CRON_LOOPS_PER_SESSION = 20;
export const DEFAULT_CRON_TTL_HOURS = 7 * 24;
export const MAX_CRON_TTL_HOURS = 30 * 24;
export const DEFAULT_COALESCE_MS = 300;
export const DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS = 15;
export const DEFAULT_MAX_CONSECUTIVE_LOOP_FAILURES = 3;
export const PROMPT_CACHE_TTL_SECONDS = 300;

export interface CreateWakeupInput {
  readonly delaySeconds: number;
  readonly prompt: string;
  readonly reason?: string;
  readonly timerCondition?: TimerCancelCondition;
  readonly checkCommand?: string;
  readonly useLoopFile?: boolean;
}

export interface CreateCronLoopInput {
  readonly expression: string;
  readonly prompt: string;
  readonly reason?: string;
  readonly recurring?: boolean;
  readonly maxRuns?: number;
  readonly ttlHours?: number;
  readonly exactTiming?: boolean;
  readonly checkCommand?: string;
  readonly useLoopFile?: boolean;
}

export interface PluginWakeupEvent {
  readonly sourceId: string;
  readonly label: string;
  readonly promptFragment: string;
  readonly kind?: "background_task" | "subagent" | "swarm";
}

export interface DeliveredWakeup {
  readonly input: string;
  readonly trigger: ChatMessageTrigger;
  readonly loopId?: string;
}

export interface SessionWakeupManagerOptions {
  readonly now?: () => number;
  readonly tickIntervalMs?: number;
  readonly coalesceMs?: number;
  readonly minWakeupSeconds?: number;
  readonly maxWakeupSeconds?: number;
  readonly maxCronLoopsPerSession?: number;
  readonly maxConsecutiveAutoWakeups?: number;
  readonly maxConsecutiveLoopFailures?: number;
  readonly onDeliverWakeup: (sessionId: string, wakeup: DeliveredWakeup) => Promise<boolean> | boolean;
  readonly onChanged: (sessionId: string) => void;
  readonly resolveLoopFile?: (sessionId: string) => Promise<string | undefined>;
  readonly runCheckCommand?: (sessionId: string, command: string) => Promise<{ readonly ok: boolean; readonly hash?: string; readonly summary?: string }>;
  readonly isBackgroundEventPending?: (sessionId: string, taskId: string, seq?: number) => boolean;
  readonly markBackgroundTaskNotified?: (sessionId: string, taskId: string, seq?: number) => boolean;
}

interface InternalLoopRecord {
  id: string;
  kind: SessionLoopKind;
  status: SessionLoopStatus;
  prompt: string;
  reason?: string;
  expression?: string;
  delaySeconds?: number;
  recurring: boolean;
  timerCondition?: TimerCancelCondition;
  exactTiming?: boolean;
  checkCommand?: string;
  lastCheckHash?: string;
  useLoopFile?: boolean;
  runCount: number;
  maxRuns?: number;
  consecutiveFailures: number;
  createdAt: number;
  nextFireAt: number;
  expiresAt: number;
  lastRunAt?: number;
}

interface BufferedEvent {
  readonly kind: "background_task" | "monitor" | "subagent" | "swarm";
  readonly sourceId: string;
  readonly seq?: number;
  readonly label: string;
  readonly promptFragment: string;
  readonly title?: string;
  readonly status?: ChatMessageTriggerStatus;
  readonly exitCode?: number | null;
  readonly elapsed?: string;
  readonly detail?: string;
}

interface SessionBucket {
  readonly loops: Map<string, InternalLoopRecord>;
  readonly buffered: BufferedEvent[];
  coalesceTimer?: ReturnType<typeof setTimeout>;
  consecutiveAutoWakeups: number;
  pausedByCircuitBreaker: boolean;
}

function generateShortId(): string {
  return randomBytes(4).toString("hex");
}

function deterministicUnit(seed: string): number {
  const digest = createHash("sha256").update(seed).digest();
  return digest.readUInt32BE(0) / 0x1_0000_0000;
}

export function computeCronFireAt(
  id: string,
  expression: string,
  fromMs: number,
  exactTiming?: boolean,
): { nextFireAt: number; canonical: string } | undefined {
  const parsed = parseScheduleExpression(expression, { minIntervalMinutes: 1 });
  if (!parsed.ok) return undefined;

  if (parsed.kind === "interval") {
    const baseMs = parsed.intervalMinutes * 60_000;
    if (exactTiming) {
      return { nextFireAt: fromMs + baseMs, canonical: parsed.canonical };
    }
    const r = deterministicUnit(id);
    if (parsed.intervalMinutes === 5) {
      // Anchor 5m loops slightly under Anthropic's 5-minute prompt cache TTL (~4m30s..4m45s).
      const targetMs = (270 + Math.floor(r * 15)) * 1000;
      return { nextFireAt: fromMs + targetMs, canonical: parsed.canonical };
    }
    if (parsed.intervalMinutes < 60) {
      const jitterMs = Math.floor(r * Math.min(baseMs * 0.25, 60_000));
      return { nextFireAt: fromMs + baseMs + jitterMs, canonical: parsed.canonical };
    }
    const jitterMs = Math.floor(r * 30 * 60_000);
    return { nextFireAt: fromMs + baseMs + jitterMs, canonical: parsed.canonical };
  }

  const nextIso = computeNextRunAt(expression, new Date(fromMs), { minIntervalMinutes: 1 });
  if (!nextIso) return undefined;
  const baseFireAt = Date.parse(nextIso);
  if (!Number.isFinite(baseFireAt)) return undefined;
  if (exactTiming) {
    return { nextFireAt: baseFireAt, canonical: parsed.canonical };
  }
  const r = deterministicUnit(id);
  const gapMs = Math.max(0, baseFireAt - fromMs);
  if (gapMs < 60 * 60_000) {
    const jitterMs = Math.floor(r * Math.min(gapMs * 0.25, 60_000));
    return { nextFireAt: baseFireAt + jitterMs, canonical: parsed.canonical };
  }
  const jitterMs = Math.floor(r * 30 * 60_000);
  return { nextFireAt: baseFireAt + jitterMs, canonical: parsed.canonical };
}

function toView(record: InternalLoopRecord): SessionLoopView {
  return {
    id: record.id,
    kind: record.kind,
    status: record.status,
    prompt: record.prompt,
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.expression ? { expression: record.expression } : {}),
    ...(record.delaySeconds !== undefined ? { delaySeconds: record.delaySeconds } : {}),
    ...(record.timerCondition ? { timerCondition: record.timerCondition } : {}),
    ...(record.exactTiming ? { exactTiming: true } : {}),
    ...(record.checkCommand ? { checkCommand: record.checkCommand } : {}),
    ...(record.useLoopFile ? { useLoopFile: true } : {}),
    runCount: record.runCount,
    ...(record.maxRuns !== undefined ? { maxRuns: record.maxRuns } : {}),
    consecutiveFailures: record.consecutiveFailures,
    createdAt: record.createdAt,
    nextFireAt: record.nextFireAt,
    expiresAt: record.expiresAt,
    ...(record.lastRunAt !== undefined ? { lastRunAt: record.lastRunAt } : {}),
  };
}

function formatDurationSeconds(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m${rem}s` : `${mins}m`;
}

function formatTaskStatusZh(status: string, isMonitorExit = false): string {
  switch (status) {
    case "completed":
      return isMonitorExit ? "已退出" : "已完成";
    case "failed":
      return "已失败";
    case "timed_out":
      return "已超时";
    case "killed":
      return "已停止";
    default:
      return status;
  }
}

function formatBackgroundEventPrompt(event: BackgroundCommandEvent): {
  kind: "background_task" | "monitor";
  label: string;
  promptFragment: string;
  title?: string;
  status?: ChatMessageTriggerStatus;
  exitCode?: number | null;
  elapsed?: string;
  detail?: string;
} {
  const fullTitle = (event.label ?? event.command).replace(/\s+/g, " ").trim().slice(0, 120);
  const shortCmd = fullTitle.slice(0, 80);
  if (event.type === "monitor_lines") {
    const droppedNote = event.droppedLines > 0
      ? `\n(... ${event.droppedLines} additional lines omitted from this batch; inspect full log via \`alphacode bg output ${event.taskId}\`)`
      : "";
    const detail = `${event.lines.length} 行 · ${event.eventCount}/${event.maxEvents}`;
    return {
      kind: "monitor",
      label: `监听事件 ${event.taskId} (${shortCmd}) · ${detail}`,
      title: fullTitle,
      status: "event",
      detail,
      promptFragment: [
        `[Monitor Event: ${event.taskId} — ${event.label}]`,
        `Command: ${event.command}`,
        `Elapsed: ${formatDurationSeconds(event.elapsedMs)} (event ${event.eventCount}/${event.maxEvents})`,
        ...(event.outputPath ? [`Log: ${event.outputPath}`] : []),
        `Matched output:\n${event.lines.join("\n")}${droppedNote}`,
        `React to these events if needed, or stop the watch via \`alphacode bg stop ${event.taskId}\` when done.`,
      ].join("\n"),
    };
  }
  if (event.type === "monitor_expired") {
    const reasonLabel = event.reason === "quota_reached"
      ? `达到事件上限 (${event.eventCount}/${event.maxEvents})`
      : "已到达监听期限";
    const elapsed = formatDurationSeconds(event.elapsedMs);
    return {
      kind: "monitor",
      label: `监听已结束 ${event.taskId} (${shortCmd}) · ${reasonLabel}`,
      title: fullTitle,
      status: "stopped",
      elapsed,
      detail: reasonLabel,
      promptFragment: [
        `[Monitor Stopped: ${event.taskId} — ${event.label}]`,
        `Command: ${event.command}`,
        `Reason: ${event.reason === "quota_reached" ? `event quota reached (${event.eventCount}/${event.maxEvents})` : "deadline expired"} (elapsed=${elapsed})`,
        ...(event.outputPath ? [`Log: ${event.outputPath}`] : []),
        `Output tail:\n${event.tail}`,
        `If you still need to observe this stream, re-arm with a new \`monitor\` call (consider narrowing \`matchPattern\` if quota was reached).`,
      ].join("\n"),
    };
  }
  if (event.type === "still_running") {
    const elapsed = formatDurationSeconds(event.elapsedMs);
    return {
      kind: "background_task",
      label: `后台任务 ${event.taskId}${shortCmd ? ` (${shortCmd})` : ""} 已运行 ${event.timeoutSeconds}s 仍在进行`,
      title: fullTitle,
      status: "running",
      elapsed,
      promptFragment: [
        `[Background Task Still Running: ${event.taskId}${event.label ? ` — ${event.label}` : ""}]`,
        `Command: ${event.command}`,
        `Elapsed: ${elapsed} (reminder threshold: ${event.timeoutSeconds}s)`,
        ...(event.outputPath ? [`Log: ${event.outputPath}`] : []),
        `Recent output:\n${event.tail}`,
        `Inspect logs with \`alphacode bg output ${event.taskId}\` or stop it with \`alphacode bg stop ${event.taskId}\` via run_command if stuck, or let it continue running.`,
      ].join("\n"),
    };
  }
  const elapsed = formatDurationSeconds(event.elapsedMs);
  const exitLabel = event.exitCode !== null ? `exit ${event.exitCode}` : event.status;
  if (event.kind === "monitor") {
    const monitorStatus: ChatMessageTriggerStatus = event.status === "completed" ? "exited" : event.status;
    return {
      kind: "monitor",
      label: `监听进程 ${event.taskId} (${shortCmd}) ${formatTaskStatusZh(event.status, true)} · ${exitLabel} · ${elapsed}`,
      title: fullTitle,
      status: monitorStatus,
      exitCode: event.exitCode,
      elapsed,
      promptFragment: [
        `[Monitor Process Exited: ${event.taskId}${event.label ? ` — ${event.label}` : ""}]`,
        `Command: ${event.command}`,
        `Status: ${event.status} (exitCode=${event.exitCode ?? "null"}, elapsed=${elapsed})`,
        ...(event.outputPath ? [`Log: ${event.outputPath}`] : []),
        `Output tail:\n${event.tail}`,
        `The monitored command has exited. Inspect full logs with \`alphacode bg output ${event.taskId} --from-start\` if needed.`,
      ].join("\n"),
    };
  }
  return {
    kind: "background_task",
    label: `后台任务 ${event.taskId} (${shortCmd}) ${formatTaskStatusZh(event.status)} · ${exitLabel} · ${elapsed}`,
    title: fullTitle,
    status: event.status,
    exitCode: event.exitCode,
    elapsed,
    promptFragment: [
      `[Background Task Finished: ${event.taskId}${event.label ? ` — ${event.label}` : ""}]`,
      `Command: ${event.command}`,
      `Status: ${event.status} (exitCode=${event.exitCode ?? "null"}, elapsed=${elapsed})`,
      ...(event.outputPath ? [`Log: ${event.outputPath}`] : []),
      `Output tail:\n${event.tail}`,
      `Continue handling the task based on this result. Use \`alphacode bg output ${event.taskId} --from-start\` via run_command or read_file on the log path if you need complete output.`,
    ].join("\n"),
  };
}

export interface SessionWakeupManager {
  createWakeup(sessionId: string, input: CreateWakeupInput): SessionLoopView;
  createCron(sessionId: string, input: CreateCronLoopInput): { ok: true; loop: SessionLoopView } | { ok: false; error: string };
  listLoops(sessionId: string): readonly SessionLoopView[];
  pauseLoop(sessionId: string, loopId: string): SessionLoopView | undefined;
  resumeLoop(sessionId: string, loopId: string): SessionLoopView | undefined;
  cancelLoop(sessionId: string, loopId: string): boolean;
  cancelAllLoops(sessionId: string): number;
  cancelWakeups(sessionId: string, includeNever?: boolean): number;
  notifyBackgroundEvent(sessionId: string, event: BackgroundCommandEvent): void;
  notifyPluginEvent(sessionId: string, event: PluginWakeupEvent): void;
  onUserInteraction(sessionId: string): void;
  onWakeupTurnSettled(sessionId: string, trigger: ChatMessageTrigger, status: ChatRunStatus): void;
  onBudgetExceeded(sessionId: string): void;
  clearSession(sessionId: string): void;
  hasAwaitingWakeup(sessionId: string): boolean;
  hasPendingWork(): boolean;
  exportSessionLoops(sessionId: string): SessionLoopSnapshot[];
  restoreSessionLoops(sessionId: string, snapshots: readonly SessionLoopSnapshot[]): void;
  tick(nowMs?: number): Promise<number>;
  flushBuffered(sessionId: string): Promise<boolean>;
  setSuspended(suspended: boolean): void;
  close(): void;
}

export function createSessionWakeupManager(options: SessionWakeupManagerOptions): SessionWakeupManager {
  const getNow = options.now ?? (() => Date.now());
  const tickIntervalMs = options.tickIntervalMs ?? 1000;
  const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
  const minWakeupSeconds = options.minWakeupSeconds ?? DEFAULT_MIN_WAKEUP_SECONDS;
  const maxWakeupSeconds = options.maxWakeupSeconds ?? DEFAULT_MAX_WAKEUP_SECONDS;
  const maxCronLoops = options.maxCronLoopsPerSession ?? MAX_CRON_LOOPS_PER_SESSION;
  const maxAutoWakeups = options.maxConsecutiveAutoWakeups ?? DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS;
  const maxLoopFailures = options.maxConsecutiveLoopFailures ?? DEFAULT_MAX_CONSECUTIVE_LOOP_FAILURES;

  const buckets = new Map<string, SessionBucket>();
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let ticking = false;
  let suspended = false;
  let closed = false;

  function ensureBucket(sessionId: string): SessionBucket {
    let bucket = buckets.get(sessionId);
    if (!bucket) {
      bucket = {
        loops: new Map(),
        buffered: [],
        consecutiveAutoWakeups: 0,
        pausedByCircuitBreaker: false,
      };
      buckets.set(sessionId, bucket);
    }
    return bucket;
  }

  function hasAnyScheduledLoops(): boolean {
    for (const bucket of buckets.values()) {
      for (const loop of bucket.loops.values()) {
        if (loop.status === "scheduled") return true;
      }
    }
    return false;
  }

  function syncTickTimer(): void {
    if (closed || suspended || !hasAnyScheduledLoops()) {
      if (tickTimer) {
        clearInterval(tickTimer);
        tickTimer = undefined;
      }
      return;
    }
    if (!tickTimer) {
      tickTimer = setInterval(() => {
        void tick();
      }, tickIntervalMs);
      tickTimer.unref?.();
    }
  }

  function cancelMatchingTimers(bucket: SessionBucket, sessionId: string, sourceId?: string): boolean {
    let removed = false;
    for (const [id, loop] of bucket.loops) {
      if (loop.kind !== "wakeup") continue;
      const cond = loop.timerCondition ?? "any";
      if (cond === "never") continue;
      if (cond === "any" || (sourceId && cond === `task:${sourceId}`)) {
        bucket.loops.delete(id);
        removed = true;
      }
    }
    if (removed) {
      syncTickTimer();
      options.onChanged(sessionId);
    }
    return removed;
  }

  async function flushBuffered(sessionId: string): Promise<boolean> {
    if (closed || suspended) return false;
    const bucket = buckets.get(sessionId);
    if (!bucket || bucket.buffered.length === 0) return false;
    if (bucket.coalesceTimer) {
      clearTimeout(bucket.coalesceTimer);
      bucket.coalesceTimer = undefined;
    }
    const rawItems = bucket.buffered.splice(0, bucket.buffered.length);
    const items = rawItems.filter(item => {
      if (item.kind !== "background_task" && item.kind !== "monitor") return true;
      if (!options.isBackgroundEventPending) return true;
      return options.isBackgroundEventPending(sessionId, item.sourceId, item.seq);
    });
    if (items.length === 0) return false;
    const kind = items.every(item => item.kind === "swarm")
      ? "swarm"
      : items.every(item => item.kind === "subagent")
        ? "subagent"
        : items.every(item => item.kind === "monitor")
          ? "monitor"
          : "background_task";
    const sourceIds = Array.from(new Set(items.map(item => item.sourceId)));
    const first = items[0];
    const label = items.length === 1 && first
      ? first.label
      : kind === "monitor"
        ? `${items.length} 条监听事件 (${sourceIds.join(", ")})`
        : `${items.length} 个后台任务状态更新 (${sourceIds.join(", ")})`;
    const batchStatus: ChatMessageTriggerStatus | undefined = items.length > 1
      ? items.some(item => item.status === "failed" || item.status === "timed_out")
        ? "failed"
        : items.every(item => item.status === "completed")
          ? "completed"
          : items.every(item => item.status === "event")
            ? "event"
            : undefined
      : first?.status;
    const trigger: ChatMessageTrigger = items.length === 1 && first
      ? {
          kind,
          sourceIds,
          label,
          ...(first.title !== undefined ? { title: first.title } : {}),
          ...(first.status !== undefined ? { status: first.status } : {}),
          ...(first.exitCode !== undefined ? { exitCode: first.exitCode } : {}),
          ...(first.elapsed !== undefined ? { elapsed: first.elapsed } : {}),
          ...(first.detail !== undefined ? { detail: first.detail } : {}),
        }
      : {
          kind,
          sourceIds,
          label,
          count: items.length,
          ...(batchStatus ? { status: batchStatus } : {}),
        };
    const input = items.map(item => item.promptFragment).join("\n\n---\n\n");
    const delivered = await options.onDeliverWakeup(sessionId, {
      input,
      trigger,
    });
    if (delivered) {
      for (const item of items) {
        if (item.kind === "background_task" || item.kind === "monitor") {
          options.markBackgroundTaskNotified?.(sessionId, item.sourceId, item.seq);
        }
      }
    }
    return Boolean(delivered);
  }

  function enqueueBufferedEvent(sessionId: string, event: BufferedEvent): void {
    if (closed || suspended) return;
    const bucket = ensureBucket(sessionId);
    cancelMatchingTimers(bucket, sessionId, event.sourceId);
    if (bucket.consecutiveAutoWakeups >= maxAutoWakeups) {
      bucket.pausedByCircuitBreaker = true;
      options.onChanged(sessionId);
      return;
    }
    bucket.buffered.push(event);
    if (!bucket.coalesceTimer) {
      bucket.coalesceTimer = setTimeout(() => {
        bucket.coalesceTimer = undefined;
        void flushBuffered(sessionId);
      }, coalesceMs);
      bucket.coalesceTimer.unref?.();
    }
  }

  async function fireLoop(sessionId: string, bucket: SessionBucket, loop: InternalLoopRecord, nowMs: number): Promise<boolean> {
    if (loop.status !== "scheduled") return false;
    if (nowMs >= loop.expiresAt) {
      bucket.loops.delete(loop.id);
      syncTickTimer();
      options.onChanged(sessionId);
      return false;
    }
    if (bucket.consecutiveAutoWakeups >= maxAutoWakeups) {
      loop.status = "paused";
      bucket.pausedByCircuitBreaker = true;
      syncTickTimer();
      options.onChanged(sessionId);
      return false;
    }

    // Optional zero-token pre-check command (Hermes Agent style).
    if (loop.checkCommand && options.runCheckCommand) {
      const check = await options.runCheckCommand(sessionId, loop.checkCommand);
      if (check.ok && check.hash !== undefined) {
        if (loop.lastCheckHash !== undefined && check.hash === loop.lastCheckHash) {
          // No change observed; advance schedule without spending LLM tokens.
          loop.lastRunAt = nowMs;
          if (!loop.recurring) {
            bucket.loops.delete(loop.id);
          } else if (loop.expression) {
            const next = computeCronFireAt(loop.id, loop.expression, nowMs, loop.exactTiming);
            if (next && next.nextFireAt < loop.expiresAt) loop.nextFireAt = next.nextFireAt;
            else bucket.loops.delete(loop.id);
          }
          syncTickTimer();
          options.onChanged(sessionId);
          return false;
        }
        loop.lastCheckHash = check.hash;
      }
    }

    let prompt = loop.prompt;
    if (loop.useLoopFile && options.resolveLoopFile) {
      const fileContent = await options.resolveLoopFile(sessionId);
      if (fileContent) {
        prompt = `[loop.md]\n${fileContent}`;
      }
    }

    const nextRunNumber = loop.runCount + 1;
    loop.status = "queued";
    loop.runCount = nextRunNumber;
    loop.lastRunAt = nowMs;

    if (loop.recurring && loop.expression) {
      const next = computeCronFireAt(loop.id, loop.expression, nowMs, loop.exactTiming);
      if (next) loop.nextFireAt = next.nextFireAt;
    }

    options.onChanged(sessionId);

    const shortLabel = (loop.reason ?? loop.prompt).replace(/\s+/g, " ").trim().slice(0, 80);
    const header = loop.kind === "wakeup"
      ? `[Scheduled Wakeup #${loop.id}${loop.reason ? ` — ${loop.reason}` : ""}]`
      : `[Session Loop #${loop.id} · Run ${nextRunNumber}${loop.expression ? ` (${loop.expression})` : ""}]`;

    const delivered = await options.onDeliverWakeup(sessionId, {
      input: `${header}\n\n${prompt}`,
      trigger: {
        kind: "loop",
        sourceIds: [loop.id],
        label: loop.kind === "wakeup"
          ? `定时唤醒 · ${shortLabel}`
          : `自动循环 #${nextRunNumber} · ${shortLabel}`,
        ...(shortLabel ? { title: shortLabel } : {}),
        runNumber: nextRunNumber,
      },
      loopId: loop.id,
    });

    if (!delivered) {
      // No Catch-up: session could not accept right now; revert to scheduled for next slot.
      if (!loop.recurring) {
        bucket.loops.delete(loop.id);
      } else {
        loop.status = "scheduled";
      }
      syncTickTimer();
      options.onChanged(sessionId);
      return false;
    }

    syncTickTimer();
    return true;
  }

  async function tick(explicitNowMs?: number): Promise<number> {
    if (closed || suspended || ticking) return 0;
    ticking = true;
    let fired = 0;
    try {
      const nowMs = explicitNowMs ?? getNow();
      for (const [sessionId, bucket] of [...buckets.entries()]) {
        for (const loop of [...bucket.loops.values()]) {
          if (loop.status !== "scheduled") continue;
          if (nowMs >= loop.expiresAt) {
            bucket.loops.delete(loop.id);
            options.onChanged(sessionId);
            continue;
          }
          if (nowMs >= loop.nextFireAt) {
            if (await fireLoop(sessionId, bucket, loop, nowMs)) fired++;
          }
        }
      }
    } finally {
      ticking = false;
      syncTickTimer();
    }
    return fired;
  }

  return {
    createWakeup(sessionId, input) {
      const bucket = ensureBucket(sessionId);
      const nowMs = getNow();
      const clampedDelay = Math.max(minWakeupSeconds, Math.min(maxWakeupSeconds, Math.round(input.delaySeconds)));
      const condition: TimerCancelCondition = input.timerCondition ?? "any";

      // Replace existing self-paced wakeup when registering a general wakeup so they never stack.
      if (condition === "any" || condition === "never") {
        for (const [id, existing] of bucket.loops) {
          if (existing.kind === "wakeup" && (existing.timerCondition === "any" || existing.timerCondition === "never" || !existing.timerCondition)) {
            bucket.loops.delete(id);
          }
        }
      }

      const id = generateShortId();
      const nextFireAt = nowMs + clampedDelay * 1000;
      const record: InternalLoopRecord = {
        id,
        kind: "wakeup",
        status: "scheduled",
        prompt: input.prompt.trim(),
        ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 160) } : {}),
        delaySeconds: clampedDelay,
        recurring: false,
        timerCondition: condition,
        ...(input.checkCommand?.trim() ? { checkCommand: input.checkCommand.trim().slice(0, 500) } : {}),
        ...(input.useLoopFile ? { useLoopFile: true } : {}),
        runCount: 0,
        maxRuns: 1,
        consecutiveFailures: 0,
        createdAt: nowMs,
        nextFireAt,
        expiresAt: nextFireAt + 60 * 60_000,
      };
      bucket.loops.set(id, record);
      bucket.pausedByCircuitBreaker = false;
      syncTickTimer();
      options.onChanged(sessionId);
      return toView(record);
    },

    createCron(sessionId, input) {
      const bucket = ensureBucket(sessionId);
      const cronCount = [...bucket.loops.values()].filter(item => item.kind === "cron").length;
      if (cronCount >= maxCronLoops) {
        return { ok: false, error: `Maximum of ${maxCronLoops} active cron loops per session reached.` };
      }
      const nowMs = getNow();
      const id = generateShortId();
      const computed = computeCronFireAt(id, input.expression, nowMs, input.exactTiming);
      if (!computed) {
        const parsed = parseScheduleExpression(input.expression, { minIntervalMinutes: 1 });
        return { ok: false, error: parsed.ok ? "Could not compute next run time." : parsed.error };
      }
      const ttlHours = Math.max(1, Math.min(MAX_CRON_TTL_HOURS, Math.round(input.ttlHours ?? DEFAULT_CRON_TTL_HOURS)));
      const recurring = input.recurring !== false;
      const maxRuns = typeof input.maxRuns === "number" && Number.isFinite(input.maxRuns) && input.maxRuns >= 1
        ? Math.min(1000, Math.floor(input.maxRuns))
        : (recurring ? undefined : 1);

      const record: InternalLoopRecord = {
        id,
        kind: "cron",
        status: "scheduled",
        prompt: input.prompt.trim(),
        ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 160) } : {}),
        expression: computed.canonical,
        recurring,
        ...(input.exactTiming ? { exactTiming: true } : {}),
        ...(input.checkCommand?.trim() ? { checkCommand: input.checkCommand.trim().slice(0, 500) } : {}),
        ...(input.useLoopFile ? { useLoopFile: true } : {}),
        runCount: 0,
        ...(maxRuns !== undefined ? { maxRuns } : {}),
        consecutiveFailures: 0,
        createdAt: nowMs,
        nextFireAt: computed.nextFireAt,
        expiresAt: nowMs + ttlHours * 60 * 60_000,
      };
      bucket.loops.set(id, record);
      bucket.pausedByCircuitBreaker = false;
      syncTickTimer();
      options.onChanged(sessionId);
      return { ok: true, loop: toView(record) };
    },

    listLoops(sessionId) {
      const bucket = buckets.get(sessionId);
      if (!bucket) return [];
      return [...bucket.loops.values()].map(toView);
    },

    pauseLoop(sessionId, loopId) {
      const bucket = buckets.get(sessionId);
      const loop = bucket?.loops.get(loopId);
      if (!loop) return undefined;
      loop.status = "paused";
      syncTickTimer();
      options.onChanged(sessionId);
      return toView(loop);
    },

    resumeLoop(sessionId, loopId) {
      const bucket = buckets.get(sessionId);
      const loop = bucket?.loops.get(loopId);
      if (!loop) return undefined;
      const nowMs = getNow();
      loop.status = "scheduled";
      loop.consecutiveFailures = 0;
      if (bucket) {
        bucket.consecutiveAutoWakeups = 0;
        bucket.pausedByCircuitBreaker = false;
      }
      if (loop.nextFireAt <= nowMs) {
        if (loop.kind === "cron" && loop.expression) {
          const next = computeCronFireAt(loop.id, loop.expression, nowMs, loop.exactTiming);
          if (next) loop.nextFireAt = next.nextFireAt;
        } else if (loop.delaySeconds) {
          loop.nextFireAt = nowMs + loop.delaySeconds * 1000;
        }
      }
      syncTickTimer();
      options.onChanged(sessionId);
      return toView(loop);
    },

    cancelLoop(sessionId, loopId) {
      const bucket = buckets.get(sessionId);
      if (!bucket) return false;
      const deleted = bucket.loops.delete(loopId);
      if (deleted) {
        syncTickTimer();
        options.onChanged(sessionId);
      }
      return deleted;
    },

    cancelAllLoops(sessionId) {
      const bucket = buckets.get(sessionId);
      if (!bucket || bucket.loops.size === 0) return 0;
      const count = bucket.loops.size;
      bucket.loops.clear();
      syncTickTimer();
      options.onChanged(sessionId);
      return count;
    },

    cancelWakeups(sessionId, includeNever = false) {
      const bucket = buckets.get(sessionId);
      if (!bucket) return 0;
      let removed = 0;
      for (const [id, loop] of bucket.loops) {
        if (loop.kind !== "wakeup") continue;
        if (!includeNever && loop.timerCondition === "never") continue;
        bucket.loops.delete(id);
        removed++;
      }
      if (removed > 0) {
        syncTickTimer();
        options.onChanged(sessionId);
      }
      return removed;
    },

    notifyBackgroundEvent(sessionId, event) {
      // Daemons do not wake the session unless they crash unexpectedly.
      if (event.type === "exited" && event.isDaemon && event.status !== "failed") {
        const bucket = buckets.get(sessionId);
        if (bucket) cancelMatchingTimers(bucket, sessionId, event.taskId);
        return;
      }
      const formatted = formatBackgroundEventPrompt(event);
      enqueueBufferedEvent(sessionId, {
        kind: formatted.kind,
        sourceId: event.taskId,
        ...(event.seq !== undefined ? { seq: event.seq } : {}),
        label: formatted.label,
        promptFragment: formatted.promptFragment,
        ...(formatted.title !== undefined ? { title: formatted.title } : {}),
        ...(formatted.status !== undefined ? { status: formatted.status } : {}),
        ...(formatted.exitCode !== undefined ? { exitCode: formatted.exitCode } : {}),
        ...(formatted.elapsed !== undefined ? { elapsed: formatted.elapsed } : {}),
        ...(formatted.detail !== undefined ? { detail: formatted.detail } : {}),
      });
    },

    notifyPluginEvent(sessionId, event) {
      enqueueBufferedEvent(sessionId, {
        kind: event.kind ?? "swarm",
        sourceId: event.sourceId,
        label: event.label,
        promptFragment: event.promptFragment,
      });
    },

    onUserInteraction(sessionId) {
      const bucket = buckets.get(sessionId);
      if (!bucket) return;
      bucket.consecutiveAutoWakeups = 0;
      bucket.pausedByCircuitBreaker = false;
      // User interjection cancels pending self-paced wakeups (timerCondition !== "never").
      cancelMatchingTimers(bucket, sessionId);
    },

    onWakeupTurnSettled(sessionId, trigger, status) {
      const bucket = buckets.get(sessionId);
      if (!bucket) return;
      bucket.consecutiveAutoWakeups++;
      if (trigger.kind !== "loop") {
        options.onChanged(sessionId);
        return;
      }
      const loopId = trigger.sourceIds[0];
      if (!loopId) return;
      const loop = bucket.loops.get(loopId);
      if (!loop) return;

      const failed = status === "failed" || status === "limited" || status === "cancelled";
      if (failed) loop.consecutiveFailures++;
      else loop.consecutiveFailures = 0;

      const reachedMax = loop.maxRuns !== undefined && loop.runCount >= loop.maxRuns;
      const expired = getNow() >= loop.expiresAt;
      if (!loop.recurring || reachedMax || expired) {
        bucket.loops.delete(loopId);
      } else if (loop.consecutiveFailures >= maxLoopFailures || bucket.consecutiveAutoWakeups >= maxAutoWakeups) {
        loop.status = "paused";
        if (bucket.consecutiveAutoWakeups >= maxAutoWakeups) bucket.pausedByCircuitBreaker = true;
      } else if (loop.status !== "paused") {
        loop.status = "scheduled";
      }
      syncTickTimer();
      options.onChanged(sessionId);
    },

    onBudgetExceeded(sessionId) {
      const bucket = buckets.get(sessionId);
      if (!bucket) return;
      let changed = false;
      for (const loop of bucket.loops.values()) {
        if (loop.status !== "paused") {
          loop.status = "paused";
          changed = true;
        }
      }
      if (changed) {
        syncTickTimer();
        options.onChanged(sessionId);
      }
    },

    clearSession(sessionId) {
      const bucket = buckets.get(sessionId);
      if (!bucket) return;
      if (bucket.coalesceTimer) clearTimeout(bucket.coalesceTimer);
      buckets.delete(sessionId);
      syncTickTimer();
    },

    hasAwaitingWakeup(sessionId) {
      const bucket = buckets.get(sessionId);
      if (!bucket) return false;
      if (bucket.buffered.length > 0) return true;
      for (const loop of bucket.loops.values()) {
        if (loop.status === "scheduled" || loop.status === "queued" || loop.status === "running") {
          return true;
        }
      }
      return false;
    },

    hasPendingWork() {
      for (const bucket of buckets.values()) {
        if (bucket.buffered.length > 0) return true;
        for (const loop of bucket.loops.values()) {
          if (loop.status === "scheduled" || loop.status === "queued" || loop.status === "running") {
            return true;
          }
        }
      }
      return false;
    },

    exportSessionLoops(sessionId) {
      const bucket = buckets.get(sessionId);
      if (!bucket) return [];
      return [...bucket.loops.values()].map(loop => ({
        ...toView(loop),
        ...(loop.lastCheckHash ? { lastCheckHash: loop.lastCheckHash } : {}),
      }));
    },

    restoreSessionLoops(sessionId, snapshots) {
      if (!snapshots.length) return;
      const bucket = ensureBucket(sessionId);
      const nowMs = getNow();
      for (const snap of snapshots) {
        if (nowMs >= snap.expiresAt) continue;
        const recurring = snap.kind === "cron" && (snap.maxRuns === undefined || snap.runCount < snap.maxRuns);
        bucket.loops.set(snap.id, {
          id: snap.id,
          kind: snap.kind,
          status: snap.status === "paused" ? "paused" : "scheduled",
          prompt: snap.prompt,
          ...(snap.reason ? { reason: snap.reason } : {}),
          ...(snap.expression ? { expression: snap.expression } : {}),
          ...(snap.delaySeconds !== undefined ? { delaySeconds: snap.delaySeconds } : {}),
          recurring,
          ...(snap.timerCondition ? { timerCondition: snap.timerCondition } : {}),
          ...(snap.exactTiming ? { exactTiming: true } : {}),
          ...(snap.checkCommand ? { checkCommand: snap.checkCommand } : {}),
          ...(snap.lastCheckHash ? { lastCheckHash: snap.lastCheckHash } : {}),
          ...(snap.useLoopFile ? { useLoopFile: true } : {}),
          runCount: snap.runCount,
          ...(snap.maxRuns !== undefined ? { maxRuns: snap.maxRuns } : {}),
          consecutiveFailures: snap.consecutiveFailures,
          createdAt: snap.createdAt,
          nextFireAt: snap.nextFireAt,
          expiresAt: snap.expiresAt,
          ...(snap.lastRunAt !== undefined ? { lastRunAt: snap.lastRunAt } : {}),
        });
      }
      syncTickTimer();
      options.onChanged(sessionId);
    },

    tick,
    flushBuffered,

    setSuspended(nextSuspended) {
      suspended = nextSuspended;
      syncTickTimer();
    },

    close() {
      closed = true;
      if (tickTimer) {
        clearInterval(tickTimer);
        tickTimer = undefined;
      }
      for (const bucket of buckets.values()) {
        if (bucket.coalesceTimer) clearTimeout(bucket.coalesceTimer);
      }
      buckets.clear();
    },
  };
}
