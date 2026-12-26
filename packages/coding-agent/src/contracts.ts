import type { Shell } from './process/shell';
import type { SkillMetadata } from './skills/contracts';
import type { LifecycleHooksOptions } from './hooks/contracts';
import type { AgentOptions, AppOption, Awaitable, JsonObject, Tool, ToolContext, ValidatedCall } from '@alpha/adk/core';
import type { LanguageModel } from '@alpha/provider';
import type { ArtifactStore, ContextReader, ContextScope } from '@alpha/artifact';

export type CodingDecision = 'allow' | 'ask' | 'deny';
export type FileAccess = 'workspace' | 'host';
export interface CodingExecutionOptions {
  /** Optional durable command evidence. Capture is bounded independently from the model preview. */
  readonly artifacts?: { readonly store: ArtifactStore; readonly scope: ContextScope; readonly maxOutputBytes?: number };
  readonly readContext?: ContextReader;
  /** Default workspace rejects paths outside cwd and symbolic links; host follows filesystem paths. */
  readonly fileAccess?: FileAccess;
  /** Default foreground command timeout in ms (default 120s in AlphaCode, 60s in core library). null disables command deadlines, including model-requested timeouts. */
  readonly commandTimeoutMs?: number | null;
  /** Maximum foreground timeout in ms that the model may request via `timeoutMs` (defaults to max(commandTimeoutMs, 600000)). Ignored when commandTimeoutMs is null. */
  readonly commandMaxTimeoutMs?: number | null;
  /** Optional host-owned environment variables merged into `run_command` processes. */
  readonly commandEnv?: Readonly<Record<string, string>>;
}
export type CodingActionKind = 'read' | 'search' | 'edit' | 'create' | 'command' | 'custom';
export type CodingCallContext = Pick<ToolContext<unknown>, 'agentId' | 'runId' | 'assistantId' | 'callId' | 'signal'>;
export type CodingPreview =
  | { readonly type: 'path'; readonly path: string }
  | { readonly type: 'diff'; readonly path: string; readonly beforeRevision: string | null;
      readonly diff: string; readonly truncated: boolean }
  | { readonly type: 'command'; readonly command: string; readonly cwd: string; readonly shell: string }
  | { readonly type: 'custom'; readonly description: string };
