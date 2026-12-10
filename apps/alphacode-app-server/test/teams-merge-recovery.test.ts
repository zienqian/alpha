import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { allocateTaskWorkspace, runGit } from "../src/personal/worktree";
import { createRegistry } from "../src/server/storage";
import { createTeamsService } from "../src/teams/coordinator";
import { createGhBridge } from "../src/teams/gh-bridge";
import { createTeamsStore } from "../src/teams/store";
import { textResponse, waitFor } from "./helpers";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "alpha-teams-recovery-"));
  const workspaceRoot = join(root, "repo");
  await mkdir(workspaceRoot);
  await writeFile(join(workspaceRoot, "base.txt"), "base\n");
  for (const args of [["init", "-b", "main"], ["config", "core.autocrlf", "false"], ["config", "user.name", "Test"],
    ["config", "user.email", "test@local"], ["add", "."], ["commit", "-m", "initial"]]) {
    expect((await runGit(workspaceRoot, args)).exitCode).toBe(0);
  }
  const databasePath = join(root, "sessions.db");
  const configDirectory = join(root, "config");
  const allocation = await allocateTaskWorkspace({ kind: "coding", workspaceRoot, shortId: "team001", worktreeBaseDir: join(root, "worktrees") });
  if (!allocation.worktreePath || !allocation.worktreeBranch) throw new Error("Expected worktree");
  await writeFile(join(allocation.worktreePath, "output.txt"), "team output\n");
  const store = createTeamsStore({ databasePath, configDirectory });
  const now = new Date().toISOString();
  const room = store.createRoom({ id: "team-room", kind: "channel", title: "Recover team", origin: "user", status: "waiting_pr",
    workspaceRoot, worktreePath: allocation.worktreePath, worktreeBranch: allocation.worktreeBranch,
    memberIds: ["coder"], artifacts: [], turnsUsed: 0, maxTurns: 16, createdAt: now, updatedAt: now });
  store.close();
  const registry = await createRegistry(databasePath, root);
  registry.configs.set("project", { workspaceRoot, databasePath, configDirectory, modelId: "offline",
    baseURL: "https://offline.invalid/v1", apiKeyEnv: "UNUSED", noAuth: true,
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] } });
  const services: ReturnType<typeof createTeamsService>[] = [];
  return { root, workspaceRoot, databasePath, configDirectory, allocation, room,
    service(overrides: Partial<Parameters<typeof createTeamsService>[0]> = {}) {
      const service = createTeamsService({ instanceId: "test", databasePath, directory: root, configDirectory, registry,
        ghBridge: { ...createGhBridge(), isAvailable: async () => false }, ...overrides });
      services.push(service);
      return service;
    },
    async crash(stage = "room-write", action: "merged" | "closed" | "delete" = "merged") {
      const moduleUrl = (relative: string) => JSON.stringify(new URL(relative, import.meta.url).href);
      const script = join(root, "crash.ts");
      await writeFile(script, `
        import { createTeamsService } from ${moduleUrl("../src/teams/coordinator.ts")};
        import { createRegistry } from ${moduleUrl("../src/server/storage.ts")};
        const registry = await createRegistry(${JSON.stringify(databasePath)}, ${JSON.stringify(root)});
        const service = createTeamsService({ instanceId: "crash", databasePath: ${JSON.stringify(databasePath)},
          directory: ${JSON.stringify(root)}, configDirectory: ${JSON.stringify(configDirectory)}, registry });
        await service.getState();
        const update = service.store.updateRoom.bind(service.store);
        service.store.updateRoom = (id, patch) => {
          if (patch.status === ${JSON.stringify(action)}) process.exit(86);
          return update(id, patch);
        };
        if (service.store.saveMergeJournal) {
          const save = service.store.saveMergeJournal.bind(service.store);
          service.store.saveMergeJournal = (id, checkpoint) => {
            if (${JSON.stringify(stage)} === "git-committed" && checkpoint.phase === "merged") process.exit(86);
            save(id, checkpoint);
            if (checkpoint.phase === ${JSON.stringify(stage)}) process.exit(86);
          };
        }
        if (service.store.saveClosureJournal) {
          const save = service.store.saveClosureJournal.bind(service.store);
          service.store.saveClosureJournal = entry => {
            if (${JSON.stringify(stage)} === "cleanup-done" && entry.phase === "cleaned") process.exit(86);
            save(entry);
            if (entry.phase === ${JSON.stringify(stage)}) process.exit(86);
          };
        }
        const remove = service.store.deleteRoom.bind(service.store);
        service.store.deleteRoom = id => { process.exit(86); return remove(id); };
        const result = ${JSON.stringify(action)} === "delete"
          ? await service.deleteChannel("team-room")
          : await service.settleChannel("team-room", ${JSON.stringify(action)});
        throw new Error(JSON.stringify(result));
      `);
      const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect({ code, stderr }).toEqual({ code: 86, stderr: "" });
    },
    async close() {
      for (const service of services) await service.close();
      await registry.close();
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("alpha-teams-recovery-")) throw new Error("Unsafe cleanup");
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test("Teams restart completes a local merge after a crash between cleanup and room persistence", async () => {
  const f = await fixture();
  try {
    await f.crash();
    expect(existsSync(f.allocation.worktreePath ?? "")).toBe(false);
    expect(await readFile(join(f.workspaceRoot, "output.txt"), "utf8")).toBe("team output\n");
    const service = f.service();
    await service.getState();
    expect(service.store.getRoom(f.room.id)?.status).toBe("merged");
    expect(service.store.getRoom(f.room.id)?.worktreePath).toBeUndefined();
    expect(service.store.listMergeJournals()).toHaveLength(0);
    expect(service.store.readWorklog("coder").filter(entry => entry.roomId === f.room.id)).toHaveLength(1);
    expect(service.store.listPendingWorklogs()).toHaveLength(0);
    expect(service.store.listMessages(f.room.id).filter(m => m.content.includes("恢复本地合并结项"))).toHaveLength(1);
    await service.close();
    const second = f.service();
    await second.getState();
    expect(second.store.listMessages(f.room.id).filter(m => m.content.includes("恢复本地合并结项"))).toHaveLength(1);
    expect(second.store.readWorklog("coder").filter(entry => entry.roomId === f.room.id)).toHaveLength(1);
  } finally { await f.close(); }
}, 30_000);

test("closing a paused Teams channel drains its worker before removing the worktree", async () => {
  const f = await fixture();
  let requested = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const service = f.service({ providerOverride: () => ({ fetch: async () => {
      requested = true;
      await gate;
      return textResponse("completed");
    } }) });
    await service.getState();
    expect((await service.resumeChannel(f.room.id)).ok).toBe(true);
    await waitFor(() => requested);
    expect(service.cancelChannel(f.room.id).ok).toBe(true);
    expect((await service.settleChannel(f.room.id, "merged")).ok).toBe(false);
    let finished = false;
    const closing = service.settleChannel(f.room.id, "closed").then(result => { finished = true; return result; });
    await Bun.sleep(30);
    expect(finished).toBe(false);
    expect(existsSync(f.allocation.worktreePath ?? "")).toBe(true);
    expect((await service.deleteChannel(f.room.id)).ok).toBe(false);
    release();
    expect((await closing).ok).toBe(true);
    expect(existsSync(f.allocation.worktreePath ?? "")).toBe(false);
    expect(service.store.getRoom(f.room.id)?.status).toBe("closed");
    expect(service.store.listMessages(f.room.id).some(m => m.authorKind === "employee" && m.content === "completed")).toBe(false);
  } finally { release(); await f.close(); }
}, 30_000);

