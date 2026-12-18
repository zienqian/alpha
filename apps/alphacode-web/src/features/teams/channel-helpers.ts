import type { TeamEmployeeRecord, TeamMessageView, TeamRoomView } from "./api";

const TRAILING_MENTION_RX = /(?:^|\s)@([^\s@]*)$/;
const LEADING_SLASH_RX = /^\/([a-z-]*)$/i;

export type ChannelSlashAction =
  | { readonly kind: "pause" }
  | { readonly kind: "resume"; readonly directive?: string }
  | { readonly kind: "routine" }
  | { readonly kind: "settle"; readonly outcome: "merged" | "closed" };

export function extractSlashQuery(draft: string): string | null {
  const match = LEADING_SLASH_RX.exec(draft);
  return match ? (match[1] ?? "").toLowerCase() : null;
}

export function parseChannelSlashCommand(draft: string): ChannelSlashAction | null {
  const trimmed = draft.trim();
  if (!trimmed.startsWith("/")) return null;
  if (/^\/(?:pause|stop)\s*$/i.test(trimmed)) return { kind: "pause" };
  const resumeMatch = /^\/resume(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (resumeMatch) {
    const directive = resumeMatch[1]?.trim();
    return { kind: "resume", ...(directive ? { directive } : {}) };
  }
  if (/^\/routine\s*$/i.test(trimmed)) return { kind: "routine" };
  const settleMatch = /^\/settle(?:\s+(merged|closed))?\s*$/i.exec(trimmed);
  if (settleMatch) {
    return { kind: "settle", outcome: settleMatch[1]?.toLowerCase() === "closed" ? "closed" : "merged" };
  }
  return null;
}

export function mergeOptimisticMessages(
  serverMessages: readonly TeamMessageView[],
  optimisticMessages: readonly TeamMessageView[],
): readonly TeamMessageView[] {
  if (optimisticMessages.length === 0) return serverMessages;
  const remaining = optimisticMessages.filter(opt => {
    const optTime = Date.parse(opt.createdAt);
    return !serverMessages.some(msg =>
      msg.authorKind === "user"
      && msg.content.trim() === opt.content.trim()
      && (!Number.isFinite(optTime) || Date.parse(msg.createdAt) >= optTime - 5000),
    );
  });
  return remaining.length > 0 ? [...serverMessages, ...remaining] : serverMessages;
}

export function extractMentionQuery(draft: string): string | null {
  const match = TRAILING_MENTION_RX.exec(draft);
  return match ? (match[1] ?? "") : null;
}

export function filterMentionMembers(
  members: readonly TeamEmployeeRecord[],
  query: string,
): TeamEmployeeRecord[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...members];
  return members.filter(member =>
    member.name.toLowerCase().includes(normalized)
    || member.role.toLowerCase().includes(normalized)
    || member.id.toLowerCase().includes(normalized),
  );
}

const BROADCAST_MENTION_ALIASES = ["everyone", "all", "\u6240\u6709\u4eba", "\u5168\u5458"] as const;

export function matchesEveryoneMention(query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return BROADCAST_MENTION_ALIASES.some(alias => alias.includes(normalized));
}

export function applyMentionSelection(draft: string, memberName: string): string {
  return draft.replace(TRAILING_MENTION_RX, match => {
    const leadingWhitespace = /^\s/.test(match) ? match[0] : "";
    return `${leadingWhitespace}@${memberName} `;
  });
}

export type ChannelTurnTier = "normal" | "warning" | "exhausted";

export function classifyChannelTurnTier(turnsUsed?: number, maxTurns?: number): ChannelTurnTier {
  if (typeof maxTurns !== "number" || maxTurns <= 0) return "normal";
  const used = typeof turnsUsed === "number" && turnsUsed > 0 ? turnsUsed : 0;
  if (used >= maxTurns) return "exhausted";
  if (used / maxTurns >= 0.75) return "warning";
  return "normal";
}

export function canResumeChannel(view: Pick<TeamRoomView, "busy" | "room" | "recovery">): boolean {
  if (view.busy || view.recovery) return false;
  if (view.room.status === "merged" || view.room.status === "closed") return false;
  if (view.room.status === "failed") return true;
  if (view.room.status === "waiting_pr" && !view.room.ghPrNumber) return true;
  return false;
}

export function formatElapsedCompact(startedAtIso: string, nowMs: number): string {
  const startedMs = Date.parse(startedAtIso);
  if (!Number.isFinite(startedMs)) return "";
  const secs = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  return `${mins}m${String(remSecs).padStart(2, "0")}s`;
}
