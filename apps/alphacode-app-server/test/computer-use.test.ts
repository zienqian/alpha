import { createHash } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodingAction } from "@alpha/coding-agent";
import { readSkill } from "@alpha/coding-agent";
import type { GenerateInput, LanguageModel, StreamEvent } from "@alpha/provider";
import {
  batchRequiresHeaded,
  compactSnapshotData,
  findSafePolicyDeniedRetryIndex,
  matchInstalledApp,
  matchOpenWindow,
  normalizeBatchStep,
  resolveNativeAgentDesktopPath,
  type DesktopDriver,
  type DesktopWindowInfo,
} from "../src/personal/desktop-driver";
import {
  createPersonalDesktopSession,
  formatLiveDesktopContext,
  matchDesktopFastPath,
  resolveDesktopFastThinkingCandidates,
} from "../src/personal/desktop-session";
import { createDesktopRoutes } from "../src/server/desktop";
import { evaluatePermissionPolicy } from "../src/runtime/permission-policy";
import { suggestCommandApprovalRule } from "../src/runtime/permission-rules";
import { builtinSkillRoot, loadRuntimeSkills } from "../src/runtime/skills";

function commandAction(command: string): CodingAction {
  return {
    kind: "command",
    cwd: process.cwd(),
    call: {
      assistantId: "a1",
      callId: "c1",
      name: "run_command",
      arguments: { command },
      effect: "write",
    },
    preview: { type: "command", command, cwd: process.cwd(), shell: "pwsh" },
    digest: "d1",
  };
}

function createMockDriver(overrides: Partial<DesktopDriver> = {}): DesktopDriver {
  return {
    warmup() { /* offline noop */ },
    async listWindows() { return []; },
    async openTarget(opts) {
      return { ok: true, data: { action: "launched", target: opts.target } };
    },
    async inspect() {
      return { ok: true, data: { nodes: [] } };
    },
    async act(opts) {
      return { ok: true, data: { steps: opts.steps.map((s, i) => ({ index: i, command: s.command, ok: true })) } };
    },
    async controlMedia(opts) {
      return { ok: true, data: { action: opts.action, ...(opts.app ? { app: opts.app } : {}) } };
    },
    async runShell() {
      return { ok: true, data: { exitCode: 0, stdout: "", stderr: "" } };
    },
    ...overrides,
  };
}

test("built-in computer-use skill loads cleanly and references cross-platform agent-desktop and batch", async () => {
  const root = await builtinSkillRoot();
  expect(root).toBeDefined();
  const loaded = await loadRuntimeSkills({
    workspaceRoot: process.cwd(),
    configDirectory: join(tmpdir(), "alphacode-nonexistent-config"),
    databasePath: join(tmpdir(), "alphacode-nonexistent.db"),
    modelId: "test-model",
    baseURL: "https://offline.invalid/v1",
    apiKeyEnv: "UNUSED",
    noAuth: true,
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
  }, process.cwd(), { builtinNames: ["computer-use"] });

  const desktopSkill = loaded.skills.find(skill => skill.name === "computer-use");
  expect(desktopSkill).toBeDefined();
  if (!desktopSkill) throw new Error("computer-use skill missing");
  expect(desktopSkill.userInvocable).toBe(true);
  expect(desktopSkill.disableModelInvocation).toBe(false);
  expect(desktopSkill.description).toContain("agent-desktop");

  const full = await readSkill(desktopSkill);
  expect(full.content).toContain("Windows");
  expect(full.content).toContain("macOS");
  expect(full.content).toContain("Linux");
  expect(full.content).toContain("Do NOT use `agent-desktop screenshot`");
  expect(full.content).toContain("Get-StartApps");
  expect(full.content).toContain("shell:AppsFolder");
  expect(full.content).toContain("agent-desktop batch");
});

