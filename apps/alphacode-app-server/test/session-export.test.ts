import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "../src/application";
import type { ChatMessage } from "../src/chat/contracts";
import type { AppConfig } from "../src/config";
import {
  exportSessionTranscript,
  redactSensitiveText,
  suggestExportFilename,
  type SessionExportSource,
} from "../src/runtime/session-export";
import { startServer } from "../src/server/server";
import { serverPaths } from "../src/server/storage";
import { textResponse } from "./helpers";

function sampleSource(): SessionExportSource {
  const messages: ChatMessage[] = [
    {
      id: "u1",
      role: "user",
      text: "Fix auth retry with token sk-ant-api03-1234567890abcdef1234567890 and Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789",
      attachments: [
        {
          id: "att-1",
          name: "trace.log",
          mediaType: "text/plain",
          size: 2048,
          path: "/secret/host/path/trace.log",
        },
      ],
    },
    {
      id: "t1",
      role: "tool",
      text: "run_command",
      tool: {
        id: "t1",
        assistantId: "a1",
        callId: "c1",
        name: "run_command",
        description: "Run auth unit tests",
        descriptionSource: "model",
        command: "API_KEY=supersecretvalue123 bun test auth.test.ts",
        target: "auth.test.ts",
        status: "succeeded",
        output: "```ts\nconst ok = true;\n```\nGITHUB_TOKEN=ghp_1234567890abcdef1234567890abcdef",
        exitCode: 0,
      },
    },
    {
      id: "t2",
      role: "tool",
      text: "edit_file",
      tool: {
        id: "t2",
        assistantId: "a1",
        callId: "c2",
        name: "edit_file",
        description: "Update retry delay",
        descriptionSource: "model",
        path: "src/auth.ts",
        target: "src/auth.ts",
        status: "succeeded",
        diff: {
          added: 1,
          removed: 1,
          lines: [
            { kind: "remove", text: "const delay = 100;" },
            { kind: "add", text: "const delay = 250;" },
          ],
        },
      },
    },
    {
      id: "a1",
      role: "assistant",
      text: "Updated the retry backoff and verified `auth.test.ts` passes.",
      completion: { durationMs: 3400, completedAt: 1700000000000, status: "completed" },
    },
  ];

  return {
    sessionId: "sess-abc12345",
    title: "Fix Auth Retry & Backoff!",
    workspaceRoot: "/workspace/my-repo",
    modelId: "claude-sonnet-4-5",
    updatedAt: "2026-12-10T08:00:00.000Z",
    permissionMode: "auto",
    interactionMode: "default",
    reasoningEffort: "medium",
    worktree: {
      path: "/workspace/.worktrees/auth-fix",
      branch: "alphacode/auth-fix",
      baseBranch: "main",
      baseCommit: "abcdef1",
      repoRoot: "/workspace/my-repo",
      createdAt: "2026-12-10T07:50:00.000Z",
    },
    sessionUsage: {
      inputTokens: 10_000,
      outputTokens: 1_500,
      totalTokens: 11_500,
      turns: 2,
      cacheReadTokens: 8_000,
      costUsd: 0.042,
      cacheSavingsUsd: 0.0216,
    },
    plan: {
      updatedAt: "2026-12-10T07:55:00.000Z",
      explanation: "Roll out bounded retry delay",
      items: [
        { id: "p1", step: "Inspect auth retry loop", status: "completed" },
        { id: "p2", step: "Update delay and re-run tests", status: "in_progress" },
      ],
    },
    messages,
  };
}

