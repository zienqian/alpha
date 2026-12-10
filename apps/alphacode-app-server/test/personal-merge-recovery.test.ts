import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createPersonalService } from "../src/personal/router";
import { createPersonalOrchestrator } from "../src/personal/orchestrator";
import { createPersonalStore } from "../src/personal/store";
import { allocateTaskWorkspace, runGit } from "../src/personal/worktree";
import { createRegistry } from "../src/server/storage";
import { createPersonalRoutes } from "../src/server/personal";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "alpha-merge-recovery-"));
  const workspaceRoot = join(root, "repo");
  await mkdir(workspaceRoot);
  await writeFile(join(workspaceRoot, "base.txt"), "base\n");
  for (const args of [["init", "-b", "main"], ["config", "core.autocrlf", "false"], ["config", "user.name", "Test"],
    ["config", "user.email", "test@local"], ["add", "."], ["commit", "-m", "initial"]]) {
    expect((await runGit(workspaceRoot, args)).exitCode).toBe(0);
  }
  const databasePath = join(root, "sessions.db");
  const store = createPersonalStore(`${databasePath}.personal.db`);
  const allocation = await allocateTaskWorkspace({ kind: "coding", workspaceRoot, shortId: "crash001", worktreeBaseDir: join(root, "worktrees") });
  if (!allocation.worktreePath || !allocation.worktreeBranch) throw new Error("Expected isolated worktree");
  await writeFile(join(allocation.worktreePath, "output.txt"), "important output\n");
  const now = new Date().toISOString();
  const task = store.createTask({ id: "crash-task", shortId: "crash001", title: "Recover merge", goal: "Recover merge", kind: "coding",
    workspaceRoot, ...allocation, workerSessionId: "worker", status: "waiting_confirm", createdAt: now, updatedAt: now, lastActivityAt: now,
    pendingConfirm: { id: "merge-confirm", taskId: "crash-task", kind: "merge_worktree", prompt: "Merge?", createdAt: now,
      options: [{ id: "merge", label: "Merge" }, { id: "keep", label: "Keep" }] },
  });
  store.close();
  const registry = await createRegistry(databasePath, root);
  registry.configs.set("project", { workspaceRoot, databasePath, configDirectory: join(root, "config"), modelId: "offline",
    baseURL: "https://offline.invalid/v1", apiKeyEnv: "UNUSED", noAuth: true,
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] } });
  const services: ReturnType<typeof createPersonalService>[] = [];
  return { root, workspaceRoot, databasePath, task, allocation,
    service() {
      const service = createPersonalService({ instanceId: "crash-test", databasePath, directory: root,
        configDirectory: join(root, "config"), registry, onChanged() { /* No UI. */ } });
      services.push(service);
      return service;
    },
    async crash(stage: "task-write" | "prepared" | "git-committed" | "merged" = "task-write") {
      const script = join(root, "crash.ts");
      const moduleUrl = (relative: string) => JSON.stringify(new URL(relative, import.meta.url).href);
      await writeFile(script, `
        import { createPersonalStore } from ${moduleUrl("../src/personal/store.ts")};
        import { createPersonalOrchestrator } from ${moduleUrl("../src/personal/orchestrator.ts")};
        const store = createPersonalStore(${JSON.stringify(`${databasePath}.personal.db`)});
        const save = store.saveMergeJournal.bind(store);
        store.saveMergeJournal = (id, checkpoint) => {
          if (${JSON.stringify(stage)} === "git-committed" && checkpoint.phase === "merged") process.exit(86);
          save(id, checkpoint);
          if (checkpoint.phase === ${JSON.stringify(stage)}) process.exit(86);
        };
        const update = store.updateTask.bind(store);
        store.updateTask = (id, patch) => {
          if (patch.status === "completed") process.exit(86);
          return update(id, patch);
        };
        const orchestrator = createPersonalOrchestrator({ store, databasePath: ${JSON.stringify(databasePath)},
          worktreeBaseDir: ${JSON.stringify(join(root, "worktrees"))}, registry: {},
          resolveBaseConfig: async () => { throw new Error("No worker"); } });
        const result = await orchestrator.resolveConfirm("crash-task", "merge-confirm", "merge");
        throw new Error(JSON.stringify(result));
      `);
      const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect({ code, stderr }).toEqual({ code: 86, stderr: "" });
    },
    async close() {
      for (const service of services) await service.close();
      await registry.close();
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("alpha-merge-recovery-")) throw new Error("Unsafe cleanup");
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test("restart reconciles a merge after the child dies between worktree cleanup and task persistence", async () => {
  const f = await fixture();
  try {
    await f.crash();
    expect(existsSync(f.allocation.worktreePath ?? "")).toBe(false);
    expect(await readFile(join(f.workspaceRoot, "output.txt"), "utf8")).toBe("important output\n");
    const head = (await runGit(f.workspaceRoot, ["rev-parse", "HEAD"])).stdout;
    // Reconciliation must not be limited to the first page of recent tasks.
    const store = createPersonalStore(`${f.databasePath}.personal.db`);
    for (let i = 0; i < 55; i++) store.createTask({ ...f.task, id: `other-${i}`, shortId: `other-${i}`, status: "completed",
      pendingConfirm: undefined, updatedAt: "2099-01-01T00:00:00.000Z" });
    store.close();
    const service = f.service();
    await service.getState();
    expect(service.store.getTask(f.task.id)?.status).toBe("completed");
    expect(service.store.getTask(f.task.id)?.pendingConfirm).toBeUndefined();
    expect(service.store.getTask(f.task.id)?.worktreePath).toBeUndefined();
    expect(service.store.listMergeJournals()).toHaveLength(0);
    expect((await runGit(f.workspaceRoot, ["rev-parse", "HEAD"])).stdout).toBe(head);
    await service.close();
    const second = f.service();
    await second.getState();
    expect(second.store.getTask(f.task.id)?.status).toBe("completed");
  } finally { await f.close(); }
}, 30_000);

test("immediate service shutdown drains startup reconciliation before closing SQLite", async () => {
  const f = await fixture();
  try {
    await f.crash("git-committed");
    const service = f.service();
    const closing = service.close();
    expect(service.hasActiveWork()).toBe(true);
    await closing;
    const store = createPersonalStore(`${f.databasePath}.personal.db`);
    expect(store.getTask(f.task.id)?.status).toBe("completed");
    expect(store.listMergeJournals()).toHaveLength(0);
    store.close();
  } finally { await f.close(); }
}, 30_000);

for (const phase of ["prepared", "merged", "cleaned"] as const) {
  test(`journal write failure at ${phase} cannot trigger unsafe retry or cancellation`, async () => {
    const f = await fixture();
    const store = createPersonalStore(`${f.databasePath}.personal.db`);
    const registry = await createRegistry(join(f.root, "isolated.db"), f.root);
    const orchestrator = createPersonalOrchestrator({ databasePath: f.databasePath, worktreeBaseDir: join(f.root, "worktrees"), store, registry,
      resolveBaseConfig: async () => { throw new Error("No worker"); } });
    const save = store.saveMergeJournal.bind(store);
    store.saveMergeJournal = (taskId, checkpoint) => {
      if (checkpoint.phase === phase) throw new Error("INJECTED_STORAGE_FAILURE");
      save(taskId, checkpoint);
    };
    try {
      const result = await orchestrator.resolveConfirm(f.task.id, "merge-confirm", "merge");
      expect(result.ok).toBe(false);
      expect(result.replyText).toContain("INJECTED_STORAGE_FAILURE");
      expect(existsSync(join(f.workspaceRoot, "output.txt"))).toBe(phase !== "prepared");
      expect(existsSync(f.allocation.worktreePath ?? "")).toBe(phase !== "cleaned");
      if (phase !== "prepared") {
        expect((await orchestrator.cancelTask(f.task.id)).ok).toBe(false);
        expect((await orchestrator.resolveConfirm(f.task.id, "merge-confirm", "keep")).ok).toBe(false);
        expect((await orchestrator.resolveConfirm(f.task.id, "merge-confirm", "merge")).ok).toBe(false);
        expect(store.listMergeJournals()).toHaveLength(1);
      } else {
        expect(store.listMergeJournals()).toHaveLength(0);
        store.saveMergeJournal = save;
        expect((await orchestrator.resolveConfirm(f.task.id, "merge-confirm", "merge")).ok).toBe(true);
      }
    } finally {
      await orchestrator.close();
      store.close();
      await registry.close();
      await f.close();
    }
  }, 30_000);
}

for (const stage of ["git-committed", "merged"] as const) {
  test(`restart recovers ${stage} without replaying Git or deleting retained work`, async () => {
    const f = await fixture();
    try {
      await f.crash(stage);
      expect(existsSync(f.allocation.worktreePath ?? "")).toBe(true);
      // A later checkout must not redirect reconciliation to the wrong branch.
      expect((await runGit(f.workspaceRoot, ["checkout", "-b", "unrelated", f.allocation.baseCommit ?? ""])).exitCode).toBe(0);
      await writeFile(join(f.workspaceRoot, "user.txt"), "user edits\n");
      const before = await runGit(f.workspaceRoot, ["status", "--porcelain"]);
      const service = f.service();
      expect(service.hasActiveWork()).toBe(true);
      await service.getState();
      expect(service.store.getTask(f.task.id)).toMatchObject({ status: "completed", worktreeBranch: f.allocation.worktreeBranch });
      expect(service.store.getTask(f.task.id)?.resultSummary).toContain("清理可能未完成");
      expect(service.store.listMergeJournals()).toHaveLength(0);
      expect(existsSync(f.allocation.worktreePath ?? "")).toBe(true);
      expect((await runGit(f.workspaceRoot, ["status", "--porcelain"])).stdout).toBe(before.stdout);
      expect((await runGit(f.workspaceRoot, ["symbolic-ref", "--short", "HEAD"])).stdout.trim()).toBe("unrelated");
    } finally { await f.close(); }
  }, 30_000);
}

test("prepared intent with no merge can be explicitly retried after startup", async () => {
  const f = await fixture();
  try {
    await f.crash("prepared");
    expect(existsSync(join(f.workspaceRoot, "output.txt"))).toBe(false);
    const service = f.service();
    await service.getState();
    expect(service.store.getTask(f.task.id)?.status).toBe("waiting_confirm");
    expect(service.store.listMergeJournals()).toHaveLength(0);
    await service.confirm(f.task.id, "merge-confirm", "merge");
    expect(service.store.getTask(f.task.id)?.status).toBe("completed");
    expect(await readFile(join(f.workspaceRoot, "output.txt"), "utf8")).toBe("important output\n");
  } finally { await f.close(); }
}, 30_000);

for (const change of ["target-moved", "merge-in-progress", "missing-repo"] as const) {
  test(`uncertain recovery preserves resources and blocks confirmation (${change})`, async () => {
    const f = await fixture();
    try {
      await f.crash("prepared");
      if (change === "target-moved") {
        await writeFile(join(f.workspaceRoot, "user.txt"), "user commit\n");
        expect((await runGit(f.workspaceRoot, ["add", "user.txt"])).exitCode).toBe(0);
        expect((await runGit(f.workspaceRoot, ["commit", "-m", "user"])).exitCode).toBe(0);
      } else if (change === "merge-in-progress") {
        const source = await runGit(f.workspaceRoot, ["rev-parse", f.allocation.worktreeBranch ?? ""]);
        await writeFile(join(f.workspaceRoot, ".git", "MERGE_HEAD"), source.stdout);
      } else {
        // Keep the real repository intact; simulate an unavailable volume using
        // a journal referring to an absent path in this fixture.
        const store = createPersonalStore(`${f.databasePath}.personal.db`);
        const journal = store.listMergeJournals()[0];
        if (!journal) throw new Error("Expected intent");
        store.saveMergeJournal(f.task.id, { ...journal.checkpoint, repoRoot: join(f.root, "offline") });
        store.close();
      }
      const service = f.service();
      await service.getState();
      expect(service.store.getTask(f.task.id)?.status).toBe("interrupted");
      expect(service.store.getTask(f.task.id)?.resultSummary).toContain("MERGE_RECOVERY_REQUIRED");
      expect(service.store.listMergeJournals()).toHaveLength(1);
      await service.confirm(f.task.id, "merge-confirm", "merge");
      expect(service.store.getTask(f.task.id)?.status).toBe("interrupted");
      expect(existsSync(f.allocation.worktreePath ?? "")).toBe(true);
      if (change === "merge-in-progress") expect(existsSync(join(f.workspaceRoot, ".git", "MERGE_HEAD"))).toBe(true);
    } finally { await f.close(); }
  }, 30_000);
}

test("schedule recovery waits for merge reconciliation before choosing its last outcome", async () => {
  const f = await fixture();
  try {
    await f.crash("git-committed");
    const store = createPersonalStore(`${f.databasePath}.personal.db`);
    const now = new Date().toISOString();
    store.createSchedule({ id: "schedule", name: "Recovered schedule", prompt: "Work", enabled: false, autoArchiveNoop: false,
      scheduleJson: JSON.stringify({ expression: "every 1h", lastTaskId: f.task.id, lastRunStatus: "running" }), createdAt: now, updatedAt: now });
    store.close();
    const service = f.service();
    await service.getState();
    expect(JSON.parse(service.store.getSchedule("schedule")?.scheduleJson ?? "{}").lastRunStatus).toBe("completed");
    await service.close();
  } finally { await f.close(); }
}, 30_000);

test("a retained intent is reconciled again after manual repair, including its previously failed schedule", async () => {
  const f = await fixture();
  try {
    await f.crash("prepared");
    expect((await runGit(f.workspaceRoot, ["commit", "--allow-empty", "-m", "user advanced target"])).exitCode).toBe(0);
    const store = createPersonalStore(`${f.databasePath}.personal.db`);
    const now = new Date().toISOString();
    store.createSchedule({ id: "schedule", name: "Recovered schedule", prompt: "Work", enabled: false, autoArchiveNoop: false,
      scheduleJson: JSON.stringify({ expression: "every 1h", lastTaskId: f.task.id, lastRunStatus: "running" }), createdAt: now, updatedAt: now });
    store.close();
    const first = f.service();
    await first.getState();
    expect(first.store.getTask(f.task.id)?.status).toBe("interrupted");
    expect(JSON.parse(first.store.getSchedule("schedule")?.scheduleJson ?? "{}").lastRunStatus).toBe("failed");
    await first.close();
    expect((await runGit(f.workspaceRoot, ["merge", "--no-ff", "--no-edit", f.allocation.worktreeBranch ?? ""])).exitCode).toBe(0);
    const second = f.service();
    await second.getState();
    expect(second.store.getTask(f.task.id)?.status).toBe("completed");
    expect(JSON.parse(second.store.getSchedule("schedule")?.scheduleJson ?? "{}").lastRunStatus).toBe("completed");
    expect(second.store.listMergeJournals()).toHaveLength(0);
    expect(existsSync(f.allocation.worktreePath ?? "")).toBe(true);
  } finally { await f.close(); }
}, 30_000);

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing fixture value");
  return value;
}

