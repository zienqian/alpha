import spawn from 'cross-spawn';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ChildProcess } from 'node:child_process';
import type { CommandInput, CommandOutcome, FileAccess, MonitorStartConfig } from '../contracts';
import { byteLength, checkSignal, clip, codeOf, failure, positive, headTail } from '../internal';
import { resolvePath } from '../files';
import type { AdoptedBackgroundTask, InternalBackgroundCommandManager } from './background-commands';
import { commandEnv, shellArgs, type Shell } from './shell';

interface ProcessOptions {
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number | null;
  maxTimeoutMs?: number | null;
  maxOutputBytes?: number;
  outputMode?: 'prefix' | 'head-tail';
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  windowsVerbatimArguments?: boolean;
  commandLabel?: string;
  taskLabel?: string;
  runInBackground?: boolean;
  isDaemon?: boolean;
  notificationTimeoutSeconds?: number;
  monitor?: MonitorStartConfig;
  backgroundManager?: InternalBackgroundCommandManager;
  onOutput?: (channel: 'stdout' | 'stderr', text: string) => void;
  /** Every decoded chunk, before preview clipping. Capture failures must not alter process facts. */
  captureOutput?: (channel: 'stdout' | 'stderr', text: string) => void;
}

export async function killTree(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (!child.pid) return;
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, signal); return; } catch { /* Already gone, or no process group. */ }
  } else {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    const killed = await new Promise<boolean>(resolve => {
      let killer: ChildProcess;
      try { killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); }
      catch { resolve(false); return; }
      const timer = setTimeout(() => { killer.kill(); resolve(false); }, 5000);
      const finish = (ok: boolean) => { clearTimeout(timer); resolve(ok); };
      killer.once('error', () => finish(false));
      killer.once('close', code => finish(code === 0));
    });
    if (killed) return;
  }
  try { child.kill(signal); } catch { /* Best effort after tree termination. */ }
}

