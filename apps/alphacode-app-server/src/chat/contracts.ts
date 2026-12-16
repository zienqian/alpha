export type ChatRunStatus = "completed" | "refused" | "incomplete" | "unknown" | "limited" | "cancelled" | "failed";
export interface SessionWorktree {
  readonly path: string;
  readonly branch: string;
  readonly baseBranch?: string;
  readonly baseCommit: string;
  readonly repoRoot: string;
  readonly createdAt: string;
  readonly mergedAt?: string;
  readonly cleanedUpAt?: string;
}

export interface SessionWorktreeStatus {
  readonly exists: boolean;
  readonly branch: string;
  readonly baseBranch?: string;
  readonly repoBranch?: string;
  readonly dirtyFiles: number;
  readonly aheadCount: number;
  readonly merged: boolean;
  readonly cleanedUp: boolean;
}

export interface MergeSessionWorktreeResult {
  readonly merged: boolean;
  readonly alreadyUpToDate: boolean;
  readonly autoCommitted: boolean;
  readonly cleanedUp: boolean;
  readonly targetBranch?: string;
  readonly mergeCommit?: string;
}

export type PermissionMode = "ask" | "auto" | "full";
export type InteractionMode = "default" | "plan";
export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type ProviderAdapterKind = "openai-completions" | "openai-responses" | "anthropic-messages";
export type ProviderAuthKind = "env" | "stored" | "none";

export interface ModelCostRates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

export interface ProviderModelSummary {
  readonly id: string;
  readonly label?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly cost?: ModelCostRates;
}

export interface CustomProviderSummary {
  readonly id: string;
  readonly name: string;
  readonly adapter: ProviderAdapterKind;
  readonly baseURL: string;
  readonly authKind: ProviderAuthKind;
  readonly apiKeyEnv?: string;
  readonly authConfigured: boolean;
  readonly maskedKey?: string;
  readonly models: readonly ProviderModelSummary[];
}

export interface ProviderCatalog {
  readonly defaultModelId?: string;
  readonly defaultProviderId?: string;
  readonly presetModels: readonly ProviderModelSummary[];
  readonly providers: readonly CustomProviderSummary[];
  readonly hasConfiguredProvider?: boolean;
  readonly onboardingDismissed?: boolean;
  readonly needsOnboarding?: boolean;
}

export type MagpieState = "running" | "installed_stopped" | "not_installed";
export type MagpieSource = "user" | "managed" | "http_only";
export type MagpieInstallPhase = "idle" | "fetching_release" | "downloading" | "verifying" | "installing" | "done" | "failed" | "cancelled";

export interface MagpieStatus {
  readonly state: MagpieState;
  readonly binaryPath?: string;
  readonly source?: MagpieSource;
  readonly version?: string;
  readonly baseURL?: string;
  readonly managedByApp: boolean;
  readonly alreadyConnected: boolean;
  readonly installCommand: string;
}

export interface MagpieInstallJob {
  readonly phase: MagpieInstallPhase;
  readonly version?: string;
  readonly downloadedBytes: number;
  readonly totalBytes?: number;
  readonly binaryPath?: string;
  readonly errorCode?: string;
  readonly errorDetail?: string;
  readonly installCommand: string;
}

export interface MagpieQuotaWindow {
  readonly label?: string;
  readonly used?: number;
  readonly limit?: number;
  readonly remaining?: number;
  readonly remainingPercent?: number;
  readonly unit?: string;
  readonly resetsAt?: string;
  readonly runsOutAt?: string;
}

export interface MagpieQuotaProvider {
  readonly provider: string;
  readonly name: string;
  readonly kind?: string;
  readonly account?: string;
  readonly status: "ok" | "limited" | "error";
  readonly error?: string;
  readonly readAt?: string;
  readonly windows: readonly MagpieQuotaWindow[];
}

export interface MagpieOverview {
  readonly status: MagpieStatus;
  readonly providers: readonly MagpieQuotaProvider[];
  readonly models: readonly string[];
  readonly fetchedAt: string;
  readonly quotaError?: string;
}