test("Teams locked worktree merge cleanup reports retained resources", async () => {
  const f = await fixture();
  try {
    expect((await runGit(f.workspaceRoot, ["worktree", "lock", f.allocation.worktreePath ?? ""])).exitCode).toBe(0);
    const service = f.service();
    await service.getState();
    const result = await service.settleChannel(f.room.id, "merged");
    expect(result.ok).toBe(true);
    expect(result.message).toContain("清理失败");
    expect(service.store.getRoom(f.room.id)?.worktreePath).toBe(f.allocation.worktreePath);
    expect(service.store.listMergeJournals()).toHaveLength(0);
    const count = service.store.listMessages(f.room.id).length;
    expect((await service.settleChannel(f.room.id, "merged")).ok).toBe(true);
    expect((await service.settleChannel(f.room.id, "closed")).ok).toBe(false);
    expect(service.store.listMessages(f.room.id)).toHaveLength(count);
    expect((await runGit(f.workspaceRoot, ["worktree", "unlock", f.allocation.worktreePath ?? ""])).exitCode).toBe(0);
  } finally { await f.close(); }
}, 30_000);

test("a safely aborted Teams merge conflict remains retryable without restarting", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.workspaceRoot, "base.txt"), "target change\n");
    expect((await runGit(f.workspaceRoot, ["add", "."])).exitCode).toBe(0);
    expect((await runGit(f.workspaceRoot, ["commit", "-m", "target"])).exitCode).toBe(0);
    await writeFile(join(f.allocation.worktreePath ?? "", "base.txt"), "source change\n");
    const service = f.service();
    await service.getState();
    expect((await service.settleChannel(f.room.id, "merged")).ok).toBe(false);
    expect(service.store.listMergeJournals()).toHaveLength(0);
    expect(await readFile(join(f.workspaceRoot, "base.txt"), "utf8")).toBe("target change\n");
    expect(existsSync(join(f.workspaceRoot, ".git", "MERGE_HEAD"))).toBe(false);
    expect(service.store.getRoom(f.room.id)?.status).toBe("waiting_pr");
    expect((await service.settleChannel(f.room.id, "closed")).ok).toBe(true);
  } finally { await f.close(); }
}, 30_000);

