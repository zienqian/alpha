import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { PersonalTaskRecord } from "../src/personal/contracts";
import type { DispatchTaskInput, PersonalOrchestrator } from "../src/personal/orchestrator";
import { createPersonalScheduler, type PersonalScheduler } from "../src/personal/scheduler";
import { createPersonalStore } from "../src/personal/store";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(dispatch?: (task: PersonalTaskRecord, scheduler: PersonalScheduler) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "alpha-scheduler-lifecycle-"));
  const databasePath = join(root, "personal.db");
  const store = createPersonalStore(databasePath);
  const now = new Date("2026-12-10T08:00:00.000Z");
  const calls: DispatchTaskInput[] = [];
  const orchestrator: PersonalOrchestrator = {
    listMergeRecoveries() { return []; },
    async reconcileMerge() { throw new Error("No merge in this fixture"); },
    async ready() { /* No startup work. */ },
    async dispatchTask(input) {
      calls.push(input);
      const task = store.createTask({
        id: input.taskId ?? `task-${calls.length}`, shortId: `short-${calls.length}`,
        title: input.title, goal: input.goal, kind: input.kind,
        workspaceRoot: process.cwd(), isolationMode: "shared_readonly", workerSessionId: "worker",
        status: "running", lastActivityAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString(),
      });
      await dispatch?.(task, scheduler);
      return store.getTask(task.id) ?? task;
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
    async close() { /* no worker runtimes in this fixture */ },
  };
  const options = { store, orchestrator, now: () => now, pollIntervalMs: 0,
    resolveProjectName: () => undefined, onChanged: () => undefined };
  const scheduler = createPersonalScheduler(options);
  const schedule = scheduler.create({ name: "Check", prompt: "Inspect", expression: "every 30m" });
  return { store, databasePath, scheduler, schedule, calls, options, async close() {
    await scheduler.close();
    store.close();
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("alpha-scheduler-lifecycle-")) throw new Error("Unsafe fixture cleanup");
    rmSync(root, { recursive: true, force: true });
  } };
}

test("schedule admission is durable before dispatch and concurrent edits survive its completion", async () => {
  const gate = deferred();
  const f = fixture(async () => { await gate.promise; });
  try {
    const run = f.scheduler.runNow(f.schedule.id);
    expect(f.calls[0]?.taskId).toBeTruthy();
    expect(f.scheduler.getView(f.schedule.id)?.lastTaskId).toBe(f.calls[0]?.taskId);
    expect(f.store.getSchedule(f.schedule.id)?.lastRunAt).toBe(f.options.now().toISOString());
    f.scheduler.update(f.schedule.id, { expression: "every 2h", enabled: false });
    gate.resolve();
    expect((await run).ok).toBe(true);
    expect(f.scheduler.getView(f.schedule.id)).toMatchObject({ expression: "every 2h", enabled: false });
    expect(f.scheduler.getView(f.schedule.id)?.nextRunAt).toBeUndefined();
  } finally { gate.resolve(); await f.close(); }
});

test("automatic dispatch failure preserves edits and advances the slot before awaiting", async () => {
  const gate = deferred();
  const f = fixture(async () => { await gate.promise; throw new Error("offline"); });
  try {
    f.store.updateSchedule(f.schedule.id, { nextRunAt: "2026-12-10T07:59:00.000Z" });
    const tick = f.scheduler.tick();
    expect(f.scheduler.getView(f.schedule.id)?.nextRunAt).toBe("2026-12-10T08:30:00.000Z");
    f.scheduler.update(f.schedule.id, { expression: "every 2h", enabled: false });
    gate.resolve();
    expect(await tick).toBe(0);
    expect(f.scheduler.getView(f.schedule.id)).toMatchObject({ expression: "every 2h", enabled: false, lastRunStatus: "failed", running: false });
    expect(f.scheduler.getView(f.schedule.id)?.nextRunAt).toBeUndefined();
  } finally { gate.resolve(); await f.close(); }
});

