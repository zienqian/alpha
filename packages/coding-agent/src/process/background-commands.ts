import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type {
  BackgroundCommandEvent,
  BackgroundCommandKind,
  BackgroundCommandManager,
  BackgroundCommandNotification,
  BackgroundCommandOptions,
  BackgroundCommandOutputResult,
  BackgroundCommandStatus,
  BackgroundCommandStopResult,
  BackgroundCommandSummary,
  MonitorStartConfig,
} from '../contracts';
import { byteLength, clip, failure, headTail, positive } from '../internal';

const DEFAULT_MAX_CONCURRENT = 16;
const DEFAULT_MAX_CONCURRENT_MONITORS = 4;
const DEFAULT_MAX_BACKGROUND_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_MONITOR_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_MONITOR_MAX_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_MONITOR_DEBOUNCE_MS = 250;
const DEFAULT_MONITOR_MIN_EMIT_INTERVAL_MS = 1000;
const DEFAULT_MONITOR_MAX_EVENTS = 30;
const MAX_MONITOR_LINE_BYTES = 4 * 1024;
const MAX_MONITOR_BATCH_LINES = 50;
const MAX_MONITOR_BATCH_BYTES = 8 * 1024;
export const MAX_MONITOR_PATTERN_LENGTH = 512;
const MAX_MONITOR_MATCH_PROBE_BYTES = 2048;
const MAX_PENDING_NOTIFICATIONS_PER_TASK = 32;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024; // 256 KiB per channel in memory
const MAX_LOG_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB on disk per task
const MAX_RETAINED_TASKS = 50;
const PREVIEW_MAX_BYTES = 24 * 1024;

export function compileMonitorPattern(pattern: string): RegExp {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_MONITOR_PATTERN_LENGTH) {
    throw failure('INVALID_MONITOR_PATTERN', {
      reason: `matchPattern must be between 1 and ${MAX_MONITOR_PATTERN_LENGTH} characters.`,
    });
  }
  try {
    return new RegExp(pattern);
  } catch (cause) {
    throw failure('INVALID_MONITOR_PATTERN', {
      reason: cause instanceof Error ? cause.message : 'Invalid regular expression.',
    });
  }
}

export interface AdoptedBackgroundTask {
  readonly taskId: string;
  readonly kind: BackgroundCommandKind;
  readonly outputPath?: string;
  readonly timeoutMs?: number;
  readonly expiresAt?: number;
  readonly maxEvents?: number;
  append(channel: 'stdout' | 'stderr', text: string): void;
  markExited(exitCode: number | null, terminatedBy?: 'killed' | 'timed_out'): void;
}

export interface AdoptBackgroundProcessParams {
  readonly child: ChildProcess;
  readonly command: string;
  readonly cwd: string;
  readonly label?: string;
  readonly isDaemon?: boolean;
  readonly notificationTimeoutSeconds?: number;
  readonly monitor?: MonitorStartConfig;
  readonly startedAt: number;
  readonly initialStdout: string;
  readonly initialStderr: string;
  readonly initialTruncated: boolean;
  readonly killProcess: (child: ChildProcess, signal: NodeJS.Signals) => Promise<void>;
}

export interface InternalBackgroundCommandManager extends BackgroundCommandManager {
  canAdopt(kind?: BackgroundCommandKind): { readonly ok: true } | { readonly ok: false; readonly code: 'BACKGROUND_LIMIT_EXCEEDED' | 'MONITOR_LIMIT_EXCEEDED' };
  adopt(params: AdoptBackgroundProcessParams): AdoptedBackgroundTask | undefined;
}

interface MonitorRuntimeState {
  readonly label: string;
  readonly timeoutMs: number;
  readonly expiresAt: number;
  readonly matchRegex?: RegExp;
  readonly includeStderr: boolean;
  readonly debounceMs: number;
  readonly maxEvents: number;
  stdoutLineBuffer: string;
  stderrLineBuffer: string;
  pendingLines: string[];
  pendingBytes: number;
  droppedLines: number;
  eventCount: number;
  firstPendingAt?: number;
  lastEmitAt?: number;
  debounceTimer?: ReturnType<typeof setTimeout>;
}

