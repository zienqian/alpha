import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin, Tool } from "@alpha/adk/core";
import type {
  HostAgentFactoryService,
  HostManagedAgentHandle,
  HostSpawnAgentOptions,
  HostWakeupEvent,
  HostWakeupService,
  HostWorktreeRef,
  HostWorktreeService,
  PluginSlashCommand,
  RuntimePluginContext,
} from "@alpha/plugin-sdk";
import {
  SWARM_PLUGIN_ID,
  SwarmCoordinator,
  SwarmStore,
  createSwarmCommandInterceptor,
  createSwarmPlugin,
  isReadOnlySwarmCommand,
  parseSwarmCliCommand,
  shouldDenyLeadToolCall,
  shouldDenyWorkerToolCall,
  type SwarmPluginConfig,
} from "../src/index";

function createFakeHostServices(options: {
  readonly onPrompt?: (
    spawn: HostSpawnAgentOptions,
    input: string,
    turn: number,
  ) => Promise<{ readonly status?: "completed" | "failed"; readonly text: string }>;
  readonly includeWorktree?: boolean;
} = {}) {
  const wakeups: HostWakeupEvent[] = [];
  const spawns: HostSpawnAgentOptions[] = [];
  const closedWorkers: string[] = [];
  const allocatedWorktrees: HostWorktreeRef[] = [];
  const mergedWorktrees: HostWorktreeRef[] = [];
  const cleanedWorktrees: HostWorktreeRef[] = [];

  const wakeup: HostWakeupService = {
    enqueueWakeup(event) {
      wakeups.push(event);
    },
  };

  const agentFactory: HostAgentFactoryService = {
    async spawnAgent(spawnOpts): Promise<HostManagedAgentHandle> {
      spawns.push(spawnOpts);
      let turn = 0;
      return {
        async prompt(input, promptOpts) {
          if (promptOpts?.signal?.aborted) {
            return { status: "cancelled", text: "", modelCalls: 0, toolCalls: 0, filesChanged: 0, durationMs: 0 };
          }
          turn++;
          const custom = options.onPrompt
            ? await options.onPrompt(spawnOpts, input, turn)
            : { status: "completed" as const, text: `${spawnOpts.name} handled turn ${turn}: ${input.slice(0, 60)}` };
          return {
            status: custom.status ?? "completed",
            text: custom.text,
            modelCalls: 1,
            toolCalls: 0,
            filesChanged: 0,
            durationMs: 5,
          };
        },
        async close() {
          closedWorkers.push(spawnOpts.name);
        },
      };
    },
  };

  const worktree: HostWorktreeService | undefined = options.includeWorktree
    ? {
      async allocate(allocOpts) {
        const ref: HostWorktreeRef = {
          path: `/tmp/wt/${allocOpts?.name ?? "worker"}`,
          branch: `alphacode/${allocOpts?.name ?? "worker"}`,
          baseBranch: "main",
          baseCommit: "abc1234",
          repoRoot: "/repo",
        };
        allocatedWorktrees.push(ref);
        return ref;
      },
      async merge(ref, mergeOpts) {
        mergedWorktrees.push(ref);
        return {
          merged: true,
          alreadyUpToDate: false,
          autoCommitted: true,
          cleanedUp: Boolean(mergeOpts?.cleanup),
          targetBranch: "main",
          mergeCommit: "def5678",
        };
      },
      async cleanup(ref) {
        cleanedWorktrees.push(ref);
        return { cleanedUp: true };
      },
    }
    : undefined;

  return {
    wakeup,
    agentFactory,
    worktree,
    wakeups,
    spawns,
    closedWorkers,
    allocatedWorktrees,
    mergedWorktrees,
    cleanedWorktrees,
  };
}