test("agent-desktop permission policy auto-allows safe read-only observations and gates mutations", () => {
  for (const cmd of [
    "agent-desktop --version",
    "agent-desktop version",
    "agent-desktop status",
    "agent-desktop skills get desktop",
    "agent-desktop skills get platform",
    "agent-desktop list-windows",
    "agent-desktop list-windows --app \"Visual Studio Code\"",
    "agent-desktop list-apps",
    "agent-desktop list-displays",
    "agent-desktop list-surfaces --app Finder",
    "agent-desktop snapshot -i --compact --app \"微信\"",
    "agent-desktop --session qa snapshot -i --max-depth 8 --window-id win-12",
    "agent-desktop find --app \"飞书\" --role button --name \"保存\" --first",
    "agent-desktop get '@s8f3k2p9:e12' --property value",
    "agent-desktop is '@s8f3k2p9:e8' --property checked",
  ]) {
    expect(evaluatePermissionPolicy("auto", commandAction(cmd), "default").decision).toBe("allow");
    expect(evaluatePermissionPolicy("auto", commandAction(cmd), "plan").decision).toBe("allow");
  }

  for (const cmd of [
    "agent-desktop launch Notepad",
    "agent-desktop click '@s8f3k2p9:e12'",
    "agent-desktop set-value '@s8f3k2p9:e4' \"hello\"",
    "agent-desktop type '@s8f3k2p9:e4' \"hello\"",
    "agent-desktop press ctrl+s",
    "agent-desktop close-app Notepad --force",
    "agent-desktop screenshot --app Finder shot.png",
    "agent-desktop snapshot -i --screenshot out.html",
    "agent-desktop snapshot -i --trace trace.jsonl",
    "agent-desktop snapshot -i --headed",
    "agent-desktop list-windows && rm -rf /",
    "agent-desktop list-windows; calc",
    "agent-desktop snapshot -i --app \"$(whoami)\"",
    "agent-desktop status\nrm -rf /",
  ]) {
    expect(evaluatePermissionPolicy("auto", commandAction(cmd), "default").decision).toBe("ask");
    expect(evaluatePermissionPolicy("auto", commandAction(cmd), "plan").decision).toBe("deny");
  }

  expect(suggestCommandApprovalRule("agent-desktop click @s8f3k2p9:e12")).toBe("run_command(agent-desktop click *)");
  expect(suggestCommandApprovalRule("agent-desktop set-value @s8f3k2p9:e4 hello")).toBe("run_command(agent-desktop set-value *)");
  expect(suggestCommandApprovalRule("agent-desktop press ctrl+s")).toBe("run_command(agent-desktop press *)");
  expect(suggestCommandApprovalRule("agent-desktop launch notepad")).toBeUndefined();
  expect(suggestCommandApprovalRule("agent-desktop close-app notepad")).toBeUndefined();
  expect(suggestCommandApprovalRule("agent-desktop permissions --guide")).toBeUndefined();
});

test("resolveNativeAgentDesktopPath unwraps Windows .ps1/.cmd shims directly to compiled Rust binary", () => {
  const nativeExe = "C:\\tools\\fnm\\node_modules\\agent-desktop\\bin\\agent-desktop-win32-x64.exe";
  const resolved = resolveNativeAgentDesktopPath({
    whichPath: "C:\\tools\\fnm\\agent-desktop.ps1",
    platform: "win32",
    arch: "x64",
    fileExists: p => p === nativeExe,
  });
  expect(resolved).toEqual({
    executable: nativeExe,
    prefixArgs: [],
    isDirectNative: true,
  });

  const macNative = "/opt/homebrew/lib/node_modules/agent-desktop/bin/agent-desktop-darwin-arm64";
  const resolvedMac = resolveNativeAgentDesktopPath({
    whichPath: "/opt/homebrew/bin/agent-desktop",
    platform: "darwin",
    arch: "arm64",
    fileExists: p => p === macNative,
  });
  expect(resolvedMac).toEqual({
    executable: macNative,
    prefixArgs: [],
    isDirectNative: true,
  });
});

test("app & window matching handles Chinese/English aliases and avoids uninstall shortcuts", () => {
  const apps = [
    { name: "卸载微信", appId: "uninstall-wechat" },
    { name: "WeChat", appId: "Tencent.WeChat" },
    { name: "抖音", appId: "Bytedance.Douyin" },
    { name: "Visual Studio Code", appId: "Microsoft.VSCode" },
  ];
  expect(matchInstalledApp("微信", apps)?.appId).toBe("Tencent.WeChat");
  expect(matchInstalledApp("douyin", apps)?.appId).toBe("Bytedance.Douyin");
  expect(matchInstalledApp("vscode", apps)?.appId).toBe("Microsoft.VSCode");

  const windows: DesktopWindowInfo[] = [
    { id: "w-1", appName: "WeChat.exe", title: "微信", isFocused: false, minimized: true, visible: true },
    { id: "w-2", appName: "chrome.exe", title: "Google Chrome", isFocused: true, minimized: false, visible: true },
  ];
  expect(matchOpenWindow("微信", windows)?.id).toBe("w-1");
  expect(matchOpenWindow("谷歌浏览器", windows)?.id).toBe("w-2");
});

test("normalizeBatchStep maps common LLM field aliases and blocks unconfirmed force-close", () => {
  const clickRes = normalizeBatchStep({ command: "click", args: { ref: "@s1:e2", timeoutMs: 2000 } });
  expect(clickRes).toEqual({
    ok: true,
    entry: { command: "click", args: { ref_id: "@s1:e2", timeout_ms: 2000 } },
  });

  const pressRes = normalizeBatchStep({ command: "press", args: { keys: "ctrl+l", windowId: "w-9" } });
  expect(pressRes).toEqual({
    ok: true,
    entry: { command: "press", args: { combo: "ctrl+l", window_id: "w-9" } },
  });

  const setValRes = normalizeBatchStep({ command: "set_value", args: { refId: "@s1:e4", text: "React" } });
  expect(setValRes).toEqual({
    ok: true,
    entry: { command: "set-value", args: { ref_id: "@s1:e4", value: "React" } },
  });

  const blocked = normalizeBatchStep({ command: "close-app", args: { app: "Notepad", force: true } });
  expect(blocked.ok).toBe(false);
  if (!blocked.ok) expect(blocked.code).toBe("CONFIRMATION_REQUIRED");

  const confirmed = normalizeBatchStep(
    { command: "close-app", args: { app: "Notepad", force: true } },
    { confirmedDestructive: true },
  );
  expect(confirmed.ok).toBe(true);
});

