import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createRegistry } from "../src/server/storage";
import { createTeamsService } from "../src/teams/coordinator";
import { createTeamCultureRecovery } from "../src/teams/culture-recovery";
import { createGhBridge } from "../src/teams/gh-bridge";
import { createTeamsStore } from "../src/teams/store";
import { distillCultureFromOutcome } from "../src/teams/taste";
import { textResponse, waitFor } from "./helpers";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "alpha-teams-culture-"));
  const databasePath = join(root, "sessions.db");
  const configDirectory = join(root, "config");
  const registry = await createRegistry(databasePath, root);
  const store = createTeamsStore({ databasePath, configDirectory });
  const now = "2026-01-01T00:00:00.000Z";
  const room = store.createRoom({ id: "channel", kind: "channel", title: "Reliable feedback", origin: "user", status: "waiting_pr",
    memberIds: ["coder"], artifacts: [], turnsUsed: 0, maxTurns: 16, createdAt: now, updatedAt: now });
  store.close();
  const services: ReturnType<typeof createTeamsService>[] = [];
  let modelCalls = 0;
  const notices: string[] = [];
  return { root, databasePath, configDirectory, room, notices, get modelCalls() { return modelCalls; },
    service(prPollIntervalMs = 60_000, reply?: () => Promise<Response>) {
      if (reply) registry.configs.set("offline", { workspaceRoot: root, databasePath, configDirectory,
        modelId: "offline-model", baseURL: "https://offline.invalid/v1", apiKeyEnv: "UNUSED", noAuth: true });
      const service = createTeamsService({ instanceId: "culture", databasePath, configDirectory, directory: root, registry,
        prPollIntervalMs, ghBridge: { ...createGhBridge(), isAvailable: async () => false },
        onChannelNotice: notice => { notices.push(notice.kind); },
        providerOverride: () => {
          modelCalls++;
          if (reply) return { fetch: Object.assign(async () => reply(), { preconnect: fetch.preconnect }) };
          throw new Error("offline model");
        } });
      services.push(service);
      return service;
    },
    async crash(hook: string) {
      const moduleUrl = (relative: string) => JSON.stringify(new URL(relative, import.meta.url).href);
      const script = join(root, "crash.ts");
      await writeFile(script, `
        import { createTeamsService } from ${moduleUrl("../src/teams/coordinator.ts")};
        import { createRegistry } from ${moduleUrl("../src/server/storage.ts")};
        const registry = await createRegistry(${JSON.stringify(databasePath)}, ${JSON.stringify(root)});
        const service = createTeamsService({ instanceId: "crash", databasePath: ${JSON.stringify(databasePath)},
          directory: ${JSON.stringify(root)}, configDirectory: ${JSON.stringify(configDirectory)}, registry,
          providerOverride: () => { throw new Error("offline model"); } });
        await service.getState();
        ${hook}
        await service.settleChannel("channel", "closed", "重要配置必须保留用户的显式选择");
        process.exit(1);
      `);
      const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect({ code, stderr }).toEqual({ code: 86, stderr: "" });
    },
    async close() {
      for (const service of services) await service.close();
      await registry.close();
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("alpha-teams-culture-")) throw new Error("Unsafe cleanup");
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test("closing feedback survives process exit after terminal state commit", async () => {
  const f = await fixture();
  try {
    await f.crash(`const settle = service.store.settleClosureJournal.bind(service.store);
      service.store.settleClosureJournal = (...args) => { settle(...args); process.exit(86); };`);
    const service = f.service();
    await service.getState();
    expect(service.store.getRoom(f.room.id)?.status).toBe("closed");
    expect(service.store.readCulture()).toContain("重要配置必须保留用户的显式选择");
    const saved = await readFile(service.store.culturePath, "utf8");
    await service.close();
    const restarted = f.service();
    await restarted.getState();
    await restarted.settleChannel(f.room.id, "closed", "不应替换原反馈");
    expect(await readFile(restarted.store.culturePath, "utf8")).toBe(saved);
    expect(f.modelCalls).toBe(0);
    expect(f.notices).toHaveLength(0);
  } finally { await f.close(); }
});

test("concurrent culture generation preserves rules and manual edits committed while awaiting the model", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    let release: (rule: string) => void = () => { throw new Error("Model has not started"); };
    const pending = distillCultureFromOutcome({ store: service.store, room: f.room, outcome: "closed", feedback: "第一项反馈",
      askModel: () => new Promise(resolve => { release = resolve; }) });
    await distillCultureFromOutcome({ store: service.store, room: f.room, outcome: "closed", feedback: "第二项反馈",
      askModel: async () => "所有文件写入都必须保留既有内容" });
    service.store.writeCulture(`${service.store.readCulture().trim()}\n- 用户手工加入的团队规则`);
    release("所有配置变更都需要回归验证");
    await pending;
    expect(service.store.readCulture()).toContain("所有配置变更都需要回归验证");
    expect(service.store.readCulture()).toContain("所有文件写入都必须保留既有内容");
    expect(service.store.readCulture()).toContain("用户手工加入的团队规则");
  } finally { await f.close(); }
});

