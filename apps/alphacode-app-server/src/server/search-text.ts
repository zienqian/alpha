import type { ChatMessage } from "../chat/contracts";
import type { SessionInfo, SessionSearchResult } from "./protocol";

export interface SearchMessage {
  readonly id: string;
  readonly role: ChatMessage["role"];
  readonly text: string;
  readonly callId?: string;
}

export function searchMessage(message: ChatMessage): SearchMessage {
  return { id: message.id, role: message.role, callId: message.tool?.callId,
    text: [message.text, ...(message.attachments?.map(item => item.name) ?? []),
      message.tool?.description, message.tool?.command, message.tool?.path, message.tool?.output,
      message.tool?.error].filter(Boolean).join("\n").replace(/\s+/g, " ") };
}

export function matchSearchMessages(session: SessionInfo, messages: Iterable<SearchMessage>, pattern: RegExp): SessionSearchResult | undefined {
  const snippets: SessionSearchResult["snippets"] = [];
  let matchCount = 0;
  for (const message of messages) {
    const match = pattern.exec(message.text);
    if (!match) continue;
    matchCount++;
    if (snippets.length >= 3) continue;
    const start = Math.max(0, match.index - 48);
    const end = Math.min(message.text.length, Math.max(start + 180, match.index + match[0].length + 48));
    snippets.push({ messageId: message.id, role: message.role,
      text: `${start ? "…" : ""}${message.text.slice(start, end)}${end < message.text.length ? "…" : ""}` });
  }
  if (!matchCount && !pattern.test(session.title) && !pattern.test(session.workspaceRoot)) return undefined;
  return { session, snippets, matchCount };
}

export function searchPattern(query: string): RegExp {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
}