interface ManagedTask {
  readonly taskId: string;
  readonly kind: BackgroundCommandKind;
  readonly command: string;
  readonly cwd: string;
  readonly label?: string;
  readonly isDaemon: boolean;
  readonly notificationTimeoutSeconds?: number;
  readonly monitor?: MonitorRuntimeState;
  readonly pid?: number;
  readonly startedAt: number;
  readonly child: ChildProcess;
  readonly killProcess: (child: ChildProcess, signal: NodeJS.Signals) => Promise<void>;
  readonly outputPath?: string;
  logStream?: WriteStream;
  logBytesWritten: number;
  status: BackgroundCommandStatus;
  exitCode: number | null;
  endedAt?: number;
  stdout: string;
  stderr: string;
  stdoutReadOffset: number;
  stderrReadOffset: number;
  truncated: boolean;
  notified: boolean;
  stoppedExplicitly: boolean;
  eventSeq: number;
  ackedSeq: number;
  readonly pendingNotifications: BackgroundCommandNotification[];
  ttlTimer?: ReturnType<typeof setTimeout>;
  notificationTimer?: ReturnType<typeof setTimeout>;
  stopPromise?: Promise<void>;
  terminationReason?: 'killed' | 'timed_out' | 'quota_reached';
  readonly waiters: Set<() => void>;
}

function appendBounded(current: string, chunk: string, maxBytes: number): { text: string; truncated: boolean; trimmedChars: number } {
  if (!chunk) return { text: current, truncated: false, trimmedChars: 0 };
  const combined = current + chunk;
  if (byteLength(combined) <= maxBytes) {
    return { text: combined, truncated: false, trimmedChars: 0 };
  }
  // Retain the tail so long-running processes always expose fresh logs while bounding RAM.
  const bytes = new TextEncoder().encode(combined);
  let start = Math.max(0, bytes.length - maxBytes);
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  const retained = new TextDecoder().decode(bytes.subarray(start));
  const trimmedChars = combined.length - retained.length;
  return { text: retained, truncated: true, trimmedChars };
}

function summarizeTail(stdout: string, stderr: string): string {
  const combined = [stdout.trimEnd(), stderr.trimEnd() ? `stderr:\n${stderr.trimEnd()}` : ''].filter(Boolean).join('\n');
  if (!combined) return '(no output)';
  return headTail(combined, 1024);
}

function enqueuePendingNotification(task: ManagedTask, notification: BackgroundCommandNotification): void {
  if (task.pendingNotifications.length >= MAX_PENDING_NOTIFICATIONS_PER_TASK) {
    const nonTerminalIdx = task.pendingNotifications.findIndex(item => item.eventType === 'monitor_lines');
    if (nonTerminalIdx >= 0) task.pendingNotifications.splice(nonTerminalIdx, 1);
    else task.pendingNotifications.shift();
  }
  task.pendingNotifications.push(notification);
}