export interface MagpieConnectInput {
  readonly baseURL?: string;
  readonly adapter?: ProviderAdapterKind;
  readonly models?: readonly ProviderModelSummary[];
  readonly defaultModelId?: string;
}

export interface SaveCustomProviderInput {
  readonly id: string;
  readonly name?: string;
  readonly adapter: ProviderAdapterKind;
  readonly baseURL: string;
  readonly authKind: ProviderAuthKind;
  readonly apiKeyEnv?: string;
  readonly apiKey?: string;
  readonly models?: readonly ProviderModelSummary[];
  readonly setDefaultModelId?: string;
}

export interface DiscoverModelsInput {
  readonly providerId?: string;
  readonly baseURL?: string;
  readonly adapter?: ProviderAdapterKind;
  readonly authKind?: ProviderAuthKind;
  readonly apiKeyEnv?: string;
  readonly apiKey?: string;
}
export type ChatPhase = "idle" | "thinking" | "queued" | "running" | "saving" | "stopping";
export type ToolStatus = "queued" | "running" | "awaiting_approval" | "succeeded" | "failed" | "denied" | "not_executed" | "outcome_unknown";

export type PlanItemStatus = "pending" | "in_progress" | "completed" | "cancelled";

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

export interface SessionUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly turns: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly costUsd?: number;
  readonly cacheSavingsUsd?: number;
  readonly pricingSource?: "builtin" | "custom";
}

/** Transient model activity; never persisted as conversation content. Times are Unix ms. */
export interface ModelActivity {
  id: string;
  kind: "waiting" | "text" | "tool-input" | "reasoning";
  bytes: number;
  toolName?: string;
  retry?: { attempt: number; maxAttempts: number; nextAttemptAt: number; errorCode: string; status?: number };
  startedAt: number;
  updatedAt: number;
}

export interface ContextUsage {
  modelId: string;
  contextWindow?: number;
  windowSource: "model" | "codex" | "configuration" | "unknown";
  /** Estimated tokens in the latest model request; excludes draft and its reply. */
  tokens?: { system: number; tools: number; summary?: number; messages: number; total: number };
  inputBudget?: number;
  maxOutputTokens?: number;
  automatic?: boolean;
  compaction?: { status: 'start' | 'end' | 'skip' | 'failed'; reason?: string; before?: number; after?: number };
  microcompaction?: { prunedCount: number; savedTokens: number; before?: number; after?: number };
}

// Optional presentation semantics preserve protocol v2's legacy text fields.
export interface ChatNotice { code: string; params?: Record<string, string | number> }
export interface CompactLocalResult {
  status: "end" | "skip";
  before?: number;
  after?: number;
  focus?: string;
}

export interface CostLocalResult {
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly turns: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly uncachedInputTokens?: number;
  readonly totalUsd?: number;
  readonly inputUsd?: number;
  readonly outputUsd?: number;
  readonly cacheReadUsd?: number;
  readonly cacheWriteUsd?: number;
  readonly cacheSavingsUsd?: number;
  readonly pricingSource?: "builtin" | "custom";
  readonly maxBudgetUsd?: number;
}

export interface LocalResult {
  kind: "skills" | "permission" | "compact" | "cost";
  compact?: CompactLocalResult;
  cost?: CostLocalResult;
  skills?: readonly { name: string; description: string; argumentHint?: string; userInvocable: boolean; disableModelInvocation?: boolean }[];
  diagnostics?: readonly { severity: string; code: string; path: string; field?: string }[];
}

export interface ToolDiffLine {
  readonly kind: "add" | "remove" | "context";
  readonly text: string;
}

export type ToolEditMatchStrategy = "exact" | "crlf" | "line-trimmed" | "indent-flexible" | "mixed";

export interface ToolDiffPreview {
  readonly lines: readonly ToolDiffLine[];
  readonly added: number;
  readonly removed: number;
  readonly truncated?: boolean;
  readonly edits?: number;
  readonly matchStrategy?: ToolEditMatchStrategy;
}

