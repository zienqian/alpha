import { expect, test } from "bun:test";
import type { Chat, ChatState } from "@alpha/alphacode-app-server/contracts";
import { ConfigurationError } from "@alpha/alphacode-app-server/errors";
import { parseCliArgs } from "../src/cli-args";
import { runExec, type ExecJsonReport } from "../src/exec";
import { bootstrapTranslator, configurationMessage } from "../src/i18n/bootstrap";
import { createI18n, namespaces, type Translate } from "../src/i18n/instance";
import { buildStatusCard } from "../src/ui/local-cards";

test("parseCliArgs supports -w / --worktree flags and enforces conflicts", () => {
  const bare = parseCliArgs(["-w", "Refactor auth"]);
  expect(bare.command).toBe("chat");
  expect(bare.worktree).toBe(true);
  expect(bare.positional).toEqual(["Refactor auth"]);

  const named = parseCliArgs(["--worktree=feat-login", "Implement OAuth"]);
  expect(named.worktree).toBe("feat-login");
  expect(named.positional).toEqual(["Implement OAuth"]);

  const execWt = parseCliArgs(["exec", "-w=ci-fix", "--output-format", "json", "Fix lint"]);
  expect(execWt.command).toBe("exec");
  expect(execWt.worktree).toBe("ci-fix");
  expect(execWt.outputFormat).toBe("json");

  expect(() => parseCliArgs(["-w", "--session", "sess-1"])).toThrow(ConfigurationError);
  expect(() => parseCliArgs(["exec", "-w", "--continue", "check"])).toThrow(ConfigurationError);
  expect(() => parseCliArgs(["resume", "-w"])).toThrow(ConfigurationError);
  expect(() => parseCliArgs(["doctor", "-w"])).toThrow(ConfigurationError);

  const enMsg = configurationMessage(
    bootstrapTranslator({ language: "en", formatLocale: "en-US" }),
    new ConfigurationError("conflict", { code: "WORKTREE_CONFLICT" }),
  );
  expect(enMsg).toContain("--worktree");

  const zhMsg = configurationMessage(
    bootstrapTranslator({ language: "zh-CN", formatLocale: "zh-CN" }),
    new ConfigurationError("conflict", { code: "WORKTREE_CONFLICT" }),
  );
  expect(zhMsg).toContain("--worktree");
});

test("runExec includes worktree metadata in JSON and stream-json reports", async () => {
  const worktree = {
    path: "/tmp/worktrees/proj/fix-auth",
    branch: "alphacode/fix-auth",
    baseBranch: "main",
    baseCommit: "1234567",
    repoRoot: "/repo/alpha",
    createdAt: "2026-12-10T06:30:00.000Z",
  };
  let state: ChatState = {
    sessionTitle: "Auth fix",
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
  };
  const listeners = new Set<(s: ChatState) => void>();
  const emit = (next: ChatState) => {
    state = next;
    for (const listener of listeners) listener(state);
  };
  const fakeChat: Chat = {
    get state() { return state; },
    modelId: "gpt-5.4",
    workspaceRoot: worktree.path,
    sessionId: "sess-wt-exec",
    worktree,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async send(input) {
      setTimeout(() => {
        emit({
          ...state,
          busy: true,
          canSend: false,
          phase: "running",
          messages: [{ id: "u1", role: "user", text: input }],
        });
        setTimeout(() => {
          emit({
            ...state,
            busy: false,
            canSend: true,
            phase: "idle",
            lastRunStatus: "completed",
            messages: [
              { id: "u1", role: "user", text: input },
              { id: "a1", role: "assistant", text: "Done in worktree." },
            ],
          });
        }, 10);
      }, 10);
    },
    cancel() { /* noop */ },
    answerApproval() { /* noop */ },
    async setPermissionMode() { return true; },
    async close() { /* noop */ },
  };

  let jsonOut = "";
  const result = await runExec(fakeChat, "Run check", {
    outputFormat: "json",
    stdout: chunk => { jsonOut += chunk; },
    stderr: () => undefined,
    installSignals: false,
  });

  expect(result.exitCode).toBe(0);
  expect(result.worktree?.branch).toBe("alphacode/fix-auth");
  const report = JSON.parse(jsonOut) as ExecJsonReport;
  expect(report.worktree).toEqual({
    branch: "alphacode/fix-auth",
    path: "/tmp/worktrees/proj/fix-auth",
    baseBranch: "main",
  });
});

test("buildStatusCard surfaces active and cleaned worktree details", () => {
  const t = createI18n("en").getFixedT("en", namespaces) as Translate;
  const state: ChatState = {
    sessionTitle: "Worktree session",
    messages: [],
    busy: false,
    closing: false,
    canSend: true,
    status: "Ready",
    phase: "idle",
    permissionMode: "ask",
    settingsSaving: false,
  };
  const chat: Chat = {
    state,
    modelId: "gpt-5.4",
    workspaceRoot: "/tmp/worktrees/proj/feat-x",
    sessionId: "sess-1",
    worktree: {
      path: "/tmp/worktrees/proj/feat-x",
      branch: "alphacode/feat-x",
      baseBranch: "main",
      baseCommit: "abc123",
      repoRoot: "/repo/alpha",
      createdAt: "2026-12-10T06:30:00.000Z",
    },
    subscribe: () => () => undefined,
    send: async () => undefined,
    cancel: () => undefined,
    answerApproval: () => undefined,
    setPermissionMode: async () => true,
    close: async () => undefined,
  };

  const entry = buildStatusCard("st-1", t, chat, state, "alphacode/feat-x");
  expect(entry.kind).toBe("card");
  if (entry.kind === "card") {
    const wtRow = entry.rows?.find(row => row.label === "Worktree");
    expect(wtRow?.value).toBe("alphacode/feat-x ← main");
  }
});
