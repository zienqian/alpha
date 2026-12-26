import { canonicalCwd } from './files';
import { createAgent } from '@alpha/adk/core';
import type { Agent } from '@alpha/adk/core';
import type { CodingAgentOptions, CodingContext, CodingContextOptions, SubagentRunner } from './contracts';
import { createCodingContext, emitCodingEvent } from './context';
import { createCodingPlugin } from './coding-plugin';
import { codingTools, delegateTaskTool, monitorTool, readContextTool, readFileTool, readSkillTool, runCommandTool, searchTool, taskOutputTool, taskStopTool, updatePlanTool } from './tools/index';
import { createSubagentRunner } from './tools/delegate-task';
import { createProjectInstructionsPlugin } from './instructions-plugin';
import { createLoopGuardPlugin } from './loop-guard-plugin';
import { createLifecycleHooksPlugin } from './hooks/plugin';
import { createSkillsPlugin } from './skills/plugin';
import { buildCodingInstructions } from './instructions';

export async function createCodingAgent<C = undefined>(options: CodingAgentOptions<C>): Promise<Agent<CodingContext<C>>> {
  const { cwd: directory, shell, hands, commandInterceptor, fileAccess, commandTimeoutMs, commandMaxTimeoutMs, backgroundCommands, commandEnv, artifacts, readContext, policy, approve, onEvent, appContext, skills, tools: selectedTools, extraTools, projectInstructions, loopGuard, lifecycleHooks, initialPlan, subagents, plugins = [], instructions: extra, ...core } = options;
  const subagentsEnabled = Boolean(subagents);
  const backgroundCommandsEnabled = Boolean(backgroundCommands) && !hands && shell !== false;
  const baseTools = selectedTools ?? [
    ...codingTools,
    ...(backgroundCommandsEnabled ? [monitorTool, taskOutputTool, taskStopTool] : []),
    ...(subagentsEnabled ? [delegateTaskTool] : []),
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
  const hasDelegateTaskTool = tools.includes(delegateTaskTool);
  const hasBackgroundTaskTools = tools.includes(taskOutputTool) || tools.includes(taskStopTool);
  const hasMonitorTool = tools.includes(monitorTool);
  const cwd = hands ? directory : await canonicalCwd(directory);
  const limits = { maxModelCalls: 24, maxToolCalls: 64, timeoutMs: 180000, ...core.limits };
  const contextRef: { current?: CodingContext<C> } = {};
  const subagentRunner: SubagentRunner | undefined = hasDelegateTaskTool && subagents !== false
    ? createSubagentRunner({
      parentModel: core.model,
      options: typeof subagents === 'object' ? subagents : undefined,
      parentPolicy: policy,
      parentApprove: approve,
      emitParentEvent: event => {
        if (contextRef.current) emitCodingEvent(contextRef.current, event);
      },
      spawnChild: async params => createCodingAgent<unknown>({
        model: params.model,
        cwd,
        shell: params.profile === 'explore' ? false : shell,
        hands,
        fileAccess,
        commandTimeoutMs,
        commandMaxTimeoutMs,
        backgroundCommands: false,
        commandEnv,
        skills,
        projectInstructions: projectInstructions && typeof projectInstructions === 'object'
          ? { ...projectInstructions, onSnapshot: undefined }
          : projectInstructions,
        loopGuard,
        lifecycleHooks: params.profile === 'general' ? lifecycleHooks : false,
        subagents: false,
        tools: params.profile === 'explore'
          ? [readFileTool, searchTool, ...(hasReadSkillTool ? [readSkillTool] : [])]
          : [...codingTools, ...(hasReadSkillTool ? [readSkillTool] : [])],
        policy: params.policy,
        approve: params.approve,
        onEvent: params.onEvent,
        instructions: params.instructions,
        limits: {
          maxModelCalls: params.maxModelCalls,
          maxToolCalls: params.maxToolCalls,
          timeoutMs: params.timeoutMs,
        },
      }),
    })
    : undefined;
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
    subagentRunner,
    maxResultBytes: core.limits?.maxToolResultBytes,
  } as CodingContextOptions<C>);
  contextRef.current = context;
  return createAgent<CodingContext<C>>({
    ...core,
    appContext: context,
    tools,
    instructions: buildCodingInstructions(context, tools, extra),
    limits,
    plugins: [
      ...(loopGuard === false ? [] : [createLoopGuardPlugin<CodingContext<C>>({ maxModelCalls: limits.maxModelCalls, ...loopGuard })]),
      ...(lifecycleHooks && lifecycleHooks.hooks.length > 0 && !hands ? [createLifecycleHooksPlugin<CodingContext<C>>({ cwd, shell, ...lifecycleHooks })] : []),
      createCodingPlugin(context, hasReadSkillTool, tools.includes(readContextTool), hasUpdatePlanTool, hasDelegateTaskTool, hasBackgroundTaskTools, hasMonitorTool),
      ...(context.skills.length > 0 && (hasReadSkillTool || tools.includes(readFileTool) || tools.includes(runCommandTool))
        ? [createSkillsPlugin(context, hasReadSkillTool)]
        : []),
      ...(projectInstructions === false || hands ? [] : [createProjectInstructionsPlugin<CodingContext<C>>({ cwd, fileAccess: context.fileAccess, ...projectInstructions })]),
      ...plugins,
    ],
  });
}
