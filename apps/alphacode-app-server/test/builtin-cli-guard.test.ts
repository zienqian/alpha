import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeBgCommandInterceptor } from "../src/bg-cli";
import { detectBuiltinCliNamespaceInCommand } from "../src/builtin-cli-parse";
import { createRuntimeLoopCommandInterceptor } from "../src/loop-cli";
import { createRuntimePlanCommandInterceptor } from "../src/plan-cli";
import { createTeamEmployeeCommandInterceptor } from "../src/team-cli";
import { startServer } from "../src/server/server";
import { serverPaths } from "../src/server/storage";
import { sessionNamespace } from "../src/runtime/create-runtime";
import { inferWakeupTrigger, restoreMessages } from "../src/runtime/history";

describe("builtin virtual CLI fallthrough guard", () => {
  test("detectBuiltinCliNamespaceInCommand catches chained/piped/multiline virtual CLI invocations without false positives", () => {
    expect(detectBuiltinCliNamespaceInCommand("alphacode bg list; exit $LASTEXITCODE")).toBe("bg");
    expect(detectBuiltinCliNamespaceInCommand("alphacode bg list\nexit $LASTEXITCODE")).toBe("bg");
    expect(detectBuiltinCliNamespaceInCommand("alphacode.exe bg list")).toBe("bg");
    expect(detectBuiltinCliNamespaceInCommand('C:\\tools\\bin\\alphacode.exe bg list')).toBe("bg");
    expect(detectBuiltinCliNamespaceInCommand("echo hi && alphacode loop list")).toBe("loop");
    expect(detectBuiltinCliNamespaceInCommand("alphacode plan show | head -n 5")).toBe("plan");
    expect(detectBuiltinCliNamespaceInCommand("alphacode ch agent list | head")).toBe("ch");
    expect(detectBuiltinCliNamespaceInCommand("alphacode team ask coder hi; exit 0")).toBe("team");
    expect(detectBuiltinCliNamespaceInCommand("alphacode swarm status && echo ok")).toBe("swarm");
    expect(detectBuiltinCliNamespaceInCommand("& alphacode bg list; exit $LASTEXITCODE")).toBe("bg");

    // Quoted references, search commands, and real terminal CLI subcommands must not be blocked.
    expect(detectBuiltinCliNamespaceInCommand('rg "alphacode bg list" apps/')).toBeUndefined();
    expect(detectBuiltinCliNamespaceInCommand("git commit -m 'fix alphacode bg list'")).toBeUndefined();
    expect(detectBuiltinCliNamespaceInCommand('echo "alphacode loop list"')).toBeUndefined();
    expect(detectBuiltinCliNamespaceInCommand("git status; echo 'alphacode plan show'")).toBeUndefined();
    expect(detectBuiltinCliNamespaceInCommand("alphacode schedule list | head")).toBeUndefined();
    expect(detectBuiltinCliNamespaceInCommand('alphacode exec "check bg list"')).toBeUndefined();
  });

  test("virtual CLI interceptors fail closed instead of falling through to OS shell", async () => {
    const controller = new AbortController();
    const opts = { signal: controller.signal };

    const bgIntercept = createRuntimeBgCommandInterceptor({
      getManager: () => ({
        list: () => [],
      } as never),
    });
    const bgChained = await bgIntercept({ command: "alphacode bg list; exit $LASTEXITCODE", cwd: ".", timeoutMs: 5000 }, opts);
    expect(bgChained).toBeDefined();
    expect(bgChained?.status).toBe("exited");
    if (bgChained?.status === "exited") {
      expect(bgChained.exitCode).toBe(1);
      expect(bgChained.stderr).toContain("alphacode bg");
    }
    const bgStandalone = await bgIntercept({ command: "alphacode bg list", cwd: ".", timeoutMs: 5000 }, opts);
    expect(bgStandalone?.status).toBe("exited");
    if (bgStandalone?.status === "exited") {
      expect(bgStandalone.exitCode).toBe(0);
    }
    expect(await bgIntercept({ command: 'rg "alphacode bg list" src/', cwd: ".", timeoutMs: 5000 }, opts)).toBeUndefined();

    const loopIntercept = createRuntimeLoopCommandInterceptor({
      bridge: {
        listLoops: () => [],
        cancelLoop: () => false,
        cancelAllLoops: () => 0,
        pauseLoop: () => undefined,
        resumeLoop: () => undefined,
        createWakeup: () => { throw new Error("unused"); },
        createCron: () => { throw new Error("unused"); },
      },
    });
    const loopChained = await loopIntercept({ command: "alphacode loop list; exit $LASTEXITCODE", cwd: ".", timeoutMs: 5000 }, opts);
    expect(loopChained?.status).toBe("exited");
    if (loopChained?.status === "exited") expect(loopChained.exitCode).toBe(1);

    const planIntercept = createRuntimePlanCommandInterceptor({
      getPlan: () => undefined,
      setPlan: () => undefined,
    });
    const planChained = await planIntercept({ command: "alphacode plan show\nexit $LASTEXITCODE", cwd: ".", timeoutMs: 5000 }, opts);
    expect(planChained?.status).toBe("exited");
    if (planChained?.status === "exited") expect(planChained.exitCode).toBe(1);

    const teamIntercept = createTeamEmployeeCommandInterceptor({
      roomKind: "dm",
      canPropose: false,
    });
    const teamChained = await teamIntercept({ command: "alphacode team ask qa hi; exit 0", cwd: ".", timeoutMs: 5000 }, opts);
    expect(teamChained?.status).toBe("exited");
    if (teamChained?.status === "exited") expect(teamChained.exitCode).toBe(1);
  });
});