function createMockRuntimeContext(
  dir: string,
  services: ReadonlyMap<string, unknown>,
) {
  const tools: Tool<unknown>[] = [];
  const adkPlugins: Plugin<unknown>[] = [];
  const instructions: string[] = [];
  const slashCommands = new Map<string, PluginSlashCommand>();
  const interceptors = new Map<string, unknown>();
  const provided = new Map<string, unknown>();
  const disposers: (() => Promise<void> | void)[] = [];

  const ctx: RuntimePluginContext<SwarmPluginConfig> = {
    pluginId: SWARM_PLUGIN_ID,
    sessionId: "sess-mock",
    namespace: "ns",
    workspaceRoot: dir,
    config: {},
    storagePath: (...segments) => join(dir, ...segments),
    addTool: tool => { tools.push(tool); },
    addAdkPlugin: plugin => { adkPlugins.push(plugin); },
    addInstructions: provider => {
      if (typeof provider === "string") instructions.push(provider);
    },
    addSlashCommand: cmd => { slashCommands.set(cmd.name, cmd); },
    addProviderAdapter: () => undefined,
    addCommandInterceptor: (name, interceptor) => { interceptors.set(name, interceptor); },
    provideRunBoundary: () => undefined,
    provideModelContext: () => undefined,
    provideService: (id, svc) => { provided.set(String(id), svc); },
    getService: id => services.get(String(id)) as never,
    onDispose: fn => { disposers.push(fn); },
  };

  return {
    ctx,
    tools,
    adkPlugins,
    instructions,
    slashCommands,
    interceptors,
    provided,
    async dispose() {
      for (const fn of [...disposers].reverse()) await fn();
    },
  };
}

