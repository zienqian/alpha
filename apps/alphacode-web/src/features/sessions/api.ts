import type { Translate } from "@/i18n/instance";
import type { Notice, LocalResult } from "@/i18n/presentation";

// Browser-owned projections of server/protocol.ts and chat/contracts.ts.
// Keep this module free of CLI, runtime and Bun imports.
export type PermissionMode = "ask" | "auto" | "full";
export type PermissionModeSource = "global" | "local";
export type PermissionModeTarget = PermissionMode | "global";
export type InteractionMode = "default" | "plan";
export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface PendingSessionSettings {
  modelId?: string;
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
  interactionMode?: InteractionMode;
  permissionMode?: PermissionMode;
}

export type PlanItemStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface PlanItem {
  id: string;
  step: string;
  status: PlanItemStatus;
}

export interface SessionPlan {
  explanation?: string;
  items: readonly PlanItem[];
  updatedAt: string;
}

export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  turns: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  cacheSavingsUsd?: number;
  pricingSource?: "builtin" | "custom";
}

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
  tokens?: { system: number; tools: number; summary?: number; messages: number; total: number };
  inputBudget?: number;
  maxOutputTokens?: number;
  automatic?: boolean;
  compaction?: { status: 'start' | 'end' | 'skip' | 'failed'; reason?: string; before?: number; after?: number };
  microcompaction?: { prunedCount: number; savedTokens: number; before?: number; after?: number };
}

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

export interface SessionWorktreeResponse {
  readonly worktree: SessionWorktree;
  readonly status: SessionWorktreeStatus;
}

export interface MergeSessionWorktreeResponse extends SessionWorktreeResponse {
  readonly result: MergeSessionWorktreeResult;
  readonly view: SessionView;
}

export interface CleanupSessionWorktreeResponse extends SessionWorktreeResponse {
  readonly view: SessionView;
}

export type SessionLoopKind = "wakeup" | "cron";
export type SessionLoopStatus = "scheduled" | "queued" | "running" | "paused";

export interface SessionLoopView {
  readonly id: string;
  readonly kind: SessionLoopKind;
  readonly status: SessionLoopStatus;
  readonly prompt: string;
  readonly reason?: string;
  readonly expression?: string;
  readonly delaySeconds?: number;
  readonly timerCondition?: string;
  readonly exactTiming?: boolean;
  readonly checkCommand?: string;
  readonly useLoopFile?: boolean;
  readonly runCount: number;
  readonly maxRuns?: number;
  readonly consecutiveFailures: number;
  readonly createdAt: number;
  readonly nextFireAt: number;
  readonly expiresAt: number;
  readonly lastRunAt?: number;
}

export interface SessionBackgroundTaskView {
  readonly taskId: string;
  readonly kind?: "command" | "monitor";
  readonly command: string;
  readonly label?: string;
  readonly cwd: string;
  readonly status: "running" | "completed" | "failed" | "killed" | "timed_out";
  readonly isDaemon: boolean;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly expiresAt?: number;
  readonly exitCode?: number | null;
  readonly outputPath?: string;
  readonly notificationTimeoutSeconds?: number;
  readonly eventCount?: number;
  readonly maxEvents?: number;
}

export interface BackgroundTaskOutputSnapshot {
  readonly taskId: string;
  readonly command: string;
  readonly cwd: string;
  readonly label?: string;
  readonly status: SessionBackgroundTaskView["status"];
  readonly isDaemon: boolean;
  readonly exitCode?: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly outputPath?: string;
}

export type ChatMessageTriggerStatus =
  | "completed"
  | "failed"
  | "killed"
  | "timed_out"
  | "running"
  | "stopped"
  | "exited"
  | "event";

export interface ChatMessageTrigger {
  readonly kind: "background_task" | "monitor" | "loop" | "subagent" | "swarm";
  readonly sourceIds: readonly string[];
  readonly label: string;
  readonly runNumber?: number;
  readonly title?: string;
  readonly status?: ChatMessageTriggerStatus;
  readonly exitCode?: number | null;
  readonly elapsed?: string;
  readonly detail?: string;
  readonly count?: number;
}

export interface SessionInfo {
  worktree?: SessionWorktree;
  defaultContext?: ContextUsage;
  id: string;
  projectId: string;
  workspaceRoot: string;
  title: string;
  titleStatus?: "pending" | "ready";
  createdAt?: string;
  updatedAt: string;
  awaitingWakeup?: boolean;
  hasRunningDaemon?: boolean;
  status: string;
}

