import { diagnoseSessionWorktree, type SessionWorktree, type WorktreeRecoveryReason } from "../runtime/session-worktree";
import type { CreationReceipt } from "./session-creation";

export type CreationRecoveryState =
  | { state: "available"; reason: "verified" }
  | { state: "blocked"; reason: Exclude<WorktreeRecoveryReason, "verified"> | "missing_evidence" | "project_missing" }
  | { state: "busy"; reason: "operation_in_progress" }
  | { state: "ready"; reason: "creation_complete" }
  | { state: "deleted"; reason: "creation_deleted" };

export interface SessionCreationDiagnostic extends Omit<CreationReceipt, "hash"> {
  worktree?: SessionWorktree;
  recovery: CreationRecoveryState;
}

export interface SessionCreationPage {
  creations: Omit<CreationReceipt, "hash">[];
  nextCursor: string | null;
}

export async function diagnoseSessionCreation(input: {
  receipt: CreationReceipt;
  worktree?: SessionWorktree;
  workspaceRoot?: string;
  busy: boolean;
}): Promise<SessionCreationDiagnostic> {
  const { requestId, projectId, sessionId, createdAt, status } = input.receipt;
  const base = { requestId, projectId, sessionId, createdAt, status, ...(input.worktree ? { worktree: input.worktree } : {}) };
  let recovery: CreationRecoveryState;
  if (status === "deleted") recovery = { state: "deleted", reason: "creation_deleted" };
  else if (input.busy) recovery = { state: "busy", reason: "operation_in_progress" };
  else if (status === "ready") recovery = { state: "ready", reason: "creation_complete" };
  else if (!input.workspaceRoot) recovery = { state: "blocked", reason: "project_missing" };
  else if (!input.worktree) recovery = { state: "blocked", reason: "missing_evidence" };
  else {
    const reason = await diagnoseSessionWorktree(input.worktree, input.workspaceRoot).catch(() => "git_check_failed" as const);
    recovery = reason === "verified" ? { state: "available", reason } : { state: "blocked", reason };
  }
  return { ...base, recovery };
}
