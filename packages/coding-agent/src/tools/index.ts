import type { ValidatedCall } from '@alpha/adk/core';
import type { CodingActionKind, CodingContext, CodingPlan } from '../contracts';
import { checkSignal, codeOf, detailOf } from '../internal';
import { readFileTool, prepareRead } from './read-file';
import { listFilesTool, prepareList } from './list-files';
import { searchTool, prepareSearch } from './search';
import { createFileTool, prepareCreate } from './create-file';
import { editFileTool, prepareEdit } from './edit-file';
import { runCommandTool, prepareCommand } from './run-command';
import { readSkillTool, prepareReadSkill } from './read-skill';
import { readContextTool, prepareReadContext } from './read-context';
import { updatePlanTool, prepareUpdatePlan } from './update-plan';
import { delegateTaskTool, prepareDelegateTask } from './delegate-task';
import { taskOutputTool, prepareTaskOutput } from './task-output';
import { taskStopTool, prepareTaskStop } from './task-stop';
import { monitorTool, prepareMonitor } from './monitor';
import type { Prepare } from './shared';

export { readFileTool, listFilesTool, searchTool, createFileTool, editFileTool, runCommandTool, readSkillTool, readContextTool, updatePlanTool, delegateTaskTool, taskOutputTool, taskStopTool, monitorTool };
export const codingTools = Object.freeze([readFileTool, searchTool, editFileTool, runCommandTool]);
const preparations: Readonly<Record<string, readonly [CodingActionKind, Prepare]>> = Object.freeze({
  read_file: ['read', prepareRead], list_files: ['search', prepareList], search: ['search', prepareSearch],
  create_file: ['create', prepareCreate], edit_file: ['edit', prepareEdit], run_command: ['command', prepareCommand],
  monitor: ['command', prepareMonitor],
  readSkill: ['read', prepareReadSkill],
  read_context: ['read', prepareReadContext],
  update_plan: ['read', prepareUpdatePlan],
  delegate_task: ['read', prepareDelegateTask],
  task_output: ['read', prepareTaskOutput],
  task_stop: ['read', prepareTaskStop],
});
export async function prepareCodingCall(
  context: CodingContext,
  call: ValidatedCall,
  signal: AbortSignal,
  hasReadSkillTool = false,
  hasReadContextTool = false,
  hasUpdatePlanTool = false,
  hasDelegateTaskTool = false,
  hasBackgroundTaskTools = false,
  hasMonitorTool = false,
): Promise<CodingPlan> {
  const entry = Object.hasOwn(preparations, call.name)
    && (call.name !== 'readSkill' || hasReadSkillTool)
    && (call.name !== 'read_context' || hasReadContextTool)
    && (call.name !== 'update_plan' || hasUpdatePlanTool)
    && (call.name !== 'delegate_task' || hasDelegateTaskTool)
    && ((call.name !== 'task_output' && call.name !== 'task_stop') || hasBackgroundTaskTools)
    && (call.name !== 'monitor' || hasMonitorTool)
    ? preparations[call.name]
    : undefined;
  const initialKind: CodingActionKind = call.name === 'edit_file' && typeof call.arguments.content === 'string'
    ? 'create'
    : (entry?.[0] ?? 'custom');
  let plan: CodingPlan = { kind: initialKind, args: { ...call.arguments }, preview: { type: 'custom', description: call.name } };
  try { if (entry) plan = await entry[1](context, plan.args, signal); }
  catch (cause) {
    checkSignal(signal);
    const rejectedDetail = detailOf(cause);
    plan = {
      ...plan,
      rejected: codeOf(cause, 'PREFLIGHT_FAILED'),
      ...(rejectedDetail ? { rejectedDetail } : {}),
    };
  }
  return Object.freeze({ ...plan, args: Object.freeze(plan.args), preview: Object.freeze(plan.preview),
    ...(plan.write ? { write: Object.freeze(plan.write) } : {}),
    ...(plan.rejectedDetail ? { rejectedDetail: Object.freeze(plan.rejectedDetail) } : {}) });
}
