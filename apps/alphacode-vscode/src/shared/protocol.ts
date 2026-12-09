export type PermissionMode = "ask" | "auto" | "full";
export type InteractionMode = "default" | "plan";
export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type ServerConnectionStatus = "connecting" | "connected" | "disconnected" | "error";
export type StreamStatus = "connecting" | "connected" | "reconnecting" | "error";

export interface SessionUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly turns: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface ModelActivity {
  readonly id: string;
  readonly kind: "waiting" | "text" | "tool-input" | "reasoning";
  readonly bytes: number;
  readonly toolName?: string;
  readonly retry?: {
    readonly attempt: number;
    readonly maxAttempts: number;
    readonly nextAttemptAt: number;
    readonly errorCode: string;
    readonly status?: number;
  };
  readonly startedAt: number;
  readonly updatedAt: number;
}

export interface ContextUsage {
  readonly modelId: string;
  readonly contextWindow?: number;
  readonly windowSource: "model" | "codex" | "configuration" | "unknown";
  readonly tokens?: {
    readonly system: number;
    readonly tools: number;
    readonly summary?: number;
    readonly messages: number;
    readonly total: number;
  };
  readonly compaction?: {
    readonly status: "idle" | "compacting" | "compacted" | "failed";
    readonly before?: number;
    readonly after?: number;
    readonly reason?: string;
    readonly updatedAt?: string;
  };
}

export interface ProjectInfo {
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly name?: string;
  readonly isDefaultWorkspace?: boolean;
  readonly defaultContext?: ContextUsage;
}

export interface SessionInfo {
  readonly id: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly titleStatus?: "pending" | "ready";
  readonly updatedAt: string;
  readonly status: string;
  readonly defaultContext?: ContextUsage;
}

export interface ToolDiffLine {
  readonly kind: "add" | "remove" | "context";
  readonly text: string;
}

export interface ToolDiffPreview {
  readonly lines: readonly ToolDiffLine[];
  readonly added: number;
  readonly removed: number;
  readonly truncated?: boolean;
}

export interface ToolRecord {
  readonly id?: string;
  readonly callId?: string;
  readonly name: string;
  readonly description: string;
  readonly descriptionSource?: "model" | "fallback";
  readonly target?: string;
  readonly command?: string;
  readonly cwd?: string;
  readonly path?: string;
  readonly status: string;
  readonly output?: string;
  readonly outputLines?: readonly string[];
  readonly error?: string;
  readonly errorCode?: string;
  readonly exitCode?: number;
  readonly omittedLines?: number;
  readonly truncated?: boolean;
  readonly diff?: ToolDiffPreview;
}

export interface ChatAttachment {
  readonly id: string;
  readonly name: string;
  readonly mediaType: string;
  readonly size: number;
}

export interface HistoryMessage {
  readonly id: string;
  readonly sourceId?: string;
  readonly role: "user" | "assistant" | "tool";
  readonly text: string;
  readonly attachments?: readonly ChatAttachment[];
  readonly note?: string;
  readonly noteCode?: string;
  readonly streaming?: boolean;
  readonly tool?: ToolRecord;
  readonly completion?: {
    readonly durationMs: number;
    readonly completedAt: number;
    readonly status: string;
  };
}

export interface QueuedRequestItem {
  readonly requestId: string;
  readonly input: string;
  readonly steering?: boolean;
}

export interface PendingApproval {
  readonly name: string;
  readonly preview:
    | { readonly type: "command"; readonly shell: string; readonly cwd: string; readonly command: string }
    | { readonly type: "tool" };
}

export interface SessionView {
  readonly instanceId: string;
  readonly sequence: number;
  readonly session: SessionInfo;
  readonly modelId: string;
  readonly requestId?: string;
  readonly approvalId?: string;
  readonly state: {
    readonly modelActivity?: ModelActivity;
    readonly contextUsage?: ContextUsage;
    readonly messages: readonly HistoryMessage[];
    readonly busy: boolean;
    readonly status: string;
    readonly canSend: boolean;
    readonly canQueue?: boolean;
    readonly canSteer?: boolean;
    readonly queuedRequests?: readonly QueuedRequestItem[];
    readonly closing: boolean;
    readonly settingsSaving: boolean;
    readonly phase: string;
    readonly permissionMode: PermissionMode;
    readonly interactionMode?: InteractionMode;
    readonly reasoningEffort?: ReasoningEffort;
    readonly providerId?: string;
    readonly sessionUsage?: SessionUsage;
    readonly approval?: PendingApproval;
    readonly error?: string;
    readonly lastRunStatus?: string;
  };
}

export interface ProviderModelSummary {
  readonly id: string;
  readonly label?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly contextWindow?: number;
}

export interface CustomProviderSummary {
  readonly id: string;
  readonly name: string;
  readonly adapter: string;
  readonly baseURL: string;
  readonly authKind: string;
  readonly authConfigured: boolean;
  readonly models: readonly ProviderModelSummary[];
}

export interface ProviderCatalog {
  readonly defaultModelId?: string;
  readonly defaultProviderId?: string;
  readonly presetModels: readonly ProviderModelSummary[];
  readonly providers: readonly CustomProviderSummary[];
}

