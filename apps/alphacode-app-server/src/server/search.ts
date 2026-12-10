import type { SessionData } from "@alpha/adk-session";
import type { ChatMessage } from "../chat/contracts";
import { restoreMessages } from "../runtime/history";
import type { SessionInfo, SessionSearchResult } from "./protocol";
import { matchSearchMessages, searchMessage, searchPattern } from "./search-text";

export function archiveSearchMessages(data: SessionData): ChatMessage[] {
  return data.turns.flatMap(turn => {
    const outputs = new Map<string, string>(turn.messages.flatMap(message => message.role === "toolResult"
      ? [[`${message.assistantId}:${message.callId}`, message.content] as const] : []));
    const argumentsById = new Map<string, string>(turn.messages.flatMap(message => message.role === "assistant"
      ? message.toolCalls.map(call => [`${message.id}:${call.id}`, JSON.stringify(call.arguments)] as const) : []));
    // History UI intentionally clips tools; search must use their full stored data.
    return restoreMessages({ ...data, turns: [turn] }).map(message => message.tool ? {
      ...message, text: `${message.text}\n${argumentsById.get(message.id) ?? ""}`,
      tool: { ...message.tool, output: outputs.get(message.id) ?? message.tool.output },
    } : message);
  });
}

export function searchSession(session: SessionInfo, messages: readonly ChatMessage[], query: string): SessionSearchResult | undefined {
  return matchSearchMessages(session, messages.map(searchMessage), searchPattern(query));
}