export interface CodingAction {
  readonly kind: CodingActionKind;
  readonly cwd: string;
  readonly call: ValidatedCall;
  readonly preview: CodingPreview;
  /** Binds cwd, canonical targets, exact arguments, expected version and preview. */
  readonly digest: string;
}
/** Static implementations use object + satisfies CodingPolicy. No second rule DSL in C1. */
export interface CodingPolicy {
  decide(action: CodingAction, context: CodingCallContext): Awaitable<CodingDecision>;
}
/** One-shot, in-process decision. Missing handler / aborted decision never implies allow. */
export type CodingApproval = (
  action: CodingAction, context: CodingCallContext
) => Awaitable<'allow' | 'deny'>;
export type PlanItemStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';
export interface PlanItem {
  readonly id: string;
  readonly step: string;
  readonly status: PlanItemStatus;
}
export interface SessionPlan {
  readonly explanation?: string;
  readonly items: readonly PlanItem[];
  readonly updatedAt: string;
}
export type SubagentProfile = 'explore' | 'general';
export type SubagentStatus = 'completed' | 'limited' | 'cancelled' | 'failed' | 'refused' | 'incomplete' | 'unknown';
export interface SubagentUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}
export interface SubagentStats {
  readonly durationMs: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly filesChanged: number;
  readonly usage?: SubagentUsage;
}
export interface SubagentOptions {
  /** Default model calls for explore subagents. Default: 8. */
  readonly exploreMaxModelCalls?: number;
  /** Default model calls for general subagents. Default: 12. */
  readonly generalMaxModelCalls?: number;
  /** Hard upper bound on model-requested maxTurns. Default: 20. */
  readonly maxModelCallsLimit?: number;
  /** Hard tool call budget per subagent run. Default: 40. */
  readonly maxToolCalls?: number;
  /** Optional wall-clock timeout per subagent run in ms. null disables. Default: 120000. */
  readonly timeoutMs?: number | null;
  /** Maximum concurrent subagents per parent agent. Default: 4. */
  readonly maxConcurrent?: number;
  /** Optional override model for all subagents. */
  readonly model?: LanguageModel;
  /** Optional fast/lightweight model override for read-only explore subagents. */
  readonly exploreModel?: LanguageModel;
}
export interface SubagentRunInput {
  readonly profile: SubagentProfile;
  readonly description: string;
  readonly prompt: string;
  readonly maxTurns?: number;
  readonly runInBackground?: boolean;
}
export interface SubagentRunResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly status: SubagentStatus;
  readonly summary: string;
  readonly warning?: string;
  readonly stats: SubagentStats;
  readonly background?: boolean;
  readonly taskId?: string;
}
export type SubagentRunner = (
  input: SubagentRunInput,
  context: CodingCallContext,
) => Promise<SubagentRunResult>;
export type BackgroundCommandKind = 'command' | 'monitor';
export type BackgroundCommandStatus = 'running' | 'completed' | 'failed' | 'killed' | 'timed_out';
export interface MonitorStartConfig {
  readonly description: string;
  readonly timeoutMs?: number;
  readonly matchPattern?: string;
  readonly includeStderr?: boolean;
  readonly debounceMs?: number;
  readonly maxEvents?: number;
}
export type BackgroundCommandEvent =
  | {
      readonly type: 'exited';
      readonly seq?: number;
      readonly kind?: BackgroundCommandKind;
      readonly taskId: string;
      readonly command: string;
      readonly cwd: string;
      readonly label?: string;
      readonly isDaemon: boolean;
      readonly status: Exclude<BackgroundCommandStatus, 'running'>;
      readonly exitCode: number | null;
      readonly elapsedMs: number;
      readonly outputPath?: string;
      readonly tail: string;
    }
  | {
      readonly type: 'still_running';
      readonly seq?: number;
      readonly taskId: string;
      readonly command: string;
      readonly cwd: string;
      readonly label?: string;
      readonly elapsedMs: number;
      readonly timeoutSeconds: number;
      readonly outputPath?: string;
      readonly tail: string;
    }
  | {
      readonly type: 'monitor_lines';
      readonly seq: number;
      readonly taskId: string;
      readonly command: string;
      readonly cwd: string;
      readonly label: string;
      readonly lines: readonly string[];
      readonly droppedLines: number;
      readonly eventCount: number;
      readonly maxEvents: number;
      readonly elapsedMs: number;
      readonly outputPath?: string;
    }
  | {
      readonly type: 'monitor_expired';
      readonly seq: number;
      readonly taskId: string;
      readonly command: string;
      readonly cwd: string;
      readonly label: string;
      readonly reason: 'timeout' | 'quota_reached';
      readonly elapsedMs: number;
      readonly eventCount: number;
      readonly maxEvents: number;
      readonly outputPath?: string;
      readonly tail: string;
    };
export interface BackgroundCommandOptions {
  /** Maximum concurrent running background commands per session. Default: 16. */
  readonly maxConcurrent?: number;
  /** Maximum concurrent running monitor watches per session. Default: 4. */
  readonly maxConcurrentMonitors?: number;
  /** Maximum lifetime for a background command in ms before it is terminated. null disables. Default: 1800000 (30m). */
  readonly maxBackgroundTimeoutMs?: number | null;
  /** Default lifetime for a monitor watch in ms. Default: 300000 (5m). */
  readonly monitorDefaultTimeoutMs?: number;
  /** Maximum lifetime for a monitor watch in ms. Default: 1800000 (30m). */
  readonly monitorMaxTimeoutMs?: number;
  /** Minimum interval in ms between consecutive monitor_lines batches from the same watch. Default: 1000. */
  readonly monitorMinEmitIntervalMs?: number;
  /** Maximum in-memory output bytes retained per channel for background commands. Default: 262144 (256 KiB). */
  readonly maxOutputBytes?: number;
  /** Event callback fired when a background task emits monitor events, exits, or exceeds its notification timeout. */
  readonly onEvent?: (event: BackgroundCommandEvent) => void;
  /** Observation callback fired whenever the background task list or status changes. */
  readonly onChanged?: (tasks: readonly BackgroundCommandSummary[]) => void;
  /** Optional callback receiving the session's BackgroundCommandManager handle once created. */
  readonly onReady?: (manager: BackgroundCommandManager) => void;
}
export interface BackgroundCommandSummary {
  readonly taskId: string;
  readonly kind?: BackgroundCommandKind;
  readonly command: string;
  readonly cwd: string;
  readonly label?: string;
  readonly isDaemon?: boolean;
  readonly notificationTimeoutSeconds?: number;
  readonly status: BackgroundCommandStatus;
  readonly pid?: number;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly expiresAt?: number;
  readonly elapsedMs: number;
  readonly exitCode?: number | null;
  readonly outputPath?: string;
  readonly eventCount?: number;
  readonly maxEvents?: number;
}
export interface BackgroundCommandOutputResult extends BackgroundCommandSummary {
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly timedOutWaiting?: boolean;
  readonly fromStart?: boolean;
}
export interface BackgroundCommandStopResult extends BackgroundCommandSummary {
  readonly alreadyExited: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}
