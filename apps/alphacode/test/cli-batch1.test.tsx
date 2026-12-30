import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TextareaRenderable } from "@opentui/core";
import type { Chat, ChatState, SessionManager, SessionSummary } from "@alpha/alphacode-app-server/contracts";
import { parseCliArgs, resolveInitialPrompt } from "../src/cli-args";
import { readConfig } from "../src/config";
import { createI18n, namespaces } from "../src/i18n/instance";
import { App } from "../src/ui/app";
import { composerActivity } from "../src/ui/components/composer-status";
import { StatusBar } from "../src/ui/components/status-bar";
import { readGitBranch } from "../src/ui/git-branch";
import { testRender } from "./render";
import { waitFor } from "./helpers";

function createMockChat(options: {
  id: string;
  title?: string;
  modelId?: string;
  workspaceRoot?: string;
  state?: Partial<ChatState>;
}) {
  let state: ChatState = {
    sessionTitle: options.title ?? "",
    messages: [],
    busy: false,
    closing: false,
    canSend: true,
    status: "Ready",
    phase: "idle",
    permissionMode: "ask",
    settingsSaving: false,
    connection: "connected",
    ...options.state,
  };
  const listeners = new Set<(next: ChatState) => void>();
  const sent: string[] = [];
  let closed = false;
  const emit = () => { for (const listener of listeners) listener(state); };
  const chat: Chat = {
    get state() { return state; },
    modelId: options.modelId ?? "gpt-5.4",
    workspaceRoot: options.workspaceRoot ?? "/project",
    sessionId: options.id,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async send(input) { sent.push(input); },
    cancel() { state = { ...state, busy: false, status: "Stopped" }; emit(); },
    answerApproval() { /* No-op for unit mock. */ },
    async setPermissionMode(mode) { state = { ...state, permissionMode: mode }; emit(); return true; },
    async setTitle(title) { state = { ...state, sessionTitle: title, titleStatus: "ready" }; emit(); },
    async close() { closed = true; },
  };
  return {
    chat,
    sent,
    get closed() { return closed; },
    update(patch: Partial<ChatState>) { state = { ...state, ...patch }; emit(); },
  };
}