test("compactSnapshotData compresses deeply nested verbose trees while preserving refs, labels, values, and states", () => {
  const verboseTree = {
    app: "Electron.exe",
    snapshot_id: "s1abc",
    ref_count: 2,
    tree: {
      role: "group",
      role_description: "区域",
      subrole: "region",
      available_actions: ["ScrollTo"],
      children: [{
        role: "group",
        role_description: "区域",
        available_actions: ["ScrollTo"],
        children: [
          {
            ref_id: "@s1abc:e1",
            role: "button",
            role_description: "按钮",
            subrole: "button",
            name: "Minimize",
            available_actions: ["Click", "ScrollTo", "SetFocus"],
            states: ["visible", "enabled"],
          },
          {
            ref_id: "@s1abc:e2",
            role: "textfield",
            role_description: "编辑",
            name: "搜索",
            value: "React",
            available_actions: ["SetValue", "SetFocus"],
            states: ["visible", "enabled", "focused"],
          },
        ],
      }],
    },
  };

  const compact = compactSnapshotData(verboseTree) as {
    app: string;
    snapshotId: string;
    refCount: number;
    elements: string;
  };
  expect(compact.app).toBe("Electron.exe");
  expect(compact.snapshotId).toBe("s1abc");
  expect(compact.refCount).toBe(2);
  expect(compact.elements).toContain('@s1abc:e1 button "Minimize"');
  expect(compact.elements).toContain('@s1abc:e2 textfield "搜索" val="React" [focused]');
  expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(verboseTree).length * 0.65);

  const empty = compactSnapshotData({
    app: "CanvasGame.exe",
    snapshot_id: "s2empty",
    ref_count: 0,
    tree: { role: "group", children: [] },
  }) as { elements: string; hint?: string; noActionableControls?: boolean };
  expect(empty.elements).toBe("");
  expect(empty.noActionableControls).toBe(true);
  expect(empty.hint).toContain("screenshot");

  // CEF/self-drawn app (like NetEase CloudMusic) exposing only group/image shells must also flag noActionableControls
  const cefShellOnly = compactSnapshotData({
    app: "cloudmusic.exe",
    snapshot_id: "s3cef",
    ref_count: 2,
    tree: {
      role: "document",
      ref_id: "@s3cef:e1",
      name: "网易云音乐",
      children: [{ role: "group", ref_id: "@s3cef:e2" }, { role: "image", ref_id: "@s3cef:e3", name: "logo" }],
    },
  }) as { actionableCount?: number; noActionableControls?: boolean };
  expect(cefShellOnly.actionableCount).toBe(0);
  expect(cefShellOnly.noActionableControls).toBe(true);
});

test("batchRequiresHeaded and findSafePolicyDeniedRetryIndex eliminate predictable Windows POLICY_DENIED round-trips safely", () => {
  expect(batchRequiresHeaded([{ command: "click", args: { ref_id: "@s1:e1" } }], "win32")).toBe(false);
  expect(batchRequiresHeaded([{ command: "set-value", args: { ref_id: "@s1:e2", value: "hi" } }], "win32")).toBe(false);
  expect(batchRequiresHeaded([{ command: "focus-window", args: { window_id: "w-1" } }], "win32")).toBe(true);
  expect(batchRequiresHeaded([{ command: "press", args: { combo: "return" } }], "win32")).toBe(true);
  expect(batchRequiresHeaded([{ command: "press", args: { combo: "return" } }], "darwin")).toBe(false);
  expect(batchRequiresHeaded([{ command: "mouse-click", args: { xy: "100,200" } }], "win32")).toBe(true);
  expect(batchRequiresHeaded([{ command: "mouse-click", args: { window_id: "w-1", window_xy: "10,20" } }], "win32")).toBe(false);

  expect(findSafePolicyDeniedRetryIndex({
    ok: false,
    code: "BATCH_STEP_FAILED",
    data: {
      steps: [
        { index: 0, command: "click", ok: true },
        {
          index: 1,
          command: "type",
          ok: false,
          error: { code: "POLICY_DENIED", disposition: { delivery: "not_delivered", retry: "safe" } },
        },
      ],
    },
  })).toBe(1);

  // Never auto-retry if delivery was uncertain/delivered
  expect(findSafePolicyDeniedRetryIndex({
    ok: false,
    code: "BATCH_STEP_FAILED",
    data: {
      steps: [{
        index: 0,
        command: "click",
        ok: false,
        error: { code: "POLICY_DENIED", disposition: { delivery: "delivered_unverified", retry: "unsafe" } },
      }],
    },
  })).toBe(-1);
});