export interface ToolSubagentSummary {
  readonly profile: "explore" | "general";
  readonly status?: string;
  readonly currentTool?: string;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly filesChanged?: number;
  readonly durationMs?: number;
  readonly totalTokens?: number;
}

export interface ToolRecord {
  id: string;
  assistantId: string;
  callId: string;
  name: string;
  description: string;
  descriptionSource: "model" | "fallback";
  command?: string;
  cwd?: string;
  path?: string;
  target: string;
  status: ToolStatus;
  output?: string;
  outputLines?: string[];
  diff?: ToolDiffPreview;
  subagent?: ToolSubagentSummary;
  summaryCode?: "FILE_UPDATED" | "FILE_CREATED";
  errorCode?: string;
  error?: string;
  exitCode?: number;
  omittedLines?: number;
  truncated?: boolean;
  outputIncomplete?: boolean;
  startedAt?: number;
  finishedAt?: number;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  sha256?: string;
  url?: string;
  /** Server-only verified local disk path; never sent to external browsers. */
  path?: string;
}

export interface ChatMessage {
  /** Canonical archive identity; a streaming preview may have a different id. */
  sourceId?: string;
  rawText?: string;
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  attachments?: readonly ChatAttachment[];
  streaming?: boolean;
  note?: string;
  noteCode?: string;
  localResult?: LocalResult;
  tool?: ToolRecord;
  completion?: { durationMs: number; completedAt: number; status: ChatRunStatus };
}

export type ApprovalScope = "once" | "session" | "always";

export interface ApprovalAnswerOptions {
  readonly scope?: ApprovalScope;
  readonly rule?: string;
}

export interface ApprovalRequest {
  name: string;
  assistantId?: string;
  callId?: string;
  suggestedRule?: string;
  preview: { type: "command"; shell: string; cwd: string; command: string } | { type: "tool" };
}

export type RequestApproval = (action: ApprovalRequest, signal: AbortSignal) => Promise<boolean>;

export interface ChatState {
  modelActivity?: ModelActivity;
  contextUsage?: ContextUsage;
  sessionUsage?: SessionUsage;
  plan?: SessionPlan;
  sessionTitle: string;
  titleStatus?: "pending" | "ready";
  messages: readonly ChatMessage[];
  busy: boolean;
  closing: boolean;
  canSend: boolean;
  /** The server can accept another message while this turn is running. */
  canQueue?: boolean;
  queuedRequests?: readonly { requestId: string; input: string; attachments?: readonly ChatAttachment[]; steering?: boolean }[];
  canSteer?: boolean;
  status: string;
  phase: ChatPhase;
  lastRunStatus?: ChatRunStatus;
  connection?: "connected" | "reconnecting";
  notice?: ChatNotice;
  /** Monotonic time for the active turn's elapsed indicator. */
  activeRunStartedAt?: number;
  permissionMode: PermissionMode;
  interactionMode?: InteractionMode;
  reasoningEffort?: ReasoningEffort;
  providerId?: string;
  settingsSaving: boolean;
  error?: string;
  approval?: ApprovalRequest;
}

export interface Chat {
  readonly canSteer?: boolean;
  steer?(input: string, attachments?: readonly ChatAttachment[]): Promise<boolean>;
  cancelQueued?(requestId: string): Promise<boolean>;
  steerQueued?(requestId: string): Promise<boolean>;
  editQueued?(requestId: string, input: string, expectedInput: string): Promise<boolean>;
  readonly skills?: readonly ChatSkill[];
  readonly state: ChatState;
  readonly modelId: string;
  readonly workspaceRoot: string;
  readonly sessionId: string;
  readonly worktree?: SessionWorktree;
  subscribe(listener: (state: ChatState) => void): () => void;
  send(input: string, requestId?: string, attachments?: readonly ChatAttachment[]): Promise<void>;
  cancel(): void;
  answerApproval(allow: boolean, options?: ApprovalAnswerOptions): void;
  setPermissionMode(mode: PermissionMode): Promise<boolean>;
  setInteractionMode?(mode: InteractionMode): Promise<boolean>;
  setReasoningEffort?(effort: ReasoningEffort): Promise<boolean>;
  setModelId?(modelId: string, providerId?: string): Promise<boolean>;
  setTitle?(title: string): Promise<void>;
  uploadFiles?(paths: readonly string[]): Promise<readonly ChatAttachment[]>;
  close(): Promise<void>;
}