describe("orphaned pending session deletion", () => {
  test("DELETE /api/sessions/:id deletes a non-active session whose archive has an orphaned pending turn", async () => {
    const root = await mkdtemp(join(tmpdir(), "alpha-delete-pending-"));
    const workspaceRoot = join(root, "repo");
    const databasePath = join(root, "sessions.db");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(workspaceRoot, { recursive: true });

    const paths = await serverPaths(databasePath);
    const server = await startServer({
      databasePath: paths.database,
      directory: paths.directory,
      idleMs: 60_000,
    });
    try {
      // Register project via POST /api/projects so registry knows the workspace.
      const projRes = await fetch(`${server.origin}/api/projects`, {
        method: "POST",
        headers: {
          Origin: server.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "repo", workspaceRoot }),
        proxy: false,
      });
      expect(projRes.status).toBe(201);
      const { project } = await projRes.json() as { project: { projectId: string } };
      const namespace = sessionNamespace(await realpath(workspaceRoot));
      expect(project.projectId).toBe(namespace);

      // Seed a realistic orphaned pending session directly into SQLite (as left behind after a crash/kill).
      const orphanId = "orphan-pending-session-1";
      const now = new Date().toISOString();
      const body = JSON.stringify({
        formatVersion: 1,
        id: orphanId,
        agentKey: "alphacode-v2:test-model",
        title: "BG list",
        metadata: {
          alphacode: { version: 1, modelId: "test-model", permissionMode: "ask", reasoningEffort: "off" },
        },
        createdAt: now,
        updatedAt: now,
        turns: [],
        pending: {
          requestId: "req-orphan-1",
          inputHash: "0".repeat(64),
          token: "tok-orphan-1",
          startedAt: now,
        },
      });
      const db = new Database(databasePath);
      try {
        db.query(
          "INSERT INTO sessions (namespace, id, revision, deleted, created_at, updated_at, body) VALUES (?, ?, 1, 0, ?, ?, ?)",
        ).run(namespace, orphanId, now, now, body);
      } finally {
        db.close();
      }

      // Deleting an orphaned pending session (with no active runtime in memory) must succeed (200), not 409 SESSION_BUSY.
      const delRes = await fetch(`${server.origin}/api/sessions/${orphanId}`, {
        method: "DELETE",
        headers: { Origin: server.origin },
        proxy: false,
      });
      expect(delRes.status).toBe(200);

      // Confirm it no longer appears in session list.
      const listRes = await fetch(`${server.origin}/api/sessions`, { proxy: false });
      const { sessions } = await listRes.json() as { sessions: { id: string }[] };
      expect(sessions.some(s => s.id === orphanId)).toBe(false);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("historical wakeup event trigger restoration", () => {
  test("inferWakeupTrigger and restoreMessages reconstruct compact event triggers for persisted wakeup turns", () => {
    const bgPrompt = [
      "[Background Task Finished: bg_1]",
      "Command: bun test ./test/app.test.ts",
      "Status: failed (exitCode=1, elapsed=2m11s)",
      "Output tail:\nAssertion failed",
    ].join("\n");
    const bgTrigger = inferWakeupTrigger(bgPrompt);
    expect(bgTrigger).toEqual({
      kind: "background_task",
      sourceIds: ["bg_1"],
      label: "后台任务 bg_1 (bun test ./test/app.test.ts) 已失败 · exit 1 · 2m11s",
      title: "bun test ./test/app.test.ts",
      status: "failed",
      exitCode: 1,
      elapsed: "2m11s",
    });

    const labeledBgPrompt = [
      "[Background Task Finished: bg_2 — Set up the browser helper]",
      "Command: bun run setup-browser",
      "Status: completed (exitCode=0, elapsed=2s)",
      "Output tail:\nReady",
    ].join("\n");
    expect(inferWakeupTrigger(labeledBgPrompt)).toEqual({
      kind: "background_task",
      sourceIds: ["bg_2"],
      label: "后台任务 bg_2 (Set up the browser helper) 已完成 · exit 0 · 2s",
      title: "Set up the browser helper",
      status: "completed",
      exitCode: 0,
      elapsed: "2s",
    });

    const monitorPrompt = [
      "[Monitor Event: bg_2 — watch deploy]",
      "Command: tail -f deploy.log",
      "Elapsed: 45s (event 3/30)",
      "Matched output:\nERROR timeout",
    ].join("\n");
    const monTrigger = inferWakeupTrigger(monitorPrompt);
    expect(monTrigger).toEqual({
      kind: "monitor",
      sourceIds: ["bg_2"],
      label: "监听事件 bg_2 (watch deploy) · 3/30",
      title: "watch deploy",
      status: "event",
      detail: "3/30",
    });

    const coalesced = `${monitorPrompt}\n\n---\n\n${monitorPrompt.replace("bg_2", "bg_3")}`;
    expect(inferWakeupTrigger(coalesced)).toEqual({
      kind: "monitor",
      sourceIds: ["bg_2", "bg_3"],
      label: "2 条监听事件 (bg_2, bg_3)",
      count: 2,
      status: "event",
    });

    const loopPrompt = "[Session Loop #abcd1234 · Run 4 (*/5 * * * *)]\n\nCheck CI status";
    expect(inferWakeupTrigger(loopPrompt)).toEqual({
      kind: "loop",
      sourceIds: ["abcd1234"],
      label: "自动循环 #4 · Check CI status",
      title: "Check CI status",
      runNumber: 4,
    });

    const swarmPrompt = "[Swarm Worker Completed: explorer]\nRole: researcher | Turns: 2 | Status: completed\nSummary:\nDone";
    expect(inferWakeupTrigger(swarmPrompt)).toEqual({
      kind: "swarm",
      sourceIds: ["explorer"],
      label: "[Swarm:explorer] completed",
      title: "explorer",
      status: "completed",
    });

    // Regular user messages must never be mistaken for automated wakeup triggers.
    expect(inferWakeupTrigger("Please check [Background Task Finished: bg_1]")).toBeUndefined();
    expect(inferWakeupTrigger("[note] hello")).toBeUndefined();

    const now = new Date().toISOString();
    const restored = restoreMessages({
      formatVersion: 1,
      id: "sess-1",
      agentKey: "alphacode-v2:test",
      title: "",
      metadata: {},
      createdAt: now,
      updatedAt: now,
      pending: null,
      turns: [
        {
          requestId: "req-1",
          inputHash: "0".repeat(64),
          run: { runId: "run-1", text: "Handled", status: "completed", reason: "stop" },
          messages: [
            { id: "u1", role: "user", content: bgPrompt },
            { id: "a1", role: "assistant", outcome: "completed", text: "Handled", toolCalls: [], finishReason: "stop" },
          ],
          historyStatus: "ready",
          committedAt: now,
          committedRevision: 1,
        },
      ],
    });
    expect(restored[0]?.role).toBe("user");
    expect(restored[0]?.trigger).toEqual(bgTrigger);
  });
});
