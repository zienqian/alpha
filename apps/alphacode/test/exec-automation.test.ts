import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Chat, ChatState } from "@alpha/alphacode-app-server/contracts";
import { ConfigurationError } from "@alpha/alphacode-app-server/errors";
import { createApplication } from "@alpha/alphacode-app-server/testing";
import type { Fetch } from "@alpha/provider";
import { parseCliArgs, parseDurationMs, parseMaxTurns } from "../src/cli-args";
import { readConfig, type AppConfig } from "../src/config";
import { composeExecPrompt, runExec, type ExecJsonReport } from "../src/exec";
import { bootstrapTranslator, configurationMessage } from "../src/i18n/bootstrap";
import { buildReviewPrompt } from "../src/prompts";
import { textResponse, toolResponse } from "./helpers";

test("parseDurationMs and parseMaxTurns validate valid and invalid headless automation values", () => {
  expect(parseDurationMs("500ms")).toBe(500);
  expect(parseDurationMs("30s")).toBe(30_000);
  expect(parseDurationMs("1.5m")).toBe(90_000);
  expect(parseDurationMs("1h")).toBe(3_600_000);
  expect(parseDurationMs("90")).toBe(90_000);

  for (const invalid of ["0", "-5s", "abc", "25h", "0ms"]) {
    expect(() => parseDurationMs(invalid)).toThrow();
  }

  expect(parseMaxTurns("1")).toBe(1);
  expect(parseMaxTurns("25")).toBe(25);
  expect(parseMaxTurns("1000")).toBe(1000);

  for (const invalid of ["0", "-1", "1.5", "1001", "ten"]) {
    expect(() => parseMaxTurns(invalid)).toThrow();
  }
});

test("parseCliArgs handles --output-format, --timeout, --max-turns, --quiet, --continue, and review target flags", () => {
  const execJson = parseCliArgs([
    "exec",
    "--output-format", "json",
    "--timeout", "45s",
    "--max-turns=8",
    "-q",
    "-c",
    "verify", "build",
  ]);
  expect(execJson.command).toBe("exec");
  expect(execJson.outputFormat).toBe("json");
  expect(execJson.json).toBe(false);
  expect(execJson.timeoutMs).toBe(45_000);
  expect(execJson.maxTurns).toBe(8);
  expect(execJson.quiet).toBe(true);
  expect(execJson.continueSession).toBe(true);
  expect(execJson.positional).toEqual(["verify", "build"]);

  const execStreamAlias = parseCliArgs(["exec", "--json", "check"]);
  expect(execStreamAlias.outputFormat).toBe("stream-json");
  expect(execStreamAlias.json).toBe(true);

  const doctorJson = parseCliArgs(["doctor", "--output-format=json"]);
  expect(doctorJson.outputFormat).toBe("json");
  expect(doctorJson.json).toBe(true);

  const reviewCommit = parseCliArgs(["review", "--commit", "abc1234", "--output-format", "json", "packages/adk"]);
  expect(reviewCommit.reviewCommit).toBe("abc1234");
  expect(reviewCommit.reviewStaged).toBe(false);
  expect(reviewCommit.outputFormat).toBe("json");

  const reviewStaged = parseCliArgs(["review", "--staged", "--timeout=2m"]);
  expect(reviewStaged.reviewStaged).toBe(true);
  expect(reviewStaged.timeoutMs).toBe(120_000);

  // Conflicts and invalid combinations
  expect(() => parseCliArgs(["exec", "--continue", "--session", "sess-1", "hi"])).toThrow();
  expect(() => parseCliArgs(["review", "--base", "main", "--staged"])).toThrow();
  expect(() => parseCliArgs(["review", "--commit", "abc", "--staged"])).toThrow();
  expect(() => parseCliArgs(["exec", "--json", "--output-format", "text", "hi"])).toThrow();
  expect(() => parseCliArgs(["doctor", "--output-format", "stream-json"])).toThrow();
  expect(() => parseCliArgs(["exec", "--output-format", "xml", "hi"])).toThrow();
});

