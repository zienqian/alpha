import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { executeAlfiTaskCli } from "../src/alfi-cli";
import type { ChatRuntime, RequestApproval } from "../src/chat/contracts";
import type { AppConfig } from "../src/config";
import { createPersonalOrchestrator, type WorkerEventNotice } from "../src/personal/orchestrator";
import { createPersonalScheduler } from "../src/personal/scheduler";
import { createPersonalStore } from "../src/personal/store";
import { runGit } from "../src/personal/worktree";
import { createRegistry } from "../src/server/storage";
import { textResponse, toolResponse, waitFor, type RequestBody } from "./helpers";

function deferred() {
  let finish = () => { /* Assigned synchronously by the Promise constructor. */ };
  const promise = new Promise<void>(resolve => { finish = resolve; });
  return { promise, resolve: finish };
}

function controlledRuntime() {
  const sent = deferred();
  const cancelled = deferred();
  const finishSend = deferred();
  const closing = deferred();
  const finishClose = deferred();
  let sends = 0;
  const runtime: ChatRuntime = {
    sessionTitle: "worker", modelId: "offline", workspaceRoot: "", sessionId: "worker",
    permissionMode: "full", messages: [], unsaved: false, blocked: false,
    async setPermissionMode() { /* Unused by the orchestrator. */ },
    subscribe: () => () => { /* This controlled runtime has no event source. */ },
    async send() { sends++; sent.resolve(); await finishSend.promise; return { status: "completed" }; },
    cancel() { cancelled.resolve(); },
    async close() { closing.resolve(); await finishClose.promise; },
  };
  return {
    runtime, sent, cancelled, finishSend, closing, finishClose,
    get sends() { return sends; },
    release() { finishSend.resolve(); finishClose.resolve(); },
  };
}

type OrchestratorOptions = Parameters<typeof createPersonalOrchestrator>[0];

