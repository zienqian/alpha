import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createPersonalOrchestrator } from "../src/personal/orchestrator";
import { createPersonalService } from "../src/personal/router";
import { createPersonalStore } from "../src/personal/store";
import { allocateTaskWorkspace, cleanupTaskWorktree, mergeTaskWorktree, runGit } from "../src/personal/worktree";
import { createRegistry } from "../src/server/storage";
import { waitFor } from "./helpers";

function deferred() {
  let finish = () => { /* Assigned by the Promise constructor. */ };
  const promise = new Promise<void>(resolve => { finish = resolve; });
  return { promise, resolve: finish };
}

async function fixture(mergeWorktree?: typeof mergeTaskWorktree) {
  const root = await mkdtemp(join(tmpdir(), "alpha-confirm-"));
  const workspaceRoot = join(root, "repo");
  await mkdir(workspaceRoot);
  await writeFile(join(workspaceRoot, "base.txt"), "base\n");
  for (const args of [["init"], ["config", "core.autocrlf", "false"], ["config", "user.name", "Test"], ["config", "user.email", "test@local"], ["add", "base.txt"], ["commit", "-m", "init"]]) {
    expect((await runGit(workspaceRoot, args)).exitCode).toBe(0);
  }
  const databasePath = join(root, "sessions.db");
  const store = createPersonalStore(`${databasePath}.personal.db`);
  const registry = await createRegistry(databasePath, root);
  registry.configs.set("project", { workspaceRoot, databasePath, configDirectory: join(root, "config"), modelId: "offline",
    baseURL: "https://offline.invalid/v1", apiKeyEnv: "UNUSED", noAuth: true,
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] } });
  const orchestrator = createPersonalOrchestrator({
    databasePath, store, registry, worktreeBaseDir: join(root, "worktrees"), mergeWorktree,
    resolveBaseConfig: async () => { throw new Error("No worker expected"); },
  });
  async function task(shortId = "task0001", targetRoot = workspaceRoot) {
    const allocation = await allocateTaskWorkspace({ kind: "coding", workspaceRoot, shortId, worktreeBaseDir: join(root, "worktrees") });
    if (!allocation.worktreePath || !allocation.worktreeBranch) throw new Error("Expected worktree");
    await writeFile(join(allocation.worktreePath, `${shortId}.txt`), "worker output\n");
    const now = new Date().toISOString();
    const record = store.createTask({
      id: shortId, shortId, title: "Merge work", goal: "Merge work", kind: "coding", workspaceRoot: targetRoot,
      ...allocation, workerSessionId: shortId, status: "waiting_confirm", createdAt: now, updatedAt: now, lastActivityAt: now,
      pendingConfirm: { id: `confirm-${shortId}`, taskId: shortId, kind: "merge_worktree", prompt: "Merge?", createdAt: now,
        options: [{ id: "merge", label: "Merge" }, { id: "keep", label: "Keep" }] },
    });
    return { ...record, worktreePath: allocation.worktreePath, worktreeBranch: allocation.worktreeBranch, confirmId: `confirm-${shortId}` };
  }
  return { root, workspaceRoot, store, orchestrator, task, databasePath, registry,
    async close() {
      await orchestrator.close();
      store.close();
      await registry.close();
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("alpha-confirm-")) throw new Error("Unsafe cleanup");
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test("concurrent tasks targeting the same repository both merge without index-lock failures", async () => {
  const f = await fixture();
  try {
    const first = await f.task("first001");
    const subdir = join(f.workspaceRoot, "nested");
    await mkdir(subdir);
    const second = await f.task("second02", subdir);
    const results = await Promise.all([first, second].map(task => f.orchestrator.resolveConfirm(task.id, task.confirmId, "merge")));
    expect(results.map(result => result.ok)).toEqual([true, true]);
    for (const task of [first, second]) {
      expect(await readFile(join(f.workspaceRoot, `${task.id}.txt`), "utf8")).toBe("worker output\n");
      expect(existsSync(task.worktreePath)).toBe(false);
    }
    expect((await runGit(f.workspaceRoot, ["status", "--porcelain"])).stdout).toBe("");
  } finally { await f.close(); }
});

test("pending merge survives service restart and confirmation history drains before close", async () => {
  const f = await fixture();
  const entered = join(f.root, "merge-entered");
  const released = join(f.root, "merge-released");
  const quote = (path: string) => `'${path.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
  let service: ReturnType<typeof createPersonalService> | undefined;
  const pending: Promise<unknown>[] = [];
  try {
    const task = await f.task();
    await writeFile(join(f.workspaceRoot, ".git", "hooks", "pre-merge-commit"),
      `#!/bin/sh\ntouch ${quote(entered)}\nwhile test ! -f ${quote(released)}; do sleep 0.05; done\n`, { mode: 0o755 });
    service = createPersonalService({ instanceId: "confirm-test", databasePath: f.databasePath, directory: f.root,
      configDirectory: join(f.root, "config"), registry: f.registry, onChanged() { /* No UI subscriber. */ } });
    const state = await service.getState();
    expect(state.pendingConfirms.map(item => item.id)).toContain(task.confirmId);
    const first = service.confirm(task.id, task.confirmId, "merge");
    const duplicate = service.confirm(task.id, task.confirmId, "merge");
    pending.push(first, duplicate);
    await waitFor(() => existsSync(entered));
    let closed = false;
    const close = service.close().then(() => { closed = true; });
    pending.push(close);
    await Bun.sleep(20);
    expect(closed).toBe(false);
    expect(service.hasActiveWork()).toBe(true);
    await writeFile(released, "release");
    const result = await first;
    expect(await duplicate).toEqual(result);
    expect(result.pendingConfirms).toHaveLength(0);
    expect(result.messages.filter(message => message.role === "user" && message.text === "Merge")).toHaveLength(1);
    expect(result.messages.filter(message => message.role === "assistant" && message.text.includes("合回主分支"))).toHaveLength(1);
    await close;
    expect(f.store.getTask(task.id)?.status).toBe("completed");
    expect(existsSync(task.worktreePath)).toBe(false);
    const timeline = JSON.parse(f.store.getMeta("timeline_v1") ?? "[]") as { role: string; text: string }[];
    expect(timeline.filter(message => message.role === "assistant" && message.text.includes("合回主分支"))).toHaveLength(1);
  } finally {
    await writeFile(released, "release");
    await Promise.allSettled(pending);
    await service?.close();
    await f.close();
  }
});