export interface ProjectInfo {
  projectId: string;
  workspaceRoot: string;
  isDefaultWorkspace?: boolean;
  name?: string;
  defaultContext?: ContextUsage;
}

export interface DirectoryEntry {
  readonly name: string;
  readonly path: string;
  readonly isGitRepo?: boolean;
}

export type DirectoryQuickRootKind = "home" | "desktop" | "documents" | "downloads" | "drive" | "root";

export interface DirectoryQuickRoot {
  readonly kind: DirectoryQuickRootKind;
  readonly label: string;
  readonly path: string;
}

export interface DirectoryListing {
  readonly path: string;
  readonly parent: string | null;
  readonly home: string;
  readonly separator: "/" | "\\";
  readonly roots: readonly DirectoryQuickRoot[];
  readonly entries: readonly DirectoryEntry[];
  readonly truncated: boolean;
}

export type ToolEditMatchStrategy = "exact" | "crlf" | "line-trimmed" | "indent-flexible" | "mixed";

export interface ToolDiffLine {
  kind: "add" | "remove" | "context";
  text: string;
}

export interface ToolDiffPreview {
  lines: readonly ToolDiffLine[];
  added: number;
  removed: number;
  truncated?: boolean;
  edits?: number;
  matchStrategy?: ToolEditMatchStrategy;
}

export interface ToolSubagentSummary {
  profile: "explore" | "general";
  status?: string;
  currentTool?: string;
  modelCalls: number;
  toolCalls: number;
  filesChanged?: number;
  durationMs?: number;
  totalTokens?: number;
}

export interface ToolHtmlPreview {
  artifactRef: string;
  title: string;
  height?: number;
  sourcePath?: string;
}

export interface ToolRecord {
  name: string;
  description: string;
  descriptionSource?: "model" | "fallback";
  target?: string;
  summaryCode?: string;
  outputLines?: string[];
  errorCode?: string;
  status: string;
  command?: string;
  cwd?: string;
  path?: string;
  output?: string;
  error?: string;
  exitCode?: number;
  omittedLines?: number;
  truncated?: boolean;
  outputIncomplete?: boolean;
  diff?: ToolDiffPreview;
  subagent?: ToolSubagentSummary;
  preview?: ToolHtmlPreview;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  sha256?: string;
  url?: string;
}

export interface HistoryMessage {
  sourceId?: string;
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  attachments?: readonly ChatAttachment[];
  trigger?: ChatMessageTrigger;
  note?: string;
  noteCode?: string;
  noteParams?: Record<string, string | number>;
  localResult?: LocalResult;
  streaming?: boolean;
  tool?: ToolRecord;
  turnDurationMs?: number;
  turnCompletedAt?: number;
  completion?: { durationMs: number; completedAt: number; status: string };
}

export interface SessionView {
  instanceId: string;
  sequence: number;
  session: SessionInfo;
  modelId: string;
  requestId?: string;
  approvalId?: string;
  state: {
    modelActivity?: ModelActivity;
    activeRunStartedAt?: number;
    contextUsage?: ContextUsage;
    messages: readonly HistoryMessage[];
    busy: boolean;
    status: string;
    canSend: boolean;
    canQueue?: boolean;
    queuedRequests?: readonly { requestId: string; input: string; attachments?: readonly ChatAttachment[]; steering?: boolean }[];
    canSteer?: boolean;
    closing: boolean;
    settingsSaving: boolean;
    phase: string;
    permissionMode: PermissionMode;
    permissionModeSource?: PermissionModeSource;
    interactionMode?: InteractionMode;
    reasoningEffort?: ReasoningEffort;
    providerId?: string;
    pendingSettings?: PendingSessionSettings;
    sessionUsage?: SessionUsage;
    plan?: SessionPlan;
    approval?: {
      name: string;
      suggestedRule?: string;
      preview: { type: "command"; shell: string; cwd: string; command: string } | { type: "tool" };
    };
    error?: string;
    notice?: Notice;
    lastRunStatus?: string;
    backgroundTasks?: readonly SessionBackgroundTaskView[];
    loops?: readonly SessionLoopView[];
    awaitingWakeup?: boolean;
  };
}

export class SessionApiError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