test("all Desktop Mode tool schemas define non-empty properties on every OBJECT node for strict Gemini compatibility", async () => {
  const seenInputs: GenerateInput[] = [];
  const model = createMockDesktopModel(input => {
    seenInputs.push(input);
    return "ok";
  });
  const desktop = createPersonalDesktopSession({
    resolveModel: async () => ({ model, fingerprint: "test|gemini-schema" }),
    resolveCwd: async () => process.cwd(),
    driver: createMockDriver(),
    idleResetMs: 0,
  });

  try {
    for await (const ev of desktop.streamTurn("检查工具")) {
      void ev;
    }
    const tools = seenInputs[0]?.tools ?? [];
    expect(tools.length).toBe(5);

    const assertValidObjectSchemas = (schema: unknown, path: string) => {
      if (!schema || typeof schema !== "object") return;
      const node = schema as Record<string, unknown>;
      if (node.type === "object") {
        const props = node.properties as Record<string, unknown> | undefined;
        expect(props && Object.keys(props).length > 0, `Empty OBJECT schema at ${path}`).toBe(true);
        if (props) {
          for (const [k, v] of Object.entries(props)) {
            assertValidObjectSchemas(v, `${path}.${k}`);
          }
        }
      }
      if (node.items) {
        assertValidObjectSchemas(node.items, `${path}[]`);
      }
    };

    for (const tool of tools) {
      assertValidObjectSchemas(tool.inputSchema, tool.name);
    }
  } finally {
    await desktop.close();
  }
});

