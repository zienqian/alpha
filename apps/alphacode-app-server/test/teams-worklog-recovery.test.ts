import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createRegistry } from "../src/server/storage";
import { createTeamRoutes } from "../src/server/teams";
import { createTeamsService } from "../src/teams/coordinator";
import { createGhBridge } from "../src/teams/gh-bridge";
import { createTeamsStore } from "../src/teams/store";
import { recoverTeamWorklogs } from "../src/teams/worklog-recovery";
import { waitFor } from "./helpers";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "alpha-teams-worklog-"));
  const databasePath = join(root, "sessions.db");
  const configDirectory = join(root, "config");
  const registry = await createRegistry(databasePath, root);
  const store = createTeamsStore({ databasePath, configDirectory });
  const now = "2026-01-01T00:00:00.000Z";
  const room = store.createRoom({ id: "channel", kind: "channel", title: "Durable delivery", origin: "user", status: "waiting_pr",
    memberIds: ["coder", "qa", "pm"], artifacts: [], turnsUsed: 0, maxTurns: 16, createdAt: now, updatedAt: now });
  store.close();
  const services: ReturnType<typeof createTeamsService>[] = [];
  const notices: string[] = [];
  let modelCalls = 0;
  return { root, databasePath, configDirectory, room, notices, get modelCalls() { return modelCalls; },
    service(prPollIntervalMs = 60_000) {
      const service = createTeamsService({ instanceId: "worklog", databasePath, configDirectory, directory: root, registry,
        prPollIntervalMs, ghBridge: { ...createGhBridge(), isAvailable: async () => false },
        onChannelNotice: notice => { notices.push(notice.kind); },
        providerOverride: () => { modelCalls++; throw new Error("Unexpected model call during recovery"); } });
      services.push(service);
      return service;
    },
    async crash() {
      const moduleUrl = (relative: string) => JSON.stringify(new URL(relative, import.meta.url).href);
      const script = join(root, "crash.ts");
      await writeFile(script, `
        import { createTeamsService } from ${moduleUrl("../src/teams/coordinator.ts")};
        import { createRegistry } from ${moduleUrl("../src/server/storage.ts")};
        const registry = await createRegistry(${JSON.stringify(databasePath)}, ${JSON.stringify(root)});
        const service = createTeamsService({ instanceId: "crash", databasePath: ${JSON.stringify(databasePath)},
          directory: ${JSON.stringify(root)}, configDirectory: ${JSON.stringify(configDirectory)}, registry });
        await service.getState();
        const append = service.store.appendWorklog.bind(service.store);
        service.store.appendWorklog = (id, entry) => { append(id, entry); process.exit(86); };
        await service.settleChannel("channel", "merged");
        process.exit(1);
      `);
      const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect({ code, stderr }).toEqual({ code: 86, stderr: "" });
    },
    async close() {
      for (const service of services) await service.close();
      await registry.close();
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("alpha-teams-worklog-")) throw new Error("Unsafe cleanup");
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test("Teams restart fills missing members after a crash following the first worklog file write", async () => {
  const f = await fixture();
  try {
    await f.crash();
    const service = f.service();
    await service.getState();
    expect(service.store.getRoom(f.room.id)?.status).toBe("merged");
    for (const member of f.room.memberIds) {
      expect(service.store.readWorklog(member).filter(entry => entry.roomId === f.room.id)).toHaveLength(1);
    }
    const first = await readFile(join(service.store.employeeDir("coder"), "worklog.jsonl"), "utf8");
    await service.close();
    const restarted = f.service();
    await restarted.getState();
    expect(await readFile(join(restarted.store.employeeDir("coder"), "worklog.jsonl"), "utf8")).toBe(first);
    expect((await restarted.settleChannel(f.room.id, "merged")).ok).toBe(true);
    for (const member of f.room.memberIds) expect(restarted.store.readWorklog(member)).toHaveLength(1);
    expect(f.notices).toHaveLength(0);
    expect(f.modelCalls).toBe(0);
  } finally { await f.close(); }
});

test("archived channels retry failed member files without starving others or repeating notices", async () => {
  const f = await fixture();
  try {
    const service = f.service(20);
    await service.getState();
    const file = join(service.store.employeeDir("coder"), "worklog.jsonl");
    await mkdir(file, { recursive: true });
    const notices: string[] = [];
    service.store.updateRoom(f.room.id, { memberIds: ["coder", "qa", "pm", "qa"] });
    const result = await service.settleChannel(f.room.id, "merged");
    expect(result.ok).toBe(true);
    expect(service.store.getRoom(f.room.id)?.status).toBe("merged");
    expect(service.store.listPendingWorklogs(f.room.id).map(item => item.employeeId)).toEqual(["coder"]);
    expect(service.store.readWorklog("qa")).toHaveLength(1);
    expect(service.store.readWorklog("pm")).toHaveLength(1);
    // Capture the immutable committed payload even if room metadata later changes.
    service.store.updateRoom(f.room.id, { title: "Changed later", memberIds: [] });
    for (let i = 0; i < 3; i++) recoverTeamWorklogs(service.store);
    notices.push(...service.store.listMessages(f.room.id).filter(m => m.content.includes("WORKLOG_RECOVERY_PENDING")).map(m => m.id));
    expect(notices).toHaveLength(1);
    await rename(file, `${file}.blocked`);
    await waitFor(() => service.store.listPendingWorklogs().length === 0);
    expect(service.store.readWorklog("coder")[0]?.title).toBe("Durable delivery");
    expect(service.store.readWorklog("qa")).toHaveLength(1);
    expect(service.store.listMessages(f.room.id).filter(m => m.id === `worklog-recovered:${f.room.id}`)).toHaveLength(1);
    expect(f.notices).toEqual(["pr_merged"]);
  } finally { await f.close(); }
});

test("worklog acknowledgement failures preserve pending delivery and deduplicate beyond profile history", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    const complete = service.store.completeWorklog.bind(service.store);
    service.store.completeWorklog = (roomId, employeeId) => {
      if (employeeId === "coder") throw new Error("database temporarily unavailable");
      complete(roomId, employeeId);
    };
    expect((await service.settleChannel(f.room.id, "merged")).ok).toBe(true);
    expect(service.store.listPendingWorklogs()).toHaveLength(1);
    for (let i = 0; i < 25; i++) service.store.appendWorklog("coder", {
      timestamp: f.room.createdAt, title: `note-${i}`, outcome: "note", summary: "Keep unrelated history",
    });
    const file = join(service.store.employeeDir("coder"), "worklog.jsonl");
    const content = await readFile(file, "utf8");
    service.store.completeWorklog = complete;
    const routes = createTeamRoutes({ service, stream: read => Response.json(read()) });
    const url = new URL(`http://localhost/api/teams/channels/${f.room.id}/recover`);
    const response = await routes(new Request(url, { method: "POST" }), url);
    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({ ok: true });
    expect(service.store.listPendingWorklogs()).toHaveLength(0);
    expect(await readFile(file, "utf8")).toBe(content);
    expect(service.store.readWorklog("coder", 100)).toHaveLength(26);
  } finally { await f.close(); }
});

