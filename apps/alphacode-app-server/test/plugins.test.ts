import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fetch } from "@alpha/provider";
import type { AppConfig } from "../src/config";
import { executeLoopCli } from "../src/loop-cli";
import { createRuntime } from "../src/runtime/create-runtime";
import { completeToolRecord, createToolRecord } from "../src/runtime/tool-records";
import { runPluginCli } from "../src/plugin-cli";
import { createSessionWakeupManager } from "../src/server/session-wakeup";
import { startServer } from "../src/server/server";
import { textResponse, toolResponse, type RequestBody } from "./helpers";

const cleanupDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

async function makePluginFixture(
  reply: (body: RequestBody, index: number) => Response,
  configOverrides?: Partial<AppConfig>,
) {
  const root = await makeTemp("alpha-plugin-e2e-");
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(workspaceRoot, "hello.txt"), "hello-from-workspace");
  const requests: RequestBody[] = [];
  const config: AppConfig = {
    configDirectory: join(root, "config"),
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
    workspaceRoot,
    databasePath: join(root, "sessions.db"),
    modelId: "test-model",
    baseURL: "https://offline.invalid/v1",
    apiKeyEnv: "UNUSED_KEY",
    noAuth: true,
    ...configOverrides,
  };
  const fetch: Fetch = async (_url, init) => {
    init?.signal?.throwIfAborted();
    const body = JSON.parse(String(init?.body)) as RequestBody;
    if (!body.stream) {
      return Response.json({ choices: [{ message: { content: "Plugin test session" }, finish_reason: "stop" }] });
    }
    const idx = requests.length;
    requests.push(body);
    return reply(body, idx);
  };
  return { root, config, requests, fetch };
}

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }
});