test("PersonalDesktopSession hydrates on-demand screenshot tool results into inline vision images and fails fast on hung models", async () => {
  // 1x1 valid PNG fixture written to OS tmpdir
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  const shotPath = join(tmpdir(), `alphacode-test-desktop-shot-${Date.now()}.png`);
  await writeFile(shotPath, tinyPng);
  const sha256 = createHash("sha256").update(tinyPng).digest("hex");

  let sawInlineImage = false;
  let turnCall = 0;
  const visionModel: LanguageModel = {
    provider: "test",
    modelId: "gemini-3.8-flash",
    async generate() { throw new Error("expected stream"); },
    async *stream(input): AsyncIterable<StreamEvent> {
      turnCall += 1;
      if (turnCall === 1) {
        yield {
          type: "finish",
          result: {
            outcome: "tool_calls",
            text: "",
            toolCalls: [{ id: "tc-shot", name: "desktop_inspect", arguments: { mode: "screenshot", windowId: "w-1" } }],
            finishReason: "tool_calls",
            usage: { inputTokens: 10, outputTokens: 10 },
          },
        };
        return;
      }
      const toolMsg = input.messages.find(m => m.role === "tool");
      if (toolMsg && Array.isArray(toolMsg.content)) {
        sawInlineImage = toolMsg.content.some(part => part.type === "image" && part.mediaType === "image/png");
      }
      yield { type: "text-delta", text: "看到了界面上的按钮。" };
      yield {
        type: "finish",
        result: {
          outcome: "completed",
          text: "看到了界面上的按钮。",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 20, outputTokens: 8 },
        },
      };
    },
  };

  const driver = createMockDriver({
    async inspect(opts) {
      expect(opts.mode).toBe("screenshot");
      return {
        ok: true,
        data: {
          windowId: "w-1",
          image: {
            kind: "alpha.tool-image",
            source: "path",
            path: shotPath,
            mediaType: "image/png",
            size: tinyPng.byteLength,
            sha256,
          },
        },
      };
    },
  });

  const desktop = createPersonalDesktopSession({
    resolveModel: async () => ({ model: visionModel, fingerprint: "test|vision" }),
    resolveCwd: async () => process.cwd(),
    driver,
    idleResetMs: 0,
  });

  try {
    let doneText = "";
    for await (const ev of desktop.streamTurn("看看屏幕上有什么")) {
      if (ev.type === "done") doneText = ev.text;
    }
    expect(sawInlineImage).toBe(true);
    expect(doneText).toBe("看到了界面上的按钮。");
  } finally {
    await desktop.close();
    await rm(shotPath, { force: true }).catch(() => undefined);
  }

  // Fast first-event timeout catches hung upstream proxies cleanly
  const hungModel: LanguageModel = {
    provider: "test",
    modelId: "gemini/gemini-3.8-flash",
    async generate() { return await new Promise(() => undefined); },
    async *stream(input): AsyncIterable<StreamEvent> {
      await new Promise<void>((_, reject) => {
        input.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      yield {
        type: "finish",
        result: { outcome: "completed", text: "", toolCalls: [], finishReason: "stop" },
      };
    },
  };

  const hungDesktop = createPersonalDesktopSession({
    resolveModel: async () => ({ model: hungModel, fingerprint: "test|hung" }),
    resolveCwd: async () => process.cwd(),
    driver: createMockDriver(),
    fastPath: false,
    firstEventTimeoutMs: 60,
    idleResetMs: 0,
  });

  try {
    let caughtCode = "";
    try {
      for await (const ev of hungDesktop.streamTurn("打开微信")) {
        void ev;
      }
    } catch (err) {
      caughtCode = (err as { code?: string })?.code ?? "";
    }
    expect(caughtCode).toBe("MODEL_TIMEOUT");
  } finally {
    await hungDesktop.close();
  }
});

function createMockDesktopModel(
  responder: (input: GenerateInput) => Promise<string> | string,
): LanguageModel {
  return {
    provider: "test",
    modelId: "desktop-test-model",
    async generate(input) {
      const text = await responder(input);
      return {
        outcome: "completed",
        text,
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    },
    async *stream(input): AsyncIterable<StreamEvent> {
      const text = await responder(input);
      if (text) yield { type: "text-delta", text };
      yield {
        type: "finish",
        result: {
          outcome: "completed",
          text,
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 5 },
        },
      };
    },
  };
}

test("PersonalDesktopSession exposes dedicated orchestrated desktop tools, strips coding prompt bloat, pre-injects live windows, and keeps continuity", async () => {
  const seenInputs: GenerateInput[] = [];
  let turnNum = 0;
  const model = createMockDesktopModel(input => {
    seenInputs.push(input);
    turnNum += 1;
    return `Desktop reply #${turnNum}`;
  });

  const liveWindows: DesktopWindowInfo[] = [
    { id: "w-10", appName: "QQ.exe", title: "QQ", isFocused: true, minimized: false, visible: true },
    { id: "w-20", appName: "chrome.exe", title: "Chrome", isFocused: false, minimized: true, visible: true },
  ];
  const driver = createMockDriver({
    async listWindows() { return liveWindows; },
  });

  const desktop = createPersonalDesktopSession({
    resolveModel: async () => ({ model, fingerprint: "test|desktop-1" }),
    resolveCwd: async () => process.cwd(),
    driver,
    idleResetMs: 0,
  });

  try {
    // Turn 1
    let turn1Text = "";
    for await (const ev of desktop.streamTurn("打开 Chrome 搜索 React")) {
      if (ev.type === "done") turn1Text = ev.text;
    }
    expect(turn1Text).toBe("Desktop reply #1");

    // Verify lean orchestrated tool surface (no coding tools, no raw run_command)
    const firstInput = seenInputs[0];
    expect(firstInput).toBeDefined();
    expect(firstInput?.tools?.map(t => t.name)).toEqual([
      "desktop_open",
      "desktop_inspect",
      "desktop_act",
      "desktop_media",
      "desktop_shell",
    ]);

    const sysMsg = firstInput?.messages.find(m => m.role === "system");
    const sysText = typeof sysMsg?.content === "string" ? sysMsg.content : "";
    expect(sysText).toContain("agent-desktop");
    expect(sysText).not.toContain("You are a coding agent");
    expect(sysText).not.toContain("Before substantial tool work, briefly state the intended action");
    expect(sysText).not.toContain("agent-browser open");

    // Verify live window context was pre-injected into Turn 1 user message
    const firstUser = firstInput?.messages.find(m => m.role === "user");
    const firstUserText = typeof firstUser?.content === "string" ? firstUser.content : "";
    expect(firstUserText).toContain(formatLiveDesktopContext(liveWindows));
    expect(firstUserText).toContain("QQ.exe,w-10");
    expect(firstUserText).toContain("Chrome(chrome.exe,w-20,最小化)");
    expect(firstUserText).toContain("打开 Chrome 搜索 React");

    // Turn 2 stays in the same in-memory session (sees turn 1 history)
    let turn2Text = "";
    for await (const ev of desktop.streamTurn("点第一个链接")) {
      if (ev.type === "done") turn2Text = ev.text;
    }
    expect(turn2Text).toBe("Desktop reply #2");
    const secondInput = seenInputs[1];
    const hasTurn1InHistory = secondInput?.messages.some(
      m => m.role === "user" && typeof m.content === "string" && m.content.includes("打开 Chrome 搜索 React"),
    );
    expect(hasTurn1InHistory).toBe(true);

    // Reset wipes in-memory history cleanly
    await desktop.reset();
    let turn3Text = "";
    for await (const ev of desktop.streamTurn("重新开始")) {
      if (ev.type === "done") turn3Text = ev.text;
    }
    expect(turn3Text).toBe("Desktop reply #3");
    const thirdInput = seenInputs[2];
    const leakedOldTurn = thirdInput?.messages.some(
      m => m.role === "user" && typeof m.content === "string" && m.content.includes("打开 Chrome 搜索 React"),
    );
    expect(leakedOldTurn).toBe(false);
  } finally {
    await desktop.close();
  }
});

test("PersonalDesktopSession suppresses intermediate pre-tool narration and emits only the final answer while executing batched tools", async () => {
  const openedTargets: string[] = [];
  const actedBatches: unknown[] = [];

  const driver = createMockDriver({
    async openTarget(opts) {
      openedTargets.push(opts.target);
      return { ok: true, data: { action: "launched", target: opts.target, window: { id: "w-99" } } };
    },
    async act(opts) {
      actedBatches.push(opts.steps);
      return { ok: true, data: { steps: opts.steps.map((s, i) => ({ index: i, command: s.command, ok: true })) } };
    },
  });

  let callIndex = 0;
  const chattyToolModel: LanguageModel = {
    provider: "test",
    modelId: "chatty-desktop-model",
    async generate() {
      throw new Error("expected stream");
    },
    async *stream(): AsyncIterable<StreamEvent> {
      callIndex += 1;
      if (callIndex === 1) {
        // Model tries to narrate before calling desktop_open — must NEVER leak to UI/TTS!
        yield { type: "text-delta", text: "我先帮你检查一下窗口，然后再去打开微信。" };
        yield {
          type: "finish",
          result: {
            outcome: "tool_calls",
            text: "我先帮你检查一下窗口，然后再去打开微信。",
            toolCalls: [{ id: "tc-1", name: "desktop_open", arguments: { target: "微信", observe: true } }],
            finishReason: "tool_calls",
            usage: { inputTokens: 20, outputTokens: 15 },
          },
        };
        return;
      }
      if (callIndex === 2) {
        // Model tries to narrate again before calling batched desktop_act
        yield { type: "text-delta", text: "好的现在我再点击输入框并发送。" };
        yield {
          type: "finish",
          result: {
            outcome: "tool_calls",
            text: "好的现在我再点击输入框并发送。",
            toolCalls: [{
              id: "tc-2",
              name: "desktop_act",
              arguments: {
                steps: [
                  { command: "set-value", args: { ref_id: "@s1:e4", value: "你好" } },
                  { command: "press", args: { combo: "return" } },
                ],
              },
            }],
            finishReason: "tool_calls",
            usage: { inputTokens: 30, outputTokens: 20 },
          },
        };
        return;
      }
      // Final answer only
      yield { type: "text-delta", text: "已经帮你打开微信并输入好了。" };
      yield {
        type: "finish",
        result: {
          outcome: "completed",
          text: "已经帮你打开微信并输入好了。",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 40, outputTokens: 10 },
        },
      };
    },
  };

  const desktop = createPersonalDesktopSession({
    resolveModel: async () => ({ model: chattyToolModel, fingerprint: "test|chatty" }),
    resolveCwd: async () => process.cwd(),
    driver,
    idleResetMs: 0,
  });

  try {
    const emittedDeltas: string[] = [];
    const emittedActivities: string[] = [];
    let finalDone = "";

    for await (const ev of desktop.streamTurn("打开微信输入你好")) {
      if (ev.type === "text-delta") emittedDeltas.push(ev.text);
      if (ev.type === "activity" && ev.label) emittedActivities.push(ev.label);
      if (ev.type === "done") finalDone = ev.text;
    }

    expect(openedTargets).toEqual(["微信"]);
    expect(actedBatches).toHaveLength(1);
    expect(emittedActivities).toContain("正在打开 微信");
    expect(emittedActivities).toContain("正在连续执行 2 步操作");
    expect(emittedDeltas).toEqual(["已经帮你打开微信并输入好了。"]);
    expect(finalDone).toBe("已经帮你打开微信并输入好了。");
  } finally {
    await desktop.close();
  }
});

