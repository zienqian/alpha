import type { TeamEmployeeRecord, TeamRoomView } from "./api";

const TRAILING_MENTION_RX = /(?:^|\s)@([^\s@]*)$/;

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

export function applyMentionSelection(draft: string, memberName: string): string {
  return draft.replace(TRAILING_MENTION_RX, match => {
    const leadingSpace = match.startsWith(" ") || match.startsWith("\t") ? match[0] : "";
    return `${leadingSpace}@${memberName} `;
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
