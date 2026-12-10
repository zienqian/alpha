import { applyEditOperations, createCodingAgent, createLifecycleHooksPlugin, createLoopGuardPlugin, codingTools, delegateTaskTool, findNearestEditMatches, formatUnifiedDiff, readFileTool, updatePlanTool, loadHooks, loadSkills, formatSkillsForPrompt, readSkill, readSkillTool, inspectProjectInstructions, parseRuleMarkdown, matchesRulePaths, extractImportTargets, loadMcpConfig, parseMcpConfig, connectMcpServers, testMcpServer, formatMcpQualifiedToolName, parseMcpQualifiedToolName } from '@alpha/coding-agent';
import type { ApplyEditsResult, EditMatchStrategy, EditNearestMatch, EditOperation, SkillMetadata, LoadSkillsResult, SkillContent, LoopGuardIntervention, LoopGuardOptions, LifecycleHookExecution, LifecycleHooksOptions, LoadHooksResult, SessionPlan, SubagentOptions, SubagentProfile, SubagentStats, ProjectInstructionsOptions, ProjectInstructionsSnapshot, McpConfigLoadResult, McpSessionManager, McpServerRuntimeStatus } from '@alpha/coding-agent';
import type { CodingPolicy, CodingApproval, CodingContext } from '@alpha/coding-agent';
import type { LanguageModel } from '@alpha/provider';
import { createAgent, createTool, type Agent, type ToolContext } from '@alpha/adk/core';
import { z } from 'zod';
declare const model: LanguageModel;
declare const skills: readonly SkillMetadata[];
const loaded: Promise<LoadSkillsResult> = loadSkills({ roots: [{ path: process.cwd(), source: 'project', trusted: true }] });
const summary: string = formatSkillsForPrompt(skills);
const content: Promise<SkillContent> = readSkill(skills[0]);
void [loaded, summary, content];
void createCodingAgent({ model, cwd: process.cwd(), skills, tools: [...codingTools, readSkillTool, updatePlanTool] });
const restoredPlan: SessionPlan = { items: [{ id: 'step-1', step: 'Inspect code', status: 'in_progress' }], updatedAt: new Date().toISOString() };
void createCodingAgent({ model, cwd: process.cwd(), initialPlan: restoredPlan });
const subagentOpts: SubagentOptions = { exploreMaxModelCalls: 6, maxConcurrent: 2, exploreModel: model };
const profile: SubagentProfile = 'explore';
const stats: SubagentStats = { durationMs: 10, modelCalls: 1, toolCalls: 2, filesChanged: 0 };
void [profile, stats, delegateTaskTool];
void createCodingAgent({ model, cwd: process.cwd(), subagents: true });
void createCodingAgent({ model, cwd: process.cwd(), subagents: subagentOpts });
void createCodingAgent({ model, cwd: process.cwd(), subagents: false });
const cwd = process.cwd();
const policy = { decide: () => 'ask' } satisfies CodingPolicy;
const approve: CodingApproval = (action, context) => { action.digest satisfies string; action.cwd satisfies string; context.signal satisfies AbortSignal; return 'allow'; };
const agent: Promise<Agent<CodingContext<{ tenant: string }>>> = createCodingAgent({ model, cwd, policy, approve, appContext: { tenant: 'a' }, hooks: { beforeModel: [(messages, ctx) => { ctx.app.data.tenant satisfies string; ctx.app.cwd satisfies string; return messages; }] } });
void agent;
void createCodingAgent({ model, cwd, tools: [readFileTool] });
void createCodingAgent({ model, cwd, tools: codingTools });
void createCodingAgent({ model, cwd, shell: false });
void createCodingAgent({ model, cwd, shell: '/bin/bash' });
const custom = createTool({ name: 'tenant', description: 'Read caller data', input: z.object({}),
  execute: (_args, ctx: ToolContext<CodingContext<{ tenant: string }>>) => ctx.app.data.tenant,
});
void createCodingAgent({ model, cwd, appContext: { tenant: 'a' }, tools: [...codingTools, custom] });
const guardOpts: LoopGuardOptions = {
  nudgeRepeatThreshold: 2,
  blockRepeatThreshold: 3,
  onIntervention: (event: LoopGuardIntervention) => { event.kind satisfies string; event.message satisfies string; },
};
void createLoopGuardPlugin(guardOpts);
void createCodingAgent({ model, cwd, loopGuard: guardOpts });
void createCodingAgent({ model, cwd, loopGuard: false });
const hookOpts: LifecycleHooksOptions = {
  cwd,
  hooks: [{ event: 'PreToolUse', matcher: 'edit_file|create_file', command: 'echo ok' }],
  onHookEvent: (event: LifecycleHookExecution) => { event.event satisfies string; event.outcome satisfies string; },
};
const loadedHooks: Promise<LoadHooksResult> = loadHooks({ roots: [{ path: cwd, source: 'user', trusted: true }] });
void [loadedHooks, createLifecycleHooksPlugin(hookOpts)];
void createCodingAgent({ model, cwd, lifecycleHooks: { hooks: hookOpts.hooks, onHookEvent: hookOpts.onHookEvent } });
void createCodingAgent({ model, cwd, lifecycleHooks: false });
const instOpts: ProjectInstructionsOptions = {
  maxBytes: 16384,
  maxDynamicBytes: 8192,
  discoverLocal: true,
  discoverRules: true,
  discoverNested: true,
  resolveImports: true,
  onSnapshot: (snap: ProjectInstructionsSnapshot) => { snap.totalActiveBytes satisfies number; },
};
const inspected: Promise<ProjectInstructionsSnapshot> = inspectProjectInstructions({ cwd, ...instOpts });
void [inspected, parseRuleMarkdown(''), matchesRulePaths('a/b.ts', ['a/**']), extractImportTargets('@docs/a.md')];
void createCodingAgent({ model, cwd, projectInstructions: instOpts });
const mcpCfg: Promise<McpConfigLoadResult> = loadMcpConfig({ userConfigPath: `${cwd}/mcp.json`, projectTrusted: true });
const mcpParsed = parseMcpConfig('{}', { scope: 'user', path: 'mcp.json' });
const mcpMgr: Promise<McpSessionManager> = connectMcpServers(mcpParsed.servers, { cwd });
const mcpTest: Promise<McpServerRuntimeStatus> = testMcpServer(mcpParsed.servers[0]);
const mcpName: string = formatMcpQualifiedToolName('docs', 'search');
const mcpParts = parseMcpQualifiedToolName(mcpName);
void [mcpCfg, mcpMgr, mcpTest, mcpParts];
const editOps: readonly EditOperation[] = [{ oldText: 'a', newText: 'b' }];
const editApplied: ApplyEditsResult = applyEditOperations('a', editOps);
const editStrategy: EditMatchStrategy = 'indent-flexible';
const nearest: readonly EditNearestMatch[] = findNearestEditMatches('a', 'b');
const unified = formatUnifiedDiff('a.ts', 'a\n', 'b\n');
void [editApplied, editStrategy, nearest, unified.diff, unified.truncated];
void createCodingAgent({ model, cwd, appContext: { tenant: 'a' }, extraTools: [custom] });
// @ts-expect-error Static coding tools require a CodingContext, not raw application data.
void createAgent({ model, instructions: '', appContext: { tenant: 'a' }, tools: codingTools });
// @ts-expect-error Custom tools must agree with caller application data.
void createCodingAgent({ model, cwd, appContext: { tenant: 1 }, tools: [custom] });
// @ts-expect-error A model is required.
void createCodingAgent({ cwd });
// @ts-expect-error Workspace factories and adapters are removed.
void createCodingAgent({ model, workspace: { root: cwd } });