test("readConfig defaults review to read-only plan mode and forwards maxTurns / ALPHACODE_MAX_TURNS", () => {
  const reviewDefault = readConfig({ ADK_MODEL: "gpt-5.4", ADK_AUTH: "none" }, ["review", "--staged"]);
  expect(reviewDefault.interactionMode).toBe("plan");

  const reviewYolo = readConfig({ ADK_MODEL: "gpt-5.4", ADK_AUTH: "none" }, ["review", "--yolo"]);
  expect(reviewYolo.interactionMode).toBeUndefined();

  const fromEnv = readConfig({ ADK_MODEL: "gpt-5.4", ADK_AUTH: "none", ALPHACODE_MAX_TURNS: "12" }, ["exec", "check"]);
  expect(fromEnv.maxModelCalls).toBe(12);

  const cliOverridesEnv = readConfig(
    { ADK_MODEL: "gpt-5.4", ADK_AUTH: "none", ALPHACODE_MAX_TURNS: "12" },
    ["exec", "--max-turns", "4", "check"],
  );
  expect(cliOverridesEnv.maxModelCalls).toBe(4);
});

test("composeExecPrompt composes stdin with prompt arguments cleanly", () => {
  expect(composeExecPrompt("fix tests", "")).toBe("fix tests");
  expect(composeExecPrompt("", "piped input")).toBe("piped input");
  expect(composeExecPrompt("-", "piped input")).toBe("piped input");
  expect(composeExecPrompt("summarize risks", "diff --git a/a.ts b/a.ts")).toBe(
    "summarize risks\n\n<stdin>\ndiff --git a/a.ts b/a.ts\n</stdin>",
  );
});

test("buildReviewPrompt formats base, commit, staged, and scoped review targets", () => {
  expect(buildReviewPrompt({ base: "main", scope: "apps/alphacode" })).toContain("git diff main...HEAD");
  expect(buildReviewPrompt({ base: "main", scope: "apps/alphacode" })).toContain("restricted to scope \"apps/alphacode\"");
  expect(buildReviewPrompt({ commit: "deadbeef" })).toContain("git show --stat deadbeef and git show deadbeef");
  expect(buildReviewPrompt({ staged: true })).toContain("git diff --cached");
  expect(buildReviewPrompt({ scope: "src/auth" })).toContain("code and changes in scope \"src/auth\"");
  expect(buildReviewPrompt({})).toContain("current uncommitted working-tree and staged changes");
});

function createMockChat(
  initial: Partial<ChatState>,
  onSend: (emit: (next: ChatState) => void, getState: () => ChatState) => void,
  onCancel?: (emit: (next: ChatState) => void, getState: () => ChatState) => void,
): Chat {
  let state: ChatState = {
    sessionTitle: "Exec Test",
    messages: [],
    busy: false,
    closing: false,
    canSend: true,
    status: "Ready",
    phase: "idle",
    permissionMode: "auto",
    interactionMode: "default",
    settingsSaving: false,
    connection: "connected",
    ...initial,
  };
  const listeners = new Set<(next: ChatState) => void>();
  const emit = (next: ChatState) => {
    state = next;
    for (const listener of listeners) listener(state);
  };
  return {
    get state() { return state; },
    modelId: "test-model",
    workspaceRoot: "/workspace/alpha",
    sessionId: "exec-sess-1",
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async send() { onSend(emit, () => state); },
    cancel() { onCancel?.(emit, () => state); },
    answerApproval() { /* No-op. */ },
    async setPermissionMode() { return true; },
    async close() { /* No-op. */ },
  };
}