test("standalone /api/desktop/* routes stream turns, report state, await steer, cancel, and reset cleanly", async () => {
  const model = createMockDesktopModel(() => "桌面操作已完成");
  const desktop = createPersonalDesktopSession({
    resolveModel: async () => ({ model, fingerprint: "test|desktop-routes" }),
    resolveCwd: async () => process.cwd(),
    driver: createMockDriver(),
    idleResetMs: 0,
  });
  const handle = createDesktopRoutes({ desktop });

  try {
    const stateRes = await handle(
      new Request("http://127.0.0.1/api/desktop/state", { method: "GET" }),
      new URL("http://127.0.0.1/api/desktop/state"),
    );
    expect(stateRes.status).toBe(200);
    expect(await stateRes.json()).toEqual({ busy: false, activityHint: null });

    const steerRes = await handle(
      new Request("http://127.0.0.1/api/desktop/steer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: "换一个" }),
      }),
      new URL("http://127.0.0.1/api/desktop/steer"),
    );
    expect(steerRes.status).toBe(200);
    expect(await steerRes.json()).toEqual({ steered: false });

    const turnRes = await handle(
      new Request("http://127.0.0.1/api/desktop/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: "看看桌面状态" }),
      }),
      new URL("http://127.0.0.1/api/desktop/turn"),
    );
    expect(turnRes.status).toBe(200);
    expect(turnRes.headers.get("content-type")).toContain("application/x-ndjson");
    const lines = (await turnRes.text())
      .trim()
      .split("\n")
      .map(line => JSON.parse(line) as { type: string; text?: string });
    expect(lines.some(ev => ev.type === "text-delta" && ev.text === "桌面操作已完成")).toBe(true);
    expect(lines.some(ev => ev.type === "done" && ev.text === "桌面操作已完成")).toBe(true);

    const cancelRes = await handle(
      new Request("http://127.0.0.1/api/desktop/cancel", { method: "POST" }),
      new URL("http://127.0.0.1/api/desktop/cancel"),
    );
    expect(cancelRes.status).toBe(200);

    const resetRes = await handle(
      new Request("http://127.0.0.1/api/desktop/reset", { method: "POST" }),
      new URL("http://127.0.0.1/api/desktop/reset"),
    );
    expect(resetRes.status).toBe(200);
  } finally {
    await desktop.close();
  }
});