test("live recheck exposes old evidence, preserves uncertain Git state, and settles without a restart", async () => {
  const f = await fixture();
  try {
    await f.crash("prepared");
    expect((await runGit(f.workspaceRoot, ["commit", "--allow-empty", "-m", "user advanced target"])).exitCode).toBe(0);
    const service = f.service();
    await service.getState();
    const journal = required(service.store.listMergeJournals()[0]);
    for (let i = 0; i < 25; i++) service.store.createTask({ ...f.task, id: `recent-${i}`, shortId: `recent-${i}`,
      status: "completed", pendingConfirm: undefined, updatedAt: "2099-01-01T00:00:00.000Z" });
    const evidence = service.peekState().mergeRecoveries;
    expect(evidence).toHaveLength(1);
    expect(evidence?.[0]).toMatchObject({ taskId: f.task.id, ...journal.checkpoint, worktreePath: f.allocation.worktreePath, busy: false });
    const before = (await runGit(f.workspaceRoot, ["rev-parse", "HEAD"])).stdout;
    const first = service.reconcileMerge(f.task.id);
    expect(service.reconcileMerge(f.task.id)).toBe(first);
    expect(service.hasActiveWork()).toBe(true);
    expect(service.peekState().mergeRecoveries?.[0]?.busy).toBe(true);
    expect((await first).outcome).toBe("unresolved");
    expect(service.store.listMergeJournals()).toEqual([journal]);
    expect((await runGit(f.workspaceRoot, ["rev-parse", "HEAD"])).stdout).toBe(before);
    expect(existsSync(required(f.allocation.worktreePath))).toBe(true);
    expect(service.peekState().messages.filter(message => message.text?.includes("合并重新对账"))).toHaveLength(1);
    expect((await runGit(f.workspaceRoot, ["merge", "--no-ff", "--no-edit", journal.checkpoint.sourceHead])).exitCode).toBe(0);
    await writeFile(join(f.workspaceRoot, "user-untracked.txt"), "keep user work");
    const mergedHead = (await runGit(f.workspaceRoot, ["rev-parse", "HEAD"])).stdout;
    const now = new Date().toISOString();
    for (const [id, lastTaskId] of [["matching", f.task.id], ["newer", "another-task"]] as const) {
      service.store.createSchedule({ id, name: id, prompt: "work", enabled: false, autoArchiveNoop: false,
        scheduleJson: JSON.stringify({ expression: "every 1h", lastTaskId, lastRunStatus: "failed" }), createdAt: now, updatedAt: now });
    }
    const result = await service.reconcileMerge(f.task.id);
    expect(result.outcome).toBe("completed");
    expect(result.state.mergeRecoveries).toEqual([]);
    expect(result.state.messages.at(-1)?.text).toContain(f.allocation.worktreePath);
    expect(service.store.getTask(f.task.id)?.status).toBe("completed");
    expect(JSON.parse(required(service.store.getSchedule("matching")).scheduleJson).lastRunStatus).toBe("completed");
    expect(JSON.parse(required(service.store.getSchedule("newer")).scheduleJson).lastRunStatus).toBe("failed");
    expect(await readFile(join(f.workspaceRoot, "user-untracked.txt"), "utf8")).toBe("keep user work");
    expect((await runGit(f.workspaceRoot, ["rev-parse", "HEAD"])).stdout).toBe(mergedHead);
    expect(existsSync(required(f.allocation.worktreePath))).toBe(true);
    expect((await service.reconcileMerge(f.task.id)).outcome).toBe("unchanged");
  } finally { await f.close(); }
}, 30_000);