for (const stage of ["prepared", "git-committed", "merged"]) {
  test(`Teams reconciles crash at ${stage} without replaying Git or deleting the worktree`, async () => {
    const f = await fixture();
    try {
      await f.crash(stage);
      const head = (await runGit(f.workspaceRoot, ["rev-parse", "HEAD"])).stdout;
      const store = createTeamsStore(f);
      for (let i = 0; i < 110; i++) store.createRoom({ ...f.room, id: `other-${i}`, updatedAt: "2099-01-01T00:00:00.000Z" });
      store.close();
      const service = f.service();
      await service.getState();
      expect(service.store.getRoom(f.room.id)?.status).toBe(stage === "prepared" ? "waiting_pr" : "merged");
      expect(service.store.listMergeJournals()).toHaveLength(0);
      expect(existsSync(f.allocation.worktreePath ?? "")).toBe(true);
      expect((await runGit(f.workspaceRoot, ["rev-parse", "HEAD"])).stdout).toBe(head);
      if (stage === "prepared") expect((await service.settleChannel(f.room.id, "merged")).ok).toBe(true);
    } finally { await f.close(); }
  }, 30_000);
}

test("uncertain Teams merge preserves evidence, blocks destructive actions, and reconciles after manual repair", async () => {
  const f = await fixture();
  try {
    await f.crash("prepared");
    const marker = join(f.workspaceRoot, ".git", "MERGE_HEAD");
    const store = createTeamsStore(f);
    const journal = store.listMergeJournals()[0];
    if (!journal) throw new Error("Expected journal");
    store.close();
    await writeFile(marker, journal.checkpoint.sourceHead);
    const service = f.service();
    await service.getState();
    expect(service.store.getRoom(f.room.id)?.status).toBe("failed");
    expect(service.store.listMergeJournals()).toHaveLength(1);
    for (const result of [await service.settleChannel(f.room.id, "merged"), await service.settleChannel(f.room.id, "closed"),
      await service.deleteChannel(f.room.id), service.cancelChannel(f.room.id), await service.resumeChannel(f.room.id),
      await service.sendChannelDirective(f.room.id, { content: "continue", resume: true })]) {
      expect(result).toMatchObject({ ok: false, message: "MERGE_RECOVERY_REQUIRED" });
    }
    await expect(service.sendRoomMessage(f.room.id, { content: "continue" })).rejects.toThrow("MERGE_RECOVERY_REQUIRED");
    expect(() => service.store.deleteRoom(f.room.id)).toThrow("MERGE_RECOVERY_REQUIRED");
    expect(await readFile(marker, "utf8")).toBe(journal.checkpoint.sourceHead);
    expect(existsSync(f.allocation.worktreePath ?? "")).toBe(true);
    await service.close();
    const second = f.service();
    await second.getState();
    expect(second.store.listMessages(f.room.id).filter(m => m.content.includes("MERGE_RECOVERY_REQUIRED"))).toHaveLength(1);
    await second.close();
    await rm(marker);
    await writeFile(join(f.workspaceRoot, "user-notes.txt"), "keep my notes");
    const third = f.service();
    await third.getState();
    expect(third.store.getRoom(f.room.id)?.status).toBe("waiting_pr");
    expect(third.store.listMergeJournals()).toHaveLength(0);
    expect(await readFile(join(f.workspaceRoot, "user-notes.txt"), "utf8")).toBe("keep my notes");
  } finally { await f.close(); }
}, 30_000);

