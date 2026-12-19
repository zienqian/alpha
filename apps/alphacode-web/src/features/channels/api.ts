import { subscribeSnapshots } from "@/features/sessions/stream";

export type ChannelKind = "public" | "private" | "dm";
export type ChannelAgentRuntime = "alphacode" | "claude-code" | "codex" | "opencode" | "external";
export type ChannelAgentPresence = "online" | "working" | "idle" | "error" | "offline";
export type ChannelAgentResetMode = "restart" | "session_reset" | "full_reset";
export type ChannelTaskStatus =
  | "backlog"
  | "todo"
  | "in_progress"
  | "in_review"
  | "blocked"
  | "done"
  | "cancelled";
export type ChannelTaskPriority = "urgent" | "P1" | "P2" | "P3" | "none";
export type ChannelActionCardKind =
  | "agent:create"
  | "channel:create"
  | "channel:add_member"
  | "question:ask"
  | "approval:tool";
export type ChannelActionCardStatus = "pending" | "committed" | "dismissed";

export interface DetectedChannelRuntime {
  readonly id: ChannelAgentRuntime;
  readonly label: string;
  readonly description: string;
  readonly available: boolean;
  readonly isDefault?: boolean;
  readonly advanced?: boolean;
  readonly binaryPath?: string;
  readonly installHint?: string;
}

export type ChannelAgentReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type ChannelAgentPermissionMode = "ask" | "auto" | "full";

export interface ChannelAgentRecord {
  readonly id: string;
  readonly handle: string;
  readonly displayName: string;
  readonly description: string;
  readonly runtime: ChannelAgentRuntime;
  readonly model?: string;
  readonly providerId?: string;
  readonly reasoningEffort?: ChannelAgentReasoningEffort;
  readonly permissionMode?: ChannelAgentPermissionMode;
  readonly isOnboarding?: boolean;
  readonly bridgeUrl?: string;
  readonly workspaceDir?: string;
  readonly capabilityScopes: readonly string[];
  readonly presence: ChannelAgentPresence;
  readonly statusText?: string;
  readonly dmChannelId: string;
  readonly lastSeenAt: string;
  readonly createdAt: string;
}