test("live recheck restores confirmation after manual repair and only touches the selected journal", async () => {
  const f = await fixture();
  try {
    await f.crash("prepared");
    const marker = join(f.workspaceRoot, ".git", "MERGE_HEAD");
    await writeFile(marker, "operation owned by user");
    const service = f.service();
    await service.getState();
    expect((await service.reconcileMerge(f.task.id)).outcome).toBe("unresolved");
    expect(await readFile(marker, "utf8")).toBe("operation owned by user");
    const checkpoint = required(service.store.listMergeJournals()[0]).checkpoint;
    const now = new Date().toISOString();
    service.store.createSchedule({ id: "retry-schedule", name: "Retry", prompt: "work", enabled: false, autoArchiveNoop: false,
      scheduleJson: JSON.stringify({ expression: "every 1h", lastTaskId: f.task.id, lastRunStatus: "failed" }), createdAt: now, updatedAt: now });
    service.store.createTask({ ...f.task, id: "untouched", shortId: "untouched", status: "interrupted" });
    service.store.saveMergeJournal("untouched", checkpoint);
    // Simulate the user completing their own repair. The recheck must never do this.
    await rm(marker);
    const result = await service.reconcileMerge(f.task.id);
    expect(result.outcome).toBe("retry");
    expect(service.store.getTask(f.task.id)?.status).toBe("waiting_confirm");
    expect(service.store.listMergeJournals().map(item => item.taskId)).toEqual(["untouched"]);
    expect(existsSync(join(f.workspaceRoot, "output.txt"))).toBe(false);
    await service.confirm(f.task.id, "merge-confirm", "keep");
    expect(service.store.getTask(f.task.id)?.status).toBe("completed");
    expect(JSON.parse(required(service.store.getSchedule("retry-schedule")).scheduleJson).lastRunStatus).toBe("completed");
    expect(existsSync(required(f.allocation.worktreePath))).toBe(true);
  } finally { await f.close(); }
}, 30_000);

