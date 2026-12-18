import type { HistoryItem } from "./history";
import type { SessionMessage } from "@/features/sessions/types";

export interface OutlineEntry {
  /** DOM messageId of the anchoring item for scroll navigation. */
  id: string;
  /** Stable message identifier across reloads for bookmark persistence. */
  bookmarkKey: string;
  /** Every HistoryItem id belonging to this turn, used for active scroll-spy matching. */
  memberIds: string[];
  /** 1-based turn index. */
  index: number;
  /** Anchoring message role. */
  role: "user" | "assistant";
  /** Single-line heading shown in the preview card. */
  title: string;
  /** Multi-line muted preview text shown below the title. */
  preview: string;
  /** Relative bar length tier for the outline rail. */
  tier: "sm" | "md" | "lg";
}

export interface OutlineTextResolver {
  messageText: (message: SessionMessage) => string;
  userFallback: string;
  assistantFallback: string;
  attachmentSummary: (count: number) => string;
}

export const SESSION_BOOKMARKS_STORAGE_KEY = "alphacode:session-bookmarks:v1";
const MAX_BOOKMARKED_SESSIONS = 200;
const MAX_TITLE_CHARS = 120;
const MAX_PREVIEW_CHARS = 280;

/**
 * Strip common Markdown syntax so outline titles and previews read cleanly
 * without raw emphasis asterisks, heading hashes, or code fences.
 */
export function stripMarkdownLine(line: string): string {
  return line
    .replace(/^\s{0,3}#{1,6}\s+/, "")
    .replace(/^\s*>\s?/, "")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?/, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/(^|[\s(（【「『])([*_])(?=\S)(.+?)(?<=\S)\2(?=$|[\s.,!?;:)）】」』，。！？；：])/g, "$1$3")
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractOutlineParts(raw: string): { headline: string; rest: string } {
  const withoutFenceMarkers = raw
    .replace(/\r\n?/g, "\n")
    .replace(/^\s*```[^\n]*$/gm, "")
    .replace(/^\s*~~~[^\n]*$/gm, "");
  const lines = withoutFenceMarkers
    .split("\n")
    .map(stripMarkdownLine)
    .filter(Boolean);
  if (lines.length === 0) return { headline: "", rest: "" };
  const [first = "", ...others] = lines;
  const headline = first.length > MAX_TITLE_CHARS ? `${first.slice(0, MAX_TITLE_CHARS).trimEnd()}…` : first;
  const joined = others.join(" ").trim();
  const rest = joined.length > MAX_PREVIEW_CHARS ? `${joined.slice(0, MAX_PREVIEW_CHARS).trimEnd()}…` : joined;
  return { headline, rest };
}

export function flattenOutlineText(raw: string): string {
  const { headline, rest } = extractOutlineParts(raw);
  const combined = rest ? `${headline} ${rest}`.trim() : headline;
  return combined.length > MAX_PREVIEW_CHARS ? `${combined.slice(0, MAX_PREVIEW_CHARS).trimEnd()}…` : combined;
}

function barTier(length: number): OutlineEntry["tier"] {
  if (length < 60) return "sm";
  if (length < 220) return "md";
  return "lg";
}

interface TurnGroup {
  anchor: Extract<HistoryItem, { type: "message" }>;
  memberIds: string[];
  assistantItems: Array<Extract<HistoryItem, { type: "message" }>>;
}

export function buildSessionOutline(
  items: readonly HistoryItem[],
  finalReplyIds: ReadonlySet<string>,
  resolver: OutlineTextResolver,
): OutlineEntry[] {
  const groups: TurnGroup[] = [];

  for (const item of items) {
    if (item.type === "message" && item.message.role === "user") {
      groups.push({
        anchor: item,
        memberIds: [item.id],
        assistantItems: [],
      });
      continue;
    }

    const current = groups.at(-1);
    if (item.type === "process" || item.type === "preview") {
      if (current) current.memberIds.push(item.id);
      continue;
    }

    if (current && current.anchor.message.role === "user") {
      current.memberIds.push(item.id);
      current.assistantItems.push(item);
    } else {
      groups.push({
        anchor: item,
        memberIds: [item.id],
        assistantItems: [item],
      });
    }
  }

  return groups.map((group, idx) => {
    const { anchor, memberIds, assistantItems } = group;
    const bookmarkKey = anchor.message.sourceId ?? anchor.id;

    if (anchor.message.role === "user") {
      const userParts = extractOutlineParts(resolver.messageText(anchor.message));
      const attachmentTitle = anchor.message.attachments?.length
        ? anchor.message.attachments.map(att => att.name).filter(Boolean).join(", ")
          || resolver.attachmentSummary(anchor.message.attachments.length)
        : "";
      const title = userParts.headline || attachmentTitle || resolver.userFallback;

      const preferredReply = [...assistantItems].reverse().find(item => finalReplyIds.has(item.id))
        ?? [...assistantItems].reverse().find(item => resolver.messageText(item.message).trim().length > 0);
      const replyPreview = preferredReply ? flattenOutlineText(resolver.messageText(preferredReply.message)) : "";
      const preview = replyPreview || userParts.rest;
      const totalChars = resolver.messageText(anchor.message).length
        + (preferredReply ? resolver.messageText(preferredReply.message).length : 0);

      return {
        id: anchor.id,
        bookmarkKey,
        memberIds,
        index: idx + 1,
        role: "user",
        title,
        preview,
        tier: barTier(totalChars),
      };
    }

    const assistantText = resolver.messageText(anchor.message);
    const assistantParts = extractOutlineParts(assistantText);
    return {
      id: anchor.id,
      bookmarkKey,
      memberIds,
      index: idx + 1,
      role: "assistant",
      title: assistantParts.headline || resolver.assistantFallback,
      preview: assistantParts.rest,
      tier: barTier(assistantText.length),
    };
  });
}

function readBookmarkMap(): Record<string, string[]> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(SESSION_BOOKMARKS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (Array.isArray(value)) {
        const items = value.filter((item): item is string => typeof item === "string" && item.length > 0);
        if (items.length > 0) clean[key] = items;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function writeBookmarkMap(map: Record<string, string[]>) {
  if (typeof window === "undefined") return;
  try {
    const keys = Object.keys(map);
    if (keys.length > MAX_BOOKMARKED_SESSIONS) {
      for (const staleKey of keys.slice(0, keys.length - MAX_BOOKMARKED_SESSIONS)) {
        delete map[staleKey];
      }
    }
    if (Object.keys(map).length === 0) {
      window.localStorage.removeItem(SESSION_BOOKMARKS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(SESSION_BOOKMARKS_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

export function readSessionBookmarks(sessionId: string): Set<string> {
  if (!sessionId) return new Set();
  const map = readBookmarkMap();
  return new Set(map[sessionId] ?? []);
}

export function toggleSessionBookmark(sessionId: string, bookmarkKey: string): Set<string> {
  const map = readBookmarkMap();
  const next = new Set(map[sessionId] ?? []);
  if (next.has(bookmarkKey)) next.delete(bookmarkKey);
  else next.add(bookmarkKey);

  if (next.size === 0) {
    delete map[sessionId];
  } else {
    // Re-insert so recently updated sessions stay at the tail for LRU eviction.
    delete map[sessionId];
    map[sessionId] = [...next];
  }
  writeBookmarkMap(map);
  return next;
}
