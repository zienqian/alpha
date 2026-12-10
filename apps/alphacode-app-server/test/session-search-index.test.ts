import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { createSqliteSessionStore } from "@alpha/adk-session/sqlite";
import { createMemorySessionStore, type SessionData, type SessionStore } from "@alpha/adk-session";
import { archiveSearchMessages, searchSession } from "../src/server/search";
import { createSessionSearchIndex, searchSessions } from "../src/server/search-index";
import { searchPattern } from "../src/server/search-text";
import { encodeAttachmentInput } from "../src/input";
import type { ChatMessage } from "../src/chat/contracts";

const info = { id: "session", projectId: "project", title: "普通会话", workspaceRoot: "/workspace/project", updatedAt: "", status: "ready" };
const key = { namespace: info.projectId, id: info.id };
function seed(id = info.id, text = "Archive A+B 尾部词") : SessionData {
  return { formatVersion: 1, id, agentKey: "test", title: "普通会话", metadata: {},
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", pending: null,
    turns: [{ requestId: "request", inputHash: "a".repeat(64), committedRevision: 2,
      committedAt: "2026-01-01T00:00:00.000Z", historyStatus: "ready", run: { runId: "run", status: "completed", text },
      messages: [
        { id: "user", role: "user", content: encodeAttachmentInput("查找\n\t内容", [{ id: "abcdef12", name: "附件.txt", mediaType: "text/plain", size: 1 }]) },
        { id: "assistant-tool", role: "assistant", text: "", outcome: "tool_calls", finishReason: "tool_calls", toolCalls: [
          { id: "call", name: "read_file", arguments: { path: "archive.txt", deep: "完整参数词" } },
        ] },
        { id: "result", role: "toolResult", assistantId: "assistant-tool", callId: "call", execution: "succeeded", content: JSON.stringify({ ok: true, data: { content: `${"x".repeat(20000)}深层输出` } }) },
        { id: "assistant", role: "assistant", text, outcome: "completed", finishReason: "stop", toolCalls: [] },
      ],
    }] };
}
async function insert(store: SessionStore, data = seed(), namespace = key.namespace) {
  const input = { namespace, id: data.id };
  await store.create(input, { ...data, turns: [] });
  await store.compareAndSet(input, 0, { ...data, turns: [] });
  await store.compareAndSet(input, 1, data);
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "alpha-search-index-"));
  const filename = join(root, "sessions.db");
  const store = await createSqliteSessionStore({ filename });
  return { store, filename, async [Symbol.asyncDispose]() {
    await store.close();
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("alpha-search-index-")) throw new Error("Unsafe cleanup");
    await rm(root, { recursive: true, force: true });
  } };
}

test("cached search preserves literal Unicode, whitespace, attachments, full tools, title and snippet semantics", async () => {
  await using f = await fixture();
  const data = seed(); await insert(f.store, data);
  let found = 0, unchanged = 0;
  const wrapped: SessionStore = { ...f.store, async readConditional(input, version) {
    const result = await f.store.readConditional?.(input, version);
    if (!result) throw new Error("conditional reads unavailable");
    if (result.status === "found") found++; else if (result.status === "unchanged") unchanged++;
    return result;
  } };
  const index = createSessionSearchIndex(wrapped);
  const queries = ["A+B", "archive", "尾部词", "深层输出", "完整参数词", "附件.txt", "查找 内容", "read_file", "普通会话", "/workspace", "absent", "[x]", "K", "ſ"];
  for (const query of queries) expect(await index.search(info, searchPattern(query))).toEqual(searchSession(info, archiveSearchMessages(data), query));
  expect(found).toBe(1); expect(unchanged).toBe(queries.length - 1);
  expect(index.stats.entries).toBe(1);
});

test("live text is never cached, live tools use full archives without duplicate counts", async () => {
  await using f = await fixture(); await insert(f.store);
  const index = createSessionSearchIndex(f.store);
  const tools = archiveSearchMessages(seed()).filter(message => message.tool);
  const live: ChatMessage[] = [{ id: "live", role: "user", text: "live-first" }, ...tools.map(message => ({ ...message, tool: message.tool ? { ...message.tool, output: "clipped" } : undefined }))];
  expect((await index.search(info, searchPattern("live-first"), live))?.snippets[0]?.messageId).toBe("live");
  expect((await index.search(info, searchPattern("深层输出"), live))?.matchCount).toBe(1);
  expect(await index.search(info, searchPattern("Archive A+B"), live)).toBeUndefined();
  const changed = [{ id: "live", role: "user" as const, text: "live-next" }];
  expect(await index.search(info, searchPattern("live-first"), changed)).toBeUndefined();
  expect((await index.search(info, searchPattern("live-next"), changed))?.matchCount).toBe(1);
});

