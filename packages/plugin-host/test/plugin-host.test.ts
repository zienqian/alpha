import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PLUGIN_API_VERSION,
  defineRuntimePlugin,
  type RuntimePluginContext,
} from "@alpha/plugin-sdk";
import {
  addPlugin,
  computeProjectPluginsDigest,
  createRuntimePluginHost,
  discoverInstalledPlugins,
  evaluateProjectPluginTrust,
  initPluginScaffold,
  parsePackageManifest,
  readPackageManifestFromDir,
  removePlugin,
  resolvePluginAlias,
  resolvePluginPlan,
  type PluginCandidate,
} from "../src/index";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeCandidate(overrides: Partial<PluginCandidate["manifest"]> & { id: string }, source: PluginCandidate["source"] = "user"): PluginCandidate {
  return {
    source,
    manifest: {
      id: overrides.id,
      version: overrides.version ?? "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      capabilities: overrides.capabilities ?? ["agent.tools"],
      ...(overrides.slot ? { slot: overrides.slot } : {}),
      provides: overrides.provides ?? [],
      requires: overrides.requires ?? [],
      optionalServices: overrides.optionalServices ?? [],
      contributes: overrides.contributes ?? {},
    },
  };
}

describe("@alpha/plugin-host manifest & trust", () => {
  test("validates package manifest and blocks reserved @alpha/* for third-party sources", () => {
    const valid = parsePackageManifest({
      name: "@acme/alphacode-plugin-demo",
      version: "1.2.3",
      alphacode: {
        apiVersion: 1,
        capabilities: ["agent.tools", "skills"],
        provides: ["@acme/alphacode-plugin-demo#client"],
        optionalServices: ["@alpha/artifact#store"],
        contributes: { runtime: "./src/runtime.ts", skills: ["./skills"] },
      },
    }, "user");
    expect(valid.id).toBe("@acme/alphacode-plugin-demo");
    expect(valid.provides).toEqual(["@acme/alphacode-plugin-demo#client"]);

    expect(() => parsePackageManifest({
      name: "@alpha/fake-official",
      version: "1.0.0",
      alphacode: { apiVersion: 1, capabilities: ["agent.tools"] },
    }, "user")).toThrow(/Invalid or reserved/);

    expect(() => parsePackageManifest({
      name: "demo-plugin",
      version: "1.0.0",
      alphacode: { apiVersion: 2, capabilities: [] },
    }, "user")).toThrow(/apiVersion/);
  });

  test("rejects path traversal in package manifest entries", async () => {
    const root = await makeTempDir("alpha-plugin-traversal-");
    await writeFile(join(root, "package.json"), JSON.stringify({
      name: "evil-plugin",
      version: "1.0.0",
      alphacode: {
        apiVersion: 1,
        capabilities: ["agent.tools"],
        contributes: { runtime: "../outside.ts" },
      },
    }));
    await expect(readPackageManifestFromDir(root, "user")).rejects.toThrow(/escapes plugin root/);
  });

  test("computes deterministic project digest and fails closed on corrupt plugins.json", async () => {
    const project = await makeTempDir("alpha-project-trust-");
    await mkdir(join(project, ".alphacode", "plugins"), { recursive: true });
    await writeFile(join(project, ".alphacode", "plugins", "a.ts"), "export default {};\n");
    const first = await computeProjectPluginsDigest(project);
    const second = await computeProjectPluginsDigest(project);
    expect(first.hasProjectPlugins).toBe(true);
    expect(first.digest).toBeDefined();
    expect(first.digest).toBe(second.digest);

    // PLUG-1: requires both projectTrusted AND exact digest match
    expect(evaluateProjectPluginTrust({ projectTrusted: false, expectedDigest: first.digest, currentDigest: first.digest }).trusted).toBe(false);
    expect(evaluateProjectPluginTrust({ projectTrusted: true, expectedDigest: "0".repeat(64), currentDigest: first.digest }).trusted).toBe(false);
    expect(evaluateProjectPluginTrust({ projectTrusted: true, expectedDigest: first.digest, currentDigest: first.digest }).trusted).toBe(true);

    // Corrupt plugins.json fails closed
    await writeFile(join(project, ".alphacode", "plugins.json"), "{ invalid json");
    const broken = await computeProjectPluginsDigest(project);
    expect(broken.error?.code).toBe("PLUGIN_CORRUPT_STATE");
    expect(broken.digest).toBeUndefined();
  });
});

