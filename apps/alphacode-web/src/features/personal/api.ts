import { SessionApiError, type HistoryMessage, type ModelActivity } from "@/features/sessions/api";
import { subscribeSnapshots } from "@/features/sessions/stream";
import type { ConnectionStatus } from "@/features/sessions/application/session-gateway";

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

export interface PersonalActiveTaskSummary {
  readonly id: string;
  readonly title: string;
  readonly kind: "personal_doc" | "research" | "coding";
  readonly status: string;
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
    readonly kind: "personal_doc" | "research" | "coding";
    readonly status: string;
    readonly isolationMode: "personal_workspace" | "shared_readonly" | "git_worktree";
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
  readonly phase: "idle" | "thinking" | "queued" | "running" | "saving" | "stopping";
  readonly status: string;
  readonly modelId?: string;
  readonly modelActivity?: ModelActivity;
  readonly activeRunStartedAt?: number;
  readonly messages: readonly HistoryMessage[];
  readonly pendingInputCount?: number;
  readonly archived: boolean;
  readonly error?: string;
}

export type PersonalConnectorType = "github" | "notion" | "linear" | "webhook" | "mcp_http";
export type PersonalConnectorStatus = "connected" | "disconnected" | "error";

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

export type PersonalScheduleRunStatus = "idle" | "running" | "completed" | "noop" | "failed";

