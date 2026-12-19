export type ChannelKind = "public" | "private" | "dm";
export type ChannelActorKind = "user" | "agent" | "system";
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
export type ChannelInboxReason =
  | "mention"
  | "dm"
  | "thread_reply"
  | "channel_message"
  | "task_assigned"
  | "task_open"
  | "reminder";
export type ChannelInboxStatus = "pending" | "delivered" | "acked";
export type ChannelReminderStatus = "scheduled" | "fired" | "cancelled";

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
  readonly permissionMode: ChannelAgentPermissionMode;
  readonly isOnboarding?: boolean;
  readonly bridgeUrl?: string;
  readonly bridgeToken?: string;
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

export interface ChannelMemberRecord {
  readonly channelId: string;
  readonly actorKind: "user" | "agent";
  readonly actorId: string;
  readonly role: "admin" | "member";
  readonly muted: boolean;
  readonly lastReadSeq: number;
  readonly joinedAt: string;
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

export interface ChannelMessageRecord {
  readonly seq: number;
  readonly id: string;
  readonly channelId: string;
  readonly threadRootId?: string;
  readonly taskId?: string;
  readonly artifactId?: string;
  readonly actionCardId?: string;
  readonly authorKind: ChannelActorKind;
  readonly authorId: string;
  readonly content: string;
  readonly mentions: readonly string[];
  readonly readBy: readonly string[];
  readonly traceSummary?: string;
  readonly chainDepth: number;
  readonly createdAt: string;
}

export interface ChannelThreadReplyPreview {
  readonly id: string;
  readonly authorKind: ChannelActorKind;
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

export interface ChannelMessageView extends ChannelMessageRecord {
  readonly authorName: string;
  readonly authorHandle?: string;
  readonly authorRuntime?: ChannelAgentRuntime;
  readonly authorModel?: string;
  readonly authorLabel?: string;
  readonly replyCount: number;
  readonly latestReplyAt?: string;
  readonly replyPreviews?: readonly ChannelThreadReplyPreview[];
  readonly reactions?: readonly ChannelMessageReactionView[];
  readonly task?: ChannelTaskRecord;
  readonly artifact?: ChannelArtifactRecord;
  readonly actionCard?: ChannelActionCardRecord;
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
  readonly position: number;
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
  readonly status: ChannelReminderStatus;
  readonly createdAt: string;
}

export interface ChannelInboxItem {
  readonly id: number;
  readonly agentId: string;
  readonly reason: ChannelInboxReason;
  readonly channelId: string;
  readonly threadRootId?: string;
  readonly messageSeq?: number;
  readonly taskId?: string;
  readonly reminderId?: string;
  readonly status: ChannelInboxStatus;
  readonly createdAt: string;
  readonly ackedAt?: string;
}

export interface ChannelDraftRecord {
  readonly id: string;
  readonly agentId: string;
  readonly channelId: string;
  readonly threadRootId?: string;
  readonly content: string;
  readonly baseSeq: number;
  readonly createdAt: string;
}

export type ChannelSendResult =
  | { readonly ok: true; readonly message: ChannelMessageRecord; readonly wokenAgentIds: readonly string[] }
  | {
      readonly ok: false;
      readonly stale: true;
      readonly draftId: string;
      readonly latestSeq: number;
      readonly unseenMessages: readonly ChannelMessageRecord[];
    };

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
  readonly runtimes: readonly DetectedChannelRuntime[];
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
  readonly workingAgents: readonly { readonly agentId: string; readonly handle: string; readonly displayName: string; readonly statusText: string }[];
  readonly failedAgents: readonly { readonly agentId: string; readonly handle: string; readonly displayName: string; readonly errorText: string }[];
}

export interface ChannelThreadView {
  readonly channelId: string;
  readonly rootMessage: ChannelMessageView;
  readonly replies: readonly ChannelMessageView[];
  readonly following: boolean;
  readonly reminders: readonly ChannelReminderRecord[];
}

export interface ChannelWakeHint {
  readonly event: "wake";
  readonly agentId: string;
  readonly handle: string;
  readonly pendingCount: number;
  readonly reason: ChannelInboxReason;
  readonly channelId: string;
  readonly threadRootId?: string;
  readonly sentAt: string;
}