for (const phase of ["prepared", "merged", "cleaned"] as const) {
  test(`Teams journal failure at ${phase} stops further mutation`, async () => {
    const f = await fixture();
    try {
      const service = f.service();
      await service.getState();
      const save = service.store.saveMergeJournal.bind(service.store);
      service.store.saveMergeJournal = (id, checkpoint) => {
        if (checkpoint.phase === phase) throw new Error("INJECTED_STORAGE_FAILURE");
        save(id, checkpoint);
      };
      expect(await service.settleChannel(f.room.id, "merged")).toMatchObject({ ok: false, message: "INJECTED_STORAGE_FAILURE" });
      expect(existsSync(join(f.workspaceRoot, "output.txt"))).toBe(phase !== "prepared");
      expect(existsSync(f.allocation.worktreePath ?? "")).toBe(phase !== "cleaned");
      if (phase !== "prepared") {
        expect((await service.deleteChannel(f.room.id)).ok).toBe(false);
        expect(service.store.listMergeJournals()).toHaveLength(1);
      } else {
        service.store.saveMergeJournal = save;
        expect((await service.settleChannel(f.room.id, "merged")).ok).toBe(true);
      }
    } finally { await f.close(); }
  }, 30_000);
}

test("Teams duplicate merge shares one operation; competing actions fail and close drains persistence", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    const first = service.settleChannel(f.room.id, "merged");
    expect(service.hasActiveWork()).toBe(true);
    expect(service.getRoomView(f.room.id)?.busy).toBe(true);
    const second = service.settleChannel(f.room.id, "merged");
    expect(first).toBe(second);
    expect((await service.settleChannel(f.room.id, "closed")).ok).toBe(false);
    expect((await service.deleteChannel(f.room.id)).ok).toBe(false);
    expect(service.cancelChannel(f.room.id).ok).toBe(false);
    expect((await service.resumeChannel(f.room.id)).ok).toBe(false);
    expect((await service.sendChannelDirective(f.room.id, { content: "continue" })).ok).toBe(false);
    await expect(service.sendRoomMessage(f.room.id, { content: "continue" })).rejects.toThrow("CHANNEL_SETTLEMENT_RUNNING");
    const closing = service.close();
    expect(service.hasActiveWork()).toBe(true);
    expect((await service.settleChannel(f.room.id, "merged")).message).toBe("TEAMS_CLOSED");
    expect((await first).ok).toBe(true);
    await closing;
    const store = createTeamsStore(f);
    expect(store.getRoom(f.room.id)?.status).toBe("merged");
    expect(store.listMergeJournals()).toHaveLength(0);
    expect(store.listMessages(f.room.id).filter(m => m.content.includes("已合并"))).toHaveLength(1);
    expect(store.readWorklog("coder").filter(entry => entry.roomId === f.room.id)).toHaveLength(1);
    store.close();
  } finally { await f.close(); }
}, 30_000);