test("redactSensitiveText scrubs common API keys, tokens, PEM blocks, and credential URLs", () => {
  const sample = [
    "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456",
    "AWS: AKIAIOSFODNN7EXAMPLE",
    "URL: https://alice:s3cr3tpass@example.com/repo.git",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    "Keep env placeholder: API_KEY=${MY_API_KEY}",
  ].join("\n");

  const result = redactSensitiveText(sample);
  expect(result.count).toBeGreaterThanOrEqual(4);
  expect(result.text).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz");
  expect(result.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
  expect(result.text).not.toContain("alice:s3cr3tpass");
  expect(result.text).not.toContain("MIIEowIBAAKCAQEA");
  expect(result.text).toContain("[REDACTED_PRIVATE_KEY]");
  expect(result.text).toContain("https://[REDACTED]@example.com/repo.git");
  expect(result.text).toContain("API_KEY=${MY_API_KEY}");
});

test("suggestExportFilename sanitizes title and falls back to session id for non-ASCII titles", () => {
  expect(suggestExportFilename("Fix Auth Retry & Backoff!", "sess-abc12345", "markdown", "2026-12-10T09:00:00Z"))
    .toBe("fix-auth-retry-backoff-2026-12-10.md");
  expect(suggestExportFilename("修复认证重试", "sess-abc12345", "json", "2026-12-10T09:00:00Z"))
    .toBe("session-sess-abc-2026-12-10.json");
});

test("exportSessionTranscript renders Markdown with metadata, plan, diffs, safe fences, and redaction", () => {
  const result = exportSessionTranscript(sampleSource(), {
    format: "markdown",
    includeTools: true,
    includeToolOutputs: true,
    redactSecrets: true,
    exportedAt: "2026-12-10T09:00:00.000Z",
  });

  expect(result.format).toBe("markdown");
  expect(result.filename).toBe("fix-auth-retry-backoff-2026-12-10.md");
  expect(result.mimeType).toBe("text/markdown; charset=utf-8");
  expect(result.stats.userMessages).toBe(1);
  expect(result.stats.assistantMessages).toBe(1);
  expect(result.stats.toolCalls).toBe(2);
  expect(result.stats.redactedCount).toBeGreaterThanOrEqual(4);

  expect(result.content).toContain("# Fix Auth Retry & Backoff!");
  expect(result.content).toContain("`alphacode/auth-fix` (base: `main`)");
  expect(result.content).toContain("80% cache hit");
  expect(result.content).toContain("## Task Plan");
  expect(result.content).toContain("- [x] Inspect auth retry loop");
  expect(result.content).toContain("- [>] Update delay and re-run tests");
  expect(result.content).toContain("````text");
  expect(result.content).toContain("-const delay = 100;");
  expect(result.content).toContain("+const delay = 250;");
  expect(result.content).not.toContain("sk-ant-api03-1234567890");
  expect(result.content).not.toContain("supersecretvalue123");
  expect(result.content).not.toContain("ghp_1234567890");
  expect(result.content).not.toContain("/secret/host/path/trace.log");
});

test("exportSessionTranscript respects includeTools, includeToolOutputs, and redactSecrets toggles in JSON mode", () => {
  const noOutputs = exportSessionTranscript(sampleSource(), {
    format: "json",
    includeTools: true,
    includeToolOutputs: false,
    redactSecrets: false,
    exportedAt: "2026-12-10T09:00:00.000Z",
  });

  expect(noOutputs.mimeType).toBe("application/json; charset=utf-8");
  expect(noOutputs.stats.redactedCount).toBe(0);
  const parsed = JSON.parse(noOutputs.content) as {
    schemaVersion: number;
    messages: Array<{ role: string; attachments?: Array<Record<string, unknown>>; tool?: Record<string, unknown> }>;
  };
  expect(parsed.schemaVersion).toBe(1);
  expect(parsed.messages[0]?.attachments?.[0]?.path).toBeUndefined();
  expect(parsed.messages[1]?.tool?.output).toBeUndefined();
  expect(parsed.messages[2]?.tool?.diff).toContain("+const delay = 250;");

  const noTools = exportSessionTranscript(sampleSource(), {
    format: "markdown",
    includeTools: false,
    exportedAt: "2026-12-10T09:00:00.000Z",
  });
  expect(noTools.stats.toolCalls).toBe(0);
  expect(noTools.content).not.toContain("<details>");
});

test("GET /api/sessions/:id/export serves markdown, json, download header, and validates query params", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-export-route-"));
  const workspace = join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  const paths = await serverPaths(join(dir, "sessions.db"));

  const server = await startServer({
    port: 0,
    directory: paths.directory,
    databasePath: paths.database,
    configDirectory: join(dir, "config"),
    createChat: async (input: AppConfig) => createApplication(input, {
      provider: {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { stream?: boolean };
          if (!body.stream) {
            return Response.json({ choices: [{ message: { content: "Export Route Test" }, finish_reason: "stop" }] });
          }
          return textResponse("All set with token sk-ant-api03-secretvalue1234567890");
        },
      },
    }),
  });

  try {
    const auth = { Authorization: `Bearer ${server.token}` };
    const connected = await fetch(`${server.origin}/api/connect`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        config: {
          workspaceRoot: workspace,
          databasePath: paths.database,
          configDirectory: join(dir, "config"),
          modelId: "gpt-4o",
          baseURL: "https://offline.invalid/v1",
          apiKeyEnv: "UNUSED",
          noAuth: true,
        },
      }),
    });
    expect(connected.status).toBe(200);
    const createdView = await connected.json() as { session: { id: string } };
    const sessionId = createdView.session.id;

    // Run one turn
    const sent = await fetch(`${server.origin}/api/sessions/${encodeURIComponent(sessionId)}/requests`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ input: "Please summarize the status", requestId: "req-1" }),
    });
    expect(sent.status).toBe(202);

    // Wait for completion
    for (let i = 0; i < 60; i++) {
      const snap = await fetch(`${server.origin}/api/sessions/${encodeURIComponent(sessionId)}`, { headers: auth });
      const view = await snap.json() as { state: { busy: boolean; messages: ChatMessage[] } };
      if (!view.state.busy && view.state.messages.some(m => m.role === "assistant" && m.text.includes("All set"))) break;
      await Bun.sleep(50);
    }

    // Markdown export with download=1
    const mdRes = await fetch(
      `${server.origin}/api/sessions/${encodeURIComponent(sessionId)}/export?format=markdown&download=1`,
      { headers: auth },
    );
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(mdRes.headers.get("content-disposition")).toContain("attachment; filename=");
    expect(Number(mdRes.headers.get("x-export-redacted"))).toBeGreaterThanOrEqual(1);
    const mdText = await mdRes.text();
    expect(mdText).toContain("Please summarize the status");
    expect(mdText).toContain("[REDACTED_API_KEY]");
    expect(mdText).not.toContain("secretvalue1234567890");

    // JSON export with redactSecrets=false
    const jsonRes = await fetch(
      `${server.origin}/api/sessions/${encodeURIComponent(sessionId)}/export?format=json&redactSecrets=false`,
      { headers: auth },
    );
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(jsonRes.headers.get("x-export-redacted")).toBe("0");
    const jsonBody = await jsonRes.json() as { schemaVersion: number; stats: { userMessages: number; assistantMessages: number } };
    expect(jsonBody.schemaVersion).toBe(1);
    expect(jsonBody.stats.userMessages).toBe(1);
    expect(jsonBody.stats.assistantMessages).toBe(1);

    // Invalid format rejected
    const badRes = await fetch(
      `${server.origin}/api/sessions/${encodeURIComponent(sessionId)}/export?format=xml`,
      { headers: auth },
    );
    expect(badRes.status).toBe(400);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