async function fixture(overrides: Partial<OrchestratorOptions> = {}, git = false) {
  const root = await mkdtemp(join(tmpdir(), "alpha-worker-lifecycle-"));
  const databasePath = join(root, "sessions.db");
  const store = createPersonalStore(join(root, "personal.db"));
  const registry = await createRegistry(databasePath, root);
  const config: AppConfig = {
    workspaceRoot: root, databasePath, configDirectory: join(root, "config"),
    modelId: "offline", baseURL: "https://offline.invalid/v1", apiKeyEnv: "UNUSED", noAuth: true,
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
  };
  if (git) {
    await writeFile(join(root, "README.md"), "# Fixture\n");
    for (const args of [["init"], ["add", "README.md"], ["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "init"]]) {
      expect((await runGit(root, args)).exitCode).toBe(0);
    }
  }
  const events: WorkerEventNotice[] = [];
  const orchestrator = createPersonalOrchestrator({
    databasePath, registry, store, worktreeBaseDir: join(root, "worktrees"),
    resolveBaseConfig: async () => ({ projectId: "project", config }),
    onEvent: event => events.push(event), ...overrides,
  });
  let dispatchSeq = 0;
  return {
    root, store, config, events, orchestrator,
    dispatch: () => {
      const n = ++dispatchSeq;
      return orchestrator.dispatchTask({ title: `Work ${n}`, goal: `Check lifecycle ${n}`, kind: git ? "coding" : "research" });
    },
    async close() {
      await orchestrator.close();
      store.close();
      await registry.close();
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("alpha-worker-lifecycle-")) throw new Error("Unsafe cleanup");
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test("cancel during runtime initialization never sends work and waits for runtime disposal", async () => {
  const creating = deferred();
  const initialized = deferred();
  const worker = controlledRuntime();
  const f = await fixture({ createWorkerRuntime: async () => { creating.resolve(); await initialized.promise; return worker.runtime; } });
  try {
    const task = await f.dispatch();
    await creating.promise;
    let settled = false;
    const cancel = f.orchestrator.cancelTask(task.id).then(result => { settled = true; return result; });
    await Bun.sleep(10);
    expect(settled).toBe(false);
    expect(f.events).toHaveLength(0);
    initialized.resolve();
    await worker.closing.promise;
    expect(worker.sends).toBe(0);
    expect(f.orchestrator.hasActiveWork()).toBe(true);
    worker.finishClose.resolve();
    expect(await cancel).toEqual({ ok: true, status: "cancelled" });
    expect(f.events.map(event => event.kind)).toEqual(["cancelled"]);
  } finally { initialized.resolve(); worker.release(); await f.close(); }
});

test("cancellation preserves a live worktree until send and close drain, and settles once", async () => {
  const worker = controlledRuntime();
  const f = await fixture({ createWorkerRuntime: async () => worker.runtime }, true);
  const cancellations: Promise<unknown>[] = [];
  try {
    const task = await f.dispatch();
    if (!task.worktreePath) throw new Error("Expected isolated worktree");
    await worker.sent.promise;
    const first = f.orchestrator.cancelTask(task.id);
    const second = f.orchestrator.cancelTask(task.id);
    cancellations.push(first, second);
    await worker.cancelled.promise;
    await Bun.sleep(30);
    expect(existsSync(task.worktreePath)).toBe(true);
    expect(f.store.getTask(task.id)?.status).toBe("running");
    expect(f.events).toHaveLength(0);
    worker.finishSend.resolve();
    await worker.closing.promise;
    expect(existsSync(task.worktreePath)).toBe(true);
    expect(f.orchestrator.hasActiveWork()).toBe(true);
    worker.finishClose.resolve();
    await Promise.all([first, second]);
    expect(existsSync(task.worktreePath)).toBe(false);
    expect(f.store.getTask(task.id)).toMatchObject({ status: "cancelled" });
    expect(f.events.map(event => event.kind)).toEqual(["cancelled"]);
  } finally { worker.release(); await Promise.allSettled(cancellations); await f.close(); }
});

test("a worker closing its resources retains its concurrency slot and completion event", async () => {
  const worker = controlledRuntime();
  const successor = controlledRuntime();
  let creations = 0;
  const f = await fixture({ maxConcurrentWorkers: 1, createWorkerRuntime: async () => (++creations === 1 ? worker : successor).runtime });
  try {
    const first = await f.dispatch();
    await worker.sent.promise;
    worker.finishSend.resolve();
    await worker.closing.promise;
    const second = await f.dispatch();
    expect(f.store.getTask(first.id)?.status).toBe("running");
    expect(second.status).toBe("queued");
    expect(creations).toBe(1);
    expect(f.events).toHaveLength(0);
    worker.finishClose.resolve();
    await successor.sent.promise;
    expect(f.events.map(event => event.kind)).toEqual(["completed"]);
  } finally { worker.release(); successor.release(); await f.close(); }
});

test("watchdog retains schedule ownership until the stalled runtime actually closes", async () => {
  const worker = controlledRuntime();
  const f = await fixture({
    createWorkerRuntime: async () => worker.runtime, stallTimeoutMs: 10, watchdogIntervalMs: 5,
    onEvent: notice => scheduler.handleTaskEvent(notice),
  });
  const scheduler = createPersonalScheduler({ store: f.store, orchestrator: f.orchestrator, resolveProjectName: () => undefined, onChanged() { /* No UI in this fixture. */ }, pollIntervalMs: 60_000 });
  try {
    const schedule = scheduler.create({ name: "Check", prompt: "Check", expression: "every 30m" });
    const result = await scheduler.runNow(schedule.id);
    if (!result.task) throw new Error("Expected worker");
    await worker.sent.promise;
    await worker.cancelled.promise;
    expect(scheduler.getView(schedule.id)?.running).toBe(true);
    expect((await scheduler.runNow(schedule.id)).ok).toBe(false);
    worker.finishSend.resolve();
    await worker.closing.promise;
    expect(scheduler.getView(schedule.id)?.running).toBe(true);
    worker.finishClose.resolve();
    await waitFor(() => !f.orchestrator.hasActiveWork());
    expect(scheduler.getView(schedule.id)).toMatchObject({ running: false, lastRunStatus: "failed" });
    expect(f.store.getTask(result.task.id)?.status).toBe("failed");
  } finally { worker.release(); await scheduler.close(); await f.close(); }
});

test("close interrupts running and queued work, rejects admission, and is awaitable repeatedly", async () => {
  const worker = controlledRuntime();
  const f = await fixture({ maxConcurrentWorkers: 1, createWorkerRuntime: async () => worker.runtime });
  try {
    const running = await f.dispatch();
    await worker.sent.promise;
    const queued = await f.dispatch();
    let closed = false;
    const first = f.orchestrator.close();
    const second = f.orchestrator.close().then(() => { closed = true; });
    await worker.cancelled.promise;
    await expect(f.dispatch()).rejects.toThrow("ORCHESTRATOR_CLOSED");
    expect(closed).toBe(false);
    worker.release();
    await Promise.all([first, second]);
    expect(f.store.getTask(running.id)?.status).toBe("interrupted");
    expect(f.store.getTask(queued.id)?.status).toBe("interrupted");
    expect(worker.sends).toBe(1);
    expect(f.orchestrator.hasActiveWork()).toBe(false);
  } finally { worker.release(); await f.close(); }
});

test("close drains admitted configuration resolution without creating late tasks", async () => {
  const resolving = deferred();
  const resolved = deferred();
  const f = await fixture({ resolveBaseConfig: async () => { resolving.resolve(); await resolved.promise; return { projectId: "project", config: f.config }; } });
  try {
    const dispatch = f.dispatch().catch((error: unknown) => error);
    await resolving.promise;
    expect(f.orchestrator.hasActiveWork()).toBe(true);
    let closed = false;
    const close = f.orchestrator.close().then(() => { closed = true; });
    await Bun.sleep(10);
    expect(closed).toBe(false);
    resolved.resolve();
    expect(await dispatch).toMatchObject({ message: "ORCHESTRATOR_CLOSED" });
    await close;
    expect(f.store.listTasks()).toHaveLength(0);
    expect(f.orchestrator.hasActiveWork()).toBe(false);
  } finally { resolved.resolve(); await f.close(); }
});

test("cancelling a settled task is idempotent and preserves completed results", async () => {
  const worker = controlledRuntime();
  const f = await fixture({ createWorkerRuntime: async () => worker.runtime });
  try {
    const task = await f.dispatch();
    worker.release();
    await waitFor(() => !f.orchestrator.hasActiveWork());
    expect(await f.orchestrator.cancelTask(task.id)).toEqual({ ok: false, status: "completed" });
    expect(f.store.getTask(task.id)?.status).toBe("completed");
    expect(f.events.map(event => event.kind)).toEqual(["completed"]);
  } finally { worker.release(); await f.close(); }
});

test("close drains an admitted git allocation and removes its unowned worktree and branch", async () => {
  const f = await fixture({}, true);
  try {
    const dispatch = f.dispatch().catch((error: unknown) => error);
    // Let configuration resolve and allocation enter its first filesystem await.
    await Promise.resolve();
    const close = f.orchestrator.close();
    expect(await dispatch).toMatchObject({ message: "ORCHESTRATOR_CLOSED" });
    await close;
    expect(f.store.listTasks()).toHaveLength(0);
    const worktrees = await runGit(f.root, ["worktree", "list", "--porcelain"]);
    expect(worktrees.exitCode).toBe(0);
    expect(worktrees.stdout.match(/^worktree /gm)).toHaveLength(1);
    const branches = await runGit(f.root, ["branch", "--list", "alphacode/alfi/*"]);
    expect(branches.exitCode).toBe(0);
    expect(branches.stdout.trim()).toBe("");
  } finally { await f.close(); }
});

test("cancelling while resolving worker configuration never creates a runtime", async () => {
  const resolving = deferred();
  const resolved = deferred();
  let resolutions = 0;
  let creations = 0;
  const worker = controlledRuntime();
  const f = await fixture({
    resolveBaseConfig: async () => {
      if (++resolutions === 2) { resolving.resolve(); await resolved.promise; }
      return { projectId: "project", config: f.config };
    },
    createWorkerRuntime: async () => { creations++; return worker.runtime; },
  });
  try {
    const task = await f.dispatch();
    await resolving.promise;
    const cancel = f.orchestrator.cancelTask(task.id);
    resolved.resolve();
    expect(await cancel).toEqual({ ok: true, status: "cancelled" });
    expect(creations).toBe(0);
  } finally { resolved.resolve(); worker.release(); await f.close(); }
});

test("cancelling queued work never starts it or interrupts the active task", async () => {
  const worker = controlledRuntime();
  let creations = 0;
  const f = await fixture({ maxConcurrentWorkers: 1, createWorkerRuntime: async () => { creations++; return worker.runtime; } });
  try {
    const running = await f.dispatch();
    await worker.sent.promise;
    const queued = await f.dispatch();
    expect(await f.orchestrator.cancelTask(queued.id)).toEqual({ ok: true, status: "cancelled" });
    expect(await f.orchestrator.cancelTask(queued.id)).toEqual({ ok: true, status: "cancelled" });
    expect(f.store.getTask(running.id)?.status).toBe("running");
    worker.release();
    await waitFor(() => !f.orchestrator.hasActiveWork());
    expect(creations).toBe(1);
    expect(f.events.map(event => event.kind)).toEqual(["cancelled", "completed"]);
  } finally { worker.release(); await f.close(); }
});

test.each(["failed", "limited", "cancelled"] as const)("runtime result %s is not announced as a successful task", async status => {
  const worker = controlledRuntime();
  worker.runtime.send = async () => ({ status });
  const f = await fixture({ createWorkerRuntime: async () => worker.runtime });
  try {
    const task = await f.dispatch();
    worker.release();
    await waitFor(() => !f.orchestrator.hasActiveWork());
    expect(f.store.getTask(task.id)).toMatchObject({ status: "failed", resultSummary: `WORKER_${status.toUpperCase()}` });
    expect(f.events.map(event => event.kind)).toEqual(["failed"]);
  } finally { worker.release(); await f.close(); }
});

test("failed runtime disposal preserves the worktree and reports a failure", async () => {
  const worker = controlledRuntime();
  worker.runtime.close = async () => { throw new Error("PERSIST_FAILED"); };
  const f = await fixture({ createWorkerRuntime: async () => worker.runtime }, true);
  try {
    const task = await f.dispatch();
    await worker.sent.promise;
    const cancel = f.orchestrator.cancelTask(task.id);
    worker.finishSend.resolve();
    expect(await cancel).toEqual({ ok: false, status: "failed" });
    expect(f.store.getTask(task.id)).toMatchObject({ status: "failed", resultSummary: "PERSIST_FAILED", worktreePath: task.worktreePath });
    expect(existsSync(task.worktreePath ?? "")).toBe(true);
    expect(f.events.map(event => event.kind)).toEqual(["failed"]);
  } finally { worker.release(); await f.close(); }
});

test("cancellation from an approval notification cannot strand the worker or allow the command", async () => {
  const worker = controlledRuntime();
  const signal = new AbortController().signal;
  let approve: RequestApproval | undefined;
  let allowed: boolean | undefined;
  let cancellation: Promise<unknown> | undefined;
  worker.runtime.send = async () => {
    if (!approve) throw new Error("Expected approval callback");
    allowed = await approve({ name: "run_command", preview: { type: "command", shell: "shell", cwd: ".", command: "git push origin main" } }, signal);
    return { status: "completed" };
  };
  const f = await fixture({
    createWorkerRuntime: async (_config, options) => { approve = options?.approve; return worker.runtime; },
    onEvent: notice => {
      f.events.push(notice);
      if (notice.kind === "waiting_confirm") cancellation = f.orchestrator.cancelTask(notice.task.id);
    },
  });
  try {
    const task = await f.dispatch();
    worker.release();
    await waitFor(() => !f.orchestrator.hasActiveWork());
    await cancellation;
    expect(allowed).toBe(false);
    expect(f.store.getTask(task.id)?.status).toBe("cancelled");
    expect(f.store.getTask(task.id)?.pendingConfirm).toBeUndefined();
    expect(f.events.map(event => event.kind)).toEqual(["waiting_confirm", "cancelled"]);
  } finally { worker.release(); await f.close(); }
});

test("real worker cancellation drains a running shell process before returning", async () => {
  let calls = 0;
  const f = await fixture({ providerOverride: () => ({ fetch: async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as RequestBody;
    if (!body.stream) return Response.json({ choices: [{ message: { content: "Worker" }, finish_reason: "stop" }] });
    return ++calls === 1 ? toolResponse("run_command", { command: "bun lifecycle-worker.cjs" }) : textResponse("Done");
  } }) });
  let pid: number | undefined;
  try {
    await writeFile(join(f.root, "lifecycle-worker.cjs"), "require('node:fs').writeFileSync('worker.pid', String(process.pid)); setInterval(() => {}, 1000);\n");
    const task = await f.orchestrator.dispatchTask({ title: "Process cancellation", goal: "Run the fixture command", kind: "personal_doc" });
    const pidFile = join(f.root, "worker.pid");
    await waitFor(() => existsSync(pidFile));
    const childPid = Number(await readFile(pidFile, "utf8"));
    pid = childPid;
    expect(Number.isSafeInteger(childPid) && childPid > 0).toBe(true);
    process.kill(childPid, 0);
    expect(await f.orchestrator.cancelTask(task.id)).toEqual({ ok: true, status: "cancelled" });
    expect(() => process.kill(childPid, 0)).toThrow();
    expect(f.events.map(event => event.kind)).toEqual(["cancelled"]);
    expect(calls).toBe(1);
  } finally {
    await f.close();
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch { /* The cancellation already terminated it. */ } }
  }
}, 15_000);

test("routing follow-ups into a queued task coalesces them into a single initial batch turn", async () => {
  const first = controlledRuntime();
  const second = controlledRuntime();
  const secondPrompts: string[] = [];
  second.runtime.send = async input => {
    secondPrompts.push(input);
    return { status: "completed" };
  };
  let created = 0;
  const f = await fixture({
    maxConcurrentWorkers: 1,
    createWorkerRuntime: async () => (++created === 1 ? first.runtime : second.runtime),
  });
  try {
    await f.dispatch();
    await first.sent.promise;

    const queued = await f.orchestrator.dispatchTask({
      title: "Queued batch target",
      goal: "Initial goal",
      kind: "personal_doc",
    });
    const r1 = await f.orchestrator.routeToTask(queued.id, "Extra requirement A");
    const r2 = await f.orchestrator.routeToTask(queued.id, "Extra requirement B");
    expect(r1.ok).toBe(true);
    expect(r1.mode).toBe("batched_queued");
    expect(r2.ok).toBe(true);
    expect(r2.mode).toBe("batched_queued");
    expect(f.orchestrator.getPendingInputCount(queued.id)).toBe(2);

    first.release();
    second.release();
    await waitFor(() => !f.orchestrator.hasActiveWork());

    expect(secondPrompts).toHaveLength(1);
    expect(secondPrompts[0]).toContain("Initial goal");
    expect(secondPrompts[0]).toContain("Extra requirement A");
    expect(secondPrompts[0]).toContain("Extra requirement B");
    expect(secondPrompts[0]).toContain("连续收到 3 条同一任务的指令");
  } finally {
    first.release();
    second.release();
    await f.close();
  }
});

test("reserved urgent slot prevents low-priority background patrols from starving interactive tasks", async () => {
  const workers = [controlledRuntime(), controlledRuntime(), controlledRuntime(), controlledRuntime()];
  const startedTitles: string[] = [];
  let idx = 0;
  const f = await fixture({
    maxConcurrentWorkers: 3,
    reservedUrgentSlots: 1,
    createWorkerRuntime: async () => {
      const handle = workers[idx++];
      if (!handle) throw new Error("Unexpected extra worker");
      return handle.runtime;
    },
  });
  try {
    // Dispatch 3 background tasks: only 2 may occupy the non-reserved slots; the 3rd stays queued.
    const bg1 = await f.orchestrator.dispatchTask({ title: "bg-1", goal: "patrol 1", kind: "research", priority: "background" });
    const bg2 = await f.orchestrator.dispatchTask({ title: "bg-2", goal: "patrol 2", kind: "research", priority: "background" });
    const bg3 = await f.orchestrator.dispatchTask({ title: "bg-3", goal: "patrol 3", kind: "research", priority: "background" });

    await workers[0]?.sent.promise;
    await workers[1]?.sent.promise;
    expect(f.store.getTask(bg1.id)?.status).toBe("running");
    expect(f.store.getTask(bg2.id)?.status).toBe("running");
    expect(f.store.getTask(bg3.id)?.status).toBe("queued");

    // Interactive user task immediately claims the reserved 3rd slot without waiting for background tasks.
    const interactive = await f.orchestrator.dispatchTask({ title: "user-urgent", goal: "fix bug now", kind: "research", priority: "urgent" });
    await workers[2]?.sent.promise;
    expect(f.store.getTask(interactive.id)?.status).toBe("running");
    expect(f.store.getTask(bg3.id)?.status).toBe("queued");

    // Releasing interactive frees the reserved slot — bg3 still waits until a non-reserved slot opens.
    workers[2]?.release();
    await waitFor(() => f.store.getTask(interactive.id)?.status === "completed");
    expect(f.store.getTask(bg3.id)?.status).toBe("queued");

    // Releasing bg1 opens a non-reserved slot, so bg3 starts now.
    workers[0]?.release();
    await workers[3]?.sent.promise;
    expect(f.store.getTask(bg3.id)?.status).toBe("running");

    workers[1]?.release();
    workers[3]?.release();
    await waitFor(() => !f.orchestrator.hasActiveWork());
    startedTitles.push(...f.events.map(e => e.task.title));
    expect(startedTitles).toContain("user-urgent");
    expect(startedTitles).toContain("bg-3");
  } finally {
    for (const w of workers) w.release();
    await f.close();
  }
});

test("priority queue dequeues urgent before normal before background", async () => {
  const blocker = controlledRuntime();
  const executionOrder: string[] = [];
  let created = 0;
  const f = await fixture({
    maxConcurrentWorkers: 1,
    createWorkerRuntime: async () => {
      if (++created === 1) return blocker.runtime;
      const w = controlledRuntime();
      w.runtime.send = async input => {
        executionOrder.push(input);
        return { status: "completed" };
      };
      w.release();
      return w.runtime;
    },
  });
  try {
    await f.dispatch();
    await blocker.sent.promise;

    await f.orchestrator.dispatchTask({ title: "bg", goal: "GOAL_BG", kind: "personal_doc", priority: "background" });
    await f.orchestrator.dispatchTask({ title: "norm1", goal: "GOAL_NORMAL_1", kind: "personal_doc", priority: "normal" });
    await f.orchestrator.dispatchTask({ title: "urg", goal: "GOAL_URGENT", kind: "personal_doc", priority: "urgent" });
    await f.orchestrator.dispatchTask({ title: "norm2", goal: "GOAL_NORMAL_2", kind: "personal_doc", priority: "normal" });

    blocker.release();
    await waitFor(() => !f.orchestrator.hasActiveWork());

    expect(executionOrder.map(text => text.match(/GOAL_[A-Z0-9_]+/)?.[0])).toEqual([
      "GOAL_URGENT",
      "GOAL_NORMAL_1",
      "GOAL_NORMAL_2",
      "GOAL_BG",
    ]);
  } finally {
    blocker.release();
    await f.close();
  }
});

test("duplicate active dispatch coalesces follow-ups, skips identical duplicate prompts, and respects forceNew and explicit taskId", async () => {
  const firstTurnDone = deferred();
  const firstTurnStarted = deferred();
  const workerPrompts: string[] = [];
  let runtimeCount = 0;

  const f = await fixture({
    maxConcurrentWorkers: 4,
    createWorkerRuntime: async () => {
      runtimeCount++;
      const thisIdx = runtimeCount;
      const runtime: ChatRuntime = {
        sessionTitle: `worker-${thisIdx}`, modelId: "offline", workspaceRoot: "", sessionId: `worker-${thisIdx}`,
        permissionMode: "full", messages: [], unsaved: false, blocked: false,
        async setPermissionMode() { /* noop */ },
        subscribe: () => () => { /* noop */ },
        async send(input) {
          workerPrompts.push(input);
          if (thisIdx === 1 && workerPrompts.length === 1) {
            firstTurnStarted.resolve();
            await firstTurnDone.promise;
          }
          return { status: "completed" };
        },
        cancel() { /* noop */ },
        async close() { /* noop */ },
      };
      return runtime;
    },
  });

  try {
    const t1 = await f.orchestrator.dispatchTask({
      title: "排查登录接口 500",
      goal: "检查 login.ts 的 token 校验逻辑",
      kind: "research",
    });
    await firstTurnStarted.promise;

    // 1. Exact duplicate goal while active: reuses same task without queuing a redundant prompt turn.
    const dupExact = await f.orchestrator.dispatchTask({
      title: "  排查登录接口   500 ",
      goal: "检查 login.ts 的   token 校验逻辑",
      kind: "research",
    });
    expect(dupExact.id).toBe(t1.id);
    expect(dupExact.workerSessionId).toBe(t1.workerSessionId);
    expect(f.orchestrator.getPendingInputCount(t1.id)).toBe(0);

    // 2. Same title with a new follow-up goal (Router forgot --task, even without --kind): auto-batches into the running worker.
    const dupFollowUp = await f.orchestrator.dispatchTask({
      title: "排查登录接口 500",
      goal: "顺便检查 refresh token 过期处理",
    });
    expect(dupFollowUp.id).toBe(t1.id);
    expect(dupFollowUp.workerSessionId).toBe(t1.workerSessionId);
    expect(f.orchestrator.getPendingInputCount(t1.id)).toBe(1);

    // 3. Explicit forceNew bypasses deduplication and creates a separate parallel worker.
    const parallel = await f.orchestrator.dispatchTask({
      title: "排查登录接口 500",
      goal: "独立对照组检查",
      kind: "research",
      forceNew: true,
    });
    expect(parallel.id).not.toBe(t1.id);

    // 4. Explicit caller-owned taskId (e.g. scheduler runs) is never deduplicated.
    const scheduled = await f.orchestrator.dispatchTask({
      taskId: "sched-explicit-id",
      title: "排查登录接口 500",
      goal: "定时巡检检查",
      kind: "research",
    });
    expect(scheduled.id).toBe("sched-explicit-id");

    firstTurnDone.resolve();
    await waitFor(() => !f.orchestrator.hasActiveWork());

    // Worker 1 received the initial goal + the batched follow-up, NOT the identical duplicate.
    const t1Prompts = workerPrompts.filter(p => p.includes("login.ts") || p.includes("refresh token"));
    expect(t1Prompts).toHaveLength(2);
    expect(t1Prompts[1]).toContain("顺便检查 refresh token 过期处理");
    expect(runtimeCount).toBe(3);
  } finally {
    firstTurnDone.resolve();
    await f.close();
  }
});

test("alfi task CLI surfaces deduplicated flag on auto-batch and honors --force-new", async () => {
  const blocker = controlledRuntime();
  const f = await fixture({
    maxConcurrentWorkers: 1,
    createWorkerRuntime: async () => blocker.runtime,
  });

  const makeCtx = () => ({
    listProjects: () => ({ projects: [] }),
    hasRegisteredProject: () => false,
    dispatchTask: (input: Parameters<typeof f.orchestrator.dispatchTask>[0]) => f.orchestrator.dispatchTask(input),
    routeToTask: (taskId: string, instruction: string) => f.orchestrator.routeToTask(taskId, instruction),
    listTasks: () => f.store.listTasks({ limit: 20 }).map(t => ({
      id: t.id,
      title: t.title,
      kind: t.kind,
      status: t.status,
      outputRef: t.outputRef,
      resultSummary: t.resultSummary,
    })),
    steerTask: (taskId: string, instruction: string) => f.orchestrator.steerTask(taskId, instruction),
    cancelTask: (taskId: string) => f.orchestrator.cancelTask(taskId),
    recallObject: (id: string) => f.orchestrator.recallObject(id),
    listPendingConfirms: () => [],
    resolvePendingConfirm: async () => ({ ok: true }),
  });

  try {
    const first = await executeAlfiTaskCli(
      ["dispatch", "--title", "调研性能", "--goal", "统计首页耗时"],
      makeCtx(),
    );
    expect(first.exitCode).toBe(0);
    const firstJson = JSON.parse(first.stdout) as { ok: boolean; taskId: string; deduplicated?: boolean };
    expect(firstJson.ok).toBe(true);
    expect(firstJson.deduplicated).toBeUndefined();
    await blocker.sent.promise;

    // Duplicate title without --task or --force-new auto-batches and sets deduplicated: true.
    const second = await executeAlfiTaskCli(
      ["dispatch", "--title", "调研性能", "--goal", "补充看下字体加载耗时", "--kind", "research"],
      makeCtx(),
    );
    expect(second.exitCode).toBe(0);
    const secondJson = JSON.parse(second.stdout) as { ok: boolean; taskId: string; deduplicated?: boolean };
    expect(secondJson.ok).toBe(true);
    expect(secondJson.taskId).toBe(firstJson.taskId);
    expect(secondJson.deduplicated).toBe(true);

    // Passing --force-new creates a distinct task ID.
    const forced = await executeAlfiTaskCli(
      ["dispatch", "--title", "调研性能", "--goal", "另开一份对比基线", "--kind", "research", "--force-new"],
      makeCtx(),
    );
    expect(forced.exitCode).toBe(0);
    const forcedJson = JSON.parse(forced.stdout) as { ok: boolean; taskId: string; deduplicated?: boolean };
    expect(forcedJson.ok).toBe(true);
    expect(forcedJson.taskId).not.toBe(firstJson.taskId);
    expect(forcedJson.deduplicated).toBeUndefined();
  } finally {
    blocker.release();
    await f.close();
  }
});

test("personal worker uses unified DSH-style workspace allocation, aligns runtime capabilities, and auto-cleans unmodified worktrees", async () => {
  const worker = controlledRuntime();
  const capturedPrompts: string[] = [];
  worker.runtime.send = async input => {
    capturedPrompts.push(input);
    return { status: "completed" };
  };
  let capturedRuntimeOptions: Record<string, unknown> | undefined;
  let capturedConfig: Record<string, unknown> | undefined;
  const fakeUploads = { save: async () => { throw new Error("unused"); } } as unknown as NonNullable<Parameters<typeof createPersonalOrchestrator>[0]["uploads"]>;
  const fakeBrowser: NonNullable<Parameters<typeof createPersonalOrchestrator>[0]["browser"]> = {
    ensureSessionEnv: async () => ({ ALPHACODE_BROWSER: "1" }),
    notifyCommand: () => undefined,
  };
  const fakeSchedules = {
    scheduler: {} as never,
    projectId: "project",
    listProjects: () => [],
    resolveProject: () => undefined,
  };
  const f = await fixture({
    uploads: fakeUploads,
    browser: fakeBrowser,
    resolveSchedules: () => fakeSchedules,
    createWorkerRuntime: async (config, opts) => {
      capturedConfig = config as unknown as Record<string, unknown>;
      capturedRuntimeOptions = opts as unknown as Record<string, unknown>;
      return worker.runtime;
    },
  }, true);
  try {
    // Even without kind (or with legacy kind: "research"), a git repo gets an isolated git_worktree,
    // preserves parent projectRoot for trust alignment, and auto-cleans when no files were changed.
    const task = await f.orchestrator.dispatchTask({ title: "公开资料核验", goal: "拉取公开接口验证", kind: "research" });
    worker.release();
    await waitFor(() => !f.orchestrator.hasActiveWork());
    expect(task.isolationMode).toBe("git_worktree");
    expect(capturedRuntimeOptions?.uploads).toBe(fakeUploads);
    expect(capturedRuntimeOptions?.browser).toBe(fakeBrowser);
    expect(capturedRuntimeOptions?.schedules).toBe(fakeSchedules);
    expect(capturedConfig?.workspaceRoot).toBe(task.worktreePath);
    expect(capturedConfig?.projectRoot).toBe(task.workspaceRoot);
    expect(capturedPrompts[0]).toContain("后台独立 Worker");
    expect(capturedPrompts[0]).not.toContain("不要修改任何文件或执行写命令");
    const settled = f.store.getTask(task.id);
    expect(settled?.status).toBe("completed");
    expect(settled?.worktreePath).toBeUndefined();

    // Non-git workspace runs directly in personal_workspace without needing --kind.
    const plainWorker = controlledRuntime();
    const plainPrompts: string[] = [];
    plainWorker.runtime.send = async input => {
      plainPrompts.push(input);
      return { status: "completed" };
    };
    capturedConfig = undefined;
    const f2 = await fixture({
      createWorkerRuntime: async config => {
        capturedConfig = config as unknown as Record<string, unknown>;
        return plainWorker.runtime;
      },
    }, false);
    try {
      const plainTask = await f2.orchestrator.dispatchTask({ title: "通用整理", goal: "整理今天的会议要点" });
      plainWorker.release();
      await waitFor(() => !f2.orchestrator.hasActiveWork());
      expect(plainTask.isolationMode).toBe("personal_workspace");
      expect(capturedConfig?.workspaceRoot).toBe(plainTask.workspaceRoot);
      expect(capturedConfig?.projectRoot).toBe(plainTask.workspaceRoot);
      expect(plainPrompts[0]).toContain("后台独立 Worker");
    } finally {
      plainWorker.release();
      await f2.close();
    }
  } finally {
    worker.release();
    await f.close();
  }
});
