import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodingAction } from "@alpha/coding-agent";
import { createFsMemoryStore } from "@alpha/memory/fs";
import { executeMemoryCli, parseMemoryCliCommand, runMemoryCli } from "../src/memory-cli";
import { createMemoryService } from "../src/memory/service";
import { createRuntime } from "../src/runtime/create-runtime";
import { evaluatePermissionPolicy } from "../src/runtime/permission-policy";
import { textResponse, toolResponse, type RequestBody } from "./helpers";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function makeCommandAction(command: string): CodingAction {
  return {
    kind: "command",
    cwd: "/workspace",
    call: {
      assistantId: "a1",
      callId: "c1",
      name: "run_command",
      effect: "unknown",
      arguments: { command },
    },
    preview: { type: "command", command, cwd: "/workspace", shell: "pwsh" },
    digest: "digest-1",
  };
}

test("parseMemoryCliCommand accepts clean alphacode memory commands and rejects shell metacharacters", () => {
  expect(
    parseMemoryCliCommand('alphacode memory write --slug "deploy-rules" --name "发布规范" --type feedback --desc "上线前检查" --body "必须先跑 bun test"'),
  ).toEqual([
    "write", "--slug", "deploy-rules", "--name", "发布规范", "--type", "feedback", "--desc", "上线前检查", "--body", "必须先跑 bun test",
  ]);
  expect(parseMemoryCliCommand("alphacode memory list --json")).toEqual(["list", "--json"]);
  expect(parseMemoryCliCommand("alphacode memory search 规范 --limit 5")).toEqual(["search", "规范", "--limit", "5"]);

  expect(parseMemoryCliCommand("alphacode memory list && rm -rf /")).toBeUndefined();
  expect(parseMemoryCliCommand("alphacode memory list | cat")).toBeUndefined();
  expect(parseMemoryCliCommand("alphacode memory search $(whoami)")).toBeUndefined();
  expect(parseMemoryCliCommand('alphacode memory search "$(whoami)"')).toBeUndefined();
  expect(parseMemoryCliCommand("alphacode memory list > out.txt")).toBeUndefined();
  expect(parseMemoryCliCommand("echo alphacode memory list")).toBeUndefined();
});

test("permission policy allows pure alphacode memory commands, restricts plan mode to read-only, blocks shell chaining, and respects deny rules", () => {
  expect(evaluatePermissionPolicy("ask", makeCommandAction("alphacode memory list"), "default").decision).toBe("allow");
  expect(evaluatePermissionPolicy("ask", makeCommandAction('alphacode memory write --topic x --name X --type project --desc d --body "hello"'), "default").decision).toBe("allow");
  expect(evaluatePermissionPolicy("auto", makeCommandAction("alphacode memory search foo"), "default").decision).toBe("allow");

  // Plan mode allows read-only memory commands and denies mutating ones.
  expect(evaluatePermissionPolicy("ask", makeCommandAction("alphacode memory list"), "plan").decision).toBe("allow");
  expect(evaluatePermissionPolicy("ask", makeCommandAction("alphacode memory read MEMORY.md"), "plan").decision).toBe("allow");
  expect(evaluatePermissionPolicy("ask", makeCommandAction("alphacode memory search deploy"), "plan").decision).toBe("allow");
  expect(evaluatePermissionPolicy("ask", makeCommandAction("alphacode memory history deploy"), "plan").decision).toBe("allow");
  expect(evaluatePermissionPolicy("ask", makeCommandAction('alphacode memory write --topic x --name X --type project --desc d --body "hello"'), "plan").decision).toBe("deny");
  expect(evaluatePermissionPolicy("ask", makeCommandAction("alphacode memory delete x"), "plan").decision).toBe("deny");
  expect(evaluatePermissionPolicy("ask", makeCommandAction('alphacode memory propose --topic x --name X --type project --desc d --body "hello"'), "plan").decision).toBe("deny");

  // Shell chaining falls back to ordinary unknown command.
  expect(evaluatePermissionPolicy("ask", makeCommandAction("alphacode memory list && echo hi"), "default").decision).toBe("ask");
  expect(evaluatePermissionPolicy("auto", makeCommandAction("alphacode memory list && echo hi"), "default").decision).toBe("ask");
  expect(evaluatePermissionPolicy("ask", makeCommandAction("alphacode memory list && echo hi"), "plan").decision).toBe("deny");

  // Explicit deny rule still wins.
  expect(
    evaluatePermissionPolicy("full", makeCommandAction("alphacode memory list"), "default", {
      user: { allow: [], ask: [], deny: ["run_command(alphacode memory:*)"] },
      project: { allow: [], ask: [], deny: [] },
      session: { allow: [], ask: [], deny: [] },
    }).decision,
  ).toBe("deny");
});

