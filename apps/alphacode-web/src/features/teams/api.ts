import { SessionApiError } from "@/features/sessions/api";
import { subscribeSnapshots } from "@/features/sessions/stream";
import type { ConnectionStatus } from "@/features/sessions/application/session-gateway";

export type TeamAvatarTone = "hr" | "violet" | "sky" | "emerald" | "amber" | "rose";
export type TeamChannelStage =
  | "survey"
  | "discuss"
  | "implement"
  | "qa"
  | "fix"
  | "race"
  | "deliver"
  | "reply"
  | "conflict_fix"
  | "pr_review"
  | "route"
  | "handoff";

export type TeamActorPhase = "thinking" | "tool" | "streaming" | "waiting_approval";

export interface TeamActorToolStep {
  readonly id: string;
  readonly name: string;
  readonly detail?: string;
  readonly status: "running" | "succeeded" | "failed";
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly durationMs?: number;
}

export interface TeamActiveActivity {
  readonly runId?: string;
  readonly employeeId: string;
  readonly employeeName?: string;
  readonly employeeRole?: string;
  readonly employeeInitial?: string;
  readonly employeeTone?: TeamAvatarTone;
  readonly stage?: TeamChannelStage;
  readonly phase?: TeamActorPhase;
  readonly streamText?: string;
  readonly thinkingText?: string;
  readonly thinkingBytes?: number;
  readonly toolName?: string;
  readonly toolDetail?: string;
  readonly toolCount: number;
  readonly recentTools?: readonly TeamActorToolStep[];
  readonly retryInfo?: { readonly attempt: number; readonly maxAttempts: number; readonly errorCode: string };
  readonly lastSteerNote?: string;
  readonly startedAt: string;
}

export interface TeamRoomActivityDelta {
  readonly kind: "activity";
  readonly roomId: string;
  readonly instanceId: string;
  readonly sequence: number;
  readonly busy: boolean;
  readonly activeActorId?: string;
  readonly activeActivity?: TeamActiveActivity;
  readonly activeActivities?: readonly TeamActiveActivity[];
}

export type TeamBlackboardTaskStatus = "pending" | "in_progress" | "done" | "blocked";

export interface TeamBlackboardTask {
  readonly id: string;
  readonly title: string;
  readonly ownerId?: string;
  readonly status: TeamBlackboardTaskStatus;
  readonly note?: string;
}

export interface TeamChannelBlackboard {
  readonly summary?: string;
  readonly tasks: readonly TeamBlackboardTask[];
  readonly decisions: readonly string[];
  readonly keyFiles: readonly string[];
  readonly updatedAt: string;
}

export type TeamApprovalActionKind = "command" | "git_push" | "pr_merge" | "external" | "decision";
export type TeamApprovalStatus = "pending" | "approved" | "denied";

export interface TeamApprovalRequest {
  readonly id: string;
  readonly roomId: string;
  readonly employeeId: string;
  readonly employeeName: string;
  readonly actionKind: TeamApprovalActionKind;
  readonly title: string;
  readonly detail: string;
  readonly command?: string;
  readonly status: TeamApprovalStatus;
  readonly createdAt: string;
  readonly resolvedAt?: string;
}