test("completion before dispatch returns is correlated and NOOP stays silent", async () => {
  let suppressed = false;
  const f = fixture(async (task, scheduler) => {
    const done = { ...task, status: "completed" as const, resultSummary: "[NOOP]" };
    f.store.updateTask(task.id, done);
    suppressed = scheduler.handleTaskEvent({ kind: "completed", task: done, message: "[NOOP]" }).suppressNotice;
  });
  try {
    await f.scheduler.runNow(f.schedule.id);
    expect(suppressed).toBe(true);
    expect(f.scheduler.getView(f.schedule.id)).toMatchObject({ lastRunStatus: "noop", running: false });
    expect(f.scheduler.hasRunningSchedules()).toBe(false);
  } finally { await f.close(); }
});

test("tick rechecks later schedules after an asynchronous dispatch", async () => {
  const gate = deferred();
  const f = fixture(async () => { await gate.promise; });
  try {
    const other = f.scheduler.create({ name: "Other", prompt: "Inspect", expression: "every 30m" });
    for (const item of f.store.listSchedules()) f.store.updateSchedule(item.id, { nextRunAt: "2026-12-10T07:59:00.000Z" });
    const tick = f.scheduler.tick();
    const laterId = f.calls[0]?.title === "Check" ? other.id : f.schedule.id;
    f.scheduler.update(laterId, { enabled: false });
    gate.resolve();
    expect(await tick).toBe(1);
    expect(f.calls).toHaveLength(1);
  } finally { gate.resolve(); await f.close(); }
});

test("restart reconciles running metadata without replaying an admitted slot", async () => {
  const f = fixture();
  try {
    f.store.updateSchedule(f.schedule.id, { nextRunAt: "2026-12-10T07:59:00.000Z" });
    await f.scheduler.tick();
    await f.scheduler.close();
    f.store.recoverInterrupted();
    const restarted = createPersonalScheduler(f.options);
    try {
      expect(restarted.getView(f.schedule.id)).toMatchObject({ lastRunStatus: "failed", running: false });
      expect(await restarted.tick()).toBe(0);
      expect(f.calls).toHaveLength(1);
    } finally { await restarted.close(); }
  } finally { await f.close(); }
});

test.each([
  { summary: "[NOOP]", expected: "noop" },
  { summary: "Build failed", expected: "completed" },
])("restart restores completed worker state ($expected) without emitting notices", async ({ summary, expected }) => {
  const f = fixture();
  try {
    const result = await f.scheduler.runNow(f.schedule.id);
    if (!result.task) throw new Error("Expected dispatched task");
    // Simulate a crash between the worker's commit and delivery of its event.
    f.store.updateTask(result.task.id, { status: "completed", resultSummary: summary });
    await f.scheduler.close();
    const reopenedStore = createPersonalStore(f.databasePath);
    reopenedStore.recoverInterrupted();
    let notices = 0;
    const restarted = createPersonalScheduler({ ...f.options, store: reopenedStore, onSilentNoop: () => { notices++; } });
    try {
      expect(restarted.getView(f.schedule.id)).toMatchObject({ running: false, lastRunStatus: expected });
      expect(await restarted.tick()).toBe(0);
      expect(notices).toBe(0);
    } finally { await restarted.close(); reopenedStore.close(); }
  } finally { await f.close(); }
});

test("restart recovers a legacy claim with no worker without repeating the interrupted run", async () => {
  const f = fixture();
  try {
    await f.scheduler.close();
    f.store.updateSchedule(f.schedule.id, {
      nextRunAt: "2026-12-10T07:59:00.000Z",
      scheduleJson: JSON.stringify({ expression: "every 30m", lastRunStatus: "running", lastTaskId: "missing-worker" }),
    });
    const restarted = createPersonalScheduler(f.options);
    try {
      expect(restarted.getView(f.schedule.id)).toMatchObject({ running: false, lastRunStatus: "failed", nextRunAt: "2026-12-10T08:30:00.000Z" });
      expect(await restarted.tick()).toBe(0);
      expect(f.calls).toHaveLength(0);
    } finally { await restarted.close(); }
  } finally { await f.close(); }
});