test("runExec emits a single structured JSON report in json mode with tool, usage delta, and approval metrics", async () => {
  const chat = createMockChat(
    {
      sessionUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, turns: 1, cacheReadTokens: 50 },
    },
    (emit, getState) => {
      setTimeout(() => {
        emit({
          ...getState(),
          busy: true,
          canSend: false,
          phase: "running",
          messages: [
            // Fast-completing tool appearing directly as succeeded in first snapshot
            {
              id: "t-fast",
              role: "tool",
              text: "read_file",
              tool: {
                id: "t-fast",
                assistantId: "a1",
                callId: "c1",
                name: "read_file",
                description: "Read package.json",
                descriptionSource: "model",
                target: "package.json",
                status: "succeeded",
                startedAt: 1000,
                finishedAt: 1045,
              },
            },
          ],
        });
      }, 5);
      setTimeout(() => {
        emit({
          ...getState(),
          busy: false,
          canSend: true,
          phase: "idle",
          lastRunStatus: "completed",
          sessionUsage: { inputTokens: 350, outputTokens: 80, totalTokens: 430, turns: 2, cacheReadTokens: 200 },
          messages: [
            ...getState().messages,
            { id: "m1", role: "assistant", text: "Looks clean." },
          ],
        });
      }, 15);
    },
  );

  const stdout: string[] = [];
  const stderr: string[] = [];
  const result = await runExec(chat, "Audit repo", {
    outputFormat: "json",
    stdout: s => stdout.push(s),
    stderr: s => stderr.push(s),
    installSignals: false,
  });

  expect(result.exitCode).toBe(0);
  expect(result.timedOut).toBe(false);
  expect(result.toolSummary).toEqual({ total: 1, succeeded: 1, failed: 0, denied: 0 });
  expect(result.tools[0]).toMatchObject({ name: "read_file", target: "package.json", status: "succeeded", durationMs: 45 });
  expect(result.usage).toEqual({ inputTokens: 250, outputTokens: 60, totalTokens: 310, turns: 1, cacheReadTokens: 150 });
  expect(stderr).toHaveLength(0);

  const report = JSON.parse(stdout.join("")) as ExecJsonReport;
  expect(report.version).toBe(1);
  expect(report.sessionId).toBe("exec-sess-1");
  expect(report.lastMessage).toBe("Looks clean.");
  expect(report.toolSummary.succeeded).toBe(1);
  expect(report.usage?.totalTokens).toBe(310);
});

test("runExec stream-json orders tool.start before tool.end for fast tools, and text mode supports quiet + paragraph separation", async () => {
  const makeTwoMessageChat = () => createMockChat({}, (emit, getState) => {
    setTimeout(() => {
      emit({
        ...getState(),
        busy: true,
        canSend: false,
        phase: "running",
        messages: [
          { id: "a1", role: "assistant", text: "Checking files." },
          {
            id: "t1",
            role: "tool",
            text: "grep_files",
            tool: {
              id: "t1",
              assistantId: "a1",
              callId: "c1",
              name: "grep_files",
              description: "Search TODO",
              descriptionSource: "model",
              target: "src/",
              status: "succeeded",
              startedAt: 100,
              finishedAt: 130,
            },
          },
        ],
      });
    }, 5);
    setTimeout(() => {
      emit({
        ...getState(),
        busy: false,
        canSend: true,
        phase: "idle",
        lastRunStatus: "completed",
        messages: [
          ...getState().messages,
          { id: "a2", role: "assistant", text: "No TODOs found." },
        ],
      });
    }, 15);
  });

  // 1. stream-json emits tool.start before tool.end even for fast single-snapshot terminal tools
  const jsonLines: string[] = [];
  await runExec(makeTwoMessageChat(), "Scan", {
    outputFormat: "stream-json",
    stdout: s => jsonLines.push(s),
    stderr: () => undefined,
    installSignals: false,
  });
  const events = jsonLines.join("").trim().split("\n").map(line => JSON.parse(line) as { type: string; durationMs?: number });
  const startIdx = events.findIndex(e => e.type === "tool.start");
  const endIdx = events.findIndex(e => e.type === "tool.end");
  expect(startIdx).toBeGreaterThan(0);
  expect(endIdx).toBeGreaterThan(startIdx);
  expect(events[endIdx]?.durationMs).toBe(30);
  expect(events.at(-1)?.type).toBe("turn.completed");

  // 2. text mode with --quiet suppresses tool stderr logs and separates consecutive assistant messages
  const textOut: string[] = [];
  const textErr: string[] = [];
  await runExec(makeTwoMessageChat(), "Scan", {
    outputFormat: "text",
    quiet: true,
    stdout: s => textOut.push(s),
    stderr: s => textErr.push(s),
    installSignals: false,
  });
  expect(textErr).toHaveLength(0);
  expect(textOut.join("")).toBe("Checking files.\n\nNo TODOs found.\n");
});