export interface ChannelRecord {
  readonly id: string;
  readonly kind: ChannelKind;
  readonly slug: string;
  readonly title: string;
  readonly topic?: string;
  readonly defaultProjectId?: string;
  readonly dmAgentId?: string;
  readonly pinnedArtifactId?: string;
  readonly archived: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChannelSummaryView {
  readonly id: string;
  readonly kind: ChannelKind;
  readonly slug: string;
  readonly title: string;
  readonly topic?: string;
  readonly dmAgentId?: string;
  readonly defaultProjectId?: string;
  readonly unreadCount: number;
  readonly mentionCount: number;
  readonly latestSeq: number;
  readonly updatedAt: string;
}

export interface ChannelActionCardRecord {
  readonly id: string;
  readonly kind: ChannelActionCardKind;
  readonly channelId: string;
  readonly threadRootId?: string;
  readonly messageId: string;
  readonly preparedByAgentId: string;
  readonly status: ChannelActionCardStatus;
  readonly title: string;
  readonly summary?: string;
  readonly payload: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly committedBy?: string;
  readonly committedAt?: string;
  readonly createdAt: string;
}

export interface ChannelTaskRecord {
  readonly id: string;
  readonly key: string;
  readonly channelId: string;
  readonly threadRootId?: string;
  readonly sourceMessageId?: string;
  readonly title: string;
  readonly description?: string;
  readonly status: ChannelTaskStatus;
  readonly priority: ChannelTaskPriority;
  readonly position?: number;
  readonly assigneeAgentId?: string;
  readonly projectId?: string;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly ghPrNumber?: number;
  readonly ghPrUrl?: string;
  readonly ghPrState?: "open" | "merged" | "closed";
  readonly runSummary?: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChannelArtifactRecord {
  readonly id: string;
  readonly channelId: string;
  readonly taskId?: string;
  readonly title: string;
  readonly version: number;
  readonly content: string;
  readonly storagePath?: string;
  readonly isAnnouncement: boolean;
  readonly lastNote?: string;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface ChannelReminderRecord {
  readonly id: string;
  readonly agentId: string;
  readonly channelId: string;
  readonly threadRootId?: string;
  readonly taskId?: string;
  readonly fireAt: string;
  readonly note: string;
  readonly status: "scheduled" | "fired" | "cancelled";
  readonly createdAt: string;
}

export interface ChannelThreadReplyPreview {
  readonly id: string;
  readonly authorKind: "user" | "agent" | "system";
  readonly authorId: string;
  readonly authorName: string;
  readonly authorHandle?: string;
  readonly content: string;
  readonly createdAt: string;
}

export interface ChannelMessageReactionView {
  readonly emoji: string;
  readonly count: number;
  readonly actors: readonly string[];
  readonly reactedByUser: boolean;
}

export interface ChannelMessageView {
  readonly seq: number;
  readonly id: string;
  readonly channelId: string;
  readonly threadRootId?: string;
  readonly taskId?: string;
  readonly artifactId?: string;
  readonly actionCardId?: string;
  readonly authorKind: "user" | "agent" | "system";
  readonly authorId: string;
  readonly authorName: string;
  readonly authorHandle?: string;
  readonly authorRuntime?: ChannelAgentRuntime;
  readonly authorModel?: string;
  readonly authorLabel?: string;
  readonly content: string;
  readonly mentions: readonly string[];
  readonly readBy: readonly string[];
  readonly traceSummary?: string;
  readonly replyCount: number;
  readonly latestReplyAt?: string;
  readonly replyPreviews?: readonly ChannelThreadReplyPreview[];
  readonly reactions?: readonly ChannelMessageReactionView[];
  readonly task?: ChannelTaskRecord;
  readonly artifact?: ChannelArtifactRecord;
  readonly actionCard?: ChannelActionCardRecord;
  readonly createdAt: string;
}

export interface ChannelActivityItem {
  readonly id: string;
  readonly kind: "mention" | "thread_reply" | "task" | "reminder" | "action_card";
  readonly channelId: string;
  readonly channelTitle: string;
  readonly threadRootId?: string;
  readonly taskId?: string;
  readonly actorName: string;
  readonly summary: string;
  readonly createdAt: string;
}

export interface ChannelsStateView {
  readonly instanceId: string;
  readonly sequence: number;
  readonly channels: readonly ChannelSummaryView[];
  readonly dms: readonly ChannelSummaryView[];
  readonly agents: readonly ChannelAgentRecord[];
  readonly tasks: readonly ChannelTaskRecord[];
  readonly activity: readonly ChannelActivityItem[];
  readonly runtimes?: readonly DetectedChannelRuntime[];
  readonly unreadActivityCount: number;
}

export interface ChannelRoomView {
  readonly instanceId: string;
  readonly sequence: number;
  readonly channel: ChannelRecord;
  readonly members: readonly ChannelAgentRecord[];
  readonly messages: readonly ChannelMessageView[];
  readonly tasks: readonly ChannelTaskRecord[];
  readonly artifacts: readonly ChannelArtifactRecord[];
  readonly pinnedArtifact?: ChannelArtifactRecord;
  readonly workingAgents: readonly { readonly agentId: string; readonly handle: string; readonly displayName?: string; readonly statusText: string }[];
  readonly failedAgents?: readonly { readonly agentId: string; readonly handle: string; readonly displayName?: string; readonly errorText: string }[];
}

export interface ChannelThreadView {
  readonly channelId: string;
  readonly rootMessage: ChannelMessageView;
  readonly replies: readonly ChannelMessageView[];
  readonly following: boolean;
  readonly reminders: readonly ChannelReminderRecord[];
}

async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(path, {
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    ...init,
    headers: {
      Accept: "application/json",
      ...init?.headers,
    },
  });
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(text || `HTTP ${response.status}`);
  }
  return response.json() as Promise<T>;
}

export async function fetchChannelsState(): Promise<ChannelsStateView> {
  return readJson<ChannelsStateView>(await apiFetch("/api/channels/state"));
}

export async function fetchChannelRuntimes(refresh = false): Promise<readonly DetectedChannelRuntime[]> {
  const res = await readJson<{ readonly runtimes: readonly DetectedChannelRuntime[] }>(
    await apiFetch(`/api/channels/runtimes${refresh ? "?refresh=1" : ""}`),
  );
  return res.runtimes;
}

export function subscribeChannelsState(onUpdate: (state: ChannelsStateView) => void): () => void {
  const controller = new AbortController();
  void subscribeSnapshots<ChannelsStateView>("/api/channels/events", onUpdate, controller.signal).catch(() => undefined);
  return () => controller.abort();
}

export async function fetchChannelRoom(channelId: string): Promise<ChannelRoomView> {
  return readJson<ChannelRoomView>(await apiFetch(`/api/channels/rooms/${encodeURIComponent(channelId)}`));
}

export async function fetchChannelThread(channelId: string, threadRootId: string): Promise<ChannelThreadView> {
  return readJson<ChannelThreadView>(
    await apiFetch(`/api/channels/rooms/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(threadRootId)}`),
  );
}

export async function createChannelRoom(input: {
  readonly kind: "public" | "private";
  readonly title: string;
  readonly topic?: string;
  readonly memberAgentIds?: readonly string[];
}): Promise<{ readonly channel: ChannelRecord; readonly state: ChannelsStateView }> {
  return readJson(await apiFetch("/api/channels/rooms", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }));
}