async function requestJson<T>(path: string, signal: AbortSignal, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const response = await fetch(path, {
    method,
    signal, credentials: "omit", redirect: "error", cache: "no-store",
    headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { code?: string };
    throw new SessionApiError(response.status, body.code ?? `HTTP_${response.status}`);
  }
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new SessionApiError(response.status, "API_UNAVAILABLE");
  }
  return await response.json() as T;
}

export async function listSessions(signal: AbortSignal) {
  const result = await requestJson<{ sessions: SessionInfo[] }>("/api/sessions", signal);
  return result.sessions;
}

export async function listProjects(signal: AbortSignal) {
  return (await requestJson<{ projects: ProjectInfo[] }>("/api/projects", signal)).projects;
}

export async function createProject(name: string, workspaceRoot: string, sourceProjectId?: string) {
  return (await requestJson<{ project: ProjectInfo }>("/api/projects", AbortSignal.timeout(15_000), { name, workspaceRoot, sourceProjectId })).project;
}

export const deleteProject = (id: string) =>
  requestJson<{ ok: true }>(`/api/projects/${encodeURIComponent(id)}`, AbortSignal.timeout(15_000), undefined, "DELETE");

export function listDirectories(
  options: { readonly path?: string; readonly showHidden?: boolean } = {},
  signal: AbortSignal = AbortSignal.timeout(15_000),
) {
  const params = new URLSearchParams();
  if (options.path) params.set("path", options.path);
  if (options.showHidden) params.set("showHidden", "1");
  const query = params.toString();
  return requestJson<DirectoryListing>(`/api/filesystem/directories${query ? `?${query}` : ""}`, signal);
}

export function getSession(id: string, signal: AbortSignal) {
  return requestJson<SessionView>(sessionPath(id), signal);
}

export interface SessionSearchResult {
  session: SessionInfo;
  snippets: { messageId: string; role: HistoryMessage["role"]; text: string }[];
  matchCount: number;
}

export async function searchSessions(query: string, signal: AbortSignal) {
  const result = await requestJson<{ results: SessionSearchResult[] }>(`/api/sessions/search?q=${encodeURIComponent(query)}`, signal);
  return result.results;
}

export const sessionPath = (id: string) => `/api/sessions/${encodeURIComponent(id)}`;
export const renameSession = (id: string, title: string) =>
  requestJson<{ session: SessionInfo }>(sessionPath(id), AbortSignal.timeout(15_000), { title }, "PATCH");
export const deleteSession = (id: string) =>
  requestJson<{ ok: true }>(sessionPath(id), AbortSignal.timeout(15_000), undefined, "DELETE");
export interface RequestReceipt { requestId: string; status: "accepted" | "settled" | "interrupted"; view?: SessionView }
export type QueueAction = { requestId: string } & (
  | { action: "edit"; input: string; expectedInput: string }
  | { action: "move"; beforeRequestId: string | null }
  | { action: "steer" }
);
export const updateQueue = (id: string, action: QueueAction) =>
  requestJson<SessionView>(`${sessionPath(id)}/queue`, AbortSignal.timeout(15_000), action);
export const createSession = (
  projectId?: string,
  options?: {
    readonly worktree?: boolean | { readonly name?: string };
    readonly requestId?: string;
    readonly modelId?: string;
    readonly providerId?: string;
    readonly permissionMode?: PermissionMode;
    readonly interactionMode?: InteractionMode;
    readonly reasoningEffort?: ReasoningEffort;
    readonly title?: string;
  },
) =>
  requestJson<SessionView>("/api/sessions", AbortSignal.timeout(30_000), {
    projectId,
    ...(options?.requestId ? { requestId: options.requestId } : {}),
    ...(options?.worktree !== undefined ? { worktree: options.worktree } : {}),
    ...(options?.modelId ? { modelId: options.modelId } : {}),
    ...(options?.providerId ? { providerId: options.providerId } : {}),
    ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
    ...(options?.interactionMode ? { interactionMode: options.interactionMode } : {}),
    ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(options?.title ? { title: options.title } : {}),
  });
