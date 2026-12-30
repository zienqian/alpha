import type { ApprovalAnswerOptions, ChatAttachment, ForkSessionOptions, InteractionMode, PermissionModeTarget, QueueAction, ReasoningEffort, RequestReceipt, RewindSessionOptions, RewindSessionResult, SessionCheckpointsSummary, SessionInfo, SessionSearchResult, SessionView } from "@/features/sessions/api";

export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "error";
export interface SessionIndexEvent { instanceId: string; sequence: number }

// Application capabilities, independent of URLs, fetch and stream framing.
// Subscriptions live until their signal aborts or the connection becomes terminal.
export interface SessionGateway {
  list(signal: AbortSignal): Promise<SessionInfo[]>;
  get(id: string, signal: AbortSignal): Promise<SessionView>;
  search(query: string, signal: AbortSignal): Promise<SessionSearchResult[]>;
  rename(id: string, title: string): Promise<{ session: SessionInfo }>;
  delete(id: string): Promise<unknown>;
  upload?(id: string, files: readonly File[], signal?: AbortSignal): Promise<ChatAttachment[]>;
  send(id: string, requestId: string, input: string, attachmentIds?: readonly string[]): Promise<RequestReceipt>;
  cancel(id: string, requestId: string, queuedOnly?: boolean): Promise<unknown>;
  updateQueue(id: string, action: QueueAction): Promise<SessionView>;
  answerApproval(id: string, requestId: string, approvalId: string, allow: boolean, options?: ApprovalAnswerOptions): Promise<unknown>;
  setPermissionMode(id: string, mode: PermissionModeTarget): Promise<SessionView>;
  setModel?(id: string, modelId: string, providerId?: string): Promise<SessionView>;
  setReasoningEffort?(id: string, effort: ReasoningEffort): Promise<SessionView>;
  setInteractionMode?(id: string, mode: InteractionMode): Promise<SessionView>;
  fork?(id: string, options?: ForkSessionOptions): Promise<SessionView>;
  checkpoints?(id: string, options?: { readonly beforeUserMessageId?: string; readonly turnIndex?: number }, signal?: AbortSignal): Promise<SessionCheckpointsSummary>;
  rewind?(id: string, options: RewindSessionOptions): Promise<RewindSessionResult>;
  subscribeIndex(receive: (event: SessionIndexEvent) => void, signal: AbortSignal): Promise<void>;
  subscribeSession(id: string, receive: (view: SessionView) => void, signal: AbortSignal,
    connection: (status: ConnectionStatus) => void): Promise<void>;
}