for (const staged of [false, true]) {
  test(`dirty target is left untouched and can be merged after the user resolves it (staged=${staged})`, async () => {
    const f = await fixture();
    try {
      const task = await f.task();
      await writeFile(join(f.workspaceRoot, "user.txt"), "uncommitted user work\n");
      if (staged) expect((await runGit(f.workspaceRoot, ["add", "user.txt"])).exitCode).toBe(0);
      const before = await runGit(f.workspaceRoot, ["status", "--porcelain"]);
      const head = await runGit(f.workspaceRoot, ["rev-parse", "HEAD"]);
      const result = await f.orchestrator.resolveConfirm(task.id, task.confirmId, "merge");
      expect(result.ok).toBe(false);
      expect(result.replyText).toContain("TARGET_WORKTREE_DIRTY");
      expect((await runGit(f.workspaceRoot, ["status", "--porcelain"])).stdout).toBe(before.stdout);
      expect((await runGit(f.workspaceRoot, ["rev-parse", "HEAD"])).stdout).toBe(head.stdout);
      expect(await readFile(join(f.workspaceRoot, "user.txt"), "utf8")).toBe("uncommitted user work\n");
      expect(existsSync(task.worktreePath)).toBe(true);
      expect((await runGit(f.workspaceRoot, ["add", "user.txt"])).exitCode).toBe(0);
      expect((await runGit(f.workspaceRoot, ["commit", "-m", "user work"])).exitCode).toBe(0);
      expect((await f.orchestrator.resolveConfirm(task.id, task.confirmId, "merge")).ok).toBe(true);
    } finally { await f.close(); }
  });
}

test("existing user merge conflict is not aborted by a background merge attempt", async () => {
  const f = await fixture();
  try {
    const task = await f.task();
    await writeFile(join(task.worktreePath, "base.txt"), "worker\n");
    expect((await runGit(task.worktreePath, ["add", "-A"])).exitCode).toBe(0);
    expect((await runGit(task.worktreePath, ["commit", "-m", "worker"])).exitCode).toBe(0);
    await writeFile(join(f.workspaceRoot, "base.txt"), "user\n");
    expect((await runGit(f.workspaceRoot, ["commit", "-am", "user"])).exitCode).toBe(0);
    expect((await runGit(f.workspaceRoot, ["merge", task.worktreeBranch])).exitCode).not.toBe(0);
    const before = await readFile(join(f.workspaceRoot, "base.txt"), "utf8");
    const mergeHead = await runGit(f.workspaceRoot, ["rev-parse", "MERGE_HEAD"]);
    const result = await f.orchestrator.resolveConfirm(task.id, task.confirmId, "merge");
    expect(result.ok).toBe(false);
    expect(result.replyText).toContain("TARGET_OPERATION_IN_PROGRESS");
    expect((await runGit(f.workspaceRoot, ["rev-parse", "MERGE_HEAD"])).stdout).toBe(mergeHead.stdout);
    expect(await readFile(join(f.workspaceRoot, "base.txt"), "utf8")).toBe(before);
    expect(existsSync(task.worktreePath)).toBe(true);
  } finally { await f.close(); }
});