test("Zero-LLM fast path handles media playback, volume, and pure app opens in <50ms without calling the model", async () => {
  expect(matchDesktopFastPath("播放网易云音乐，放一首音乐")).toMatchObject({
    kind: "media",
    action: "play-pause",
    app: "网易云音乐",
  });
  expect(matchDesktopFastPath("打开网易云音乐放首歌")).toMatchObject({
    kind: "media",
    action: "play-pause",
    app: "网易云音乐",
  });
  expect(matchDesktopFastPath("把网易云音乐打开放首歌吧")).toMatchObject({
    kind: "media",
    action: "play-pause",
    app: "网易云音乐",
  });
  expect(matchDesktopFastPath("嗯，帮我把微信打开一下吧")).toMatchObject({
    kind: "open",
    target: "微信",
  });
  expect(matchDesktopFastPath("把声音调小一点吧")).toMatchObject({
    kind: "media",
    action: "volume-down",
  });
  expect(matchDesktopFastPath("把声音关掉")).toMatchObject({
    kind: "media",
    action: "mute",
  });
  expect(matchDesktopFastPath("下一首")).toMatchObject({ kind: "media", action: "next" });
  expect(matchDesktopFastPath("暂停音乐")).toMatchObject({ kind: "media", action: "play-pause" });
  expect(matchDesktopFastPath("静音")).toMatchObject({ kind: "media", action: "mute" });
  expect(matchDesktopFastPath("音量调大")).toMatchObject({ kind: "media", action: "volume-up" });
  expect(matchDesktopFastPath("打开微信")).toMatchObject({ kind: "open", target: "微信" });

  // Multi-step or specific-song queries must bypass fast path and go to the full agent
  expect(matchDesktopFastPath("播放网易云音乐里的周杰伦晴天")).toBeUndefined();
  expect(matchDesktopFastPath("打开 Chrome 搜索 React")).toBeUndefined();
  expect(matchDesktopFastPath("打开微信输入你好")).toBeUndefined();

  let modelCalls = 0;
  const mediaCalls: Array<{ action: string; app?: string }> = [];
  const openCalls: string[] = [];

  const model = createMockDesktopModel(() => {
    modelCalls += 1;
    return "should not be called";
  });
  const driver = createMockDriver({
    async controlMedia(opts) {
      mediaCalls.push({ action: opts.action, ...(opts.app ? { app: opts.app } : {}) });
      return { ok: true, data: { action: opts.action } };
    },
    async openTarget(opts) {
      openCalls.push(opts.target);
      return { ok: true, data: { action: "focused_existing", target: opts.target } };
    },
  });

  const desktop = createPersonalDesktopSession({
    resolveModel: async () => ({ model, fingerprint: "test|fastpath" }),
    resolveCwd: async () => process.cwd(),
    driver,
    idleResetMs: 0,
  });

  try {
    let reply1 = "";
    for await (const ev of desktop.streamTurn("播放网易云音乐，放一首音乐")) {
      if (ev.type === "done") reply1 = ev.text;
    }
    expect(reply1).toContain("网易云音乐");
    expect(mediaCalls).toEqual([{ action: "play-pause", app: "网易云音乐" }]);
    expect(modelCalls).toBe(0);

    let reply2 = "";
    for await (const ev of desktop.streamTurn("切到 Chrome")) {
      if (ev.type === "done") reply2 = ev.text;
    }
    expect(reply2).toContain("Chrome");
    expect(openCalls).toEqual(["Chrome"]);
    expect(modelCalls).toBe(0);
  } finally {
    await desktop.close();
  }
});

test("PersonalDesktopSession auto-heals HISTORY_BLOCKED after a mid-tool cancellation so follow-up turns never brick", async () => {
  let modelCallCount = 0;
  const model: LanguageModel = {
    provider: "test",
    modelId: "desktop-heal-model",
    async generate() { throw new Error("expected stream"); },
    async *stream(): AsyncIterable<StreamEvent> {
      modelCallCount += 1;
      if (modelCallCount === 1) {
        yield {
          type: "finish",
          result: {
            outcome: "tool_calls",
            text: "",
            toolCalls: [{ id: "tc-slow", name: "desktop_open", arguments: { target: "微信" } }],
            finishReason: "tool_calls",
            usage: { inputTokens: 10, outputTokens: 10 },
          },
        };
        return;
      }
      yield { type: "text-delta", text: "一切正常，已经恢复啦。" };
      yield {
        type: "finish",
        result: {
          outcome: "completed",
          text: "一切正常，已经恢复啦。",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 8 },
        },
      };
    },
  };

  let releaseToolStarted: (() => void) | undefined;
  const toolStarted = new Promise<void>(resolve => { releaseToolStarted = resolve; });

  const driver = createMockDriver({
    async openTarget(_opts, signal) {
      releaseToolStarted?.();
      await new Promise<void>((_, reject) => {
        signal?.addEventListener("abort", () => reject(Object.assign(new Error("DESKTOP_ABORTED"), { code: "DESKTOP_ABORTED" })), { once: true });
      });
      return { ok: true };
    },
  });

  const desktop = createPersonalDesktopSession({
    resolveModel: async () => ({ model, fingerprint: "test|heal" }),
    resolveCwd: async () => process.cwd(),
    driver,
    fastPath: false,
    idleResetMs: 0,
  });

  try {
    // Turn 1: abort right in the middle of a write tool call (triggers ADK historyStatus='blocked').
    const turn1Abort = new AbortController();
    const turn1Promise = (async () => {
      try {
        for await (const ev of desktop.streamTurn("帮我打开微信再看看消息", { signal: turn1Abort.signal })) {
          void ev;
        }
      } catch {
        // Expected DESKTOP_ABORTED
      }
    })();
    await toolStarted;
    turn1Abort.abort();
    await turn1Promise;

    // Turn 2: must auto-heal cleanly instead of failing with HISTORY_BLOCKED!
    let reply = "";
    for await (const ev of desktop.streamTurn("发生什么了？")) {
      if (ev.type === "done") reply = ev.text;
    }
    expect(reply).toBe("一切正常，已经恢复啦。");
  } finally {
    await desktop.close();
  }
});

