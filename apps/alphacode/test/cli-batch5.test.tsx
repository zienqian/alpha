import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TextareaRenderable } from "@opentui/core";
import type {
  Chat,
  ChatAttachment,
  ChatState,
  InteractionMode,
  ReasoningEffort,
  SessionManager,
} from "@alpha/alphacode-app-server/contracts";
import { parseGlobalConfig } from "@alpha/alphacode-app-server/settings";
import { parseCliArgs } from "../src/cli-args";
import { ConfigurationError, loadCliContext } from "../src/config";
import { App } from "../src/ui/app";
import { createPasteStore, shouldFoldPaste } from "../src/ui/paste-folding";
import { matchingCommands } from "../src/ui/commands";
import { fixture, textResponse, toolResponse, waitFor } from "./helpers";
import { testRender } from "./render";

test("CLI flags and config.yaml support --plan, --effort, --profile, and preset models", async () => {
  const parsed = parseCliArgs(["--plan", "--effort", "high", "--profile", "work", "Design", "auth"]);
  expect(parsed.plan).toBe(true);
  expect(parsed.reasoningEffort).toBe("high");
  expect(parsed.profile).toBe("work");

  const yaml = [
    "model:",
    "  id: default-model",
    "  reasoningEffort: low",
    "models:",
    "  - id: gpt-5.4",
    "    label: Flagship",
    "    reasoningEffort: high",
    "  - claude-sonnet-4",
    "profiles:",
    "  work:",
    "    model:",
    "      id: work-model",
    "      reasoningEffort: medium",
    "    provider:",
    "      options:",
    "        baseURL: http://127.0.0.1:4000/v1",
    "        apiKey:",
    "          none: true",
    "    permissionMode: auto",
    "    interactionMode: plan",
  ].join("\n");

  const defaults = parseGlobalConfig(yaml, "config.yaml");
  expect(defaults.models).toHaveLength(2);
  expect(defaults.models?.[0]?.label).toBe("Flagship");
  expect(defaults.profiles?.work?.modelId).toBe("work-model");
  expect(defaults.profiles?.work?.interactionMode).toBe("plan");

  const dir = await mkdtemp(join(tmpdir(), "alphacode-profile-"));
  try {
    await writeFile(join(dir, "config.yaml"), yaml, "utf8");
    const ctx = await loadCliContext({ ALPHACODE_HOME: dir }, ["--profile", "work"], dir);
    expect(ctx.config.modelId).toBe("work-model");
    expect(ctx.config.reasoningEffort).toBe("medium");
    expect(ctx.config.interactionMode).toBe("plan");
    expect(ctx.config.permissionMode).toBe("auto");
    expect(ctx.config.baseURL).toBe("http://127.0.0.1:4000/v1");
    expect(ctx.config.noAuth).toBe(true);
    expect(ctx.config.presetModels).toHaveLength(2);

    // Explicit CLI flags override profile values
    const overridden = await loadCliContext({ ALPHACODE_HOME: dir }, ["--profile", "work", "-m", "override-model", "--effort", "xhigh"], dir);
    expect(overridden.config.modelId).toBe("override-model");
    expect(overridden.config.reasoningEffort).toBe("xhigh");

    // Unknown profile throws structured ConfigurationError
    let caught: unknown;
    try {
      await loadCliContext({ ALPHACODE_HOME: dir }, ["--profile", "missing"], dir);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigurationError);
    expect((caught as ConfigurationError).code).toBe("PROFILE_NOT_FOUND");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Plan mode denies writes while allowing reads, reasoning_effort flows to provider, and sessionUsage accumulates", async () => {
  const seenRequests: Array<{ reasoning_effort?: string; messages?: Array<{ role: string; content: unknown }> }> = [];
  let callCount = 0;
  const app = await fixture((body) => {
    seenRequests.push(body as { reasoning_effort?: string; messages?: Array<{ role: string; content: unknown }> });
    callCount++;
    if (callCount === 1) return toolResponse("create_file", { path: "blocked.txt", content: "nope" });
    if (callCount === 2) return textResponse("Plan ready.");
    return textResponse("Built after switching to Build mode.");
  });
  try {
    expect(await app.chat.setInteractionMode?.("plan")).toBe(true);
    expect(await app.chat.setReasoningEffort?.("high")).toBe(true);
    expect(app.chat.state.interactionMode).toBe("plan");
    expect(app.chat.state.reasoningEffort).toBe("high");

    await app.chat.send("Draft a plan");
    await waitFor(() => !app.chat.state.busy && app.chat.state.messages.some(m => m.text === "Plan ready."));

    // Plan mode denied create_file, injected plan directive, and sent reasoning_effort=high
    const createTool = app.chat.state.messages.find(m => m.tool?.name === "create_file")?.tool;
    expect(createTool?.status).toBe("denied");
    expect(seenRequests[0]?.reasoning_effort).toBe("high");
    expect(JSON.stringify(seenRequests[0]?.messages)).toContain("Plan mode (read-only)");
    expect(app.chat.state.sessionUsage?.turns).toBe(1);

    // Switch back to Build mode & turn off reasoning effort
    expect(await app.chat.setInteractionMode?.("default")).toBe(true);
    expect(await app.chat.setReasoningEffort?.("off")).toBe(true);

    await app.chat.send("Now build");
    await waitFor(() => !app.chat.state.busy && app.chat.state.messages.some(m => m.text === "Built after switching to Build mode."));
    const lastReq = seenRequests.at(-1);
    expect(lastReq?.reasoning_effort).toBeUndefined();
    expect(JSON.stringify(lastReq?.messages)).not.toContain("Plan mode (read-only)");
    expect(app.chat.state.sessionUsage?.turns).toBe(2);
  } finally {
    await app.dispose();
  }
});

test("Paste folding collapses large pastes cleanly and expands transparently on submit", () => {
  expect(shouldFoldPaste("short\n2\n3")).toBe(false);
  const large = Array.from({ length: 15 }, (_, i) => `Error line ${i + 1}`).join("\n");
  expect(shouldFoldPaste(large)).toBe(true);

  const store = createPasteStore();
  const token = store.fold(large, ({ id, lines }) => `[Pasted text #${id} · ${lines} lines]`);
  expect(token).toBe("[Pasted text #1 · 15 lines]");
  expect(store.expand(`Fix this:\n${token}\nThanks`)).toBe(`Fix this:\n${large}\nThanks`);
  store.clear();
  expect(store.size()).toBe(0);
});

test("TUI supports Shift+Tab Plan mode, ModelPanel presets & Tab effort, Ctrl+V image/paste folding, Esc×2 rewind, and /status usage", async () => {
  let modelId = "gpt-5.4";
  let state: ChatState = {
    sessionTitle: "Batch 5",
    messages: [
      { id: "u1", sourceId: "u1", role: "user", text: "First turn prompt" },
      { id: "a1", role: "assistant", text: "First reply" },
      { id: "u2", sourceId: "u2", role: "user", text: "Second turn prompt" },
      { id: "a2", role: "assistant", text: "Second reply" },
    ],
    busy: false,
    closing: false,
    canSend: true,
    status: "Ready",
    phase: "idle",
    permissionMode: "ask",
    interactionMode: "default",
    reasoningEffort: "off",
    sessionUsage: { inputTokens: 12400, outputTokens: 3100, totalTokens: 15500, turns: 2 },
    contextUsage: { modelId: "gpt-5.4", contextWindow: 200_000, windowSource: "model", tokens: { system: 2000, tools: 1000, messages: 5000, total: 8000 } },
    settingsSaving: false,
    connection: "connected",
  };
  const listeners = new Set<(next: ChatState) => void>();
  const sent: Array<{ input: string; attachments?: readonly ChatAttachment[] }> = [];
  let cleanedImage = false;
  let forkedCalls = 0;
  let rewoundTurnIndex = -1;
  const emit = () => { for (const listener of listeners) listener(state); };

  const makeChat = (id: string, customState?: ChatState): Chat => {
    const localState = customState ?? state;
    return {
      get state() { return id === "b5-main" ? state : localState; },
      get modelId() { return modelId; },
      workspaceRoot: "/workspace/alpha",
      sessionId: id,
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      async send(input, _req, attachments) { sent.push({ input, attachments }); },
      cancel() { /* No-op. */ },
      answerApproval() { /* No-op. */ },
      async setPermissionMode(mode) { state = { ...state, permissionMode: mode }; emit(); return true; },
      async setInteractionMode(mode: InteractionMode) { state = { ...state, interactionMode: mode }; emit(); return true; },
      async setReasoningEffort(effort: ReasoningEffort) { state = { ...state, reasoningEffort: effort }; emit(); return true; },
      async setModelId(next) { modelId = next; emit(); return true; },
      async uploadFiles(paths) {
        return paths.map((p, i) => ({ id: `att-${i}`, name: p.split(/[\\/]/).at(-1) ?? "clipboard.png", mediaType: "image/png", size: 2048 }));
      },
      async close() { /* No-op. */ },
    };
  };

  const mainChat = makeChat("b5-main");
  const manager: SessionManager = {
    projectId: "p1",
    workspaceRoot: "/workspace/alpha",
    async listSessions() { return []; },
    async searchSessions() { return []; },
    async createSession() { return mainChat; },
    async openSession() { return mainChat; },
    async deleteSession() { /* No-op. */ },
    async forkSession() {
      forkedCalls++;
      return makeChat("b5-forked", { ...state, sessionTitle: "Batch 5 (fork)" });
    },
    async rewindSession(_id, opts) {
      rewoundTurnIndex = opts.turnIndex ?? -1;
      const truncated = { ...state, messages: state.messages.slice(0, 2) };
      state = truncated;
      return { chat: makeChat("b5-rewound", truncated), rewoundPrompt: "Second turn prompt" };
    },
  };

  const ui = await testRender(
    <App
      chat={mainChat}
      manager={manager}
      presetModels={[
        { id: "gpt-5.4", label: "Flagship", reasoningEffort: "high" },
        { id: "claude-sonnet-4", label: "Balanced" },
      ]}
      onReadClipboardImage={async () => ({ path: "/tmp/clip.png", cleanup: async () => { cleanedImage = true; } })}
      onExit={() => undefined}
    />,
    { width: 100, height: 32 },
  );
  const input = ui.renderer.root.findDescendantById("prompt") as TextareaRenderable;
  try {
    await ui.renderOnce();

    // 1. Shift+Tab toggles Plan mode (badge + prompt)
    ui.mockInput.pressTab({ shift: true });
    await waitFor(async () => {
      await ui.renderOnce();
      return state.interactionMode === "plan" && ui.captureCharFrame().includes("PLAN");
    });
    expect(ui.captureCharFrame()).toContain("plan ›");

    // 2. /model shows presets & Tab cycles reasoning effort
    input.setText("/model");
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      return Boolean(ui.renderer.root.findDescendantById("model-panel"));
    });
    expect(ui.captureCharFrame()).toContain("Flagship");
    expect(ui.captureCharFrame()).toContain("Effort:");
    ui.mockInput.pressTab();
    await waitFor(() => state.reasoningEffort === "minimal");
    ui.mockInput.pressEscape();
    await waitFor(async () => {
      await ui.renderOnce();
      return !ui.renderer.root.findDescendantById("model-panel");
    });
    await Bun.sleep(40);

    // 3. /status shows Mode, Reasoning, and cumulative Usage
    input.setText("/status");
    ui.mockInput.pressEnter();
    await ui.renderOnce();
    const statusFrame = ui.captureCharFrame();
    expect(statusFrame).toContain("Plan (read-only)");
    expect(statusFrame).toContain("12.4K in");
    expect(statusFrame).toContain("3.1K out");

    // 4. Ctrl+V pastes clipboard image, uploads, stages attachment, and cleans up temp file
    ui.mockInput.pressKey("v", { ctrl: true });
    await waitFor(async () => {
      await ui.renderOnce();
      return cleanedImage && Boolean(ui.renderer.root.findDescendantById("pending-attachments"));
    });
    expect(ui.captureCharFrame()).toContain("clip.png");

    // 5. Large bracketed paste folds into 1-line token and expands transparently on Enter
    const giantLog = Array.from({ length: 16 }, (_, i) => `Stack frame #${i + 1}`).join("\n");
    await ui.mockInput.pasteBracketedText(giantLog);
    await ui.renderOnce();
    expect(input.plainText).toContain("[Pasted text #1 · 16 lines]");
    expect(input.height).toBe(1);
    ui.mockInput.pressEnter();
    await waitFor(() => sent.length === 1);
    expect(sent[0]?.input).toBe(giantLog);
    expect(sent[0]?.attachments?.[0]?.name).toBe("clip.png");

    // 6. Double-Esc when idle & empty opens RewindPanel; Enter rewinds & pre-fills Composer
    ui.mockInput.pressEscape();
    await Bun.sleep(40);
    ui.mockInput.pressEscape();
    await waitFor(async () => {
      await ui.renderOnce();
      return Boolean(ui.renderer.root.findDescendantById("rewind-panel"));
    });
    expect(ui.captureCharFrame()).toContain("Second turn prompt");
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      return rewoundTurnIndex === 1 && !ui.renderer.root.findDescendantById("rewind-panel");
    });
    expect(input.plainText).toBe("Second turn prompt");

    // 7. /fork forks session
    input.setText("/fork");
    ui.mockInput.pressEnter();
    await waitFor(() => forkedCalls === 1);
  } finally {
    await ui.dispose();
  }
});

