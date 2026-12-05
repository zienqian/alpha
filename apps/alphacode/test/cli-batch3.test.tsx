import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TextareaRenderable } from "@opentui/core";
import type { Chat, ChatState, MemorySettingsSummary, SessionManager } from "@alpha/alphacode-app-server/contracts";
import { parseCliArgs, resolveInitialPrompt } from "../src/cli-args";
import { formatDoctorReport, runDoctor } from "../src/doctor";
import { runExec } from "../src/exec";
import { App } from "../src/ui/app";
import { fixture, textResponse, toolResponse, waitFor } from "./helpers";
import { testRender } from "./render";

test("CLI parser handles exec/e, review --base, doctor --json, and -o/--output-last-message", () => {
  const execArgs = parseCliArgs(["e", "--full-auto", "--json", "-o", "out.txt", "fix", "lint"]);
  expect(execArgs.command).toBe("exec");
  expect(execArgs.permission).toBe("auto");
  expect(execArgs.json).toBe(true);
  expect(execArgs.outputLastMessage).toBe("out.txt");
  expect(resolveInitialPrompt(execArgs)).toEqual({ workspaceArg: undefined, initialPrompt: "fix lint" });

  const stdinExec = parseCliArgs(["exec", "-"]);
  expect(stdinExec.command).toBe("exec");
  expect(stdinExec.positional).toEqual(["-"]);

  const reviewArgs = parseCliArgs(["review", "--base", "main", "--json", "src/auth"]);
  expect(reviewArgs.command).toBe("review");
  expect(reviewArgs.reviewBase).toBe("main");
  expect(reviewArgs.json).toBe(true);
  expect(resolveInitialPrompt(reviewArgs)).toEqual({ workspaceArg: undefined, initialPrompt: "src/auth" });

  const doctorArgs = parseCliArgs(["doctor", "--json"]);
  expect(doctorArgs.command).toBe("doctor");
  expect(doctorArgs.json).toBe(true);
});

