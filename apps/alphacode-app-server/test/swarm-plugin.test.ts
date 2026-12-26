import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodingAction } from "@alpha/coding-agent";
import { createRuntimePluginHost } from "@alpha/plugin-host";
import { PLUGIN_API_VERSION, defineRuntimePlugin, type PluginManifest } from "@alpha/plugin-sdk";
import { SWARM_PLUGIN_ID, SWARM_PLUGIN_MANIFEST, SwarmCoordinator, createSwarmPlugin } from "@alpha/swarm";
import { runPluginCli } from "../src/plugin-cli";
import { evaluatePermissionPolicy } from "../src/runtime/permission-policy";

describe("@alpha/swarm host integration", () => {
  test("RuntimePluginHost topologically activates @alpha/swarm after @alpha/plugin-host with command interceptor and zero Lead tool bloat", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alpha-server-swarm-"));
    try {
      const skipped = await createRuntimePluginHost({
        sessionId: "sess-no-host",
        namespace: "ns",
        workspaceRoot: dir,
        dataDirectory: dir,
        entries: [{ source: "builtin", manifest: SWARM_PLUGIN_MANIFEST, definition: createSwarmPlugin({ databasePath: ":memory:" }) }],
      });
      expect(skipped.plugins.find(p => p.id === SWARM_PLUGIN_ID)?.status).toBe("skipped");
      expect(skipped.commandInterceptors).toHaveLength(0);
      await skipped.dispose();

      const hostManifest: PluginManifest = {
        id: "@alpha/plugin-host",
        version: "0.1.0",
        apiVersion: PLUGIN_API_VERSION,
        capabilities: ["agent.services"],
        provides: ["@alpha/plugin-host#wakeup", "@alpha/plugin-host#agentFactory"],
        requires: [],
        optionalServices: [],
        contributes: {},
      };

      const active = await createRuntimePluginHost({
        sessionId: "sess-with-host",
        namespace: "ns",
        workspaceRoot: dir,
        dataDirectory: dir,
        entries: [
          { source: "builtin", manifest: SWARM_PLUGIN_MANIFEST, definition: createSwarmPlugin() },
          {
            source: "builtin",
            manifest: hostManifest,
            definition: defineRuntimePlugin({
              id: "@alpha/plugin-host",
              apiVersion: PLUGIN_API_VERSION,
              capabilities: ["agent.services"],
              provides: hostManifest.provides,
              setup(ctx) {
                ctx.provideService("@alpha/plugin-host#wakeup", { enqueueWakeup() { /* no-op */ } });
                ctx.provideService("@alpha/plugin-host#agentFactory", {
                  async spawnAgent() {
                    return {
                      async prompt() {
                        return { status: "completed", text: "done", modelCalls: 1, toolCalls: 0, filesChanged: 0, durationMs: 1 };
                      },
                      async close() { /* no-op */ },
                    };
                  },
                });
              },
            }),
          },
        ],
      });

      expect(active.plugins.find(p => p.id === SWARM_PLUGIN_ID)?.status).toBe("active");
      expect(active.tools.map(t => t.info.name)).toEqual(["agent"]);
      expect(active.commandInterceptors.some(i => i.pluginId === SWARM_PLUGIN_ID && i.name === "swarm")).toBe(true);
      expect(active.slashCommands.has("swarm")).toBe(true);
      expect(active.getService("@alpha/swarm#runtime")).toBeInstanceOf(SwarmCoordinator);
      expect(await active.dispose()).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("permission policy allows `alphacode swarm` in default mode, confines plan mode to read-only swarm commands, and blocks chained shells", () => {
    const cmdAction = (command: string): CodingAction => ({
      kind: "command",
      cwd: "/repo",
      digest: "swarm-cmd-test",
      call: {
        name: "run_command",
        arguments: { command },
        effect: "unknown",
        callId: "c1",
        assistantId: "a1",
      },
      preview: { type: "command", command, cwd: "/repo", shell: "sh" },
    });

    expect(evaluatePermissionPolicy("ask", cmdAction('alphacode swarm start --title "Demo"'), "default").decision).toBe("allow");
    expect(evaluatePermissionPolicy("ask", cmdAction("alphacode swarm status"), "plan").decision).toBe("allow");
    // PERM-2: mutating swarm spawn denied in plan mode.
    expect(evaluatePermissionPolicy("full", cmdAction('alphacode swarm spawn --name a --brief "edit"'), "plan").decision).toBe("deny");
    // Chained shell never treated as builtin swarm command.
    expect(evaluatePermissionPolicy("ask", cmdAction("alphacode swarm status && rm -rf /"), "default").decision).toBe("ask");
    // PERM-1: explicit deny dominates everything.
    expect(evaluatePermissionPolicy("full", cmdAction("alphacode swarm status"), "default", { user: { deny: ["run_command(alphacode swarm *)"] } }).decision).toBe("deny");

    // Native `agent` tool permission parity: explore/plan allowed in plan mode, general denied in plan mode.
    const agentAction = (type?: "explore" | "plan" | "general"): CodingAction => ({
      kind: "custom",
      cwd: "/repo",
      digest: `agent-${type ?? "default"}`,
      call: {
        name: "agent",
        arguments: { description: "Inspect", prompt: "Inspect", ...(type ? { type } : {}) },
        effect: "read",
        callId: "c2",
        assistantId: "a1",
      },
      preview: { type: "custom", description: "agent" },
    });
    expect(evaluatePermissionPolicy("ask", agentAction("explore"), "plan").decision).toBe("allow");
    expect(evaluatePermissionPolicy("ask", agentAction("plan"), "plan").decision).toBe("allow");
    expect(evaluatePermissionPolicy("full", agentAction("general"), "plan").decision).toBe("deny");
    expect(evaluatePermissionPolicy("full", agentAction(undefined), "plan").decision).toBe("deny");
    expect(evaluatePermissionPolicy("ask", agentAction("general"), "default").decision).toBe("allow");
    expect(evaluatePermissionPolicy("full", agentAction("explore"), "plan", { user: { deny: ["agent"] } }).decision).toBe("deny");
  });

  test("@alpha/swarm is active by default out of the box (no CLI setup needed) and can still be disabled via `alphacode plugin disable swarm`", async () => {
    const home = mkdtempSync(join(tmpdir(), "alpha-swarm-cli-"));
    try {
      const env = { ...process.env, ALPHACODE_HOME: home };
      const initialList = await runPluginCli(["list", "--json"], { env, cwd: home });
      expect(initialList.exitCode).toBe(0);
      const before = JSON.parse(initialList.stdout) as { plugins: Array<{ id: string; status: string }> };
      expect(before.plugins.find(p => p.id === SWARM_PLUGIN_ID)?.status).toBe("active");

      const disabled = await runPluginCli(["disable", "swarm"], { env, cwd: home });
      expect(disabled.exitCode).toBe(0);

      const afterList = await runPluginCli(["list", "--json"], { env, cwd: home });
      expect(afterList.exitCode).toBe(0);
      const after = JSON.parse(afterList.stdout) as { plugins: Array<{ id: string; status: string }> };
      expect(after.plugins.find(p => p.id === SWARM_PLUGIN_ID)?.status).toBe("disabled");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
