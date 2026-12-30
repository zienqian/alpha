import type { ChatState, SessionLoopView } from "../chat/contracts";

export type RestoredChat = Pick<ChatState, "messages" | "lastRunStatus" | "notice" | "error" | "permissionMode" | "permissionModeSource">;
export interface SessionLoopSnapshot extends SessionLoopView {
  readonly lastCheckHash?: string;
}
export interface SessionHandoff {
  projectId: string;
  sessionId: string;
  // Optional for handoffs produced by workers from an earlier revision.
  createdAt?: string;
  updatedAt?: string;
  persisted: boolean;
  state: RestoredChat;
  loops?: SessionLoopSnapshot[];
}

// IPC only. Never write this to a file: credentials and draft conversations
// belong in memory, including while a replacement worker is starting.
export interface ServerHandoff {
  credentials: [string, string | undefined][];
  sessions: SessionHandoff[];
  webEnabled: boolean;
}

export type UpdateStatus = "current" | "pending" | "failed";