test("runExec streams plain text, emits JSONL events, writes -o file, and auto-denies approvals without hanging", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-exec-"));
  try {
    // 1. Plain streaming + -o output file
    const plainApp = await fixture(() => textResponse("All checks green."));
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const outPath = join(dir, "last.txt");
    try {
      const result = await runExec(plainApp.chat, "Verify build", {
        outputLastMessage: outPath,
        stdout: s => stdoutChunks.push(s),
        stderr: s => stderrChunks.push(s),
        installSignals: false,
      });
      expect(result.exitCode).toBe(0);
      expect(result.status).toBe("completed");
      expect(result.lastMessage).toBe("All checks green.");
      expect(stdoutChunks.join("")).toBe("All checks green.\n");
      expect(await readFile(outPath, "utf8")).toBe("All checks green.");
    } finally {
      await plainApp.dispose();
    }

    // 2. JSONL mode with tool approval auto-denied cleanly (never hangs)
    const jsonApp = await fixture((_body, index) => index === 1
      ? toolResponse("run_command", { command: "echo hi" })
      : textResponse("Approval was denied."));
    const jsonLines: string[] = [];
    try {
      const result = await runExec(jsonApp.chat, "Run command", {
        json: true,
        stdout: s => jsonLines.push(s),
        stderr: () => undefined,
        installSignals: false,
      });
      expect(result.exitCode).toBe(0);
      const events = jsonLines.join("").trim().split("\n").map(line => JSON.parse(line) as { type: string; status?: string });
      expect(events[0]?.type).toBe("session.started");
      expect(events.some(e => e.type === "approval.denied")).toBe(true);
      expect(events.some(e => e.type === "message.delta")).toBe(true);
      expect(events.at(-1)?.type).toBe("turn.completed");
      expect(events.at(-1)?.status).toBe("completed");
    } finally {
      await jsonApp.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runDoctor reports healthy and broken environments read-only in both English and Chinese", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-doctor-"));
  const home = join(dir, "home");
  try {
    const missingReport = await runDoctor({
      env: { ALPHACODE_HOME: home },
      args: ["doctor"],
      cwd: dir,
      locale: { language: "en", formatLocale: "en-US" },
    });
    expect(missingReport.ok).toBe(false);
    expect(missingReport.checks.find(c => c.id === "model")?.status).toBe("error");
    expect(missingReport.checks.find(c => c.id === "auth")?.status).toBe("error");
    expect(formatDoctorReport(missingReport)).toContain("blocking configuration issues");

    const okReport = await runDoctor({
      env: { ALPHACODE_HOME: home, ADK_MODEL: "gpt-5.4", ADK_AUTH: "none" },
      args: ["doctor"],
      cwd: dir,
      locale: { language: "zh-CN", formatLocale: "zh-CN" },
    });
    expect(okReport.ok).toBe(true);
    expect(okReport.checks.find(c => c.id === "model")?.detail).toBe("gpt-5.4");
    expect(formatDoctorReport(okReport)).toContain("所有必需检查均已通过");

    // Broken YAML is reported as an error without modifying the file
    const brokenYaml = "model: [broken\n";
    await Bun.write(join(home, "config.yaml"), brokenYaml);
    const brokenReport = await runDoctor({
      env: { ALPHACODE_HOME: home, ADK_MODEL: "gpt-5.4", ADK_AUTH: "none" },
      args: ["doctor"],
      cwd: dir,
    });
    expect(brokenReport.ok).toBe(false);
    expect(brokenReport.checks.find(c => c.id === "config")?.status).toBe("error");
    expect(await readFile(join(home, "config.yaml"), "utf8")).toBe(brokenYaml);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("live setModelId updates active runtime model and sends subsequent turns with the new model", async () => {
  const app = await fixture(() => textResponse("switched"));
  try {
    expect(app.chat.modelId).toBe("test-model");
    const switched = await app.chat.setModelId?.("gpt-5.4-codex");
    expect(switched).toBe(true);
    expect(app.chat.modelId).toBe("gpt-5.4-codex");

    await app.chat.send("hello with new model");
    await waitFor(() => !app.chat.state.busy && app.requests.length === 1);
    expect(app.requests[0]?.model).toBe("gpt-5.4-codex");
  } finally {
    await app.dispose();
  }
});

test("TUI /model, /init, /review, and /memory on|off commands work smoothly", async () => {
  let modelId = "gpt-5.4";
  let state: ChatState = {
    sessionTitle: "Batch 3",
    messages: [],
    busy: false,
    closing: false,
    canSend: true,
    status: "Ready",
    phase: "idle",
    permissionMode: "ask",
    settingsSaving: false,
    connection: "connected",
  };
  const listeners = new Set<(next: ChatState) => void>();
  const sent: string[] = [];
  const emit = () => { for (const listener of listeners) listener(state); };
  const chat: Chat = {
    get state() { return state; },
    get modelId() { return modelId; },
    workspaceRoot: "/workspace/alpha",
    sessionId: "b3-session",
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async send(input) { sent.push(input); },
    cancel() { /* No-op. */ },
    answerApproval() { /* No-op. */ },
    async setPermissionMode(mode) { state = { ...state, permissionMode: mode }; emit(); return true; },
    async setModelId(next) { modelId = next; emit(); return true; },
    async close() { /* No-op. */ },
  };

  let memoryState: MemorySettingsSummary = { enabled: false, autoExtract: true, autoDream: true };
  const manager: SessionManager = {
    projectId: "p1",
    workspaceRoot: "/workspace/alpha",
    async listSessions() { return []; },
    async searchSessions() { return []; },
    async createSession() { return chat; },
    async openSession() { return chat; },
    async deleteSession() { /* No-op. */ },
    async getMemorySettings() { return memoryState; },
    async updateMemorySettings(patch) {
      memoryState = { ...memoryState, ...patch };
      return memoryState;
    },
  };

  const ui = await testRender(<App chat={chat} manager={manager} onExit={() => undefined} />, { width: 100, height: 28 });
  const input = ui.renderer.root.findDescendantById("prompt") as TextareaRenderable;
  try {
    await ui.renderOnce();
    // /model switches model live and updates status bar
    input.setText("/model claude-sonnet-4");
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      return ui.captureCharFrame().includes("claude-sonnet-4");
    });
    expect(modelId).toBe("claude-sonnet-4");
    expect(ui.captureCharFrame()).toContain("Switched session model to claude-sonnet-4.");

    // Bare /model opens the interactive ModelPanel, supports custom entry and Esc
    input.setText("/model");
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      return Boolean(ui.renderer.root.findDescendantById("model-panel"));
    });
    await ui.mockInput.typeText("gpt-5.4-pro");
    await ui.renderOnce();
    expect(ui.captureCharFrame()).toContain("Switch to gpt-5.4-pro");
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      return !ui.renderer.root.findDescendantById("model-panel") && modelId === "gpt-5.4-pro";
    });
    expect(modelId).toBe("gpt-5.4-pro");
    expect(ui.captureCharFrame()).toContain("Switched session model to gpt-5.4-pro.");

    input.setText("/model");
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      return Boolean(ui.renderer.root.findDescendantById("model-panel"));
    });
    ui.mockInput.pressEscape();
    await waitFor(async () => {
      await ui.renderOnce();
      return !ui.renderer.root.findDescendantById("model-panel");
    });
    await Bun.sleep(40);
    expect(modelId).toBe("gpt-5.4-pro");

    // /memory on and /memory off toggle settings via manager
    input.setText("/memory on");
    ui.mockInput.pressEnter();
    await waitFor(() => memoryState.enabled === true);
    await ui.renderOnce();
    expect(ui.captureCharFrame()).toContain("Persistent auto memory enabled.");

    input.setText("/memory off");
    ui.mockInput.pressEnter();
    await waitFor(() => memoryState.enabled === false);

    // /init sends AGENTS.md initialization prompt
    input.setText("/init");
    ui.mockInput.pressEnter();
    await waitFor(() => sent.length === 1);
    expect(sent[0]).toContain("AGENTS.md");

    // /review sends structured code review prompt
    input.setText("/review src/auth");
    ui.mockInput.pressEnter();
    await waitFor(() => sent.length === 2);
    expect(sent[1]).toContain("src/auth");
    expect(sent[1]).toContain("code review");
  } finally {
    await ui.dispose();
  }
});

