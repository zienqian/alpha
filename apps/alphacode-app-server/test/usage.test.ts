import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveUsageProvider } from "../src/usage/provider-resolver";
import { createUsageService } from "../src/usage/service";
import { createUsageRoutes } from "../src/server/usage";

const dirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "alphacode-usage-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    } catch {
      // Ignore transient Windows SQLite WAL handle release delay in tests.
    }
  }
});

describe("resolveUsageProvider", () => {
  test("attributes gateway-prefixed models to upstream vendor", () => {
    expect(resolveUsageProvider("magpie", "antigravity/gemini-3-pro")).toEqual({
      id: "antigravity",
      name: "Antigravity",
      displayModelId: "gemini-3-pro",
    });
    expect(resolveUsageProvider("magpie", "codex/gpt-5.4")).toEqual({
      id: "codex",
      name: "Codex",
      displayModelId: "gpt-5.4",
    });
  });

  test("uses configured provider name for unprefixed custom provider models", () => {
    const names = new Map([["my-anthropic", "Company Anthropic"]]);
    expect(resolveUsageProvider("my-anthropic", "claude-opus-4-6", names)).toEqual({
      id: "my-anthropic",
      name: "Company Anthropic",
      displayModelId: "claude-opus-4-6",
    });
  });

  test("infers vendor from unprefixed model when provider is generic", () => {
    expect(resolveUsageProvider("main", "claude-sonnet-4-6")).toEqual({
      id: "anthropic",
      name: "Anthropic",
      displayModelId: "claude-sonnet-4-6",
    });
    expect(resolveUsageProvider("", "gpt-5.4")).toEqual({
      id: "openai",
      name: "OpenAI",
      displayModelId: "gpt-5.4",
    });
  });
});

