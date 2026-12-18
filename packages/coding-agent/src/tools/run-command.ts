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
  description: 'Execute a command in the configured host shell shown in the system instructions. Requires host permission. Check exitCode and outputIncomplete. Shell exit codes are returned as reported by that shell.',
  input: z.strictObject({
    command: z.string().min(1).max(16384), cwd: z.string().min(1).max(512).optional(),
    timeoutMs: z.int().positive().max(2_147_483_647).optional(),
    description: z.string().trim().min(1).max(160).optional().describe('Briefly describe the purpose of this command in English, in one line. Describe the intended action, not a completed result. Display only; never part of the shell command.'),
  }),
  async execute(_args, ctx: ToolContext<CodingContext>) {
    const plan = takePlan(ctx, 'command');
    if (plan.rejected) return rejected(ctx, plan.rejected);
    const input: CommandInput = { command: plan.args.command as string, cwd: plan.args.cwd as string, timeoutMs: plan.args.timeoutMs as number | undefined };
    const artifacts = captureCommandArtifacts(ctx.app, ctx.runId, ctx.assistantId, ctx.callId);
    const outcome = await ctx.app.hands.runCommand(input, {
      signal: ctx.signal, timeoutMs: ctx.app.commandTimeoutMs,
      captureOutput: artifacts.capture,
      onOutput: (channel, text) => emitCodingEvent(ctx.app, { type: 'command.output', runId: ctx.runId, callId: ctx.callId, channel, text }),
    });
    const evidence = await artifacts.save(outcome);
    if (outcome.status === 'unknown') {
      if (!ctx.signal.aborted && (outcome.code === 'COMMAND_TIMEOUT' || outcome.code === 'COMMAND_SIGNALLED')) {
        return rejected(ctx, outcome.code, {
          ...(outcome.code === 'COMMAND_TIMEOUT'
            ? { timedOut: true, timeoutMs: (plan.args.timeoutMs as number | undefined) ?? ctx.app.commandTimeoutMs ?? 60000 }
            : { signalled: true }),
          hint: outcome.code === 'COMMAND_TIMEOUT'
            ? 'Command timed out and was terminated. Inspect partial artifacts if available, or re-run with a narrower command or larger timeoutMs.'
            : 'Command was terminated by a signal before exiting cleanly. Inspect partial artifacts if available before retrying.',
          ...evidence,
        });
      }
      throw failure(outcome.code);
    }
    if (outcome.status === 'not_started') return rejected(ctx, outcome.code);
    const detail = { exitCode: outcome.exitCode, stdout: outcome.stdout, stderr: outcome.stderr, truncated: outcome.truncated, outputIncomplete: outcome.outputIncomplete, ...evidence };
    return result(ctx, outcome.exitCode === 0 ? { ok: true, data: detail } : { ok: false, code: 'COMMAND_EXIT_NONZERO', detail }, 'compact');
  },
});