test("Teams room, conclusion message and journal removal are atomic", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    const append = service.store.appendMessage.bind(service.store);
    service.store.appendMessage = () => { throw new Error("MESSAGE_WRITE_FAILED"); };
    expect((await service.settleChannel(f.room.id, "merged")).ok).toBe(false);
    expect(service.store.getRoom(f.room.id)?.status).toBe("waiting_pr");
    expect(service.store.listMergeJournals()[0]?.checkpoint.phase).toBe("cleaned");
    service.store.appendMessage = append;
    await service.close();
    const restarted = f.service();
    const closing = restarted.close();
    expect(restarted.hasActiveWork()).toBe(true);
    await closing;
    const store = createTeamsStore(f);
    expect(store.getRoom(f.room.id)?.status).toBe("merged");
    expect(store.listMergeJournals()).toHaveLength(0);
    store.close();
  } finally { await f.close(); }
}, 30_000);

for (const action of ["closed", "delete"] as const) {
  test(`Teams restart finishes ${action} after cleanup but before room persistence`, async () => {
    const f = await fixture();
    try {
      await f.crash("room-write", action);
      expect(existsSync(f.allocation.worktreePath ?? "")).toBe(false);
      const service = f.service();
      await service.getState();
      if (action === "closed") {
        expect(service.store.getRoom(f.room.id)?.status).toBe("closed");
        expect(service.store.getRoom(f.room.id)?.worktreePath).toBeUndefined();
      } else {
        expect(service.store.getRoom(f.room.id)).toBeUndefined();
      }
    } finally { await f.close(); }
  }, 30_000);
}

for (const action of ["closed", "delete"] as const) {
  for (const phase of ["prepared", "cleanup-done"] as const) {
    test(`Teams ${action} interrupted at ${phase} preserves evidence until explicit retry`, async () => {
      const f = await fixture();
      try {
        await f.crash(phase, action);
        const before = existsSync(f.allocation.worktreePath ?? "");
        expect(before).toBe(phase === "prepared");
        const seed = createTeamsStore(f);
        for (let i = 0; i < 110; i++) seed.createRoom({ ...f.room, id: `new-${i}`, updatedAt: "2099-01-01T00:00:00.000Z" });
        seed.close();
        const service = f.service();
        await service.getState();
        expect(existsSync(f.allocation.worktreePath ?? "")).toBe(before);
        expect(service.store.getRoom(f.room.id)?.status).toBe(action === "closed" ? "closed" : "failed");
        expect(service.store.getRoom(f.room.id)?.worktreePath).toBe(f.allocation.worktreePath);
        expect(service.store.listClosureJournals()).toEqual([{ roomId: f.room.id, action, phase: "prepared" }]);
        expect((await service.settleChannel(f.room.id, "merged")).ok).toBe(false);
        expect((await service.resumeChannel(f.room.id)).ok).toBe(false);
        expect((await service.sendChannelDirective(f.room.id, { content: "continue", resume: true })).ok).toBe(false);
        await expect(service.sendRoomMessage(f.room.id, { content: "continue" })).rejects.toThrow("CHANNEL_CLEANUP_REQUIRED");
        expect(() => service.store.deleteRoom(f.room.id)).toThrow("CHANNEL_CLEANUP_REQUIRED");
        await service.close();
        const second = f.service();
        await second.getState();
        expect(second.store.listMessages(f.room.id).filter(m => m.content.includes("CHANNEL_CLEANUP_REQUIRED"))).toHaveLength(1);
        expect((action === "closed" ? await second.settleChannel(f.room.id, "closed") : await second.deleteChannel(f.room.id)).ok).toBe(true);
        expect(second.store.listClosureJournals()).toHaveLength(0);
        expect(existsSync(f.allocation.worktreePath ?? "")).toBe(false);
        expect(second.store.getRoom(f.room.id)?.status).toBe(action === "closed" ? "closed" : undefined);
      } finally { await f.close(); }
    }, 30_000);
  }
}

