import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, type AgentOptions, type Message, type Tool } from "@alpha/adk/core";
import {
  buildIndexMarkdown,
  createMemoryPlugin,
  parseTopicMarkdown,
  runAutoDream,
  runAutoExtract,
  sanitizeMemoryText,
  sanitizeScopeSegment,
  serializeTopicMarkdown,
  slugifyTopic,
  truncateIndexMarkdown,
  type MemoryScope,
} from "../src/index";
import { createFsMemoryStore } from "../src/fs/index";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "alpha-memory-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

type MockModel = NonNullable<AgentOptions<undefined>["model"]>;

function createMockModel(
  handler: (input: Parameters<MockModel["stream"]>[0], callIndex: number) => {
    text?: string;
    toolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[];
  },
): MockModel {
  let index = 0;
  return {
    provider: "mock",
    modelId: "mock-1",
    async generate() { throw new Error("Kernel should use stream"); },
    async *stream(input) {
      const response = handler(input, index++);
      const calls = response.toolCalls ?? [];
      if (response.text) yield { type: "text-delta", text: response.text };
      yield {
        type: "finish",
        result: {
          outcome: calls.length ? "tool_calls" : "completed",
          text: response.text ?? "",
          toolCalls: calls.map(c => ({ id: c.id, name: c.name, arguments: c.arguments })),
          finishReason: calls.length ? "tool_calls" : "stop",
        },
      };
    },
  };
}