export interface SessionCreationReceipt {
  requestId: string;
  projectId: string;
  sessionId: string;
  createdAt: string;
  status: "pending" | "ready" | "deleted";
}
export type SessionCreationBlockReason = "repository_unavailable" | "repository_mismatch"
  | "path_unavailable" | "path_mismatch" | "registration_missing" | "locked" | "detached"
  | "prunable" | "branch_mismatch" | "git_check_failed" | "checkout_mismatch"
  | "repository_metadata_mismatch" | "history_mismatch" | "missing_evidence" | "project_missing";
export interface SessionCreationDiagnostic extends SessionCreationReceipt {
  worktree?: SessionWorktree;
  recovery:
    | { state: "available"; reason: "verified" }
    | { state: "blocked"; reason: SessionCreationBlockReason }
    | { state: "busy"; reason: "operation_in_progress" }
    | { state: "ready"; reason: "creation_complete" }
    | { state: "deleted"; reason: "creation_deleted" };
}
export interface SessionCreationPage { creations: SessionCreationReceipt[]; nextCursor: string | null }
export const listSessionCreations = (signal: AbortSignal, after?: string) =>
  requestJson<SessionCreationPage>(`/api/session-creations?${new URLSearchParams({ limit: "25", ...(after ? { after } : {}) })}`, signal);
export const diagnoseSessionCreation = (id: string, signal: AbortSignal) =>
  requestJson<SessionCreationDiagnostic>(`/api/session-creations/${encodeURIComponent(id)}`, signal);
export const recoverSessionCreation = (id: string) =>
  requestJson<SessionView>(`/api/session-creations/${encodeURIComponent(id)}/recover`, AbortSignal.timeout(30_000), {});

export const getSessionWorktree = (id: string, signal: AbortSignal = AbortSignal.timeout(15_000)) =>
  requestJson<SessionWorktreeResponse>(`${sessionPath(id)}/worktree`, signal);
export const mergeSessionWorktree = (id: string, options?: { readonly commitMessage?: string; readonly cleanup?: boolean }) =>
  requestJson<MergeSessionWorktreeResponse>(`${sessionPath(id)}/worktree/merge`, AbortSignal.timeout(30_000), options ?? {});
export const cleanupSessionWorktree = (id: string, options?: { readonly deleteBranch?: boolean }) =>
  requestJson<CleanupSessionWorktreeResponse>(`${sessionPath(id)}/worktree/cleanup`, AbortSignal.timeout(30_000), options ?? {});

export const getBackgroundTaskOutput = (sessionId: string, taskId: string, fromStart = true, signal: AbortSignal = AbortSignal.timeout(15_000)) =>
  requestJson<BackgroundTaskOutputSnapshot>(`${sessionPath(sessionId)}/background-tasks/${encodeURIComponent(taskId)}/output?fromStart=${fromStart ? "true" : "false"}`, signal);
export const stopBackgroundTask = (sessionId: string, taskId: string) =>
  requestJson<SessionView>(`${sessionPath(sessionId)}/background-tasks/${encodeURIComponent(taskId)}/stop`, AbortSignal.timeout(15_000), {});
export const pauseSessionLoop = (sessionId: string, loopId: string) =>
  requestJson<SessionView>(`${sessionPath(sessionId)}/loops/${encodeURIComponent(loopId)}/pause`, AbortSignal.timeout(15_000), {});
export const resumeSessionLoop = (sessionId: string, loopId: string) =>
  requestJson<SessionView>(`${sessionPath(sessionId)}/loops/${encodeURIComponent(loopId)}/resume`, AbortSignal.timeout(15_000), {});
export const cancelSessionLoop = (sessionId: string, loopId: string) =>
  requestJson<SessionView>(`${sessionPath(sessionId)}/loops/${encodeURIComponent(loopId)}`, AbortSignal.timeout(15_000), undefined, "DELETE");
export const cancelAllSessionLoops = (sessionId: string) =>
  requestJson<SessionView>(`${sessionPath(sessionId)}/loops`, AbortSignal.timeout(15_000), undefined, "DELETE");

export type SessionExportFormat = "markdown" | "json";

export interface SessionExportOptions {
  readonly format: SessionExportFormat;
  readonly includeTools: boolean;
  readonly includeToolOutputs: boolean;
  readonly redactSecrets: boolean;
}

export interface SessionExportPayload {
  readonly format: SessionExportFormat;
  readonly content: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly redactedCount: number;
  readonly userMessages: number;
  readonly assistantMessages: number;
  readonly toolCalls: number;
  readonly bytes: number;
}

