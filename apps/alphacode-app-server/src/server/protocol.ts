import type { ChatSkill, ChatState, ContextUsage, SessionWorktree } from "../chat/contracts";
export type { CreationRecoveryState, SessionCreationDiagnostic, SessionCreationPage } from "./session-creation-recovery";
export type { DirectoryEntry, DirectoryListing, DirectoryQuickRoot, DirectoryQuickRootKind } from "./filesystem";

export const protocolVersion = 2;

export interface SessionInfo {
  defaultContext?: ContextUsage;
  id: string;
  projectId: string;
  workspaceRoot: string;
  title: string;
  titleStatus?: "pending" | "ready";
  createdAt?: string;
  updatedAt: string;
  status: string;
  awaitingWakeup?: boolean;
  hasRunningDaemon?: boolean;
  worktree?: SessionWorktree;
}

export interface SessionView {
  instanceId: string;
  sequence: number;
  session: SessionInfo;
  modelId: string;
  skills: readonly ChatSkill[];
  state: ChatState;
  requestId?: string;
  approvalId?: string;
}

export interface SessionSearchResult {
  session: SessionInfo;
  snippets: { messageId: string; role: "user" | "assistant" | "tool"; text: string }[];
  matchCount: number;
}

export interface RequestReceipt {
  requestId: string;
  status: "accepted" | "settled" | "interrupted";
  view?: SessionView;
}