for (const action of ["closed", "delete"] as const) {
  test(`Teams ${action} retries after worktree removal but branch deletion failure`, async () => {
    const f = await fixture();
    const lock = join(f.workspaceRoot, ".git", "refs", "heads", `${f.allocation.worktreeBranch}.lock`);
    try {
      await writeFile(lock, "locked");
      const service = f.service();
      await service.getState();
      const result = action === "closed" ? await service.settleChannel(f.room.id, "closed") : await service.deleteChannel(f.room.id);
      expect(result.ok).toBe(action === "closed");
      expect(existsSync(f.allocation.worktreePath ?? "")).toBe(false);
      expect(service.store.getRoom(f.room.id)?.worktreeBranch).toBe(f.allocation.worktreeBranch);
      expect(service.store.listClosureJournals()).toHaveLength(1);
      await rm(lock);
      // Startup must never silently finish destructive cleanup.
      await service.close();
      const second = f.service();
      await second.getState();
      expect((await runGit(f.workspaceRoot, ["show-ref", "--verify", `refs/heads/${f.allocation.worktreeBranch}`])).exitCode).toBe(0);
      expect((action === "closed" ? await second.settleChannel(f.room.id, "closed") : await second.deleteChannel(f.room.id)).ok).toBe(true);
      expect(second.store.listClosureJournals()).toHaveLength(0);
      expect((await runGit(f.workspaceRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${f.allocation.worktreeBranch}`])).exitCode).toBe(1);
    } finally { await f.close(); }
  }, 30_000);
}

for (const action of ["closed", "delete"] as const) {
  for (const phase of ["prepared", "cleaned"] as const) {
    test(`Teams ${action} journal write failure at ${phase} stops later effects`, async () => {
      const f = await fixture();
      try {
        const service = f.service();
        await service.getState();
        const save = service.store.saveClosureJournal.bind(service.store);
        service.store.saveClosureJournal = entry => {
          if (entry.phase === phase) throw new Error("JOURNAL_WRITE_FAILED");
          save(entry);
        };
        const result = action === "closed" ? await service.settleChannel(f.room.id, "closed") : await service.deleteChannel(f.room.id);
        expect(result).toMatchObject({ ok: false, message: "JOURNAL_WRITE_FAILED" });
        expect(service.store.getRoom(f.room.id)).toBeDefined();
        expect(existsSync(f.allocation.worktreePath ?? "")).toBe(phase === "prepared");
        expect(service.store.listClosureJournals()).toHaveLength(phase === "prepared" ? 0 : 1);
        service.store.saveClosureJournal = save;
        expect((action === "closed" ? await service.settleChannel(f.room.id, "closed") : await service.deleteChannel(f.room.id)).ok).toBe(true);
        expect(service.store.listClosureJournals()).toHaveLength(0);
      } finally { await f.close(); }
    }, 30_000);
  }
}

test("Teams deletion cannot bypass failed cleanup and explicit retry preserves unrelated resources", async () => {
  const f = await fixture();
  try {
    expect((await runGit(f.workspaceRoot, ["worktree", "lock", f.allocation.worktreePath ?? ""])).exitCode).toBe(0);
    const service = f.service();
    await service.getState();
    expect((await service.deleteChannel(f.room.id)).ok).toBe(false);
    expect(service.store.getRoom(f.room.id)?.status).toBe("failed");
    expect((await service.settleChannel(f.room.id, "merged")).ok).toBe(false);
    expect((await service.settleChannel(f.room.id, "closed")).ok).toBe(false);
    expect((await runGit(f.workspaceRoot, ["worktree", "unlock", f.allocation.worktreePath ?? ""])).exitCode).toBe(0);
    // Simulate someone removing the worktree and recreating a user directory there.
    expect((await runGit(f.workspaceRoot, ["worktree", "remove", "--force", f.allocation.worktreePath ?? ""])).exitCode).toBe(0);
    await mkdir((f.allocation.worktreePath ?? ""));
    await writeFile(join((f.allocation.worktreePath ?? ""), "notes.txt"), "preserve me");
    expect(await service.deleteChannel(f.room.id)).toMatchObject({ ok: false, message: "WORKTREE_PATH_NOT_REGISTERED" });
    expect(await readFile(join((f.allocation.worktreePath ?? ""), "notes.txt"), "utf8")).toBe("preserve me");
  } finally { await f.close(); }
}, 30_000);

test("Teams closure message and deletion commit atomically with their journals", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    const append = service.store.appendMessage.bind(service.store);
    service.store.appendMessage = () => { throw new Error("MESSAGE_WRITE_FAILED"); };
    expect((await service.settleChannel(f.room.id, "closed")).ok).toBe(false);
    expect(service.store.getRoom(f.room.id)?.status).toBe("waiting_pr");
    expect(service.store.listClosureJournals()[0]?.phase).toBe("cleaned");
    service.store.appendMessage = append;
    expect((await service.settleChannel(f.room.id, "closed")).ok).toBe(true);
    expect(service.store.listClosureJournals()).toHaveLength(0);
    const child = { ...f.room, id: "child", parentRoomId: f.room.id };
    service.store.createRoom(child);
    service.store.upsertPrSyncState({ roomId: child.id, processedCommentIds: [], lastSyncedAt: new Date().toISOString() });
    const remove = service.store.deleteRoom.bind(service.store);
    service.store.deleteRoom = id => { remove(id); throw new Error("DELETE_WRITE_FAILED"); };
    expect((await service.deleteChannel(f.room.id)).ok).toBe(false);
    expect(service.store.getRoom(f.room.id)).toBeDefined();
    expect(service.store.getRoom(child.id)).toBeDefined();
    expect(service.store.getPrSyncState(child.id)).toBeDefined();
    expect(service.store.listClosureJournals()[0]?.phase).toBe("cleaned");
    service.store.deleteRoom = remove;
    await service.close();
    const second = f.service();
    await second.close();
    const store = createTeamsStore(f);
    expect(store.getRoom(f.room.id)).toBeUndefined();
    expect(store.getRoom(child.id)).toBeUndefined();
    expect(store.getPrSyncState(child.id)).toBeUndefined();
    expect(store.listClosureJournals()).toHaveLength(0);
    store.close();
  } finally { await f.close(); }
}, 30_000);


test("Teams deletion retries artifact and worklog cleanup without losing other history", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    const now = new Date().toISOString();
    const own = { timestamp: now, title: "own", roomId: f.room.id, outcome: "merged" as const, summary: "own" };
    const other = { ...own, title: "other", roomId: "other" };
    service.store.appendWorklog("coder", own);
    service.store.appendWorklog("coder", other);
    const artifactDir = join(f.root, "team-artifacts", f.room.id);
    await mkdir(artifactDir, { recursive: true });
    await writeFile(join(artifactDir, "report.txt"), "report");
    const worklog = join(service.store.employeeDir("qa"), "worklog.jsonl");
    await mkdir(worklog); // A real filesystem error after earlier cleanup has completed.
    const result = await service.deleteChannel(f.room.id);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("WORKLOG_CLEANUP_FAILED");
    expect(existsSync(artifactDir)).toBe(false);
    expect(service.store.getRoom(f.room.id)).toBeDefined();
    expect(service.store.listClosureJournals()[0]?.phase).toBe("prepared");
    expect(service.store.readWorklog("coder")).toEqual([other]);
    await rm(worklog, { recursive: true });
    expect((await service.deleteChannel(f.room.id)).ok).toBe(true);
    expect(service.store.readWorklog("coder")).toEqual([other]);
    expect(service.store.getRoom(f.room.id)).toBeUndefined();
    expect(service.store.listClosureJournals()).toHaveLength(0);
  } finally { await f.close(); }
}, 30_000);

test("Teams pending PR close retries local cleanup without repeating the remote close", async () => {
  const f = await fixture();
  let remoteCloses = 0;
  try {
    expect((await runGit(f.workspaceRoot, ["worktree", "lock", f.allocation.worktreePath ?? ""])).exitCode).toBe(0);
    const service = f.service({ ghBridge: { ...createGhBridge(), isAvailable: async () => false,
      closePr: async () => { remoteCloses++; return { ok: true, detail: "closed" }; } } });
    await service.getState();
    service.store.updateRoom(f.room.id, { ghPrNumber: 42, ghPrState: "open" });
    expect((await service.settleChannel(f.room.id, "closed")).ok).toBe(true);
    expect(remoteCloses).toBe(1);
    expect(service.store.listClosureJournals()).toHaveLength(1);
    expect((await service.managePr(42, "close")).ok).toBe(true);
    expect(remoteCloses).toBe(1);
    expect((await runGit(f.workspaceRoot, ["worktree", "unlock", f.allocation.worktreePath ?? ""])).exitCode).toBe(0);
    expect((await service.settleChannel(f.room.id, "closed")).ok).toBe(true);
    expect(remoteCloses).toBe(1);
    expect(service.store.listClosureJournals()).toHaveLength(0);
    expect(service.store.getRoom(f.room.id)?.ghPrState).toBe("closed");
  } finally { await f.close(); }
}, 30_000);

test("Teams can explicitly delete a closed channel with pending cleanup and preserve its terminal state on failure", async () => {
  const f = await fixture();
  try {
    expect((await runGit(f.workspaceRoot, ["worktree", "lock", f.allocation.worktreePath ?? ""])).exitCode).toBe(0);
    const service = f.service();
    await service.getState();
    expect((await service.settleChannel(f.room.id, "closed")).ok).toBe(true);
    expect((await service.deleteChannel(f.room.id)).ok).toBe(false);
    expect(service.store.getRoom(f.room.id)?.status).toBe("closed");
    expect(service.store.listClosureJournals()[0]?.action).toBe("delete");
    expect((await runGit(f.workspaceRoot, ["worktree", "unlock", f.allocation.worktreePath ?? ""])).exitCode).toBe(0);
    const first = service.deleteChannel(f.room.id);
    expect(service.deleteChannel(f.room.id)).toBe(first);
    expect(service.hasActiveWork()).toBe(true);
    expect((await service.settleChannel(f.room.id, "closed")).ok).toBe(false);
    const closing = service.close();
    expect((await first).ok).toBe(true);
    await closing;
    const store = createTeamsStore(f);
    expect(store.getRoom(f.room.id)).toBeUndefined();
    expect(store.listClosureJournals()).toHaveLength(0);
    store.close();
  } finally { await f.close(); }
}, 30_000);


for (const action of ["closed", "delete"] as const) {
  test.skipIf(process.platform !== "win32")(`Teams ${action} recognizes Windows storage paths with different Git casing`, async () => {
    const f = await fixture();
    try {
      const service = f.service();
      await service.getState();
      service.store.updateRoom(f.room.id, { worktreePath: f.allocation.worktreePath?.toLowerCase() });
      expect((action === "closed" ? await service.settleChannel(f.room.id, "closed") : await service.deleteChannel(f.room.id)).ok).toBe(true);
      expect(existsSync(f.allocation.worktreePath ?? "")).toBe(false);
      expect(service.store.listClosureJournals()).toHaveLength(0);
    } finally { await f.close(); }
  }, 30_000);
}