test("runExec waits for async resumed remote turns and deduplicates tool start logs", async () => {
  const listeners = new Set<(next: ChatState) => void>();
  let state: ChatState = {
    sessionTitle: "Resumed",
    messages: [{ id: "m0", role: "assistant", text: "Previous turn reply." }],
    busy: false,
    closing: false,
    canSend: true,
    status: "Ready",
    phase: "idle",
    permissionMode: "auto",
    settingsSaving: false,
    connection: "connected",
    lastRunStatus: "completed",
  };
  const emit = (next: ChatState) => {
    state = next;
    for (const listener of listeners) listener(state);
  };
  const asyncChat: Chat = {
    get state() { return state; },
    modelId: "model-v2",
    workspaceRoot: "/workspace/alpha",
    sessionId: "remote-1",
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async send() {
      // Simulate HTTP 202 returning before SSE delivers busy:true.
      setTimeout(() => {
        emit({
          ...state,
          busy: true,
          canSend: false,
          phase: "running",
          messages: [
            ...state.messages,
            {
              id: "t1",
              role: "tool",
              text: "read_file",
              tool: {
                id: "t1",
                assistantId: "a1",
                callId: "c1",
                name: "read_file",
                description: "Read README.md",
                descriptionSource: "model",
                target: "README.md",
                status: "queued" as const,
                startedAt: 2000,
              },
            },
          ],
        });
      }, 10);
      setTimeout(() => {
        emit({
          ...state,
          messages: state.messages.map(m => m.id === "t1" && m.tool ? { ...m, tool: { ...m.tool, status: "running" as const } } : m),
        });
      }, 20);
      setTimeout(() => {
        emit({
          ...state,
          busy: false,
          canSend: true,
          phase: "idle",
          lastRunStatus: "completed",
          messages: [
            ...state.messages.map(m => m.id === "t1" && m.tool ? { ...m, tool: { ...m.tool, status: "succeeded" as const, finishedAt: 2400 } } : m),
            { id: "m1", role: "assistant", text: "Turn 2 reply from model-v2." },
          ],
        });
      }, 30);
    },
    cancel() { /* No-op. */ },
    answerApproval() { /* No-op. */ },
    async setPermissionMode() { return true; },
    async close() { /* No-op. */ },
  };

  const stdout: string[] = [];
  const stderr: string[] = [];
  const result = await runExec(asyncChat, "Follow up", {
    stdout: s => stdout.push(s),
    stderr: s => stderr.push(s),
    installSignals: false,
  });
  expect(result.exitCode).toBe(0);
  expect(result.lastMessage).toBe("Turn 2 reply from model-v2.");
  expect(stdout.join("")).toBe("Turn 2 reply from model-v2.\n");
  const startLines = stderr.join("").split("\n").filter(line => line === "[tool] read_file README.md");
  const doneLines = stderr.join("").split("\n").filter(line => line === "[tool:succeeded] read_file README.md");
  expect(startLines).toHaveLength(1);
  expect(doneLines).toHaveLength(1);
});