export interface BackgroundCommandNotification {
  readonly kind?: BackgroundCommandKind;
  readonly eventType?: 'exited' | 'monitor_lines' | 'monitor_expired';
  readonly seq?: number;
  readonly taskId: string;
  readonly command: string;
  readonly label?: string;
  readonly status: BackgroundCommandStatus;
  readonly exitCode?: number | null;
  readonly elapsedMs: number;
  readonly outputPath?: string;
  readonly tail: string;
  readonly lines?: readonly string[];
  readonly droppedLines?: number;
  readonly eventCount?: number;
  readonly maxEvents?: number;
  readonly expireReason?: 'timeout' | 'quota_reached';
}
export interface BackgroundCommandManager {
  readonly maxConcurrent: number;
  readonly maxConcurrentMonitors: number;
  readonly maxBackgroundTimeoutMs: number | null;
  readonly monitorDefaultTimeoutMs: number;
  readonly monitorMaxTimeoutMs: number;
  list(): readonly BackgroundCommandSummary[];
  getOutput(
    taskId: string,
    options?: { readonly block?: boolean; readonly timeoutMs?: number; readonly fromStart?: boolean; readonly signal?: AbortSignal },
  ): Promise<BackgroundCommandOutputResult | undefined>;
  stop(taskId: string): Promise<BackgroundCommandStopResult | undefined>;
  isEventPending(taskId: string, seq?: number): boolean;
  markNotified(taskId: string, seq?: number): boolean;
  consumeNotifications(): readonly BackgroundCommandNotification[];
  dispose(): Promise<void>;
}
export type CodingEvent =
  | { readonly type: 'command.output'; readonly runId: string; readonly callId: string;
      readonly channel: 'stdout' | 'stderr'; readonly text: string }
  | { readonly type: 'file.changed'; readonly runId: string; readonly callId: string;
      readonly path: string; readonly beforeRevision: string | null; readonly afterRevision: string;
      readonly beforeContent?: string | null; readonly afterContent?: string }
  | { readonly type: 'plan.updated'; readonly runId: string; readonly callId: string;
      readonly plan: SessionPlan }
  | { readonly type: 'background.changed'; readonly tasks: readonly BackgroundCommandSummary[] }
  | { readonly type: 'background.event'; readonly event: BackgroundCommandEvent }
  | { readonly type: 'subagent.start'; readonly runId: string; readonly assistantId: string; readonly callId: string;
      readonly profile: SubagentProfile; readonly description: string }
  | { readonly type: 'subagent.progress'; readonly runId: string; readonly assistantId: string; readonly callId: string;
      readonly profile: SubagentProfile; readonly description: string; readonly currentTool?: string;
      readonly modelCalls: number; readonly toolCalls: number; readonly filesChanged: number }
  | { readonly type: 'subagent.end'; readonly runId: string; readonly assistantId: string; readonly callId: string;
      readonly profile: SubagentProfile; readonly description: string; readonly status: SubagentStatus;
      readonly stats: SubagentStats }
  | { readonly type: 'subagent.background.end'; readonly taskId: string; readonly profile: SubagentProfile;
      readonly description: string; readonly result: SubagentRunResult };
