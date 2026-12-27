import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodingAction } from "@alpha/coding-agent";
import { readSkill } from "@alpha/coding-agent";
import type { GenerateInput, LanguageModel, StreamEvent } from "@alpha/provider";
import {
  createPersonalDesktopSession,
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

test("built-in computer-use skill loads cleanly and references cross-platform agent-desktop", async () => {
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

test("PersonalDesktopSession isolates run_command + computer-use without browser-use, keeps in-memory continuity, and resets cleanly", async () => {
  const seenInputs: GenerateInput[] = [];
  let turnNum = 0;
  const model = createMockDesktopModel(input => {
    seenInputs.push(input);
    turnNum += 1;
    return `Desktop reply #${turnNum}`;
  });

  const desktop = createPersonalDesktopSession({
    resolveModel: async () => ({ model, fingerprint: "test|desktop-1" }),
    resolveCwd: async () => process.cwd(),
    idleResetMs: 0,
  });

  try {
    // Turn 1
    let turn1Text = "";
    for await (const ev of desktop.streamTurn("打开 Chrome 搜索 React")) {
      if (ev.type === "done") turn1Text = ev.text;
    }
    expect(turn1Text).toBe("Desktop reply #1");

    // Verify tool surface: ONLY run_command (no edit_file, read_file, search, ui, swarm)
    const firstInput = seenInputs[0];
    expect(firstInput).toBeDefined();
    expect(firstInput?.tools?.map(t => t.name)).toEqual(["run_command"]);
    const sysMsg = firstInput?.messages.find(m => m.role === "system");
    const sysText = typeof sysMsg?.content === "string" ? sysMsg.content : "";
    expect(sysText).toContain("agent-desktop");
    expect(sysText).not.toContain("agent-browser open");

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

test("standalone /api/desktop/* routes stream turns, report state, cancel, and reset cleanly", async () => {
  const model = createMockDesktopModel(() => "桌面操作已完成");
  const desktop = createPersonalDesktopSession({
    resolveModel: async () => ({ model, fingerprint: "test|desktop-routes" }),
    resolveCwd: async () => process.cwd(),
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

test("Desktop Mode disables/minimizes deep thinking by default with automatic provider fallback", async () => {
  const modelWithId = (modelId: string, metadata?: LanguageModel["metadata"]): LanguageModel => ({
    ...createMockDesktopModel(() => "ok"),
    modelId,
    ...(metadata ? { metadata } : {}),
  });

  expect(resolveDesktopFastThinkingCandidates(modelWithId("gpt-5-mini"), "openai-responses")).toEqual(["minimal", "low", undefined]);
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