test("coding session uses Builtin memory Skill + controlled alphacode memory CLI with zero memory_* tools", async () => {
  const root = await makeTempDir("alphacode-session-mem-");
  const workspace = join(root, "repo-alpha");
  const configDir = join(root, "config");
  await mkdir(workspace, { recursive: true });
  const dbPath = join(root, "sessions.db");

  const memoryService = createMemoryService({
    instanceId: "inst-mem-cli",
    databasePath: dbPath,
    configDirectory: configDir,
  });

  const baseConfig = {
    workspaceRoot: workspace,
    databasePath: dbPath,
    configDirectory: configDir,
    modelId: "test-model",
    baseURL: "https://offline.invalid/v1",
    apiKeyEnv: "UNUSED",
    noAuth: true,
    permissionMode: "ask" as const,
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
  };

  try {
    // 1. Disabled by default -> memory builtin skill is not exposed.
    const disabledRt = await createRuntime(baseConfig, { memory: { service: memoryService } });
    try {
      expect(disabledRt.skills?.some(s => s.name === "memory")).toBe(false);
    } finally {
      await disabledRt.close();
    }

    // 2. Enable memory -> Builtin memory skill is exposed (userInvocable: false) and zero memory_* tools registered.
    await memoryService.updateSettings({ enabled: true });

    const observedToolNames = new Set<string>();
    let sawCliPromptHint = false;
    let sawSkillContent = false;
    let sawReadBody = false;
    let sawSearchHit = false;
    let sawListEntry = false;
    let sawDeleted = false;
    let commandStep = 0;

    const rt = await createRuntime(baseConfig, {
      memory: { service: memoryService },
      provider: {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as RequestBody;
          const messages = body.messages ?? [];
          if (!body.tools?.length) return textResponse("记忆测试");

          for (const tool of body.tools) {
            const name = tool.function?.name;
            if (name) observedToolNames.add(name);
          }

          for (const msg of messages) {
            const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
            if (text.includes('readSkill("memory")') || text.includes("alphacode memory")) {
              sawCliPromptHint = true;
            }
          }

          const last = messages.at(-1);
          if (last?.role === "tool") {
            const content = String(last.content ?? "");
            if (content.includes("alphacode memory write") && !sawSkillContent) {
              sawSkillContent = true;
              commandStep = 1;
              return toolResponse("run_command", {
                command: 'alphacode memory write --slug "deploy-check" --name "发布检查" --type feedback --description "发布前先跑测试" --body "发布前必须跑 bun test，切勿携带 sk-1234567890abcdef1234567890"',
              });
            }
            if (commandStep === 1) {
              commandStep = 2;
              return toolResponse("run_command", {
                command: "alphacode memory search 发布检查 --json",
              });
            }
            if (commandStep === 2) {
              if (content.includes("topics/deploy-check.md")) sawSearchHit = true;
              commandStep = 3;
              return toolResponse("run_command", {
                command: "alphacode memory read topics/deploy-check.md",
              });
            }
            if (commandStep === 3) {
              if (content.includes("发布前必须跑 bun test") && !content.includes("sk-1234567890abcdef1234567890")) {
                sawReadBody = true;
              }
              commandStep = 4;
              return toolResponse("run_command", {
                command: "alphacode memory list --json",
              });
            }
            if (commandStep === 4) {
              if (content.includes("deploy-check")) sawListEntry = true;
              commandStep = 5;
              return toolResponse("run_command", {
                command: "alphacode memory delete deploy-check",
              });
            }
            if (commandStep === 5) {
              if (content.includes("Deleted")) sawDeleted = true;
              return textResponse("已通过 memory skill 完成记忆读写测试。");
            }
          }

          const skillsMsg = messages.find(m => typeof m.content === "string" && m.content.includes("Available skills are listed"));
          const rawSkills = typeof skillsMsg?.content === "string" ? skillsMsg.content : "";
          const parsedSkills = rawSkills
            ? (JSON.parse(rawSkills.slice(rawSkills.indexOf("{"))) as { skills: Array<{ name: string; path?: string }> })
            : { skills: [] };
          const memorySkillPath = parsedSkills.skills.find(s => s.name === "memory")?.path ?? "";
          return toolResponse("read_file", { path: memorySkillPath });
        },
      },
    });

    try {
      const memSkill = rt.skills?.find(s => s.name === "memory");
      expect(memSkill).toBeDefined();
      expect(memSkill?.userInvocable).toBe(false);

      await rt.send("帮我记住发布前必须跑 bun test，然后验证读取并清理测试记忆");

      for (const legacyTool of ["memory_read", "memory_search", "memory_history_search", "memory_write", "memory_propose"]) {
        expect(observedToolNames.has(legacyTool)).toBe(false);
      }
      expect(sawCliPromptHint).toBe(true);
      expect(sawSkillContent).toBe(true);
      expect(sawSearchHit).toBe(true);
      expect(sawReadBody).toBe(true);
      expect(sawListEntry).toBe(true);
      expect(sawDeleted).toBe(true);
    } finally {
      await rt.close();
    }
  } finally {
    await memoryService.close();
  }
});