test("close drains admitted dispatches and rejects new work", async () => {
  const gate = deferred();
  const f = fixture(async () => { await gate.promise; });
  try {
    const run = f.scheduler.runNow(f.schedule.id);
    let closed = false;
    const close = Promise.resolve(f.scheduler.close()).then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    gate.resolve();
    await run;
    await close;
    expect(await f.scheduler.runNow(f.schedule.id)).toMatchObject({ ok: false, code: "SCHEDULER_UNAVAILABLE" });
    expect(await f.scheduler.tick()).toBe(0);
  } finally { gate.resolve(); await f.close(); }
});

test("reload suspension freezes admission and resumes due work without discarding it", async () => {
  const f = fixture();
  try {
    f.store.updateSchedule(f.schedule.id, { nextRunAt: "2026-12-10T07:59:00.000Z" });
    f.scheduler.setSuspended(true);
    expect(f.scheduler.hasPendingSchedules()).toBe(true);
    expect(f.scheduler.hasRunningSchedules()).toBe(false);
    expect(await f.scheduler.tick()).toBe(0);
    expect(await f.scheduler.runNow(f.schedule.id)).toMatchObject({ ok: false, code: "SCHEDULER_UNAVAILABLE" });
    f.scheduler.setSuspended(false);
    expect(await f.scheduler.tick()).toBe(1);
    expect(f.calls).toHaveLength(1);
  } finally { await f.close(); }
});

test("deleting a schedule during dispatch never recreates it or leaves a run lock", async () => {
  const gate = deferred();
  const f = fixture(async () => { await gate.promise; });
  try {
    const run = f.scheduler.runNow(f.schedule.id);
    f.scheduler.remove(f.schedule.id);
    expect(f.scheduler.hasRunningSchedules()).toBe(true); // Allocation still needs draining.
    gate.resolve();
    expect((await run).ok).toBe(true);
    expect(f.scheduler.getView(f.schedule.id)).toBeUndefined();
    expect(f.scheduler.hasRunningSchedules()).toBe(false);
    expect(f.store.listLinks(f.schedule.id)).toHaveLength(0);
  } finally { gate.resolve(); await f.close(); }
});

test("cancelling a scheduled task clears its running state and allows another run", async () => {
  const f = fixture();
  try {
    const first = await f.scheduler.runNow(f.schedule.id);
    const task = first.task;
    if (!task) throw new Error("Expected dispatched task");
    f.scheduler.handleTaskEvent({ kind: "cancelled", task: { ...task, status: "cancelled" }, message: "Stopped" });
    expect(f.scheduler.getView(f.schedule.id)).toMatchObject({ running: false, lastRunStatus: "failed" });
    expect((await f.scheduler.runNow(f.schedule.id)).ok).toBe(true);
    expect(f.calls).toHaveLength(2);
    // A duplicate terminal event from the prior run cannot settle its successor.
    f.scheduler.handleTaskEvent({ kind: "failed", task, message: "Old run" });
    expect(f.scheduler.getView(f.schedule.id)?.running).toBe(true);
  } finally { await f.close(); }
});

