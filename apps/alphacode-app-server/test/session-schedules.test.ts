import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { CodingAction } from "@alpha/coding-agent";
import type { AppConfig } from "../src/config";
import type { PersonalScheduleView } from "../src/personal/contracts";
import { createPersonalScheduler } from "../src/personal/scheduler";
import { createPersonalStore } from "../src/personal/store";
import { createRuntime } from "../src/runtime/create-runtime";
import { evaluatePermissionPolicy } from "../src/runtime/permission-policy";
import { parseScheduleCliCommand, runScheduleCli } from "../src/schedule-cli";
import { startServer } from "../src/server/server";
import { serverPaths, writeJson } from "../src/server/storage";
import { protocolVersion } from "../src/server/protocol";
import { textResponse, toolResponse, type RequestBody } from "./helpers";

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

test("parseScheduleCliCommand accepts clean alphacode schedule commands and rejects shell metacharacters", () => {
  expect(
    parseScheduleCliCommand('alphacode schedule create --name "每日 PR 巡检" --schedule "weekdays 09:00" --prompt "检查 PR"'),
  ).toEqual(["create", "--name", "每日 PR 巡检", "--schedule", "weekdays 09:00", "--prompt", "检查 PR"]);

  expect(parseScheduleCliCommand("alphacode schedule list --json")).toEqual(["list", "--json"]);
  expect(parseScheduleCliCommand("alphacode schedule list && rm -rf /")).toBeUndefined();
  expect(parseScheduleCliCommand("alphacode schedule list | cat")).toBeUndefined();
  expect(parseScheduleCliCommand("alphacode schedule create --name $(whoami) --schedule daily --prompt x")).toBeUndefined();
  expect(parseScheduleCliCommand('alphacode schedule create --name "$(whoami)" --schedule "daily 09:00" --prompt "x"')).toBeUndefined();
  expect(parseScheduleCliCommand("alphacode schedule list > out.txt")).toBeUndefined();
  expect(parseScheduleCliCommand("echo alphacode schedule list")).toBeUndefined();
});

test("permission policy allows pure alphacode schedule commands, restricts plan mode to read-only, blocks shell chaining, and respects deny rules", () => {
  expect(evaluatePermissionPolicy("ask", makeCommandAction('alphacode schedule create --name "A" --schedule "daily 09:00" --prompt "Check"'), "default").decision).toBe("allow");
  expect(evaluatePermissionPolicy("auto", makeCommandAction("alphacode schedule list"), "default").decision).toBe("allow");

  // Plan mode allows read-only schedule list, denies mutating create.
  expect(evaluatePermissionPolicy("ask", makeCommandAction("alphacode schedule list"), "plan").decision).toBe("allow");
  expect(evaluatePermissionPolicy("ask", makeCommandAction('alphacode schedule create --name "A" --schedule "daily 09:00" --prompt "Check"'), "plan").decision).toBe("deny");

  // Shell chaining falls back to ordinary unknown command -> ask in ask/auto, deny in plan.
  expect(evaluatePermissionPolicy("ask", makeCommandAction("alphacode schedule list && echo hi"), "default").decision).toBe("ask");
  expect(evaluatePermissionPolicy("auto", makeCommandAction("alphacode schedule list && echo hi"), "default").decision).toBe("ask");
  expect(evaluatePermissionPolicy("ask", makeCommandAction("alphacode schedule list && echo hi"), "plan").decision).toBe("deny");

  // Explicit deny rule still wins.
  expect(
    evaluatePermissionPolicy("full", makeCommandAction("alphacode schedule list"), "default", {
      user: { allow: [], ask: [], deny: ["run_command(alphacode schedule:*)"] },
      project: { allow: [], ask: [], deny: [] },
      session: { allow: [], ask: [], deny: [] },
    }).decision,
  ).toBe("deny");
});