test("Desktop Mode disables/minimizes deep thinking by default with automatic provider fallback", async () => {
  const modelWithId = (modelId: string, metadata?: LanguageModel["metadata"]): LanguageModel => ({
    ...createMockDesktopModel(() => "ok"),
    modelId,
    ...(metadata ? { metadata } : {}),
  });

  expect(resolveDesktopFastThinkingCandidates(modelWithId("gpt-5-mini"), "openai-responses")).toEqual(["minimal", "low", undefined]);
  expect(resolveDesktopFastThinkingCandidates(modelWithId("codex/gpt-6.2-sol"), "openai-completions")).toEqual(["minimal", "low", undefined]);
  expect(resolveDesktopFastThinkingCandidates(modelWithId("codex/gpt-6-luna"), "openai-completions")).toEqual(["minimal", "low", undefined]);
  expect(resolveDesktopFastThinkingCandidates(modelWithId("gemini-2.5-flash"), "openai-completions")).toEqual(["minimal", "low", undefined]);
  expect(resolveDesktopFastThinkingCandidates(modelWithId("qwen3-235b-a22b"), "openai-completions")).toEqual(["minimal", "low", undefined]);
  expect(resolveDesktopFastThinkingCandidates(modelWithId("glm-5"), "openai-completions")).toEqual(["minimal", "low", undefined]);
  expect(resolveDesktopFastThinkingCandidates(modelWithId("o4-mini"), "openai-responses")).toEqual(["low", undefined]);
  expect(resolveDesktopFastThinkingCandidates(modelWithId("claude-sonnet-4-6"), "anthropic-messages")).toEqual(["low", undefined]);
  expect(resolveDesktopFastThinkingCandidates(modelWithId("gpt-4o"), "openai-completions")).toEqual([undefined]);
  expect(
    resolveDesktopFastThinkingCandidates(
      modelWithId("gpt-5", { reasoning: false }),
      "openai-responses",
    ),
  ).toEqual([undefined]);

  // Simulate a provider that rejects `minimal` with HTTP 400 but accepts `low`.
  const seenLevels: Array<string | undefined> = [];
  const flakyReasoningModel: LanguageModel = {
    provider: "test",
    modelId: "gpt-5-mini",
    async generate(input) {
      seenLevels.push(input.thinkingLevel);
      if (input.thinkingLevel === "minimal") {
        throw Object.assign(new Error("Provider request failed."), { code: "REQUEST_FAILED", status: 400 });
      }
      return {
        outcome: "completed",
        text: "done",
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 8, outputTokens: 3 },
      };
    },
    async *stream(input): AsyncIterable<StreamEvent> {
      seenLevels.push(input.thinkingLevel);
      if (input.thinkingLevel === "minimal") {
        throw Object.assign(new Error("Provider request failed."), { code: "REQUEST_FAILED", status: 400 });
      }
      yield { type: "text-delta", text: "done" };
      yield {
        type: "finish",
        result: {
          outcome: "completed",
          text: "done",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 8, outputTokens: 3 },
        },
      };
    },
  };

  const desktop = createPersonalDesktopSession({
    resolveModel: async () => ({
      model: flakyReasoningModel,
      adapter: "openai-completions",
      fingerprint: "test|gpt-5-mini",
    }),
    resolveCwd: async () => process.cwd(),
    driver: createMockDriver(),
    fastPath: false,
    idleResetMs: 0,
  });

  try {
    // Turn 1 (default deepThinking=false): tries minimal -> HTTP 400 -> auto-downgrades to low
    let lastDone = "";
    for await (const ev of desktop.streamTurn("打开设置")) {
      if (ev.type === "done") lastDone = ev.text;
    }
    expect(lastDone).toBe("done");
    expect(seenLevels).toEqual(["minimal", "low"]);

    // Turn 2 (default deepThinking=false): cached downgrade goes straight to low without retry
    lastDone = "";
    for await (const ev of desktop.streamTurn("点击保存")) {
      if (ev.type === "done") lastDone = ev.text;
    }
    expect(lastDone).toBe("done");
    expect(seenLevels).toEqual(["minimal", "low", "low"]);

    // Turn 3 (explicit deepThinking=true): does not force minimal/low
    lastDone = "";
    for await (const ev of desktop.streamTurn("复杂多步骤操作", { deepThinking: true })) {
      if (ev.type === "done") lastDone = ev.text;
    }
    expect(lastDone).toBe("done");
    expect(seenLevels).toEqual(["minimal", "low", "low", undefined]);
  } finally {
    await desktop.close();
  }
});