test("a conflict caused by this merge is aborted while the worker branch remains retryable", async () => {
  const f = await fixture();
  try {
    const task = await f.task();
    await writeFile(join(task.worktreePath, "base.txt"), "worker\n");
    await writeFile(join(f.workspaceRoot, "base.txt"), "user\n");
    expect((await runGit(f.workspaceRoot, ["commit", "-am", "user"])).exitCode).toBe(0);
    expect((await f.orchestrator.resolveConfirm(task.id, task.confirmId, "merge")).ok).toBe(false);
    expect((await runGit(f.workspaceRoot, ["rev-parse", "--verify", "MERGE_HEAD"])).exitCode).not.toBe(0);
    expect((await runGit(f.workspaceRoot, ["status", "--porcelain"])).stdout).toBe("");
    expect(await readFile(join(f.workspaceRoot, "base.txt"), "utf8")).toBe("user\n");
    expect(await readFile(join(task.worktreePath, "base.txt"), "utf8")).toBe("worker\n");
    expect((await f.orchestrator.resolveConfirm(task.id, task.confirmId, "keep")).ok).toBe(true);
    expect(f.store.getTask(task.id)?.worktreeBranch).toBe(task.worktreeBranch);
  } finally { await f.close(); }
});

test("successful merge with locked cleanup retains resource references and reports partial cleanup", async () => {
  const f = await fixture();
  try {
    const task = await f.task();
    expect((await runGit(f.workspaceRoot, ["worktree", "lock", task.worktreePath])).exitCode).toBe(0);
    const result = await f.orchestrator.resolveConfirm(task.id, task.confirmId, "merge");
    expect(result.ok).toBe(true);
    expect(result.replyText).toContain("清理失败");
    expect(f.store.getTask(task.id)).toMatchObject({ status: "completed", worktreePath: task.worktreePath, worktreeBranch: task.worktreeBranch });
    expect(existsSync(task.worktreePath)).toBe(true);
    expect(await readFile(join(f.workspaceRoot, `${task.id}.txt`), "utf8")).toBe("worker output\n");
    expect((await f.orchestrator.cancelTask(task.id)).ok).toBe(false);
  } finally { await f.close(); }
});

test("cleanup refuses a locked worktree without force-deleting its files or branch", async () => {
  const f = await fixture();
  try {
    const task = await f.task();
    expect((await runGit(f.workspaceRoot, ["worktree", "lock", task.worktreePath])).exitCode).toBe(0);
    await expect(cleanupTaskWorktree(task)).rejects.toThrow("WORKTREE_REMOVE_FAILED");
    expect(await readFile(join(task.worktreePath, `${task.id}.txt`), "utf8")).toBe("worker output\n");
    expect((await runGit(f.workspaceRoot, ["rev-parse", "--verify", task.worktreeBranch])).exitCode).toBe(0);
  } finally { await f.close(); }
});

test("cancellation accepted first prevents confirmation from starting a merge", async () => {
  let merges = 0;
  const f = await fixture(async () => { merges++; return { ok: true }; });
  try {
    const task = await f.task();
    const cancel = f.orchestrator.cancelTask(task.id);
    expect((await f.orchestrator.resolveConfirm(task.id, task.confirmId, "merge")).ok).toBe(false);
    expect((await cancel).ok).toBe(true);
    expect(merges).toBe(0);
    expect(existsSync(task.worktreePath)).toBe(false);
  } finally { await f.close(); }
});

