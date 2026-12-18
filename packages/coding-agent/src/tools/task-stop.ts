import { createTool, type ToolContext } from '@alpha/adk/core';
import { z } from 'zod';
import type { CodingContext } from '../contracts';
import { failure } from '../internal';
import { rejected, result, type Prepare } from './shared';

export const prepareTaskStop: Prepare = async (context, args) => {
  if (!context.backgroundCommands) throw failure('BACKGROUND_COMMANDS_DISABLED');
  const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
  if (!taskId) throw failure('INVALID_TASK_ID');
  return {
    kind: 'read',
    args: { taskId },
    preview: { type: 'custom', description: `task_stop(${taskId})` },
  };
};

export const taskStopTool = createTool({
  name: 'task_stop',
  effect: 'unknown',
  description: 'Terminate a running background command created in this session (including commands auto-backgrounded on timeout) and return its final output.',
  input: z.strictObject({
    taskId: z.string().trim().min(1).max(64).describe('Background task ID to terminate (e.g. "bg_1").'),
  }),
  async execute(args, ctx: ToolContext<CodingContext>) {
    const manager = ctx.app.backgroundCommands;
    if (!manager) return rejected(ctx, 'BACKGROUND_COMMANDS_DISABLED');
    const taskId = args.taskId.trim();
    const stopped = await manager.stop(taskId);
    if (!stopped) {
      return rejected(ctx, 'TASK_NOT_FOUND', {
        taskId,
        hint: 'No background command exists with that taskId. Call task_output without taskId to list known tasks.',
      });
    }
    return result(ctx, { ok: true, data: { ...stopped } }, 'compact');
  },
});