export interface CodingControls {
  /** Default: read/search/edit/create allow; command ask; custom deny. */
  readonly policy?: CodingPolicy;
  readonly approve?: CodingApproval;
  /** Observation only. No persistence guarantee; callback exceptions do not alter tool facts. */
  readonly onEvent?: (event: CodingEvent) => void;
}
/** Per-agent execution context. Static tools receive it through ToolContext.app. */
export interface CodingContext<C = unknown> {
  readonly artifacts?: CodingExecutionOptions['artifacts'];
  readonly readContext?: ContextReader;
  readonly skills: readonly SkillMetadata[];
  readonly cwd: string;
  readonly fileAccess: FileAccess;
  readonly commandTimeoutMs: number | null;
  readonly commandMaxTimeoutMs: number | null;
  readonly shell: Shell | null;
  readonly hands: HandsBackend;
  readonly backgroundCommands?: BackgroundCommandManager;
  readonly subagentRunner?: SubagentRunner;
  /** Caller-owned application data, separate from coding execution state. */
  readonly data: C;
  readonly controls: CodingControls;
  readonly state: {
    readonly budget: number;
    readonly plans: Map<string, CodingPlan>;
    readonly observations: Map<string, string>;
    readonly skillReads: Map<string, { calls: number; bytes: number }>;
    plan: SessionPlan | null;
    used: boolean;
  };
}
export type EditMatchStrategy = 'exact' | 'crlf' | 'line-trimmed' | 'indent-flexible';
export type AggregateEditMatchStrategy = EditMatchStrategy | 'mixed';
export interface EditOperation {
  readonly oldText: string;
  readonly newText: string;
  readonly replaceAll?: boolean;
}
export interface EditNearestMatch {
  readonly startLine: number;
  readonly endLine: number;
  readonly score: number;
  readonly preview: string;
}
export interface ApplyEditsResult {
  readonly content: string;
  readonly editsApplied: number;
  readonly totalReplacements: number;
  readonly strategy: AggregateEditMatchStrategy;
  readonly strategies: readonly EditMatchStrategy[];
}
/** A preflight plan retained until the same approved call executes. */
export interface CodingPlan {
  readonly kind: CodingActionKind;
  readonly preview: CodingPreview;
  readonly args: JsonObject;
  readonly write?: FileWrite;
  readonly beforeContent?: string | null;
  readonly replacements?: number;
  readonly editsApplied?: number;
  readonly matchStrategy?: AggregateEditMatchStrategy;
  readonly rejected?: string;
  readonly rejectedDetail?: JsonObject;
}
export type CodingContextOptions<C = undefined> = CodingControls & CodingExecutionOptions & AppOption<C> & {
  readonly skills?: readonly SkillMetadata[];
  readonly cwd: string;
  /** Host-selected executable, false disables commands; omitted selects a supported shell. */
  readonly shell?: string | false;
  /** Optional pluggable execution backend (defaults to local filesystem + shell). */
  readonly hands?: HandsBackend;
  /** Optional host-controlled interceptor for built-in CLI commands run via `run_command`. */
  readonly commandInterceptor?: CommandInterceptor;
  readonly maxResultBytes?: number;
  /** Optional restored session task plan for compaction-resilient tracking. */
  readonly initialPlan?: SessionPlan | null;
  /** Opt-in background command support (auto-background on timeout, runInBackground, task_output, task_stop). */
  readonly backgroundCommands?: boolean | BackgroundCommandOptions;
  /** Internal subagent runner injected by createCodingAgent when subagents are enabled. */
  readonly subagentRunner?: SubagentRunner;
};
export type LoopGuardInterventionKind =
  | 'repeated_call_nudge'
  | 'repeated_call_blocked'
  | 'error_streak_nudge'
  | 'budget_warning';
export interface LoopGuardIntervention {
  readonly kind: LoopGuardInterventionKind;
  readonly runId: string;
  readonly toolName?: string;
  readonly repeatCount?: number;
  readonly errorStreak?: number;
  readonly errorCode?: string;
  readonly modelCallsUsed?: number;
  readonly maxModelCalls?: number;
  readonly message: string;
}
export interface LoopGuardOptions {
  /** Identical failing/denied calls before injecting a hypothesis-pivot nudge. Default: 2. */
  readonly nudgeRepeatThreshold?: number;
  /** Identical failing/denied calls before hard-blocking the duplicate call. null disables blocking. Default: 3. */
  readonly blockRepeatThreshold?: number | null;
  /** Consecutive failing/denied tool calls (any args/tools) before injecting a recovery nudge. null disables. Default: 3. */
  readonly errorStreakThreshold?: number | null;
  /** Sliding window size of recent tool calls tracked for loop detection. Default: 16. */
  readonly windowSize?: number;
  /** Known maxModelCalls limit for turn-budget awareness (wired automatically by createCodingAgent). */
  readonly maxModelCalls?: number | null;
  /** Fraction of maxModelCalls at which a wrap-up budget meter note is injected (0 < ratio < 1). Default: 0.8. */
  readonly budgetWarningRatio?: number;
  /** Minimum maxModelCalls required to enable turn-budget warnings. Default: 5. */
  readonly minBudgetForWarning?: number;
  /** Observation callback for telemetry/UI. Callback exceptions are swallowed and never alter execution. */
  readonly onIntervention?: (event: LoopGuardIntervention) => void;
}
export type ProjectInstructionLayerKind = 'root' | 'local' | 'import' | 'rule' | 'nested';
export type ProjectInstructionDiagnosticCode =
  | 'IMPORT_NOT_FOUND'
  | 'IMPORT_CYCLE'
  | 'IMPORT_OUTSIDE_WORKSPACE'
  | 'IMPORT_DEPTH_EXCEEDED'
  | 'IMPORT_BUDGET_EXCEEDED'
  | 'RULE_INVALID_FRONTMATTER'
  | 'RULE_BUDGET_EXCEEDED'
  | 'NESTED_BUDGET_EXCEEDED';