test("merge state, message and pending member worklogs roll back together", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    const clear = service.store.clearMergeJournal.bind(service.store);
    service.store.clearMergeJournal = () => { throw new Error("checkpoint commit failure"); };
    expect((await service.settleChannel(f.room.id, "merged")).ok).toBe(false);
    expect(service.store.getRoom(f.room.id)?.status).toBe("waiting_pr");
    expect(service.store.listPendingWorklogs()).toHaveLength(0);
    expect(service.store.listMessages(f.room.id)).toHaveLength(0);
    for (const employee of f.room.memberIds) expect(service.store.readWorklog(employee)).toHaveLength(0);
    service.store.clearMergeJournal = clear;
    expect((await service.settleChannel(f.room.id, "merged")).ok).toBe(true);
    for (const employee of f.room.memberIds) expect(service.store.readWorklog(employee)).toHaveLength(1);
  } finally { await f.close(); }
});

test("failed deletion suspends file retries and successful deletion discards all pending worklogs", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    const file = join(service.store.employeeDir("coder"), "worklog.jsonl");
    await mkdir(file, { recursive: true });
    expect((await service.settleChannel(f.room.id, "merged")).ok).toBe(true);
    const remove = service.store.removeWorklogByRoom.bind(service.store);
    service.store.removeWorklogByRoom = roomId => {
      remove(roomId);
      throw new Error("interrupted after file cleanup");
    };
    // Unblock the member file before deletion so existing successful records can be removed.
    await rename(file, `${file}.blocked`);
    expect((await service.deleteChannel(f.room.id)).ok).toBe(false);
    expect(service.store.listPendingWorklogs()).toHaveLength(1);
    recoverTeamWorklogs(service.store);
    for (const employee of f.room.memberIds) expect(service.store.readWorklog(employee)).toHaveLength(0);
    await service.close();
    const restarted = f.service();
    await restarted.getState();
    expect(restarted.store.listPendingWorklogs()).toHaveLength(1);
    for (const employee of f.room.memberIds) expect(restarted.store.readWorklog(employee)).toHaveLength(0);
    expect((await restarted.deleteChannel(f.room.id)).ok).toBe(true);
    expect(restarted.store.getRoom(f.room.id)).toBeUndefined();
    expect(restarted.store.listPendingWorklogs()).toHaveLength(0);
    recoverTeamWorklogs(restarted.store);
    expect(restarted.store.readWorklog("coder")).toHaveLength(0);
  } finally { await f.close(); }
});