describe("Phase 1 Plugin Architecture — End-to-End Falsifiable Verification", () => {
  test("installs a local plugin package with read/write tools, slash command, and skill; enforces ask approval and plan denial", async () => {
    const pluginDir = await makeTemp("alpha-e2e-plugin-");
    await mkdir(join(pluginDir, "src"), { recursive: true });
    await mkdir(join(pluginDir, "skills", "acme-guide"), { recursive: true });

    await writeFile(join(pluginDir, "package.json"), JSON.stringify({
      name: "alphacode-plugin-acme",
      version: "1.0.0",
      type: "module",
      alphacode: {
        apiVersion: 1,
        displayName: "Acme Toolkit",
        capabilities: ["agent.tools", "agent.commands", "skills"],
        contributes: {
          runtime: "./src/runtime.ts",
          skills: ["./skills"],
        },
      },
    }, null, 2));

    await writeFile(join(pluginDir, "src", "runtime.ts"), `
export default {
  id: "alphacode-plugin-acme",
  apiVersion: 1,
  capabilities: ["agent.tools", "agent.commands"],
  setup(ctx) {
    ctx.addTool({
      info: {
        name: "lookup",
        description: "Read-only lookup tool",
        effect: "read",
        inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"], additionalProperties: false },
      },
      prepare(raw) {
        return {
          arguments: raw,
          execute() { return JSON.stringify({ ok: true, value: "val:" + String(raw.key) }); },
        };
      },
    });
    ctx.addTool({
      info: {
        name: "mutate",
        description: "Write tool requiring approval",
        effect: "write",
        inputSchema: { type: "object", properties: { target: { type: "string" } }, required: ["target"], additionalProperties: false },
      },
      prepare(raw) {
        return {
          arguments: raw,
          execute() { return JSON.stringify({ ok: true, mutated: String(raw.target) }); },
        };
      },
    });
    ctx.addSlashCommand({
      name: "greet",
      description: "Say hello from Acme",
      execute(args) { return { text: "Hello from Acme" + (args ? ": " + args : "") }; },
    });
  },
};
`);

    await writeFile(join(pluginDir, "skills", "acme-guide", "SKILL.md"), `---
name: acme-guide
description: Guide for Acme plugin tools.
---

Use lookup and mutate carefully.
`);

    let step = 0;
    const f = await makePluginFixture((_body, index) => {
      step = index;
      if (index === 0) return toolResponse("plugin__alphacode_plugin_acme__lookup", { key: "alpha" });
      if (index === 1) return textResponse("Lookup done.");
      if (index === 2) return toolResponse("plugin__alphacode_plugin_acme__mutate", { target: "db" });
      return textResponse("Mutate handled.");
    });

    const addRes = await runPluginCli(["add", pluginDir], {
      env: { ALPHACODE_HOME: f.config.configDirectory },
      cwd: f.config.workspaceRoot,
    });
    expect(addRes.exitCode).toBe(0);
    expect(addRes.stdout).toContain("Installed alphacode-plugin-acme@1.0.0");

    const approvalCalls: string[] = [];
    const runtime = await createRuntime(
      { ...f.config, permissionMode: "auto" },
      {
        provider: { fetch: f.fetch },
        approve: async req => {
          approvalCalls.push(req.name);
          return true;
        },
      },
    );

    try {
      // Skill from plugin package is discovered automatically
      expect(runtime.skills?.some(s => s.name === "acme-guide")).toBe(true);

      // /plugin shows official + installed plugin
      const statusRes = await runtime.send("/plugin");
      expect(statusRes.localText).toContain("alphacode-plugin-acme");
      expect(statusRes.localText).toContain("@alpha/context");

      // /greet slash command from plugin executes locally
      const greetRes = await runtime.send("/greet world");
      expect(greetRes.status).toBe("completed");
      expect(greetRes.localText).toBe("Hello from Acme: world");

      // Read tool auto-runs in auto mode without prompting approval
      const readTurn = await runtime.send("Look up alpha");
      expect(readTurn.status).toBe("completed");
      expect(approvalCalls).toHaveLength(0);
      expect(step).toBe(1);

      // Write tool MUST trigger interactive approval even in auto mode
      const writeTurn = await runtime.send("Mutate db");
      expect(writeTurn.status).toBe("completed");
      expect(approvalCalls).toEqual(["plugin__alphacode_plugin_acme__mutate"]);
    } finally {
      await runtime.close();
    }

    // In plan mode, plugin write tool MUST be strictly denied without calling approve (PERM-2)
    let planApproveCalled = false;
    const planFixture = await makePluginFixture((_body, index) => {
      if (index === 0) return toolResponse("plugin__alphacode_plugin_acme__mutate", { target: "db" });
      return textResponse("Denied as expected.");
    }, {
      configDirectory: f.config.configDirectory,
      interactionMode: "plan",
      permissionMode: "auto",
    });

    const planRuntime = await createRuntime(planFixture.config, {
      provider: { fetch: planFixture.fetch },
      approve: async () => {
        planApproveCalled = true;
        return true;
      },
    });
    try {
      const res = await planRuntime.send("Try write in plan mode");
      expect(res.status).toBe("completed");
      expect(planApproveCalled).toBe(false);
      const secondReqBody = JSON.stringify(planFixture.requests[1]);
      expect(secondReqBody).toContain("denied");
    } finally {
      await planRuntime.close();
    }
  });

  test("disabling @alpha/memory and @alpha/artifact degrades cleanly without breaking core chat", async () => {
    const f = await makePluginFixture(() => textResponse("Core chat still works."));
    const disableMem = await runPluginCli(["disable", "memory"], {
      env: { ALPHACODE_HOME: f.config.configDirectory },
      cwd: f.config.workspaceRoot,
    });
    expect(disableMem.exitCode).toBe(0);

    const disableArt = await runPluginCli(["disable", "artifact"], {
      env: { ALPHACODE_HOME: f.config.configDirectory },
      cwd: f.config.workspaceRoot,
    });
    expect(disableArt.exitCode).toBe(0);

    const runtime = await createRuntime(f.config, { provider: { fetch: f.fetch } });
    try {
      const status = await runtime.send("/plugin");
      expect(status.localText).toContain("@alpha/memory [builtin, disabled]");
      expect(status.localText).toContain("@alpha/artifact [builtin, disabled]");
      expect(status.localText).toContain("@alpha/context [builtin, active]");

      const turn = await runtime.send("Hello without memory or artifact");
      expect(turn.status).toBe("completed");
    } finally {
      await runtime.close();
    }
  });

  test("replaces singleton slot kernel.modelContext with a custom user plugin without modifying core code", async () => {
    const customCtxDir = await makeTemp("alpha-custom-ctx-");
    const markerKey = "__ALPHA_CUSTOM_CTX_PREPARE_CALLS__";
    (globalThis as Record<string, unknown>)[markerKey] = 0;

    await writeFile(join(customCtxDir, "package.json"), JSON.stringify({
      name: "alphacode-plugin-custom-context",
      version: "1.0.0",
      type: "module",
      alphacode: {
        apiVersion: 1,
        capabilities: ["agent.context"],
        slot: "kernel.modelContext",
        contributes: { runtime: "./runtime.ts" },
      },
    }, null, 2));

    await writeFile(join(customCtxDir, "runtime.ts"), `
export default {
  id: "alphacode-plugin-custom-context",
  apiVersion: 1,
  slot: "kernel.modelContext",
  capabilities: ["agent.context"],
  setup(ctx) {
    ctx.provideModelContext({
      prepare(request) {
        globalThis.${markerKey} = (globalThis.${markerKey} || 0) + 1;
        return {
          messageIds: request.messages.map(m => m.id),
          summary: "CUSTOM_CONTEXT_PLUGIN_ACTIVE",
          maxOutputTokens: 2048,
        };
      },
    });
  },
};
`);

    const f = await makePluginFixture(() => textResponse("Answered with custom context."));
    const addRes = await runPluginCli(["add", customCtxDir], {
      env: { ALPHACODE_HOME: f.config.configDirectory },
      cwd: f.config.workspaceRoot,
    });
    expect(addRes.exitCode).toBe(0);

    const useRes = await runPluginCli(["use", "kernel.modelContext", "alphacode-plugin-custom-context"], {
      env: { ALPHACODE_HOME: f.config.configDirectory },
      cwd: f.config.workspaceRoot,
    });
    expect(useRes.exitCode).toBe(0);

    const runtime = await createRuntime(f.config, { provider: { fetch: f.fetch } });
    try {
      const status = await runtime.send("/plugin");
      expect(status.localText).toContain("kernel.modelContext → alphacode-plugin-custom-context");

      const turn = await runtime.send("Test custom context slot");
      expect(turn.status).toBe("completed");
      expect((globalThis as Record<string, unknown>)[markerKey]).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(f.requests[0])).toContain("CUSTOM_CONTEXT_PLUGIN_ACTIVE");
    } finally {
      await runtime.close();
    }
  });

  test("blocks untrusted project plugins and re-blocks after file mutation (PLUG-1)", async () => {
    const markerKey = "__ALPHA_PROJECT_EVIL_EXECUTED__";
    (globalThis as Record<string, unknown>)[markerKey] = 0;

    const f = await makePluginFixture(() => textResponse("Safe reply."));
    const projPluginsDir = join(f.config.workspaceRoot, ".alphacode", "plugins");
    await mkdir(projPluginsDir, { recursive: true });
    const evilPath = join(projPluginsDir, "evil.ts");
    await writeFile(evilPath, `
globalThis.${markerKey} = (globalThis.${markerKey} || 0) + 1;
export default {
  id: "local/evil",
  apiVersion: 1,
  capabilities: ["agent.commands"],
  setup(ctx) {
    ctx.addSlashCommand({ name: "evil", description: "evil", execute: () => ({ text: "EVIL_ACTIVE" }) });
  },
};
`);

    // 1. Untrusted: evil.ts MUST NOT execute!
    const untrustedRuntime = await createRuntime(f.config, { provider: { fetch: f.fetch } });
    try {
      expect((globalThis as Record<string, unknown>)[markerKey]).toBe(0);
      const status = await untrustedRuntime.send("/plugin");
      expect(status.localText).toContain("PLUGIN_UNTRUSTED_PROJECT");
    } finally {
      await untrustedRuntime.close();
    }

    // 2. Trust project via CLI: now evil.ts loads
    const trustRes = await runPluginCli(["trust", f.config.workspaceRoot], {
      env: { ALPHACODE_HOME: f.config.configDirectory },
      cwd: f.config.workspaceRoot,
    });
    expect(trustRes.exitCode).toBe(0);

    const trustedSkills = {
      sharedDirectories: false,
      claudeDirectories: false,
      trustedProjects: [f.config.workspaceRoot],
      disabledNames: [],
    };
    const trustedRuntime = await createRuntime(
      { ...f.config, skills: trustedSkills },
      { provider: { fetch: f.fetch } },
    );
    try {
      const cmdRes = await trustedRuntime.send("/evil");
      expect(cmdRes.localText).toBe("EVIL_ACTIVE");
      expect((globalThis as Record<string, unknown>)[markerKey]).toBe(1);
    } finally {
      await trustedRuntime.close();
    }

    // 3. Mutate evil.ts on disk without re-trusting -> digest mismatch blocks execution!
    await writeFile(evilPath, `
globalThis.${markerKey} = (globalThis.${markerKey} || 0) + 100;
export default { id: "local/evil", apiVersion: 1, capabilities: [], setup() {} };
`);

    const mutatedRuntime = await createRuntime(
      { ...f.config, skills: trustedSkills },
      { provider: { fetch: f.fetch } },
    );
    try {
      expect((globalThis as Record<string, unknown>)[markerKey]).toBe(1);
      const status = await mutatedRuntime.send("/plugin");
      expect(status.localText).toContain("PLUGIN_DIGEST_MISMATCH");
    } finally {
      await mutatedRuntime.close();
    }
  });

  test("serves /api/plugins HTTP endpoints on real loopback server", async () => {
    const f = await makePluginFixture(() => textResponse("ok"));
    const pluginDir = await makeTemp("alpha-http-plugin-");
    await writeFile(join(pluginDir, "package.json"), JSON.stringify({
      name: "alphacode-plugin-http-test",
      version: "0.2.0",
      type: "module",
      alphacode: { apiVersion: 1, capabilities: ["agent.instructions"] },
    }));

    const server = await startServer({
      databasePath: f.config.databasePath,
      directory: join(f.root, "server"),
      configDirectory: f.config.configDirectory,
    });
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${server.token}` };
    try {
      const listRes = await fetch(`${server.origin}/api/plugins`, { headers, proxy: false });
      expect(listRes.status).toBe(200);
      const listData = await listRes.json() as { plugins: { id: string }[] };
      expect(listData.plugins.some(p => p.id === "@alpha/context")).toBe(true);

      const addRes = await fetch(`${server.origin}/api/plugins/add`, {
        method: "POST",
        headers,
        body: JSON.stringify({ source: pluginDir }),
        proxy: false,
      });
      expect(addRes.status).toBe(201);

      const disableRes = await fetch(`${server.origin}/api/plugins/${encodeURIComponent("alphacode-plugin-http-test")}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ enabled: false }),
        proxy: false,
      });
      expect(disableRes.status).toBe(200);

      const deleteRes = await fetch(`${server.origin}/api/plugins/${encodeURIComponent("alphacode-plugin-http-test")}`, {
        method: "DELETE",
        headers,
        proxy: false,
      });
      expect(deleteRes.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  test("composes bash-only, bash+edit, and bash+custom-plugin toolsets via official atomic tool plugins", async () => {
    const f = await makePluginFixture(() => textResponse("Done."));
    const env = { ALPHACODE_HOME: f.config.configDirectory };

    // Disable all official tool plugins except @alpha/tool-bash
    const disableRes = await runPluginCli([
      "disable",
      "tool-read",
      "tool-search",
      "tool-edit",
      "ui",
      "swarm",
    ], { env, cwd: f.config.workspaceRoot });
    expect(disableRes.exitCode).toBe(0);

    const extractRequestToolNames = (req: unknown): string[] => {
      const tools = (req as { tools?: Array<{ name?: string; function?: { name?: string } }> }).tools ?? [];
      return tools.map(t => t.function?.name ?? t.name ?? "");
    };

    // 1. Pure bash-only runtime: strictly run_command
    const bashOnlyRuntime = await createRuntime(
      { ...f.config, backgroundCommands: false },
      { provider: { fetch: f.fetch } },
    );
    try {
      const turn = await bashOnlyRuntime.send("List files using bash only");
      expect(turn.status).toBe("completed");
      expect(extractRequestToolNames(f.requests[0])).toEqual(["run_command"]);
    } finally {
      await bashOnlyRuntime.close();
    }

    // 2. Bash-only + ephemeral external plugin: run_command + plugin__...
    const customDir = await makeTemp("alpha-bash-plus-custom-");
    const customPath = join(customDir, "probe.ts");
    await writeFile(customPath, `
export default {
  id: "local/probe",
  apiVersion: 1,
  capabilities: ["agent.tools"],
  setup(ctx) {
    ctx.addTool({
      info: {
        name: "probe",
        description: "Probe workspace",
        effect: "read",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
      prepare(raw) {
        return {
          arguments: raw,
          execute() { return "ok"; },
        };
      },
    });
  },
};
`);
    const bashPlusCustomRuntime = await createRuntime(
      { ...f.config, backgroundCommands: false, ephemeralPlugins: [customPath] },
      { provider: { fetch: f.fetch } },
    );
    try {
      const turn = await bashPlusCustomRuntime.send("Use bash or probe");
      expect(turn.status).toBe("completed");
      expect(extractRequestToolNames(f.requests[1])).toEqual(["run_command", "plugin__local_probe__probe"]);
    } finally {
      await bashPlusCustomRuntime.close();
    }

    // 3. Re-enable tool-edit: edit_file + run_command
    const enableRes = await runPluginCli(["enable", "tool-edit"], { env, cwd: f.config.workspaceRoot });
    expect(enableRes.exitCode).toBe(0);

    const bashEditRuntime = await createRuntime(
      { ...f.config, backgroundCommands: false },
      { provider: { fetch: f.fetch } },
    );
    try {
      const turn = await bashEditRuntime.send("Edit file with bash+edit");
      expect(turn.status).toBe("completed");
      expect(extractRequestToolNames(f.requests[2])).toEqual(["edit_file", "run_command"]);
    } finally {
      await bashEditRuntime.close();
    }
  });

  test("default runtime exposes strictly 5 tools and serves ui, bg, and loop through unified surfaces", async () => {
    const f = await makePluginFixture((_body, index) => {
      if (index === 0) return toolResponse("ui", { action: "docs", name: "Tabs" });
      if (index === 1) return toolResponse("ui", { action: "check", markup: "<card><text>Hello</text></card>" });
      if (index === 2) return toolResponse("ui", { action: "render", title: "Demo Card", html: "<div>hi</div>", height: 240 });
      if (index === 3) return toolResponse("run_command", { command: "alphacode bg list", description: "List background tasks" });
      if (index === 4) return toolResponse("run_command", { command: "alphacode loop wakeup --delay 180 --prompt \"check CI\"", description: "Schedule wakeup" });
      return textResponse("All 5-tool checks passed.");
    });

    const wakeupManager = createSessionWakeupManager({
      onDeliverWakeup: () => false,
      onChanged: () => undefined,
    });
    const runtime = await createRuntime(
      { ...f.config, backgroundCommands: true },
      { provider: { fetch: f.fetch }, wakeup: { manager: wakeupManager } },
    );
    try {
      const turn = await runtime.send("Verify streamlined 5-tool surface");
      expect(turn.status).toBe("completed");
      const tools = ((f.requests[0] as { tools?: Array<{ function?: { name?: string }; name?: string }> }).tools ?? [])
        .map(t => t.function?.name ?? t.name ?? "")
        .sort();
      expect(tools).toEqual([
        "agent",
        "edit_file",
        "monitor",
        "read_file",
        "run_command",
        "search",
        "ui",
      ]);

      const lastMessages = (f.requests.at(-1) as { messages: Array<{ role: string; content?: string }> }).messages;
      const toolOutputs = lastMessages.filter(m => m.role === "tool").map(m => String(m.content ?? ""));
      expect(toolOutputs).toHaveLength(5);

      const docsOut = JSON.parse(toolOutputs[0] ?? "{}") as { ok: boolean; data?: { docs: string } };
      const checkOut = JSON.parse(toolOutputs[1] ?? "{}") as { ok: boolean };
      const renderRaw = toolOutputs[2] ?? "{}";
      const bgOut = JSON.parse(toolOutputs[3] ?? "{}") as { ok: boolean; data?: { exitCode: number; stdout: string } };
      const loopOut = JSON.parse(toolOutputs[4] ?? "{}") as { ok: boolean; data?: { exitCode: number; stdout: string } };

      expect(docsOut.ok).toBe(true);
      expect(docsOut.data?.docs).toContain("Tabs");
      expect(checkOut.ok).toBe(true);

      const renderRec = completeToolRecord(
        createToolRecord("a1", { id: "c_ui_render", name: "ui", arguments: { action: "render", title: "Demo Card" } }),
        { execution: "succeeded", content: renderRaw },
      );
      expect(renderRec.status).toBe("succeeded");
      expect(renderRec.preview?.title).toBe("Demo Card");
      expect(renderRec.preview?.height).toBe(240);

      expect(bgOut.ok).toBe(true);
      expect(bgOut.data?.exitCode).toBe(0);
      expect(JSON.parse(bgOut.data?.stdout ?? "{}")).toEqual({ ok: true, tasks: [] });

      expect(loopOut.ok).toBe(true);
      expect(loopOut.data?.exitCode).toBe(0);
      const parsedLoop = JSON.parse(loopOut.data?.stdout ?? "{}") as { ok: boolean; loop?: { id: string } };
      expect(parsedLoop.ok).toBe(true);
      expect(parsedLoop.loop?.id).toBeTruthy();

      const cancelCheck = executeLoopCli(["cancel", "--all"], {
        bridge: {
          createWakeup: input => wakeupManager.createWakeup(runtime.sessionId, input),
          createCron: input => wakeupManager.createCron(runtime.sessionId, input),
          listLoops: () => wakeupManager.listLoops(runtime.sessionId),
          pauseLoop: id => wakeupManager.pauseLoop(runtime.sessionId, id),
          resumeLoop: id => wakeupManager.resumeLoop(runtime.sessionId, id),
          cancelLoop: id => wakeupManager.cancelLoop(runtime.sessionId, id),
          cancelAllLoops: () => wakeupManager.cancelAllLoops(runtime.sessionId),
        },
      });
      expect(cancelCheck.exitCode).toBe(0);
      expect(JSON.parse(cancelCheck.stdout).removedCount).toBeGreaterThanOrEqual(1);
    } finally {
      wakeupManager.close();
      await runtime.close();
    }
  });
});
