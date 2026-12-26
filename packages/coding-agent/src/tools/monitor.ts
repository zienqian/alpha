import { createTool, type ToolContext } from '@alpha/adk/core';
import { z } from 'zod';
import type { CodingContext, CommandInput } from '../contracts';
import { resolveCodingPath } from '../hands';
import { failure, relativePath } from '../internal';
import { compileMonitorPattern, MAX_MONITOR_PATTERN_LENGTH } from '../process/background-commands';
import { rejected, result, takePlan, type Prepare } from './shared';

export const prepareMonitor: Prepare = async (context, args) => {
  if (!context.shell) throw failure('SHELL_UNAVAILABLE');
  if (!context.backgroundCommands) throw failure('BACKGROUND_COMMANDS_DISABLED');
  if (typeof args.matchPattern === 'string') {
    compileMonitorPattern(args.matchPattern);
  }
  const cwd = context.fileAccess === 'host'
    ? (args.cwd as string | undefined) ?? '.'
    : relativePath((args.cwd as string | undefined) ?? '.', true);
  const resolvedCwd = await resolveCodingPath(context, cwd, false, true);
  return {
    kind: 'command',
    args: { ...args, cwd: context.fileAccess === 'host' ? resolvedCwd : cwd },
    preview: {
      type: 'command',
      command: args.command as string,
      cwd: resolvedCwd,
      shell: context.shell.path,
    },
  };
};

export const monitorTool = createTool({
  name: 'monitor',
  effect: 'unknown',
  description:
    'Start a non-blocking background shell command whose stdout lines stream back as asynchronous notifications instead of polling or sleeping. Use for watching logs, waiting for a server or build ready signal, tracking CI/PR scripts, or observing long-running test watchers. Prefer matchPattern (host-side regex) to filter signal lines cleanly across all platforms (including Windows). Every monitor has a bounded deadline (default 5m, max 30m) and event quota; when it expires, re-arm with a new monitor call if needed. Stop early via alphacode bg stop <taskId> or task_stop.',
  input: z.strictObject({
    command: z.string().min(1).max(16384).describe('Shell command whose stdout lines act as an event stream.'),
    description: z.string().trim().min(1).max(160).describe('Short human-readable label shown in notifications and UI (e.g., "errors in deploy.log").'),
    cwd: z.string().min(1).max(512).optional().describe('Optional working directory.'),
    timeoutMs: z.int().positive().max(1_800_000).optional().describe('Deadline in ms before the monitor stops automatically (default 300000 = 5m, capped by host limit up to 1800000 = 30m). Re-arm if still needed after expiry.'),
    matchPattern: z.string().min(1).max(MAX_MONITOR_PATTERN_LENGTH).optional().describe('Optional host-side JS regular expression tested per line; only matching lines emit notifications. Prefer this over shell grep pipelines.'),
    includeStderr: z.boolean().optional().describe('When true, stderr lines also pass through the monitor event stream (default false; stderr tail is still included on exit/crash).'),
    debounceMs: z.int().min(100).max(5000).optional().describe('Batching window in ms to coalesce burst lines into one notification (default 250).'),
    maxEvents: z.int().min(1).max(100).optional().describe('Maximum notification batches before the monitor stops automatically to prevent runaway token burn (default 30).'),
  }),
  async execute(_args, ctx: ToolContext<CodingContext>) {
    const plan = takePlan(ctx, 'command');
    if (plan.rejected) return rejected(ctx, plan.rejected, plan.rejectedDetail);
    const description = (plan.args.description as string).trim();
    const input: CommandInput = {
      command: plan.args.command as string,
      cwd: plan.args.cwd as string,
      runInBackground: true,
      description,
      monitor: {
        description,
        timeoutMs: plan.args.timeoutMs as number | undefined,
        matchPattern: plan.args.matchPattern as string | undefined,
        includeStderr: plan.args.includeStderr as boolean | undefined,
        debounceMs: plan.args.debounceMs as number | undefined,
        maxEvents: plan.args.maxEvents as number | undefined,
      },
    };
    const outcome = await ctx.app.hands.runCommand(input, {
      signal: ctx.signal,
      timeoutMs: ctx.app.commandTimeoutMs,
      maxTimeoutMs: ctx.app.commandMaxTimeoutMs,
    });
    if (outcome.status === 'backgrounded') {
      return result(ctx, {
        ok: true,
        data: {
          taskId: outcome.taskId,
          kind: 'monitor',
          status: 'monitoring',
          description,
          ...(outcome.pid !== undefined ? { pid: outcome.pid } : {}),
          ...(outcome.timeoutMs !== undefined ? { timeoutMs: outcome.timeoutMs } : {}),
          ...(outcome.expiresAt !== undefined ? { expiresAt: new Date(outcome.expiresAt).toISOString() } : {}),
          ...(outcome.maxEvents !== undefined ? { maxEvents: outcome.maxEvents } : {}),
          ...(outcome.outputPath ? { outputPath: outcome.outputPath } : {}),
          hint: `Monitor started (taskId: ${outcome.taskId}). Matching stdout lines will arrive automatically as notifications—do NOT poll or sleep. Continue independent work or finish your turn cleanly; stop early with task_stop or \`alphacode bg stop ${outcome.taskId}\`.`,
        },
      }, 'compact');
    }
    if (outcome.status === 'not_started') {
      if (outcome.code === 'MONITOR_LIMIT_EXCEEDED' || outcome.code === 'BACKGROUND_LIMIT_EXCEEDED') {
        return rejected(ctx, outcome.code, {
          hint: 'Too many active background monitors/commands. Stop an existing one before starting another.',
        });
      }
      if (outcome.code === 'BACKGROUND_COMMANDS_DISABLED') {
        return rejected(ctx, outcome.code, {
          hint: 'Background commands are disabled in this session, so monitor cannot run.',
        });
      }
      return rejected(ctx, outcome.code);
    }
    if (outcome.status === 'unknown') {
      throw failure(outcome.code);
    }
    return result(ctx, {
      ok: true,
      data: {
        status: 'exited',
        exitCode: outcome.exitCode,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        truncated: outcome.truncated,
      },
    }, 'compact');
  },
});
