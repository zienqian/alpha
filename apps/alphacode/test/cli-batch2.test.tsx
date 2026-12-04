import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core";
import type { Chat, ChatState } from "@alpha/alphacode-app-server/contracts";
import { App } from "../src/ui/app";
import { readGitDiffSnapshot } from "../src/ui/local-git";
import { createPromptHistory } from "../src/ui/prompt-history";
import { extractMentionQuery, rankWorkspaceFiles } from "../src/ui/workspace-files";
import { testRender } from "./render";
import { waitFor } from "./helpers";

function createInteractiveMock(workspaceRoot: string, initial?: Partial<ChatState>) {
  let state: ChatState = {
    sessionTitle: "Batch 2",
    messages: [],
    busy: false,
    closing: false,
    canSend: true,
    canQueue: false,
    canSteer: false,
    status: "Ready",
    phase: "idle",
    permissionMode: "ask",
    settingsSaving: false,
    connection: "connected",
    ...initial,
  };
  const listeners = new Set<(next: ChatState) => void>();
  const sent: string[] = [];
  const steered: string[] = [];
  const cancelledQueued: string[] = [];
  const steeredQueued: string[] = [];
  const emit = () => { for (const listener of listeners) listener(state); };
  const chat: Chat = {
    get state() { return state; },
    get canSteer() { return Boolean(state.canSteer); },
    modelId: "gpt-5.4",
    workspaceRoot,
    sessionId: "batch2-session",
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async send(input) { sent.push(input); },
    async steer(input) { steered.push(input); return true; },
    async cancelQueued(requestId) {
      cancelledQueued.push(requestId);
      state = { ...state, queuedRequests: (state.queuedRequests ?? []).filter(item => item.requestId !== requestId) };
      emit();
      return true;
    },
    async steerQueued(requestId) {
      steeredQueued.push(requestId);
      return true;
    },
    cancel() { state = { ...state, busy: false }; emit(); },
    answerApproval() { /* No-op. */ },
    async setPermissionMode(mode) { state = { ...state, permissionMode: mode }; emit(); return true; },
    async close() { /* No-op. */ },
  };
  return {
    chat,
    sent,
    steered,
    cancelledQueued,
    steeredQueued,
    update(patch: Partial<ChatState>) { state = { ...state, ...patch }; emit(); },
  };
}

test("@ file mention extraction and fuzzy ranking prioritize exact/basename matches and ignore emails", () => {
  expect(extractMentionQuery("@src/ui")).toEqual({ start: 0, end: 7, query: "src/ui" });
  expect(extractMentionQuery("inspect @comp")).toEqual({ start: 8, end: 13, query: "comp" });
  expect(extractMentionQuery("inspect @comp please", 13)).toEqual({ start: 8, end: 13, query: "comp" });
  expect(extractMentionQuery("email test@example.com")).toBeUndefined();
  expect(extractMentionQuery("plain text")).toBeUndefined();

  const files = ["README.md", "src/ui/app.tsx", "src/ui/components/composer.tsx", "src/config.ts"];
  expect(rankWorkspaceFiles(files, "comp")[0]).toBe("src/ui/components/composer.tsx");
  expect(rankWorkspaceFiles(files, "suc")[0]).toBe("src/ui/components/composer.tsx");
  expect(rankWorkspaceFiles(files, "app.tsx")[0]).toBe("src/ui/app.tsx");
  expect(rankWorkspaceFiles(files, "nonexistent")).toEqual([]);
});