test("search refreshes same-timestamp updates, raw external edits and deletion, and never hides corruption", async () => {
  await using f = await fixture(); await insert(f.store);
  const index = createSessionSearchIndex(f.store);
  expect(await index.search(info, searchPattern("Archive A+B"))).toBeDefined();
  await f.store.compareAndSet(key, 2, seed(info.id, "local-change"));
  expect(await index.search(info, searchPattern("Archive A+B"))).toBeUndefined();
  expect(await index.search(info, searchPattern("local-change"))).toBeDefined();
  const external = new Database(f.filename);
  try {
    external.query("UPDATE sessions SET body=? WHERE id=?").run(JSON.stringify(seed(info.id, "external-change")), info.id);
    expect(await index.search(info, searchPattern("local-change"))).toBeUndefined();
    expect(await index.search(info, searchPattern("external-change"))).toBeDefined();
    external.query("UPDATE sessions SET body=? WHERE id=?").run("{broken", info.id);
    await expect(index.search(info, searchPattern("external-change"))).rejects.toMatchObject({ code: "SESSION_FORMAT_INVALID" });
    external.query("UPDATE sessions SET body=? WHERE id=?").run(JSON.stringify(seed()), info.id);
  } finally { external.close(); }
  expect(await index.search(info, searchPattern("Archive A+B"))).toBeDefined();
  await f.store.compareAndSet(key, 3, null);
  expect(await index.search(info, searchPattern("Archive A+B"))).toBeUndefined();
  expect(index.stats.entries).toBe(0);
});

test("cache separates namespaces and enforces entry, byte and oversize limits without dropping results", async () => {
  await using f = await fixture();
  await insert(f.store); await insert(f.store, seed(), "other");
  const index = createSessionSearchIndex(f.store, { maxEntries: 1, maxBytes: 100000 });
  expect(await index.search(info, searchPattern("Archive A+B"))).toBeDefined();
  expect(await index.search({ ...info, projectId: "other" }, searchPattern("Archive A+B"))).toBeDefined();
  expect(index.stats.entries).toBe(1); expect(index.stats.bytes).toBeLessThanOrEqual(100000);
  index.retain([{ ...info, projectId: "other" }]); expect(index.stats.entries).toBe(0);
  const tooSmall = createSessionSearchIndex(f.store, { maxBytes: 20 });
  expect(await tooSmall.search(info, searchPattern("深层输出"))).toBeDefined();
  expect(tooSmall.stats).toEqual({ entries: 0, bytes: 0 });
  const noCache = createSessionSearchIndex(f.store, { maxEntries: 0 });
  expect(await noCache.search(info, searchPattern("深层输出"))).toBeDefined();
  expect(noCache.stats.entries).toBe(0);
});

test("custom stores without conditional reads remain fresh and clear prevents in-flight retention", async () => {
  const store = createMemorySessionStore();
  try {
    await insert(store);
    const index = createSessionSearchIndex(store);
    expect(await index.search(info, searchPattern("Archive A+B"))).toBeDefined();
    await store.compareAndSet(key, 2, seed(info.id, "changed"));
    expect(await index.search(info, searchPattern("Archive A+B"))).toBeUndefined();
    expect(await index.search(info, searchPattern("changed"))).toBeDefined();
    expect(index.stats.entries).toBe(0);
  } finally { await store.close(); }
  await using f = await fixture(); await insert(f.store);
  const index = createSessionSearchIndex(f.store);
  const searching = index.search(info, searchPattern("Archive A+B"));
  index.clear();
  expect(await searching).toBeDefined();
  expect(index.stats).toEqual({ entries: 0, bytes: 0 });
});

test("full scans exceeding the cache budget retain hits instead of evicting every prior archive", async () => {
  await using f = await fixture(); await insert(f.store); await insert(f.store, seed("second"));
  const found: string[] = [];
  const wrapped: SessionStore = { ...f.store, async readConditional(input, version) {
    const result = await f.store.readConditional?.(input, version);
    if (!result) throw new Error("conditional reads unavailable");
    if (result.status === "found") found.push(input.id);
    return result;
  } };
  const index = createSessionSearchIndex(wrapped, { maxEntries: 1 });
  for (let scan = 0; scan < 3; scan++) {
    expect(await index.search(info, searchPattern("深层输出"))).toBeDefined();
    expect(await index.search({ ...info, id: "second" }, searchPattern("深层输出"))).toBeDefined();
  }
  expect(found).toEqual([info.id, "second", "second", "second"]);
  const perEntryBytes = index.stats.bytes;
  const bounded = createSessionSearchIndex(wrapped, { maxEntries: 10, maxBytes: perEntryBytes + 100 });
  for (let scan = 0; scan < 3; scan++) {
    await bounded.search(info, searchPattern("深层输出"));
    await bounded.search({ ...info, id: "second" }, searchPattern("深层输出"));
    expect(bounded.stats.entries).toBe(1);
    expect(bounded.stats.bytes).toBeLessThanOrEqual(perEntryBytes + 100);
  }
  bounded.clear(); expect(bounded.stats).toEqual({ entries: 0, bytes: 0 });
});

test("search scans yield to cancellation and preserve updated-time ordering without opening runtimes", async () => {
  const store = createMemorySessionStore();
  try {
    const sessions = [];
    for (let position = 0; position < 40; position++) {
      const id = `s${position}`;
      await insert(store, seed(id));
      sessions.push({ ...info, id, updatedAt: String(position).padStart(3, "0") });
    }
    let reads = 0;
    const index = createSessionSearchIndex({ ...store, async read(input) { reads++; return store.read(input); } });
    const abort = new AbortController();
    setImmediate(() => abort.abort(new Error("search cancelled")));
    await expect(searchSessions(index, sessions, "深层输出", abort.signal, () => undefined)).rejects.toThrow("search cancelled");
    expect(reads).toBeGreaterThan(0); expect(reads).toBeLessThan(sessions.length);
    const results = await searchSessions(index, sessions, "深层输出", new AbortController().signal, () => undefined);
    expect(results).toHaveLength(40);
    expect(results[0]?.session.id).toBe("s39");
    expect(results.at(-1)?.session.id).toBe("s0");
  } finally { await store.close(); }
});