test("coding session uses Builtin schedule Skill + controlled alphacode schedule CLI with zero extra tools", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-session-sched-"));
  const workspace = join(root, "repo-alpha");
  await mkdir(workspace, { recursive: true });
  const dbPath = join(root, "sessions.db");
  const personalStore = createPersonalStore(`${dbPath}.personal.db`);

  const projectId = "proj-alpha";
  const scheduler = createPersonalScheduler({
    store: personalStore,
    orchestrator: {
      ready: async () => undefined,
      listMergeRecoveries: () => [],
      reconcileMerge: async () => { throw new Error("unused"); },
      dispatchTask: async input => personalStore.createTask({
        id: input.taskId ?? "t1",
        shortId: "t1",
        title: input.title,
        goal: input.goal,
        kind: input.kind,
        projectId: input.projectId,
        workspaceRoot: workspace,
        isolationMode: "shared_readonly",
        workerSessionId: "w1",
        status: "completed",
        resultSummary: "All checks green",
        lastActivityAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      steerTask: async () => ({ ok: true }),
      routeToTask: async () => ({ ok: false, mode: "rejected" as const }),
      cancelTask: async () => ({ ok: true }),
      resolveConfirm: async () => ({ ok: true, replyText: "" }),
      recallObject: () => ({ found: false }),
      getTaskSession: async () => undefined,
      peekTaskSession: () => undefined,
      getPendingInputCount: () => 0,
      hasActiveWork: () => false,
      close: async () => undefined,
    },
    resolveProjectName: id => (id === projectId ? "repo-alpha" : undefined),
    onChanged: () => undefined,
    pollIntervalMs: 0,
  });

  const observedToolNames = new Set<string>();
  let step = 0;
  let capturedScheduleId = "";
  let sawSkillContent = false;

  const runtime = await createRuntime(
    {
      workspaceRoot: workspace,
      databasePath: dbPath,
      configDirectory: join(root, "config"),
      modelId: "test-model",
      baseURL: "https://offline.invalid/v1",
      apiKeyEnv: "UNUSED",
      noAuth: true,
      permissionMode: "ask",
      skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
    },
    {
      schedules: {
        scheduler,
        projectId,
        listProjects: () => [{ id: projectId, name: "repo-alpha" }],
        resolveProject: q => (q === projectId || q.toLowerCase() === "repo-alpha" ? projectId : undefined),
      },
      provider: {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as RequestBody;
          const messages = body.messages ?? [];
          const last = messages.at(-1);
          // Title generator has no tools.
          if (!body.tools?.length) return textResponse("定时构建巡检");
          for (const tool of body.tools) {
            const name = tool.function?.name;
            if (name) observedToolNames.add(name);
          }

          if (last?.role === "tool") {
            const content = String(last.content ?? "");
            if (content.includes("alphacode schedule create")) {
              sawSkillContent = true;
              return toolResponse("run_command", {
                command: 'alphacode schedule create --name "工作日构建检查" --schedule "weekdays 09:00" --prompt "检查 CI 构建状态与失败用例"',
              });
            }
            const idMatch = /\[([a-f0-9-]+)\]\s+工作日构建检查/.exec(content);
            if (idMatch?.[1]) capturedScheduleId = idMatch[1];
            return textResponse("已为你处理定时任务。");
          }

          step++;
          if (step === 1) {
            // Turn 1: model discovers and reads Builtin `schedule` Skill via read_file, then runs `alphacode schedule create`.
            const skillsMsg = messages.find(m => typeof m.content === "string" && m.content.includes("Available skills are listed"));
            const rawSkills = typeof skillsMsg?.content === "string" ? skillsMsg.content : "";
            const parsedSkills = rawSkills
              ? (JSON.parse(rawSkills.slice(rawSkills.indexOf("{"))) as { skills: Array<{ name: string; path?: string }> })
              : { skills: [] };
            const scheduleSkillPath = parsedSkills.skills.find(s => s.name === "schedule")?.path ?? "";
            return toolResponse("read_file", { path: scheduleSkillPath });
          }
          if (step === 2) {
            // Turn 2: invoked via `/schedule` slash command; skill content is already expanded in prompt.
            return toolResponse("run_command", {
              command: `alphacode schedule update ${capturedScheduleId} --schedule "daily 08:30"`,
            });
          }
          if (step === 3) {
            return toolResponse("run_command", {
              command: `alphacode schedule pause ${capturedScheduleId}`,
            });
          }
          return textResponse("完成");
        },
      },
    },
  );

  try {
    // Builtin `schedule` skill is exposed in runtime.skills.
    expect(runtime.skills?.some(s => s.name === "schedule")).toBe(true);

    await runtime.send("工作日早上 9 点帮我检查 CI 构建");

    // Zero extra `manage_schedule` tool schema sent to the model!
    expect(observedToolNames.has("manage_schedule")).toBe(false);
    expect(sawSkillContent).toBe(true);

    const createdList = scheduler.listViews();
    expect(createdList).toHaveLength(1);
    const created = createdList[0];
    if (!created) throw new Error("Expected created schedule");
    expect(created.name).toBe("工作日构建检查");
    expect(created.expression).toBe("weekdays 09:00");
    expect(created.projectId).toBe(projectId);
    expect(created.projectName).toBe("repo-alpha");
    expect(created.sourceSessionId).toBe(runtime.sessionId);
    expect(created.enabled).toBe(true);
    expect(created.nextRunAt).toBeTruthy();

    // Turn 2 via `/schedule` slash invocation updates cadence and preserves sourceSessionId.
    await runtime.send("/schedule 改成每天 8:30");
    const updated = scheduler.getView(created.id);
    expect(updated?.expression).toBe("daily 08:30");
    expect(updated?.sourceSessionId).toBe(runtime.sessionId);

    // Turn 3 pauses via controlled CLI.
    await runtime.send("先暂停这个定时任务");
    expect(scheduler.getView(created.id)?.enabled).toBe(false);

    // Run now and verify lastResultSummary & recentRuns appear on the view.
    const runResult = await scheduler.runNow(created.id);
    expect(runResult.ok).toBe(true);
    const afterRun = scheduler.getView(created.id);
    expect(afterRun?.lastResultSummary).toBe("All checks green");
    expect(afterRun?.recentRuns?.length).toBeGreaterThanOrEqual(1);
    expect(afterRun?.recentRuns?.[0]?.summary).toBe("All checks green");
  } finally {
    await runtime.close();
    await scheduler.close();
    personalStore.close();
    if (dirname(resolve(root)) === resolve(tmpdir()) && basename(root).startsWith("alphacode-session-sched-")) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test("GET /api/personal/schedules/events streams snapshots and standalone runScheduleCli works over HTTP", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-sched-sse-"));
  const paths = await serverPaths(join(root, "sessions.db"));
  const server = await startServer({
    databasePath: paths.database,
    directory: paths.directory,
    configDirectory: join(root, "config"),
  });

  try {
    await writeJson(paths.descriptor, {
      protocolVersion,
      instanceId: server.instanceId,
      pid: process.pid,
      origin: server.origin,
      token: server.token,
      databasePath: paths.database,
    });

    // Standalone `alphacode schedule create` CLI talks to the running server cleanly.
    const cliCreate = await runScheduleCli(
      ["create", "--name", "每日日报", "--schedule", "daily 18:00", "--prompt", "汇总今日提交", "--personal", "--json"],
      { databasePath: paths.database },
    );
    expect(cliCreate.exitCode).toBe(0);
    const parsedCreate = JSON.parse(cliCreate.stdout) as { schedule: PersonalScheduleView };
    expect(parsedCreate.schedule.name).toBe("每日日报");
    expect(parsedCreate.schedule.expression).toBe("daily 18:00");

    const cliList = await runScheduleCli(["list"], { databasePath: paths.database });
    expect(cliList.exitCode).toBe(0);
    expect(cliList.stdout).toContain("每日日报");

    const controller = new AbortController();
    const sseRes = await fetch(`${server.origin}/api/personal/schedules/events`, {
      headers: {
        Authorization: `Bearer ${server.token}`,
        Accept: "text/event-stream",
      },
      signal: controller.signal,
      proxy: false,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body?.getReader();
    expect(reader).toBeTruthy();
    if (!reader) throw new Error("Expected SSE reader");
    const first = await reader.read();
    controller.abort();
    const chunk = new TextDecoder().decode(first.value ?? new Uint8Array());
    expect(chunk).toContain("每日日报");

    const cliDelete = await runScheduleCli(["delete", parsedCreate.schedule.id], { databasePath: paths.database });
    expect(cliDelete.exitCode).toBe(0);
  } finally {
    await server.close();
    if (dirname(resolve(root)) === resolve(tmpdir()) && basename(root).startsWith("alphacode-sched-sse-")) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test("server exposes projects list for schedules after /api/connect", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-server-sched-"));
  const workspace = join(root, "demo-app");
  await mkdir(workspace, { recursive: true });
  const paths = await serverPaths(join(root, "sessions.db"));
  const server = await startServer({
    databasePath: paths.database,
    directory: paths.directory,
    configDirectory: join(root, "config"),
  });

  try {
    const config: AppConfig = {
      workspaceRoot: workspace,
      projectName: "demo-app",
      databasePath: paths.database,
      configDirectory: join(root, "config"),
      modelId: "offline-model",
      baseURL: "https://offline.invalid/v1",
      apiKeyEnv: "UNUSED",
      noAuth: true,
      skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
    };
    const connectRes = await fetch(`${server.origin}/api/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ config }),
      proxy: false,
    });
    expect(connectRes.status).toBe(200);
    const listRes = await fetch(`${server.origin}/api/personal/schedules`, {
      headers: { Authorization: `Bearer ${server.token}` },
      proxy: false,
    });
    const listBody = (await listRes.json()) as { schedules: PersonalScheduleView[]; projects: { id: string; name: string }[] };
    expect(listBody.projects.some(project => project.name === "demo-app")).toBe(true);
  } finally {
    await server.close();
    if (dirname(resolve(root)) === resolve(tmpdir()) && basename(root).startsWith("alphacode-server-sched-")) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});