export interface PersonalScheduleRunRecord {
  readonly taskId: string;
  readonly status: PersonalScheduleRunStatus;
  readonly summary?: string;
  readonly outputRef?: string;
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

export interface SchedulesSnapshot {
  readonly schedules: PersonalScheduleView[];
  readonly projects: PersonalScheduleProjectOption[];
}

export interface PersonalScheduleProjectOption {
  readonly id: string;
  readonly name: string;
}

export interface AlfiMessage extends HistoryMessage {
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
  readonly thinking?: boolean;
  readonly canSend: boolean;
  readonly pendingInputCount?: number;
  readonly activityHint?: string;
  readonly messages: readonly AlfiMessage[];
  readonly pendingConfirms: readonly PersonalPendingConfirm[];
  readonly activeTasks: readonly PersonalActiveTaskSummary[];
  readonly recentTasks?: readonly PersonalActiveTaskSummary[];
  readonly mergeRecoveries?: readonly PersonalMergeRecoveryView[];
  readonly connectors?: readonly PersonalConnectorView[];
  readonly schedules?: readonly PersonalScheduleView[];
  readonly error?: string;
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    ...init,
    headers: {
      Accept: "application/json",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  const isJson = response.headers.get("content-type")?.includes("application/json");
  const payload = isJson ? await response.json().catch(() => ({})) as { code?: string } : {};
  if (!response.ok) {
    throw new SessionApiError(response.status, payload.code ?? `HTTP_${response.status}`);
  }
  if (!isJson) {
    throw new SessionApiError(response.status, "API_UNAVAILABLE");
  }
  return payload as T;
}

export function alfiDocumentURL(href: string): string {
  const query = new URLSearchParams({ path: href, mode: "open" });
  return `/api/personal/alfi/files?${query.toString()}`;
}

export function fetchAlfiState(): Promise<AlfiStateView> {
  return requestJson<AlfiStateView>("/api/personal/alfi");
}

export function sendAlfiMessage(
  input: string,
  requestId: string,
  options?: { readonly voiceMode?: boolean },
): Promise<{ requestId: string; status: "accepted" }> {
  return requestJson<{ requestId: string; status: "accepted" }>("/api/personal/alfi/messages", {
    method: "POST",
    body: JSON.stringify({
      input,
      requestId,
      ...(options?.voiceMode ? { voiceMode: true } : {}),
    }),
  });
}

export function confirmAlfiAction(taskId: string, confirmId: string, choice: string): Promise<AlfiStateView> {
  return requestJson<AlfiStateView>("/api/personal/alfi/confirm", {
    method: "POST",
    body: JSON.stringify({ taskId, confirmId, choice }),
  });
}

export function cancelAlfiRun(): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>("/api/personal/alfi/cancel", {
    method: "POST",
  });
}

export function reconcileAlfiMerge(taskId: string): Promise<{
  outcome: "completed" | "retry" | "unresolved" | "unchanged";
  state: AlfiStateView;
}> {
  return requestJson("/api/personal/alfi/merge-recovery", {
    method: "POST",
    body: JSON.stringify({ taskId }),
  });
}

export function fetchAlfiConnectors(): Promise<{ catalog: ConnectorCatalogItem[]; connectors: PersonalConnectorView[] }> {
  return requestJson<{ catalog: ConnectorCatalogItem[]; connectors: PersonalConnectorView[] }>("/api/personal/connectors");
}

export function saveAlfiConnector(input: {
  id?: string;
  type: PersonalConnectorType;
  name?: string;
  enabled?: boolean;
  config?: Record<string, string>;
  secret?: string;
}): Promise<{ connector: PersonalConnectorView }> {
  return requestJson<{ connector: PersonalConnectorView }>("/api/personal/connectors", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateAlfiConnector(
  id: string,
  patch: { name?: string; enabled?: boolean; config?: Record<string, string>; secret?: string | null },
): Promise<{ connector: PersonalConnectorView }> {
  return requestJson<{ connector: PersonalConnectorView }>(`/api/personal/connectors/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteAlfiConnector(id: string): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(`/api/personal/connectors/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function testAlfiConnector(id: string): Promise<{
  ok: boolean;
  status: PersonalConnectorStatus;
  message: string;
  connector: PersonalConnectorView;
}> {
  return requestJson(`/api/personal/connectors/${encodeURIComponent(id)}/test`, {
    method: "POST",
  });
}

export function fetchAlfiSchedules(): Promise<{
  schedules: PersonalScheduleView[];
  projects: PersonalScheduleProjectOption[];
}> {
  return requestJson("/api/personal/schedules");
}

export function createAlfiSchedule(input: {
  name: string;
  prompt: string;
  expression: string;
  projectId?: string;
  autoArchiveNoop?: boolean;
  enabled?: boolean;
  sourceSessionId?: string;
  sourceSessionTitle?: string;
}): Promise<{ schedule: PersonalScheduleView }> {
  return requestJson("/api/personal/schedules", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateAlfiSchedule(
  id: string,
  patch: {
    name?: string;
    prompt?: string;
    expression?: string;
    projectId?: string | null;
    autoArchiveNoop?: boolean;
    enabled?: boolean;
  },
): Promise<{ schedule: PersonalScheduleView }> {
  return requestJson(`/api/personal/schedules/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteAlfiSchedule(id: string): Promise<{ ok: true }> {
  return requestJson(`/api/personal/schedules/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function runAlfiScheduleNow(id: string): Promise<{
  ok: true;
  schedule?: PersonalScheduleView;
}> {
  return requestJson(`/api/personal/schedules/${encodeURIComponent(id)}/run`, {
    method: "POST",
  });
}

export function subscribeAlfiState(
  receive: (view: AlfiStateView) => void,
  signal: AbortSignal,
  onConnection?: (status: ConnectionStatus) => void,
): Promise<void> {
  return subscribeSnapshots<AlfiStateView>("/api/personal/alfi/events", receive, signal, onConnection);
}

export function fetchAlfiTaskSession(
  taskId: string,
  signal?: AbortSignal,
): Promise<PersonalTaskSessionView> {
  return requestJson<PersonalTaskSessionView>(
    `/api/personal/tasks/${encodeURIComponent(taskId)}/session`,
    signal ? { signal } : undefined,
  );
}

export function subscribeAlfiTaskSession(
  taskId: string,
  receive: (view: PersonalTaskSessionView) => void,
  signal: AbortSignal,
  onConnection?: (status: ConnectionStatus) => void,
): Promise<void> {
  return subscribeSnapshots<PersonalTaskSessionView>(
    `/api/personal/tasks/${encodeURIComponent(taskId)}/session/events`,
    receive,
    signal,
    onConnection,
  );
}

export function subscribeSchedules(
  receive: (snapshot: SchedulesSnapshot) => void,
  signal: AbortSignal,
  onConnection?: (status: ConnectionStatus) => void,
): Promise<void> {
  return subscribeSnapshots<SchedulesSnapshot>("/api/personal/schedules/events", receive, signal, onConnection);
}