export function createBackgroundCommandManager(options?: BackgroundCommandOptions): InternalBackgroundCommandManager {
  const maxConcurrent = positive(options?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT, 'BACKGROUND_CONCURRENCY', 128);
  const maxConcurrentMonitors = positive(options?.maxConcurrentMonitors ?? DEFAULT_MAX_CONCURRENT_MONITORS, 'MONITOR_CONCURRENCY', maxConcurrent);
  const maxBackgroundTimeoutMs = options?.maxBackgroundTimeoutMs === null
    ? null
    : positive(options?.maxBackgroundTimeoutMs ?? DEFAULT_MAX_BACKGROUND_TIMEOUT_MS, 'BACKGROUND_TIMEOUT', 2_147_483_647);
  const monitorMaxTimeoutMs = positive(options?.monitorMaxTimeoutMs ?? DEFAULT_MONITOR_MAX_TIMEOUT_MS, 'MONITOR_TIMEOUT', 2_147_483_647);
  const monitorDefaultTimeoutMs = Math.min(
    monitorMaxTimeoutMs,
    positive(options?.monitorDefaultTimeoutMs ?? DEFAULT_MONITOR_TIMEOUT_MS, 'MONITOR_TIMEOUT', 2_147_483_647),
  );
  const monitorMinEmitIntervalMs = options?.monitorMinEmitIntervalMs !== undefined
    ? Math.max(0, Math.min(60_000, Math.floor(options.monitorMinEmitIntervalMs)))
    : DEFAULT_MONITOR_MIN_EMIT_INTERVAL_MS;
  const maxOutputBytes = positive(options?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, 'BACKGROUND_OUTPUT_LIMIT', 4 * 1024 * 1024);

  const sessionNonce = globalThis.crypto.randomUUID().slice(0, 8);
  const logDir = join(tmpdir(), 'alphacode-bg', sessionNonce);
  let logDirCreated = false;
  let seq = 0;
  let disposed = false;
  const tasks = new Map<string, ManagedTask>();

  function activeCount(): number {
    let count = 0;
    for (const task of tasks.values()) {
      if (task.status === 'running') count++;
    }
    return count;
  }

  function activeMonitorCount(): number {
    let count = 0;
    for (const task of tasks.values()) {
      if (task.status === 'running' && task.kind === 'monitor') count++;
    }
    return count;
  }

  function pruneOldCompleted(): void {
    if (tasks.size <= MAX_RETAINED_TASKS) return;
    for (const [id, task] of tasks) {
      if (tasks.size <= MAX_RETAINED_TASKS) break;
      if (task.status !== 'running') tasks.delete(id);
    }
  }

  function writeLog(task: ManagedTask, channel: 'stdout' | 'stderr', text: string): void {
    if (!task.logStream || !text || task.logBytesWritten >= MAX_LOG_FILE_BYTES) return;
    const prefix = channel === 'stderr' ? '[stderr] ' : '';
    const payload = prefix ? `${prefix}${text}` : text;
    const bytes = byteLength(payload);
    if (task.logBytesWritten + bytes > MAX_LOG_FILE_BYTES) {
      task.logBytesWritten = MAX_LOG_FILE_BYTES;
      try { task.logStream.write('\n[... log file truncated at 10 MiB ...]\n'); } catch { /* Best effort. */ }
      return;
    }
    task.logBytesWritten += bytes;
    try { task.logStream.write(payload); } catch { /* Best effort. */ }
  }

  function closeLog(task: ManagedTask): void {
    if (!task.logStream) return;
    const stream = task.logStream;
    task.logStream = undefined;
    try { stream.end(); } catch { /* Best effort. */ }
  }

  function notifyWaiters(task: ManagedTask): void {
    for (const resolve of task.waiters) resolve();
    task.waiters.clear();
  }

  function emitChanged(): void {
    try { options?.onChanged?.([...tasks.values()].map(summaryOf)); }
    catch { /* Observation only. */ }
  }

  function emitEvent(event: BackgroundCommandEvent): void {
    try { options?.onEvent?.(event); }
    catch { /* Observation only. */ }
  }

  function summaryOf(task: ManagedTask): BackgroundCommandSummary {
    const end = task.endedAt ?? Date.now();
    return {
      taskId: task.taskId,
      ...(task.kind === 'monitor' ? { kind: 'monitor' as const } : {}),
      command: task.command,
      cwd: task.cwd,
      ...(task.label ? { label: task.label } : {}),
      ...(task.isDaemon ? { isDaemon: true } : {}),
      ...(task.notificationTimeoutSeconds !== undefined ? { notificationTimeoutSeconds: task.notificationTimeoutSeconds } : {}),
      status: task.status,
      ...(task.pid !== undefined ? { pid: task.pid } : {}),
      startedAt: task.startedAt,
      ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
      ...(task.monitor ? { expiresAt: task.monitor.expiresAt, eventCount: task.monitor.eventCount, maxEvents: task.monitor.maxEvents } : {}),
      elapsedMs: Math.max(0, end - task.startedAt),
      ...(task.status !== 'running' ? { exitCode: task.exitCode } : {}),
      ...(task.outputPath ? { outputPath: task.outputPath } : {}),
    };
  }

  function clearMonitorDebounce(task: ManagedTask): void {
    if (task.monitor?.debounceTimer) {
      clearTimeout(task.monitor.debounceTimer);
      task.monitor.debounceTimer = undefined;
    }
  }

  function acceptMonitorLine(task: ManagedTask, rawLine: string, channel: 'stdout' | 'stderr'): void {
    const monitor = task.monitor;
    if (!monitor || disposed || task.stoppedExplicitly || task.status !== 'running') return;
    const cleaned = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!cleaned.trim()) return;
    const clipped = byteLength(cleaned) > MAX_MONITOR_LINE_BYTES
      ? `${clip(cleaned, MAX_MONITOR_LINE_BYTES)} [truncated]`
      : cleaned;
    if (monitor.matchRegex) {
      const probe = byteLength(clipped) > MAX_MONITOR_MATCH_PROBE_BYTES
        ? clip(clipped, MAX_MONITOR_MATCH_PROBE_BYTES)
        : clipped;
      monitor.matchRegex.lastIndex = 0;
      if (!monitor.matchRegex.test(probe)) return;
    }
    const formatted = channel === 'stderr' ? `[stderr] ${clipped}` : clipped;
    const lineBytes = byteLength(formatted) + 1;
    if (
      monitor.pendingLines.length >= MAX_MONITOR_BATCH_LINES
      || (monitor.pendingLines.length > 0 && monitor.pendingBytes + lineBytes > MAX_MONITOR_BATCH_BYTES)
    ) {
      monitor.droppedLines++;
      return;
    }
    monitor.pendingLines.push(formatted);
    monitor.pendingBytes += lineBytes;
  }

  function scheduleMonitorFlush(task: ManagedTask): void {
    const monitor = task.monitor;
    if (!monitor || disposed || task.stoppedExplicitly || task.status !== 'running') return;
    if (monitor.pendingLines.length === 0 || monitor.debounceTimer) return;
    const now = Date.now();
    if (monitor.firstPendingAt === undefined) monitor.firstPendingAt = now;
    const sinceLast = monitor.lastEmitAt === undefined ? Number.POSITIVE_INFINITY : Math.max(0, now - monitor.lastEmitAt);
    const cooldownWait = Math.max(0, monitorMinEmitIntervalMs - sinceLast);
    const maxCoalesce = Math.max(monitor.debounceMs * 4, 1000);
    const remainingCoalesce = Math.max(0, maxCoalesce - (now - monitor.firstPendingAt));
    const delay = Math.max(cooldownWait, Math.min(monitor.debounceMs, remainingCoalesce));
    monitor.debounceTimer = setTimeout(() => {
      monitor.debounceTimer = undefined;
      flushMonitorBatch(task, false);
    }, delay);
    monitor.debounceTimer.unref?.();
  }

  function ingestMonitorText(task: ManagedTask, channel: 'stdout' | 'stderr', text: string): void {
    const monitor = task.monitor;
    if (!monitor || !text || disposed || task.stoppedExplicitly || task.status !== 'running') return;
    if (channel === 'stderr' && !monitor.includeStderr) return;

    let buf = (channel === 'stdout' ? monitor.stdoutLineBuffer : monitor.stderrLineBuffer) + text;
    let newlineIdx = buf.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = buf.slice(0, newlineIdx);
      buf = buf.slice(newlineIdx + 1);
      acceptMonitorLine(task, line, channel);
      newlineIdx = buf.indexOf('\n');
    }
    // Bound line buffers without newlines (e.g. progress bars or binary chunks).
    while (byteLength(buf) > MAX_MONITOR_LINE_BYTES) {
      const chunk = clip(buf, MAX_MONITOR_LINE_BYTES);
      buf = buf.slice(chunk.length);
      acceptMonitorLine(task, `${chunk} [truncated]`, channel);
    }
    if (channel === 'stdout') monitor.stdoutLineBuffer = buf;
    else monitor.stderrLineBuffer = buf;

    if (monitor.pendingLines.length > 0) {
      scheduleMonitorFlush(task);
    }
  }

  function flushMonitorBatch(task: ManagedTask, isFinalFlush: boolean): void {
    const monitor = task.monitor;
    if (!monitor || disposed || task.stoppedExplicitly || task.status !== 'running') return;
    clearMonitorDebounce(task);

    if (isFinalFlush) {
      if (monitor.stdoutLineBuffer) {
        const rem = monitor.stdoutLineBuffer;
        monitor.stdoutLineBuffer = '';
        acceptMonitorLine(task, rem, 'stdout');
      }
      if (monitor.includeStderr && monitor.stderrLineBuffer) {
        const rem = monitor.stderrLineBuffer;
        monitor.stderrLineBuffer = '';
        acceptMonitorLine(task, rem, 'stderr');
      }
    }

    if (monitor.pendingLines.length === 0) return;
    if (monitor.eventCount >= monitor.maxEvents) {
      monitor.pendingLines = [];
      monitor.pendingBytes = 0;
      monitor.droppedLines = 0;
      monitor.firstPendingAt = undefined;
      return;
    }

    monitor.eventCount++;
    const lines = monitor.pendingLines.splice(0, monitor.pendingLines.length);
    const droppedLines = monitor.droppedLines;
    monitor.pendingBytes = 0;
    monitor.droppedLines = 0;
    monitor.firstPendingAt = undefined;
    monitor.lastEmitAt = Date.now();

    const eventSeq = ++task.eventSeq;
    const elapsedMs = Math.max(0, Date.now() - task.startedAt);
    const event: BackgroundCommandEvent = {
      type: 'monitor_lines',
      seq: eventSeq,
      taskId: task.taskId,
      command: task.command,
      cwd: task.cwd,
      label: monitor.label,
      lines,
      droppedLines,
      eventCount: monitor.eventCount,
      maxEvents: monitor.maxEvents,
      elapsedMs,
      ...(task.outputPath ? { outputPath: task.outputPath } : {}),
    };
    enqueuePendingNotification(task, {
      kind: 'monitor',
      eventType: 'monitor_lines',
      seq: eventSeq,
      taskId: task.taskId,
      command: task.command,
      label: monitor.label,
      status: task.status,
      elapsedMs,
      ...(task.outputPath ? { outputPath: task.outputPath } : {}),
      tail: lines.join('\n'),
      lines,
      droppedLines,
      eventCount: monitor.eventCount,
      maxEvents: monitor.maxEvents,
    });
    emitChanged();
    emitEvent(event);

    if (!isFinalFlush && monitor.eventCount >= monitor.maxEvents) {
      void terminateTask(task, 'quota_reached');
    }
  }

  function finalizeTask(
    task: ManagedTask,
    exitCode: number | null,
    terminatedBy?: 'killed' | 'timed_out' | 'quota_reached',
  ): void {
    if (task.status !== 'running') return;
    const effectiveReason = terminatedBy ?? task.terminationReason;
    if (task.ttlTimer) {
      clearTimeout(task.ttlTimer);
      task.ttlTimer = undefined;
    }
    if (task.notificationTimer) {
      clearTimeout(task.notificationTimer);
      task.notificationTimer = undefined;
    }
    clearMonitorDebounce(task);

    // Flush any remaining matched output right before natural exit or deadline expiration.
    if (
      task.kind === 'monitor'
      && !disposed
      && !task.stoppedExplicitly
      && effectiveReason !== 'killed'
      && effectiveReason !== 'quota_reached'
    ) {
      flushMonitorBatch(task, true);
    }

    task.exitCode = exitCode;
    task.endedAt = Date.now();
    if (effectiveReason === 'killed' || effectiveReason === 'quota_reached') task.status = 'killed';
    else if (effectiveReason === 'timed_out') task.status = 'timed_out';
    else if (exitCode === 0) task.status = 'completed';
    else task.status = 'failed';
    closeLog(task);
    notifyWaiters(task);
    emitChanged();

    if (!disposed && !task.stoppedExplicitly && !task.notified) {
      const elapsedMs = Math.max(0, task.endedAt - task.startedAt);
      const tail = summarizeTail(task.stdout, task.stderr);
      const eventSeq = ++task.eventSeq;

      if (task.kind === 'monitor' && task.monitor && (effectiveReason === 'timed_out' || effectiveReason === 'quota_reached')) {
        const reason = effectiveReason === 'timed_out' ? 'timeout' : 'quota_reached';
        const event: BackgroundCommandEvent = {
          type: 'monitor_expired',
          seq: eventSeq,
          taskId: task.taskId,
          command: task.command,
          cwd: task.cwd,
          label: task.monitor.label,
          reason,
          elapsedMs,
          eventCount: task.monitor.eventCount,
          maxEvents: task.monitor.maxEvents,
          ...(task.outputPath ? { outputPath: task.outputPath } : {}),
          tail,
        };
        enqueuePendingNotification(task, {
          kind: 'monitor',
          eventType: 'monitor_expired',
          seq: eventSeq,
          taskId: task.taskId,
          command: task.command,
          label: task.monitor.label,
          status: task.status,
          exitCode: task.exitCode,
          elapsedMs,
          ...(task.outputPath ? { outputPath: task.outputPath } : {}),
          tail,
          eventCount: task.monitor.eventCount,
          maxEvents: task.monitor.maxEvents,
          expireReason: reason,
        });
        emitEvent(event);
        return;
      }

      const event: BackgroundCommandEvent = {
        type: 'exited',
        seq: eventSeq,
        ...(task.kind === 'monitor' ? { kind: 'monitor' as const } : {}),
        taskId: task.taskId,
        command: task.command,
        cwd: task.cwd,
        ...(task.label ? { label: task.label } : {}),
        isDaemon: task.isDaemon,
        status: task.status,
        exitCode: task.exitCode,
        elapsedMs,
        ...(task.outputPath ? { outputPath: task.outputPath } : {}),
        tail,
      };
      if (!(task.isDaemon && task.status !== 'failed')) {
        enqueuePendingNotification(task, {
          ...(task.kind === 'monitor' ? { kind: 'monitor' as const } : {}),
          eventType: 'exited',
          seq: eventSeq,
          taskId: task.taskId,
          command: task.command,
          ...(task.label ? { label: task.label } : {}),
          status: task.status,
          exitCode: task.exitCode,
          elapsedMs,
          ...(task.outputPath ? { outputPath: task.outputPath } : {}),
          tail,
        });
      }
      emitEvent(event);
    }
  }

  async function terminateTask(task: ManagedTask, reason: 'killed' | 'timed_out' | 'quota_reached'): Promise<void> {
    if (task.status !== 'running') return;
    task.terminationReason ??= reason;
    clearMonitorDebounce(task);
    if (!task.stopPromise) {
      task.stopPromise = (async () => {
        try {
          await task.killProcess(task.child, 'SIGTERM');
          if (process.platform !== 'win32' && task.status === 'running') {
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, 2000);
              const wake = () => { clearTimeout(timer); resolve(); };
              task.waiters.add(wake);
            });
            if (task.status === 'running') {
              await task.killProcess(task.child, 'SIGKILL');
            }
          }
        } catch {
          /* Best effort process cleanup. */
        } finally {
          finalizeTask(task, task.exitCode, reason);
        }
      })();
    }
    await task.stopPromise;
  }

  return {
    maxConcurrent,
    maxConcurrentMonitors,
    maxBackgroundTimeoutMs,
    monitorDefaultTimeoutMs,
    monitorMaxTimeoutMs,

    canAdopt(kind: BackgroundCommandKind = 'command') {
      if (disposed || activeCount() >= maxConcurrent) {
        return { ok: false as const, code: 'BACKGROUND_LIMIT_EXCEEDED' as const };
      }
      if (kind === 'monitor' && activeMonitorCount() >= maxConcurrentMonitors) {
        return { ok: false as const, code: 'MONITOR_LIMIT_EXCEEDED' as const };
      }
      return { ok: true as const };
    },

    adopt(params: AdoptBackgroundProcessParams): AdoptedBackgroundTask | undefined {
      const isMonitor = Boolean(params.monitor);
      if (disposed || activeCount() >= maxConcurrent) return undefined;
      if (isMonitor && activeMonitorCount() >= maxConcurrentMonitors) return undefined;
      pruneOldCompleted();

      let monitorState: MonitorRuntimeState | undefined;
      if (params.monitor) {
        const rawTimeout = params.monitor.timeoutMs ?? monitorDefaultTimeoutMs;
        const clampedTimeoutMs = Math.max(50, Math.min(monitorMaxTimeoutMs, Math.floor(rawTimeout)));
        const debounceMs = Math.max(10, Math.min(5000, Math.floor(params.monitor.debounceMs ?? DEFAULT_MONITOR_DEBOUNCE_MS)));
        const maxEvents = Math.max(1, Math.min(100, Math.floor(params.monitor.maxEvents ?? DEFAULT_MONITOR_MAX_EVENTS)));
        const matchRegex = params.monitor.matchPattern ? compileMonitorPattern(params.monitor.matchPattern) : undefined;
        const label = params.monitor.description.trim().slice(0, 160) || params.command.trim().slice(0, 160);
        monitorState = {
          label,
          timeoutMs: clampedTimeoutMs,
          expiresAt: params.startedAt + clampedTimeoutMs,
          ...(matchRegex ? { matchRegex } : {}),
          includeStderr: Boolean(params.monitor.includeStderr),
          debounceMs,
          maxEvents,
          stdoutLineBuffer: '',
          stderrLineBuffer: '',
          pendingLines: [],
          pendingBytes: 0,
          droppedLines: 0,
          eventCount: 0,
        };
      }

      const taskId = `bg_${++seq}`;
      let outputPath: string | undefined;
      let logStream: WriteStream | undefined;
      try {
        if (!logDirCreated) {
          mkdirSync(logDir, { recursive: true });
          logDirCreated = true;
        }
        outputPath = join(logDir, `${taskId}.log`);
        logStream = createWriteStream(outputPath, { flags: 'a', encoding: 'utf8' });
        logStream.on('error', () => {
          task.logStream = undefined;
        });
      } catch {
        outputPath = undefined;
        logStream = undefined;
      }

      const isDaemon = !isMonitor && Boolean(params.isDaemon);
      const notificationTimeoutSeconds = !isMonitor && !isDaemon && typeof params.notificationTimeoutSeconds === 'number' && Number.isFinite(params.notificationTimeoutSeconds) && params.notificationTimeoutSeconds >= 1
        ? Math.min(3600, Math.floor(params.notificationTimeoutSeconds))
        : undefined;
      const effectiveLabel = monitorState?.label ?? (params.label?.trim() ? params.label.trim().slice(0, 160) : undefined);

      const task: ManagedTask = {
        taskId,
        kind: isMonitor ? 'monitor' : 'command',
        command: params.command,
        cwd: params.cwd,
        ...(effectiveLabel ? { label: effectiveLabel } : {}),
        isDaemon,
        ...(notificationTimeoutSeconds !== undefined ? { notificationTimeoutSeconds } : {}),
        ...(monitorState ? { monitor: monitorState } : {}),
        pid: params.child.pid,
        startedAt: params.startedAt,
        child: params.child,
        killProcess: params.killProcess,
        outputPath,
        logStream,
        logBytesWritten: 0,
        status: 'running',
        exitCode: null,
        stdout: params.initialStdout,
        stderr: params.initialStderr,
        // Foreground result already returned initialStdout/initialStderr to the model.
        stdoutReadOffset: params.initialStdout.length,
        stderrReadOffset: params.initialStderr.length,
        truncated: params.initialTruncated,
        notified: false,
        stoppedExplicitly: false,
        eventSeq: 0,
        ackedSeq: 0,
        pendingNotifications: [],
        waiters: new Set(),
      };

      if (params.initialStdout) writeLog(task, 'stdout', params.initialStdout);
      if (params.initialStderr) writeLog(task, 'stderr', params.initialStderr);

      if (monitorState) {
        const remaining = Math.max(50, monitorState.expiresAt - Date.now());
        task.ttlTimer = setTimeout(() => {
          void terminateTask(task, 'timed_out');
        }, remaining);
        task.ttlTimer.unref?.();
      } else if (!isDaemon && maxBackgroundTimeoutMs !== null) {
        const remaining = Math.max(1000, maxBackgroundTimeoutMs - (Date.now() - params.startedAt));
        task.ttlTimer = setTimeout(() => {
          void terminateTask(task, 'timed_out');
        }, remaining);
        task.ttlTimer.unref?.();
      }

      if (notificationTimeoutSeconds !== undefined) {
        task.notificationTimer = setTimeout(() => {
          task.notificationTimer = undefined;
          if (disposed || task.status !== 'running') return;
          emitEvent({
            type: 'still_running',
            taskId: task.taskId,
            command: task.command,
            cwd: task.cwd,
            ...(task.label ? { label: task.label } : {}),
            elapsedMs: Math.max(0, Date.now() - task.startedAt),
            timeoutSeconds: notificationTimeoutSeconds,
            ...(task.outputPath ? { outputPath: task.outputPath } : {}),
            tail: summarizeTail(task.stdout, task.stderr),
          });
        }, notificationTimeoutSeconds * 1000);
        task.notificationTimer.unref?.();
      }

      tasks.set(taskId, task);
      emitChanged();

      if (monitorState) {
        if (params.initialStdout) ingestMonitorText(task, 'stdout', params.initialStdout);
        if (params.initialStderr && monitorState.includeStderr) ingestMonitorText(task, 'stderr', params.initialStderr);
      }

      return {
        taskId,
        kind: task.kind,
        outputPath,
        ...(monitorState ? { timeoutMs: monitorState.timeoutMs, expiresAt: monitorState.expiresAt, maxEvents: monitorState.maxEvents } : {}),
        append(channel, text) {
          if (!text) return;
          writeLog(task, channel, text);
          if (channel === 'stdout') {
            const next = appendBounded(task.stdout, text, maxOutputBytes);
            task.stdout = next.text;
            if (next.truncated) {
              task.truncated = true;
              task.stdoutReadOffset = Math.max(0, task.stdoutReadOffset - next.trimmedChars);
            }
          } else {
            const next = appendBounded(task.stderr, text, maxOutputBytes);
            task.stderr = next.text;
            if (next.truncated) {
              task.truncated = true;
              task.stderrReadOffset = Math.max(0, task.stderrReadOffset - next.trimmedChars);
            }
          }
          if (task.kind === 'monitor') {
            ingestMonitorText(task, channel, text);
          }
        },
        markExited(exitCode, terminatedBy) {
          finalizeTask(task, exitCode, terminatedBy);
        },
      };
    },

    list(): readonly BackgroundCommandSummary[] {
      return [...tasks.values()].map(summaryOf);
    },

    async getOutput(taskId, readOptions): Promise<BackgroundCommandOutputResult | undefined> {
      const task = tasks.get(taskId);
      if (!task) return undefined;

      const block = readOptions?.block ?? true;
      const waitMs = Math.min(Math.max(1, readOptions?.timeoutMs ?? 30_000), 600_000);
      let timedOutWaiting = false;

      if (block && task.status === 'running' && !readOptions?.signal?.aborted) {
        await new Promise<void>(resolve => {
          let done = false;
          const finish = (timedOut: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            task.waiters.delete(onWake);
            readOptions?.signal?.removeEventListener('abort', onAbort);
            if (timedOut && task.status === 'running') timedOutWaiting = true;
            resolve();
          };
          const onWake = () => finish(false);
          const onAbort = () => finish(false);
          const timer = setTimeout(() => finish(true), waitMs);
          task.waiters.add(onWake);
          readOptions?.signal?.addEventListener('abort', onAbort, { once: true });
          if (task.status !== 'running') finish(false);
        });
      }

      const fromStart = Boolean(readOptions?.fromStart);
      const rawStdout = fromStart ? task.stdout : task.stdout.slice(task.stdoutReadOffset);
      const rawStderr = fromStart ? task.stderr : task.stderr.slice(task.stderrReadOffset);
      task.stdoutReadOffset = task.stdout.length;
      task.stderrReadOffset = task.stderr.length;
      if (task.status !== 'running') {
        task.notified = true;
        task.ackedSeq = Math.max(task.ackedSeq, task.eventSeq);
        task.pendingNotifications.length = 0;
      }

      const stdout = headTail(rawStdout, PREVIEW_MAX_BYTES);
      const stderr = headTail(rawStderr, PREVIEW_MAX_BYTES);
      const truncated = task.truncated || stdout.length < rawStdout.length || stderr.length < rawStderr.length;

      return {
        ...summaryOf(task),
        stdout,
        stderr,
        truncated,
        ...(timedOutWaiting ? { timedOutWaiting: true } : {}),
        ...(fromStart ? { fromStart: true } : {}),
      };
    },

    async stop(taskId): Promise<BackgroundCommandStopResult | undefined> {
      const task = tasks.get(taskId);
      if (!task) return undefined;
      const alreadyExited = task.status !== 'running';
      task.stoppedExplicitly = true;
      clearMonitorDebounce(task);
      task.pendingNotifications.length = 0;
      task.ackedSeq = Math.max(task.ackedSeq, task.eventSeq);
      task.notified = true;
      if (!alreadyExited) {
        await terminateTask(task, 'killed');
      }
      const rawStdout = task.stdout.slice(task.stdoutReadOffset);
      const rawStderr = task.stderr.slice(task.stderrReadOffset);
      task.stdoutReadOffset = task.stdout.length;
      task.stderrReadOffset = task.stderr.length;
      return {
        ...summaryOf(task),
        alreadyExited,
        stdout: headTail(rawStdout, PREVIEW_MAX_BYTES),
        stderr: headTail(rawStderr, PREVIEW_MAX_BYTES),
        truncated: task.truncated,
      };
    },

    isEventPending(taskId: string, eventSeq?: number): boolean {
      const task = tasks.get(taskId);
      if (!task) return false;
      if (eventSeq !== undefined) {
        return eventSeq > task.ackedSeq && task.pendingNotifications.some(item => item.seq === eventSeq);
      }
      return task.status !== 'running' && !task.notified;
    },

    markNotified(taskId: string, eventSeq?: number): boolean {
      const task = tasks.get(taskId);
      if (!task) return false;
      if (eventSeq !== undefined) {
        if (eventSeq <= task.ackedSeq) return false;
        const hadMatching = task.pendingNotifications.some(item => (item.seq ?? 0) <= eventSeq);
        task.ackedSeq = Math.max(task.ackedSeq, eventSeq);
        for (let i = task.pendingNotifications.length - 1; i >= 0; i--) {
          const item = task.pendingNotifications[i];
          if (item && (item.seq ?? 0) <= task.ackedSeq) {
            task.pendingNotifications.splice(i, 1);
          }
        }
        if (task.status !== 'running' && task.pendingNotifications.length === 0) {
          task.notified = true;
        }
        return hadMatching;
      }
      if (task.status === 'running' || task.notified) return false;
      task.notified = true;
      task.ackedSeq = Math.max(task.ackedSeq, task.eventSeq);
      task.pendingNotifications.length = 0;
      return true;
    },

    consumeNotifications(): readonly BackgroundCommandNotification[] {
      const ready: BackgroundCommandNotification[] = [];
      for (const task of tasks.values()) {
        if (task.pendingNotifications.length === 0) continue;
        let maxSeq = task.ackedSeq;
        for (const item of task.pendingNotifications) {
          const itemSeq = item.seq ?? 0;
          if (itemSeq > 0 && itemSeq <= task.ackedSeq) continue;
          ready.push(item);
          if (itemSeq > maxSeq) maxSeq = itemSeq;
        }
        task.ackedSeq = Math.max(task.ackedSeq, maxSeq);
        task.pendingNotifications.length = 0;
        if (task.status !== 'running') {
          task.notified = true;
        }
      }
      return ready;
    },

    async dispose(): Promise<void> {
      disposed = true;
      const running = [...tasks.values()].filter(task => task.status === 'running');
      for (const task of running) {
        task.stoppedExplicitly = true;
        clearMonitorDebounce(task);
      }
      await Promise.all(running.map(task => terminateTask(task, 'killed')));
      for (const task of tasks.values()) {
        clearMonitorDebounce(task);
        if (task.ttlTimer) {
          clearTimeout(task.ttlTimer);
          task.ttlTimer = undefined;
        }
        if (task.notificationTimer) {
          clearTimeout(task.notificationTimer);
          task.notificationTimer = undefined;
        }
        task.pendingNotifications.length = 0;
        closeLog(task);
        notifyWaiters(task);
      }
      tasks.clear();
      emitChanged();
      if (logDirCreated) {
        await rm(logDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}