export async function addChannelRoomMembers(
  channelId: string,
  agentIds: readonly string[],
): Promise<{ readonly members: readonly ChannelAgentRecord[]; readonly room?: ChannelRoomView; readonly state: ChannelsStateView }> {
  return readJson(await apiFetch(`/api/channels/rooms/${encodeURIComponent(channelId)}/members`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agentIds }),
  }));
}

export async function deleteChannelRoom(channelId: string): Promise<{ readonly ok: boolean; readonly state: ChannelsStateView }> {
  return readJson(await apiFetch(`/api/channels/rooms/${encodeURIComponent(channelId)}`, {
    method: "DELETE",
  }));
}

export async function sendChannelMessage(
  channelId: string,
  input: { readonly content: string; readonly threadRootId?: string; readonly taskId?: string },
): Promise<{ readonly room?: ChannelRoomView; readonly thread?: ChannelThreadView }> {
  return readJson(await apiFetch(`/api/channels/rooms/${encodeURIComponent(channelId)}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }));
}

export async function toggleMessageReaction(
  messageId: string,
  emoji: string,
): Promise<{ readonly ok: boolean; readonly added?: boolean; readonly room?: ChannelRoomView; readonly thread?: ChannelThreadView }> {
  return readJson(await apiFetch(`/api/channels/messages/${encodeURIComponent(messageId)}/reactions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ emoji }),
  }));
}

export async function retryChannelAgent(
  agentId: string,
  channelId: string,
  threadRootId?: string,
): Promise<{ readonly ok: boolean; readonly room?: ChannelRoomView; readonly state: ChannelsStateView }> {
  return readJson(await apiFetch(`/api/channels/agents/${encodeURIComponent(agentId)}/retry`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channelId, ...(threadRootId ? { threadRootId } : {}) }),
  }));
}

export async function toggleThreadFollow(threadRootId: string, following: boolean): Promise<void> {
  await readJson(await apiFetch(`/api/channels/threads/${encodeURIComponent(threadRootId)}/follow`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ following }),
  }));
}