test("reconciliation owns the task against confirmation and cancellation and drains on close", async () => {
  const f = await fixture();
  const store = createPersonalStore(`${f.databasePath}.personal.db`);
  const registry = await createRegistry(join(f.root, "isolated.db"), f.root);
  const orchestrator = createPersonalOrchestrator({ store, registry, databasePath: f.databasePath,
    worktreeBaseDir: join(f.root, "worktrees"), resolveBaseConfig: async () => { throw new Error("No worker"); } });
  try {
    await f.crash("git-committed");
    const check = orchestrator.reconcileMerge(f.task.id);
    expect(orchestrator.reconcileMerge(f.task.id)).toBe(check);
    expect((await orchestrator.cancelTask(f.task.id)).ok).toBe(false);
    expect((await orchestrator.resolveConfirm(f.task.id, "merge-confirm", "keep")).ok).toBe(false);
    const closing = orchestrator.close();
    expect(orchestrator.hasActiveWork()).toBe(true);
    await expect(orchestrator.reconcileMerge(f.task.id)).rejects.toMatchObject({ code: "PERSONAL_SERVICE_CLOSED" });
    await closing;
    expect((await check).status).toBe("completed");
    expect(store.listMergeJournals()).toEqual([]);
  } finally {
    await orchestrator.close(); store.close(); await registry.close(); await f.close();
  }
}, 30_000);