export interface SessionSearchResult {
  readonly session: SessionInfo;
  readonly snippets: readonly { readonly messageId: string; readonly role: HistoryMessage["role"]; readonly text: string }[];
  readonly matchCount: number;
}

export interface RequestReceipt {
  readonly requestId: string;
  readonly status: "accepted" | "settled" | "interrupted";
}

export type QueueAction = { readonly requestId: string } & (
  | { readonly action: "edit"; readonly input: string; readonly expectedInput: string }
  | { readonly action: "move"; readonly beforeRequestId: string | null }
  | { readonly action: "steer" }
);

export interface ActiveEditorContext {
  readonly fsPath: string;
  readonly relativePath: string;
  readonly fileName: string;
  readonly languageId: string;
  readonly selectionStartLine?: number;
  readonly selectionEndLine?: number;
  readonly selectedText?: string;
}

export interface SnippetAttachment {
  readonly id: string;
  readonly fsPath: string;
  readonly relativePath: string;
  readonly fileName: string;
  readonly languageId?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly text?: string;
}

export type DiagnosticSeverity = "error" | "warning";

export interface DiagnosticItem {
  readonly fsPath: string;
  readonly relativePath: string;
  readonly fileName: string;
  readonly line: number;
  readonly column: number;
  readonly severity: DiagnosticSeverity;
  readonly message: string;
  readonly source?: string;
  readonly code?: string;
}

export interface IdeDiagnosticsSummary {
  readonly activeFile: readonly DiagnosticItem[];
  readonly totalActiveErrors: number;
  readonly totalActiveWarnings: number;
  readonly workspaceErrorCount: number;
  readonly workspaceWarningCount: number;
}

export interface IdeContextState {
  readonly workspaceRoot?: string;
  readonly workspaceName?: string;
  readonly activeEditor?: ActiveEditorContext;
  readonly diagnostics?: IdeDiagnosticsSummary;
}

export interface ForkSessionOptions {
  readonly title?: string;
  readonly upToUserMessageId?: string;
  readonly turnCount?: number;
}

export interface RewindSessionOptions {
  readonly beforeUserMessageId?: string;
  readonly turnIndex?: number;
}

export interface RewindSessionResult {
  readonly view: SessionView;
  readonly rewoundPrompt: string;
}

export interface PrefillPromptPayload {
  readonly prompt: string;
  readonly includeDiagnostics?: boolean;
  readonly snippet?: SnippetAttachment;
}

export interface BootstrapPayload {
  readonly serverStatus: ServerConnectionStatus;
  readonly serverError?: string;
  readonly workspaceRoot?: string;
  readonly workspaceName?: string;
  readonly workspaceProject?: ProjectInfo;
  readonly projects: readonly ProjectInfo[];
  readonly sessions: readonly SessionInfo[];
  readonly providers?: ProviderCatalog;
  readonly ideContext: IdeContextState;
  readonly initialSessionId?: string;
  readonly surface: "sidebar" | "panel";
}

export type RpcMethod =
  | "bootstrap"
  | "listProjects"
  | "listSessions"
  | "searchSessions"
  | "createSession"
  | "getSession"
  | "renameSession"
  | "deleteSession"
  | "forkSession"
  | "rewindSession"
  | "sendMessage"
  | "cancelRequest"
  | "updateQueue"
  | "answerApproval"
  | "setPermissionMode"
  | "setInteractionMode"
  | "setModel"
  | "setReasoningEffort"
  | "getProviders";

export type WebviewToHostMessage =
  | { readonly type: "webview:ready" }
  | { readonly type: "rpc:request"; readonly id: string; readonly method: RpcMethod; readonly params?: Record<string, unknown> }
  | { readonly type: "session:subscribe"; readonly sessionId: string | null }
  | { readonly type: "ide:openFile"; readonly path: string; readonly line?: number }
  | { readonly type: "ide:openDiff"; readonly path: string }
  | { readonly type: "ide:openExternal"; readonly url: string }
  | { readonly type: "ide:openInEditorTab"; readonly sessionId?: string | null }
  | { readonly type: "ide:copyText"; readonly text: string }
  | { readonly type: "server:reconnect" };

export type HostToWebviewMessage =
  | { readonly type: "rpc:response"; readonly id: string; readonly ok: true; readonly data: unknown }
  | { readonly type: "rpc:response"; readonly id: string; readonly ok: false; readonly code: string; readonly message: string }
  | {
      readonly type: "server:status";
      readonly status: ServerConnectionStatus;
      readonly message?: string;
      readonly workspaceProject?: ProjectInfo;
    }
  | { readonly type: "sessions:invalidated"; readonly sequence: number }
  | { readonly type: "session:snapshot"; readonly sessionId: string; readonly view: SessionView }
  | { readonly type: "session:streamStatus"; readonly sessionId: string; readonly status: StreamStatus }
  | { readonly type: "ide:context"; readonly context: IdeContextState }
  | { readonly type: "ide:addSnippet"; readonly snippet: SnippetAttachment }
  | { readonly type: "ide:prefillPrompt"; readonly payload: PrefillPromptPayload }
  | { readonly type: "ide:newChat" }
  | { readonly type: "ide:selectSession"; readonly sessionId: string };
