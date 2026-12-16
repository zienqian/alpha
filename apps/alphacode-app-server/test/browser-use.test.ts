import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GenerateInput, LanguageModel } from "@alpha/provider";
import type { CodingAction } from "@alpha/coding-agent";
import { hydrateModelInput, wrapModelWithAttachments } from "../src/runtime/attachments";
import { evaluatePermissionPolicy } from "../src/runtime/permission-policy";
import { suggestCommandApprovalRule } from "../src/runtime/permission-rules";
import { builtinSkillRoot, loadRuntimeSkills } from "../src/runtime/skills";
import { completeToolRecord, createToolRecord } from "../src/runtime/tool-records";
import { createUploadStore } from "../src/uploads";
import {
  BrowserStreamManager,
  normalizeBrowserNavigationUrl,
  parseAgentBrowserCommand,
  parseBrowserAction,
  parseBrowserInput,
  type BrowserWebSocketLike,
} from "../src/server/browser-stream";

const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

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

test("built-in browser-use skill loads cleanly and references agent-browser", async () => {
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
  }, process.cwd(), { builtinNames: ["browser-use"] });
  const browserSkill = loaded.skills.find(skill => skill.name === "browser-use");
  expect(browserSkill).toBeDefined();
  expect(browserSkill?.userInvocable).toBe(true);
  expect(browserSkill?.disableModelInvocation).toBe(false);
  expect(browserSkill?.description).toContain("agent-browser");
});

test("agent-browser permission policy auto-allows safe read-only inspections and gates mutations", () => {
  for (const cmd of [
    "agent-browser --version",
    "agent-browser skills get core",
    "agent-browser snapshot -i",
    "agent-browser --session qa snapshot -i -c",
    "agent-browser get url",
    "agent-browser get text @e12",
    "agent-browser is visible @e3",
    "agent-browser console",
    "agent-browser errors",
    "agent-browser tab list",
    "agent-browser session list",
  ]) {
    expect(evaluatePermissionPolicy("auto", commandAction(cmd), "default").decision).toBe("allow");
    expect(evaluatePermissionPolicy("auto", commandAction(cmd), "plan").decision).toBe("allow");
  }

  for (const cmd of [
    "agent-browser open https://example.com",
    "agent-browser click @e1",
    "agent-browser fill @e2 hello",
    "agent-browser screenshot shot.png",
    "agent-browser eval document.title",
    "agent-browser snapshot -i && rm -rf /",
  ]) {
    expect(evaluatePermissionPolicy("auto", commandAction(cmd), "default").decision).toBe("ask");
    expect(evaluatePermissionPolicy("auto", commandAction(cmd), "plan").decision).toBe("deny");
  }

  expect(suggestCommandApprovalRule("agent-browser open https://example.com")).toBe("run_command(agent-browser open *)");
  expect(suggestCommandApprovalRule("agent-browser click @e1")).toBe("run_command(agent-browser click *)");
  expect(suggestCommandApprovalRule("agent-browser screenshot shot.png")).toBe("run_command(agent-browser screenshot *)");
  expect(suggestCommandApprovalRule("agent-browser eval document.title")).toBeUndefined();
  expect(suggestCommandApprovalRule("agent-browser install")).toBeUndefined();
  expect(suggestCommandApprovalRule("agent-browser connect ws://127.0.0.1:9222")).toBeUndefined();
});

