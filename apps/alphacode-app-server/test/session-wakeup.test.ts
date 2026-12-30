import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeCronFireAt,
  createSessionWakeupManager,
  type DeliveredWakeup,
} from "../src/server/session-wakeup";
import { createLoopTools } from "../src/runtime/loop-tools";
import { loadLoopFile, LOOP_FILE_MAX_BYTES } from "../src/runtime/loop-file";

const noop = () => { /* test stub */ };

test("wakeup clamps delay, replaces duplicate self-paced wakeups, and honors TimerCondition cancellation", async () => {
  const clock = 1_700_000_000_000;
  const delivered: { sessionId: string; wakeup: DeliveredWakeup }[] = [];
  const manager = createSessionWakeupManager({
    now: () => clock,
    coalesceMs: 10,
    onDeliverWakeup(sessionId, wakeup) {
      delivered.push({ sessionId, wakeup });
      return true;
    },
    onChanged: noop,
  });

  try {
    const clampedLow = manager.createWakeup("s1", { delaySeconds: 5, prompt: "check 1" });
    assert.equal(clampedLow.delaySeconds, 60);
    assert.equal(clampedLow.nextFireAt, clock + 60_000);

    // Creating a second self-paced wakeup replaces the first instead of stacking.
    const clampedHigh = manager.createWakeup("s1", { delaySeconds: 99999, prompt: "check 2", reason: "slow poll" });
    assert.equal(clampedHigh.delaySeconds, 3600);
    assert.equal(manager.listLoops("s1").length, 1);

    // Task-bound fallback wakeup cancels automatically when that task finishes.
    const fallback = manager.createWakeup("s1", {
      delaySeconds: 300,
      prompt: "check stuck build",
      timerCondition: "task:bg_1",
    });
    const sticky = manager.createWakeup("s1", {
      delaySeconds: 300,
      prompt: "always remind",
      timerCondition: "never",
    });
    assert.equal(manager.listLoops("s1").length, 2); // fallback + sticky (sticky replaced clampedHigh)
    assert.ok(manager.listLoops("s1").some(l => l.id === fallback.id));

    manager.notifyBackgroundEvent("s1", {
      type: "exited",
      taskId: "bg_1",
      command: "bun test",
      cwd: "/repo",
      isDaemon: false,
      status: "completed",
      exitCode: 0,
      elapsedMs: 1200,
      tail: "ok",
    });
    // Task-bound fallback was auto-cancelled, sticky ("never") survived!
    assert.equal(manager.listLoops("s1").some(l => l.id === fallback.id), false);
    assert.equal(manager.listLoops("s1").some(l => l.id === sticky.id), true);

    await manager.flushBuffered("s1");
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]?.wakeup.trigger.kind, "background_task");
    assert.deepEqual(delivered[0]?.wakeup.trigger.sourceIds, ["bg_1"]);
    assert.equal(delivered[0]?.wakeup.trigger.title, "bun test");
    assert.equal(delivered[0]?.wakeup.trigger.status, "completed");
    assert.equal(delivered[0]?.wakeup.trigger.exitCode, 0);
    assert.equal(delivered[0]?.wakeup.trigger.elapsed, "1s");
  } finally {
    manager.close();
  }
});

test("coalesces multiple simultaneous background exits and ignores normal daemon stop while waking on daemon crash", async () => {
  const delivered: DeliveredWakeup[] = [];
  const notifiedIds: string[] = [];
  const manager = createSessionWakeupManager({
    coalesceMs: 25,
    onDeliverWakeup(_sid, wakeup) {
      delivered.push(wakeup);
      return true;
    },
    onChanged: noop,
    markBackgroundTaskNotified(_sid, taskId) {
      notifiedIds.push(taskId);
      return true;
    },
  });

  try {
    // Normal daemon stop should NOT trigger wakeup.
    manager.notifyBackgroundEvent("s1", {
      type: "exited",
      taskId: "bg_daemon_ok",
      command: "bun run dev",
      cwd: "/repo",
      isDaemon: true,
      status: "killed",
      exitCode: null,
      elapsedMs: 5000,
      tail: "",
    });
    await manager.flushBuffered("s1");
    assert.equal(delivered.length, 0);

    // Two concurrent events (normal bg task + crashed daemon) coalesce into 1 wakeup turn.
    manager.notifyBackgroundEvent("s1", {
      type: "exited",
      taskId: "bg_1",
      command: "bun test",
      cwd: "/repo",
      isDaemon: false,
      status: "completed",
      exitCode: 0,
      elapsedMs: 3000,
      tail: "12 pass",
    });
    manager.notifyBackgroundEvent("s1", {
      type: "exited",
      taskId: "bg_daemon_crash",
      command: "bun run dev",
      cwd: "/repo",
      isDaemon: true,
      status: "failed",
      exitCode: 1,
      elapsedMs: 8000,
      tail: "EADDRINUSE",
    });
    await manager.flushBuffered("s1");
    assert.equal(delivered.length, 1);
    assert.deepEqual(delivered[0]?.trigger.sourceIds, ["bg_1", "bg_daemon_crash"]);
    assert.deepEqual(notifiedIds, ["bg_1", "bg_daemon_crash"]);
  } finally {
    manager.close();
  }
});