test("Silkiness polish: fuzzy/alias commands, smart Tab space, Ctrl+C draft safety, Ctrl+U clear, and ephemeral dock toast", async () => {
  expect(matchingCommands("/undo")[0]?.name).toBe("/rewind");
  expect(matchingCommands("/quit")[0]?.name).toBe("/exit");

  let exits = 0;
  let state: ChatState = {
    sessionTitle: "Polish",
    messages: [],
    busy: false,
    closing: false,
    canSend: true,
    status: "Ready",
    phase: "idle",
    permissionMode: "ask",
    interactionMode: "default",
    settingsSaving: false,
    connection: "connected",
  };
  const listeners = new Set<(next: ChatState) => void>();
  const chat: Chat = {
    get state() { return state; },
    modelId: "gpt-5.4",
    workspaceRoot: "/workspace/alpha",
    sessionId: "polish-1",
    subscribe(l) { listeners.add(l); return () => { listeners.delete(l); }; },
    async send() { /* No-op. */ },
    cancel() { /* No-op. */ },
    answerApproval() { /* No-op. */ },
    async setPermissionMode() { return true; },
    async setInteractionMode(mode) { state = { ...state, interactionMode: mode }; for (const l of listeners) l(state); return true; },
    async close() { /* No-op. */ },
  };

  const ui = await testRender(<App chat={chat} onExit={() => { exits++; }} />, { width: 96, height: 24 });
  const input = ui.renderer.root.findDescendantById("prompt") as TextareaRenderable;
  try {
    await ui.renderOnce();
    // Welcome quick tips visible on empty session
    expect(ui.captureCharFrame()).toContain("Shift+Tab Plan");

    // Tab on command with arguments appends trailing space; Ctrl+U clears draft
    await ui.mockInput.typeText("/ef");
    ui.mockInput.pressTab();
    expect(input.plainText).toBe("/effort ");
    ui.mockInput.pressKey("u", { ctrl: true });
    expect(input.plainText).toBe("");

    // Shift+Tab renders ephemeral dock toast without polluting conversation scrollbox
    ui.mockInput.pressTab({ shift: true });
    await waitFor(async () => {
      await ui.renderOnce();
      return Boolean(ui.renderer.root.findDescendantById("dock-toast"));
    });
    expect(ui.captureCharFrame()).toContain("Plan mode enabled");
    expect(ui.renderer.root.findDescendantById("conversation")?.getChildrenCount()).toBe(1);

    // Ctrl+C with non-empty draft clears draft instead of exiting; second Ctrl+C exits
    await ui.mockInput.typeText("unsent important prompt");
    await ui.renderOnce();
    ui.mockInput.pressCtrlC();
    await waitFor(async () => {
      await ui.renderOnce();
      return input.plainText === "";
    });
    expect(exits).toBe(0);
    expect(ui.captureCharFrame()).toContain("Cleared input");

    ui.mockInput.pressCtrlC();
    expect(exits).toBe(1);
  } finally {
    await ui.dispose();
  }
});
