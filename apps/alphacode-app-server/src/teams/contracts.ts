export type TeamEmployeeStatus = "active" | "dormant";
export type TeamModelTier = "fast" | "reasoning" | "coding";
export type TeamToolPolicy = "hr_admin" | "readonly_doc" | "coding_worktree" | "qa_verify";
export type TeamSkillSource = "local" | "find_skills" | "learned";

export type TeamRoomKind = "channel" | "dm" | "side_chat";
export type TeamRoomOrigin = "user" | "employee_proposal" | "external_event";
export type TeamRoomStatus = "running" | "waiting_pr" | "merged" | "closed" | "failed";
export type TeamGhPrState = "open" | "merged" | "closed";
export type TeamChannelMode = "standard" | "race";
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
  readonly employeeTone?: TeamEmployeeRecord["avatarTone"];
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
  readonly mode: TeamChannelMode;
  readonly memberIds: readonly string[];
  readonly schedule: string;
  readonly enabled: boolean;
  readonly sourceRoomId?: string;
  readonly lastRunAt?: string;
  readonly lastRoomId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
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

export interface TeamEmployeeSkill {
  readonly name: string;
  readonly source: TeamSkillSource;
  readonly description?: string;
}

export interface TeamEmployeeRecord {
  readonly id: string;
  readonly name: string;
  readonly initial: string;
  readonly role: string;
  readonly avatarTone: "hr" | "violet" | "sky" | "emerald" | "amber" | "rose";
  readonly bio: string;
  readonly isHr: boolean;
  readonly isCore: boolean;
  readonly status: TeamEmployeeStatus;
  readonly modelTier: TeamModelTier;
  readonly toolPolicy: TeamToolPolicy;
  readonly mountedSkills: readonly string[];
  readonly dmRoomId: string;
  readonly lastActiveAt: string;
  readonly createdAt: string;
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
  readonly kind: TeamRoomKind;
  readonly parentRoomId?: string;
  readonly title: string;
  readonly goal?: string;
  readonly mode?: TeamChannelMode;
  readonly origin: TeamRoomOrigin;
  readonly proposerId?: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly workspaceRoot?: string;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly baseCommit?: string;
  readonly ghRepo?: string;
  readonly ghIssueNumber?: number;
  readonly ghIssueUrl?: string;
  readonly ghPrNumber?: number;
  readonly ghPrUrl?: string;
  readonly ghPrState?: TeamGhPrState;
  readonly status: TeamRoomStatus;
  readonly memberIds: readonly string[];
  readonly artifacts: readonly TeamRoomArtifact[];
  readonly blackboard?: TeamChannelBlackboard;
  readonly writeLockOwner?: string;
  readonly turnsUsed: number;
  readonly maxTurns: number;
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

export interface TeamMessageRecord {
  readonly id: string;
  readonly roomId: string;
  readonly authorKind: "user" | "employee" | "alfi" | "system";
  readonly authorId: string;
  readonly content: string;
  readonly kind?: "normal" | "bug";
  readonly replyToMessageId?: string;
  readonly sideChatRoomId?: string;
  readonly deliverMeta?: TeamDeliverMeta;
  readonly traceSummary?: string;
  readonly traceSteps?: readonly TeamActorToolStep[];
  readonly handoffTo?: readonly string[];
  readonly createdAt: string;
}

export interface TeamSideChatPreview {
  readonly roomId: string;
  readonly label: string;
  readonly messages: readonly {
    readonly authorName: string;
    readonly content: string;
  }[];
}

export interface TeamMessageView extends TeamMessageRecord {
  readonly authorName: string;
  readonly authorRole?: string;
  readonly authorInitial?: string;
  readonly authorTone?: TeamEmployeeRecord["avatarTone"];
  readonly sideChat?: TeamSideChatPreview;
}

export interface TeamPrSyncState {
  readonly roomId: string;
  readonly lastHeadSha?: string;
  readonly lastMergeable?: string;
  readonly processedCommentIds: readonly string[];
  readonly lastSyncedAt: string;
}

export interface TeamChannelSummary {
  readonly recoveryRequired?: boolean;
  readonly id: string;
  readonly title: string;
  readonly group: string;
  readonly projectId?: string;
  readonly origin: TeamRoomOrigin;
  readonly proposerName?: string;
  readonly status: TeamRoomStatus;
  readonly ghIssueNumber?: number;
  readonly ghPrNumber?: number;
  readonly ghPrState?: TeamGhPrState;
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