describe("@alpha/swarm plugin", () => {
  test("setup registers in-process swarm command interceptor (0 tool bloat), /swarm passthrough + local subcommands, and Lead delegate guard", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alpha-swarm-unit-"));
    try {
      const fake = createFakeHostServices({ includeWorktree: true });
      const services = new Map<string, unknown>([
        ["@alpha/plugin-host#wakeup", fake.wakeup],
        ["@alpha/plugin-host#agentFactory", fake.agentFactory],
        ["@alpha/plugin-host#worktree", fake.worktree],
      ]);
      const harness = createMockRuntimeContext(dir, services);
      const plugin = createSwarmPlugin();
      await plugin.setup(harness.ctx);

      expect(harness.tools.map(t => t.info.name)).toEqual(["agent"]);
      expect(harness.interceptors.has("swarm")).toBe(true);
      expect(harness.slashCommands.has("swarm")).toBe(true);
      expect(harness.adkPlugins.some(p => p.id === "@alpha/swarm:lead-delegate-guard")).toBe(true);
      const coordinator = harness.provided.get("@alpha/swarm#runtime") as SwarmCoordinator;
      expect(coordinator).toBeInstanceOf(SwarmCoordinator);

      // Native `agent` tool runs one-shot synchronous Explore subagent cleanly (Claude Code style).
      const onceRes = await coordinator.runOnceAgent({
        description: "Find auth handlers",
        prompt: "Locate all auth handlers",
        type: "explore",
      });
      expect(onceRes.ok).toBe(true);
      if (onceRes.ok) {
        expect(onceRes.data.type).toBe("explore");
        expect(onceRes.data.status).toBe("completed");
      }
      expect(coordinator.liveWorkerCount()).toBe(0);

      const cmd = harness.slashCommands.get("swarm");
      expect(cmd).toBeDefined();
      const statusRes = await cmd?.execute("status", {
        sessionId: "sess-mock",
        workspaceRoot: dir,
        signal: new AbortController().signal,
      });
      expect(statusRes?.text).toContain("No active swarm");
      expect(statusRes?.passthrough).toBeUndefined();

      // Natural language goal after `/swarm ...` passes through to the model!
      const goalRes = await cmd?.execute("并行重构 auth 和 billing 模块", {
        sessionId: "sess-mock",
        workspaceRoot: dir,
        signal: new AbortController().signal,
      });
      expect(goalRes?.passthrough).toBe(true);

      // In-process command interceptor drives full swarm lifecycle via `alphacode swarm ...`.
      const intercept = createSwarmCommandInterceptor(coordinator);
      const started = await intercept({ command: 'alphacode swarm start --title "Chat Swarm" --delegate' });
      expect(started?.exitCode).toBe(0);
      expect(shouldDenyLeadToolCall("delegate", true, "run_command", "unknown", 'alphacode swarm spawn --name a --brief "hi"')).toBe(false);
      expect(shouldDenyLeadToolCall("delegate", true, "run_command", "unknown", "rm -rf /")).toBe(true);

      const spawned = await intercept({ command: 'alphacode swarm spawn --name explorer --read-only --auto-shutdown --brief "Inspect auth"' });
      expect(spawned?.exitCode).toBe(0);
      await coordinator.waitForIdle();

      const statusCli = await intercept({ command: "alphacode swarm status" });
      expect(statusCli?.exitCode).toBe(0);
      expect(statusCli?.stdout).toContain("explorer");

      // Shell chaining is strictly rejected by parser.
      expect(parseSwarmCliCommand("alphacode swarm status && echo pwn")).toBeUndefined();
      const chainedSwarm = await intercept({ command: "alphacode swarm status; exit $LASTEXITCODE" });
      expect(chainedSwarm?.exitCode).toBe(1);
      expect(chainedSwarm?.stderr).toContain("alphacode swarm");
      expect(await intercept({ command: 'rg "alphacode swarm status" packages/' })).toBeUndefined();
      expect(isReadOnlySwarmCommand("alphacode swarm status")).toBe(true);
      expect(isReadOnlySwarmCommand('alphacode swarm spawn --name a --brief "x"')).toBe(false);

      await harness.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("N=1 lightweight readOnly + autoShutdown replaces delegate_task with reactive wakeup and zero leftover handles", async () => {
    const store = new SwarmStore(":memory:");
    const fake = createFakeHostServices({
      async onPrompt(spawn) {
        expect(spawn.readOnly).toBe(true);
        return { text: "Found 3 callers of createRuntime in src/server/." };
      },
    });
    const coordinator = new SwarmCoordinator({
      sessionId: "s-n1",
      workspaceRoot: "/repo",
      store,
      wakeup: fake.wakeup,
      agentFactory: fake.agentFactory,
      buildWorkerTools: () => [],
    });

    try {
      const spawned = await coordinator.spawnWorker({
        name: "explorer",
        role: "explorer",
        brief: "Locate all callers of createRuntime.",
        readOnly: true,
        autoShutdown: true,
      });
      expect(spawned.ok).toBe(true);
      await coordinator.waitForIdle();

      const status = coordinator.getStatus();
      expect(status.ok).toBe(true);
      if (status.ok) {
        expect(status.data.workers).toHaveLength(1);
        const first = status.data.workers[0];
        expect(first?.state).toBe("stopped");
        expect(first?.turnsCompleted).toBe(1);
        expect(first?.lastSummary).toContain("3 callers");
      }
      expect(coordinator.liveWorkerCount()).toBe(0);
      expect(fake.closedWorkers).toEqual(["explorer"]);
      expect(fake.wakeups.length).toBe(1);
      expect(fake.wakeups[0]?.kind).toBe("swarm");
      expect(fake.wakeups[0]?.promptFragment).toContain("3 callers");
    } finally {
      await coordinator.dispose();
      store.close();
    }
  });

  test("Task DAG enforces acyclicity, atomic single-owner claim, and automatic downstream unblocking that wakes idle workers", async () => {
    const store = new SwarmStore(":memory:");
    const seenByWorker = new Map<string, string[]>();
    const fake = createFakeHostServices({
      async onPrompt(spawn, input) {
        const list = seenByWorker.get(spawn.name) ?? [];
        list.push(input);
        seenByWorker.set(spawn.name, list);
        return { text: `${spawn.name} ack turn ${list.length}` };
      },
    });
    const coordinator = new SwarmCoordinator({
      sessionId: "s-dag",
      workspaceRoot: "/repo",
      store,
      wakeup: fake.wakeup,
      agentFactory: fake.agentFactory,
      buildWorkerTools: () => [],
    });

    try {
      coordinator.startSwarm({ title: "DAG test", maxWorkers: 4 });
      const t1 = coordinator.createTask({ id: "api", title: "Define API schema" });
      expect(t1.ok).toBe(true);
      const t2 = coordinator.createTask({ id: "ui", title: "Build UI", blockedBy: ["api"] });
      expect(t2.ok).toBe(true);
      if (t2.ok) expect(t2.data.status).toBe("blocked");

      const selfCycle = coordinator.updateTask({ taskId: "api", blockedBy: ["api"] });
      expect(selfCycle.ok).toBe(false);
      if (!selfCycle.ok) expect(selfCycle.code).toBe("SWARM_TASK_CYCLE");

      const indirectCycle = coordinator.updateTask({ taskId: "api", blockedBy: ["ui"] });
      expect(indirectCycle.ok).toBe(false);
      if (!indirectCycle.ok) expect(indirectCycle.code).toBe("SWARM_TASK_CYCLE");

      const claimBlocked = coordinator.claimTask("frontend", "ui");
      expect(claimBlocked.ok).toBe(false);
      if (!claimBlocked.ok) expect(claimBlocked.code).toBe("SWARM_TASK_BLOCKED");

      const c1 = coordinator.claimTask("backend", "api");
      expect(c1.ok).toBe(true);
      const c2 = coordinator.claimTask("frontend", "api");
      expect(c2.ok).toBe(false);
      if (!c2.ok) expect(c2.code).toBe("SWARM_TASK_ALREADY_CLAIMED");

      await coordinator.spawnWorker({ name: "frontend", brief: "Stand by for UI task." });
      await coordinator.waitForIdle();
      expect(seenByWorker.get("frontend")?.length).toBe(1);

      const completed = coordinator.updateTask({ taskId: "api", status: "completed", resultSummary: "API ready" });
      expect(completed.ok).toBe(true);
      if (completed.ok) expect(completed.data.unblockedTaskIds).toEqual(["ui"]);
      await coordinator.waitForIdle();

      const frontendMessages = seenByWorker.get("frontend") ?? [];
      expect(frontendMessages.length).toBe(2);
      expect(frontendMessages[1]).toContain("ui");

      const claimUnblocked = coordinator.claimTask("frontend", "ui");
      expect(claimUnblocked.ok).toBe(true);
    } finally {
      await coordinator.dispose();
      store.close();
    }
  });

  test("Peer-to-peer messaging, plan approval gate (SWARM-4), shutdown handshake (SWARM-3), and delegate mode (SWARM-5)", async () => {
    const store = new SwarmStore(":memory:");
    const fake = createFakeHostServices();
    const coordinator = new SwarmCoordinator({
      sessionId: "s-proto",
      workspaceRoot: "/repo",
      store,
      wakeup: fake.wakeup,
      agentFactory: fake.agentFactory,
      buildWorkerTools: () => [],
    });

    try {
      coordinator.startSwarm({ title: "Protocol test", leadMode: "delegate", maxWorkers: 2 });

      expect(shouldDenyLeadToolCall("delegate", true, "edit_file", "write")).toBe(true);
      expect(shouldDenyLeadToolCall("delegate", true, "run_command", "unknown")).toBe(true);
      expect(shouldDenyLeadToolCall("delegate", true, "read_file", "read")).toBe(false);
      expect(shouldDenyLeadToolCall("delegate", true, "swarm_control", "write")).toBe(false);

      const spawned = await coordinator.spawnWorker({
        name: "coder",
        brief: "Propose plan before editing.",
        requirePlanApproval: true,
      });
      expect(spawned.ok).toBe(true);
      await coordinator.waitForIdle();

      const before = coordinator.getStatus();
      expect(before.ok && before.data.workers[0]?.planApproved).toBe(false);
      expect(shouldDenyWorkerToolCall(true, false, false, "edit_file", "write")).toBe(true);
      expect(shouldDenyWorkerToolCall(true, false, false, "swarm_message", "write")).toBe(false);

      const req = coordinator.sendMessage({
        fromActor: "coder",
        toActor: "lead",
        kind: "plan_approval_request",
        content: "Plan: update handler.ts and add unit tests.",
      });
      expect(req.ok).toBe(true);
      const reqId = req.ok ? (req.data.requestId ?? "") : "";
      expect(reqId.length).toBeGreaterThan(0);

      const unauthorized = coordinator.sendMessage({
        fromActor: "coder",
        toActor: "coder",
        kind: "plan_approval_response",
        requestId: reqId,
        approved: true,
        content: "self-approve attempt",
      });
      expect(unauthorized.ok).toBe(false);
      if (!unauthorized.ok) expect(unauthorized.code).toBe("SWARM_PROTOCOL_UNAUTHORIZED");

      const approved = coordinator.sendMessage({
        fromActor: "lead",
        toActor: "coder",
        kind: "plan_approval_response",
        requestId: reqId,
        approved: true,
        content: "Looks good, proceed.",
      });
      expect(approved.ok).toBe(true);

      const doubleSettle = coordinator.sendMessage({
        fromActor: "lead",
        toActor: "coder",
        kind: "plan_approval_response",
        requestId: reqId,
        approved: false,
        content: "late reject",
      });
      expect(doubleSettle.ok).toBe(false);
      if (!doubleSettle.ok) expect(doubleSettle.code).toBe("SWARM_PROTOCOL_ALREADY_SETTLED");

      const after = coordinator.getStatus();
      expect(after.ok && after.data.workers[0]?.planApproved).toBe(true);
      expect(shouldDenyWorkerToolCall(true, true, false, "edit_file", "write")).toBe(false);

      const second = await coordinator.spawnWorker({ name: "reviewer", brief: "Review changes.", readOnly: true });
      expect(second.ok).toBe(true);
      const third = await coordinator.spawnWorker({ name: "extra", brief: "Too many." });
      expect(third.ok).toBe(false);
      if (!third.ok) expect(third.code).toBe("SWARM_MAX_WORKERS_REACHED");

      await coordinator.waitForIdle();
      const shutReq = await coordinator.requestShutdown("coder", "All done.");
      expect(shutReq.ok).toBe(true);
      const shutProto = coordinator.getStatus();
      const shutId = shutProto.ok
        ? shutProto.data.pendingProtocols.find(p => p.kind === "shutdown_request")?.requestId
        : undefined;
      expect(shutId).toBeDefined();

      const shutAck = coordinator.sendMessage({
        fromActor: "coder",
        toActor: "lead",
        kind: "shutdown_response",
        requestId: shutId ?? "",
        approved: true,
        content: "Shutting down cleanly.",
      });
      expect(shutAck.ok).toBe(true);
      await coordinator.waitForIdle();

      const finalStatus = coordinator.getStatus();
      expect(finalStatus.ok && finalStatus.data.workers.find(w => w.name === "coder")?.state).toBe("stopped");
    } finally {
      await coordinator.dispose();
      store.close();
    }
  });

  test("Worktree isolation allocates per-worker branch, merges cleanly when idle, and cascade close cleans up (SWARM-6)", async () => {
    const store = new SwarmStore(":memory:");
    const fake = createFakeHostServices({ includeWorktree: true });
    const coordinator = new SwarmCoordinator({
      sessionId: "s-wt",
      workspaceRoot: "/repo",
      store,
      wakeup: fake.wakeup,
      agentFactory: fake.agentFactory,
      buildWorkerTools: () => [],
      worktree: fake.worktree,
    });

    try {
      const spawned = await coordinator.spawnWorker({
        name: "backend",
        brief: "Implement feature in worktree.",
        workspace: "worktree",
      });
      expect(spawned.ok).toBe(true);
      expect(fake.allocatedWorktrees).toHaveLength(1);
      expect(fake.spawns[0]?.cwd).toBe("/tmp/wt/swarm-backend");

      await coordinator.waitForIdle();
      const merged = await coordinator.mergeWorkerWorktree("backend", { cleanup: true, commitMessage: "feat: backend" });
      expect(merged.ok).toBe(true);
      if (merged.ok) {
        expect(merged.data.merged).toBe(true);
        expect(merged.data.cleanedUp).toBe(true);
      }
      expect(fake.mergedWorktrees).toHaveLength(1);

      const closed = await coordinator.closeSwarm(false);
      expect(closed.ok).toBe(true);
      expect(coordinator.liveWorkerCount()).toBe(0);

      await coordinator.dispose();
      const afterDispose = await coordinator.spawnWorker({ name: "late", brief: "Must fail" });
      expect(afterDispose.ok).toBe(false);
      if (!afterDispose.ok) expect(afterDispose.code).toBe("SWARM_CLOSED");
    } finally {
      store.close();
    }
  });
});
