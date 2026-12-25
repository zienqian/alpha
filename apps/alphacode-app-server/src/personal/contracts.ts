import type { ChatMessage, ChatState, ModelActivity } from "../chat/contracts";

export type PersonalTaskKind = "personal_doc" | "research" | "coding";
export type PersonalTaskPriority = "urgent" | "normal" | "background";
export type PersonalIsolationMode = "personal_workspace" | "shared_readonly" | "git_worktree";
export type PersonalTaskStatus =
  | "queued"
  | "running"
  | "waiting_confirm"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface PersonalConfirmOption {
  readonly id: string;
  readonly label: string;
  readonly style?: "primary" | "neutral";
}

export interface PersonalPendingConfirm {
  readonly id: string;
  readonly taskId: string;
  readonly kind: "merge_worktree" | "tool_confirm" | "connector_confirm" | "question";
  readonly prompt: string;
  readonly options: readonly PersonalConfirmOption[];
  readonly createdAt: string;
}

export interface PersonalTaskRecord {
  readonly id: string;
  readonly shortId: string;
  readonly title: string;
  readonly goal: string;
  readonly kind: PersonalTaskKind;
  readonly projectId?: string;
  readonly workspaceRoot: string;
  readonly isolationMode: PersonalIsolationMode;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly baseCommit?: string;
  readonly workerSessionId: string;
  readonly status: PersonalTaskStatus;
  readonly pendingConfirm?: PersonalPendingConfirm;
  readonly resultSummary?: string;
  readonly outputRef?: string;
  readonly lastActivityAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type PersonalScheduleRunStatus = "idle" | "running" | "completed" | "noop" | "failed";

export interface PersonalScheduleRunRecord {
  readonly taskId: string;
  readonly status: PersonalScheduleRunStatus;
  readonly summary?: string;
  readonly outputRef?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PersonalScheduleRecord {
  readonly id: string;
  readonly name: string;
  readonly prompt: string;
  readonly projectId?: string;
  readonly scheduleJson: string;
  readonly autoArchiveNoop: boolean;
  readonly enabled: boolean;
  readonly lastRunAt?: string;
  readonly nextRunAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PersonalScheduleView {
  readonly id: string;
  readonly name: string;
  readonly prompt: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly expression: string;
  readonly valid: boolean;
  readonly autoArchiveNoop: boolean;
  readonly enabled: boolean;
  readonly lastRunAt?: string;
  readonly nextRunAt?: string;
  readonly lastRunStatus: PersonalScheduleRunStatus;
  readonly lastTaskId?: string;
  readonly lastResultSummary?: string;
  readonly sourceSessionId?: string;
  readonly sourceSessionTitle?: string;
  readonly recentRuns?: readonly PersonalScheduleRunRecord[];
  readonly running: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PersonalLinkRecord {
  readonly fromId: string;
  readonly toId: string;
  readonly relation: string;
  readonly createdAt: string;
}

export interface PersonalActiveTaskSummary {
  readonly id: string;
  readonly title: string;
  readonly kind: PersonalTaskKind;
  readonly status: PersonalTaskStatus;
  readonly projectId?: string;
  readonly outputRef?: string;
  readonly workerSessionId: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly resultSummary?: string;
  readonly pendingInputCount?: number;
}

export interface PersonalTaskSessionView {
  readonly instanceId: string;
  readonly sequence: number;
  readonly task: {
    readonly id: string;
    readonly shortId: string;
    readonly title: string;
    readonly goal: string;
    readonly kind: PersonalTaskKind;
    readonly status: PersonalTaskStatus;
    readonly isolationMode: PersonalIsolationMode;
    readonly projectId?: string;
    readonly workspaceRoot: string;
    readonly worktreePath?: string;
    readonly worktreeBranch?: string;
    readonly workerSessionId: string;
    readonly outputRef?: string;
    readonly resultSummary?: string;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly lastActivityAt: string;
  };
  readonly busy: boolean;
  readonly phase: ChatState["phase"];
  readonly status: string;
  readonly modelId?: string;
  readonly modelActivity?: ModelActivity;
  readonly activeRunStartedAt?: number;
  readonly messages: readonly ChatMessage[];
  readonly pendingInputCount?: number;
  readonly archived: boolean;
  readonly error?: string;
}

export type PersonalConnectorType = "github" | "notion" | "linear" | "webhook" | "mcp_http";
export type PersonalConnectorStatus = "connected" | "disconnected" | "error";

export interface PersonalConnectorRecord {
  readonly id: string;
  readonly type: PersonalConnectorType;
  readonly name: string;
  readonly enabled: boolean;
  readonly config: Readonly<Record<string, string>>;
  readonly status: PersonalConnectorStatus;
  readonly statusMessage?: string;
  readonly lastCheckedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PersonalConnectorView {
  readonly id: string;
  readonly type: PersonalConnectorType;
  readonly name: string;
  readonly enabled: boolean;
  readonly config: Readonly<Record<string, string>>;
  readonly hasSecret: boolean;
  readonly maskedSecret?: string;
  readonly status: PersonalConnectorStatus;
  readonly statusMessage?: string;
  readonly lastCheckedAt?: string;
  readonly discoveredTools?: readonly { readonly name: string; readonly description?: string }[];
}

export interface ConnectorCatalogItem {
  readonly type: PersonalConnectorType;
  readonly defaultName: string;
  readonly secretRequired: boolean;
  readonly configFields: readonly ("baseUrl" | "channel" | "owner")[];
  readonly operations: readonly string[];
}

export interface AlfiMessage extends ChatMessage {
  readonly createdAt?: string;
}

export interface PersonalMergeRecoveryView {
  readonly taskId: string;
  readonly title: string;
  readonly phase: "prepared" | "merged" | "cleaned";
  readonly repoRoot: string;
  readonly targetRef: string;
  readonly targetHead: string;
  readonly sourceHead: string;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly summary?: string;
  readonly busy: boolean;
}

export interface AlfiStateView {
  readonly instanceId: string;
  readonly sequence: number;
  readonly sessionId: string;
  readonly projectId: string;
  readonly modelId: string;
  readonly workerModelId?: string;
  readonly busy: boolean;
  readonly thinking: boolean;
  readonly canSend: boolean;
  readonly pendingInputCount: number;
  readonly activityHint?: string;
  readonly messages: readonly AlfiMessage[];
  readonly pendingConfirms: readonly PersonalPendingConfirm[];
  readonly activeTasks: readonly PersonalActiveTaskSummary[];
  readonly recentTasks?: readonly PersonalActiveTaskSummary[];
  readonly mergeRecoveries?: readonly PersonalMergeRecoveryView[];
  readonly connectors: readonly PersonalConnectorView[];
  readonly schedules: readonly PersonalScheduleView[];
  readonly error?: string;
}