/** OpenCode's cross-spawn/process-group approach, with Claude Code-style auto-backgrounding. */
export async function runProcess(executable: string, args: readonly string[], options: ProcessOptions): Promise<CommandOutcome> {
  if (options.signal?.aborted) return { status: 'not_started', code: 'CANCELLED' };
  const max = positive(options.maxOutputBytes ?? 49152, 'OUTPUT_LIMIT', 4 * 1024 * 1024);
  const timeoutMs = options.timeoutMs === null ? null : positive(options.timeoutMs ?? 60000, 'COMMAND_TIMEOUT', 2_147_483_647);
  const startedAt = Date.now();
  return new Promise(resolve => {
    let child: ChildProcess;
    let spawned = false, spawnFailed = false, exited = false, settled = false, closeSeen = false;
    let exitCode: number | null = null, reason: string | undefined;
    let stdout = '', stderr = '', truncated = false, outputIncomplete = false;
    let captured = 0;
    const observed = { stdout: 0, stderr: 0 };
    const channelMax = Math.floor(max / 2);
    let stop: Promise<void> | undefined;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let adopted: AdoptedBackgroundTask | undefined;
    let adoptedFinalized = false;
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };

    const capture = (channel: 'stdout' | 'stderr', text: string) => {
      if (!text) return;
      if (adopted) {
        if (!adoptedFinalized) adopted.append(channel, text);
        return;
      }
      if (settled) return;
      try { options.captureOutput?.(channel, text); } catch { /* The collector owns its failure status. */ }
      if (options.outputMode !== 'head-tail') {
        if (truncated) return;
        const retained = clip(text, Math.max(0, max - captured));
        if (retained.length < text.length) truncated = true;
        captured += byteLength(retained);
        if (channel === 'stdout') stdout += retained; else stderr += retained;
        if (retained) { try { void Promise.resolve(options.onOutput?.(channel, retained)).catch(() => undefined); } catch { /* Observation only. */ } }
        return;
      }
      const previous = channel === 'stdout' ? stdout : stderr;
      const combined = previous + text;
      if (byteLength(combined) > channelMax) truncated = true;
      if (channel === 'stdout') stdout = headTail(combined, channelMax); else stderr = headTail(combined, channelMax);
      const retained = clip(text, Math.max(0, channelMax - observed[channel]));
      observed[channel] += byteLength(retained);
      if (retained) {
        try { void Promise.resolve(options.onOutput?.(channel, retained)).catch(() => { /* Observation only. */ }); } catch { /* Observation only. */ }
      }
    };

    const cleanupForeground = (destroyPipes: boolean) => {
      clearTimeout(timeout); clearTimeout(closeTimer); clearTimeout(forceTimer);
      options.signal?.removeEventListener('abort', abort);
      if (destroyPipes) {
        // We attached readers immediately, including on Bun, and drained past the cap.
        child.stdin?.destroy();
        child.stdout?.destroy(); child.stderr?.destroy();
      }
    };

    const finalizeAdopted = () => {
      if (!adopted || adoptedFinalized) return;
      adoptedFinalized = true;
      clearTimeout(closeTimer);
      const outTail = decoders.stdout.end();
      const errTail = decoders.stderr.end();
      if (outTail) adopted.append('stdout', outTail);
      if (errTail) adopted.append('stderr', errTail);
      adopted.markExited(exitCode);
      child.stdin?.destroy();
      child.stdout?.destroy(); child.stderr?.destroy();
    };

    const promoteToBackground = (autoBackgrounded: boolean): boolean => {
      if (settled || reason || adopted || !options.backgroundManager) return false;
      const isMonitor = Boolean(options.monitor);
      const isDaemon = !isMonitor && Boolean(options.isDaemon);
      const notificationTimeoutSeconds = !isMonitor && !isDaemon ? options.notificationTimeoutSeconds : undefined;
      const task = options.backgroundManager.adopt({
        child,
        command: options.commandLabel ?? [executable, ...args].join(' '),
        cwd: options.cwd,
        ...(options.taskLabel ? { label: options.taskLabel } : {}),
        isDaemon,
        ...(notificationTimeoutSeconds !== undefined ? { notificationTimeoutSeconds } : {}),
        ...(options.monitor ? { monitor: options.monitor } : {}),
        startedAt,
        initialStdout: stdout,
        initialStderr: stderr,
        initialTruncated: truncated,
        killProcess: killTree,
      });
      if (!task) return false;
      adopted = task;
      settled = true;
      cleanupForeground(false);
      resolve({
        status: 'backgrounded',
        taskId: task.taskId,
        ...(task.kind === 'monitor' ? { kind: 'monitor' as const } : {}),
        ...(child.pid !== undefined ? { pid: child.pid } : {}),
        autoBackgrounded,
        ...(isDaemon ? { isDaemon: true } : {}),
        ...(notificationTimeoutSeconds !== undefined ? { notificationTimeoutSeconds } : {}),
        elapsedMs: Math.max(0, Date.now() - startedAt),
        ...(task.timeoutMs !== undefined ? { timeoutMs: task.timeoutMs } : (autoBackgrounded && timeoutMs !== null ? { timeoutMs } : {})),
        ...(task.expiresAt !== undefined ? { expiresAt: task.expiresAt } : {}),
        ...(task.maxEvents !== undefined ? { maxEvents: task.maxEvents } : {}),
        stdout,
        stderr,
        truncated,
        ...(task.outputPath ? { outputPath: task.outputPath } : {}),
      });
      if (closeSeen) finalizeAdopted();
      else if (exited) closeTimer = setTimeout(() => finalizeAdopted(), 1000);
      return true;
    };

    const finish = async () => {
      if (adopted) {
        finalizeAdopted();
        return;
      }
      if (settled) return;
      if (stop) await stop;
      if (settled) return;
      capture('stdout', decoders.stdout.end()); capture('stderr', decoders.stderr.end());
      settled = true; cleanupForeground(true);
      if (reason) resolve({ status: spawned && !spawnFailed ? 'unknown' : 'not_started', code: reason });
      else if (exitCode === null) resolve({ status: 'unknown', code: 'COMMAND_SIGNALLED' });
      else resolve({ status: 'exited', exitCode, stdout, stderr, truncated, outputIncomplete });
    };

    const terminate = (code: string) => {
      if (settled || reason || adopted) return;
      reason = code;
      // Do not cancel escalation just because the root exits: its group may remain.
      stop = (async () => {
        await killTree(child, 'SIGTERM');
        if (process.platform !== 'win32') {
          await new Promise<void>(done => { forceTimer = setTimeout(done, 3000); });
          await killTree(child, 'SIGKILL');
        }
      })();
      void stop.then(() => {
        if (closeSeen) void finish();
        else { closeTimer = setTimeout(() => { outputIncomplete = true; void finish(); }, 1000); }
      });
    };

    const onTimeout = () => {
      if (settled || reason || adopted) return;
      if (options.backgroundManager && spawned && !exited && promoteToBackground(true)) {
        return;
      }
      terminate('COMMAND_TIMEOUT');
    };

    const abort = () => terminate('COMMAND_CANCELLED');

    try {
      child = spawn(executable, [...args], {
        cwd: options.cwd, env: options.env ?? commandEnv(), windowsHide: true,
        windowsVerbatimArguments: options.windowsVerbatimArguments,
        detached: process.platform !== 'win32',
        stdio: [options.stdin !== undefined ? 'pipe' : 'ignore', process.platform === 'win32' ? 'overlapped' : 'pipe', process.platform === 'win32' ? 'overlapped' : 'pipe'],
      });
    } catch { resolve({ status: 'not_started', code: 'COMMAND_SPAWN_FAILED' }); return; }
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* Ignore EPIPE if the child exits without reading stdin. */ });
      child.stdin.end(options.stdin, 'utf8');
    }
    child.stdout?.on('data', (chunk: Buffer) => capture('stdout', decoders.stdout.write(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => capture('stderr', decoders.stderr.write(chunk)));
    child.stdout?.on('error', () => { outputIncomplete = true; });
    child.stderr?.on('error', () => { outputIncomplete = true; });
    child.once('spawn', () => {
      spawned = true;
      if (options.signal?.aborted) { abort(); return; }
      if ((options.runInBackground || options.monitor) && options.backgroundManager) {
        if (!promoteToBackground(false)) {
          terminate(options.monitor ? 'MONITOR_LIMIT_EXCEEDED' : 'BACKGROUND_LIMIT_EXCEEDED');
        }
      }
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      // cross-spawn may start cmd.exe before reporting that the requested program was absent.
      spawnFailed = !spawned || ['ENOENT', 'EACCES', 'ENOEXEC'].includes(error.code ?? '');
      reason ??= 'COMMAND_SPAWN_FAILED'; void finish();
    });
    child.once('exit', code => {
      exited = true; exitCode = code;
      if (adopted) {
        closeTimer = setTimeout(() => finalizeAdopted(), 1000);
        return;
      }
      // A descendant can retain the pipes after root exit. Bound the drain wait.
      if (!stop) closeTimer = setTimeout(() => { outputIncomplete = true; void finish(); }, 1000);
    });
    child.once('close', code => {
      closeSeen = true;
      if (!exited) exitCode = code;
      if (adopted) {
        finalizeAdopted();
        return;
      }
      void finish();
    });
    if (!options.runInBackground && timeoutMs !== null) {
      timeout = setTimeout(onTimeout, timeoutMs);
    }
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
  });
}