test("CLI argument parser supports Codex-style flags, initial prompts, and resume subcommand", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-cli-args-"));
  const sub = join(root, "existing-project");
  try {
    await mkdir(sub);
    const parsedPrompt = parseCliArgs(["-m", "gpt-5.4", "--full-auto", "Fix", "failing", "tests"]);
    expect(parsedPrompt.command).toBe("chat");
    expect(parsedPrompt.model).toBe("gpt-5.4");
    expect(parsedPrompt.permission).toBe("auto");
    expect(resolveInitialPrompt(parsedPrompt, root)).toEqual({ initialPrompt: "Fix failing tests" });

    const parsedDirAndPrompt = parseCliArgs(["-C", sub, "--yolo", "--base-url=https://api.example.com/v1", "--", "--weird-prompt"]);
    expect(parsedDirAndPrompt.permission).toBe("full");
    expect(parsedDirAndPrompt.baseURL).toBe("https://api.example.com/v1");
    expect(resolveInitialPrompt(parsedDirAndPrompt, root)).toEqual({ workspaceArg: sub, initialPrompt: "--weird-prompt" });

    const parsedExistingDir = parseCliArgs(["existing-project"]);
    expect(resolveInitialPrompt(parsedExistingDir, root)).toEqual({ workspaceArg: "existing-project" });

    const parsedSingleWordPrompt = parseCliArgs(["refactor"]);
    expect(resolveInitialPrompt(parsedSingleWordPrompt, root)).toEqual({ initialPrompt: "refactor" });

    const parsedResumeLast = parseCliArgs(["resume", "--last", "--all", "continue", "work"]);
    expect(parsedResumeLast.command).toBe("resume");
    expect(parsedResumeLast.resume).toEqual({ last: true, all: true, sessionId: undefined });
    expect(resolveInitialPrompt(parsedResumeLast, root)).toEqual({ workspaceArg: undefined, initialPrompt: "continue work" });

    const parsedResumeId = parseCliArgs(["resume", "sess-42", "next step"]);
    expect(parsedResumeId.resume).toEqual({ last: false, all: false, sessionId: "sess-42" });
    expect(resolveInitialPrompt(parsedResumeId, root)).toEqual({ workspaceArg: undefined, initialPrompt: "next step" });

    const cfg = readConfig(
      { ADK_MODEL: "env-model", ALPHACODE_PERMISSION: "ask", ADK_BASE_URL: "https://env.example/v1" },
      ["-C", sub, "-m", "flag-model", "--full-auto", "--base-url", "https://flag.example/v1", "--session", "s-9"],
      root,
      { modelId: "yaml-model", permissionMode: "full", baseURL: "https://yaml.example/v1" },
    );
    expect(cfg.workspaceRoot).toBe(resolve(root, sub));
    expect(cfg.modelId).toBe("flag-model");
    expect(cfg.permissionMode).toBe("auto");
    expect(cfg.baseURL).toBe("https://flag.example/v1");
    expect(cfg.sessionId).toBe("s-9");

    expect(() => parseCliArgs(["--unknown-flag"])).toThrow("Unknown option");
    expect(() => parseCliArgs(["--model"])).toThrow("requires a value");
    expect(() => parseCliArgs(["--full-auto", "--yolo"])).toThrow("permission");
    expect(() => parseCliArgs(["--base-url", "file:///etc/passwd"])).toThrow("--base-url");
    for (const sub of ["bg", "loop", "plan", "ch", "team", "swarm"]) {
      expect(() => parseCliArgs([sub, "list"])).toThrow(`"alphacode ${sub}"`);
    }
    expect(resolveInitialPrompt(parseCliArgs(["--", "bg", "list"]))).toEqual({ initialPrompt: "bg list" });
    expect(resolveInitialPrompt(parseCliArgs(["bg list"]))).toEqual({ initialPrompt: "bg list" });

    // Running interactive CLI inside an agent subprocess must fail fast instead of launching nested TUI.
    const cliEntry = resolve(import.meta.dir, "../src/index.tsx");
    const nested = Bun.spawnSync([process.execPath, cliEntry, "hello"], {
      env: { ...process.env, ALPHACODE_SUBPROCESS: "1", ALPHACODE_LANG: "en" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(nested.exitCode).toBe(1);
    expect(nested.stderr.toString()).toContain("agent subprocess");

    // Running `alphacode bg list` directly against the CLI binary must fail fast instead of spawning a chat session.
    const bgDirect = Bun.spawnSync([process.execPath, cliEntry, "bg", "list"], {
      env: { ...process.env, ALPHACODE_LANG: "en" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(bgDirect.exitCode).toBe(1);
    expect(bgDirect.stderr.toString()).toContain("alphacode bg");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("readGitBranch detects regular repo branches, detached HEAD, and worktree gitdir pointers", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-git-branch-"));
  try {
    const repo = join(root, "repo");
    const nested = join(repo, "packages", "cli");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(join(repo, ".git", "HEAD"), "ref: refs/heads/feat/codex-cli\n");
    expect(await readGitBranch(nested)).toBe("feat/codex-cli");

    await writeFile(join(repo, ".git", "HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
    expect(await readGitBranch(repo)).toBe("0123456");

    const worktree = join(root, "wt");
    const gitdir = join(root, "real-gitdir");
    await mkdir(worktree, { recursive: true });
    await mkdir(gitdir, { recursive: true });
    await writeFile(join(worktree, ".git"), `gitdir: ${gitdir}\n`);
    await writeFile(join(gitdir, "HEAD"), "ref: refs/heads/release/v1\n");
    expect(await readGitBranch(worktree)).toBe("release/v1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("status bar displays context left, git branch, and non-default permission badge without breaking narrow layouts", async () => {
  const ui = await testRender(
    <StatusBar
      modelId="gpt-5.4"
      workspaceRoot="/workspace/alpha"
      sessionTitle="CLI polish"
      gitBranch="main"
      permissionMode="auto"
      contextUsage={{
        modelId: "gpt-5.4",
        contextWindow: 100_000,
        windowSource: "model",
        tokens: { system: 2_000, tools: 3_000, messages: 15_000, total: 20_000 },
      }}
    />,
    { width: 100, height: 3 },
  );
  try {
    await ui.renderOnce();
    const frame = ui.captureCharFrame();
    expect(frame).toContain("gpt-5.4");
    expect(frame).toContain("80% left");
    expect(frame).toContain("Auto");
    expect(frame).toContain("/workspace/alpha (main)");
    expect(frame).toContain("CLI polish");

    ui.resize(40, 3);
    await ui.renderOnce();
    const footer = ui.renderer.root.findDescendantById("status-bar");
    expect(footer?.height).toBe(1);
    expect(ui.renderer.root.findDescendantById("context-info")).toBeFalsy();
  } finally {
    await ui.dispose();
  }
});

test("composer status surfaces live retry countdown with attempt count and HTTP status", () => {
  const en = createI18n("en").getFixedT(null, namespaces);
  const zh = createI18n("zh-CN").getFixedT(null, namespaces);
  const now = 10_000;
  const state: ChatState = {
    sessionTitle: "",
    messages: [],
    busy: true,
    closing: false,
    canSend: false,
    status: "Working",
    phase: "thinking",
    permissionMode: "ask",
    settingsSaving: false,
    modelActivity: {
      id: "a1",
      kind: "waiting",
      bytes: 0,
      startedAt: 0,
      updatedAt: now,
      retry: { attempt: 2, maxAttempts: 5, nextAttemptAt: now + 3500, errorCode: "RATE_LIMIT", status: 429 },
    },
  };
  expect(composerActivity(en, state, now).text).toBe("Retrying in 4s (attempt 2/5 · 429)…");
  expect(composerActivity(zh, state, now).text).toBe("4s 后重试（第 2/5 次 · 429）…");
});

test("local slash commands (/status, /help, /rename, /new, /resume, /exit) and initialPrompt work seamlessly in TUI", async () => {
  const first = createMockChat({
    id: "sess-1",
    title: "Initial task",
    workspaceRoot: "/workspace/alpha",
    state: {
      permissionMode: "auto",
      contextUsage: {
        modelId: "gpt-5.4",
        contextWindow: 200_000,
        windowSource: "model",
        tokens: { system: 4_000, tools: 6_000, messages: 10_000, total: 20_000 },
      },
    },
  });
  const second = createMockChat({
    id: "sess-2",
    title: "Previous bugfix",
    workspaceRoot: "/workspace/alpha",
    state: { messages: [{ id: "m1", role: "assistant", text: "Restored reply from sess-2" }] },
  });
  const third = createMockChat({
    id: "sess-3",
    title: "",
    workspaceRoot: "/workspace/alpha",
  });
  const otherWorkspace = createMockChat({
    id: "sess-other",
    title: "Other repo work",
    workspaceRoot: "/workspace/beta",
  });

  const sessions: SessionSummary[] = [
    { id: "sess-1", projectId: "proj-a", workspaceRoot: "/workspace/alpha", title: "Initial task", updatedAt: new Date().toISOString(), status: "ready" },
    { id: "sess-2", projectId: "proj-a", workspaceRoot: "/workspace/alpha", title: "Previous bugfix", updatedAt: new Date(Date.now() - 120_000).toISOString(), status: "ready" },
    { id: "sess-other", projectId: "proj-b", workspaceRoot: "/workspace/beta", title: "Other repo work", updatedAt: new Date(Date.now() - 600_000).toISOString(), status: "ready" },
  ];

  const manager: SessionManager = {
    projectId: "proj-a",
    workspaceRoot: "/workspace/alpha",
    async listSessions() { return sessions; },
    async searchSessions(query) {
      const target = sessions[1];
      return query.includes("restored") && target
        ? [{ session: target, matchCount: 1, snippets: [{ messageId: "m1", role: "assistant", text: "Restored reply from sess-2" }] }]
        : [];
    },
    async createSession() { return third.chat; },
    async openSession(id) {
      if (id === "sess-2") return second.chat;
      if (id === "sess-other") return otherWorkspace.chat;
      return first.chat;
    },
    async deleteSession() { /* No-op for unit mock. */ },
  };

  let exits = 0;
  let activeChat: Chat = first.chat;
  const ui = await testRender(
    <App
      chat={first.chat}
      manager={manager}
      initialPrompt="Run startup check"
      onChatChange={next => { activeChat = next; }}
      onExit={() => { exits++; }}
    />,
    { width: 100, height: 50 },
  );
  const input = ui.renderer.root.findDescendantById("prompt") as TextareaRenderable;
  try {
    await waitFor(() => first.sent.length === 1);
    expect(first.sent[0]).toBe("Run startup check");

    // /status renders a local status card without sending to the model.
    input.setText("/status");
    ui.mockInput.pressEnter();
    await ui.renderOnce();
    let frame = ui.captureCharFrame();
    expect(frame).toContain("Session Status");
    expect(frame).toContain("90% left");
    expect(first.sent).toHaveLength(1);

    // /help renders available commands & shortcuts locally.
    input.setText("/help");
    ui.mockInput.pressEnter();
    await ui.renderOnce();
    frame = ui.captureCharFrame();
    expect(frame).toContain("Commands & Shortcuts");
    expect(frame).toContain("/resume");
    expect(first.sent).toHaveLength(1);

    // /rename updates session title via chat.setTitle.
    input.setText("/rename Auth refactor");
    ui.mockInput.pressEnter();
    await waitFor(() => first.chat.state.sessionTitle === "Auth refactor");
    await ui.renderOnce();
    expect(ui.captureCharFrame()).toContain("Auth refactor");

    // /resume opens picker, filters by typing, switches to sess-2 on Enter.
    input.setText("/resume");
    ui.mockInput.pressEnter();
    await waitFor(() => Boolean(ui.renderer.root.findDescendantById("resume-panel")));
    await waitFor(async () => {
      await ui.renderOnce();
      return ui.captureCharFrame().includes("Previous bugfix");
    });
    expect(ui.captureCharFrame()).not.toContain("Other repo work");

    // Tab toggles to All workspaces.
    ui.mockInput.pressTab();
    await ui.renderOnce();
    expect(ui.captureCharFrame()).toContain("Other repo work");

    // Type filter to narrow to "bugfix" and press Enter.
    await ui.mockInput.typeText("bugfix");
    await ui.renderOnce();
    ui.mockInput.pressEnter();
    await waitFor(() => activeChat.sessionId === "sess-2");
    expect(first.closed).toBe(true);
    await waitFor(async () => {
      await ui.renderOnce();
      return ui.captureCharFrame().includes("Restored reply from sess-2");
    });

    // /new creates a fresh session and closes sess-2.
    input.setText("/new");
    ui.mockInput.pressEnter();
    await waitFor(() => activeChat.sessionId === "sess-3");
    await ui.renderOnce();
    expect(second.closed).toBe(true);
    expect(ui.captureCharFrame()).toContain("Started a new session.");

    // /exit calls onExit cleanly.
    input.setText("/exit");
    ui.mockInput.pressEnter();
    expect(exits).toBe(1);
  } finally {
    await ui.dispose();
  }
});