test("restart preserves invalid legacy schedules without dispatching or keeping the server alive", async () => {
  const f = fixture();
  try {
    await f.scheduler.close();
    f.store.updateSchedule(f.schedule.id, {
      scheduleJson: JSON.stringify({ expression: "* * * * *", lastRunStatus: "running", lastTaskId: "missing-worker" }),
      nextRunAt: "2026-12-10T07:59:00.000Z",
    });
    const restarted = createPersonalScheduler(f.options);
    try {
      expect(restarted.getView(f.schedule.id)).toMatchObject({ valid: false, enabled: true, expression: "* * * * *", lastRunStatus: "failed" });
      expect(restarted.getView(f.schedule.id)?.nextRunAt).toBeUndefined();
      expect(restarted.hasPendingSchedules()).toBe(false);
      expect(await restarted.tick()).toBe(0);
      expect(await restarted.runNow(f.schedule.id)).toMatchObject({ ok: false, code: "INVALID_SCHEDULE_EXPRESSION" });
      expect(f.calls).toHaveLength(0);
      expect(() => restarted.update(f.schedule.id, { enabled: true })).toThrow();
      expect(restarted.update(f.schedule.id, { name: "Retained", enabled: false })).toMatchObject({ enabled: false, name: "Retained" });
      const repaired = restarted.update(f.schedule.id, { expression: "*/5 * * * *", enabled: true });
      expect(repaired).toMatchObject({ valid: true, enabled: true });
      expect(repaired?.nextRunAt).toBe("2026-12-10T08:05:00.000Z");
      expect(restarted.hasPendingSchedules()).toBe(true);
    } finally { await restarted.close(); }
  } finally { await f.close(); }
});

test("leap-day schedules keep their next occurrence across create, restart, pause and resume", async () => {
  const f = fixture();
  try {
    const next = new Date(2028, 1, 29, 9).toISOString();
    const leap = f.scheduler.create({ name: "Leap", prompt: "Inspect", expression: "0 9 29 2 *" });
    expect(leap.nextRunAt).toBe(next);
    await f.scheduler.close();
    f.store.deleteSchedule(f.schedule.id);
    f.store.updateSchedule(leap.id, { nextRunAt: null }); // Legacy search window found no date.
    const restarted = createPersonalScheduler(f.options);
    try {
      expect(restarted.getView(leap.id)?.nextRunAt).toBe(next);
      expect(restarted.hasPendingSchedules()).toBe(true);
      expect(await restarted.tick()).toBe(0);
      restarted.update(leap.id, { enabled: false });
      expect(restarted.hasPendingSchedules()).toBe(false);
      expect(restarted.update(leap.id, { enabled: true })?.nextRunAt).toBe(next);
      expect(() => restarted.update(leap.id, { expression: "0 9 31 4 *" })).toThrow();
      expect(restarted.getView(leap.id)?.expression).toBe("0 9 29 2 *");
    } finally { await restarted.close(); }
  } finally { await f.close(); }
});

test("startup repairs malformed timestamps and future calendar slots but preserves due catch-up", async () => {
  const f = fixture();
  try {
    const future = f.scheduler.create({ name: "Future", prompt: "Inspect", expression: "0 9 29 2 *" });
    const due = f.scheduler.create({ name: "Due", prompt: "Inspect", expression: "daily 09:00" });
    await f.scheduler.close();
    f.store.updateSchedule(f.schedule.id, { nextRunAt: "broken-date" });
    f.store.updateSchedule(future.id, { nextRunAt: "2027-02-28T09:00:00.000Z" });
    f.store.updateSchedule(due.id, { nextRunAt: "2026-12-09T01:00:00.000Z" });
    const restarted = createPersonalScheduler(f.options);
    try {
      expect(restarted.getView(f.schedule.id)?.nextRunAt).toBe("2026-12-10T08:30:00.000Z");
      expect(restarted.getView(future.id)?.nextRunAt).toBe(new Date(2028, 1, 29, 9).toISOString());
      expect(restarted.getView(due.id)?.nextRunAt).toBe("2026-12-09T01:00:00.000Z");
      expect(await restarted.tick()).toBe(1);
      expect(f.calls.map(call => call.title)).toEqual(["Due"]);
      expect(await restarted.tick()).toBe(0);
    } finally { await restarted.close(); }
  } finally { await f.close(); }
});
