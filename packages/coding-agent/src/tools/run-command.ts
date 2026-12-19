import { createTool, type ToolContext } from '@alpha/adk/core';
import { z } from 'zod';
import type { CodingContext, CommandInput } from '../contracts';
import { emitCodingEvent } from '../context';
import { resolveCodingPath } from '../hands';
import { failure, relativePath } from '../internal';
import { captureCommandArtifacts } from '../command-artifacts';
import { rejected, result, takePlan, type Prepare } from './shared';

export const prepareCommand: Prepare = async (context, args) => {
  if (!context.shell) throw failure('SHELL_UNAVAILABLE');
  const cwd = context.fileAccess === 'host' ? (args.cwd as string | undefined) ?? '.' : relativePath((args.cwd as string | undefined) ?? '.', true);
  const resolvedCwd = await resolveCodingPath(context, cwd, false, true);
  return { kind: 'command', args: { ...args, cwd: context.fileAccess === 'host' ? resolvedCwd : cwd },
    preview: { type: 'command', command: args.command as string, cwd: resolvedCwd, shell: context.shell.path } };
};
export const runCommandTool = createTool({
  name: 'run_command', effect: 'unknown',
  description: 'Execute a command in the configured host shell shown in the system instructions. Requires host permission. Do NOT use run_command for codebase search or file reading (never run find, grep, rg, Get-ChildItem -Recurse, Select-String, cat, head, or tail) when dedicated search or read_file tools are available. Check exitCode, outputIncomplete, and background status. Shell exit codes are returned as reported by that shell.',
  input: z.strictObject({
    command: z.string().min(1).max(16384), cwd: z.string().min(1).max(512).optional(),
    timeoutMs: z.int().positive().max(2_147_483_647).optional().describe('Optional foreground timeout in milliseconds. Defaults to the configured command timeout (typically 120000 ms) and may be lowered or raised up to the configured maximum (typically 600000 ms). When background tasks are enabled, commands exceeding this timeout are automatically moved to the background instead of being killed.'),
    runInBackground: z.boolean().optional().describe('Set to true to run this command in the background immediately (e.g., dev servers or long builds). When it finishes, the system notifies you automatically; do not poll task_output in a loop.'),
    isDaemon: z.boolean().optional().describe('Set to true for long-running support processes meant to stay running indefinitely (e.g., dev servers, watchers, tunnels). Daemon processes do not trigger completion wakeups or auto-timeout termination.'),
    notificationTimeoutSeconds: z.int().min(10).max(3600).optional().describe('Optional reminder duration in seconds after a non-daemon command moves to the background. If it is still running after this duration, the system notifies you so you can inspect or stop it. Omit for daemon commands.'),
    description: z.string().trim().min(1).max(160).optional().describe('Briefly describe the purpose of this command in English, in one line. Describe the intended action, not a completed result. Display only; never part of the shell command.'),
  }),
  async execute(_args, ctx: ToolContext<CodingContext>) {
    const plan = takePlan(ctx, 'command');
    if (plan.rejected) return rejected(ctx, plan.rejected);
    const input: CommandInput = {
      command: plan.args.command as string,
      cwd: plan.args.cwd as string,
      timeoutMs: plan.args.timeoutMs as number | undefined,
      runInBackground: plan.args.runInBackground as boolean | undefined,
      isDaemon: plan.args.isDaemon as boolean | undefined,
      notificationTimeoutSeconds: plan.args.notificationTimeoutSeconds as number | undefined,
      description: plan.args.description as string | undefined,
    };
    const artifacts = captureCommandArtifacts(ctx.app, ctx.runId, ctx.assistantId, ctx.callId);
    const outcome = await ctx.app.hands.runCommand(input, {
      signal: ctx.signal,
      timeoutMs: ctx.app.commandTimeoutMs,
      maxTimeoutMs: ctx.app.commandMaxTimeoutMs,
      captureOutput: artifacts.capture,
      onOutput: (channel, text) => emitCodingEvent(ctx.app, { type: 'command.output', runId: ctx.runId, callId: ctx.callId, channel, text }),
    });
    if (outcome.status === 'backgrounded') {
      const detail = {
        background: true,
        autoBackgrounded: outcome.autoBackgrounded,
        ...(outcome.isDaemon ? { isDaemon: true } : {}),
        ...(outcome.notificationTimeoutSeconds !== undefined ? { notificationTimeoutSeconds: outcome.notificationTimeoutSeconds } : {}),
        taskId: outcome.taskId,
        status: 'running',
        ...(outcome.pid !== undefined ? { pid: outcome.pid } : {}),
        elapsedMs: outcome.elapsedMs,
        ...(outcome.timeoutMs !== undefined ? { timeoutMs: outcome.timeoutMs } : {}),
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        truncated: outcome.truncated,
        ...(outcome.outputPath ? { outputPath: outcome.outputPath } : {}),
        hint: outcome.isDaemon
          ? `Daemon process started in the background (taskId: ${outcome.taskId}). It will stay running without completion notifications; inspect logs on demand via task_output(block: false) and stop it with task_stop when done.`
          : outcome.autoBackgrounded
            ? `Command did not complete within ${outcome.timeoutMs ?? ctx.app.commandTimeoutMs} ms and was moved to the background (taskId: ${outcome.taskId}). The system will notify you automatically when it finishes—do NOT poll task_output in a loop; finish your turn or continue independent work.`
            : `Command started in the background (taskId: ${outcome.taskId}). The system will notify you automatically when it finishes—do NOT poll task_output in a loop; finish your turn or continue independent work.`,
      };
      return result(ctx, { ok: true, data: detail }, 'compact');
    }
    const evidence = await artifacts.save(outcome);
    if (outcome.status === 'unknown') {
      if (!ctx.signal.aborted && (outcome.code === 'COMMAND_TIMEOUT' || outcome.code === 'COMMAND_SIGNALLED')) {
        const requested = plan.args.timeoutMs as number | undefined;
        const maxCap = ctx.app.commandMaxTimeoutMs ?? undefined;
        const effectiveTimeout = requested !== undefined
          ? (maxCap !== undefined ? Math.min(requested, maxCap) : requested)
          : (ctx.app.commandTimeoutMs ?? 60000);
        return rejected(ctx, outcome.code, {
          ...(outcome.code === 'COMMAND_TIMEOUT'
            ? { timedOut: true, timeoutMs: effectiveTimeout }
            : { signalled: true }),
          hint: outcome.code === 'COMMAND_TIMEOUT'
            ? 'Command timed out and was terminated. Inspect partial artifacts if available, or re-run with a narrower command or larger timeoutMs.'
            : 'Command was terminated by a signal before exiting cleanly. Inspect partial artifacts if available before retrying.',
          ...evidence,
        });
      }
      throw failure(outcome.code);
    }
    if (outcome.status === 'not_started') {
      if (outcome.code === 'BACKGROUND_COMMANDS_DISABLED') {
        return rejected(ctx, outcome.code, {
          hint: 'Background commands are disabled in this session. Re-run the command in the foreground with an explicit timeoutMs.',
        });
      }
      return rejected(ctx, outcome.code);
    }
    const detail = { exitCode: outcome.exitCode, stdout: outcome.stdout, stderr: outcome.stderr, truncated: outcome.truncated, outputIncomplete: outcome.outputIncomplete, ...evidence };
    return result(ctx, outcome.exitCode === 0 ? { ok: true, data: detail } : { ok: false, code: 'COMMAND_EXIT_NONZERO', detail }, 'compact');
  },
});