export interface ProjectInstructionSource {
  readonly path: string;
  readonly kind: ProjectInstructionLayerKind;
  readonly bytes: number;
  readonly active: boolean;
  readonly paths?: readonly string[];
  readonly description?: string;
  readonly importedFrom?: string;
  readonly activatedBy?: string;
}
export interface ProjectInstructionDiagnostic {
  readonly severity: 'warning' | 'error';
  readonly code: ProjectInstructionDiagnosticCode;
  readonly path: string;
  readonly detail?: string;
}
export interface ProjectInstructionsSnapshot {
  readonly cwd: string;
  readonly sources: readonly ProjectInstructionSource[];
  readonly diagnostics: readonly ProjectInstructionDiagnostic[];
  readonly totalActiveBytes: number;
  readonly maxBytes: number;
  readonly maxDynamicBytes: number;
}
export interface ProjectInstructionsOptions {
  /** Explicit root file override. When omitted, discovers AGENTS.md -> CLAUDE.md. */
  readonly file?: string;
  /** Maximum total bytes for static root/local/always-active instructions. Default: 32768. */
  readonly maxBytes?: number;
  /** Maximum total bytes for dynamically activated nested/path-scoped instructions. Default: 24576. */
  readonly maxDynamicBytes?: number;
  /** Discover AGENTS.local.md / CLAUDE.local.md overrides. Default: true unless explicit file is set. */
  readonly discoverLocal?: boolean;
  /** Discover modular Markdown rules under .alphacode/rules and .agents/rules. Default: true unless explicit file is set. */
  readonly discoverRules?: boolean;
  /** Lazily discover subdirectory AGENTS.md / CLAUDE.md when tools touch nested paths. Default: true unless explicit file is set. */
  readonly discoverNested?: boolean;
  /** Expand @path/to/file.md imports inside instructions. Default: true. */
  readonly resolveImports?: boolean;
  /** Observation callback invoked on startup and whenever scoped instructions activate dynamically. */
  readonly onSnapshot?: (snapshot: ProjectInstructionsSnapshot) => void;
}
export type CodingAgentOptions<C = undefined> = Omit<AgentOptions<CodingContext<C>>, 'model' | 'instructions' | 'appContext'> & AppOption<C> & CodingControls & CodingExecutionOptions & {
  readonly skills?: readonly SkillMetadata[];
  readonly cwd: string;
  /** Host-selected executable, false disables commands; omitted selects a supported shell. */
  readonly shell?: string | false;
  /** Optional pluggable execution backend (e.g. remote HandsGateway client for cloud-brain). */
  readonly hands?: HandsBackend;
  /** Optional host-controlled interceptor for built-in CLI commands run via `run_command`. */
  readonly commandInterceptor?: CommandInterceptor;
  readonly model: LanguageModel;
  /** Appended to the coding preset's system instructions. */
  readonly instructions?: string;
  /** Hierarchical AGENTS.md / CLAUDE.md, local overrides, @imports, and path-scoped rules. false disables loading. */
  readonly projectInstructions?: false | ProjectInstructionsOptions;
  /** Runtime doom-loop detection, error-streak recovery, and turn-budget meter. false disables it. */
  readonly loopGuard?: false | LoopGuardOptions;
  /** Explicit deterministic lifecycle hooks (PreToolUse / PostToolUse / Stop). Never auto-discovered from untrusted workspaces. */
  readonly lifecycleHooks?: false | Omit<LifecycleHooksOptions, 'cwd'>;
  /** Optional restored session task plan for compaction-resilient tracking. */
  readonly initialPlan?: SessionPlan | null;
  /** Opt-in background command support (auto-background on foreground timeout, explicit runInBackground, task_output, task_stop). */
  readonly backgroundCommands?: boolean | BackgroundCommandOptions;
  /** Opt-in scoped subagent delegation (`delegate_task` tool with explore/general profiles and depth=1 guard). */
  readonly subagents?: boolean | SubagentOptions;
  /** Additional custom tools (such as MCP tools) appended alongside the built-in coding tools. */
  readonly extraTools?: readonly Tool<CodingContext<C>>[];
};
export type VisionImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
export interface FileSnapshot {
  readonly path: string;
  readonly content: string;
  /** Digest of the exact file bytes, not a Session revision. */
  readonly revision: string;
}
export interface ImageFileSnapshot {
  readonly path: string;
  readonly absolutePath: string;
  readonly mediaType: VisionImageMediaType;
  readonly size: number;
  /** Digest of the exact file bytes. */
  readonly revision: string;
}
export interface FileWrite {
  readonly path: string;
  readonly content: string;
  /** null = create only; a digest = update only that observed version. */
  readonly expectedRevision: string | null;
}
export type FileWriteOutcome =
  | { readonly status: 'applied'; readonly revision: string }
  | { readonly status: 'rejected'; readonly code: string }
  | { readonly status: 'unknown'; readonly code: string };