export async function exportSession(
  id: string,
  options: SessionExportOptions,
  signal: AbortSignal = AbortSignal.timeout(30_000),
): Promise<SessionExportPayload> {
  const params = new URLSearchParams({
    format: options.format,
    includeTools: String(options.includeTools),
    includeToolOutputs: String(options.includeToolOutputs),
    redactSecrets: String(options.redactSecrets),
  });
  const response = await fetch(`${sessionPath(id)}/export?${params.toString()}`, {
    method: "GET",
    signal,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    headers: { Accept: options.format === "json" ? "application/json" : "text/markdown, text/plain" },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { code?: string };
    throw new SessionApiError(response.status, body.code ?? `HTTP_${response.status}`);
  }
  const content = await response.text();
  const parseHeaderInt = (name: string) => {
    const raw = response.headers.get(name);
    const parsed = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  };
  const fallbackExt = options.format === "json" ? "json" : "md";
  return {
    format: options.format,
    content,
    filename: response.headers.get("x-export-filename") || `session.${fallbackExt}`,
    mimeType: response.headers.get("content-type") || (options.format === "json" ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8"),
    redactedCount: parseHeaderInt("x-export-redacted"),
    userMessages: parseHeaderInt("x-export-user-messages"),
    assistantMessages: parseHeaderInt("x-export-assistant-messages"),
    toolCalls: parseHeaderInt("x-export-tool-calls"),
    bytes: new TextEncoder().encode(content).byteLength,
  };
}


export async function uploadSessionFiles(id: string, files: readonly File[], signal: AbortSignal = AbortSignal.timeout(60_000)): Promise<ChatAttachment[]> {
  const form = new FormData();
  for (const file of files) form.append("files", file, file.name);
  const response = await fetch(`${sessionPath(id)}/uploads`, {
    method: "POST",
    signal,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    headers: { Accept: "application/json" },
    body: form,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { code?: string };
    throw new SessionApiError(response.status, body.code ?? `HTTP_${response.status}`);
  }
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new SessionApiError(response.status, "API_UNAVAILABLE");
  }
  const result = await response.json() as { attachments?: ChatAttachment[] };
  return result.attachments ?? [];
}
export const sendRequest = (id: string, requestId: string, input: string, attachmentIds?: readonly string[]) =>
  requestJson<RequestReceipt>(`${sessionPath(id)}/requests`, AbortSignal.timeout(15_000),
    attachmentIds?.length ? { requestId, input, attachmentIds } : { requestId, input });
export const cancelRequest = (id: string, requestId: string, queuedOnly?: boolean) =>
  requestJson(`${sessionPath(id)}/cancel`, AbortSignal.timeout(15_000), { requestId, ...(queuedOnly ? { queuedOnly } : {}) });
export interface ApprovalAnswerOptions {
  readonly scope?: "once" | "session" | "always";
  readonly rule?: string;
}
export const answerApproval = (
  id: string,
  requestId: string,
  approvalId: string,
  allow: boolean,
  options?: ApprovalAnswerOptions,
) => requestJson(`${sessionPath(id)}/approval`, AbortSignal.timeout(15_000), {
  requestId,
  approvalId,
  allow,
  ...(options?.scope ? { scope: options.scope } : {}),
  ...(options?.rule ? { rule: options.rule } : {}),
});
export const setPermissionMode = (id: string, mode: PermissionModeTarget) =>
  requestJson<SessionView>(`${sessionPath(id)}/permission`, AbortSignal.timeout(15_000), { mode });
export const setSessionModel = (id: string, modelId: string, providerId?: string) =>
  requestJson<SessionView>(`${sessionPath(id)}/model`, AbortSignal.timeout(15_000), {
    modelId,
    ...(providerId !== undefined ? { providerId } : {}),
  });
export const setSessionReasoning = (id: string, effort: ReasoningEffort) =>
  requestJson<SessionView>(`${sessionPath(id)}/reasoning`, AbortSignal.timeout(15_000), { effort });
export const setSessionInteractionMode = (id: string, mode: InteractionMode) =>
  requestJson<SessionView>(`${sessionPath(id)}/interaction-mode`, AbortSignal.timeout(15_000), { mode });
export interface ForkSessionOptions {
  readonly title?: string;
  readonly upToUserMessageId?: string;
  readonly turnCount?: number;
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

export interface RewindSessionOptions {
  readonly beforeUserMessageId?: string;
  readonly turnIndex?: number;
  readonly mode?: RewindMode;
}

export interface RewindSessionResult {
  readonly view: SessionView;
  readonly rewoundPrompt: string;
  readonly mode?: RewindMode;
  readonly fileRestore?: FileRestoreResult;
}

export const getSessionCheckpoints = (
  id: string,
  options?: { readonly beforeUserMessageId?: string; readonly turnIndex?: number },
  signal: AbortSignal = AbortSignal.timeout(15_000),
) => {
  const params = new URLSearchParams();
  if (options?.beforeUserMessageId) params.set("beforeUserMessageId", options.beforeUserMessageId);
  if (options?.turnIndex !== undefined) params.set("turnIndex", String(options.turnIndex));
  const query = params.toString();
  return requestJson<SessionCheckpointsSummary>(`${sessionPath(id)}/checkpoints${query ? `?${query}` : ""}`, signal);
};

export const forkSession = (id: string, options?: ForkSessionOptions) =>
  requestJson<SessionView>(`${sessionPath(id)}/fork`, AbortSignal.timeout(30_000), options ?? {});
export const rewindSession = (id: string, options: RewindSessionOptions) =>
  requestJson<RewindSessionResult>(`${sessionPath(id)}/rewind`, AbortSignal.timeout(30_000), options);

export function worktreeErrorMessage(t: Translate, error: unknown): string {
  if (error instanceof SessionApiError) {
    if (error.code === "NOT_A_GIT_REPO") return t("sessions:worktree.errors.notGitRepo");
    if (error.code === "WORKTREE_NO_COMMITS") return t("sessions:worktree.errors.noCommits");
    if (error.code === "INVALID_WORKTREE_NAME") return t("sessions:worktree.errors.invalidName");
    if (error.code === "WORKTREE_BRANCH_EXISTS") return t("sessions:worktree.errors.branchExists");
    if (error.code === "WORKTREE_NOT_FOUND") return t("sessions:worktree.errors.notFound");
    if (error.code === "WORKTREE_TARGET_DIRTY") return t("sessions:worktree.errors.targetDirty");
    if (error.code === "WORKTREE_MERGE_CONFLICT") return t("sessions:worktree.errors.mergeConflict");
    if (error.code === "SESSION_BUSY") return t("errors:busy");
  }
  return actionErrorMessage(t, error);
}

export function actionErrorMessage(t: Translate, error: unknown) {
  if (error instanceof SessionApiError) {
    if (error.code === "MODEL_REQUIRED") return t("workspace:modelRequired");
    if (error.code === "SESSION_CREATE_CONFLICT") return t("errors:createConflict");
    if (error.code === "SESSION_CREATE_DELETED") return t("errors:createDeleted");
    if (error.code === "SESSION_CREATE_INTERRUPTED") return t("errors:createInterrupted");
    if (error.code === "SESSION_BUSY") return t("errors:busy");
    if (error.code === "QUEUE_CONFLICT") return t("errors:queueConflict");
    if (error.code === "STALE_APPROVAL" || error.code === "STALE_REQUEST") return t("errors:stale");
    if (error.code === "UPLOAD_TOO_LARGE" || error.code === "UPLOAD_QUOTA_EXCEEDED") return t("errors:uploadTooLarge");
    if (error.code === "TOO_MANY_ATTACHMENTS") return t("errors:tooManyAttachments");
    if (error.code === "ATTACHMENT_NOT_FOUND" || error.code === "INVALID_ATTACHMENT" || error.code === "UPLOAD_FILE_REQUIRED") return t("errors:uploadFailed");
    if (error.status === 403) return t("errors:access");
    if (error.status === 413 || error.code === "INVALID_INPUT") return t("errors:input");
    if (error.code === "SESSION_NOT_FOUND" || error.code === "PROJECT_NOT_FOUND") return t("errors:missing");
    if (error.status < 500) return t("errors:operation", { code: error.code });
  }
  return t("errors:uncertain");
}

export function sessionErrorMessage(t: Translate, error: Error | null, resource: "list" | "history") {
  if (error instanceof SessionApiError && error.code === "SESSION_NOT_FOUND") return t("errors:sessionNotFound");
  if (error instanceof SessionApiError && error.status === 403) return t("errors:access");
  return resource === "list"
    ? t("errors:list")
    : t("errors:history");
}
