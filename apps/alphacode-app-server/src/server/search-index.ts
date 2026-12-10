import type { SessionKey, SessionStore } from "@alpha/adk-session";
import type { ChatMessage } from "../chat/contracts";
import type { SessionInfo, SessionSearchResult } from "./protocol";
import { archiveSearchMessages } from "./search";

import { matchSearchMessages, searchMessage, searchPattern, type SearchMessage } from "./search-text";

interface CachedArchive { version: string; messages: readonly SearchMessage[]; bytes: number }

/** Server-owned, bounded derived text only. No archives, runtimes or query results retained. */
export function createSessionSearchIndex(store: SessionStore, options: { maxBytes?: number; maxEntries?: number } = {}) {
  const maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
  const maxEntries = options.maxEntries ?? 512;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || !Number.isSafeInteger(maxEntries) || maxEntries < 0) throw new Error("Invalid search cache limits");
  const cache = new Map<string, CachedArchive>();
  let bytes = 0;
  let generation = 0;
  const keyFor = (key: SessionKey) => JSON.stringify([key.namespace, key.id]);
  function remove(key: string) {
    const prior = cache.get(key);
    if (prior) { bytes -= prior.bytes; cache.delete(key); }
  }
  async function archive(key: SessionKey): Promise<readonly SearchMessage[]> {
    const startedGeneration = generation;
    const cacheKey = keyFor(key);
    const prior = cache.get(cacheKey);
    const read = store.readConditional ? await store.readConditional(key, prior?.version) : undefined;
    if (read?.status === "unchanged" && prior) {
      return prior.messages;
    }
    const saved = read?.status === "found" ? read.snapshot : read ? undefined : await store.read(key);
    remove(cacheKey);
    if (!saved) return [];
    const messages = archiveSearchMessages(saved.data).map(searchMessage);
    // Conservative UTF-16 payload accounting plus per-record/key overhead.
    const size = messages.reduce((total, message) => total + 128 + 2 * (message.id.length + message.text.length + (message.callId?.length ?? 0)),
      256 + 2 * (cacheKey.length + (read?.status === "found" ? read.version.length : 0)));
    // Every query scans all sessions. Evict-on-miss LRU would cycle through a
    // corpus larger than the budget and yield zero hits on every later scan.
    // Keep admitted entries stable; updates/deletions/clear free capacity.
    if (startedGeneration === generation && read?.status === "found" && bytes + size <= maxBytes && cache.size < maxEntries) {
      cache.set(cacheKey, { version: read.version, messages, bytes: size }); bytes += size;
    }
    return messages;
  }
  const index = {
    async search(session: SessionInfo, pattern: RegExp, live?: readonly ChatMessage[]) {
      const archived = await archive({ namespace: session.projectId, id: session.id });
      if (!live) return matchSearchMessages(session, archived, pattern);
      // Preserve live conversation IDs and uncommitted messages, but use full
      // archived tool output rather than its clipped display preview.
      const tools = archived.filter(message => message.callId !== undefined);
      const calls = new Set(tools.map(message => message.callId));
      function* combined() {
        for (const message of live ?? []) if (!message.tool || !calls.has(message.tool.callId)) yield searchMessage(message);
        yield* tools;
      }
      return matchSearchMessages(session, combined(), pattern);
    },
    retain(sessions: readonly SessionInfo[]) {
      const keys = new Set(sessions.map(session => keyFor({ namespace: session.projectId, id: session.id })));
      for (const key of cache.keys()) if (!keys.has(key)) remove(key);
    },
    clear() { generation++; cache.clear(); bytes = 0; },
    get stats() { return { entries: cache.size, bytes }; },
  };
  return index;
}

/** Yield between bounded groups so a cold scan can observe HTTP cancellation. */
export async function searchSessions(
  index: ReturnType<typeof createSessionSearchIndex>, sessions: readonly SessionInfo[], query: string,
  signal: AbortSignal, live: (info: SessionInfo) => { session: SessionInfo; messages: readonly ChatMessage[] } | undefined,
): Promise<SessionSearchResult[]> {
  index.retain(sessions);
  const pattern = searchPattern(query);
  const results: SessionSearchResult[] = [];
  let lastYield = performance.now();
  for (let position = 0; position < sessions.length; position++) {
    if (position > 0 && (position % 16 === 0 || performance.now() - lastYield >= 8)) {
      await new Promise<void>(resolve => setImmediate(resolve));
      lastYield = performance.now();
    }
    signal.throwIfAborted();
    const info = sessions[position];
    if (!info) continue;
    const current = live(info);
    const result = await index.search(current?.session ?? info, pattern, current?.messages);
    signal.throwIfAborted();
    if (result) results.push(result);
  }
  return results.sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt));
}