describe("@alpha/memory (pure Claude Code design)", () => {
  test("frontmatter serialization, 200-line MEMORY.md compaction, and secret sanitization", () => {
    const md = serializeTopicMarkdown({
      name: "Bun Baseline: v1.4",
      description: "Pin Bun 1.4.4 for bun:sqlite WAL",
      type: "project",
      body: "Always run `bun run verify` offline.",
    });
    const scope: MemoryScope = { type: "project", id: "alpha" };
    const parsed = parseTopicMarkdown(md, { scope, slug: "bun-baseline", path: "bun-baseline.md", updatedAt: "2026-11-26" });
    expect(parsed.name).toBe("Bun Baseline: v1.4");
    expect(parsed.description).toBe("Pin Bun 1.4.4 for bun:sqlite WAL");
    expect(parsed.type).toBe("project");
    expect(parsed.body).toBe("Always run `bun run verify` offline.");

    expect(slugifyTopic("中文标题")).toMatch(/^topic-[0-9a-f]{8}$/);
    expect(slugifyTopic("Deploy & Release Rules")).toBe("deploy-release-rules");

    const huge = Array.from({ length: 260 }, (_, i) => `- Entry ${i + 1}`).join("\n");
    const clipped = truncateIndexMarkdown(huge, 200, 12 * 1024);
    expect(clipped.truncated).toBe(true);
    expect(clipped.content.split("\n").length).toBe(200);

    const dirty = "Use sk-proj-1234567890abcdefghijklmnop and GITHUB_TOKEN=ghp_1234567890abcdefghijkl with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmno";
    const scrubbed = sanitizeMemoryText(dirty);
    expect(scrubbed.redactedCount).toBeGreaterThanOrEqual(3);
    expect(scrubbed.text).not.toContain("sk-proj-");
    expect(scrubbed.text).not.toContain("ghp_");
    expect(scrubbed.text).not.toContain("eyJhbGci");

    expect(() => sanitizeScopeSegment("../escape")).toThrow();
  });

  test("filesystem store uses flat <slug>.md layout and reads/migrates legacy topics/<slug>.md", async () => {
    const dir = await makeTempDir();
    const store = createFsMemoryStore(join(dir, "memory"));
    const scope: MemoryScope = { type: "project", id: "alpha" };

    // Seed a legacy topics/<slug>.md file
    const legacyDir = join(store.scopeDir(scope), "topics");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, "old-rule.md"),
      serializeTopicMarkdown({
        name: "Legacy Rule",
        description: "Loaded from topics/",
        type: "feedback",
        body: "Keep legacy readable.",
      }),
      "utf8",
    );

    const listedLegacy = await store.listTopics(scope);
    expect(listedLegacy.map(t => t.path)).toEqual(["topics/old-rule.md"]);

    // Updating migrates it to flat <slug>.md and cleans legacy copy
    const migrated = await store.writeTopic(scope, {
      slug: "old-rule",
      name: "Migrated Rule",
      description: "Now flat beside MEMORY.md",
      type: "feedback",
      body: "Flat Claude Code layout.",
    });
    expect(migrated.path).toBe("old-rule.md");

    const index = await store.rebuildIndex(scope);
    expect(index).toContain("[Migrated Rule](old-rule.md)");
    const listedAfter = await store.listTopics(scope);
    expect(listedAfter.map(t => t.path)).toEqual(["old-rule.md"]);

    expect(await store.deleteTopic(scope, "old-rule")).toBe(true);
    expect(await store.readTopic(scope, "old-rule")).toBeUndefined();
  });

  test("createMemoryPlugin registers zero tools, freezes <auto_memory> with exact directory paths, and tracks native edit_file writes", async () => {
    const dir = await makeTempDir();
    const store = createFsMemoryStore(join(dir, "memory"));
    const userScope: MemoryScope = { type: "user", id: "default" };
    const projectScope: MemoryScope = { type: "project", id: "alpha" };

    await store.writeTopic(userScope, {
      slug: "style",
      name: "Reply Style",
      description: "Concise Chinese replies",
      type: "user",
      body: "Keep replies concise.",
    });
    await store.rebuildIndex(userScope);

    const projectDir = store.scopeDir(projectScope);
    const targetMemoryFile = join(projectDir, "bun-rule.md");

    const editFileStub: Tool<undefined> = {
      info: {
        name: "edit_file",
        description: "stub edit_file",
        effect: "write",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
      prepare(raw) {
        return {
          arguments: raw,
          execute: () => JSON.stringify({ ok: true, data: { path: String(raw.path) } }),
        };
      },
    };

    const handle = createMemoryPlugin({
      store,
      readScopes: [userScope, projectScope],
      writeScope: projectScope,
      writableScopes: [projectScope, userScope],
      writeMode: "direct",
    });

    const seenToolNames: string[][] = [];
    const seenInjectedBlocks: string[] = [];

    const agent = await createAgent({
      instructions: "Test coding agent.",
      model: createMockModel((input, idx) => {
        seenToolNames.push((input.tools ?? []).map(t => t.name));
        const memMsg = input.messages.find(m => m.role === "user" && m.content.includes("<auto_memory>"));
        if (memMsg?.role === "user") seenInjectedBlocks.push(memMsg.content);
        if (idx === 0) {
          return {
            toolCalls: [{ id: "c1", name: "edit_file", arguments: { path: targetMemoryFile } }],
          };
        }
        return { text: "Saved directly via edit_file." };
      }),
      tools: [editFileStub],
      plugins: [handle.plugin],
    });

    const res1 = await agent.prompt("Remember this project rule.");
    expect(res1.status).toBe("completed");
    // Zero memory_* custom tools registered
    expect(seenToolNames[0]).toEqual(["edit_file"]);
    // Frozen prompt contains exact memory directory paths and frozen index
    expect(seenInjectedBlocks[0]).toContain(projectDir);
    expect(seenInjectedBlocks[0]).toContain("Concise Chinese replies");
    expect(seenInjectedBlocks[0]).not.toContain("readSkill");
    expect(seenInjectedBlocks[0]).not.toContain("alphacode memory");
    // Native edit_file inside project memory dir sets wroteInLastRun()
    expect(handle.wroteInLastRun()).toBe(true);

    // Mutate MEMORY.md on disk — next turn in same session must still see identical frozen block for KV cache stability
    await store.writeIndex(userScope, "# Changed mid-session\n");
    const res2 = await agent.prompt("Second turn without memory write.");
    expect(res2.status).toBe("completed");
    expect(seenInjectedBlocks[seenInjectedBlocks.length - 1]).toBe(seenInjectedBlocks[0]);
    expect(handle.wroteInLastRun()).toBe(false);
  });

  test("runAutoExtract uses tail window for long conversations, skips if main agent already wrote, and updates MEMORY.md directly", async () => {
    const dir = await makeTempDir();
    const store = createFsMemoryStore(join(dir, "memory"));
    const scope: MemoryScope = { type: "project", id: "alpha" };

    // 1. Race prevention: main agent already wrote
    const skipped = await runAutoExtract({
      store,
      scope,
      sessionKey: "alpha:s0",
      sessionRevision: 1,
      messages: [{ id: "u0", role: "user", content: "Never auto push." }],
      alreadyWroteInRun: true,
      runModel: async () => { throw new Error("Should not call model when main agent already wrote"); },
      signal: new AbortController().signal,
    });
    expect(skipped.status).toBe("skipped");
    expect(skipped.reason).toBe("main_agent_already_wrote");

    // 2. Tail-window extraction: >24k old filler followed by recent critical correction
    const oldFiller: Message[] = Array.from({ length: 16 }, (_, idx) => ({
      id: `old-${idx}`,
      role: "user" as const,
      content: `Old filler turn ${idx}: ${"x".repeat(2000)}`,
    }));
    const recentCorrection: Message = {
      id: "recent-1",
      role: "user",
      content: "CRITICAL_TAIL_RULE: Always run bun run check:repo before pushing, never commit sk-1234567890abcdefghijklmnop.",
    };

    let seenPrompt = "";
    const extracted = await runAutoExtract({
      store,
      scope,
      sessionKey: "alpha:s1",
      sessionRevision: 3,
      messages: [...oldFiller, recentCorrection],
      runModel: async prompt => {
        seenPrompt = prompt;
        return JSON.stringify({
          skip: false,
          upserts: [{
            slug: "pre-push-hygiene",
            name: "Pre-push Hygiene",
            description: "Always run bun run check:repo before pushing",
            type: "feedback",
            body: "Run `bun run check:repo` before pushing.",
          }],
          deletes: [],
        });
      },
      signal: new AbortController().signal,
      nowIso: "2026-12-26T10:00:00.000Z",
    });

    expect(extracted.status).toBe("extracted");
    expect(extracted.upsertedTopics).toEqual(["pre-push-hygiene"]);
    // Tail correction MUST be present in extractor prompt, and secret MUST be redacted
    expect(seenPrompt).toContain("CRITICAL_TAIL_RULE");
    expect(seenPrompt).not.toContain("sk-1234567890abcdefghijklmnop");
    expect(seenPrompt).toContain("[REDACTED]");

    const saved = await store.readTopic(scope, "pre-push-hygiene");
    expect(saved?.path).toBe("pre-push-hygiene.md");
    const index = await store.readIndex(scope);
    expect(index).toContain("[Pre-push Hygiene](pre-push-hygiene.md)");

    // 3. Idempotent watermark skips duplicate revision
    const dup = await runAutoExtract({
      store,
      scope,
      sessionKey: "alpha:s1",
      sessionRevision: 3,
      messages: [recentCorrection],
      runModel: async () => { throw new Error("Should skip already extracted revision"); },
      signal: new AbortController().signal,
    });
    expect(dup.status).toBe("skipped");
    expect(dup.reason).toBe("already_extracted");
  });

  test("runAutoDream enforces session/time gates, lockfile mutual exclusion, and consolidates topics", async () => {
    const dir = await makeTempDir();
    const store = createFsMemoryStore(join(dir, "memory"));
    const scope: MemoryScope = { type: "project", id: "alpha" };

    await store.writeTopic(scope, {
      slug: "dup-a",
      name: "Test Rule A",
      description: "Run bun test",
      type: "feedback",
      body: "Always run bun test.",
    });
    await store.writeTopic(scope, {
      slug: "dup-b",
      name: "Test Rule B",
      description: "Run bun test offline",
      type: "feedback",
      body: "Always run bun test offline.",
    });
    await store.writeDreamState(scope, { sessionsSinceDream: 2 });

    // Gate 1: below session threshold
    const below = await runAutoDream({
      store,
      scope,
      leaseOwner: "worker-1",
      minSessions: 5,
      runModel: async () => { throw new Error("Should not run below threshold"); },
      signal: new AbortController().signal,
      nowIso: "2026-12-26T10:00:00.000Z",
    });
    expect(below.status).toBe("skipped");
    expect(below.reason).toBe("below_session_threshold");

    // Gate 3: active lock held by another owner blocks
    await store.writeDreamState(scope, { sessionsSinceDream: 6 });
    expect(await store.acquireDreamLock(scope, "other-process", 60_000, Date.parse("2026-12-26T10:00:00.000Z"))).toBe(true);
    const busy = await runAutoDream({
      store,
      scope,
      leaseOwner: "worker-1",
      minSessions: 5,
      runModel: async () => { throw new Error("Should not run while locked"); },
      signal: new AbortController().signal,
      nowIso: "2026-12-26T10:00:10.000Z",
    });
    expect(busy.status).toBe("busy");
    await store.releaseDreamLock(scope, "other-process");

    // Full 4-phase consolidation runs cleanly
    const completed = await runAutoDream({
      store,
      scope,
      leaseOwner: "worker-1",
      minSessions: 5,
      minIntervalHours: 24,
      runModel: async () => JSON.stringify({
        upserts: [{
          slug: "testing-rule",
          name: "Offline Testing Rule",
          description: "Always run bun test offline",
          type: "feedback",
          body: "Always run `bun test` with offline fixtures.",
        }],
        deletes: ["dup-a", "dup-b"],
      }),
      signal: new AbortController().signal,
      nowIso: "2026-12-26T10:01:00.000Z",
    });
    expect(completed.status).toBe("completed");
    expect(completed.sessionsConsolidated).toBe(6);
    expect(completed.upsertedTopics).toEqual(["testing-rule"]);
    expect(completed.deletedTopics.sort()).toEqual(["dup-a", "dup-b"]);

    const indexOnDisk = await readFile(join(store.scopeDir(scope), "MEMORY.md"), "utf8");
    expect(indexOnDisk).toContain("[Offline Testing Rule](testing-rule.md)");
    expect(indexOnDisk).not.toContain("dup-a");

    // Gate 2: cooldown active immediately after dream
    await store.writeDreamState(scope, { lastDreamAt: "2026-12-26T10:01:00.000Z", sessionsSinceDream: 10 });
    const cooled = await runAutoDream({
      store,
      scope,
      leaseOwner: "worker-1",
      minSessions: 5,
      minIntervalHours: 24,
      runModel: async () => { throw new Error("Should respect cooldown"); },
      signal: new AbortController().signal,
      nowIso: "2026-12-26T12:00:00.000Z",
    });
    expect(cooled.status).toBe("skipped");
    expect(cooled.reason).toBe("cooldown_active");

    // buildIndexMarkdown respects line/byte cap
    const built = buildIndexMarkdown(scope, [{
      scope,
      slug: "testing-rule",
      path: "testing-rule.md",
      name: "Offline Testing Rule",
      description: "Always run bun test offline",
      type: "feedback",
      updatedAt: "2026-12-26",
    }]);
    expect(built).toContain("## Feedback");
  });
});
