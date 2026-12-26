import { canonicalCwd } from './files';
import { createAgent } from '@alpha/adk/core';
import type { Agent } from '@alpha/adk/core';
import type { CodingAgentOptions, CodingContext, CodingContextOptions } from './contracts';
import { createCodingContext } from './context';
import { createCodingPlugin } from './coding-plugin';
import { codingTools, monitorTool, readContextTool, readFileTool, readSkillTool, runCommandTool, taskOutputTool, taskStopTool, updatePlanTool } from './tools/index';
import { createProjectInstructionsPlugin } from './instructions-plugin';
import { createLoopGuardPlugin } from './loop-guard-plugin';
import { createLifecycleHooksPlugin } from './hooks/plugin';
import { createSkillsPlugin } from './skills/plugin';
import { buildCodingInstructions } from './instructions';

export async function createCodingAgent<C = undefined>(options: CodingAgentOptions<C>): Promise<Agent<CodingContext<C>>> {
  const { cwd: directory, shell, hands, commandInterceptor, fileAccess, commandTimeoutMs, commandMaxTimeoutMs, backgroundCommands, commandEnv, artifacts, readContext, policy, approve, onEvent, appContext, skills, tools: selectedTools, extraTools, projectInstructions, loopGuard, lifecycleHooks, initialPlan, plugins = [], instructions: extra, ...core } = options;
  const backgroundCommandsEnabled = Boolean(backgroundCommands) && !hands && shell !== false;
  const baseTools = selectedTools ?? [
    ...codingTools,
    ...(backgroundCommandsEnabled ? [monitorTool, taskOutputTool, taskStopTool] : []),
  ];
  const seenToolNames = new Set(baseTools.map(tool => tool.info.name));
  const appendedTools = (extraTools ?? []).filter(tool => {
    if (seenToolNames.has(tool.info.name)) return false;
    seenToolNames.add(tool.info.name);
    return true;
  });
  const tools = appendedTools.length > 0 ? [...baseTools, ...appendedTools] : baseTools;
  const hasReadSkillTool = tools.includes(readSkillTool);
  const hasUpdatePlanTool = tools.includes(updatePlanTool);
  const hasBackgroundTaskTools = tools.includes(taskOutputTool) || tools.includes(taskStopTool);
  const hasMonitorTool = tools.includes(monitorTool);
  const cwd = hands ? directory : await canonicalCwd(directory);
  const limits = { maxModelCalls: 24, maxToolCalls: 64, timeoutMs: 180000, ...core.limits };
  const enableBackgroundManager = Boolean(backgroundCommands) && (tools.includes(runCommandTool) || hasBackgroundTaskTools || hasMonitorTool);
  const context = createCodingContext<C>({
    cwd,
    shell,
    hands,
    commandInterceptor,
    fileAccess,
    commandTimeoutMs,
    commandMaxTimeoutMs,
    backgroundCommands: enableBackgroundManager ? backgroundCommands : false,
    commandEnv,
    artifacts,
    readContext,
    policy,
    approve,
    onEvent,
    appContext,
    skills,
    initialPlan,
    maxResultBytes: core.limits?.maxToolResultBytes,
  } as CodingContextOptions<C>);
  return createAgent<CodingContext<C>>({
    ...core,
    appContext: context,
    tools,
    instructions: buildCodingInstructions(context, tools, extra),
    limits,
    plugins: [
      ...(loopGuard === false ? [] : [createLoopGuardPlugin<CodingContext<C>>({ maxModelCalls: limits.maxModelCalls, ...loopGuard })]),
      ...(lifecycleHooks && lifecycleHooks.hooks.length > 0 && !hands ? [createLifecycleHooksPlugin<CodingContext<C>>({ cwd, shell, ...lifecycleHooks })] : []),
      createCodingPlugin(context, hasReadSkillTool, tools.includes(readContextTool), hasUpdatePlanTool, hasBackgroundTaskTools, hasMonitorTool),
      ...(context.skills.length > 0 && (hasReadSkillTool || tools.includes(readFileTool) || tools.includes(runCommandTool))
        ? [createSkillsPlugin(context, hasReadSkillTool)]
        : []),
      ...(projectInstructions === false || hands ? [] : [createProjectInstructionsPlugin<CodingContext<C>>({ cwd, fileAccess: context.fileAccess, ...projectInstructions })]),
      ...plugins,
    ],
  });
}
