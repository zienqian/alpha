import { createTool, type ToolContext } from '@alpha/adk/core';
import { z } from 'zod';
import type { CodingContext } from '../contracts';
import { failure } from '../internal';
import { rejected, result, type Prepare } from './shared';

export const prepareTaskOutput: Prepare = async (context, args) => {
  if (!context.backgroundCommands) throw failure('BACKGROUND_COMMANDS_DISABLED');
  const taskId = typeof args.taskId === 'string' && args.taskId.trim() ? args.taskId.trim() : undefined;
  return {
    kind: 'read',
    args: {
      ...(taskId ? { taskId } : {}),
      ...(typeof args.block === 'boolean' ? { block: args.block } : {}),
      ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
      ...(typeof args.fromStart === 'boolean' ? { fromStart: args.fromStart } : {}),
    },
    preview: { type: 'custom', description: taskId ? `task_output(${taskId})` : 'task_output(list)' },
  };
};

export const taskOutputTool = createTool({
  name: 'task_output',
  effect: 'read',
  description: 'Inspect output and status of a background command started or auto-backgrounded by run_command. Defaults to non-blocking inspection (block: false). Do NOT poll this tool in a loop to wait for completion—the system notifies you automatically when background tasks exit. Omit taskId to list all background commands in this session.',
  input: z.strictObject({
    taskId: z.string().trim().min(1).max(64).optional().describe('Background task ID returned by run_command (e.g. "bg_1"). Omit to list all background commands.'),
    block: z.boolean().optional().describe('When false (default), returns immediately with current status and buffered output. Set true only when a brief synchronous wait is strictly required.'),
    timeoutMs: z.int().positive().max(600_000).optional().describe('Maximum wait time in ms when block is true (default 30000, max 600000).'),
    fromStart: z.boolean().optional().describe('When true, return buffered output from the start instead of only new output since the last check.'),
  }),
  async execute(args, ctx: ToolContext<CodingContext>) {
    const manager = ctx.app.backgroundCommands;
    if (!manager) return rejected(ctx, 'BACKGROUND_COMMANDS_DISABLED');
    const taskId = args.taskId?.trim();
    if (!taskId) {
      return result(ctx, { ok: true, data: { tasks: manager.list().map(task => ({ ...task })) } }, 'compact');
    }
    const output = await manager.getOutput(taskId, {
      block: args.block ?? false,
      timeoutMs: args.timeoutMs,
      fromStart: args.fromStart,
      signal: ctx.signal,
    });
    if (!output) {
      return rejected(ctx, 'TASK_NOT_FOUND', {
        taskId,
        hint: 'No background command exists with that taskId. Call task_output without taskId to list known tasks.',
      });
    }
    return result(ctx, { ok: true, data: { ...output } }, 'compact');
  },
});