for (const [stage, hook, expected] of [
  ["closure intent", `const save = service.store.saveClosureJournal.bind(service.store);
    service.store.saveClosureJournal = (...args) => { save(...args); process.exit(86); };`, "重要配置必须保留用户的显式选择"],
  ["model claim", `const claim = service.store.claimCultureGeneration.bind(service.store);
    service.store.claimCultureGeneration = (...args) => { claim(...args); process.exit(86); };`, "重要配置必须保留用户的显式选择"],
  ["generated result", `const save = service.store.saveCultureRule.bind(service.store);
    service.store.saveCultureRule = (id) => { save(id, "已生成结果必须跨重启精确保留"); process.exit(86); };`, "已生成结果必须跨重启精确保留"],
  ["file replacement", `const write = service.store.writeCulture.bind(service.store);
    service.store.writeCulture = (...args) => { write(...args); process.exit(86); };`, "重要配置必须保留用户的显式选择"],
]) {
  test(`culture recovery survives independent process exit after ${stage}`, async () => {
    const f = await fixture();
    try {
      if (!hook || !expected) throw new Error("Missing crash fixture");
      await f.crash(hook);
      const service = f.service();
      await service.getState();
      expect(service.store.getRoom(f.room.id)?.status).toBe("closed");
      expect(service.store.listPendingCulture()).toHaveLength(0);
      expect(service.store.readCulture().split(expected)).toHaveLength(2);
      expect(service.store.listMessages(f.room.id).filter(m => m.id === `culture-complete:${f.room.id}`)).toHaveLength(1);
      if (stage === "closure intent") await service.settleChannel(f.room.id, "closed", "不要替换原反馈");
      expect(service.store.readCulture().split(expected)).toHaveLength(2);
      expect(f.modelCalls).toBe(0);
      expect(f.notices).toHaveLength(0);
    } finally { await f.close(); }
  });
}

test("failed culture writes retry on the real periodic timer without changing the completed outcome", async () => {
  const f = await fixture();
  try {
    const service = f.service(20);
    await service.getState();
    const write = service.store.writeCulture.bind(service.store);
    service.store.writeCulture = () => { throw new Error("disk full"); };
    expect((await service.settleChannel(f.room.id, "closed", "保持所有输入配置完整一致")).ok).toBe(true);
    expect(service.store.getRoom(f.room.id)?.status).toBe("closed");
    expect(service.store.listPendingCulture()[0]?.phase).toBe("ready");
    const calls = f.modelCalls;
    await service.settleChannel(f.room.id, "closed");
    await service.recoverChannel(f.room.id);
    expect(service.store.listMessages(f.room.id).filter(m => m.id === `culture-pending:${f.room.id}`)).toHaveLength(1);
    service.store.writeCulture = write;
    await waitFor(() => service.store.listPendingCulture().length === 0);
    expect(service.store.readCulture()).toContain("保持所有输入配置完整一致");
    expect(service.store.listMessages(f.room.id).filter(m => m.id === `culture-complete:${f.room.id}`)).toHaveLength(1);
    expect(f.modelCalls).toBe(calls);
    expect(f.notices).toEqual(["pr_closed"]);
  } finally { await f.close(); }
});

test("reconciliation skips active model generation and applies to the latest file without duplicate requests", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    let release: (rule: string) => void = () => { throw new Error("Model has not started"); };
    let calls = 0;
    const recovery = createTeamCultureRecovery(service.store, () => { calls++; return new Promise(resolve => { release = resolve; }); });
    service.store.prepareCultureOutcome(f.room, "closed", "等待模型精炼的反馈");
    service.store.updateRoom(f.room.id, { status: "closed" });
    const task = recovery.distill(f.room.id);
    recovery.recover();
    await recovery.distill(f.room.id);
    expect(calls).toBe(1);
    expect(service.store.listPendingCulture()[0]?.phase).toBe("generating");
    service.store.writeCulture(`${service.store.readCulture().trim()}\n- 等待期间人工添加的规则`);
    release("在修改共享配置前重新读取最新内容");
    await task;
    expect(service.store.readCulture()).toContain("等待期间人工添加的规则");
    expect(service.store.readCulture()).toContain("在修改共享配置前重新读取最新内容");
    expect(service.store.readCulture()).not.toContain("等待模型精炼的反馈");
    recovery.recover();
    await recovery.distill(f.room.id);
    expect(calls).toBe(1);
  } finally { await f.close(); }
});

