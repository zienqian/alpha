import { canonicalCwd } from './files';
import { createAgent } from '@alpha/adk/core';
import type { Agent } from '@alpha/adk/core';
import type { CodingAgentOptions, CodingContext, CodingContextOptions } from './contracts';
import { createCodingContext } from './context';
import { createCodingPlugin } from './coding-plugin';
import { codingTools, readSkillTool, readContextTool, updatePlanTool } from './tools/index';
import { createProjectInstructionsPlugin } from './instructions-plugin';
import { createLoopGuardPlugin } from './loop-guard-plugin';
import { createLifecycleHooksPlugin } from './hooks/plugin';
import { createSkillsPlugin } from './skills/plugin';
import { buildCodingInstructions } from './instructions';

export async function createCodingAgent<C = undefined>(options: CodingAgentOptions<C>): Promise<Agent<CodingContext<C>>> {
  const { cwd: directory, shell, hands, fileAccess, commandTimeoutMs, artifacts, readContext, policy, approve, onEvent, appContext, skills, tools: selectedTools, projectInstructions, loopGuard, lifecycleHooks, initialPlan, plugins = [], instructions: extra, ...core } = options;
  const tools = selectedTools ?? [...codingTools, updatePlanTool, readSkillTool, ...(readContext || artifacts ? [readContextTool] : [])];
  const hasReadSkillTool = tools.includes(readSkillTool);
  const hasUpdatePlanTool = tools.includes(updatePlanTool);
  const cwd = hands ? directory : await canonicalCwd(directory);
  const limits = { maxModelCalls: 24, maxToolCalls: 64, timeoutMs: 180000, ...core.limits };
  const context = createCodingContext<C>({ cwd, shell, hands, fileAccess, commandTimeoutMs, artifacts, readContext, policy, approve, onEvent, appContext, skills, initialPlan, maxResultBytes: core.limits?.maxToolResultBytes } as CodingContextOptions<C>);
  return createAgent<CodingContext<C>>({
    ...core,
    appContext: context,
    tools,
    instructions: buildCodingInstructions(context, tools, extra),
    limits,
    plugins: [
      ...(loopGuard === false ? [] : [createLoopGuardPlugin<CodingContext<C>>({ maxModelCalls: limits.maxModelCalls, ...loopGuard })]),
      ...(lifecycleHooks && lifecycleHooks.hooks.length > 0 && !hands ? [createLifecycleHooksPlugin<CodingContext<C>>({ cwd, shell, ...lifecycleHooks })] : []),
      createCodingPlugin(context, hasReadSkillTool, tools.includes(readContextTool), hasUpdatePlanTool),
      ...(hasReadSkillTool ? [createSkillsPlugin(context)] : []),
      ...(projectInstructions === false || hands ? [] : [createProjectInstructionsPlugin<CodingContext<C>>({ cwd, fileAccess: context.fileAccess, ...projectInstructions })]),
      ...plugins,
    ],
  });
}