test("duplicate merge confirmations share one operation and conflicting keep cannot overwrite it", async () => {
  const gate = deferred();
  const entered = deferred();
  let merges = 0;
  const f = await fixture(async input => { merges++; entered.resolve(); await gate.promise; return mergeTaskWorktree(input); });
  const pending: Promise<unknown>[] = [];
  try {
    const task = await f.task();
    const first = f.orchestrator.resolveConfirm(task.id, task.confirmId, "merge");
    const duplicate = f.orchestrator.resolveConfirm(task.id, task.confirmId, "merge");
    pending.push(first, duplicate);
    await entered.promise;
    expect((await f.orchestrator.resolveConfirm(task.id, task.confirmId, "keep")).ok).toBe(false);
    expect(merges).toBe(1);
    expect(f.orchestrator.hasActiveWork()).toBe(true);
    gate.resolve();
    expect(await first).toEqual(await duplicate);
    expect((await first).ok).toBe(true);
    expect(await readFile(join(f.workspaceRoot, `${task.id}.txt`), "utf8")).toBe("worker output\n");
    expect(existsSync(task.worktreePath)).toBe(false);
  } finally { gate.resolve(); await Promise.allSettled(pending); await f.close(); }
});

for (const fail of [false, true]) {
  test(`cancellation waits for an accepted merge without deleting its worktree (failure=${fail})`, async () => {
    const gate = deferred();
    const entered = deferred();
    const f = await fixture(async input => { entered.resolve(); await gate.promise; return fail ? { ok: false, error: "CONFLICT" } : mergeTaskWorktree(input); });
    const pending: Promise<unknown>[] = [];
    try {
      const task = await f.task();
      const merge = f.orchestrator.resolveConfirm(task.id, task.confirmId, "merge");
      pending.push(merge);
      await entered.promise;
      let settled = false;
      const cancel = f.orchestrator.cancelTask(task.id).then(result => { settled = true; return result; });
      pending.push(cancel);
      await Bun.sleep(40);
      expect(settled).toBe(false);
      expect(existsSync(task.worktreePath)).toBe(true);
      gate.resolve();
      expect((await merge).ok).toBe(!fail);
      expect((await cancel).ok).toBe(false);
      expect(f.store.getTask(task.id)?.status).toBe(fail ? "waiting_confirm" : "completed");
      expect(existsSync(task.worktreePath)).toBe(fail);
    } finally { gate.resolve(); await Promise.allSettled(pending); await f.close(); }
  });
}

test("close drains accepted confirmations before the store can close and refuses new ones", async () => {
  const gate = deferred();
  const f = await fixture(async input => { await gate.promise; return mergeTaskWorktree(input); });
  const pending: Promise<unknown>[] = [];
  try {
    const task = await f.task();
    const merge = f.orchestrator.resolveConfirm(task.id, task.confirmId, "merge");
    pending.push(merge);
    let closed = false;
    const close = f.orchestrator.close().then(() => { closed = true; });
    pending.push(close);
    await Bun.sleep(20);
    expect(closed).toBe(false);
    expect(f.orchestrator.hasActiveWork()).toBe(true);
    expect((await f.orchestrator.resolveConfirm(task.id, task.confirmId, "keep")).ok).toBe(false);
    gate.resolve();
    expect((await merge).ok).toBe(true);
    await close;
    expect(f.store.getTask(task.id)?.status).toBe("completed");
    expect(f.orchestrator.hasActiveWork()).toBe(false);
  } finally { gate.resolve(); await Promise.allSettled(pending); await f.close(); }
});

test("invalid confirmation choices preserve the pending action and all worker files", async () => {
  const f = await fixture();
  try {
    const task = await f.task();
    expect((await f.orchestrator.resolveConfirm(task.id, task.confirmId, "typo")).ok).toBe(false);
    expect(f.store.getTask(task.id)?.pendingConfirm?.id).toBe(task.confirmId);
    expect(f.store.getTask(task.id)?.status).toBe("waiting_confirm");
    expect(existsSync(task.worktreePath)).toBe(true);
  } finally { await f.close(); }
});

for (const throws of [false, true]) {
  test(`failed merge keeps its confirmation retryable and releases ownership (throws=${throws})`, async () => {
    let attempts = 0;
    const f = await fixture(async input => {
      if (++attempts > 1) return mergeTaskWorktree(input);
      if (throws) throw new Error("GIT_UNAVAILABLE");
      return { ok: false, error: "TARGET_WORKTREE_DIRTY" };
    });
    try {
      const task = await f.task();
      expect((await f.orchestrator.resolveConfirm(task.id, task.confirmId, "merge")).ok).toBe(false);
      expect(f.store.getTask(task.id)?.pendingConfirm?.id).toBe(task.confirmId);
      expect(f.orchestrator.hasActiveWork()).toBe(false);
      expect((await f.orchestrator.resolveConfirm(task.id, task.confirmId, "merge")).ok).toBe(true);
      expect(f.store.getTask(task.id)?.status).toBe("completed");
    } finally { await f.close(); }
  });
}