test("executeMemoryCli enforces worker propose-only writeMode and standalone runMemoryCli works offline", async () => {
  const root = await makeTempDir("alphacode-standalone-mem-");
  const configDir = join(root, "config");
  const workspace = join(root, "proj");
  await mkdir(workspace, { recursive: true });

  // 1. Worker propose-only mode: direct write rejected, propose writes to pending/.
  const fsStore = createFsMemoryStore(join(root, "worker-mem"));
  const scope = { type: "project" as const, id: "proj-1" };
  const workerCtx = {
    store: fsStore,
    readScopes: [scope],
    writeScope: scope,
    writableScopes: [scope],
    writeMode: "propose_only" as const,
    proposedBy: "worker-1",
  };
  const blockedWrite = await executeMemoryCli(
    ["write", "--slug", "t1", "--name", "T1", "--type", "project", "--description", "d", "--body", "b"],
    workerCtx,
  );
  expect(blockedWrite.exitCode).toBe(1);
  expect(blockedWrite.stderr).toContain("not direct");

  const proposed = await executeMemoryCli(
    ["propose", "--slug", "t1", "--name", "T1", "--type", "project", "--description", "d", "--body", "Worker finding", "--json"],
    workerCtx,
  );
  expect(proposed.exitCode).toBe(0);
  const proposedJson = JSON.parse(proposed.stdout) as { ok: boolean; status: string; path: string };
  expect(proposedJson.ok).toBe(true);
  expect(proposedJson.status).toBe("proposed");
  expect(proposedJson.path).toContain("pending/");

  // 2. Standalone CLI end-to-end (direct FS store, no server needed).
  const help = await runMemoryCli(["--help"], { configDirectory: configDir, cwd: workspace });
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toContain("alphacode memory");

  const writeRes = await runMemoryCli(
    ["write", "--slug", "cli-test", "--name", "CLI 测试", "--type", "reference", "--description", "终端直写", "--body", "可以直接在终端读写记忆", "--json"],
    { configDirectory: configDir, cwd: workspace },
  );
  expect(writeRes.exitCode).toBe(0);
  expect(JSON.parse(writeRes.stdout)).toMatchObject({ ok: true, action: "upsert", path: "topics/cli-test.md" });

  const listRes = await runMemoryCli(["list", "--json"], { configDirectory: configDir, cwd: workspace });
  expect(listRes.exitCode).toBe(0);
  const listJson = JSON.parse(listRes.stdout) as { topics: Array<{ path: string }> };
  expect(listJson.topics.some(t => t.path === "topics/cli-test.md")).toBe(true);

  const searchRes = await runMemoryCli(["search", "终端", "--json"], { configDirectory: configDir, cwd: workspace });
  expect(searchRes.exitCode).toBe(0);
  const searchJson = JSON.parse(searchRes.stdout) as { ok: boolean; hits: Array<{ path: string }> };
  expect(searchJson.hits.some(h => h.path === "topics/cli-test.md")).toBe(true);

  const readRes = await runMemoryCli(["read", "topics/cli-test.md"], { configDirectory: configDir, cwd: workspace });
  expect(readRes.exitCode).toBe(0);
  expect(readRes.stdout).toContain("可以直接在终端读写记忆");

  const delRes = await runMemoryCli(["delete", "cli-test", "--json"], { configDirectory: configDir, cwd: workspace });
  expect(delRes.exitCode).toBe(0);
  expect(JSON.parse(delRes.stdout)).toMatchObject({ ok: true, action: "delete", path: "topics/cli-test.md" });
});