test("runExec enforces --timeout cleanly with exit code 124 and cancels stuck runs", async () => {
  let cancelCalled = false;
  const hangingChat = createMockChat(
    {},
    (emit, getState) => {
      emit({ ...getState(), busy: true, canSend: false, phase: "running" });
    },
    () => {
      cancelCalled = true;
      // Intentionally do NOT clear busy to verify grace timer prevents indefinite hangs.
    },
  );

  const jsonLines: string[] = [];
  const result = await runExec(hangingChat, "Hang forever", {
    outputFormat: "stream-json",
    timeoutMs: 30,
    timeoutGraceMs: 30,
    stdout: s => jsonLines.push(s),
    stderr: () => undefined,
    installSignals: false,
  });

  expect(cancelCalled).toBe(true);
  expect(result.timedOut).toBe(true);
  expect(result.status).toBe("cancelled");
  expect(result.exitCode).toBe(124);
  const events = jsonLines.join("").trim().split("\n").map(line => JSON.parse(line) as { type: string; exitCode?: number; timedOut?: boolean });
  expect(events.some(e => e.type === "turn.timeout")).toBe(true);
  expect(events.at(-1)).toMatchObject({ type: "turn.completed", exitCode: 124, timedOut: true });
});

test("runExec + createApplication enforces maxModelCalls turn budget end-to-end", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-max-turns-"));
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot);
  await writeFile(join(workspaceRoot, "hello.txt"), "hello-budget");
  let modelCalls = 0;
  const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
    if (!body.stream) {
      return Response.json({ choices: [{ message: { content: "Budget test" }, finish_reason: "stop" }] });
    }
    modelCalls += 1;
    return modelCalls === 1
      ? toolResponse("read_file", { path: "hello.txt" })
      : textResponse("should not be reached");
  }) as unknown as Fetch;
  const config: AppConfig = {
    configDirectory: join(root, "config"),
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
    workspaceRoot,
    databasePath: join(root, "sessions.db"),
    modelId: "test-model",
    baseURL: "https://offline.invalid/v1",
    apiKeyEnv: "UNUSED_KEY",
    noAuth: true,
    maxModelCalls: 1,
  };
  const chat = await createApplication(config, { provider: { fetch: fetchImpl } });
  try {
    const stdout: string[] = [];
    const result = await runExec(chat, "Read hello.txt and summarize", {
      outputFormat: "json",
      stdout: s => stdout.push(s),
      stderr: () => undefined,
      installSignals: false,
    });
    expect(modelCalls).toBe(1);
    expect(result.status).toBe("limited");
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(stdout.join("")) as ExecJsonReport;
    expect(report.status).toBe("limited");
    expect(report.exitCode).toBe(1);
    expect(report.toolSummary.total).toBe(1);
  } finally {
    await chat.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("localized configurationMessage renders all new headless CLI errors in en and zh-CN", () => {
  const en = bootstrapTranslator({ language: "en", formatLocale: "en-US" });
  const zh = bootstrapTranslator({ language: "zh-CN", formatLocale: "zh-CN" });
  const codes = [
    "INVALID_OUTPUT_FORMAT",
    "INVALID_TIMEOUT",
    "INVALID_MAX_TURNS",
    "REVIEW_TARGET_CONFLICT",
    "EXEC_CONTINUE_CONFLICT",
  ] as const;
  for (const code of codes) {
    const err = new ConfigurationError("fallback", { code });
    const enMsg = configurationMessage(en, err);
    const zhMsg = configurationMessage(zh, err);
    expect(enMsg).not.toBe("fallback");
    expect(zhMsg).not.toBe("fallback");
    expect(zhMsg).toMatch(/[\u4e00-\u9fff]/);
  }
});