test("service close drains a live recheck and its persisted timeline before SQLite closes", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    await f.crash("git-committed");
    const pending = service.reconcileMerge(f.task.id);
    const closing = service.close();
    expect(service.hasActiveWork()).toBe(true);
    await closing;
    expect((await pending).outcome).toBe("completed");
    const store = createPersonalStore(`${f.databasePath}.personal.db`);
    try {
      expect(store.getTask(f.task.id)?.status).toBe("completed");
      expect(store.getMeta("timeline_v1")).toContain("合并重新对账");
    } finally { store.close(); }
  } finally { await f.close(); }
}, 30_000);

test("recheck cannot settle a journal while the owning merge is still running", async () => {
  const f = await fixture();
  const store = createPersonalStore(`${f.databasePath}.personal.db`);
  const registry = await createRegistry(join(f.root, "isolated.db"), f.root);
  let release = () => { /* Replaced below. */ };
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = () => { /* Replaced below. */ };
  const merging = new Promise<void>(resolve => { entered = resolve; });
  const orchestrator = createPersonalOrchestrator({ store, registry, databasePath: f.databasePath,
    worktreeBaseDir: join(f.root, "worktrees"), resolveBaseConfig: async () => { throw new Error("No worker"); },
    mergeWorktree: async input => {
      input.checkpoint?.({ phase: "merged", repoRoot: f.workspaceRoot, targetRef: "refs/heads/main", targetHead: "a".repeat(40), sourceHead: "b".repeat(40) });
      entered();
      await gate;
      return { ok: true };
    },
  });
  try {
    const merge = orchestrator.resolveConfirm(f.task.id, "merge-confirm", "merge");
    await merging;
    expect(orchestrator.listMergeRecoveries()[0]?.busy).toBe(true);
    await expect(orchestrator.reconcileMerge(f.task.id)).rejects.toMatchObject({ status: 409, code: "TASK_BUSY" });
    expect(store.listMergeJournals()).toHaveLength(1);
    expect(store.getTask(f.task.id)?.status).toBe("waiting_confirm");
    release();
    expect((await merge).ok).toBe(true);
  } finally {
    release(); await orchestrator.close(); store.close(); await registry.close(); await f.close();
  }
}, 30_000);

test("recovery HTTP route validates requests and tolerates already reconciled tasks", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    const route = createPersonalRoutes({ service, stream: () => new Response() });
    const url = new URL("http://localhost/api/personal/alfi/merge-recovery");
    await expect(route(new Request(url), url)).rejects.toMatchObject({ status: 405 });
    for (const body of [{}, { taskId: 42 }, { taskId: "x".repeat(101) }]) {
      await expect(route(new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), url)).rejects.toMatchObject({ status: 400 });
    }
    await expect(route(new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ taskId: "missing" }) }), url)).rejects.toMatchObject({ status: 404 });
    const response = await route(new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ taskId: f.task.id }) }), url);
    expect(response.status).toBe(200);
    expect((await response.json()).outcome).toBe("unchanged");
    expect(service.store.getTask(f.task.id)?.status).toBe("waiting_confirm");
  } finally { await f.close(); }
}, 30_000);
