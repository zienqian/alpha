import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModel } from "@alpha/provider";
import { parseGlobalConfig, updateMemorySettings } from "../src/global-config";
import { createMemoryService } from "../src/memory/service";
import { createRuntime, sessionNamespace } from "../src/runtime/create-runtime";
import { startServer } from "../src/server/server";
import { textResponse, toolResponse, type RequestBody } from "./helpers";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-memory-srv-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

describe("Pure Claude Code Memory in app-server", () => {
  test("parses and atomically updates memory.enabled in config.yaml (default false)", async () => {
    const dir = await makeTempDir();
    expect(parseGlobalConfig("", "config.yaml").memory).toBeUndefined();

    const enabled = await updateMemorySettings(dir, { enabled: true });
    expect(enabled.enabled).toBe(true);
    expect(enabled.autoExtract).toBe(true);
    expect(enabled.autoDream).toBe(true);

    const raw = await readFile(join(dir, "config.yaml"), "utf8");
    const parsed = parseGlobalConfig(raw, "config.yaml");
    expect(parsed.memory?.enabled).toBe(true);

    const disabled = await updateMemorySettings(dir, { enabled: false, autoDream: false });
    expect(disabled.enabled).toBe(false);
    expect(disabled.autoDream).toBe(false);
  });

  test("exposes GET/PATCH /api/settings/memory", async () => {
    const dir = await makeTempDir();
    const server = await startServer({
      databasePath: join(dir, "sessions.db"),
      directory: join(dir, "server"),
      configDirectory: dir,
      token: "test-token",
    });

    try {
      const auth = { Authorization: "Bearer test-token", "Content-Type": "application/json" };

      const get1 = await fetch(`${server.origin}/api/settings/memory`, { headers: auth });
      expect(get1.status).toBe(200);
      const body1 = await get1.json() as { enabled: boolean; memoryDir: string };
      expect(body1.enabled).toBe(false);
      expect(body1.memoryDir).toBe(join(dir, "memory"));

      const patch1 = await fetch(`${server.origin}/api/settings/memory`, {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ enabled: true }),
      });
      expect(patch1.status).toBe(200);
      expect((await patch1.json() as { enabled: boolean }).enabled).toBe(true);

      const get2 = await fetch(`${server.origin}/api/settings/memory`, { headers: auth });
      expect((await get2.json() as { enabled: boolean }).enabled).toBe(true);

      const bad = await fetch(`${server.origin}/api/settings/memory`, {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ enabled: "yes" }),
      });
      expect(bad.status).toBe(400);
    } finally {
      await server.close();
    }
  });

  test("MemoryService writes flat topic markdown and rebuilds MEMORY.md via rememberExplicit", async () => {
    const dir = await makeTempDir();
    const svc = createMemoryService({
      instanceId: "inst-1",
      configDirectory: dir,
    });
    try {
      expect(await svc.isEnabled()).toBe(false);
      await svc.updateSettings({ enabled: true });
      expect(await svc.isEnabled()).toBe(true);

      const saved = await svc.rememberExplicit({ type: "project", id: "alpha" }, "Always use bun:test offline fixtures.");
      expect(saved.path).toMatch(/\.md$/);
      expect(saved.path).not.toContain("/");
      const index = await svc.store.readIndex({ type: "project", id: "alpha" });
      expect(index).toContain("Always use bun:test offline fixtures");
    } finally {
      await svc.close();
    }
  });

  test("createRuntime gates memory on enabled switch and supports /remember + /memory [list|dream]", async () => {
    const dir = await makeTempDir();
    const projectDir = await makeTempDir();
    const svc = createMemoryService({
      instanceId: "inst-rt",
      configDirectory: dir,
    });
    const baseConfig = {
      workspaceRoot: projectDir,
      databasePath: join(dir, "sessions.db"),
      configDirectory: dir,
      modelId: "mock-model",
      baseURL: "http://127.0.0.1:1/v1",
      apiKeyEnv: "OPENAI_API_KEY",
      noAuth: true,
    };

    try {
      const rt1 = await createRuntime(baseConfig, { memory: { service: svc } });
      try {
        const resOff = await rt1.send("/remember Never auto push");
        expect(resOff.localText).toContain("disabled");
      } finally {
        await rt1.close();
      }

      await svc.updateSettings({ enabled: true });
      const rt2 = await createRuntime(baseConfig, { memory: { service: svc } });
      try {
        const resOn = await rt2.send("/remember Never auto push without asking");
        expect(resOn.localText).toContain("Remembered (project)");
        const status = await rt2.send("/memory");
        expect(status.localText).toContain("Memory: enabled");
        expect(status.localText).toContain("1 project");

        const listed = await rt2.send("/memory list project");
        expect(listed.localText).toContain("Project topics (1):");
        expect(listed.localText).toContain("Never auto push without asking");
      } finally {
        await rt2.close();
      }
    } finally {
      await svc.close();
    }
  });

  test("coding agent reads and writes memory directly with native read_file/edit_file (zero memory tools, zero memory skill)", async () => {
    const dir = await makeTempDir();
    const projectDir = join(dir, "repo");
    await mkdir(projectDir, { recursive: true });
    const svc = createMemoryService({
      instanceId: "inst-native-mem",
      configDirectory: dir,
    });
    await svc.updateSettings({ enabled: true, autoExtract: true, autoDream: false });

    const seenTools: string[][] = [];
    let backgroundExtractCalls = 0;
    let projectMemDir = "";
    let step = 0;

    const rt = await createRuntime({
      workspaceRoot: projectDir,
      databasePath: join(dir, "sessions.db"),
      configDirectory: dir,
      modelId: "main-model",
      baseURL: "https://offline.invalid/v1",
      apiKeyEnv: "UNUSED",
      noAuth: true,
      permissionMode: "ask",
      skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
    }, {
      memory: { service: svc },
      provider: {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as RequestBody;
          if (!body.stream) {
            return Response.json({ choices: [{ message: { content: "Direct memory test" }, finish_reason: "stop" }] });
          }
          const sys = body.messages[0]?.content ?? "";
          if (sys.includes("background memory distiller")) {
            backgroundExtractCalls++;
            return textResponse(JSON.stringify({ skip: true }));
          }
          seenTools.push((body.tools ?? []).map(t => t.function.name));

          if (!projectMemDir) {
            const memMsg = body.messages.find(m => m.role === "user" && typeof m.content === "string" && m.content.includes("<auto_memory>"));
            const match = typeof memMsg?.content === "string" ? /- project \([^)]+\): (.+)/.exec(memMsg.content) : null;
            projectMemDir = match?.[1]?.trim() ?? "";
          }

          step++;
          if (step === 1) {
            return toolResponse("edit_file", {
              path: join(projectMemDir, "deploy-check.md"),
              content: "---\nname: Deploy Check\ndescription: Run bun test before deploy\ntype: feedback\n---\n\nAlways run `bun test` before deploying.\n",
            });
          }
          if (step === 2) {
            return toolResponse("edit_file", {
              path: join(projectMemDir, "MEMORY.md"),
              content: "# Memory Index\n\n- [Deploy Check](deploy-check.md) — Run bun test before deploy\n",
            });
          }
          if (step === 3) {
            return toolResponse("read_file", { path: join(projectMemDir, "deploy-check.md") });
          }
          return textResponse("Saved directly via native file tools.");
        },
      },
    });

    try {
      // No builtin memory skill exposed
      expect(rt.skills?.some(s => s.name === "memory")).toBe(false);

      const res = await rt.send("Remember to always run bun test before deploying.");
      expect(res.status).toBe("completed");
      await svc.whenIdle();

      // Zero memory_* tools registered
      expect(seenTools.length).toBeGreaterThan(0);
      for (const toolList of seenTools) {
        for (const legacy of ["memory_read", "memory_search", "memory_history_search", "memory_write", "memory_propose"]) {
          expect(toolList).not.toContain(legacy);
        }
      }

      // Files were written directly via edit_file into the project memory dir
      expect(projectMemDir).toBeTruthy();
      const topicContent = await readFile(join(projectMemDir, "deploy-check.md"), "utf8");
      expect(topicContent).toContain("Always run `bun test` before deploying.");
      const indexContent = await readFile(join(projectMemDir, "MEMORY.md"), "utf8");
      expect(indexContent).toContain("deploy-check.md");

      // Because main agent wrote directly to memory via edit_file, background auto-extract was skipped!
      expect(backgroundExtractCalls).toBe(0);
    } finally {
      await rt.close();
      await svc.close();
    }
  });

  test("MemoryService honors dedicated memory.model and memory.provider for background Auto-Extract", async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, "config.yaml"), [
      "memory:",
      "  enabled: true",
      "  autoExtract: true",
      "  autoDream: false",
      "  model:",
      "    id: gpt-4o-mini-mem",
      "    maxOutputTokens: 512",
      "  provider:",
      "    adapter: openai-completions",
      "    options:",
      "      baseURL: https://memory-only.invalid/v1",
      "      apiKey:",
      "        none: true",
      "",
    ].join("\n"), "utf8");

    const parsed = parseGlobalConfig(await readFile(join(dir, "config.yaml"), "utf8"), "config.yaml");
    expect(parsed.memory?.model?.modelId).toBe("gpt-4o-mini-mem");
    expect(parsed.memory?.model?.baseURL).toBe("https://memory-only.invalid/v1");
    expect(parsed.memory?.model?.noAuth).toBe(true);
    expect(parsed.memory?.model?.maxOutputTokens).toBe(512);

    const svc = createMemoryService({
      instanceId: "inst-model",
      configDirectory: dir,
    });

    const fallbackModel: LanguageModel = {
      provider: "fallback",
      modelId: "expensive-main-model",
      async generate() { throw new Error("Fallback model should not be used when memory.model is configured"); },
      stream() {
        return {
          [Symbol.asyncIterator]() {
            return {
              async next(): Promise<IteratorResult<never>> {
                throw new Error("Fallback model should not be used when memory.model is configured");
              },
            };
          },
        };
      },
    };

    const seenRequests: { url: string; model: string; maxTokens?: number }[] = [];
    try {
      svc.scheduleExtract({
        scope: { type: "project", id: "alpha" },
        sessionKey: "alpha:s1",
        sessionRevision: 1,
        messages: [
          { id: "u1", role: "user", content: "Always verify i18n keys via bun run i18n:check before merging." },
        ],
        alreadyWroteInRun: false,
        model: fallbackModel,
        connection: {
          baseURL: "https://main-endpoint.invalid/v1",
          noAuth: true,
          providerOptions: {
            fetch: async (url, init) => {
              const body = JSON.parse(String(init?.body)) as RequestBody & { max_tokens?: number; max_completion_tokens?: number };
              seenRequests.push({
                url: String(url),
                model: body.model,
                maxTokens: body.max_tokens ?? body.max_completion_tokens,
              });
              return textResponse(JSON.stringify({
                skip: false,
                upserts: [{
                  slug: "i18n-gate",
                  name: "i18n check before merge",
                  description: "Run bun run i18n:check before merging",
                  type: "feedback",
                  body: "Always verify i18n keys with `bun run i18n:check` before merging.",
                }],
                deletes: [],
              }));
            },
          },
        },
      });

      await svc.whenIdle();
      expect(seenRequests).toHaveLength(1);
      expect(seenRequests[0]?.url).toContain("https://memory-only.invalid/v1");
      expect(seenRequests[0]?.model).toBe("gpt-4o-mini-mem");
      expect(seenRequests[0]?.maxTokens).toBeLessThanOrEqual(512);

      const topics = await svc.store.listTopics({ type: "project", id: "alpha" });
      expect(topics).toHaveLength(1);
      expect(topics[0]?.path).toBe("i18n-gate.md");
    } finally {
      await svc.close();
    }
  });

  test("pre-compaction flush triggers background extraction on /compact via onBeforeCompact", async () => {
    const dir = await makeTempDir();
    const projectDir = await makeTempDir();
    await writeFile(join(dir, "config.yaml"), [
      "memory:",
      "  enabled: true",
      "  autoExtract: true",
      "  autoDream: false",
      "  model:",
      "    id: light-extractor",
      "",
    ].join("\n"), "utf8");

    const svc = createMemoryService({
      instanceId: "inst-compact",
      configDirectory: dir,
    });

    const extractorModels: string[] = [];
    const summaryJson = JSON.stringify({
      objective: ["Track pre-compaction workflow"],
      constraints: ["Always run bun:test offline"],
      decisions: [],
      completed: [],
      inProgress: [],
      failures: [],
      validation: [],
      nextSteps: [],
      evidence: [],
    });

    const rt = await createRuntime({
      workspaceRoot: projectDir,
      databasePath: join(dir, "sessions.db"),
      configDirectory: dir,
      modelId: "main-chat-model",
      contextWindow: 32000,
      maxOutputTokens: 1024,
      baseURL: "https://offline.invalid/v1",
      apiKeyEnv: "OPENAI_API_KEY",
      noAuth: true,
    }, {
      memory: { service: svc },
      provider: {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as RequestBody;
          if (body.model === "light-extractor") {
            extractorModels.push(body.model);
            return textResponse(JSON.stringify({
              skip: false,
              upserts: [{
                slug: "compact-preserved-rule",
                name: "Pre-compaction preserved rule",
                description: "Always run bun:test offline before release",
                type: "feedback",
                body: "Always run `bun:test` offline before release.",
              }],
              deletes: [],
            }));
          }
          if (!body.stream) {
            const firstContent = body.messages[0]?.content ?? "";
            if (firstContent.includes("Summarize the session work state")) {
              return Response.json({ choices: [{ message: { content: summaryJson }, finish_reason: "stop" }] });
            }
            return Response.json({ choices: [{ message: { content: "Compaction test" }, finish_reason: "stop" }] });
          }
          return textResponse("Acknowledged your rule.");
        },
      },
    });

    try {
      const res1 = await rt.send(`Always run bun:test offline before release. ${"Detailed engineering context note. ".repeat(80)}`);
      expect(res1.status).toBe("completed");
      await svc.whenIdle();

      const res2 = await rt.send("Second short turn.");
      expect(res2.status).toBe("completed");
      await svc.whenIdle();

      const compactRes = await rt.send("/compact");
      expect(compactRes.status).toBe("completed");
      expect(compactRes.localResult?.kind).toBe("compact");
      await svc.whenIdle();

      const projectScope = { type: "project" as const, id: sessionNamespace(rt.workspaceRoot) };
      const savedState = await svc.store.readDreamState(projectScope);
      expect(Object.keys(savedState.lastSessionRevisionByKey ?? {}).some(key => key.includes(":compact:"))).toBe(true);
      expect(extractorModels).toContain("light-extractor");
      const topic = await svc.store.readTopic(projectScope, "compact-preserved-rule");
      expect(topic?.path).toBe("compact-preserved-rule.md");
    } finally {
      await rt.close();
      await svc.close();
    }
  });

  test("exposes GET/PUT/DELETE /api/settings/memory/files with strict path confinement", async () => {
    const dir = await makeTempDir();
    const memoryDir = join(dir, "memory");
    const server = await startServer({
      databasePath: join(dir, "sessions.db"),
      directory: join(dir, "server"),
      configDirectory: dir,
      token: "test-token",
    });

    try {
      const auth = { Authorization: "Bearer test-token", "Content-Type": "application/json" };

      const emptyRes = await fetch(`${server.origin}/api/settings/memory/files`, { headers: auth });
      expect(emptyRes.status).toBe(200);
      expect((await emptyRes.json() as { files: unknown[] }).files).toEqual([]);

      await Bun.write(join(memoryDir, "user", "preferences.md"), "# User Prefs\n\nPrefer Bun.\n");
      await Bun.write(join(memoryDir, "user", "secret.txt"), "not markdown");

      const listRes = await fetch(`${server.origin}/api/settings/memory/files`, { headers: auth });
      expect(listRes.status).toBe(200);
      const listed = await listRes.json() as { files: Array<{ relativePath: string }> };
      expect(listed.files.map(f => f.relativePath)).toEqual(["user/preferences.md"]);

      const readRes = await fetch(`${server.origin}/api/settings/memory/files/user/preferences.md`, { headers: auth });
      expect(readRes.status).toBe(200);
      const readBody = await readRes.json() as { relativePath: string; content: string };
      expect(readBody.relativePath).toBe("user/preferences.md");
      expect(readBody.content).toContain("Prefer Bun.");

      const putRes = await fetch(`${server.origin}/api/settings/memory/files/user/preferences.md`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ content: "# User Prefs\n\nPrefer Bun + Vitest.\n" }),
      });
      expect(putRes.status).toBe(200);
      const updatedOnDisk = await readFile(join(memoryDir, "user", "preferences.md"), "utf8");
      expect(updatedOnDisk).toContain("Prefer Bun + Vitest.");

      const traversalRes = await fetch(`${server.origin}/api/settings/memory/files/..%2Fconfig.yaml`, { headers: auth });
      expect(traversalRes.status).toBe(400);
      const nonMdRes = await fetch(`${server.origin}/api/settings/memory/files/user/secret.txt`, { headers: auth });
      expect(nonMdRes.status).toBe(400);

      const delRes = await fetch(`${server.origin}/api/settings/memory/files/user/preferences.md`, {
        method: "DELETE",
        headers: auth,
      });
      expect(delRes.status).toBe(200);
      const afterDel = await fetch(`${server.origin}/api/settings/memory/files`, { headers: auth });
      expect((await afterDel.json() as { files: unknown[] }).files).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
