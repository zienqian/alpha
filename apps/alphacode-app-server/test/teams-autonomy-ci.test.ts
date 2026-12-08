import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAutonomyEngine } from "../src/teams/autonomy";
import { ciFingerprint } from "../src/teams/ci-dispatch";
import { createGhBridge, type GhFailedRun } from "../src/teams/gh-bridge";
import { createTeamsStore } from "../src/teams/store";
import type { TeamRoomRecord } from "../src/teams/contracts";

const run = (id: number, patch: Partial<GhFailedRun> = {}): GhFailedRun => ({ id, attempt: 1, headSha: "commit-a",
  workflowName: "CI", headBranch: "main", title: "CI failure", url: `https://github.com/acme/alpha/actions/runs/${id}`,
  createdAt: new Date().toISOString(), ...patch });
const failureLog = (message = "Error: missing module alpha", second = "00") => `test\tRun tests\t2026-11-06T12:00:${second}.1234567Z ${message}\n`;

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "alpha-ci-patrol-"));
  const storeOptions = { databasePath: join(root, "sessions.db"), configDirectory: root };
  let store = createTeamsStore(storeOptions);
  let observed: GhFailedRun[] = [];
  const logs = new Map<string, string>();
  let sequence = 0;
  let logCalls = 0;
  const gh = {
    ...createGhBridge({ runner: async (_cwd, args) => {
      if (args[0] === "run" && args[1] === "list") {
        expect(args.at(-1)).toContain("headSha");
        expect(args.at(-1)).toContain("attempt");
        return { exitCode: 0, stderr: "", stdout: JSON.stringify(observed.map(item => ({ ...item, databaseId: item.id, displayTitle: item.title }))) };
      }
      if (args[0] === "run" && args[1] === "view") {
        logCalls++;
        const attemptIndex = args.indexOf("--attempt");
        const attempt = attemptIndex < 0 ? "1" : args[attemptIndex + 1];
        const log = logs.get(`${args[2]}:${attempt}`);
        return { exitCode: log ? 0 : 1, stderr: "", stdout: log ?? "" };
      }
      throw new Error(`Unexpected GitHub command: ${args.join(" ")}`);
    } }),
    isAvailable: async () => true,
    detectRepo: async () => "acme/alpha",
    listOpenBugIssues: async () => [],
  };
  function engine(hooks: { before?: () => Promise<void>; after?: (room: TeamRoomRecord) => void } = {}) {
    const currentStore = store;
    return createAutonomyEngine({ store: currentStore, gh,
      listProjects: () => [{ projectId: "alpha", workspaceRoot: root }],
      launchChannel: async input => {
        await hooks.before?.();
        const room = currentStore.createRoom({ ...input, id: `ch-${++sequence}`, kind: "channel", status: "running",
          memberIds: ["pm", "coder", "qa"], artifacts: [], turnsUsed: 0, maxTurns: 16,
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
        hooks.after?.(room);
        return room;
      } });
  }
  engine().updateConfig({ enabled: true, dailyMaxProposals: 5 });
  return { engine, logs, get store() { return store; }, get observed() { return observed; },
    set observed(value: GhFailedRun[]) { observed = value; }, logCalls: () => logCalls,
    restart() { store.close(); store = createTeamsStore(storeOptions); },
    async dispose() { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } };
}

test("三次相同失败证据只派一项任务，归并三条凭据；重启和完成后历史事件不重派", async () => {
  const fx = await fixture();
  try {
    fx.observed = [run(101), run(102), run(103)];
    for (let index = 0; index < 3; index++) fx.logs.set(`${101 + index}:1`, failureLog(undefined, `0${index}`));
    const first = await fx.engine().runPatrol();
    expect(first.launchedChannels).toHaveLength(1);
    expect(first.config.todayProposalCount).toBe(1);
    const roomId = first.launchedChannels[0]!.roomId;
    expect(fx.store.getRoom(roomId)?.goal?.match(/\[autonomy-ci:/g)).toHaveLength(3);
    fx.restart();
    expect((await fx.engine().runPatrol()).launchedChannels).toHaveLength(0);
    fx.store.updateRoom(roomId, { status: "merged" });
    const calls = fx.logCalls();
    fx.observed = [];
    expect((await fx.engine().runPatrol()).launchedChannels).toHaveLength(0);
    expect(fx.logCalls()).toBe(calls);
    expect(fx.store.listRooms({ kind: "channel" })).toHaveLength(1);
  } finally { await fx.dispose(); }
});

test("独立失败保持排队：不同错误、不同提交均不误并，退出最近三条窗口后仍可派工", async () => {
  const fx = await fixture();
  try {
    fx.observed = [run(201), run(202), run(203, { headSha: "commit-b" })];
    fx.logs.set("201:1", failureLog());
    fx.logs.set("202:1", failureLog("TypeError: independent regression"));
    fx.logs.set("203:1", failureLog());
    const first = await fx.engine().runPatrol();
    expect(first.launchedChannels).toHaveLength(1);
    expect(fx.store.getRoom(first.launchedChannels[0]!.roomId)?.goal?.match(/\[autonomy-ci:/g)).toHaveLength(1);
    fx.observed = [];
    expect((await fx.engine().runPatrol()).launchedChannels).toHaveLength(0);
    fx.store.updateRoom(first.launchedChannels[0]!.roomId, { status: "merged" });
    fx.restart();
    const second = await fx.engine().runPatrol();
    expect(second.launchedChannels.map(channel => channel.sourceKey)).toEqual(["ci:acme/alpha#202"]);
    fx.store.updateRoom(second.launchedChannels[0]!.roomId, { status: "merged" });
    const third = await fx.engine().runPatrol();
    expect(third.launchedChannels.map(channel => channel.sourceKey)).toEqual(["ci:acme/alpha#203"]);
    expect(third.config.todayProposalCount).toBe(3);
  } finally { await fx.dispose(); }
});

test("同标题但缺少失败证据不能认定同根因，三条未知失败分别保留", async () => {
  const fx = await fixture();
  try {
    fx.observed = [run(301), run(302), run(303)];
    for (let index = 0; index < 3; index++) {
      const result = await fx.engine().runPatrol();
      expect(result.launchedChannels).toHaveLength(1);
      fx.store.updateRoom(result.launchedChannels[0]!.roomId, { status: "merged" });
    }
    expect(fx.store.listRooms({ kind: "channel" })).toHaveLength(3);
  } finally { await fx.dispose(); }
});

for (const status of ["failed", "closed"] as const) {
  test(`已有任务 ${status} 后可重试；重试活跃时不重复派工`, async () => {
    const fx = await fixture();
    try {
      fx.observed = [run(401)];
      const first = await fx.engine().runPatrol();
      fx.store.updateRoom(first.launchedChannels[0]!.roomId, { status });
      fx.restart();
      const retry = await fx.engine().runPatrol();
      expect(retry.launchedChannels).toHaveLength(1);
      expect(retry.config.todayProposalCount).toBe(2);
      expect((await fx.engine().runPatrol()).launchedChannels).toHaveLength(0);
      expect(fx.store.getRoom(first.launchedChannels[0]!.roomId)?.status).toBe(status);
    } finally { await fx.dispose(); }
  });
}

test("派工前异常不消费配额且释放巡检锁；房间已持久化后异常不重派并恢复配额", async () => {
  const fx = await fixture();
  try {
    fx.observed = [run(501)];
    await expect(fx.engine({ before: async () => { throw new Error("allocation failed"); } }).runPatrol()).rejects.toThrow("allocation failed");
    expect(fx.engine().getConfig().todayProposalCount).toBe(0);
    await expect(fx.engine({ after: () => { throw new Error("interrupted after room creation"); } }).runPatrol()).rejects.toThrow("interrupted");
    fx.restart();
    const recovery = await fx.engine().runPatrol();
    expect(recovery.launchedChannels).toHaveLength(0);
    expect(recovery.config.todayProposalCount).toBe(1);
    expect(fx.store.listRooms({ kind: "channel" })).toHaveLength(1);
  } finally { await fx.dispose(); }
});

test("两个引擎并发巡检不重复占用同一项目任务或配额", async () => {
  const fx = await fixture();
  let release: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered: (() => void) | undefined;
  const started = new Promise<void>(resolve => { entered = resolve; });
  try {
    fx.observed = [run(601)];
    const first = fx.engine({ before: async () => { entered?.(); await gate; } }).runPatrol();
    await started;
    const second = await fx.engine().runPatrol({ force: true });
    expect(second.skippedReason).toBe("patrol_in_progress");
    release?.();
    expect((await first).launchedChannels).toHaveLength(1);
    expect(fx.engine().getConfig().todayProposalCount).toBe(1);
    expect(fx.store.listRooms({ kind: "channel" })).toHaveLength(1);
  } finally { release?.(); await fx.dispose(); }
});

test("同一 run 的新 attempt 若出现独立错误，仍须独立处理", async () => {
  const fx = await fixture();
  try {
    fx.observed = [run(701)];
    fx.logs.set("701:1", failureLog());
    const first = await fx.engine().runPatrol();
    fx.store.updateRoom(first.launchedChannels[0]!.roomId, { status: "merged" });
    fx.observed = [run(701, { attempt: 2 })];
    fx.logs.set("701:2", failureLog("AssertionError: new regression"));
    expect((await fx.engine().runPatrol()).launchedChannels).toHaveLength(1);
  } finally { await fx.dispose(); }
});

test("事件指纹保留项目仓库、分支、提交和失败正文差异，仅去掉 gh 传输时间戳", () => {
  const original = run(801);
  expect(ciFingerprint("acme/alpha", original, failureLog())).toBe(ciFingerprint("acme/alpha", run(802), failureLog(undefined, "09")));
  for (const other of [run(802, { headBranch: "feature" }), run(802, { headSha: "commit-b" }), run(802, { workflowName: "release" })]) {
    expect(ciFingerprint("acme/alpha", original, failureLog())).not.toBe(ciFingerprint("acme/alpha", other, failureLog()));
  }
  expect(ciFingerprint("other/repo", original, failureLog())).not.toBe(ciFingerprint("acme/alpha", original, failureLog()));
  expect(ciFingerprint("acme/alpha", original, failureLog("bad value 2026-11-06T12:00:00.000Z payload"))).not.toBe(
    ciFingerprint("acme/alpha", original, failureLog("bad value 2026-11-06T12:00:01.000Z payload")));
});

test("默认关闭巡检；巡检过程中用户暂停配置不会被最终状态保存覆盖", async () => {
  const fx = await fixture();
  try {
    const engine = fx.engine({ after: () => fx.engine().updateConfig({ enabled: false }) });
    fx.observed = [run(901)];
    const result = await engine.runPatrol();
    expect(result.launchedChannels).toHaveLength(1);
    expect(result.config.enabled).toBe(false);
    expect((await engine.runPatrol()).skippedReason).toBe("autonomy_disabled");
    fx.store.setMeta("autonomy_config", "{}");
    expect(fx.engine().getConfig().enabled).toBe(false);
  } finally { await fx.dispose(); }
});