export async function commitActionCard(
  cardId: string,
  overrides?: Record<string, unknown>,
): Promise<{
  readonly ok: boolean;
  readonly card?: ChannelActionCardRecord;
  readonly createdAgent?: ChannelAgentRecord;
  readonly createdChannel?: ChannelRecord;
  readonly room?: ChannelRoomView;
  readonly state: ChannelsStateView;
}> {
  return readJson(await apiFetch(`/api/channels/actions/${encodeURIComponent(cardId)}/commit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(overrides ?? {}),
  }));
}

export async function dismissActionCard(
  cardId: string,
): Promise<{
  readonly ok: boolean;
  readonly card: ChannelActionCardRecord;
  readonly room?: ChannelRoomView;
  readonly state: ChannelsStateView;
}> {
  return readJson(await apiFetch(`/api/channels/actions/${encodeURIComponent(cardId)}/dismiss`, {
    method: "POST",
  }));
}

export async function createKanbanTask(input: {
  readonly channelId: string;
  readonly title: string;
  readonly description?: string;
  readonly status?: ChannelTaskStatus;
  readonly priority?: ChannelTaskPriority;
  readonly assigneeAgentId?: string;
  readonly sourceMessageId?: string;
  readonly noStart?: boolean;
}): Promise<{ readonly task: ChannelTaskRecord; readonly state: ChannelsStateView }> {
  return readJson(await apiFetch("/api/channels/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }));
}

export async function updateKanbanTask(
  taskId: string,
  patch: {
    readonly status?: ChannelTaskStatus;
    readonly priority?: ChannelTaskPriority;
    readonly position?: number;
    readonly assigneeAgentId?: string | null;
    readonly title?: string;
    readonly description?: string;
    readonly noStart?: boolean;
  },
): Promise<{ readonly task: ChannelTaskRecord; readonly state: ChannelsStateView }> {
  return readJson(await apiFetch(`/api/channels/tasks/${encodeURIComponent(taskId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  }));
}

export async function moveKanbanTask(
  taskId: string,
  input: {
    readonly status?: ChannelTaskStatus;
    readonly assigneeAgentId?: string | null;
    readonly beforeId?: string | null;
    readonly afterId?: string | null;
    readonly position?: number;
    readonly noStart?: boolean;
  },
): Promise<{ readonly task: ChannelTaskRecord; readonly state: ChannelsStateView }> {
  return readJson(await apiFetch(`/api/channels/tasks/${encodeURIComponent(taskId)}/move`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }));
}

export async function deleteKanbanTask(
  taskId: string,
): Promise<{ readonly ok: boolean; readonly state: ChannelsStateView }> {
  return readJson(await apiFetch(`/api/channels/tasks/${encodeURIComponent(taskId)}`, {
    method: "DELETE",
  }));
}