test("acknowledgement rolls back with its message and replay does not rewrite an applied rule", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    const append = service.store.appendMessage.bind(service.store);
    service.store.appendMessage = message => {
      const result = append(message);
      if (message.id.startsWith("culture-complete:")) throw new Error("commit failed");
      return result;
    };
    await service.settleChannel(f.room.id, "closed", "反馈处理必须有清晰的恢复结果");
    expect(service.store.getMessage(`culture-complete:${f.room.id}`)).toBeUndefined();
    expect(service.store.listPendingCulture()[0]?.phase).toBe("ready");
    const saved = await readFile(service.store.culturePath, "utf8");
    let writes = 0;
    const write = service.store.writeCulture.bind(service.store);
    service.store.writeCulture = markdown => { writes++; write(markdown); };
    service.store.appendMessage = append;
    expect((await service.recoverChannel(f.room.id)).ok).toBe(true);
    expect(service.store.listPendingCulture()).toHaveLength(0);
    expect(await readFile(service.store.culturePath, "utf8")).toBe(saved);
    expect(writes).toBe(0);
    expect(service.store.getMessage(`culture-complete:${f.room.id}`)).toBeDefined();
  } finally { await f.close(); }
});

test("unreadable culture is not replaced with defaults and one failed channel does not starve others", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    const original = service.store.readCulture();
    await rename(service.store.culturePath, `${service.store.culturePath}.saved`);
    await mkdir(service.store.culturePath);
    expect(() => service.store.readCulture()).toThrow();
    expect((await service.settleChannel(f.room.id, "closed", "不得覆盖无法读取的用户配置")).ok).toBe(true);
    expect(service.store.listPendingCulture()).toHaveLength(1);
    await rename(service.store.culturePath, `${service.store.culturePath}.blocked`);
    await rename(`${service.store.culturePath}.saved`, service.store.culturePath);
    const second = service.store.createRoom({ ...f.room, id: "second", status: "closed" });
    service.store.prepareCultureOutcome(second, "closed", "其他频道应继续完成反馈补记");
    const complete = service.store.completeCulture.bind(service.store);
    service.store.completeCulture = id => { if (id === f.room.id) throw new Error("first ack blocked"); complete(id); };
    const recovery = createTeamCultureRecovery(service.store, async () => { throw new Error("unexpected model"); });
    recovery.recover();
    expect(service.store.listPendingCulture().map(entry => entry.roomId)).toEqual([f.room.id]);
    expect(service.store.readCulture()).toContain(original.trim());
    expect(service.store.readCulture()).toContain("其他频道应继续完成反馈补记");
    service.store.completeCulture = complete;
    recovery.recover();
    expect(service.store.listPendingCulture()).toHaveLength(0);
  } finally { await f.close(); }
});

test("pending deletes suppress feedback and deletion removes pending and completed receipts", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    const second = service.store.createRoom({ ...f.room, id: "second" });
    await service.settleChannel(second.id, "closed", "已经完成的团队规则应继续保留");
    service.store.prepareCultureOutcome(f.room, "closed", "删除后不能复生的待办反馈");
    service.store.updateRoom(f.room.id, { status: "closed" });
    service.store.saveClosureJournal({ roomId: f.room.id, action: "delete", phase: "prepared" });
    const recovery = createTeamCultureRecovery(service.store, async () => { throw new Error("unexpected model"); });
    recovery.recover();
    expect(service.store.readCulture()).not.toContain("删除后不能复生的待办反馈");
    expect(service.store.listPendingCulture()).toHaveLength(1);
    expect((await service.deleteChannel(f.room.id)).ok).toBe(true);
    expect((await service.deleteChannel(second.id)).ok).toBe(true);
    expect(service.store.listPendingCulture()).toHaveLength(0);
    recovery.recover();
    expect(service.store.readCulture()).toContain("已经完成的团队规则应继续保留");
    // Reusing an id after deletion must not inherit its old completed receipt.
    service.store.createRoom({ ...second, status: "waiting_pr" });
    await service.settleChannel(second.id, "closed", "新频道的反馈必须正常处理");
    expect(service.store.readCulture()).toContain("新频道的反馈必须正常处理");
  } finally { await f.close(); }
});