test("startup drains old committed channels beyond the recent-room limit without model calls or notices", async () => {
  const f = await fixture();
  try {
    const store = createTeamsStore(f);
    for (let i = 0; i < 105; i++) store.createRoom({ ...f.room, id: `recent-${i}`, status: "closed", updatedAt: "2026-12-01T00:00:00Z" });
    store.settleMergeJournal(f.room.id, { status: "merged", updatedAt: f.room.updatedAt }, {
      id: "committed", roomId: f.room.id, authorKind: "system", authorId: "system", content: "Durable summary", createdAt: f.room.updatedAt,
    });
    expect(store.listRooms().some(room => room.id === f.room.id)).toBe(false);
    store.close();
    const service = f.service();
    await service.getState();
    expect(service.store.listPendingWorklogs()).toHaveLength(0);
    for (const employee of f.room.memberIds) expect(service.store.readWorklog(employee)[0]?.summary).toBe("Durable summary");
    expect(service.store.listMessages(f.room.id)).toHaveLength(1);
    expect(f.notices).toHaveLength(0);
    expect(f.modelCalls).toBe(0);
  } finally { await f.close(); }
});

test("merged worklogs preserve legacy malformed lines and deduplicate a pre-existing record", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    const file = join(service.store.employeeDir("coder"), "worklog.jsonl");
    const legacy = `null\nnot valid json\n${JSON.stringify({ timestamp: f.room.createdAt, title: "legacy", roomId: f.room.id, outcome: "merged", summary: "original" })}`;
    await writeFile(file, legacy);
    expect((await service.settleChannel(f.room.id, "merged")).ok).toBe(true);
    expect(await readFile(file, "utf8")).toBe(legacy);
    service.store.appendWorklog("coder", { timestamp: f.room.createdAt, title: "next", roomId: "another", outcome: "merged", summary: "next" });
    const after = await readFile(file, "utf8");
    expect(after.startsWith(`${legacy}\n`)).toBe(true);
    expect(after.split("\n").filter(line => line.includes('"roomId":"another"'))).toHaveLength(1);
  } finally { await f.close(); }
});