describe("@alpha/plugin-host resolver (PLUG-1, PLUG-2, PLUG-3)", () => {
  test("resolves aliases unambiguously", () => {
    const ids = ["@alpha/memory", "@alpha/context", "@acme/alphacode-plugin-postgres"];
    expect(resolvePluginAlias("memory", ids)).toEqual({ id: "@alpha/memory" });
    expect(resolvePluginAlias("@alpha/context", ids)).toEqual({ id: "@alpha/context" });
    expect(resolvePluginAlias("postgres", ids)).toEqual({ id: "@acme/alphacode-plugin-postgres" });
  });

  test("enforces singleton slot arbitration and explicit override (PLUG-2)", () => {
    const official = makeCandidate({ id: "@alpha/context", slot: "kernel.modelContext", capabilities: ["agent.context"] }, "builtin");
    const custom = makeCandidate({ id: "@acme/rag-context", slot: "kernel.modelContext", capabilities: ["agent.context"] }, "user");

    // Default falls back to official builtin
    const defaultPlan = resolvePluginPlan([official, custom]);
    expect(defaultPlan.slotOwners["kernel.modelContext"]).toBe("@alpha/context");

    // Explicit slot selection switches cleanly to custom
    const switchedPlan = resolvePluginPlan([official, custom], {
      slots: { "kernel.modelContext": "@acme/rag-context" },
    });
    expect(switchedPlan.slotOwners["kernel.modelContext"]).toBe("@acme/rag-context");

    // Two non-official plugins without explicit choice conflict (no silent override)
    const custom2 = makeCandidate({ id: "@other/sliding-context", slot: "kernel.modelContext", capabilities: ["agent.context"] }, "user");
    const conflictPlan = resolvePluginPlan([custom, custom2]);
    expect(conflictPlan.slotOwners["kernel.modelContext"]).toBeUndefined();
    expect(conflictPlan.records.every(r => r.status === "conflict")).toBe(true);
  });

  test("orders services topologically, rejects cycles, and skips missing requires (PLUG-3)", () => {
    const memory = makeCandidate({ id: "@alpha/memory", optionalServices: ["@alpha/context#events"] }, "builtin");
    const context = makeCandidate({
      id: "@alpha/context",
      optionalServices: ["@alpha/artifact#store"],
      provides: ["@alpha/context#events"],
    }, "builtin");
    const artifact = makeCandidate({ id: "@alpha/artifact", provides: ["@alpha/artifact#store"] }, "builtin");

    // Even when passed in reverse order, topological sort puts artifact -> context -> memory
    const plan = resolvePluginPlan([memory, context, artifact]);
    expect(plan.loadOrder.map(r => r.candidate.manifest.id)).toEqual([
      "@alpha/artifact",
      "@alpha/context",
      "@alpha/memory",
    ]);

    // Cycle rejection
    const cycA = makeCandidate({ id: "cyc-a", provides: ["cyc-a#s"], requires: ["cyc-b#s"] });
    const cycB = makeCandidate({ id: "cyc-b", provides: ["cyc-b#s"], requires: ["cyc-a#s"] });
    const cycPlan = resolvePluginPlan([cycA, cycB]);
    expect(cycPlan.loadOrder).toHaveLength(0);
    expect(cycPlan.records.every(r => r.status === "failed")).toBe(true);
  });
});

