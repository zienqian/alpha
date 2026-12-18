import type { ToolHtmlPreview } from "@/features/sessions/api";
import type { SessionMessage } from "@/features/sessions/types";

export type HistoryItem =
  | { type: "message"; id: string; message: SessionMessage & { role: "user" | "assistant" } }
  | { type: "process"; id: string; messages: SessionMessage[]; durationMs?: number; completedAt?: number }
  | { type: "preview"; id: string; toolId: string; preview: ToolHtmlPreview };

export function hasActiveTools(messages: readonly SessionMessage[]) {
  return messages.some(message => ["running", "queued", "awaiting_approval"].includes(message.tool?.status ?? ""));
}

function extractInlinePreviews(messages: readonly SessionMessage[]): Array<Extract<HistoryItem, { type: "preview" }>> {
  const previews: Array<Extract<HistoryItem, { type: "preview" }>> = [];
  for (const message of messages) {
    if (message.role === "tool" && message.tool?.status === "succeeded" && message.tool.preview) {
      previews.push({
        type: "preview",
        id: `preview:${message.id}`,
        toolId: message.id,
        preview: message.tool.preview,
      });
    }
  }
  return previews;
}

interface TurnBucket {
  user?: SessionMessage & { role: "user" };
  responses: SessionMessage[];
}

export function buildSessionHistory(source: readonly SessionMessage[], busy: boolean, phase?: string, connected = true) {
  // Empty assistant deltas share the trailing progress row; drop empty
  // incomplete-preview placeholders while keeping explicit status notes.
  const messages = source.filter(message => {
    if (message.role !== "assistant") return true;
    if (message.content.trim()) return true;
    if (!message.note?.trim()) return false;
    return message.noteCode !== "INCOMPLETE_PREVIEW" && message.note !== "Incomplete preview";
  });

  // Partition conversation into user-anchored turns so every intermediate step
  // (tool calls and intermediate assistant commentary) collapses into one fold
  // above inline previews and the turn's final answer.
  const turns: TurnBucket[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      turns.push({ user: { ...message, role: "user" }, responses: [] });
      continue;
    }
    let current = turns.at(-1);
    if (!current) {
      current = { responses: [] };
      turns.push(current);
    }
    current.responses.push(message);
  }

  const items: HistoryItem[] = [];
  const finalReplyIds = new Set<string>();
  let lastTurnProcessId: string | undefined;

  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index];
    if (!turn) continue;
    const isLastTurn = index === turns.length - 1;
    if (turn.user) {
      items.push({ type: "message", id: turn.user.id, message: turn.user });
    }
    const lastResponse = turn.responses.at(-1);
    const firstResponse = turn.responses[0];
    if (!lastResponse || !firstResponse) continue;

    const durationMs = lastResponse.turnDurationMs ?? lastResponse.completion?.durationMs;
    const completedAt = lastResponse.turnCompletedAt ?? lastResponse.completion?.completedAt;

    if (lastResponse.role === "assistant") {
      const intermediate = turn.responses.slice(0, -1);
      const firstIntermediate = intermediate[0];
      if (firstIntermediate) {
        const processId = `process:${firstIntermediate.id}`;
        if (isLastTurn) lastTurnProcessId = processId;
        items.push({
          type: "process",
          id: processId,
          messages: intermediate,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(completedAt !== undefined ? { completedAt } : {}),
        });
      }
      for (const previewItem of extractInlinePreviews(intermediate)) {
        items.push(previewItem);
      }
      items.push({ type: "message", id: lastResponse.id, message: { ...lastResponse, role: "assistant" } });
      if ((!isLastTurn || !busy) && lastResponse.content.trim()) {
        finalReplyIds.add(lastResponse.id);
      }
    } else {
      const processId = `process:${firstResponse.id}`;
      if (isLastTurn) lastTurnProcessId = processId;
      items.push({
        type: "process",
        id: processId,
        messages: turn.responses,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(completedAt !== undefined ? { completedAt } : {}),
      });
      for (const previewItem of extractInlinePreviews(turn.responses)) {
        items.push(previewItem);
      }
    }
  }

  const last = items.at(-1);
  const lastTurn = turns.at(-1);
  const hasCurrentTurnReply = lastTurn?.responses.at(-1)?.role === "assistant";
  const lastTurnProcess = lastTurnProcessId
    ? items.find((item): item is Extract<HistoryItem, { type: "process" }> => item.type === "process" && item.id === lastTurnProcessId)
    : undefined;
  const toolsRunning = Boolean(lastTurnProcess && hasActiveTools(lastTurnProcess.messages));
  const streamingReply = last?.type === "message" && last.message.role === "assistant"
    && Boolean(last.message.streaming && last.message.content.trim());

  return {
    items, finalReplyIds, last, lastTurnProcessId, hasCurrentTurnReply, streamingReply,
    empty: messages.length === 0 && !busy,
    showProgress: busy && (!toolsRunning || phase === "stopping" || phase === "saving" || !connected),
  };
}