test("hydrateModelInput attaches verified local and uploaded tool images, blocks forged hashes, and falls back on vision rejection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-tool-vision-"));
  try {
    const shotPath = join(dir, "shot.png");
    await writeFile(shotPath, tinyPng);
    const validSha = createHash("sha256").update(tinyPng).digest("hex");

    const uploads = createUploadStore(join(dir, "uploads"));
    const stored = await uploads.save("session:s1", { name: "mcp-shot.png", mediaType: "image/png", bytes: tinyPng });

    const input: GenerateInput = {
      messages: [
        { role: "user", content: "Verify the page" },
        {
          role: "tool",
          toolCallId: "t-forged",
          content: JSON.stringify({
            ok: true,
            data: {
              kind: "image",
              image: { kind: "alpha.tool-image", source: "path", path: shotPath, mediaType: "image/png", sha256: "0".repeat(64) },
            },
          }),
        },
        {
          role: "tool",
          toolCallId: "t-local",
          content: JSON.stringify({
            ok: true,
            data: {
              kind: "image",
              path: shotPath,
              mediaType: "image/png",
              size: tinyPng.byteLength,
              image: { kind: "alpha.tool-image", source: "path", path: shotPath, mediaType: "image/png", size: tinyPng.byteLength, sha256: validSha },
            },
          }),
        },
        {
          role: "tool",
          toolCallId: "t-mcp",
          content: JSON.stringify({
            ok: true,
            data: {
              server: "browser",
              tool: "screenshot",
              output: "[Image content: image/png]",
              images: [{ kind: "alpha.tool-image", source: "upload", uploadId: stored.id, mediaType: "image/png", size: stored.size }],
            },
          }),
        },
      ],
    };

    const hydrated = await hydrateModelInput(input, { uploads, scopeId: "session:s1", includeImages: true });
    expect(hydrated.hasImages).toBe(true);
    expect(typeof hydrated.input.messages[1]?.content).toBe("string");
    expect(Array.isArray(hydrated.input.messages[2]?.content)).toBe(true);
    expect(Array.isArray(hydrated.input.messages[3]?.content)).toBe(true);

    // Vision rejection automatically retries without inline tool images.
    let calls = 0;
    const fakeModel: LanguageModel = {
      provider: "test",
      modelId: "text-only",
      async generate(req) {
        calls++;
        const hasToolImage = req.messages.some(m => m.role === "tool" && Array.isArray(m.content));
        if (hasToolImage) {
          const err = new Error("vision unsupported") as Error & { code: string; status: number };
          err.code = "REQUEST_FAILED";
          err.status = 400;
          throw err;
        }
        return { outcome: "completed", text: "ok-fallback", toolCalls: [], finishReason: "stop" };
      },
      async *stream() {
        yield { type: "finish", result: { outcome: "completed", text: "ok", toolCalls: [], finishReason: "stop" } };
      },
    };
    const wrapped = wrapModelWithAttachments(fakeModel, { uploads, scopeId: "session:s1" });
    const res = await wrapped.generate(input);
    expect(calls).toBe(2);
    expect(res.text).toBe("ok-fallback");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("completeToolRecord renders a concise summary for image read_file results", () => {
  const initial = createToolRecord("a1", { id: "c1", name: "read_file", arguments: { path: "shot.png" } });
  const done = completeToolRecord(initial, {
    execution: "succeeded",
    content: JSON.stringify({
      ok: true,
      data: { kind: "image", path: "shot.png", mediaType: "image/png", size: 2048 },
    }),
  });
  expect(done.status).toBe("succeeded");
  expect(done.output).toBe("Image (image/png, 2.0 KB): shot.png");
});

test("BrowserStreamManager bridges live agent-browser WebSocket frames to SSE and forwards takeover input & actions", async () => {
  expect(normalizeBrowserNavigationUrl("localhost:3000")).toBe("http://localhost:3000/");
  expect(normalizeBrowserNavigationUrl("example.com/demo")).toBe("https://example.com/demo");
  expect(normalizeBrowserNavigationUrl("javascript:alert(1)")).toBeUndefined();

  expect(parseAgentBrowserCommand("agent-browser --version")).toBeUndefined();
  expect(parseAgentBrowserCommand("agent-browser open https://example.com")?.url).toBe("https://example.com/");
  expect(parseAgentBrowserCommand("agent-browser close")?.isClose).toBe(true);
  expect(parseBrowserInput({ type: "input_mouse", eventType: "mousePressed", x: 42.4, y: 88.6, button: "left", clickCount: 1 })).toEqual({
    type: "input_mouse",
    eventType: "mousePressed",
    x: 42,
    y: 89,
    button: "left",
    clickCount: 1,
  });
  expect(parseBrowserAction({ action: "navigate", url: "localhost:5173" })).toEqual({
    action: "navigate",
    url: "http://localhost:5173/",
  });
  expect(parseBrowserAction({ action: "resize", width: 560, height: 780 })).toEqual({
    action: "resize",
    width: 560,
    height: 780,
  });
  expect(parseBrowserAction({ action: "inspect", x: 120.4, y: 240.8 })).toEqual({
    action: "inspect",
    x: 120,
    y: 241,
  });
  expect(parseBrowserAction({ action: "console" })).toEqual({ action: "console" });
  expect(parseBrowserAction({ action: "clearConsole" })).toEqual({ action: "clearConsole" });
  expect(parseBrowserAction({ action: "navigate", url: "file:///etc/passwd" })).toBeUndefined();

  const sentPayloads: string[] = [];
  const sockets: BrowserWebSocketLike[] = [];
  const cliCalls: Array<{ args: readonly string[]; env: Readonly<Record<string, string>> }> = [];

  const manager = new BrowserStreamManager({
    allocatePort: async () => 19223,
    createWebSocket: () => {
      const ws: BrowserWebSocketLike = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send(data: string) { sentPayloads.push(data); },
        close() { /* noop */ },
      };
      sockets.push(ws);
      queueMicrotask(() => ws.onopen?.({}));
      return ws;
    },
    runCli: async (args, env) => {
      cliCalls.push({ args, env });
      if (args[0] === "get" && args[1] === "url") return { exitCode: 0, stdout: "http://localhost:3000/dashboard\n", stderr: "" };
      if (args[0] === "get" && args[1] === "title") return { exitCode: 0, stdout: "Dashboard\n", stderr: "" };
      if (args[0] === "eval") {
        return {
          exitCode: 0,
          stdout: JSON.stringify(JSON.stringify({
            tag: "button",
            id: "cta",
            text: "Increment Counter",
            selector: "#cta",
            url: "http://localhost:3000/dashboard",
            rect: { x: 40, y: 120, width: 200, height: 42 },
            styles: { color: "rgb(255, 255, 255)", backgroundColor: "rgb(15, 23, 42)", fontSize: "14px" },
          })),
          stderr: "",
        };
      }
      if (args[0] === "console" && args[1] === "--json") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ success: true, data: { messages: [{ type: "warn", text: "Slow render" }] } }),
          stderr: "",
        };
      }
      if (args[0] === "errors" && args[1] === "--json") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ success: true, data: { errors: [{ message: "TypeError: Cannot read properties of null" }] } }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    },
  });

  try {
    const env = await manager.ensureSessionEnv("sess-alpha-1234");
    expect(env.AGENT_BROWSER_SESSION).toBe("alphacode-sess-alpha-1234");
    expect(env.AGENT_BROWSER_STREAM_PORT).toBe("19223");

    const controller = new AbortController();
    const response = await manager.subscribe("sess-alpha-1234", controller.signal);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    await manager.notifyCommand("sess-alpha-1234", "agent-browser open http://localhost:3000");
    await Bun.sleep(10);

    // Emit a mock JPEG frame from upstream agent-browser WS.
    sockets.at(-1)?.onmessage?.({
      data: JSON.stringify({
        type: "frame",
        data: tinyPng.toString("base64"),
        seq: 7,
        metadata: { deviceWidth: 1280, deviceHeight: 800 },
      }),
    });

    // Collect SSE chunks until we receive the live frame event.
    let collected = "";
    for (let i = 0; i < 6; i++) {
      const chunk = await reader.read();
      if (chunk.done) break;
      collected += decoder.decode(chunk.value, { stream: true });
      if (collected.includes("\"type\":\"frame\"")) break;
    }
    expect(collected).toContain("\"type\":\"frame\"");
    expect(collected).toContain("\"deviceWidth\":1280");

    // Forward interactive takeover mouse input.
    const inputRes = manager.sendInput("sess-alpha-1234", {
      type: "input_mouse",
      eventType: "mousePressed",
      x: 100,
      y: 200,
      button: "left",
      clickCount: 1,
    });
    expect(inputRes).toEqual({ ok: true });
    expect(sentPayloads).toHaveLength(1);
    expect(JSON.parse(sentPayloads[0]!)).toMatchObject({ type: "input_mouse", x: 100, y: 200 });

    // Run toolbar reload action and verify session env is forwarded.
    const afterReload = await manager.runAction("sess-alpha-1234", { action: "reload" });
    expect(afterReload.active).toBe(true);
    expect(cliCalls.some(call => call.args[0] === "reload" && call.env.AGENT_BROWSER_STREAM_PORT === "19223")).toBe(true);

    // Inspect returns bounding rect and computed style hints for inline comment pins.
    const inspectedRes = await manager.runAction("sess-alpha-1234", { action: "inspect", x: 100, y: 140 });
    expect(inspectedRes.inspected).toEqual({
      tag: "button",
      id: "cta",
      text: "Increment Counter",
      selector: "#cta",
      url: "http://localhost:3000/dashboard",
      rect: { x: 40, y: 120, width: 200, height: 42 },
      styles: { color: "rgb(255, 255, 255)", backgroundColor: "rgb(15, 23, 42)", fontSize: "14px" },
    });

    // Console action merges page errors and console messages.
    const consoleRes = await manager.runAction("sess-alpha-1234", { action: "console" });
    expect(consoleRes.consoleEntries).toEqual([
      { level: "error", text: "TypeError: Cannot read properties of null", source: "pageerror" },
      { level: "warn", text: "Slow render", source: "console" },
    ]);

    // Close browser cleanly clears active state.
    const afterClose = await manager.runAction("sess-alpha-1234", { action: "close" });
    expect(afterClose.active).toBe(false);
    expect(afterClose.state).toBe("closed");

    controller.abort();
    await reader.cancel();
  } finally {
    manager.closeAll();
  }
});
