import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { AppConfig } from "../src/config";
import type { AlfiStateView, PersonalScheduleView, PersonalTaskRecord } from "../src/personal/contracts";
import type { PersonalOrchestrator, WorkerEventNotice } from "../src/personal/orchestrator";
import {
  buildScheduledTaskGoal,
  computeNextRunAt,
  createPersonalScheduler,
  isScheduleNoopResult,
  parseScheduleExpression,
} from "../src/personal/scheduler";
import { createPersonalStore } from "../src/personal/store";
import { startServer } from "../src/server/server";
import { serverPaths } from "../src/server/storage";
import { createClient } from "../src/server/transport";
import { textResponse, toolResponse, waitFor, type RequestBody } from "./helpers";

test("parseScheduleExpression & computeNextRunAt handle intervals, natural cadences, and 5-field cron", () => {
  const every30 = parseScheduleExpression("every 30m");
  expect(every30.ok).toBe(true);
  if (every30.ok && every30.kind === "interval") {
    expect(every30.canonical).toBe("every 30m");
    expect(every30.intervalMinutes).toBe(30);
  }

  expect(parseScheduleExpression("hourly").ok).toBe(true);
  expect(parseScheduleExpression("every 2 hours").ok).toBe(true);
  // Reject intervals below 5-minute safety floor.
  expect(parseScheduleExpression("every 1m").ok).toBe(false);
  expect(parseScheduleExpression("every 0m").ok).toBe(false);
  expect(parseScheduleExpression("daily 25:00").ok).toBe(false);
  expect(parseScheduleExpression("not a schedule").ok).toBe(false);

  // Interval next run.
  const base = new Date(2026, 11, 10, 8, 15, 0, 0); // Thursday 2026-12-10 08:15 local
  const next30 = computeNextRunAt("every 30m", base);
  expect(next30).toBe(new Date(base.getTime() + 30 * 60_000).toISOString());

  // Daily same day vs next day.
  const dailyIso = computeNextRunAt("daily 09:00", base);
  expect(dailyIso).toBeTruthy();
  const dailySameDay = new Date(dailyIso ?? 0);
  expect(dailySameDay.getFullYear()).toBe(2026);
  expect(dailySameDay.getMonth()).toBe(11);
  expect(dailySameDay.getDate()).toBe(10);
  expect(dailySameDay.getHours()).toBe(9);
  expect(dailySameDay.getMinutes()).toBe(0);

  // Weekdays on Friday evening jumps to Monday.
  const fridayEvening = new Date(2026, 11, 11, 18, 0, 0, 0); // Friday
  const weekdayIso = computeNextRunAt("weekdays 09:00", fridayEvening);
  expect(weekdayIso).toBeTruthy();
  const nextWeekday = new Date(weekdayIso ?? 0);
  expect(nextWeekday.getDay()).toBe(1); // Monday
  expect(nextWeekday.getDate()).toBe(14);
  expect(nextWeekday.getHours()).toBe(9);

  // Weekly specific weekday.
  const mondayIso = computeNextRunAt("weekly monday 09:30", base);
  expect(mondayIso).toBeTruthy();
  const nextMonday = new Date(mondayIso ?? 0);
  expect(nextMonday.getDay()).toBe(1);
  expect(nextMonday.getHours()).toBe(9);
  expect(nextMonday.getMinutes()).toBe(30);

  // 5-field cron: weekdays at 09:15.
  const cronWeekday = parseScheduleExpression("15 9 * * 1-5");
  expect(cronWeekday.ok).toBe(true);
  const cronIso = computeNextRunAt("15 9 * * 1-5", fridayEvening);
  expect(cronIso).toBeTruthy();
  const nextCron = new Date(cronIso ?? 0);
  expect(nextCron.getDay()).toBe(1);
  expect(nextCron.getHours()).toBe(9);
  expect(nextCron.getMinutes()).toBe(15);

  // Stepped cron & invalid cron.
  const stepIso = computeNextRunAt("*/15 * * * *", base);
  expect(stepIso).toBeTruthy();
  const nextStep = new Date(stepIso ?? 0);
  expect(nextStep.getHours()).toBe(8);
  expect(nextStep.getMinutes()).toBe(30);
  expect(parseScheduleExpression("60 9 * * *").ok).toBe(false);
  expect(parseScheduleExpression("0 9 * *").ok).toBe(false);
});