export interface TeamRoutineRecord {
  readonly id: string;
  readonly name: string;
  readonly goal: string;
  readonly projectId?: string;
  readonly mode: "standard" | "race";
  readonly memberIds: readonly string[];
  readonly schedule: string;
  readonly enabled: boolean;
  readonly sourceRoomId?: string;
  readonly lastRunAt?: string;
  readonly lastRoomId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TeamEmployeeRecord {
  readonly id: string;
  readonly name: string;
  readonly initial: string;
  readonly role: string;
  readonly avatarTone: TeamAvatarTone;
  readonly bio: string;
  readonly isHr: boolean;
  readonly isCore: boolean;
  readonly status: "active" | "dormant";
  readonly modelTier: "fast" | "reasoning" | "coding";
  readonly toolPolicy: "hr_admin" | "readonly_doc" | "coding_worktree" | "qa_verify";
  readonly mountedSkills: readonly string[];
  readonly dmRoomId: string;
  readonly lastActiveAt: string;
  readonly createdAt: string;
}

export interface TeamEmployeeSkill {
  readonly name: string;
  readonly source: "local" | "find_skills" | "learned";
  readonly description?: string;
}

export interface TeamWorklogEntry {
  readonly timestamp: string;
  readonly title: string;
  readonly roomId?: string;
  readonly projectId?: string;
  readonly prNumber?: number;
  readonly outcome: "merged" | "closed" | "completed" | "note";
  readonly summary: string;
}

export interface TeamAutonomyConfig {
  readonly enabled: boolean;
  readonly dailyMaxProposals: number;
  readonly quietHoursOnly: boolean;
  readonly projectIds?: readonly string[];
  readonly todayProposalCount: number;
  readonly lastPatrolAt?: string;
}

export interface TeamRaceCandidateSummary {
  readonly label: "A" | "B";
  readonly employeeId: string;
  readonly employeeName: string;
  readonly branch: string;
  readonly score: number;
  readonly summary: string;
  readonly winner: boolean;
}

export interface TeamEmployeeProfileView {
  readonly employee: TeamEmployeeRecord;
  readonly skills: readonly TeamEmployeeSkill[];
  readonly worklog: readonly TeamWorklogEntry[];
  readonly memoryHighlights: readonly string[];
  readonly cultureMarkdown?: string;
  readonly dormantEmployees?: readonly Pick<TeamEmployeeRecord, "id" | "name" | "role" | "lastActiveAt">[];
  readonly autonomy?: TeamAutonomyConfig;
}

export interface TeamRoomArtifact {
  readonly id: string;
  readonly kind: "doc" | "preview" | "skill";
  readonly title: string;
  readonly meta: string;
  readonly path?: string;
  readonly createdAt: string;
}

export interface TeamGhLink {
  readonly kind: "issue" | "pr";
  readonly number: number;
  readonly state: "open" | "merged" | "closed";
  readonly title: string;
  readonly url?: string;
  readonly meta?: string;
  readonly command: string;
}

export interface TeamRoomRecord {
  readonly id: string;
  readonly kind: "channel" | "dm" | "side_chat";
  readonly parentRoomId?: string;
  readonly title: string;
  readonly goal?: string;
  readonly mode?: "standard" | "race";
  readonly origin: "user" | "employee_proposal" | "external_event";
  readonly proposerId?: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly workspaceRoot?: string;
  readonly worktreeBranch?: string;
  readonly ghRepo?: string;
  readonly ghIssueNumber?: number;
  readonly ghIssueUrl?: string;
  readonly ghPrNumber?: number;
  readonly ghPrUrl?: string;
  readonly ghPrState?: "open" | "merged" | "closed";
  readonly status: "running" | "waiting_pr" | "merged" | "closed" | "failed";
  readonly memberIds: readonly string[];
  readonly artifacts: readonly TeamRoomArtifact[];
  readonly blackboard?: TeamChannelBlackboard;
  readonly writeLockOwner?: string;
  readonly turnsUsed?: number;
  readonly maxTurns?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TeamDeliverMeta {
  readonly title: string;
  readonly meta: string;
  readonly tag: string;
  readonly channelId?: string;
  readonly raceCandidates?: readonly TeamRaceCandidateSummary[];
}

export interface TeamSideChatPreview {
  readonly roomId: string;
  readonly label: string;
  readonly messages: readonly {
    readonly authorName: string;
    readonly content: string;
  }[];
}

export interface TeamMessageView {
  readonly id: string;
  readonly roomId: string;
  readonly authorKind: "user" | "employee" | "alfi" | "system";
  readonly authorId: string;
  readonly authorName: string;
  readonly authorRole?: string;
  readonly authorInitial?: string;
  readonly authorTone?: TeamAvatarTone;
  readonly content: string;
  readonly kind?: "normal" | "bug";
  readonly replyToMessageId?: string;
  readonly sideChatRoomId?: string;
  readonly sideChat?: TeamSideChatPreview;
  readonly deliverMeta?: TeamDeliverMeta;
  readonly traceSummary?: string;
  readonly traceSteps?: readonly TeamActorToolStep[];
  readonly handoffTo?: readonly string[];
  readonly createdAt: string;
}

export interface TeamChannelSummary {
  readonly recoveryRequired?: boolean;
  readonly id: string;
  readonly title: string;
  readonly group: string;
  readonly projectId?: string;
  readonly origin: "user" | "employee_proposal" | "external_event";
  readonly proposerName?: string;
  readonly status: "running" | "waiting_pr" | "merged" | "closed" | "failed";
  readonly ghIssueNumber?: number;
  readonly ghPrNumber?: number;
  readonly ghPrState?: "open" | "merged" | "closed";
  readonly activeActorCount?: number;
  readonly activeActorNames?: readonly string[];
  readonly pendingApprovalCount?: number;
  readonly lastMessagePreview?: string;
  readonly updatedAt: string;
}

export interface TeamSidebarGroup {
  readonly name: string;
  readonly projectId?: string;
  readonly channels: readonly TeamChannelSummary[];
}

export interface TeamsStateView {
  readonly instanceId: string;
  readonly sequence: number;
  readonly ghAvailable: boolean;
  readonly openPrCount: number;
  readonly channelGroups: readonly TeamSidebarGroup[];
  readonly archivedChannelCount: number;
  readonly employees: readonly TeamEmployeeRecord[];
  readonly busyEmployeeIds?: readonly string[];
  readonly dormantCount: number;
  readonly autonomy?: TeamAutonomyConfig;
  readonly routines?: readonly TeamRoutineRecord[];
}

export interface TeamRoomView {
  readonly recovery?: TeamChannelRecovery;
  readonly instanceId: string;
  readonly sequence: number;
  readonly room: TeamRoomRecord;
  readonly members: readonly TeamEmployeeRecord[];
  readonly messages: readonly TeamMessageView[];
  readonly artifacts: readonly TeamRoomArtifact[];
  readonly ghLinks: readonly TeamGhLink[];
  readonly blackboard?: TeamChannelBlackboard;
  readonly pendingApprovals?: readonly TeamApprovalRequest[];
  readonly routines?: readonly TeamRoutineRecord[];
  readonly busy: boolean;
  readonly activeActorId?: string;
  readonly activeActivity?: TeamActiveActivity;
  readonly activeActivities?: readonly TeamActiveActivity[];
  readonly lastMergeable?: string;
}

export interface TeamChannelRecovery {
  readonly action: "merge" | "closed" | "delete";
  readonly phase: "prepared" | "merged" | "cleaned";
  readonly workspaceRoot?: string;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly targetRef?: string;
  readonly targetHead?: string;
  readonly sourceHead?: string;
}

export class TeamApiError extends SessionApiError {
  constructor(status: number, code: string, readonly detail?: string) {
    super(status, code);
  }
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
  const payload = isJson ? await response.json().catch(() => ({})) as { code?: string; ok?: boolean; message?: string } : {};
  if (!response.ok || payload.ok === false) {
    throw new TeamApiError(response.status, payload.code ?? `HTTP_${response.status}`, payload.message);
  }
  if (!isJson) {
    throw new SessionApiError(response.status, "API_UNAVAILABLE");
  }
  return payload as T;
}

export function recoverTeamChannel(roomId: string): Promise<{ ok: boolean; message: string; outcome?: "merged" | "retry" | "unresolved" | "unchanged" }> {
  return requestJson(`/api/teams/channels/${encodeURIComponent(roomId)}/recover`, { method: "POST" });
}

export function fetchTeamsState(): Promise<TeamsStateView> {
  return requestJson<TeamsStateView>("/api/teams/state");
}

export function subscribeTeamsState(
  onSnapshot: (view: TeamsStateView) => void,
  onStatus?: (status: ConnectionStatus) => void,
): () => void {
  const controller = new AbortController();
  void subscribeSnapshots<TeamsStateView>("/api/teams/events", onSnapshot, controller.signal, onStatus).catch(() => undefined);
  return () => controller.abort();
}

export function fetchTeamRoom(roomId: string): Promise<TeamRoomView> {
  return requestJson<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
}

export type TeamRoomStreamPayload = TeamRoomView | TeamRoomActivityDelta | null;

export function isRoomActivityDelta(payload: TeamRoomStreamPayload): payload is TeamRoomActivityDelta {
  return Boolean(payload && typeof payload === "object" && "kind" in payload && payload.kind === "activity");
}

export function mergeRoomStreamPayload(
  prev: TeamRoomView | null,
  payload: TeamRoomStreamPayload,
): TeamRoomView | null {
  if (payload === null) return null;
  if (isRoomActivityDelta(payload)) {
    if (!prev || prev.room.id !== payload.roomId) return prev;
    if (prev.instanceId === payload.instanceId && payload.sequence < prev.sequence) return prev;
    return {
      ...prev,
      instanceId: payload.instanceId,
      sequence: payload.sequence,
      busy: payload.busy,
      activeActorId: payload.activeActorId,
      activeActivity: payload.activeActivity,
      activeActivities: payload.activeActivities,
    };
  }
  if (
    prev
    && prev.room.id === payload.room.id
    && prev.instanceId === payload.instanceId
    && payload.sequence < prev.sequence
  ) {
    return prev;
  }
  return payload;
}

export function subscribeTeamRoom(
  roomId: string,
  onPayload: (payload: TeamRoomStreamPayload) => void,
  onStatus?: (status: ConnectionStatus) => void,
): () => void {
  const controller = new AbortController();
  void subscribeSnapshots<TeamRoomStreamPayload>(
    `/api/teams/rooms/${encodeURIComponent(roomId)}/events`,
    payload => {
      onPayload(payload);
    },
    controller.signal,
    onStatus,
  ).catch(() => undefined);
  return () => controller.abort();
}

export function sendTeamRoomMessage(
  roomId: string,
  content: string,
  replyToMessageId?: string,
): Promise<{ room: TeamRoomView }> {
  return requestJson<{ room: TeamRoomView }>(`/api/teams/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ content, ...(replyToMessageId ? { replyToMessageId } : {}) }),
  });
}

export function fetchEmployeeProfile(employeeId: string): Promise<TeamEmployeeProfileView> {
  return requestJson<TeamEmployeeProfileView>(`/api/teams/employees/${encodeURIComponent(employeeId)}/profile`);
}

export function syncChannelGh(roomId: string): Promise<{ room: TeamRoomRecord }> {
  return requestJson<{ room: TeamRoomRecord }>(`/api/teams/channels/${encodeURIComponent(roomId)}/sync-gh`, {
    method: "POST",
  });
}

export function cancelTeamChannel(
  roomId: string,
): Promise<{ ok: boolean; message: string; room?: TeamRoomView }> {
  return requestJson<{ ok: boolean; message: string; room?: TeamRoomView }>(
    `/api/teams/channels/${encodeURIComponent(roomId)}/cancel`,
    { method: "POST" },
  );
}

export function resumeTeamChannel(
  roomId: string,
  directive?: string,
): Promise<{ ok: boolean; message: string; room?: TeamRoomView }> {
  return requestJson<{ ok: boolean; message: string; room?: TeamRoomView }>(
    `/api/teams/channels/${encodeURIComponent(roomId)}/resume`,
    {
      method: "POST",
      body: JSON.stringify(directive ? { directive } : {}),
    },
  );
}

export function settleTeamChannel(
  roomId: string,
  outcome: "merged" | "closed",
  reason?: string,
): Promise<{ ok: boolean; message: string; room?: TeamRoomRecord }> {
  return requestJson<{ ok: boolean; message: string; room?: TeamRoomRecord }>(`/api/teams/channels/${encodeURIComponent(roomId)}/settle`, {
    method: "POST",
    body: JSON.stringify({ outcome, ...(reason ? { reason } : {}) }),
  });
}

export function deleteTeamChannel(roomId: string): Promise<{ ok: boolean; message: string }> {
  return requestJson<{ ok: boolean; message: string }>(`/api/teams/channels/${encodeURIComponent(roomId)}`, {
    method: "DELETE",
  });
}

export function fetchTeamChannelArtifact(
  roomId: string,
  artifactId: string,
): Promise<{ artifact: TeamRoomArtifact; content: string }> {
  return requestJson<{ artifact: TeamRoomArtifact; content: string }>(
    `/api/teams/channels/${encodeURIComponent(roomId)}/artifacts/${encodeURIComponent(artifactId)}`,
  );
}

export function updateTeamsAutonomy(
  patch: Partial<Pick<TeamAutonomyConfig, "enabled" | "dailyMaxProposals" | "quietHoursOnly" | "projectIds">>,
): Promise<TeamAutonomyConfig> {
  return requestJson<TeamAutonomyConfig>("/api/teams/autonomy", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function triggerTeamsPatrol(opts?: {
  readonly force?: boolean;
  readonly preferIdea?: boolean;
  readonly projectId?: string;
}): Promise<{
  readonly ran: boolean;
  readonly skippedReason?: string;
  readonly launchedChannels: readonly { readonly roomId: string; readonly title: string; readonly proposerName?: string }[];
  readonly config: TeamAutonomyConfig;
}> {
  return requestJson("/api/teams/autonomy/patrol", {
    method: "POST",
    body: JSON.stringify({
      force: opts?.force ?? true,
      ...(opts?.preferIdea ? { preferIdea: true } : {}),
      ...(opts?.projectId ? { projectId: opts.projectId } : {}),
    }),
  });
}

export function launchTeamChannel(input: {
  readonly title: string;
  readonly goal?: string;
  readonly projectId?: string;
  readonly mode?: "standard" | "race";
  readonly memberIds?: readonly string[];
}): Promise<{ room: TeamRoomRecord }> {
  return requestJson<{ room: TeamRoomRecord }>("/api/teams/channels", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function resolveTeamApproval(
  roomId: string,
  approvalId: string,
  decision: "approve" | "deny",
  note?: string,
): Promise<{ ok: boolean; message: string; room?: TeamRoomView }> {
  return requestJson<{ ok: boolean; message: string; room?: TeamRoomView }>(
    `/api/teams/channels/${encodeURIComponent(roomId)}/approvals/${encodeURIComponent(approvalId)}`,
    {
      method: "POST",
      body: JSON.stringify({ decision, ...(note ? { note } : {}) }),
    },
  );
}

export function createTeamRoutine(input: {
  readonly name: string;
  readonly goal: string;
  readonly projectId?: string;
  readonly mode?: "standard" | "race";
  readonly memberIds?: readonly string[];
  readonly schedule?: string;
  readonly sourceRoomId?: string;
}): Promise<{ routine: TeamRoutineRecord }> {
  return requestJson<{ routine: TeamRoutineRecord }>("/api/teams/routines", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateTeamRoutine(
  id: string,
  patch: Partial<Pick<TeamRoutineRecord, "name" | "goal" | "schedule" | "enabled" | "mode" | "memberIds">>,
): Promise<{ routine: TeamRoutineRecord }> {
  return requestJson<{ routine: TeamRoutineRecord }>(`/api/teams/routines/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteTeamRoutine(id: string): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(`/api/teams/routines/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function addTeamChannelMember(
  roomId: string,
  employeeId: string,
): Promise<{ ok: boolean; message: string; room?: TeamRoomView }> {
  return requestJson<{ ok: boolean; message: string; room?: TeamRoomView }>(
    `/api/teams/channels/${encodeURIComponent(roomId)}/members`,
    {
      method: "POST",
      body: JSON.stringify({ employeeId }),
    },
  );
}

export function removeTeamChannelMember(
  roomId: string,
  employeeId: string,
): Promise<{ ok: boolean; message: string; room?: TeamRoomView }> {
  return requestJson<{ ok: boolean; message: string; room?: TeamRoomView }>(
    `/api/teams/channels/${encodeURIComponent(roomId)}/members/${encodeURIComponent(employeeId)}`,
    { method: "DELETE" },
  );
}

export function runTeamRoutine(id: string): Promise<{ ok: boolean; message: string; room?: TeamRoomRecord }> {
  return requestJson<{ ok: boolean; message: string; room?: TeamRoomRecord }>(
    `/api/teams/routines/${encodeURIComponent(id)}/run`,
    { method: "POST" },
  );
}
