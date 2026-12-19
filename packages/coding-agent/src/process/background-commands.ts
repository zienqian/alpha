import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type {
  BackgroundCommandEvent,
  BackgroundCommandManager,
  BackgroundCommandNotification,
  BackgroundCommandOptions,
  BackgroundCommandOutputResult,
  BackgroundCommandStatus,
  BackgroundCommandStopResult,
  BackgroundCommandSummary,
} from '../contracts';
import { byteLength, headTail, positive } from '../internal';

const DEFAULT_MAX_CONCURRENT = 16;
const DEFAULT_MAX_BACKGROUND_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes (Claude Code default)
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024; // 256 KiB per channel in memory
const MAX_LOG_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB on disk per task
const MAX_RETAINED_TASKS = 50;
const PREVIEW_MAX_BYTES = 24 * 1024;

export interface AdoptedBackgroundTask {
  readonly taskId: string;
  readonly outputPath?: string;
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
  readonly startedAt: number;
  readonly initialStdout: string;
  readonly initialStderr: string;
  readonly initialTruncated: boolean;
  readonly killProcess: (child: ChildProcess, signal: NodeJS.Signals) => Promise<void>;
}

export interface InternalBackgroundCommandManager extends BackgroundCommandManager {
  adopt(params: AdoptBackgroundProcessParams): AdoptedBackgroundTask | undefined;
}

interface ManagedTask {
  readonly taskId: string;
  readonly command: string;
  readonly cwd: string;
  readonly label?: string;
  readonly isDaemon: boolean;
  readonly notificationTimeoutSeconds?: number;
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
  ttlTimer?: ReturnType<typeof setTimeout>;
  notificationTimer?: ReturnType<typeof setTimeout>;
  stopPromise?: Promise<void>;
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

export function createBackgroundCommandManager(options?: BackgroundCommandOptions): InternalBackgroundCommandManager {
  const maxConcurrent = positive(options?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT, 'BACKGROUND_CONCURRENCY', 128);
  const maxBackgroundTimeoutMs = options?.maxBackgroundTimeoutMs === null
    ? null
    : positive(options?.maxBackgroundTimeoutMs ?? DEFAULT_MAX_BACKGROUND_TIMEOUT_MS, 'BACKGROUND_TIMEOUT', 2_147_483_647);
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
      command: task.command,
      cwd: task.cwd,
      ...(task.label ? { label: task.label } : {}),
      ...(task.isDaemon ? { isDaemon: true } : {}),
      ...(task.notificationTimeoutSeconds !== undefined ? { notificationTimeoutSeconds: task.notificationTimeoutSeconds } : {}),
      status: task.status,
      ...(task.pid !== undefined ? { pid: task.pid } : {}),
      startedAt: task.startedAt,
      ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
      elapsedMs: Math.max(0, end - task.startedAt),
      ...(task.status !== 'running' ? { exitCode: task.exitCode } : {}),
      ...(task.outputPath ? { outputPath: task.outputPath } : {}),
    };
  }

  function finalizeTask(task: ManagedTask, exitCode: number | null, terminatedBy?: 'killed' | 'timed_out'): void {
    if (task.status !== 'running') return;
    if (task.ttlTimer) {
      clearTimeout(task.ttlTimer);
      task.ttlTimer = undefined;
    }
    if (task.notificationTimer) {
      clearTimeout(task.notificationTimer);
      task.notificationTimer = undefined;
    }
    task.exitCode = exitCode;
    task.endedAt = Date.now();
    if (terminatedBy === 'killed') task.status = 'killed';
    else if (terminatedBy === 'timed_out') task.status = 'timed_out';
    else if (exitCode === 0) task.status = 'completed';
    else task.status = 'failed';
    closeLog(task);
    notifyWaiters(task);
    emitChanged();
    if (!disposed && !task.notified) {
      emitEvent({
        type: 'exited',
        taskId: task.taskId,
        command: task.command,
        cwd: task.cwd,
        ...(task.label ? { label: task.label } : {}),
        isDaemon: task.isDaemon,
        status: task.status,
        exitCode: task.exitCode,
        elapsedMs: Math.max(0, task.endedAt - task.startedAt),
        ...(task.outputPath ? { outputPath: task.outputPath } : {}),
        tail: summarizeTail(task.stdout, task.stderr),
      });
    }
  }

  async function terminateTask(task: ManagedTask, reason: 'killed' | 'timed_out'): Promise<void> {
    if (task.status !== 'running') return;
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
    maxBackgroundTimeoutMs,

    adopt(params: AdoptBackgroundProcessParams): AdoptedBackgroundTask | undefined {
      if (disposed || activeCount() >= maxConcurrent) return undefined;
      pruneOldCompleted();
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

      const isDaemon = Boolean(params.isDaemon);
      const notificationTimeoutSeconds = !isDaemon && typeof params.notificationTimeoutSeconds === 'number' && Number.isFinite(params.notificationTimeoutSeconds) && params.notificationTimeoutSeconds >= 1
        ? Math.min(3600, Math.floor(params.notificationTimeoutSeconds))
        : undefined;

      const task: ManagedTask = {
        taskId,
        command: params.command,
        cwd: params.cwd,
        ...(params.label?.trim() ? { label: params.label.trim().slice(0, 160) } : {}),
        isDaemon,
        ...(notificationTimeoutSeconds !== undefined ? { notificationTimeoutSeconds } : {}),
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
        waiters: new Set(),
      };

      if (params.initialStdout) writeLog(task, 'stdout', params.initialStdout);
      if (params.initialStderr) writeLog(task, 'stderr', params.initialStderr);

      if (!isDaemon && maxBackgroundTimeoutMs !== null) {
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

      return {
        taskId,
        outputPath,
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
      if (!alreadyExited) {
        await terminateTask(task, 'killed');
      }
      task.notified = true;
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

    markNotified(taskId: string): boolean {
      const task = tasks.get(taskId);
      if (!task || task.status === 'running' || task.notified) return false;
      task.notified = true;
      return true;
    },

    consumeNotifications(): readonly BackgroundCommandNotification[] {
      const ready: BackgroundCommandNotification[] = [];
      for (const task of tasks.values()) {
        if (task.status === 'running' || task.notified) continue;
        if (task.isDaemon && task.status !== 'failed') {
          task.notified = true;
          continue;
        }
        task.notified = true;
        const end = task.endedAt ?? Date.now();
        ready.push({
          taskId: task.taskId,
          command: task.command,
          status: task.status,
          exitCode: task.exitCode,
          elapsedMs: Math.max(0, end - task.startedAt),
          ...(task.outputPath ? { outputPath: task.outputPath } : {}),
          tail: summarizeTail(task.stdout, task.stderr),
        });
      }
      return ready;
    },

    async dispose(): Promise<void> {
      disposed = true;
      const running = [...tasks.values()].filter(task => task.status === 'running');
      await Promise.all(running.map(task => terminateTask(task, 'killed')));
      for (const task of tasks.values()) {
        if (task.ttlTimer) {
          clearTimeout(task.ttlTimer);
          task.ttlTimer = undefined;
        }
        if (task.notificationTimer) {
          clearTimeout(task.notificationTimer);
          task.notificationTimer = undefined;
        }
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