test("isScheduleNoopResult & buildScheduledTaskGoal format quiet-archive instructions", () => {
  expect(isScheduleNoopResult("[NOOP]")).toBe(true);
  expect(isScheduleNoopResult("[noop] no new failures")).toBe(true);
  expect(isScheduleNoopResult("NOOP: nothing changed")).toBe(true);
  expect(isScheduleNoopResult("Found 2 failing CI jobs")).toBe(false);
  expect(isScheduleNoopResult(undefined)).toBe(false);

  const goal = buildScheduledTaskGoal({
    id: "s1",
    name: "PR Check",
    prompt: "Check open PRs",
    scheduleJson: JSON.stringify({ expression: "daily 09:00" }),
    autoArchiveNoop: true,
    enabled: true,
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
  });
  expect(goal).toContain("[NOOP]");
  expect(goal).toContain("Check open PRs");
});

test("PersonalScheduler ticks due schedules, prevents overlapping runs, and suppresses NOOP notices", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-scheduler-unit-"));
  const dbPath = join(dir, "personal.db");
  const store = createPersonalStore(dbPath);
  const dispatched: Array<{ title: string; goal: string; kind: string; projectId?: string }> = [];
  let fakeNow = new Date("2026-12-10T08:00:00.000Z");
  let taskSeq = 0;

  const stubOrchestrator: PersonalOrchestrator = {
    listMergeRecoveries() { return []; },
    async reconcileMerge() { throw new Error("No merge in this fixture"); },
    async ready() { /* No startup work. */ },
    async dispatchTask(input) {
      dispatched.push(input);
      taskSeq++;
      const nowIso = fakeNow.toISOString();
      const task: PersonalTaskRecord = {
        id: input.taskId ?? `task-${taskSeq}`,
        shortId: `short${taskSeq}`,
        title: input.title,
        goal: input.goal,
        kind: input.kind,
        projectId: input.projectId,
        workspaceRoot: dir,
        isolationMode: "shared_readonly",
        workerSessionId: `worker-${taskSeq}`,
        status: "running",
        lastActivityAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      return store.createTask(task);
    },
    async steerTask() { return { ok: false }; },
    async routeToTask() { return { ok: false, mode: "rejected" as const }; },
    async cancelTask() { return { ok: false }; },
    async resolveConfirm() { return { ok: false, replyText: "" }; },
    recallObject() { return { found: false }; },
    async getTaskSession() { return undefined; },
    peekTaskSession() { return undefined; },
    getPendingInputCount() { return 0; },
    hasActiveWork() { return false; },
    close() { return Promise.resolve(); },
  };

  try {
    // Pre-seed a legacy enabled schedule without nextRunAt to test startup backfill.
    store.createSchedule({
      id: "legacy-1",
      name: "Legacy Check",
      prompt: "Check build status",
      scheduleJson: JSON.stringify({ expression: "every 30m" }),
      autoArchiveNoop: true,
      enabled: true,
      createdAt: fakeNow.toISOString(),
      updatedAt: fakeNow.toISOString(),
    });

    const silentNoops: string[] = [];
    let changeCount = 0;
    const scheduler = createPersonalScheduler({
      store,
      orchestrator: stubOrchestrator,
      resolveProjectName: id => (id === "proj-1" ? "Alpha" : undefined),
      onChanged: () => { changeCount++; },
      onSilentNoop: schedule => silentNoops.push(schedule.id),
      pollIntervalMs: 0,
      now: () => fakeNow,
    });

    const backfilled = scheduler.getView("legacy-1");
    expect(backfilled?.nextRunAt).toBe("2026-12-10T08:30:00.000Z");

    // Not due yet at 08:20.
    fakeNow = new Date("2026-12-10T08:20:00.000Z");
    expect(await scheduler.tick()).toBe(0);
    expect(dispatched).toHaveLength(0);

    // Due at 08:31 -> dispatches once and advances nextRunAt.
    fakeNow = new Date("2026-12-10T08:31:00.000Z");
    expect(await scheduler.tick()).toBe(1);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.kind).toBe("research");
    expect(scheduler.getView("legacy-1")?.running).toBe(true);
    expect(scheduler.getView("legacy-1")?.nextRunAt).toBe("2026-12-10T09:01:00.000Z");

    // Duplicate manual run while already running is blocked.
    const dup = await scheduler.runNow("legacy-1");
    expect(dup.ok).toBe(false);
    expect(dup.code).toBe("SCHEDULE_ALREADY_RUNNING");

    // Complete with [NOOP] -> suppressed silently.
    const task1 = store.getTask(scheduler.getView("legacy-1")?.lastTaskId ?? "");
    if (!task1) throw new Error("Expected task-1");
    const noopNotice: WorkerEventNotice = {
      kind: "completed",
      task: { ...task1, status: "completed", resultSummary: "[NOOP] All builds green" },
      message: "[NOOP] All builds green",
    };
    const noopOutcome = scheduler.handleTaskEvent(noopNotice);
    expect(noopOutcome).toEqual({ matched: true, suppressNotice: true, scheduleName: "Legacy Check" });
    expect(silentNoops).toEqual(["legacy-1"]);
    expect(scheduler.getView("legacy-1")?.running).toBe(false);
    expect(scheduler.getView("legacy-1")?.lastRunStatus).toBe("noop");

    // Second run with real finding -> surfaced (not suppressed).
    fakeNow = new Date("2026-12-10T09:05:00.000Z");
    expect(await scheduler.tick()).toBe(1);
    const task2 = store.getTask(scheduler.getView("legacy-1")?.lastTaskId ?? "");
    if (!task2) throw new Error("Expected task-2");
    const findingOutcome = scheduler.handleTaskEvent({
      kind: "completed",
      task: { ...task2, status: "completed", resultSummary: "2 tests failed in ci-build" },
      message: "2 tests failed in ci-build",
    });
    expect(findingOutcome).toEqual({ matched: true, suppressNotice: false, scheduleName: "Legacy Check" });
    expect(scheduler.getView("legacy-1")?.lastRunStatus).toBe("completed");
    expect(changeCount).toBeGreaterThan(0);

    // Pausing clears nextRunAt; resuming recomputes it.
    const paused = scheduler.update("legacy-1", { enabled: false });
    expect(paused?.enabled).toBe(false);
    expect(paused?.nextRunAt).toBeUndefined();

    const resumed = scheduler.update("legacy-1", { enabled: true });
    expect(resumed?.enabled).toBe(true);
    expect(resumed?.nextRunAt).toBe("2026-12-10T09:35:00.000Z");

    await scheduler.close();
  } finally {
    store.close();
    if (dirname(resolve(dir)) === resolve(tmpdir()) && basename(dir).startsWith("alphacode-scheduler-unit-")) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test("Personal Schedules HTTP API and manage_schedule tool work end-to-end with silent NOOP and chat reports", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-sched-e2e-"));
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  const paths = await serverPaths(join(root, "sessions.db"));
  const config: AppConfig = {
    workspaceRoot,
    databasePath: paths.database,
    configDirectory: join(root, "config"),
    modelId: "offline-model",
    baseURL: "https://offline.invalid/v1",
    apiKeyEnv: "UNUSED",
    noAuth: true,
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
  };

  let runCallCount = 0;
  const providerFetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as RequestBody;
    if (!body.stream) {
      return Response.json({ choices: [{ message: { content: "Alfi" }, finish_reason: "stop" }] });
    }
    const serialized = JSON.stringify(body.messages ?? []);
    const isRouter = serialized.includes("Super-agent Router");
    const lastUser = [...(body.messages ?? [])].reverse().find(m => m.role === "user");
    const lastUserText = typeof lastUser?.content === "string" ? lastUser.content : "";
    // Alfi router turn asking to create a schedule via manage_schedule tool.
    if (lastUserText.includes("每天早上9点帮我巡检一次")) {
      const hasToolResult = (body.messages ?? []).some(m => m.role === "tool");
      if (!hasToolResult) {
        return toolResponse("run_cli", {
          command: 'alphacode schedule create --name "晨间巡检" --prompt "检查仓库状态" --schedule "daily 09:00"',
        });
      }
      return textResponse("好，已经帮你设好每天早上 9 点的晨间巡检了。");
    }
    // Alfi router turn waking up to summarize a background schedule finding.
    if (isRouter && lastUserText.includes("[后台任务进展汇报")) {
      return textResponse("定时巡检「PR 巡检」刚刚发现 1 个待评审 PR，建议抽空看一下。");
    }
    // Background scheduled worker turns: first run returns [NOOP], second run returns a finding.
    runCallCount++;
    if (runCallCount === 1) {
      return textResponse("[NOOP] 一切正常，没有需要处理的变化。");
    }
    return textResponse("发现 1 个待评审 PR，需要你抽空看一下。");
  };

  const server = await startServer({
    databasePath: paths.database,
    directory: paths.directory,
    configDirectory: config.configDirectory,
    idleMs: 60_000,
    personalProvider: () => ({ fetch: providerFetch as typeof fetch }),
  });

  const nativeClient = createClient(server);
  const browser = createClient({
    origin: server.origin,
    fetch: (url, init) => {
      const headers = new Headers(init.headers);
      headers.set("Origin", server.origin);
      headers.set("Sec-Fetch-Site", "same-origin");
      return fetch(url, { ...init, headers, proxy: false });
    },
  });

  try {
    const connected = await nativeClient.request<{ session: { projectId: string } }>("/api/connect", { config });
    const projectId = connected.session.projectId;

    // 1. Invalid expression returns HTTP 400 INVALID_SCHEDULE_EXPRESSION.
    for (const expression of ["every 1m", "* * * * *", "*/7 * * * *", "0 9 31 4 *"]) {
      const invalidRes = await fetch(`${server.origin}/api/personal/schedules`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: server.origin,
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ name: "Bad", prompt: "Check", expression }),
        proxy: false,
      });
      expect(invalidRes.status).toBe(400);
      expect(((await invalidRes.json()) as { code: string }).code).toBe("INVALID_SCHEDULE_EXPRESSION");
    }

    const leap = await browser.request<{ schedule: PersonalScheduleView }>("/api/personal/schedules", {
      name: "Leap day", prompt: "Check", expression: "0 9 29 2 *",
    });
    expect(leap.schedule.valid).toBe(true);
    const nextLeap = new Date(leap.schedule.nextRunAt ?? "");
    expect(nextLeap.getMonth()).toBe(1);
    expect(nextLeap.getDate()).toBe(29);
    expect(nextLeap.getHours()).toBe(9);
    expect(nextLeap.getTime()).toBeGreaterThan(Date.now());
    const invalidPatch = await fetch(`${server.origin}/api/personal/schedules/${leap.schedule.id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ expression: "0 9 30 2 *" }), proxy: false,
    });
    expect(invalidPatch.status).toBe(400);
    const afterInvalidPatch = await browser.request<{ schedules: PersonalScheduleView[] }>("/api/personal/schedules");
    expect(afterInvalidPatch.schedules.find(s => s.id === leap.schedule.id)?.expression).toBe("0 9 29 2 *");

    // Legacy records remain editable, but neither resume nor manual run bypasses validation.
    const legacyStore = createPersonalStore(`${paths.database}.personal.db`);
    try {
      legacyStore.updateSchedule(leap.schedule.id, { scheduleJson: JSON.stringify({ expression: "* * * * *" }) });
    } finally { legacyStore.close(); }
    for (const action of ["run", "resume"]) {
      const invalidLegacy = await fetch(`${server.origin}/api/personal/schedules/${leap.schedule.id}${action === "run" ? "/run" : ""}`, {
        method: action === "run" ? "POST" : "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.token}` },
        body: JSON.stringify(action === "run" ? {} : { enabled: true }), proxy: false,
      });
      expect(invalidLegacy.status).toBe(400);
      expect((await invalidLegacy.json() as { code: string }).code).toBe("INVALID_SCHEDULE_EXPRESSION");
    }
    const repairedLegacy = await fetch(`${server.origin}/api/personal/schedules/${leap.schedule.id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ expression: "0 9 29 2 *", enabled: true }), proxy: false,
    });
    expect(repairedLegacy.status).toBe(200);
    expect((await repairedLegacy.json() as { schedule: PersonalScheduleView }).schedule.valid).toBe(true);

    // 2. Create schedule via POST /api/personal/schedules.
    const created = await browser.request<{ schedule: PersonalScheduleView }>("/api/personal/schedules", {
      name: "PR 巡检",
      prompt: "检查打开的 PR",
      expression: "weekdays 09:00",
      projectId,
      autoArchiveNoop: true,
    });
    expect(created.schedule.name).toBe("PR 巡检");
    expect(created.schedule.expression).toBe("weekdays 09:00");
    expect(created.schedule.valid).toBe(true);
    expect(created.schedule.nextRunAt).toBeTruthy();

    // 3. GET /api/personal/schedules lists schedule and registered projects.
    const listed = await browser.request<{ schedules: PersonalScheduleView[]; projects: Array<{ id: string; name: string }> }>(
      "/api/personal/schedules",
    );
    expect(listed.schedules.some(s => s.id === created.schedule.id)).toBe(true);
    expect(listed.projects.some(p => p.id === projectId)).toBe(true);

    // 4. First manual run returns [NOOP] -> silently archived, no chat bubble added.
    const beforeState = await browser.request<AlfiStateView>("/api/personal/alfi");
    expect(beforeState.schedules.some(s => s.id === created.schedule.id)).toBe(true);
    const initialMsgCount = beforeState.messages.length;

    await browser.request(`/api/personal/schedules/${encodeURIComponent(created.schedule.id)}/run`, {});
    await waitFor(async () => {
      const s = await browser.request<{ schedules: PersonalScheduleView[] }>("/api/personal/schedules");
      const target = s.schedules.find(item => item.id === created.schedule.id);
      return Boolean(target && !target.running && target.lastRunStatus === "noop");
    }, 10_000);

    const afterNoopState = await browser.request<AlfiStateView>("/api/personal/alfi");
    expect(afterNoopState.messages.length).toBe(initialMsgCount);

    // 5. Second manual run returns actionable finding -> posted into Alfi chat stream.
    await browser.request(`/api/personal/schedules/${encodeURIComponent(created.schedule.id)}/run`, {});
    await waitFor(async () => {
      const s = await browser.request<AlfiStateView>("/api/personal/alfi");
      return s.messages.some(m => m.text.includes("发现 1 个待评审 PR"));
    }, 10_000);
    const afterFinding = await browser.request<AlfiStateView>("/api/personal/alfi");
    expect(afterFinding.messages.some(m => m.text.includes("PR 巡检"))).toBe(true);

    // 6. PATCH pause & DELETE schedule.
    const patchRes = await fetch(`${server.origin}/api/personal/schedules/${encodeURIComponent(created.schedule.id)}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Origin: server.origin,
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ enabled: false }),
      proxy: false,
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { schedule: PersonalScheduleView };
    expect(patched.schedule.enabled).toBe(false);

    const delRes = await fetch(`${server.origin}/api/personal/schedules/${encodeURIComponent(created.schedule.id)}`, {
      method: "DELETE",
      headers: {
        Origin: server.origin,
        "Sec-Fetch-Site": "same-origin",
      },
      proxy: false,
    });
    expect(delRes.status).toBe(200);

    // 7. Alfi manage_schedule tool creates a valid schedule with nextRunAt.
    await browser.request("/api/personal/alfi/messages", { input: "每天早上9点帮我巡检一次" });
    await waitFor(async () => {
      const s = await browser.request<{ schedules: PersonalScheduleView[] }>("/api/personal/schedules");
      return Boolean(s.schedules.find(item => item.name === "晨间巡检" && item.nextRunAt));
    }, 10_000);
  } finally {
    await server.close();
    if (dirname(resolve(root)) === resolve(tmpdir()) && basename(root).startsWith("alphacode-sched-e2e-")) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test("enabled schedules survive client disconnect, run on the timer, allow reload, and release idle shutdown when paused", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-sched-idle-"));
  const paths = await serverPaths(join(root, "sessions.db"));
  let calls = 0;
  let idled = false;
  const server = await startServer({
    databasePath: paths.database, directory: paths.directory, configDirectory: join(root, "config"),
    idleMs: 500, onIdle: () => { idled = true; },
    personalProvider: () => ({ fetch: async () => { calls++; return textResponse("[NOOP]"); } }),
  });
  const store = createPersonalStore(`${paths.database}.personal.db`);
  const client = createClient(server);
  try {
    const config: AppConfig = {
      workspaceRoot: root, databasePath: paths.database, configDirectory: join(root, "config"),
      modelId: "offline-model", baseURL: "https://offline.invalid/v1", apiKeyEnv: "UNUSED", noAuth: true,
      skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
    };
    await client.request("/api/connect", { config });
    const { schedule } = await client.request<{ schedule: PersonalScheduleView }>("/api/personal/schedules", {
      name: "Disconnected patrol", prompt: "Check quietly", expression: "every 30m",
    });
    expect(server.canReload()).toBe(true);
    expect(await server.prepareReload()).toBeDefined();
    server.resume();
    store.updateSchedule(schedule.id, { nextRunAt: new Date(Date.now() - 1000).toISOString() });
    // Observe SQLite directly: polling HTTP would reset lastActivity and mask the bug.
    await waitFor(() => {
      const record = store.getSchedule(schedule.id);
      return idled || (record ? JSON.parse(record.scheduleJson).lastRunStatus === "noop" : false);
    }, 35_000);
    expect(idled).toBe(false);
    expect(calls).toBeGreaterThan(0);
    expect(server.canReload()).toBe(true);
    const paused = await fetch(`${server.origin}/api/personal/schedules/${schedule.id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ enabled: false }), proxy: false,
    });
    expect(paused.status).toBe(200);
    await waitFor(() => idled, 5000);
  } finally {
    await server.close();
    store.close();
    if (dirname(resolve(root)) === resolve(tmpdir()) && basename(root).startsWith("alphacode-sched-idle-")) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}, 45_000);