export interface MemorySettingsSummary {
  readonly enabled: boolean;
  readonly autoExtract: boolean;
  readonly autoDream: boolean;
  readonly memoryDir?: string;
}

export interface SessionSummary {
  readonly id: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly titleStatus?: "pending" | "ready";
  readonly updatedAt: string;
  readonly status: string;
  readonly worktree?: SessionWorktree;
}

export interface SessionSearchHit {
  readonly session: SessionSummary;
  readonly matchCount: number;
  readonly snippets: readonly { readonly messageId: string; readonly role: "user" | "assistant" | "tool"; readonly text: string }[];
}

export type RewindMode = "conversation" | "code" | "both";
export type CheckpointFileAction = "restore" | "delete";

export interface CheckpointTurnSummary {
  readonly turnIndex: number;
  readonly files: readonly string[];
  readonly fileCount: number;
  readonly editCount: number;
  readonly updatedAt: string;
}

export interface CheckpointPreviewFile {
  readonly path: string;
  readonly action: CheckpointFileAction;
  readonly editCount: number;
  readonly externallyModified: boolean;
  readonly alreadyAtTarget: boolean;
  readonly unsafeReason?: string;
}

export interface CheckpointPreview {
  readonly targetTurnIndex: number;
  readonly files: readonly CheckpointPreviewFile[];
  readonly totalFiles: number;
  readonly externallyModifiedCount: number;
}

export interface FileRestoreResult {
  readonly restored: readonly string[];
  readonly deleted: readonly string[];
  readonly unchanged: readonly string[];
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
}

export interface SessionCheckpointsSummary {
  readonly turns: readonly CheckpointTurnSummary[];
  readonly totalCheckpointedFiles: number;
  readonly preview?: CheckpointPreview;
}

export interface SessionManager {
  readonly projectId: string;
  readonly workspaceRoot: string;
  listSessions(): Promise<readonly SessionSummary[]>;
  searchSessions(query: string): Promise<readonly SessionSearchHit[]>;
  createSession(options?: { readonly worktree?: boolean | { readonly name?: string } }): Promise<Chat>;
  openSession(sessionId: string): Promise<Chat>;
  deleteSession(sessionId: string): Promise<void>;
  getSessionWorktree?(sessionId: string): Promise<{ readonly worktree: SessionWorktree; readonly status: SessionWorktreeStatus }>;
  mergeSessionWorktree?(sessionId: string, options?: { readonly commitMessage?: string; readonly cleanup?: boolean }): Promise<{ readonly worktree: SessionWorktree; readonly status: SessionWorktreeStatus; readonly result: MergeSessionWorktreeResult }>;
  cleanupSessionWorktree?(sessionId: string, options?: { readonly deleteBranch?: boolean }): Promise<{ readonly worktree: SessionWorktree; readonly status: SessionWorktreeStatus }>;
  forkSession?(sessionId: string, options?: { readonly upToUserMessageId?: string; readonly turnCount?: number; readonly title?: string }): Promise<Chat>;
  getSessionCheckpoints?(sessionId: string, options?: { readonly beforeUserMessageId?: string; readonly turnIndex?: number }): Promise<SessionCheckpointsSummary>;
  rewindSession?(sessionId: string, options: { readonly beforeUserMessageId?: string; readonly turnIndex?: number; readonly mode?: RewindMode }): Promise<{ readonly chat: Chat; readonly rewoundPrompt: string; readonly mode?: RewindMode; readonly fileRestore?: FileRestoreResult }>;
  getMemorySettings?(): Promise<MemorySettingsSummary>;
  updateMemorySettings?(patch: Partial<Pick<MemorySettingsSummary, "enabled" | "autoExtract" | "autoDream">>): Promise<MemorySettingsSummary>;
  getProviderCatalog?(): Promise<ProviderCatalog>;
  saveCustomProvider?(input: SaveCustomProviderInput): Promise<ProviderCatalog>;
  deleteCustomProvider?(providerId: string): Promise<ProviderCatalog>;
  addProviderModel?(providerId: string, model: ProviderModelSummary): Promise<ProviderCatalog>;
  removeProviderModel?(providerId: string, modelId: string): Promise<ProviderCatalog>;
  setDefaultModel?(modelId: string, providerId?: string): Promise<ProviderCatalog>;
  discoverProviderModels?(input: DiscoverModelsInput): Promise<readonly string[]>;
  getMagpieStatus?(): Promise<MagpieStatus>;
  startMagpieInstall?(): Promise<MagpieInstallJob>;
  getMagpieInstallStatus?(): Promise<MagpieInstallJob>;
  cancelMagpieInstall?(): Promise<MagpieInstallJob>;
  startMagpieGateway?(): Promise<MagpieStatus>;
  getMagpieOverview?(): Promise<MagpieOverview>;
  connectMagpie?(input?: MagpieConnectInput): Promise<ProviderCatalog>;
  dismissOnboarding?(): Promise<ProviderCatalog>;
}