test("5m cron anchors under prompt cache TTL, supports 1m intervals, checkCommand zero-token skip, circuit breakers, and handoff restore", async () => {
  let clock = 1_700_000_000_000;
  const delivered: DeliveredWakeup[] = [];
  let checkHash = "hash-v1";
  const manager = createSessionWakeupManager({
    now: () => clock,
    maxConsecutiveAutoWakeups: 2,
    maxConsecutiveLoopFailures: 2,
    onDeliverWakeup(_sid, wakeup) {
      delivered.push(wakeup);
      return true;
    },
    onChanged: noop,
    async runCheckCommand() {
      return { ok: true, hash: checkHash };
    },
  });

  try {
    // 5m interval stays inside 270..285s window when exactTiming is off.
    const fiveMin = computeCronFireAt("abc12345", "every 5m", clock, false);
    assert.ok(fiveMin);
    const deltaSec = (fiveMin.nextFireAt - clock) / 1000;
    assert.ok(deltaSec >= 270 && deltaSec <= 285, `expected 270..285s, got ${deltaSec}`);

    // 1m interval is allowed for session loops.
    const created = manager.createCron("s1", {
      expression: "every 1m",
      prompt: "check deploy",
      exactTiming: true,
      checkCommand: "gh pr checks",
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    // First fire establishes baseline hash and delivers.
    clock += 60_000;
    assert.equal(await manager.tick(clock), 1);
    assert.equal(delivered.length, 1);
    const firstDelivered = delivered[0];
    assert.ok(firstDelivered);
    manager.onWakeupTurnSettled("s1", firstDelivered.trigger, "completed");

    // Second fire with identical checkCommand hash skips LLM call (zero tokens).
    clock += 60_000;
    assert.equal(await manager.tick(clock), 0);
    assert.equal(delivered.length, 1);

    // Third fire with changed hash triggers delivery.
    checkHash = "hash-v2";
    clock += 60_000;
    assert.equal(await manager.tick(clock), 1);
    assert.equal(delivered.length, 2);
    // Settling 2nd consecutive auto wakeup trips circuit breaker (maxConsecutiveAutoWakeups = 2).
    const secondDelivered = delivered[1];
    assert.ok(secondDelivered);
    manager.onWakeupTurnSettled("s1", secondDelivered.trigger, "completed");
    assert.equal(manager.listLoops("s1")[0]?.status, "paused");

    // Resume + Handoff export/restore preserves loop state.
    const resumed = manager.resumeLoop("s1", created.loop.id);
    assert.equal(resumed?.status, "scheduled");
    const exported = manager.exportSessionLoops("s1");
    assert.equal(exported.length, 1);

    const restoredManager = createSessionWakeupManager({
      now: () => clock,
      onDeliverWakeup: () => true,
      onChanged: noop,
    });
    try {
      restoredManager.restoreSessionLoops("s1", exported);
      assert.equal(restoredManager.listLoops("s1").length, 1);
      assert.equal(restoredManager.listLoops("s1")[0]?.id, created.loop.id);
    } finally {
      restoredManager.close();
    }
  } finally {
    manager.close();
  }
});

test("createLoopTools executes wakeup, create, list, and cancel cleanly", async () => {
  const manager = createSessionWakeupManager({
    onDeliverWakeup: () => true,
    onChanged: noop,
  });
  try {
    const tools = createLoopTools({
      createWakeup: input => manager.createWakeup("s1", input),
      createCron: input => manager.createCron("s1", input),
      listLoops: () => manager.listLoops("s1"),
      pauseLoop: id => manager.pauseLoop("s1", id),
      resumeLoop: id => manager.resumeLoop("s1", id),
      cancelLoop: id => manager.cancelLoop("s1", id),
      cancelAllLoops: () => manager.cancelAllLoops("s1"),
    });
    const byName = new Map(tools.map(t => [t.info.name, t]));
    const signal = new AbortController().signal;
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const tool = byName.get(name);
      assert.ok(tool, `missing tool ${name}`);
      const prepared = await tool.prepare(args as Parameters<typeof tool.prepare>[0], signal);
      assert.ok(prepared.execute, `missing execute on ${name}`);
      const ctx = {} as Parameters<typeof prepared.execute>[0];
      return JSON.parse(await prepared.execute(ctx));
    };

    const wRes = await callTool("loop_wakeup", { delaySeconds: 200, prompt: "check ci", reason: "CI wait" });
    assert.equal(wRes.ok, true);
    assert.equal(wRes.data.cacheWarm, true);

    const cRes = await callTool("loop_create", { expression: "every 5m", prompt: "review pr" });
    assert.equal(cRes.ok, true);

    const lRes = await callTool("loop_list", {});
    assert.equal(lRes.data.count, 2);

    const xRes = await callTool("loop_cancel", { all: true });
    assert.equal(xRes.ok, true);
    assert.equal(xRes.data.removed, 2);
  } finally {
    manager.close();
  }
});

test("loadLoopFile honors project trust boundary, precedence, and 25KB truncation", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-loop-file-"));
  const cwd = join(root, "repo");
  const configDir = join(root, "home-alphacode");
  try {
    await mkdir(join(cwd, ".alphacode"), { recursive: true });
    await mkdir(configDir, { recursive: true });
    await writeFile(join(cwd, ".alphacode", "loop.md"), "project loop content", "utf8");
    await writeFile(join(configDir, "loop.md"), "user loop content", "utf8");

    // Untrusted project falls back to user loop.md.
    const untrusted = await loadLoopFile({ cwd, configDir, projectTrusted: false });
    assert.equal(untrusted?.scope, "user");
    assert.equal(untrusted?.content, "user loop content");

    // Trusted project prefers .alphacode/loop.md.
    const trusted = await loadLoopFile({ cwd, configDir, projectTrusted: true });
    assert.equal(trusted?.scope, "project");
    assert.equal(trusted?.content, "project loop content");

    // Oversized file truncates at LOOP_FILE_MAX_BYTES.
    await writeFile(join(cwd, ".alphacode", "loop.md"), "x".repeat(LOOP_FILE_MAX_BYTES + 500), "utf8");
    const big = await loadLoopFile({ cwd, configDir, projectTrusted: true });
    assert.equal(big?.truncated, true);
    assert.equal(Buffer.byteLength(big?.content ?? "", "utf8"), LOOP_FILE_MAX_BYTES);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("monitor events format trigger.kind=monitor, skip already-consumed seqs (MON-2), and surface monitor_expired re-arm guidance", async () => {
  const delivered: DeliveredWakeup[] = [];
  const acked: Array<{ taskId: string; seq?: number }> = [];
  const consumedSeqs = new Set<string>(["bg_1:1"]);
  const manager = createSessionWakeupManager({
    coalesceMs: 10,
    onDeliverWakeup(_sid, wakeup) {
      delivered.push(wakeup);
      return true;
    },
    onChanged: noop,
    isBackgroundEventPending(_sid, taskId, seq) {
      return !consumedSeqs.has(`${taskId}:${seq ?? ""}`);
    },
    markBackgroundTaskNotified(_sid, taskId, seq) {
      acked.push({ taskId, seq });
      consumedSeqs.add(`${taskId}:${seq ?? ""}`);
      return true;
    },
  });

  try {
    // seq=1 was already consumed mid-turn by beforeModel -> flush must skip it completely!
    manager.notifyBackgroundEvent("s1", {
      type: "monitor_lines",
      seq: 1,
      taskId: "bg_1",
      command: "tail -f app.log",
      cwd: "/repo",
      label: "watch app.log",
      lines: ["ERROR: already seen in beforeModel"],
      droppedLines: 0,
      eventCount: 1,
      maxEvents: 30,
      elapsedMs: 1200,
    });
    const skipped = await manager.flushBuffered("s1");
    assert.equal(skipped, false);
    assert.equal(delivered.length, 0);

    // seq=2 is still pending -> delivered with trigger.kind === "monitor" and acked with seq=2.
    manager.notifyBackgroundEvent("s1", {
      type: "monitor_lines",
      seq: 2,
      taskId: "bg_1",
      command: "tail -f app.log",
      cwd: "/repo",
      label: "watch app.log",
      lines: ["ERROR: connection reset", "WARN: retrying"],
      droppedLines: 3,
      eventCount: 2,
      maxEvents: 30,
      elapsedMs: 2500,
    });
    const sentLines = await manager.flushBuffered("s1");
    assert.equal(sentLines, true);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]?.trigger.kind, "monitor");
    assert.deepEqual(delivered[0]?.trigger.sourceIds, ["bg_1"]);
    assert.match(delivered[0]?.input ?? "", /\[Monitor Event: bg_1 — watch app\.log\]/);
    assert.match(delivered[0]?.input ?? "", /3 additional lines omitted/);
    assert.deepEqual(acked, [{ taskId: "bg_1", seq: 2 }]);

    // seq=3 expiry notice includes re-arm guidance.
    manager.notifyBackgroundEvent("s1", {
      type: "monitor_expired",
      seq: 3,
      taskId: "bg_1",
      command: "tail -f app.log",
      cwd: "/repo",
      label: "watch app.log",
      reason: "timeout",
      elapsedMs: 300_000,
      eventCount: 2,
      maxEvents: 30,
      tail: "WARN: retrying",
    });
    const sentExpired = await manager.flushBuffered("s1");
    assert.equal(sentExpired, true);
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1]?.trigger.kind, "monitor");
    assert.match(delivered[1]?.input ?? "", /\[Monitor Stopped: bg_1 — watch app\.log\]/);
    assert.match(delivered[1]?.input ?? "", /re-arm with a new `monitor` call/);
    assert.deepEqual(acked, [{ taskId: "bg_1", seq: 2 }, { taskId: "bg_1", seq: 3 }]);
  } finally {
    manager.close();
  }
});