test("closure intention and feedback are atomic and recovery scans beyond the recent channel page", async () => {
  const f = await fixture();
  try {
    const service = f.service();
    await service.getState();
    const prepare = service.store.prepareCultureOutcome.bind(service.store);
    service.store.prepareCultureOutcome = (...args) => { prepare(...args); throw new Error("intent transaction failed"); };
    expect((await service.settleChannel(f.room.id, "closed", "不能只提交一半的关闭意图")).ok).toBe(false);
    expect(service.store.listClosureJournals()).toHaveLength(0);
    expect(service.store.listPendingCulture()).toHaveLength(0);
    expect(service.store.getRoom(f.room.id)?.status).toBe("waiting_pr");
    service.store.prepareCultureOutcome = prepare;
    for (let i = 0; i < 105; i++) service.store.createRoom({ ...f.room, id: `new-${i}`, status: "closed" });
    prepare(f.room, "closed", "最早的频道反馈同样需要补记");
    service.store.updateRoom(f.room.id, { status: "closed" });
    await service.close();
    const restarted = f.service();
    await restarted.getState();
    expect(restarted.store.readCulture()).toContain("最早的频道反馈同样需要补记");
    expect(restarted.store.listPendingCulture()).toHaveLength(0);
    expect(f.modelCalls).toBe(0);
  } finally { await f.close(); }
});

test("settlement owns culture generation through shutdown and blocks deletion and duplicate model requests", async () => {
  const f = await fixture();
  let release: (response: Response) => void = () => { throw new Error("Model has not started"); };
  let released = false;
  let closing: Promise<void> | undefined;
  try {
    let requests = 0;
    const service = f.service(10, () => { requests++; return new Promise(resolve => { release = resolve; }); });
    await service.getState();
    const task = service.settleChannel(f.room.id, "merged", "模型请求期间不要结束服务");
    await waitFor(() => requests === 1);
    expect(service.hasActiveWork()).toBe(true);
    expect(service.store.listPendingCulture()[0]?.phase).toBe("generating");
    const duplicate = service.settleChannel(f.room.id, "merged", "重复请求不能替换反馈");
    expect((await service.deleteChannel(f.room.id)).ok).toBe(false);
    expect((await service.recoverChannel(f.room.id)).ok).toBe(false);
    // Let the actual 10ms reconciliation timer tick while generation is active.
    await Bun.sleep(35);
    expect(service.store.listPendingCulture()[0]?.phase).toBe("generating");
    expect(requests).toBe(1);
    let finished = false;
    closing = service.close().then(() => { finished = true; });
    await Bun.sleep(20);
    expect(finished).toBe(false);
    release(textResponse("服务退出前必须等待已接收的操作完成"));
    released = true;
    expect((await task).ok).toBe(true);
    expect((await duplicate).ok).toBe(true);
    await closing;
    const restarted = f.service();
    await restarted.getState();
    expect(restarted.store.readCulture()).toContain("服务退出前必须等待已接收的操作完成");
    expect(restarted.store.listPendingCulture()).toHaveLength(0);
    expect(requests).toBe(1);
    expect(f.notices).toEqual(["pr_merged"]);
  } finally {
    if (!released) release(textResponse("NONE"));
    await closing;
    await f.close();
  }
});

test("a persisted no-rule result is completed without rewriting culture or asking again", async () => {
  const f = await fixture();
  try {
    const service = f.service(60_000, async () => textResponse("NONE"));
    await service.getState();
    const original = service.store.readCulture();
    expect((await service.settleChannel(f.room.id, "merged", "本次验收通过")).ok).toBe(true);
    expect(service.store.readCulture()).toBe(original);
    expect(service.store.listPendingCulture()).toHaveLength(0);
    expect(service.store.getMessage(`culture-complete:${f.room.id}`)?.content).toContain("未新增");
    expect(f.modelCalls).toBe(1);
    await service.settleChannel(f.room.id, "merged", "重复反馈");
    await service.recoverChannel(f.room.id);
    expect(f.modelCalls).toBe(1);
    expect(service.store.readCulture()).toBe(original);
  } finally { await f.close(); }
});