// The application consumes conversation events, not Agent or Session internals.
export type ChatEvent =
  | { type: "context.usage"; usage: ContextUsage }
  | { type: "session.usage"; usage: SessionUsage }
  | { type: "plan.updated"; plan?: SessionPlan }
  | { type: "user.commit"; sourceId: string }
  | { type: "user.message"; id: string; text: string; attachments?: readonly ChatAttachment[] }
  | { type: "session.title"; title: string; status: "pending" | "ready" }
  | { type: "assistant.retry"; id: string; retry: NonNullable<ModelActivity["retry"]> }
  | { type: "assistant.start"; id: string }
  | { type: "assistant.delta"; id: string; text: string }
  | { type: "assistant.activity"; id: string; kind: "tool-input" | "reasoning"; bytes: number; toolName?: string }
  | { type: "assistant.commit"; id: string; sourceId?: string; text: string; tools?: readonly ToolRecord[] }
  | { type: "assistant.end"; id: string; outcome: ChatRunStatus | "tool_calls" | "steered" }
  | { type: "tool.start"; tool: ToolRecord }
  | { type: "tool.update"; toolId: string; subagent: ToolSubagentSummary }
  | { type: "tool.end"; tool: ToolRecord }
  | { type: "run.end"; status: ChatRunStatus };

export interface ChatRuntime {
  readonly contextUsage?: ContextUsage;
  readonly sessionUsage?: SessionUsage;
  readonly plan?: SessionPlan;
  readonly canSteer?: boolean;
  steer?(input: string, attachments?: readonly ChatAttachment[]): Promise<boolean>;
  readonly sessionTitle: string;
  readonly skills?: readonly ChatSkill[];
  readonly modelId: string;
  readonly workspaceRoot: string;
  readonly sessionId: string;
  readonly worktree?: SessionWorktree;
  readonly permissionMode: PermissionMode;
  readonly interactionMode?: InteractionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly providerId?: string;
  readonly messages: readonly ChatMessage[];
  readonly unsaved: boolean;
  readonly blocked: boolean;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  rememberApprovalRule?(rule: string, scope: "session" | "always"): Promise<void> | void;
  setInteractionMode?(mode: InteractionMode): Promise<void>;
  setReasoningEffort?(effort: ReasoningEffort): Promise<void>;
  setModelId?(modelId: string, providerId?: string): Promise<void>;
  setTitle?(title: string): Promise<void>;
  subscribe(listener: (event: ChatEvent) => void): () => void;
  send(input: string, requestId?: string, attachments?: readonly ChatAttachment[]): Promise<{ status: ChatRunStatus; error?: string; localText?: string; localResult?: LocalResult; completion?: ChatMessage["completion"] }>;
  cancel(): void;
  /** Drain execution and persist before resolving; a failed close may be retried. */
  close(): Promise<void>;
}

export interface ChatSkill {
  readonly name: string;
  readonly description: string;
  readonly argumentHint?: string;
  readonly userInvocable: boolean;
}