describe("usageService + backfill + routes", () => {
  test("aggregates live records, deduplicates backfill against traces and sessions, and serves /api/usage", async () => {
    const dir = makeTempDir();
    const sessionsDbPath = join(dir, "sessions.db");
    const tracesDbPath = join(dir, "traces.db");
    const usageDbPath = join(dir, "usage.db");
    const nowMs = Date.parse("2026-12-18T12:00:00.000Z");

    // Seed traces.db with a run (run-trace-1)
    const tracesDb = new Database(tracesDbPath, { create: true });
    tracesDb.exec(`
      CREATE TABLE trace_runs (
        trace_id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        session_id TEXT NOT NULL,
        started_at REAL NOT NULL,
        status TEXT NOT NULL,
        revision INTEGER NOT NULL,
        summary TEXT NOT NULL,
        body TEXT NOT NULL,
        bytes INTEGER NOT NULL
      );
    `);
    tracesDb.prepare(
      "INSERT INTO trace_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "trace-1",
      "proj-alpha",
      "sess-1",
      nowMs - 2 * 86_400_000,
      "completed",
      1,
      JSON.stringify({ runId: "run-trace-1", startedAtMs: nowMs - 2 * 86_400_000 }),
      JSON.stringify({
        summary: { runId: "run-trace-1", startedAtMs: nowMs - 2 * 86_400_000, namespace: "proj-alpha", sessionId: "sess-1" },
        spans: [
          {
            id: "span-1",
            kind: "model",
            modelCallId: "mc-1",
            provider: "magpie",
            modelId: "codex/gpt-5.4",
            startOffsetMs: 100,
            inputTokens: 1_000_000,
            outputTokens: 100_000,
            cacheReadTokens: 800_000,
          },
        ],
      }),
      512,
    );
    tracesDb.close();

    // Seed sessions.db with TWO turns: one matching run-trace-1 (should be skipped) and one older run-session-2
    const sessionsDb = new Database(sessionsDbPath, { create: true });
    sessionsDb.exec(`
      CREATE TABLE sessions (
        namespace TEXT NOT NULL,
        id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        body TEXT,
        PRIMARY KEY(namespace, id)
      );
    `);
    sessionsDb.prepare(
      "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "proj-alpha",
      "sess-1",
      2,
      0,
      new Date(nowMs - 10 * 86_400_000).toISOString(),
      new Date(nowMs - 2 * 86_400_000).toISOString(),
      JSON.stringify({
        id: "sess-1",
        agentKey: "alphacode-v2:claude-sonnet-4-6",
        updatedAt: new Date(nowMs - 2 * 86_400_000).toISOString(),
        metadata: { alphacode: { version: 1, modelId: "claude-sonnet-4-6" } },
        turns: [
          {
            requestId: "req-1",
            committedAt: new Date(nowMs - 2 * 86_400_000).toISOString(),
            run: {
              runId: "run-trace-1",
              usage: { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 800_000 },
            },
          },
          {
            requestId: "req-2",
            committedAt: new Date(nowMs - 10 * 86_400_000).toISOString(),
            run: {
              runId: "run-session-2",
              usage: { inputTokens: 500_000, outputTokens: 50_000, cacheReadTokens: 400_000 },
            },
          },
        ],
      }),
    );
    sessionsDb.close();

    const service = createUsageService({
      usageDatabasePath: usageDbPath,
      databasePath: sessionsDbPath,
      tracesPath: tracesDbPath,
      configDirectory: dir,
      now: () => nowMs,
    });

    try {
      const firstBackfill = service.backfill();
      expect(firstBackfill.inserted).toBe(2);

      // Idempotent second backfill inserts 0 rows
      const secondBackfill = service.backfill();
      expect(secondBackfill.inserted).toBe(0);

      // Record a live call today
      service.record({
        id: "call:run-live-3:mc-1",
        timestampMs: nowMs - 30 * 60_000,
        source: "chat",
        projectId: "proj-beta",
        sessionId: "sess-2",
        runId: "run-live-3",
        providerId: "magpie",
        modelId: "antigravity/gemini-3-pro",
        inputTokens: 200_000,
        outputTokens: 20_000,
        cacheReadTokens: 100_000,
      });

      const summary = await service.getSummary({ range: "30d", tzOffsetMinutes: 0 });
      expect(summary.bucketKind).toBe("day");
      expect(summary.series).toHaveLength(30);
      expect(summary.totals.calls).toBe(3);
      expect(summary.totals.sessions).toBe(2);
      expect(summary.totals.inputTokens).toBe(1_700_000);
      expect(summary.totals.cacheReadTokens).toBe(1_300_000);
      expect(summary.totals.uncachedInputTokens).toBe(400_000);
      expect(summary.totals.outputTokens).toBe(170_000);
      expect(summary.totals.totalTokens).toBe(1_870_000);
      expect(summary.totals.totalUsd).toBeGreaterThan(0);
      expect(summary.totals.cacheSavingsUsd).toBeGreaterThan(0);
      expect(summary.providers.map(p => p.id).sort()).toEqual(["anthropic", "antigravity", "codex"]);

      // Provider filter narrows down results
      const codexOnly = await service.getSummary({ range: "30d", providerId: "codex", tzOffsetMinutes: 0 });
      expect(codexOnly.totals.calls).toBe(1);
      expect(codexOnly.models).toHaveLength(1);
      expect(codexOnly.models[0]?.modelId).toBe("gpt-5.4");

      // Route handler test
      const route = createUsageRoutes(service);
      const res = await route(
        new Request("http://127.0.0.1/api/usage?range=24h&tzOffsetMinutes=0"),
        new URL("http://127.0.0.1/api/usage?range=24h&tzOffsetMinutes=0"),
      );
      expect(res?.status).toBe(200);
      const json = await res?.json() as { bucketKind: string; series: unknown[]; totals: { calls: number } };
      expect(json.bucketKind).toBe("hour");
      expect(json.series).toHaveLength(24);
      expect(json.totals.calls).toBe(1);

      await expect(route(
        new Request("http://127.0.0.1/api/usage?range=invalid"),
        new URL("http://127.0.0.1/api/usage?range=invalid"),
      )).rejects.toMatchObject({ status: 400, code: "INVALID_USAGE_RANGE" });
    } finally {
      service.close();
    }
  });

  test("does not treat internal router agentKey strings as model IDs during backfill and repairs legacy rows", async () => {
    const dir = makeTempDir();
    const sessionsDbPath = join(dir, "sessions.db");
    const usageDbPath = join(dir, "usage.db");
    const nowMs = Date.parse("2026-12-18T12:00:00.000Z");

    const sessionsDb = new Database(sessionsDbPath, { create: true });
    sessionsDb.exec(`
      CREATE TABLE sessions (
        namespace TEXT NOT NULL,
        id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        body TEXT,
        PRIMARY KEY(namespace, id)
      );
    `);
    sessionsDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "personal:alfi",
      "alfi-1",
      1,
      0,
      new Date(nowMs - 86_400_000).toISOString(),
      new Date(nowMs - 86_400_000).toISOString(),
      JSON.stringify({
        id: "alfi-1",
        agentKey: "alphacode-alfi-router-v1",
        updatedAt: new Date(nowMs - 86_400_000).toISOString(),
        metadata: {},
        turns: [{
          requestId: "req-alfi-1",
          committedAt: new Date(nowMs - 86_400_000).toISOString(),
          run: { runId: "run-alfi-1", usage: { inputTokens: 1000, outputTokens: 200 } },
        }],
      }),
    );
    sessionsDb.close();

    const service = createUsageService({
      usageDatabasePath: usageDbPath,
      databasePath: sessionsDbPath,
      configDirectory: dir,
      now: () => nowMs,
    });

    try {
      // Simulate an already-backfilled legacy row with internal agentKey
      service.record({
        id: "session:main:personal:bot:bot-1:req-old",
        timestampMs: nowMs - 2 * 86_400_000,
        source: "chat",
        projectId: "personal:bot",
        sessionId: "bot-1",
        providerId: "",
        modelId: "alphacode-bot-router-v1",
        inputTokens: 500,
        outputTokens: 100,
      });

      service.backfill();
      const summary = await service.getSummary({ range: "30d", tzOffsetMinutes: 0 });
      expect(summary.models).toEqual([]);
      expect(summary.totals.totalTokens).toBe(0);
    } finally {
      service.close();
    }
  });
});