test("prompt history persists across loads, deduplicates consecutive entries, and navigates with Up/Down", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-history-"));
  const historyPath = join(root, "history.jsonl");
  try {
    const store = createPromptHistory(historyPath);
    store.push("first prompt");
    store.push("first prompt");
    store.push("second prompt");
    await store.flush();

    const reloaded = createPromptHistory(historyPath);
    expect(await reloaded.load()).toEqual(["first prompt", "second prompt"]);

    const mock = createInteractiveMock(root);
    const ui = await testRender(<App chat={mock.chat} historyPath={historyPath} onExit={() => undefined} />, { width: 100, height: 28 });
    const input = ui.renderer.root.findDescendantById("prompt") as TextareaRenderable;
    try {
      await waitFor(async () => {
        await ui.renderOnce();
        return true;
      });
      await Bun.sleep(30);
      await ui.mockInput.typeText("unsent draft");
      ui.mockInput.pressArrow("up");
      expect(input.plainText).toBe("second prompt");
      ui.mockInput.pressArrow("up");
      expect(input.plainText).toBe("first prompt");
      ui.mockInput.pressArrow("down");
      expect(input.plainText).toBe("second prompt");
      ui.mockInput.pressArrow("down");
      expect(input.plainText).toBe("unsent draft");
    } finally {
      await ui.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("@ file mention picker inserts workspace paths in TUI and Escape dismisses without losing draft", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-mention-"));
  try {
    await mkdir(join(root, "src", "ui"), { recursive: true });
    await writeFile(join(root, "README.md"), "# demo\n");
    await writeFile(join(root, "src", "ui", "composer.tsx"), "export {};\n");
    const mock = createInteractiveMock(root);
    const ui = await testRender(<App chat={mock.chat} onExit={() => undefined} />, { width: 100, height: 28 });
    const input = ui.renderer.root.findDescendantById("prompt") as TextareaRenderable;
    try {
      await ui.renderOnce();
      await ui.mockInput.typeText("review @comp");
      await waitFor(async () => {
        await ui.renderOnce();
        return ui.captureCharFrame().includes("@src/ui/composer.tsx");
      });
      ui.mockInput.pressTab();
      await waitFor(() => !ui.renderer.root.findDescendantById("mention-panel"));
      await ui.renderOnce();
      expect(input.plainText).toBe("review @src/ui/composer.tsx ");
      expect(Boolean(ui.renderer.root.findDescendantById("mention-panel"))).toBe(false);

      await ui.mockInput.typeText("@READ");
      await waitFor(async () => {
        await ui.renderOnce();
        return Boolean(ui.renderer.root.findDescendantById("mention-panel"));
      });
      ui.mockInput.pressEscape();
      await waitFor(() => !ui.renderer.root.findDescendantById("mention-panel"));
      await ui.renderOnce();
      expect(Boolean(ui.renderer.root.findDescendantById("mention-panel"))).toBe(false);
      expect(input.plainText).toBe("review @src/ui/composer.tsx @READ");
    } finally {
      await ui.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("mid-turn Tab steers, Ctrl+X pops queued message into composer, and Alt+S steers first queued", async () => {
  const mock = createInteractiveMock("/workspace/alpha", {
    busy: true,
    canSend: false,
    canQueue: true,
    canSteer: true,
    queuedRequests: [
      { requestId: "q1", input: "First queued" },
      { requestId: "q2", input: "Second queued" },
    ],
  });
  const ui = await testRender(<App chat={mock.chat} onExit={() => undefined} />, { width: 100, height: 28 });
  const input = ui.renderer.root.findDescendantById("prompt") as TextareaRenderable;
  try {
    await ui.renderOnce();
    expect(ui.captureCharFrame()).toContain("Tab to steer now");
    expect(ui.captureCharFrame()).toContain("Ctrl+X pop last");

    // Tab while busy steers immediately.
    await ui.mockInput.typeText("Focus on tests instead");
    ui.mockInput.pressTab();
    await ui.renderOnce();
    expect(mock.steered).toEqual(["Focus on tests instead"]);
    expect(input.plainText).toBe("");

    // Ctrl+X pops last queued message and restores its text into the empty composer.
    ui.mockInput.pressKey("x", { ctrl: true });
    await waitFor(() => mock.cancelledQueued.includes("q2"));
    await ui.renderOnce();
    expect(input.plainText).toBe("Second queued");

    // Alt+S steers with the first queued message.
    ui.mockInput.pressKey("s", { meta: true });
    await waitFor(() => mock.steeredQueued.includes("q1"));
    expect(mock.steeredQueued).toEqual(["q1"]);
  } finally {
    await ui.dispose();
  }
});

test("!cmd shell, /copy, /diff, keyboard scrolling, and Ctrl+L work locally without calling the model", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-local-tools-"));
  const run = async (cmd: string[]) => {
    const proc = Bun.spawn(cmd, { cwd: root, stdout: "ignore", stderr: "ignore" });
    await proc.exited;
  };
  try {
    await run(["git", "init"]);
    await run(["git", "config", "user.email", "test@example.com"]);
    await run(["git", "config", "user.name", "Test"]);
    await writeFile(join(root, "hello.txt"), "line one\n");
    await run(["git", "add", "hello.txt"]);
    await run(["git", "commit", "-m", "init"]);
    await writeFile(join(root, "hello.txt"), "line one\nline two\n");

    const diffSnap = await readGitDiffSnapshot(root);
    expect(diffSnap.isGitRepo).toBe(true);
    expect(diffSnap.clean).toBe(false);
    expect(diffSnap.diffLines.some(line => line.kind === "add" && line.text === "+line two")).toBe(true);

    const copied: string[] = [];
    const longMessages = Array.from({ length: 30 }, (_, index) => ({
      id: `m-${index}`,
      role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      text: index === 29 ? "Latest assistant reply to copy" : `Message line ${index}`,
    }));
    const mock = createInteractiveMock(root, { messages: longMessages });
    const ui = await testRender(
      <App
        chat={mock.chat}
        onCopyText={async text => { copied.push(text); return true; }}
        onExit={() => undefined}
      />,
      { width: 100, height: 24 },
    );
    const input = ui.renderer.root.findDescendantById("prompt") as TextareaRenderable;
    const conversation = ui.renderer.root.findDescendantById("conversation") as ScrollBoxRenderable;
    try {
      await ui.renderOnce();
      const beforeScroll = conversation.scrollTop;
      ui.mockInput.pressKey("\u001b[5~");
      await ui.renderOnce();
      expect(conversation.scrollTop).toBeLessThan(beforeScroll);
      const afterPageUp = conversation.scrollTop;
      ui.mockInput.pressArrow("down", { meta: true });
      await ui.renderOnce();
      expect(conversation.scrollTop).toBeGreaterThan(afterPageUp);

      // /copy copies latest assistant reply.
      input.setText("/copy");
      ui.mockInput.pressEnter();
      await waitFor(() => copied.length === 1);
      expect(copied[0]).toBe("Latest assistant reply to copy");
      await waitFor(async () => {
        await ui.renderOnce();
        return ui.captureCharFrame().includes("Copied 30 characters");
      });

      // /diff shows workspace git diff card.
      input.setText("/diff");
      ui.mockInput.pressEnter();
      await waitFor(async () => {
        await ui.renderOnce();
        return ui.captureCharFrame().includes("Workspace Git Diff") && ui.captureCharFrame().includes("+line two");
      });

      // !cmd executes a local command, shows live running feedback, then replaces with output + exit code.
      input.setText("!echo hello-local-shell");
      ui.mockInput.pressEnter();
      await waitFor(async () => {
        await ui.renderOnce();
        const frame = ui.captureCharFrame();
        return frame.includes("hello-local-shell") && frame.includes("exit 0");
      });
      expect(mock.sent).toHaveLength(0);

      // Ctrl+L clears local cards while keeping conversation messages.
      ui.mockInput.pressKey("l", { ctrl: true });
      await ui.renderOnce();
      expect(ui.captureCharFrame()).not.toContain("Workspace Git Diff");
    } finally {
      await ui.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dogfooding regressions: mid-sentence @ insertion preserves suffix, multi-line history respects cursor row, and /resume accepts multi-char CJK input", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-dogfood-reg-"));
  try {
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "auth.ts"), "export {};\n");
    const historyPath = join(root, "history.jsonl");
    const store = createPromptHistory(historyPath);
    store.push("older prompt");
    store.push("line one\nline two");
    await store.flush();

    const mock = createInteractiveMock(root);
    const manager = {
      projectId: "p1",
      workspaceRoot: root,
      async listSessions() {
        return [
          { id: "s1", projectId: "p1", workspaceRoot: root, title: "修复登录鉴权", updatedAt: new Date().toISOString(), status: "ready" },
          { id: "s2", projectId: "p1", workspaceRoot: root, title: "性能优化", updatedAt: new Date(Date.now() - 60_000).toISOString(), status: "ready" },
        ];
      },
      async searchSessions() { return []; },
      async createSession() { return mock.chat; },
      async openSession() { return mock.chat; },
      async deleteSession() { /* No-op. */ },
    };

    const ui = await testRender(
      <App chat={mock.chat} manager={manager} historyPath={historyPath} onExit={() => undefined} />,
      { width: 100, height: 28 },
    );
    const input = ui.renderer.root.findDescendantById("prompt") as TextareaRenderable;
    try {
      await Bun.sleep(40);
      await ui.renderOnce();

      // 1. Mid-sentence @ mention preserves trailing text.
      input.setText("check @au for bugs");
      input.cursorOffset = 9; // right after "@au"
      ui.mockInput.pressKey("t"); // becomes "check @aut for bugs" with cursor at 10
      await waitFor(async () => {
        await ui.renderOnce();
        return ui.captureCharFrame().includes("@src/auth.ts");
      });
      ui.mockInput.pressTab();
      await waitFor(() => !ui.renderer.root.findDescendantById("mention-panel"));
      expect(input.plainText).toBe("check @src/auth.ts for bugs");

      // 2. Recalling a multi-line history entry lets Up move from line 2 to line 1 before jumping to older history.
      input.setText("");
      await ui.renderOnce();
      ui.mockInput.pressArrow("up");
      expect(input.plainText).toBe("line one\nline two");
      expect(input.logicalCursor.row).toBe(1);
      ui.mockInput.pressArrow("up");
      expect(input.plainText).toBe("line one\nline two");
      expect(input.logicalCursor.row).toBe(0);
      ui.mockInput.pressArrow("up");
      expect(input.plainText).toBe("older prompt");

      // 3. /resume accepts multi-char CJK IME commits in filter.
      input.setText("/resume");
      ui.mockInput.pressEnter();
      await waitFor(async () => {
        await ui.renderOnce();
        return ui.captureCharFrame().includes("修复登录鉴权");
      });
      ui.mockInput.pressKey("登录");
      await ui.renderOnce();
      const frame = ui.captureCharFrame();
      expect(frame).toContain("修复登录鉴权");
      expect(frame).not.toContain("性能优化");
    } finally {
      await ui.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