export async function pushChannelArtifact(input: {
  readonly channelId: string;
  readonly title: string;
  readonly content: string;
  readonly note?: string;
  readonly isAnnouncement?: boolean;
}): Promise<{ readonly artifact: ChannelArtifactRecord; readonly room?: ChannelRoomView }> {
  return readJson(await apiFetch("/api/channels/artifacts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }));
}

export async function createOrConnectAgent(input: {
  readonly handle: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly runtime?: ChannelAgentRuntime;
  readonly model?: string;
  readonly providerId?: string;
  readonly reasoningEffort?: ChannelAgentReasoningEffort;
  readonly permissionMode?: ChannelAgentPermissionMode;
  readonly bridgeUrl?: string;
}): Promise<{ readonly agent: ChannelAgentRecord; readonly state: ChannelsStateView }> {
  return readJson(await apiFetch("/api/channels/agents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }));
}

export async function updateChannelAgent(
  agentId: string,
  patch: {
    readonly displayName?: string;
    readonly description?: string;
    readonly runtime?: ChannelAgentRuntime;
    readonly model?: string;
    readonly providerId?: string;
    readonly reasoningEffort?: ChannelAgentReasoningEffort;
    readonly permissionMode?: ChannelAgentPermissionMode;
    readonly bridgeUrl?: string;
  },
): Promise<{ readonly agent: ChannelAgentRecord; readonly state: ChannelsStateView }> {
  return readJson(await apiFetch(`/api/channels/agents/${encodeURIComponent(agentId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  }));
}

export async function deleteChannelAgent(
  agentId: string,
): Promise<{ readonly ok: boolean; readonly state: ChannelsStateView }> {
  return readJson(await apiFetch(`/api/channels/agents/${encodeURIComponent(agentId)}`, {
    method: "DELETE",
  }));
}

export async function resetChannelAgent(
  agentId: string,
  mode: ChannelAgentResetMode,
): Promise<{ readonly ok: boolean; readonly agent?: ChannelAgentRecord; readonly state: ChannelsStateView }> {
  return readJson(await apiFetch(`/api/channels/agents/${encodeURIComponent(agentId)}/reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode }),
  }));
}

export async function fetchAgentReminders(agentId: string): Promise<readonly ChannelReminderRecord[]> {
  const res = await readJson<{ readonly reminders: readonly ChannelReminderRecord[] }>(
    await apiFetch(`/api/channels/agents/${encodeURIComponent(agentId)}/reminders`),
  );
  return res.reminders;
}

export async function createChannelReminder(input: {
  readonly agentId: string;
  readonly channelId: string;
  readonly threadRootId?: string;
  readonly taskId?: string;
  readonly at: string;
  readonly note: string;
}): Promise<{ readonly reminder: ChannelReminderRecord }> {
  return readJson(await apiFetch("/api/channels/reminders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }));
}

export async function initTaskWorktree(
  taskId: string,
  projectId?: string,
): Promise<{ readonly ok: boolean; readonly task?: ChannelTaskRecord; readonly state?: ChannelsStateView; readonly error?: string }> {
  const res = await apiFetch(`/api/channels/tasks/${encodeURIComponent(taskId)}/worktree`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(projectId ? { projectId } : {}),
  });
  return res.json() as Promise<{ readonly ok: boolean; readonly task?: ChannelTaskRecord; readonly state?: ChannelsStateView; readonly error?: string }>;
}

export async function createTaskPr(
  taskId: string,
  body?: string,
): Promise<{
  readonly ok: boolean;
  readonly task?: ChannelTaskRecord;
  readonly state?: ChannelsStateView;
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly message: string;
}> {
  const res = await apiFetch(`/api/channels/tasks/${encodeURIComponent(taskId)}/pr`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ? { body } : {}),
  });
  return res.json() as Promise<{
    readonly ok: boolean;
    readonly task?: ChannelTaskRecord;
    readonly state?: ChannelsStateView;
    readonly prNumber?: number;
    readonly prUrl?: string;
    readonly message: string;
  }>;
}

export async function syncTaskPr(
  taskId: string,
): Promise<{
  readonly ok: boolean;
  readonly task?: ChannelTaskRecord;
  readonly state?: ChannelsStateView;
  readonly cleanedWorktree?: boolean;
  readonly message: string;
}> {
  const res = await apiFetch(`/api/channels/tasks/${encodeURIComponent(taskId)}/pr/sync`, {
    method: "POST",
  });
  return res.json() as Promise<{
    readonly ok: boolean;
    readonly task?: ChannelTaskRecord;
    readonly state?: ChannelsStateView;
    readonly cleanedWorktree?: boolean;
    readonly message: string;
  }>;
}

export async function fetchAgentBridgeCommand(agentId: string): Promise<{
  readonly agentId: string;
  readonly handle: string;
  readonly preset: "claude" | "codex" | "custom";
  readonly command: string;
}> {
  return readJson(await apiFetch(`/api/channels/agents/${encodeURIComponent(agentId)}/bridge-command`));
}