export async function runCommand(root: string, shell: Shell | null, input: CommandInput, options: Omit<ProcessOptions, 'cwd'>, access: FileAccess = 'workspace'): Promise<CommandOutcome> {
  let cwd: string;
  let effectiveTimeoutMs: number | null;
  try {
    checkSignal(options.signal);
    if (!shell) throw failure('SHELL_UNAVAILABLE');
    if (!input.command || input.command.length > 16384 || input.command.includes('\0')) throw failure('INVALID_COMMAND');
    if ((input.runInBackground || input.monitor) && !options.backgroundManager) throw failure('BACKGROUND_COMMANDS_DISABLED');
    if ((input.runInBackground || input.monitor) && options.backgroundManager) {
      const cap = options.backgroundManager.canAdopt(input.monitor ? 'monitor' : 'command');
      if (!cap.ok) throw failure(cap.code);
    }
    if (options.timeoutMs === null) {
      if (input.timeoutMs !== undefined) positive(input.timeoutMs, 'COMMAND_TIMEOUT', 2_147_483_647);
      effectiveTimeoutMs = null;
    } else {
      const defaultTimeoutMs = positive(options.timeoutMs ?? 60000, 'COMMAND_TIMEOUT', 2_147_483_647);
      const maxTimeoutMs = options.maxTimeoutMs === null
        ? 2_147_483_647
        : positive(Math.max(defaultTimeoutMs, options.maxTimeoutMs ?? Math.max(defaultTimeoutMs, 600_000)), 'COMMAND_TIMEOUT', 2_147_483_647);
      if (input.timeoutMs !== undefined) {
        const requested = positive(input.timeoutMs, 'COMMAND_TIMEOUT', 2_147_483_647);
        effectiveTimeoutMs = Math.min(requested, maxTimeoutMs);
      } else {
        effectiveTimeoutMs = defaultTimeoutMs;
      }
    }
    cwd = await resolvePath(root, input.cwd ?? '.', false, true, access);
  } catch (cause) { return { status: 'not_started', code: codeOf(cause, 'COMMAND_PREFLIGHT_FAILED') }; }
  const effectiveEnv = input.monitor
    ? { PYTHONUNBUFFERED: '1', FORCE_COLOR: '0', ...(options.env ?? commandEnv()) }
    : options.env;
  return runProcess(shell.path, shellArgs(shell, input.command), {
    ...options,
    ...(effectiveEnv ? { env: effectiveEnv } : {}),
    outputMode: 'head-tail',
    cwd,
    commandLabel: input.command,
    taskLabel: input.monitor?.description ?? input.description,
    runInBackground: input.monitor ? true : input.runInBackground,
    isDaemon: input.monitor ? false : input.isDaemon,
    notificationTimeoutSeconds: input.monitor ? undefined : input.notificationTimeoutSeconds,
    ...(input.monitor ? { monitor: input.monitor } : {}),
    timeoutMs: effectiveTimeoutMs,
    windowsVerbatimArguments: shell.family === 'cmd',
  });
}