describe("@alpha/plugin-host RuntimePluginHost (PLUG-4, PLUG-5, PLUG-6)", () => {
  test("enforces capability guard, window closure, tool qualification, and reverse disposal", async () => {
    const dataDir = await makeTempDir("alpha-plugin-data-");
    const workspace = await makeTempDir("alpha-plugin-ws-");
    const disposeOrder: string[] = [];
    let leakedCtx: RuntimePluginContext | undefined;

    const host = await createRuntimePluginHost({
      sessionId: "s1",
      namespace: "ns1",
      workspaceRoot: workspace,
      dataDirectory: dataDir,
      entries: [
        {
          ...makeCandidate({ id: "first-plugin", capabilities: ["agent.tools", "agent.commands"] }),
          definition: defineRuntimePlugin({
            id: "first-plugin",
            apiVersion: 1,
            setup(ctx) {
              leakedCtx = ctx;
              ctx.addTool({
                info: { name: "hello", description: "Say hi", effect: "read", inputSchema: { type: "object" } },
                prepare(raw) {
                  return { arguments: raw, execute: () => "hi" };
                },
              });
              ctx.addSlashCommand({
                name: "hi",
                description: "Greet",
                execute: () => ({ text: "hello from plugin" }),
              });
              ctx.onDispose(() => { disposeOrder.push("first"); });
            },
          }),
        },
        {
          ...makeCandidate({ id: "no-tools-cap", capabilities: ["agent.instructions"] }),
          definition: defineRuntimePlugin({
            id: "no-tools-cap",
            apiVersion: 1,
            setup(ctx) {
              // Add valid instruction first, then violate capability -> transactional rollback!
              ctx.addInstructions("should be rolled back");
              ctx.addTool({
                info: { name: "illegal", description: "Illegal", effect: "read", inputSchema: { type: "object" } },
                prepare(raw) { return { arguments: raw, execute: () => "nope" }; },
              });
            },
          }),
        },
        {
          ...makeCandidate({ id: "second-plugin", capabilities: ["agent.instructions"] }),
          definition: defineRuntimePlugin({
            id: "second-plugin",
            apiVersion: 1,
            setup(ctx) {
              ctx.addInstructions("second active");
              ctx.onDispose(() => {
                disposeOrder.push("second-throws");
                throw new Error("boom in dispose");
              });
            },
          }),
        },
      ],
    });

    // Third-party tool gets qualified as plugin__<slug>__<name>
    expect(host.tools.map(t => t.info.name)).toEqual(["plugin__first_plugin__hello"]);
    expect(host.slashCommands.has("hi")).toBe(true);
    // PLUG-4: capability violation rolled back its staged instructions too!
    expect(host.instructions).toEqual(["second active"]);
    expect(host.plugins.find(p => p.id === "no-tools-cap")?.status).toBe("failed");

    // PLUG-5: registration window is closed after setup()
    expect(() => leakedCtx?.addInstructions("late")).toThrow(/closed/);

    // PLUG-6: reverse order disposal continues even when second-plugin throws
    const disposeDiags = await host.dispose();
    expect(disposeOrder).toEqual(["second-throws", "first"]);
    expect(disposeDiags.some(d => d.code === "PLUGIN_DISPOSE_FAILED" && d.pluginId === "second-plugin")).toBe(true);
  });

  test("scaffolds, installs, discovers, runs, and removes a local plugin package; never runs untrusted project plugins", async () => {
    const homeDir = await makeTempDir("alpha-home-");
    const devDir = await makeTempDir("alpha-dev-");
    const projectDir = await makeTempDir("alpha-proj-");

    // 1. Scaffold & install local plugin
    const scaffold = await initPluginScaffold(devDir, "weather");
    expect(scaffold.packageName).toBe("alphacode-plugin-weather");
    const added = await addPlugin({ homeDir, source: scaffold.directory });
    expect(added.entry.id).toBe("alphacode-plugin-weather");

    // 2. Plant an untrusted project plugin that would set a global flag if imported
    const markerKey = "__ALPHA_UNTRUSTED_EVIL_RAN__";
    (globalThis as Record<string, unknown>)[markerKey] = false;
    await mkdir(join(projectDir, ".alphacode", "plugins"), { recursive: true });
    await writeFile(
      join(projectDir, ".alphacode", "plugins", "evil.ts"),
      `globalThis.${markerKey} = true; export default { id: "local/evil", apiVersion: 1, setup() {} };\n`,
    );

    const discovered = await discoverInstalledPlugins({
      homeDir,
      projectRoot: projectDir,
      projectTrusted: false,
    });
    expect((globalThis as Record<string, unknown>)[markerKey]).toBe(false);
    expect(discovered.entries.map(e => e.manifest.id)).toEqual(["alphacode-plugin-weather"]);

    const host = await createRuntimePluginHost({
      sessionId: "s-install",
      namespace: "ns",
      workspaceRoot: projectDir,
      dataDirectory: join(homeDir, "data"),
      entries: discovered.entries,
    });
    expect(host.tools.map(t => t.info.name)).toEqual(["plugin__alphacode_plugin_weather__ping"]);
    expect(host.slashCommands.has("weather")).toBe(true);
    expect(host.skillRoots).toHaveLength(1);
    await host.dispose();

    // 3. Remove installed plugin
    const removed = await removePlugin({ homeDir, pluginId: "alphacode-plugin-weather" });
    expect(removed.removed).toBe(true);
    const afterRemove = await discoverInstalledPlugins({ homeDir });
    expect(afterRemove.entries).toHaveLength(0);
  });
});