export interface CommandInput {
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly runInBackground?: boolean;
  readonly isDaemon?: boolean;
  readonly notificationTimeoutSeconds?: number;
  readonly description?: string;
  readonly monitor?: MonitorStartConfig;
}
export type CommandOutcome =
  | { readonly status: 'exited'; readonly exitCode: number;
      readonly stdout: string; readonly stderr: string; readonly truncated: boolean; readonly outputIncomplete: boolean }
  | { readonly status: 'backgrounded'; readonly taskId: string; readonly kind?: BackgroundCommandKind; readonly pid?: number;
      readonly autoBackgrounded: boolean; readonly isDaemon?: boolean; readonly notificationTimeoutSeconds?: number;
      readonly elapsedMs: number; readonly timeoutMs?: number; readonly expiresAt?: number; readonly maxEvents?: number;
      readonly stdout: string; readonly stderr: string; readonly truncated: boolean; readonly outputPath?: string }
  | { readonly status: 'not_started'; readonly code: string }
  | { readonly status: 'unknown'; readonly code: string };
/** Tool results remain core strings. C1 encodes bounded JSON, not a new core message type. */
export type CodingToolResult =
  | { readonly ok: true; readonly data: JsonObject }
  | { readonly ok: false; readonly code: string; readonly detail?: JsonObject };
export interface ListFilesInput {
  readonly path?: string;
  readonly glob?: string;
  readonly limit?: number;
}
export type ListFilesOutcome = {
  readonly paths: readonly string[];
  readonly truncated: boolean;
};
export interface SearchFilesInput {
  readonly path?: string;
  readonly query: string;
  readonly glob?: string;
  readonly limit?: number;
  readonly regex?: boolean;
  readonly contextLines?: number;
  readonly filesOnly?: boolean;
}
export type SearchFilesMatch = {
  readonly path: string;
  readonly line: number;
  readonly text: string;
  readonly before?: readonly string[];
  readonly after?: readonly string[];
};
export type SearchFilesOutcome = {
  readonly matches: readonly SearchFilesMatch[];
  readonly paths?: readonly string[];
  readonly truncated: boolean;
};
export interface HandsCommandOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number | null;
  readonly maxTimeoutMs?: number | null;
  readonly onOutput?: (channel: 'stdout' | 'stderr', text: string) => void;
  readonly captureOutput?: (channel: 'stdout' | 'stderr', text: string) => void;
}
export type CommandInterceptor = (
  input: CommandInput,
  options: HandsCommandOptions,
) => Promise<CommandOutcome | undefined>;
/** Pluggable execution layer separating the Agent Brain from local or remote Hands. */
export interface HandsBackend {
  readonly shell?: Shell | null;
  resolvePath?(path: string, missingLeaf?: boolean, directory?: boolean): Promise<string>;
  readFile(path: string, signal?: AbortSignal, maxBytes?: number): Promise<FileSnapshot | undefined>;
  readImage?(path: string, signal?: AbortSignal, maxBytes?: number): Promise<ImageFileSnapshot | undefined>;
  writeFile(write: FileWrite, signal?: AbortSignal): Promise<FileWriteOutcome>;
  listFiles(input: ListFilesInput, signal?: AbortSignal): Promise<ListFilesOutcome>;
  searchFiles(input: SearchFilesInput, signal?: AbortSignal): Promise<SearchFilesOutcome>;
  runCommand(input: CommandInput, options: HandsCommandOptions): Promise<CommandOutcome>;
}
