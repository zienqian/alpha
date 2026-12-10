import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { allocateTaskWorkspace, runGit, type MergeCheckpoint } from "../src/personal/worktree";
import { createRegistry } from "../src/server/storage";
import { createTeamRoutes } from "../src/server/teams";
import { createTeamsService } from "../src/teams/coordinator";
import { createGhBridge } from "../src/teams/gh-bridge";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "alpha-teams-online-"));
  const repo = join(root, "repo");
  await mkdir(repo);
  async function git(args: string[], cwd = repo) {
    const result = await runGit(cwd, args);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }
  await git(["init", "-b", "main"]);
  await git(["config", "user.name", "Test"]);
  await git(["config", "user.email", "test@local"]);
  await writeFile(join(repo, "base.txt"), "base\n");
  await git(["add", "."]);
  await git(["commit", "-m", "base"]);
  const targetHead = await git(["rev-parse", "HEAD"]);
  const allocation = await allocateTaskWorkspace({ kind: "coding", workspaceRoot: repo, shortId: "online01", worktreeBaseDir: join(root, "worktrees") });
  if (!allocation.worktreePath) throw new Error("Missing worktree");
  const worktree = allocation.worktreePath;
  await writeFile(join(worktree, "output.txt"), "output\n");
  await git(["add", "."], worktree);
  await git(["commit", "-m", "output"], worktree);
  const sourceHead = await git(["rev-parse", "HEAD"], worktree);
  const databasePath = join(root, "sessions.db");
  const registry = await createRegistry(databasePath, root);
  const service = createTeamsService({ instanceId: "online", databasePath, directory: root,
    configDirectory: join(root, "config"), registry,
    ghBridge: { ...createGhBridge(), isAvailable: async () => false } });
  await service.getState();
  const now = "2020-01-01T00:00:00.000Z";
  const room = service.store.createRoom({ id: "channel", kind: "channel", title: "Recover channel", origin: "user", status: "failed",
    workspaceRoot: repo, worktreePath: worktree, worktreeBranch: allocation.worktreeBranch,
    memberIds: [], artifacts: [], turnsUsed: 0, maxTurns: 16, createdAt: now, updatedAt: now });
  const checkpoint: MergeCheckpoint = { phase: "prepared", repoRoot: repo, targetRef: "refs/heads/main", targetHead, sourceHead };
  const routes = createTeamRoutes({ service, stream: read => Response.json(read()) });
  return { root, repo, git, worktree, room, checkpoint, service,
    request(path: string, method = "GET") {
      const url = new URL(path, "http://localhost");
      return routes(new Request(url, { method }), url);
    },
    async close() {
      await service.close();
      await registry.close();
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("alpha-teams-online-")) throw new Error("Unsafe cleanup");
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("Teams HTTP recovery exposes old retained evidence, rechecks only the selected channel and preserves Git state", async () => {
  const f = await fixture();
  try {
    const { service, checkpoint } = f;
    service.store.saveMergeJournal(f.room.id, checkpoint);
    service.store.createRoom({ ...f.room, id: "other" });
    service.store.saveMergeJournal("other", checkpoint);
    for (let i = 0; i < 105; i++) service.store.createRoom({ ...f.room, id: `new-${i}`, status: "closed", createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z" });
    const state = await service.getState();
    expect(state.channelGroups.flatMap(g => g.channels).find(ch => ch.id === f.room.id)?.recoveryRequired).toBe(true);
    expect(service.listChannels().some(ch => ch.id === f.room.id)).toBe(true);
    const snapshot = await (await f.request("/api/teams/rooms/channel")).json();
    expect(snapshot.recovery).toEqual({ action: "merge", phase: "prepared", workspaceRoot: f.repo, worktreePath: f.worktree,
      worktreeBranch: f.room.worktreeBranch, targetRef: checkpoint.targetRef, targetHead: checkpoint.targetHead, sourceHead: checkpoint.sourceHead });
    const marker = await f.git(["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"]);
    await writeFile(marker, checkpoint.sourceHead);
    await writeFile(join(f.worktree, "user-untracked.txt"), "keep me");
    const unresolved = await f.request("/api/teams/channels/channel/recover", "POST");
    expect(unresolved.status).toBe(200);
    expect((await unresolved.json()).outcome).toBe("unresolved");
    expect(await readFile(marker, "utf8")).toBe(checkpoint.sourceHead);
    expect(service.store.listMergeJournals()).toHaveLength(2);
    const count = service.store.listMessages(f.room.id).length;
    await service.recoverChannel(f.room.id);
    expect(service.store.listMessages(f.room.id)).toHaveLength(count);
    await rm(marker);
    const retry = await f.request("/api/teams/channels/channel/recover", "POST");
    expect((await retry.json()).outcome).toBe("retry");
    expect(service.getRoomView(f.room.id)?.recovery).toBeUndefined();
    expect(service.store.getRoom(f.room.id)?.status).toBe("waiting_pr");
    expect(service.store.listMergeJournals().map(j => j.roomId)).toEqual(["other"]);
    expect(await f.git(["rev-parse", "HEAD"])).toBe(checkpoint.targetHead);
    expect(await readFile(join(f.worktree, "user-untracked.txt"), "utf8")).toBe("keep me");
    expect((await service.recoverChannel(f.room.id)).outcome).toBe("unchanged");
  } finally { await f.close(); }
}, 30_000);

test("Teams recovery coalesces duplicates, excludes destructive actions and participates in shutdown", async () => {
  const f = await fixture();
  try {
    f.service.store.saveMergeJournal(f.room.id, f.checkpoint);
    const first = f.service.recoverChannel(f.room.id);
    expect(f.service.recoverChannel(f.room.id)).toBe(first);
    expect(f.service.hasActiveWork()).toBe(true);
    expect((await f.service.deleteChannel(f.room.id)).message).toBe("CHANNEL_SETTLEMENT_RUNNING");
    expect((await f.service.settleChannel(f.room.id, "closed")).ok).toBe(false);
    expect((await f.service.resumeChannel(f.room.id)).ok).toBe(false);
    const closing = f.service.close();
    expect((await first).outcome).toBe("retry");
    await closing;
    expect(existsSync(f.worktree)).toBe(true);
    expect((await f.service.recoverChannel(f.room.id)).message).toBe("TEAMS_CLOSED");
  } finally { await f.close(); }
}, 30_000);

test("Teams online recovery recognizes a completed merge without removing retained resources", async () => {
  const f = await fixture();
  try {
    f.service.store.saveMergeJournal(f.room.id, f.checkpoint);
    await f.git(["merge", "--ff-only", f.checkpoint.sourceHead]);
    expect((await f.service.recoverChannel(f.room.id)).outcome).toBe("merged");
    expect(f.service.store.getRoom(f.room.id)?.status).toBe("merged");
    expect(f.service.store.getRoom(f.room.id)?.worktreePath).toBe(f.worktree);
    expect(existsSync(f.worktree)).toBe(true);
    expect(f.service.store.listMergeJournals()).toHaveLength(0);
  } finally { await f.close(); }
}, 30_000);

test("Teams closed cleanup stays discoverable and retries through the existing settlement", async () => {
  const f = await fixture();
  try {
    f.service.store.updateRoom(f.room.id, { status: "closed" });
    f.service.store.saveClosureJournal({ roomId: f.room.id, action: "closed", phase: "prepared" });
    for (let i = 0; i < 105; i++) f.service.store.createRoom({ ...f.room, id: `later-${i}`, createdAt: "2030-01-01T00:00:00Z", updatedAt: "2030-01-01T00:00:00Z" });
    expect(f.service.peekState().channelGroups.flatMap(g => g.channels).find(c => c.id === f.room.id)?.recoveryRequired).toBe(true);
    expect(f.service.getRoomView(f.room.id)?.recovery?.action).toBe("closed");
    expect((await f.request("/api/teams/channels/channel/recover", "POST")).status).toBe(409);
    expect((await f.service.settleChannel(f.room.id, "closed")).ok).toBe(true);
    expect(f.service.getRoomView(f.room.id)?.recovery).toBeUndefined();
    expect(f.service.peekState().channelGroups.flatMap(g => g.channels).some(c => c.id === f.room.id)).toBe(false);
    expect(existsSync(f.worktree)).toBe(false);
    await expect(f.request("/api/teams/channels/channel/recover")).rejects.toMatchObject({ status: 405 });
    await expect(f.request("/api/teams/channels/missing/recover", "POST")).rejects.toMatchObject({ status: 404 });
  } finally { await f.close(); }
}, 30_000);
