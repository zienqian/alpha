import type { Json, Message, Usage } from '@alpha/adk/core';
import type { CodingPreview, SessionPlan, SubagentProfile, SubagentStats } from '@alpha/coding-agent';

export type WorkspacePermissionMode = 'ask' | 'auto' | 'full';
export type InteractionMode = 'default' | 'plan';
export type ReasoningEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
export type ProviderAdapter = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'anthropic';

export interface BrainProviderConfig {
  readonly adapter: ProviderAdapter;
  readonly baseURL: string;
  readonly authKind: 'env' | 'stored' | 'none';
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
  readonly maxOutputTokens?: number;
  readonly contextWindow?: number;
}

export interface BrainWorkspaceRef {
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly alias: string;
  readonly readOnly: boolean;
  readonly permissionMode: WorkspacePermissionMode;
  readonly os?: string;
}

export interface BrainPermissionRules {
  readonly allow?: readonly string[];
  readonly ask?: readonly string[];
  readonly deny?: readonly string[];
}

export interface BrainSkillSpec {
  readonly name: string;
  readonly description: string;
  readonly argumentHint?: string;
  readonly userInvocable?: boolean;
  readonly disableModelInvocation?: boolean;
  readonly content: string;
}

export interface BrainHookSpec {
  readonly id?: string;
  readonly event: 'PreToolUse' | 'PostToolUse' | 'Stop';
  readonly matcher?: string;
  readonly command: string;
  readonly timeoutMs?: number;
  readonly failClosed?: boolean;
}

export interface BrainMCPServerSpec {
  readonly name: string;
  readonly transport: 'http' | 'stdio';
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface BrainAttachment {
  readonly id: string;
  readonly name: string;
  readonly mediaType: string;
  readonly size: number;
  readonly dataBase64?: string;
  readonly textContent?: string;
}

export interface BrainMemoryEntry {
  readonly scopeType: string;
  readonly scopeId: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly body: string;
}

export interface BrainRunRequest {
  readonly runId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly model: string;
  readonly provider?: BrainProviderConfig | null;
  readonly systemPrompt?: string;
  readonly globalInstructions?: string;
  readonly maxSteps?: number;
  readonly maxBudgetUsd?: number;
  readonly input: string;
  readonly historyMessages?: readonly Message[];
  readonly workspace?: BrainWorkspaceRef | null;
  readonly handsGatewayUrl?: string;
  readonly permissionMode?: WorkspacePermissionMode;
  readonly interactionMode?: InteractionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly permissionRules?: BrainPermissionRules;
  readonly skills?: readonly BrainSkillSpec[];
  readonly hooks?: readonly BrainHookSpec[];
  readonly mcpServers?: readonly BrainMCPServerSpec[];
  readonly initialPlan?: SessionPlan | null;
  readonly attachments?: readonly BrainAttachment[];
  readonly memoryEntries?: readonly BrainMemoryEntry[];
  readonly memoryEnabled?: boolean;
  readonly contextCheckpointJson?: string;
  readonly turnIndex?: number;
  readonly subagents?: boolean;
  readonly previousUsage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
    readonly turns: number;
  };
}

export interface BrainSubagentProgress {
  readonly profile: SubagentProfile;
  readonly status?: string;
  readonly description?: string;
  readonly currentTool?: string;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly filesChanged?: number;
  readonly durationMs?: number;
  readonly totalTokens?: number;
  readonly stats?: SubagentStats;
}

export interface BrainUsage extends Usage {
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly costUsd?: number;
  readonly cacheSavingsUsd?: number;
}

export type BrainEvent =
  | { readonly type: 'run.started'; readonly run_id: string; readonly session_id: string; readonly model: string }
  | { readonly type: 'model.delta'; readonly run_id: string; readonly text: string }
  | { readonly type: 'model.activity'; readonly run_id: string; readonly kind: 'tool-input' | 'reasoning'; readonly bytes: number; readonly tool_name?: string }
  | { readonly type: 'tool.started'; readonly run_id: string; readonly call_id: string; readonly name: string; readonly preview?: CodingPreview }
  | { readonly type: 'tool.subagent'; readonly run_id: string; readonly call_id: string; readonly subagent: BrainSubagentProgress }
  | { readonly type: 'approval.required'; readonly run_id: string; readonly call_id: string; readonly name: string; readonly preview: CodingPreview; readonly digest: string; readonly suggested_rule?: string }
  | { readonly type: 'approval.resolved'; readonly run_id: string; readonly call_id: string; readonly allow: boolean; readonly scope?: 'once' | 'session' | 'always'; readonly rule?: string }
  | { readonly type: 'tool.output'; readonly run_id: string; readonly call_id: string; readonly channel: 'stdout' | 'stderr'; readonly text: string }
  | { readonly type: 'tool.completed'; readonly run_id: string; readonly call_id: string; readonly status: string }
  | { readonly type: 'file.changed'; readonly run_id: string; readonly call_id: string; readonly turn_index: number; readonly path: string; readonly before_revision: string | null; readonly after_revision: string; readonly before_content?: string | null; readonly after_content?: string }
  | { readonly type: 'plan.updated'; readonly run_id: string; readonly plan: SessionPlan }
  | { readonly type: 'context.usage'; readonly run_id: string; readonly usage: Json }
  | { readonly type: 'context.checkpoint'; readonly run_id: string; readonly payload_json: string }
  | { readonly type: 'trace.snapshot'; readonly run_id: string; readonly trace_id: string; readonly status: string; readonly summary: Json; readonly body: Json; readonly spans: Json }
  | { readonly type: 'memory.action'; readonly run_id: string; readonly action: 'remember' | 'approve' | 'reject' | 'rollout'; readonly scope_type?: string; readonly slug?: string; readonly content?: string }
  | { readonly type: 'local.result'; readonly run_id: string; readonly kind: string; readonly text: string; readonly data?: Json }
  | { readonly type: 'run.completed'; readonly run_id: string; readonly text: string; readonly new_messages: readonly Message[]; readonly usage?: BrainUsage }
  | { readonly type: 'run.cancelled'; readonly run_id: string; readonly text: string; readonly new_messages: readonly Message[]; readonly usage?: BrainUsage }
  | { readonly type: 'run.failed'; readonly run_id: string; readonly error_code: string; readonly message: string; readonly new_messages: readonly Message[]; readonly usage?: BrainUsage; readonly detail?: Json };
