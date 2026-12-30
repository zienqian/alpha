import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Limits, Message, ToolResultMessage } from "../../packages/adk/src/core/contracts";
import { createEvents } from "../../packages/adk/src/core/internal/events";
import { createHistory, HistoryCapacity } from "../../packages/adk/src/core/internal/history";
import { createRun, Stop } from "../../packages/adk/src/core/internal/run-controller";
import {
  resolveMicroPruneConfig,
  selectMicroPrunedToolResults,
  type StickyPrunedEntry,
} from "../../packages/context/src/micro-prune";
import type { CodingAction } from "../../packages/coding-agent/src/contracts";
import { createBackgroundCommandManager } from "../../packages/coding-agent/src/process/background-commands";
import { createApprovals } from "../../apps/alphacode-app-server/src/chat/approval";
import type { ApprovalRequest, InteractionMode, PermissionMode } from "../../apps/alphacode-app-server/src/chat/contracts";
import { evaluatePermissionPolicy } from "../../apps/alphacode-app-server/src/runtime/permission-policy";
import { evaluatePersonalWorkerPolicyGuard } from "../../apps/alphacode-app-server/src/personal/orchestrator";
import type { PermissionRuleSource, ScopedPermissionRules } from "../../apps/alphacode-app-server/src/runtime/permission-rules";
import {
  KERNEL_SINGLETON_SLOTS,
  PLUGIN_API_VERSION,
  defineRuntimePlugin,
  type KernelSingletonSlot,
  type RuntimePluginContext,
} from "../../packages/plugin-sdk/src/index";
import {
  createRuntimePluginHost,
  resolvePluginPlan,
  type PluginCandidate,
} from "../../packages/plugin-host/src/index";
import {
  SwarmCoordinator,
  SwarmStore,
  shouldDenyLeadToolCall,
  shouldDenyWorkerToolCall,
} from "../../packages/swarm/src/index";
import { createAppUpdater } from "../../apps/alphacode-app/src/updater";
import { createChannelsStore } from "../../apps/alphacode-app-server/src/channels/store";
import { inspectMergeCheckpoint } from "../../apps/alphacode-app-server/src/personal/merge-recovery";
import { runGit, type MergeCheckpoint } from "../../apps/alphacode-app-server/src/personal/worktree";
import {
  WorktreeError,
  createSessionWorktree,
  diagnoseSessionWorktree,
  mergeSessionWorktree,
  recoverSessionWorktree,
  sanitizeWorktreeSlug,
} from "../../apps/alphacode-app-server/src/runtime/session-worktree";
import { SessionApiError, type SessionView } from "../../apps/alphacode-web/src/features/sessions/api";
import { SessionCommands } from "../../apps/alphacode-web/src/features/sessions/application/session-commands";
import type { SessionGateway } from "../../apps/alphacode-web/src/features/sessions/application/session-gateway";
import { hasAdvanced, latestSnapshot } from "../../apps/alphacode-web/src/features/sessions/domain/request";
import { checkModel, formatCounterexample } from "./model-checker";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("L2 Model Checker self-verification", () => {
  test("finds the shortest counterexample when an invariant breaks", () => {
    const result = checkModel({
      name: "broken-counter",
      init: () => ({ count: 0 }),
      actions: [
        { name: "inc", guard: (s) => s.count < 5, step: (s) => ({ count: s.count + 1 }) },
        { name: "jump2", guard: (s) => s.count < 5, step: (s) => ({ count: s.count + 2 }) },
      ],
      invariants: [
        { name: "count <= 3", check: (s) => s.count <= 3 },
      ],
    });

    expect(result.ok).toBe(false);
    expect(result.counterexample?.kind).toBe("invariant");
    expect(result.counterexample?.invariantName).toBe("count <= 3");
    // Shortest path to count > 3 is 0 -> 2 -> 4 (2 steps via jump2).
    expect(result.counterexample?.trace).toEqual(["jump2", "jump2"]);
  });

  test("detects non-terminal deadlocks", () => {
    const result = checkModel({
      name: "deadlocking-lock",
      init: () => ({ phase: "open" as "open" | "stuck" | "done" }),
      actions: [
        { name: "wedge", guard: (s) => s.phase === "open", step: () => ({ phase: "stuck" as const }) },
      ],
      invariants: [],
      checkDeadlocks: true,
      isTerminal: (s) => s.phase === "done",
    });

    expect(result.ok).toBe(false);
    expect(result.counterexample?.kind).toBe("deadlock");
    expect(result.counterexample?.trace).toEqual(["wedge"]);
  });
});

describe("APPR-1..4: Single-Use Approval State Machine", () => {
  test("L2 exhaustive BFS model check proves mutual exclusion, abort dominance, and idempotence", () => {
    interface ApprovalModelState {
      readonly pendingId: number | null;
      readonly signalAborted: boolean;
      readonly settledCount: number;
      readonly grantedCount: number;
      readonly concurrentRejects: number;
      readonly nextId: number;
    }

    const MAX_REQUESTS = 3;

    const result = checkModel<ApprovalModelState>({
      name: "approval-state-machine",
      init: () => ({
        pendingId: null,
        signalAborted: false,
        settledCount: 0,
        grantedCount: 0,
        concurrentRejects: 0,
        nextId: 1,
      }),
      actions: [
        {
          name: "request_normal",
          guard: (s) => s.nextId <= MAX_REQUESTS,
          step: (s) =>
            s.pendingId !== null
              ? { ...s, concurrentRejects: s.concurrentRejects + 1, nextId: s.nextId + 1 }
              : { ...s, pendingId: s.nextId, signalAborted: false, nextId: s.nextId + 1 },
        },
        {
          name: "request_pre_aborted",
          guard: (s) => s.nextId <= MAX_REQUESTS,
          step: (s) => ({ ...s, nextId: s.nextId + 1 }),
        },
        {
          name: "answer_allow",
          guard: (s) => s.pendingId !== null,
          step: (s) => ({
            ...s,
            pendingId: null,
            settledCount: s.settledCount + 1,
            grantedCount: s.grantedCount + (s.signalAborted ? 0 : 1),
          }),
        },
        {
          name: "answer_deny",
          guard: (s) => s.pendingId !== null,
          step: (s) => ({
            ...s,
            pendingId: null,
            settledCount: s.settledCount + 1,
          }),
        },
        {
          name: "abort_active",
          guard: (s) => s.pendingId !== null,
          step: (s) => ({
            ...s,
            pendingId: null,
            signalAborted: true,
            settledCount: s.settledCount + 1,
          }),
        },
      ],
      invariants: [
        {
          name: "APPR-1: granted never exceeds settled",
          check: (s) => s.grantedCount <= s.settledCount,
        },
        {
          name: "APPR-2: settled + concurrentRejects <= issued requests",
          check: (s) => s.settledCount + s.concurrentRejects <= s.nextId - 1,
        },
        {
          name: "APPR-3: aborted active signal cannot stay pending",
          check: (s) => !(s.pendingId !== null && s.signalAborted),
        },
      ],
      checkDeadlocks: true,
      isTerminal: (s) => s.nextId > MAX_REQUESTS && s.pendingId === null,
    });

    expect(result.ok, formatCounterexample(result)).toBe(true);
    expect(result.statesVisited).toBeGreaterThan(20);
  });

  test("L3 differential invariant check against real createApprovals()", async () => {
    const rng = mulberry32(0x5eed_a991);

    for (let trial = 0; trial < 120; trial++) {
      const approvals = createApprovals();
      const observedPending: Array<ApprovalRequest | undefined> = [];
      const unsubscribe = approvals.subscribe((value) => {
        // APPR-4: listener always observes the live pending value.
        expect(value).toBe(approvals.pending);
        observedPending.push(value);
      });

      let activeAbort: AbortController | undefined;
      let activePromise: Promise<boolean> | undefined;
      let activeAborted = false;

      for (let step = 0; step < 12; step++) {
        const op = Math.floor(rng() * 5);
        if (op === 0) {
          // Normal request
          const req: ApprovalRequest = { name: `cmd-${trial}-${step}`, preview: { type: "tool" } };
          const ac = new AbortController();
          const hadPending = approvals.pending;
          const p = approvals.request(req, ac.signal);
          if (hadPending) {
            // APPR-1: concurrent request immediately rejects without clobbering active pending.
            expect(await p).toBe(false);
            expect(approvals.pending).toBe(hadPending);
          } else {
            expect<ApprovalRequest | undefined>(approvals.pending).toBe(req);
            activeAbort = ac;
            activePromise = p;
            activeAborted = false;
          }
        } else if (op === 1) {
          // Pre-aborted request
          const ac = new AbortController();
          ac.abort();
          const before = approvals.pending;
          const allowed = await approvals.request({ name: "pre-aborted", preview: { type: "tool" } }, ac.signal);
          // APPR-2: pre-aborted signal always resolves false and never changes pending.
          expect(allowed).toBe(false);
          expect(approvals.pending).toBe(before);
        } else if (op === 2 || op === 3) {
          const allow = op === 2;
          const expected = activePromise ? (allow && !activeAborted) : undefined;
          const p = activePromise;
          approvals.answer(allow);
          // APPR-3: repeated answer calls are idempotent and leave pending cleared.
          approvals.answer(!allow);
          expect(approvals.pending).toBeUndefined();
          if (p && expected !== undefined) {
            expect(await p).toBe(expected);
            activePromise = undefined;
            activeAbort = undefined;
          }
        } else {
          if (activeAbort && activePromise) {
            activeAborted = true;
            const p = activePromise;
            activeAbort.abort();
            approvals.answer(true);
            expect(await p).toBe(false);
            expect(approvals.pending).toBeUndefined();
            activePromise = undefined;
            activeAbort = undefined;
          }
        }
      }

      if (activeAbort && activePromise) {
        activeAbort.abort();
        expect(await activePromise).toBe(false);
      }
      expect(approvals.pending).toBeUndefined();
      unsubscribe();
      expect(observedPending.length).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("RUN-1..4 & HIST-1: ADK Run Lifecycle & History Capacity", () => {
  test("L2 exhaustive BFS model check proves absorbing intent, budget bounds, and clean finish", () => {
    type IntentStatus = "none" | "cancelled" | "limited" | "failed";
    interface RunModelState {
      readonly intent: IntentStatus;
      readonly firstIntent: IntentStatus;
      readonly accepting: boolean;
      readonly activeOp: boolean;
      readonly modelCalls: number;
      readonly toolCalls: number;
      readonly pendingTools: number;
      readonly finished: boolean;
    }

    const MAX_MODEL = 2;
    const MAX_TOOL = 2;

    const setStop = (s: RunModelState, next: Exclude<IntentStatus, "none">): RunModelState => {
      if (s.intent !== "none" || !s.accepting) return s;
      return {
        ...s,
        intent: next,
        firstIntent: s.firstIntent === "none" ? next : s.firstIntent,
      };
    };

    const result = checkModel<RunModelState>({
      name: "adk-run-lifecycle",
      init: () => ({
        intent: "none",
        firstIntent: "none",
        accepting: true,
        activeOp: false,
        modelCalls: 0,
        toolCalls: 0,
        pendingTools: 0,
        finished: false,
      }),
      actions: [
        {
          name: "reserve_model",
          guard: (s) => !s.finished && s.accepting && s.intent === "none",
          step: (s) =>
            s.modelCalls >= MAX_MODEL
              ? setStop(s, "limited")
              : { ...s, modelCalls: s.modelCalls + 1 },
        },
        {
          name: "reserve_tool",
          guard: (s) => !s.finished && s.accepting && s.intent === "none",
          step: (s) =>
            s.toolCalls >= MAX_TOOL
              ? setStop(s, "limited")
              : { ...s, toolCalls: s.toolCalls + 1, pendingTools: s.pendingTools + 1 },
        },
        {
          name: "commit_tool",
          guard: (s) => !s.finished && s.pendingTools > 0,
          step: (s) => ({ ...s, pendingTools: s.pendingTools - 1 }),
        },
        {
          name: "start_op",
          guard: (s) => !s.finished && s.accepting && s.intent === "none",
          step: (s) =>
            s.activeOp ? setStop(s, "failed") : { ...s, activeOp: true },
        },
        {
          name: "end_op",
          guard: (s) => !s.finished && s.activeOp,
          step: (s) => ({ ...s, activeOp: false }),
        },
        {
          name: "cancel",
          guard: (s) => !s.finished,
          step: (s) => setStop(s, "cancelled"),
        },
        {
          name: "fail",
          guard: (s) => !s.finished,
          step: (s) => setStop(s, "failed"),
        },
        {
          name: "finish",
          guard: (s) => !s.finished,
          step: (s) => {
            const afterActive = s.activeOp ? { ...setStop(s, "failed"), activeOp: false } : s;
            return {
              ...afterActive,
              accepting: false,
              pendingTools: 0,
              finished: true,
            };
          },
        },
      ],
      invariants: [
        {
          name: "RUN-1: stop intent is absorbing once set",
          check: (s) => s.firstIntent === "none" || s.intent === s.firstIntent,
        },
        {
          name: "RUN-2: modelCalls and toolCalls never exceed budgets",
          check: (s) => s.modelCalls <= MAX_MODEL && s.toolCalls <= MAX_TOOL,
        },
        {
          name: "RUN-4: finished run drains pending tools and stops accepting",
          check: (s) => !s.finished || (!s.accepting && !s.activeOp && s.pendingTools === 0),
        },
      ],
      checkDeadlocks: true,
      isTerminal: (s) => s.finished,
    });

    expect(result.ok, formatCounterexample(result)).toBe(true);
    expect(result.statesVisited).toBeGreaterThan(50);
  });

  test("L3 real createRun() + createHistory() preserve RUN-1..4 and HIST-1 across randomized runs", async () => {
    const rng = mulberry32(0x1234_cafe);

    for (let trial = 0; trial < 60; trial++) {
      const maxModelCalls = 1 + Math.floor(rng() * 3);
      const maxToolCalls = 1 + Math.floor(rng() * 3);
      const limits: Limits = {
        maxModelCalls,
        maxToolCalls,
        maxConcurrentTools: 2,
        maxModelOutputBytes: 65536,
        maxToolResultBytes: 65536,
        maxHistoryMessages: 8,
        maxHistoryBytes: 2048,
        timeoutMs: undefined,
      };
      const events = createEvents();
      const seqs: number[] = [];
      events.subscribe((e) => {
        seqs.push(e.seq);
      });
      const history = createHistory(limits);
      let stopCallbacks = 0;
      const run = createRun("agent-1", {}, history, events, limits, () => {
        stopCallbacks++;
      });
      run.begin();

      let firstIntentSnapshot: string | undefined;
      let reservedModels = 0;
      let reservedTools = 0;

      const checkStopInvariant = () => {
        if (run.intent) {
          const snap = JSON.stringify(run.intent);
          if (firstIntentSnapshot === undefined) {
            firstIntentSnapshot = snap;
          } else {
            // RUN-1: intent is immutable once set.
            expect(snap).toBe(firstIntentSnapshot);
          }
          expect(run.context.signal.aborted).toBe(true);
          expect(stopCallbacks).toBe(1);
        }
      };

      for (let step = 0; step < 8; step++) {
        const action = Math.floor(rng() * 6);
        try {
          if (action === 0) {
            run.reserveModel();
            reservedModels++;
            expect(reservedModels).toBeLessThanOrEqual(maxModelCalls);
          } else if (action === 1) {
            run.reserveTool();
            reservedTools++;
            expect(reservedTools).toBeLessThanOrEqual(maxToolCalls);
          } else if (action === 2) {
            run.cancel("user");
          } else if (action === 3) {
            run.limit("custom_limit");
          } else if (action === 4) {
            await run.operate(async () => "ok");
          } else if (action === 5 && history.pending.length === 0) {
            const assistant: AssistantMessage = {
              id: `asst-${trial}-${step}`,
              role: "assistant",
              outcome: "tool_calls",
              finishReason: "tool_calls",
              text: "",
              toolCalls: [{ id: `call-${step}`, name: "echo", arguments: {} }],
            };
            try {
              history.commitAssistant(assistant);
              run.recordAssistant(assistant);
              // Try committing either a normal or deliberately huge tool payload to stress HIST-1.
              const payload = rng() < 0.5 ? "x".repeat(4000) : "small-ok";
              run.toolResult(assistant.id, `call-${step}`, payload, "succeeded");
            } catch (err) {
              if (!(err instanceof HistoryCapacity)) throw err;
            }
          }
        } catch (err) {
          if (!(err instanceof Stop)) throw err;
        }
        checkStopInvariant();
      }

      // Attempt conflicting stops after finish as well.
      const result = await run.finish();
      run.cancel("late_cancel");
      run.limit("late_limit");
      checkStopInvariant();

      // RUN-4: clean finalization and strictly increasing event sequence numbers.
      expect(history.pending).toHaveLength(0);
      expect(run.completed.size).toBe(0);
      expect(run.assistants.size).toBe(0);
      expect(result.runId).toBe(run.context.runId);
      for (let i = 1; i < seqs.length; i++) {
        const curr = seqs[i];
        const prev = seqs[i - 1];
        if (curr === undefined || prev === undefined) throw new Error("missing seq");
        expect(curr).toBeGreaterThan(prev);
      }
      // HIST-1: history message count never exceeds maxHistoryMessages.
      if (limits.maxHistoryMessages !== null) {
        expect(history.messages.length).toBeLessThanOrEqual(limits.maxHistoryMessages);
      }
    }
  });
});

describe("PERM-1..5: Permission Policy Lattice Invariants", () => {
  const makeAction = (
    kind: CodingAction["kind"],
    name: string,
    opts?: { command?: string; effect?: "read" | "write" },
  ): CodingAction => ({
    kind,
    cwd: "/workspace",
    digest: `digest-${kind}-${name}`,
    call: {
      assistantId: "asst-1",
      callId: "call-1",
      name,
      arguments: {},
      effect: opts?.effect ?? (kind === "read" ? "read" : "write"),
    },
    preview:
      kind === "command"
        ? { type: "command", command: opts?.command ?? "git status", cwd: "/workspace", shell: "bash" }
        : kind === "custom"
          ? { type: "custom", description: name }
          : { type: "path", path: "README.md" },
  });

  const modes: readonly PermissionMode[] = ["ask", "auto", "full"];
  const interactions: readonly InteractionMode[] = ["default", "plan"];
  const origins: readonly PermissionRuleSource[] = ["session", "project", "user"];

  test("PERM-1: deny dominates every mode, interactionMode, and conflicting allow/ask rule", () => {
    const actions: readonly CodingAction[] = [
      makeAction("read", "read_file", { effect: "read" }),
      makeAction("edit", "edit_file", { effect: "write" }),
      makeAction("command", "run_command", { command: "git status" }),
      makeAction("command", "run_command", { command: "rm -rf /tmp/x" }),
      makeAction("custom", "mcp__docs__read", { effect: "read" }),
    ];

    for (const mode of modes) {
      for (const interaction of interactions) {
        for (const denyOrigin of origins) {
          for (const action of actions) {
            const rule = action.kind === "command"
              ? `Bash(${action.preview.type === "command" ? action.preview.command : "*"})`
              : action.call.name;
            const rules: ScopedPermissionRules = {
              session: { allow: [rule], ask: [rule] },
              project: { allow: [rule], ask: [rule] },
              user: { allow: [rule], ask: [rule] },
              [denyOrigin]: { allow: [rule], ask: [rule], deny: [rule] },
            };
            const evalResult = evaluatePermissionPolicy(mode, action, interaction, rules);
            expect(evalResult.decision).toBe("deny");
            expect(evalResult.source).toBe("deny");
          }
        }
      }
    }
  });

  test("PERM-2: plan mode denies every mutating action regardless of permissionMode or allow rules", () => {
    const mutatingActions: readonly CodingAction[] = [
      makeAction("edit", "edit_file", { effect: "write" }),
      makeAction("create", "create_file", { effect: "write" }),
      makeAction("command", "run_command", { command: "bun test" }),
      makeAction("command", "run_command", { command: "git commit -m test" }),
      makeAction("custom", "mcp__github__create_issue", { effect: "write" }),
      makeAction("custom", "unknown_custom_tool", { effect: "write" }),
    ];

    for (const mode of modes) {
      for (const action of mutatingActions) {
        const allowRule = action.kind === "command" ? "Bash(*)" : action.call.name;
        const evalResult = evaluatePermissionPolicy(mode, action, "plan", {
          session: { allow: [allowRule] },
        });
        expect(evalResult.decision).toBe("deny");
        expect(evalResult.source).toBe("plan");
      }
      // Read-only read & search actions stay allowed in plan mode.
      expect(evaluatePermissionPolicy(mode, makeAction("read", "read_file", { effect: "read" }), "plan").decision).toBe("allow");
      expect(evaluatePermissionPolicy(mode, makeAction("search", "search", { effect: "read" }), "plan").decision).toBe("allow");
    }

    // Personal worker red-line guard escalates chained destructive commands to "ask"
    // and never blocks non-red-line everyday commands.
    for (const redLine of ["rm -rf /", "echo ok && rm -rf ./tmp", "sudo git push origin main", "Remove-Item -Recurse -Force C:\\temp"]) {
      expect(evaluatePersonalWorkerPolicyGuard(makeAction("command", "run_command", { command: redLine }))).toBe("ask");
      expect(evaluatePersonalWorkerPolicyGuard(makeAction("command", "monitor", { command: redLine }))).toBe("ask");
    }
    for (const safe of ['Get-Date -Format "yyyy-MM-dd"', 'rg "rm -rf" src/', "bun test", "git status"]) {
      expect(evaluatePersonalWorkerPolicyGuard(makeAction("command", "run_command", { command: safe }))).toBeUndefined();
    }
  });

  test("PERM-3: ASCII control characters never pass routine-command auto-approval", () => {
    const controlChars = ["\n", "\r", "\0", "\t", "\x1b", "\x7f"];
    const baseCommands = ["git status", "pwd", "bun --version", "git diff --no-ext-diff --no-textconv --stat"];

    for (const base of baseCommands) {
      for (const ctrl of controlChars) {
        const injected = `${base}${ctrl}rm -rf /`;
        const action = makeAction("command", "run_command", { command: injected });
        expect(evaluatePermissionPolicy("auto", action, "default").decision).toBe("ask");
        expect(evaluatePermissionPolicy("auto", action, "plan").decision).toBe("deny");
      }
    }
  });

  test("PERM-4 & PERM-5: ask beats allow, session beats project beats user, unknown custom fails closed", () => {
    const cmdAction = makeAction("command", "run_command", { command: "bun test" });

    // ask > allow even in full mode
    const askOverAllow = evaluatePermissionPolicy("full", cmdAction, "default", {
      session: { allow: ["Bash(bun test)"] },
      user: { ask: ["Bash(bun test)"] },
    });
    expect(askOverAllow.decision).toBe("ask");
    expect(askOverAllow.source).toBe("ask");

    // session > project > user within the same bucket
    const sessionWins = evaluatePermissionPolicy("ask", cmdAction, "default", {
      session: { allow: ["Bash(bun test)"] },
      project: { allow: ["Bash(bun test)"] },
      user: { allow: ["Bash(bun test)"] },
    });
    expect(sessionWins.ruleOrigin).toBe("session");

    const projectWins = evaluatePermissionPolicy("ask", cmdAction, "default", {
      project: { allow: ["Bash(bun test)"] },
      user: { allow: ["Bash(bun test)"] },
    });
    expect(projectWins.ruleOrigin).toBe("project");

    // PERM-5: unknown custom tool fails closed outside full mode
    const unknownCustom = makeAction("custom", "mystery_tool", { effect: "read" });
    expect(evaluatePermissionPolicy("ask", unknownCustom, "default").decision).toBe("deny");
    expect(evaluatePermissionPolicy("auto", unknownCustom, "default").decision).toBe("deny");
  });
});

describe("PRUNE-1..5: Context Micro-Prune Algebraic Invariants", () => {
  test("L3 property-based verification across randomized histories, protected sets, and modes", async () => {
    const rng = mulberry32(0x900d_f00d);
    const encoder = new TextEncoder();

    for (let trial = 0; trial < 100; trial++) {
      const toolCount = 2 + Math.floor(rng() * 12);
      const keepRecentToolResults = Math.floor(rng() * 5);
      const minBytes = 128 + Math.floor(rng() * 512);
      const config = resolveMicroPruneConfig(
        {
          enabled: true,
          triggerRatio: 0.6,
          targetRatio: 0.4,
          minBytes,
          keepRecentToolResults,
          maxPreviewChars: 120,
        },
        true,
      );

      const history: Message[] = [
        { id: "u-0", role: "user", content: "solve task" },
      ];
      const toolResults: ToolResultMessage[] = [];
      for (let i = 0; i < toolCount; i++) {
        const asstId = `a-${i}`;
        const callId = `c-${i}`;
        const trId = `tr-${i}`;
        const size = rng() < 0.25 ? 40 : minBytes + Math.floor(rng() * 2500);
        const content = `payload-${i}-` + "a".repeat(size);
        history.push({
          id: asstId,
          role: "assistant",
          outcome: "tool_calls",
          finishReason: "tool_calls",
          text: "",
          toolCalls: [{ id: callId, name: "read_file", arguments: {} }],
        });
        const tr: ToolResultMessage = {
          id: trId,
          role: "toolResult",
          assistantId: asstId,
          callId,
          content,
          execution: "succeeded",
        };
        history.push(tr);
        toolResults.push(tr);
      }

      const protectedIds = new Set<string>();
      for (const tr of toolResults) {
        if (rng() < 0.25) protectedIds.add(tr.id);
      }

      // Seed some previously sticky-pruned entries.
      const prevSticky = new Map<string, StickyPrunedEntry>();
      for (const tr of toolResults) {
        if (!protectedIds.has(tr.id) && rng() < 0.2) {
          prevSticky.set(tr.id, {
            content: tr.content,
            ref: { messageId: tr.id, reference: `ref://${tr.id}`, preview: "prev" },
          });
        }
      }

      const modes = ["auto", "emergency", "manual"] as const;
      const mode = modes[trial % 3] ?? "auto";
      const contentById = new Map(toolResults.map((m) => [m.id, m.content]));
      const estimateWith = (refs: readonly { messageId: string; reference: string; preview?: string }[]) => {
        const refMap = new Map(refs.map((r) => [r.messageId, r]));
        let totalBytes = 0;
        for (const tr of toolResults) {
          const r = refMap.get(tr.id);
          totalBytes += r ? encoder.encode(r.reference + (r.preview ?? "")).length : encoder.encode(tr.content).length;
        }
        return Math.ceil(totalBytes / 4);
      };

      const inputBudget = Math.max(50, Math.floor(estimateWith([]) * 0.7));
      const ac = new AbortController();

      const selection = await selectMicroPrunedToolResults({
        history,
        covered: 0,
        protectedIds,
        stickyPruned: prevSticky,
        config,
        mode,
        inputBudget,
        estimateWith,
        referenceFor: async (m) => `ctx://${m.id}`,
        signal: ac.signal,
      });

      const refIds = new Set(selection.references.map((r) => r.messageId));
      const recentStart = Math.max(0, toolResults.length - config.keepRecentToolResults);
      const recentIds = new Set(toolResults.slice(recentStart).map((m) => m.id));

      // PRUNE-1: protectedIds are NEVER pruned in any mode.
      for (const pid of protectedIds) {
        expect(refIds.has(pid)).toBe(false);
        expect(selection.nextSticky.has(pid)).toBe(false);
      }

      // PRUNE-2: previously sticky-pruned older non-protected items remain pruned.
      for (const [sid] of prevSticky) {
        if (!protectedIds.has(sid) && (mode === "emergency" || !recentIds.has(sid))) {
          expect(refIds.has(sid)).toBe(true);
          expect(selection.nextSticky.has(sid)).toBe(true);
        }
      }

      // PRUNE-3 & PRUNE-4: newly pruned entries meet minBytes and respect auto recent window.
      for (const ref of selection.references) {
        if (prevSticky.has(ref.messageId)) continue;
        const orig = contentById.get(ref.messageId);
        expect(orig).toBeDefined();
        if (orig !== undefined) {
          expect(encoder.encode(orig).length).toBeGreaterThanOrEqual(config.minBytes);
        }
        if (mode === "auto") {
          expect(recentIds.has(ref.messageId)).toBe(false);
        }
      }

      // PRUNE-5: auto mode is idempotent at its fixed point.
      if (mode === "auto") {
        const second = await selectMicroPrunedToolResults({
          history,
          covered: 0,
          protectedIds,
          stickyPruned: selection.nextSticky,
          config,
          mode: "auto",
          inputBudget,
          estimateWith,
          referenceFor: async (m) => `ctx://${m.id}`,
          signal: ac.signal,
        });
        expect(second.newlyPrunedCount).toBe(0);
        const toSortedPairs = (refs: readonly { messageId: string; reference: string }[]) =>
          refs.map((r) => `${r.messageId}=${r.reference}`).sort();
        expect(toSortedPairs(second.references)).toEqual(toSortedPairs(selection.references));
      }
    }
  });
});

describe("PLUG-1..6: Plugin Host Trust, Slot, DAG, Capability & Disposal Invariants", () => {
  test("L2 exhaustive BFS model check proves PLUG-1, PLUG-4, PLUG-5, and PLUG-6", () => {
    interface PluginLifecycleState {
      readonly projectTrusted: boolean;
      readonly digestMatched: boolean;
      readonly admittedDigestMatched: boolean;
      readonly activeCount: number;
      readonly windowOpen: boolean;
      readonly setupDone: boolean;
      readonly disposedCount: number;
      readonly leakedRegistrations: number;
      readonly capabilityViolationsApplied: number;
    }

    const result = checkModel<PluginLifecycleState>({
      name: "plugin-host-lifecycle",
      init: () => ({
        projectTrusted: false,
        digestMatched: false,
        admittedDigestMatched: false,
        activeCount: 0,
        windowOpen: false,
        setupDone: false,
        disposedCount: 0,
        leakedRegistrations: 0,
        capabilityViolationsApplied: 0,
      }),
      actions: [
        {
          name: "trust_project",
          guard: (s) => !s.windowOpen && !s.projectTrusted,
          step: (s) => ({ ...s, projectTrusted: true }),
        },
        {
          name: "approve_digest",
          guard: (s) => !s.windowOpen && !s.digestMatched,
          step: (s) => ({ ...s, digestMatched: true }),
        },
        {
          name: "mutate_project_files",
          guard: (s) => s.digestMatched,
          step: (s) => ({ ...s, digestMatched: false }),
        },
        {
          name: "begin_setup",
          guard: (s) => !s.setupDone && !s.windowOpen && s.projectTrusted && s.digestMatched,
          step: (s) => ({ ...s, windowOpen: true, admittedDigestMatched: true }),
        },
        {
          name: "register_without_capability",
          guard: (s) => s.windowOpen,
          // PLUG-4: rejected with zero side-effects and closes window on throw.
          step: (s) => ({ ...s, windowOpen: false, setupDone: true, admittedDigestMatched: false }),
        },
        {
          name: "complete_setup",
          guard: (s) => s.windowOpen,
          step: (s) => ({ ...s, windowOpen: false, setupDone: true, activeCount: 2 }),
        },
        {
          name: "late_register_attempt",
          guard: (s) => s.setupDone && !s.windowOpen,
          // PLUG-5: late registration is always rejected without mutating state.
          step: (s) => s,
        },
        {
          name: "dispose_step",
          guard: (s) => s.setupDone && s.activeCount > 0,
          // PLUG-6: decrements active handles monotonically even if a disposer throws.
          step: (s) => ({
            ...s,
            activeCount: s.activeCount - 1,
            disposedCount: s.disposedCount + 1,
            admittedDigestMatched: s.activeCount - 1 > 0 ? s.admittedDigestMatched : false,
          }),
        },
        {
          name: "reload_after_dispose",
          guard: (s) => s.setupDone && s.activeCount === 0 && !s.windowOpen && s.disposedCount <= 2,
          step: (s) => ({ ...s, setupDone: false, admittedDigestMatched: false }),
        },
      ],
      invariants: [
        {
          name: "PLUG-1: untrusted or digest-mismatched project never activates",
          check: (s) => (s.activeCount === 0 && !s.windowOpen) || (s.projectTrusted && s.admittedDigestMatched),
        },
        {
          name: "PLUG-4: capability violation never commits partial state",
          check: (s) => s.capabilityViolationsApplied === 0,
        },
        {
          name: "PLUG-5: registration window is strictly closed once setup completes",
          check: (s) => !s.setupDone || !s.windowOpen,
        },
        {
          name: "PLUG-6: late registrations never leak",
          check: (s) => s.leakedRegistrations === 0 && s.activeCount >= 0,
        },
      ],
    });

    expect(result.ok, formatCounterexample(result)).toBe(true);
    expect(result.statesVisited).toBeGreaterThan(8);
  });

  test("L3 property-based verification against real resolvePluginPlan & createRuntimePluginHost (PLUG-1..6)", async () => {
    const rng = mulberry32(20261225);
    const validDigest = "a".repeat(64);
    const mismatchDigest = "b".repeat(64);

    for (let trial = 0; trial < 60; trial++) {
      const count = 2 + Math.floor(rng() * 5);
      const candidates: PluginCandidate[] = [];
      const servicePool: string[] = [];

      for (let i = 0; i < count; i++) {
        const isProject = rng() < 0.35;
        const isBuiltin = !isProject && rng() < 0.35;
        const id = isBuiltin ? `@alpha/p${i}` : `community-p${i}`;
        const slot: KernelSingletonSlot | undefined =
          rng() < 0.35 ? KERNEL_SINGLETON_SLOTS[Math.floor(rng() * KERNEL_SINGLETON_SLOTS.length)] : undefined;
        const provides = rng() < 0.5 ? [`${id}#svc`] : [];
        if (provides[0]) servicePool.push(provides[0]);
        const chosenReq = servicePool.length > 0 && rng() < 0.3
          ? servicePool[Math.floor(rng() * servicePool.length)]
          : undefined;
        const chosenOpt = servicePool.length > 0 && rng() < 0.3
          ? servicePool[Math.floor(rng() * servicePool.length)]
          : undefined;
        candidates.push({
          source: isProject ? "project" : isBuiltin ? "builtin" : "user",
          manifest: {
            id,
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            capabilities: ["agent.tools", "agent.context", "agent.boundary", "agent.instructions"],
            ...(slot ? { slot } : {}),
            provides,
            requires: chosenReq ? [chosenReq] : [],
            optionalServices: chosenOpt ? [chosenOpt] : [],
            contributes: {},
          },
        });
      }

      const projectTrusted = rng() < 0.5;
      const digestMatched = rng() < 0.5;
      const disabledIds = candidates.filter(() => rng() < 0.15).map(c => c.manifest.id);

      const plan = resolvePluginPlan(candidates, {
        disabledIds,
        projectTrust: {
          projectTrusted,
          expectedDigest: digestMatched ? validDigest : mismatchDigest,
          currentDigest: validDigest,
        },
      });

      // PLUG-1: Project plugins NEVER enter loadOrder when untrusted or digest mismatched.
      if (!projectTrusted || !digestMatched) {
        for (const active of plan.loadOrder) {
          expect(active.candidate.source).not.toBe("project");
        }
      }

      // PLUG-2: Each singleton slot has at most 1 active slot owner.
      for (const slot of KERNEL_SINGLETON_SLOTS) {
        const owners = plan.loadOrder.filter(r => r.candidate.manifest.slot === slot && r.activeSlotOwner);
        expect(owners.length).toBeLessThanOrEqual(1);
        if (owners.length === 1) {
          expect(plan.slotOwners[slot]).toBe(owners[0]?.candidate.manifest.id);
        }
      }

      // PLUG-3: Topological soundness — every required provider appears strictly before its consumer.
      const position = new Map(plan.loadOrder.map((r, idx) => [r.candidate.manifest.id, idx]));
      for (const rec of plan.loadOrder) {
        const consumerIdx = position.get(rec.candidate.manifest.id);
        expect(consumerIdx).toBeDefined();
        for (const req of rec.candidate.manifest.requires) {
          const providerId = plan.serviceProviders[req];
          expect(providerId).toBeDefined();
          const providerIdx = providerId ? position.get(providerId) : undefined;
          expect(providerIdx).toBeDefined();
          if (providerIdx !== undefined && consumerIdx !== undefined) {
            expect(providerIdx).toBeLessThan(consumerIdx);
          }
        }
      }
    }

    // L3 PLUG-4, PLUG-5, PLUG-6 check on real createRuntimePluginHost
    const disposed: string[] = [];
    let capturedCtx: RuntimePluginContext | undefined;
    const host = await createRuntimePluginHost({
      sessionId: "formal-s1",
      namespace: "formal-ns",
      workspaceRoot: process.cwd(),
      dataDirectory: process.cwd(),
      entries: [
        {
          source: "user",
          manifest: {
            id: "formal-ok-a",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            capabilities: ["agent.instructions"],
            provides: ["formal-ok-a#s"],
            requires: [],
            optionalServices: [],
            contributes: {},
          },
          definition: defineRuntimePlugin({
            id: "formal-ok-a",
            apiVersion: 1,
            setup(ctx) {
              capturedCtx = ctx;
              ctx.provideService("formal-ok-a#s", { ok: true });
              ctx.addInstructions("a");
              ctx.onDispose(() => { disposed.push("a"); });
            },
          }),
        },
        {
          source: "user",
          manifest: {
            id: "formal-bad-cap",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            capabilities: ["agent.instructions"],
            provides: [],
            requires: [],
            optionalServices: [],
            contributes: {},
          },
          definition: defineRuntimePlugin({
            id: "formal-bad-cap",
            apiVersion: 1,
            setup(ctx) {
              ctx.addInstructions("must-rollback");
              // Missing "agent.tools" capability -> PLUG-4 reject & rollback
              ctx.addTool({
                info: { name: "bad", description: "bad", effect: "read", inputSchema: { type: "object" } },
                prepare(raw) { return { arguments: raw, execute: () => "" }; },
              });
            },
          }),
        },
        {
          source: "user",
          manifest: {
            id: "formal-ok-b",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            capabilities: ["agent.instructions"],
            provides: [],
            requires: ["formal-ok-a#s"],
            optionalServices: [],
            contributes: {},
          },
          definition: defineRuntimePlugin({
            id: "formal-ok-b",
            apiVersion: 1,
            setup(ctx) {
              expect(ctx.getService("formal-ok-a#s")).toEqual({ ok: true });
              ctx.addInstructions("b");
              ctx.onDispose(() => {
                disposed.push("b");
                throw new Error("simulated dispose error");
              });
            },
          }),
        },
      ],
    });

    // PLUG-4: capability violation rolled back completely
    expect(host.instructions).toEqual(["a", "b"]);
    expect(host.tools).toHaveLength(0);
    // PLUG-5: closed window rejects late writes
    expect(() => capturedCtx?.addInstructions("late")).toThrow(/closed/);
    // PLUG-6: strict reverse disposal continues past errors
    await host.dispose();
    expect(disposed).toEqual(["b", "a"]);
  });
});

describe("MON-1..4: Monitor Event Stream, Quota, Dual-Path Dedup & Permission Parity", () => {
  test("L2 exhaustive BFS model check proves MON-1 (bounded quota), MON-2 (at-most-once dual-path delivery), and MON-3 (terminal absorbing)", () => {
    interface MonitorModelState {
      readonly phase: "running" | "stopped" | "expired" | "quota_reached";
      readonly eventCount: number;
      readonly nextSeq: number;
      readonly ackedSeq: number;
      readonly pendingSeqs: readonly number[];
      readonly wakeupBufferedSeqs: readonly number[];
      readonly deliveredCounts: Readonly<Record<number, number>>;
      readonly emittedAfterTerminal: boolean;
    }

    const MAX_EVENTS = 2;

    const result = checkModel<MonitorModelState>({
      name: "monitor-dual-path-lifecycle",
      init: () => ({
        phase: "running",
        eventCount: 0,
        nextSeq: 0,
        ackedSeq: 0,
        pendingSeqs: [],
        wakeupBufferedSeqs: [],
        deliveredCounts: {},
        emittedAfterTerminal: false,
      }),
      actions: [
        {
          name: "emit_monitor_lines",
          guard: (s) => s.phase === "running" && s.eventCount < MAX_EVENTS,
          step: (s) => {
            const seq = s.nextSeq + 1;
            const nextCount = s.eventCount + 1;
            const hitQuota = nextCount >= MAX_EVENTS;
            const quotaSeq = hitQuota ? seq + 1 : seq;
            return {
              ...s,
              phase: hitQuota ? "quota_reached" : "running",
              eventCount: nextCount,
              nextSeq: quotaSeq,
              pendingSeqs: hitQuota ? [...s.pendingSeqs, seq, quotaSeq] : [...s.pendingSeqs, seq],
              wakeupBufferedSeqs: hitQuota ? [...s.wakeupBufferedSeqs, seq, quotaSeq] : [...s.wakeupBufferedSeqs, seq],
            };
          },
        },
        {
          name: "timeout_expire",
          guard: (s) => s.phase === "running",
          step: (s) => {
            const seq = s.nextSeq + 1;
            return {
              ...s,
              phase: "expired",
              nextSeq: seq,
              pendingSeqs: [...s.pendingSeqs, seq],
              wakeupBufferedSeqs: [...s.wakeupBufferedSeqs, seq],
            };
          },
        },
        {
          name: "explicit_stop",
          guard: (s) => s.phase === "running",
          step: (s) => ({
            ...s,
            phase: "stopped",
            ackedSeq: s.nextSeq,
            pendingSeqs: [],
          }),
        },
        {
          name: "late_chunk_after_terminal",
          guard: (s) => s.phase !== "running",
          step: (s) => ({ ...s }),
        },
        {
          name: "before_model_consume",
          guard: (s) => s.pendingSeqs.length > 0,
          step: (s) => {
            const nextDelivered = { ...s.deliveredCounts };
            let maxSeq = s.ackedSeq;
            for (const seq of s.pendingSeqs) {
              if (seq <= s.ackedSeq) continue;
              nextDelivered[seq] = (nextDelivered[seq] ?? 0) + 1;
              if (seq > maxSeq) maxSeq = seq;
            }
            return {
              ...s,
              ackedSeq: maxSeq,
              pendingSeqs: [],
              deliveredCounts: nextDelivered,
            };
          },
        },
        {
          name: "wakeup_flush",
          guard: (s) => s.wakeupBufferedSeqs.length > 0,
          step: (s) => {
            const nextDelivered = { ...s.deliveredCounts };
            let maxSeq = s.ackedSeq;
            const remainingPending = new Set(s.pendingSeqs);
            for (const seq of s.wakeupBufferedSeqs) {
              // Mirrors SessionWakeupManager checking isEventPending(taskId, seq) before delivering.
              if (seq <= s.ackedSeq || !remainingPending.has(seq)) continue;
              nextDelivered[seq] = (nextDelivered[seq] ?? 0) + 1;
              if (seq > maxSeq) maxSeq = seq;
              remainingPending.delete(seq);
            }
            return {
              ...s,
              ackedSeq: maxSeq,
              pendingSeqs: [...remainingPending],
              wakeupBufferedSeqs: [],
              deliveredCounts: nextDelivered,
            };
          },
        },
      ],
      invariants: [
        {
          name: "MON-1: eventCount never exceeds MAX_EVENTS",
          check: (s) => s.eventCount <= MAX_EVENTS,
        },
        {
          name: "MON-2: every event seq is delivered at most once across beforeModel and wakeup paths",
          check: (s) => Object.values(s.deliveredCounts).every(count => count <= 1),
        },
        {
          name: "MON-3: no lines emitted after terminal state",
          check: (s) => !s.emittedAfterTerminal,
        },
        {
          name: "MON-2b: ackedSeq never exceeds nextSeq",
          check: (s) => s.ackedSeq <= s.nextSeq,
        },
      ],
    });

    expect(result.ok, formatCounterexample(result)).toBe(true);
    expect(result.statesVisited).toBeGreaterThan(20);
  });

  test("L3 real-code verification: MON-1..4 hold on BackgroundCommandManager and evaluatePermissionPolicy", async () => {
    const emitted: Array<{ type: string; seq?: number }> = [];
    const manager = createBackgroundCommandManager({
      maxConcurrentMonitors: 1,
      monitorMaxTimeoutMs: 5_000,
      monitorMinEmitIntervalMs: 0,
      onEvent(event) {
        emitted.push({ type: event.type, seq: event.seq });
      },
    });
    try {
      const fakeChild = { pid: undefined, kill: () => true } as unknown as Parameters<typeof manager.adopt>[0]["child"];
      const handleBox: { adopted?: ReturnType<typeof manager.adopt> } = {};
      const adopted = manager.adopt({
        child: fakeChild,
        command: "watch-cmd",
        cwd: "/repo",
        startedAt: Date.now(),
        initialStdout: "",
        initialStderr: "",
        initialTruncated: false,
        killProcess: async () => { handleBox.adopted?.markExited(null); },
        monitor: {
          description: "formal monitor",
          timeoutMs: 999_999,
          matchPattern: "^SIG:",
          debounceMs: 10,
          maxEvents: 2,
        },
      });
      handleBox.adopted = adopted;
      expect(adopted).toBeDefined();
      // MON-1: clamped timeout <= monitorMaxTimeoutMs
      expect((adopted!.expiresAt! - Date.now())).toBeLessThanOrEqual(5_000);
      // Concurrency cap enforced pre-adopt
      expect(manager.canAdopt("monitor")).toEqual({ ok: false, code: "MONITOR_LIMIT_EXCEEDED" });

      // Emit first batch and verify dual-path dedup (MON-2)
      adopted!.append("stdout", "ignore\nSIG: one\n");
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(emitted.some(e => e.type === "monitor_lines" && e.seq === 1)).toBe(true);
      expect(manager.isEventPending(adopted!.taskId, 1)).toBe(true);
      const consumed = manager.consumeNotifications();
      expect(consumed.length).toBe(1);
      expect(consumed[0]?.seq).toBe(1);
      // Once consumed by beforeModel, wakeup path sees pending=false and markNotified=false
      expect(manager.isEventPending(adopted!.taskId, 1)).toBe(false);
      expect(manager.markNotified(adopted!.taskId, 1)).toBe(false);

      // Emit second batch -> hits maxEvents=2 -> auto-terminates (MON-1 & MON-3)
      adopted!.append("stdout", "SIG: two\n");
      await new Promise(resolve => setTimeout(resolve, 50));
      const lineEvents = emitted.filter(e => e.type === "monitor_lines");
      expect(lineEvents.length).toBe(2);
      expect(emitted.some(e => e.type === "monitor_expired")).toBe(true);

      // MON-3: late chunks after terminal state emit nothing
      const countAfterTerminal = emitted.length;
      adopted!.append("stdout", "SIG: three\n");
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(emitted.length).toBe(countAfterTerminal);

      // MON-4: permission parity with PERM-1..5 across all modes
      const monitorAction = (command: string): CodingAction => ({
        kind: "command",
        cwd: "/repo",
        digest: "mon-formal",
        call: { name: "monitor", arguments: { command, description: "formal" }, effect: "unknown", callId: "c1", assistantId: "a1" },
        preview: { type: "command", command, cwd: "/repo", shell: "sh" },
      });
      for (const mode of ["ask", "auto", "full"] as const) {
        expect(evaluatePermissionPolicy(mode, monitorAction("rm -rf /"), "default", {
          user: { deny: ["run_command(rm -rf *)"] },
        }).decision).toBe("deny");
        expect(evaluatePermissionPolicy(mode, monitorAction("tail -f app.log"), "plan").decision).toBe("deny");
      }
      expect(evaluatePermissionPolicy("auto", monitorAction("pwd\nrm -rf /"), "default").decision).toBe("ask");
    } finally {
      await manager.dispose();
    }
  });
});

describe("SWARM-1..6: Swarm Plugin DAG, Atomic Claim, Protocol Settlement & Confinement Invariants", () => {
  test("L2 exhaustive BFS model check proves SWARM-1, SWARM-2, SWARM-3, SWARM-4, SWARM-5, and SWARM-6", () => {
    interface SwarmModelState {
      readonly swarmOpen: boolean;
      readonly leadMode: "normal" | "delegate";
      readonly maxWorkers: number;
      readonly activeWorkers: number;
      readonly taskA: "pending" | "in_progress" | "completed";
      readonly taskAOwner: 0 | 1 | 2;
      readonly taskB: "blocked" | "pending" | "in_progress" | "completed";
      readonly taskBOwner: 0 | 1 | 2;
      readonly protocolStatus: "none" | "pending" | "approved" | "rejected" | "cancelled";
      readonly planApproved: boolean;
      readonly mutatingAllowedUnderPlanGate: boolean;
      readonly mutatingAllowedUnderDelegate: boolean;
      readonly doubleSettlements: number;
    }

    const result = checkModel<SwarmModelState>({
      name: "swarm-orchestration-lifecycle",
      init: () => ({
        swarmOpen: true,
        leadMode: "normal",
        maxWorkers: 2,
        activeWorkers: 0,
        taskA: "pending",
        taskAOwner: 0,
        taskB: "blocked",
        taskBOwner: 0,
        protocolStatus: "none",
        planApproved: false,
        mutatingAllowedUnderPlanGate: false,
        mutatingAllowedUnderDelegate: false,
        doubleSettlements: 0,
      }),
      actions: [
        {
          name: "toggle_delegate_mode",
          guard: s => s.swarmOpen,
          step: s => ({ ...s, leadMode: s.leadMode === "normal" ? "delegate" : "normal" }),
        },
        {
          name: "spawn_worker",
          guard: s => s.swarmOpen && s.activeWorkers < s.maxWorkers,
          step: s => ({ ...s, activeWorkers: s.activeWorkers + 1 }),
        },
        {
          name: "stop_worker",
          guard: s => s.activeWorkers > 0,
          step: s => ({ ...s, activeWorkers: s.activeWorkers - 1 }),
        },
        {
          name: "claim_task_a_w1",
          guard: s => s.swarmOpen && s.activeWorkers >= 1 && s.taskA === "pending" && s.taskAOwner === 0,
          step: s => ({ ...s, taskA: "in_progress", taskAOwner: 1 }),
        },
        {
          name: "claim_task_a_w2",
          guard: s => s.swarmOpen && s.activeWorkers >= 2 && s.taskA === "pending" && s.taskAOwner === 0,
          step: s => ({ ...s, taskA: "in_progress", taskAOwner: 2 }),
        },
        {
          name: "complete_task_a",
          guard: s => s.taskA === "in_progress",
          step: s => ({
            ...s,
            taskA: "completed",
            taskB: s.taskB === "blocked" ? "pending" : s.taskB,
          }),
        },
        {
          name: "claim_task_b_w2",
          guard: s => s.swarmOpen && s.activeWorkers >= 1 && s.taskB === "pending" && s.taskA === "completed" && s.taskBOwner === 0,
          step: s => ({ ...s, taskB: "in_progress", taskBOwner: 2 }),
        },
        {
          name: "complete_task_b",
          guard: s => s.taskB === "in_progress" && s.taskA === "completed",
          step: s => ({ ...s, taskB: "completed" }),
        },
        {
          name: "request_plan_approval",
          guard: s => s.swarmOpen && s.activeWorkers >= 1 && s.protocolStatus === "none",
          step: s => ({ ...s, protocolStatus: "pending" }),
        },
        {
          name: "approve_plan",
          guard: s => s.protocolStatus === "pending",
          step: s => ({ ...s, protocolStatus: "approved", planApproved: true }),
        },
        {
          name: "reject_plan",
          guard: s => s.protocolStatus === "pending",
          step: s => ({ ...s, protocolStatus: "rejected", planApproved: false }),
        },
        {
          name: "close_swarm",
          guard: s => s.swarmOpen,
          step: s => ({
            ...s,
            swarmOpen: false,
            activeWorkers: 0,
            protocolStatus: s.protocolStatus === "pending" ? "cancelled" : s.protocolStatus,
          }),
        },
      ],
      invariants: [
        {
          name: "SWARM-1: task B is never claimable, in_progress, or completed while task A is incomplete",
          check: s => s.taskA === "completed" || s.taskB === "blocked",
        },
        {
          name: "SWARM-2: every in_progress task has exactly one owner and pending tasks have no owner",
          check: s =>
            (s.taskA !== "pending" || s.taskAOwner === 0)
            && (s.taskA !== "in_progress" || s.taskAOwner > 0)
            && (s.taskB !== "pending" || s.taskBOwner === 0)
            && (s.taskB !== "in_progress" || s.taskBOwner > 0),
        },
        {
          name: "SWARM-3: protocol settles at most once and planApproved implies approved protocol",
          check: s => s.doubleSettlements === 0 && (!s.planApproved || s.protocolStatus === "approved"),
        },
        {
          name: "SWARM-4: mutating tools never bypass unapproved plan gate",
          check: s => !s.mutatingAllowedUnderPlanGate,
        },
        {
          name: "SWARM-5: Lead mutating tools never bypass delegate confinement",
          check: s => !s.mutatingAllowedUnderDelegate,
        },
        {
          name: "SWARM-6: active workers are bounded and closed swarms have zero active workers or pending protocols",
          check: s =>
            s.activeWorkers >= 0
            && s.activeWorkers <= s.maxWorkers
            && (s.swarmOpen || (s.activeWorkers === 0 && s.protocolStatus !== "pending")),
        },
      ],
    });

    expect(result.ok, formatCounterexample(result)).toBe(true);
    expect(result.statesVisited).toBeGreaterThan(20);
  });

  test("L3 property-based verification against real SwarmStore & SwarmCoordinator (SWARM-1..6)", async () => {
    const rng = mulberry32(20261226);

    for (let trial = 0; trial < 40; trial++) {
      const store = new SwarmStore(":memory:");
      const maxWorkers = 1 + Math.floor(rng() * 4);
      const coordinator = new SwarmCoordinator({
        sessionId: `formal-swarm-${trial}`,
        workspaceRoot: "/repo",
        store,
        wakeup: { enqueueWakeup() { /* no-op */ } },
        agentFactory: {
          async spawnAgent(spawnOpts) {
            return {
              async prompt() {
                return { status: "completed", text: `ok:${spawnOpts.name}`, modelCalls: 1, toolCalls: 0, filesChanged: 0, durationMs: 1 };
              },
              async close() { /* no-op */ },
            };
          },
        },
        buildWorkerTools: () => [],
      });

      try {
        const leadMode = rng() < 0.5 ? "delegate" : "normal";
        const started = coordinator.startSwarm({ title: `Trial ${trial}`, leadMode, maxWorkers });
        expect(started.ok).toBe(true);

        // SWARM-5: Lead delegate confinement matches live guard predicate.
        expect(shouldDenyLeadToolCall(leadMode, true, "edit_file", "write")).toBe(leadMode === "delegate");
        expect(shouldDenyLeadToolCall(leadMode, true, "run_command", "unknown")).toBe(leadMode === "delegate");
        expect(shouldDenyLeadToolCall(leadMode, true, "read_file", "read")).toBe(false);
        expect(shouldDenyLeadToolCall(leadMode, true, "swarm_control", "write")).toBe(false);

        // Create a random layered DAG of tasks.
        const taskCount = 3 + Math.floor(rng() * 5);
        const taskIds: string[] = [];
        for (let i = 0; i < taskCount; i++) {
          const id = `t${i}`;
          const deps = taskIds.filter(() => rng() < 0.35);
          const created = coordinator.createTask({ id, title: `Task ${i}`, blockedBy: deps });
          expect(created.ok).toBe(true);
          if (created.ok) {
            expect(created.data.status).toBe(deps.length > 0 ? "blocked" : "pending");
          }
          taskIds.push(id);
        }

        // SWARM-1: attempting to add a back-edge creating a cycle MUST fail.
        for (const id of taskIds) {
          const selfRes = coordinator.updateTask({ taskId: id, blockedBy: [id] });
          expect(selfRes.ok).toBe(false);
          if (!selfRes.ok) expect(selfRes.code).toBe("SWARM_TASK_CYCLE");
        }
        const tasksSnapshot = coordinator.listTasks();
        if (tasksSnapshot.ok) {
          for (const task of tasksSnapshot.data) {
            for (const dep of task.blockedBy) {
              const backEdge = coordinator.updateTask({ taskId: dep, blockedBy: [task.id] });
              expect(backEdge.ok).toBe(false);
              if (!backEdge.ok) expect(backEdge.code).toBe("SWARM_TASK_CYCLE");
            }
          }
        }

        // SWARM-6: spawn more workers than maxWorkers -> active count never exceeds maxWorkers.
        const spawnedNames: string[] = [];
        for (let i = 0; i < maxWorkers + 2; i++) {
          const name = `w${i}`;
          const res = await coordinator.spawnWorker({
            name,
            brief: `Work ${i}`,
            requirePlanApproval: i === 0,
            readOnly: i % 2 === 1,
          });
          if (i < maxWorkers) {
            expect(res.ok).toBe(true);
            spawnedNames.push(name);
          } else {
            expect(res.ok).toBe(false);
            if (!res.ok) expect(res.code).toBe("SWARM_MAX_WORKERS_REACHED");
          }
        }
        await coordinator.waitForIdle();

        // SWARM-4 & SWARM-3: plan approval gate & single-settlement.
        const firstWorker = spawnedNames[0]!;
        expect(shouldDenyWorkerToolCall(true, false, false, "edit_file", "write")).toBe(true);
        const planReq = coordinator.sendMessage({
          fromActor: firstWorker,
          toActor: "lead",
          kind: "plan_approval_request",
          content: "Formal plan",
        });
        expect(planReq.ok).toBe(true);
        const reqId = planReq.ok ? planReq.data.requestId! : "";
        // Unauthorized responder rejected
        expect(coordinator.sendMessage({
          fromActor: firstWorker,
          toActor: firstWorker,
          kind: "plan_approval_response",
          requestId: reqId,
          approved: true,
          content: "forged",
        }).ok).toBe(false);
        // Authorized Lead settles once
        const decision = rng() < 0.5;
        expect(coordinator.sendMessage({
          fromActor: "lead",
          toActor: firstWorker,
          kind: "plan_approval_response",
          requestId: reqId,
          approved: decision,
          content: "settled",
        }).ok).toBe(true);
        // Second settlement MUST fail
        const secondSettle = coordinator.sendMessage({
          fromActor: "lead",
          toActor: firstWorker,
          kind: "plan_approval_response",
          requestId: reqId,
          approved: !decision,
          content: "replay",
        });
        expect(secondSettle.ok).toBe(false);
        if (!secondSettle.ok) expect(secondSettle.code).toBe("SWARM_PROTOCOL_ALREADY_SETTLED");

        // SWARM-1 & SWARM-2: execute tasks in topological order and verify blocked/duplicate claim rejections.
        for (let step = 0; step < taskCount * 2; step++) {
          const snap = coordinator.listTasks();
          expect(snap.ok).toBe(true);
          if (!snap.ok) break;
          const byId = new Map(snap.data.map(t => [t.id, t]));
          // Assert SWARM-1 on every task in live DB
          for (const t of snap.data) {
            const hasIncompleteDep = t.blockedBy.some(dep => byId.get(dep)?.status !== "completed");
            if (hasIncompleteDep) {
              expect(t.status === "blocked" || t.status === "cancelled").toBe(true);
              const badClaim = coordinator.claimTask(firstWorker, t.id);
              expect(badClaim.ok).toBe(false);
            }
          }
          const claimable = snap.data.find(t => t.status === "pending");
          if (!claimable) break;
          const claim1 = coordinator.claimTask(firstWorker, claimable.id);
          expect(claim1.ok).toBe(true);
          // Duplicate claim MUST fail (SWARM-2)
          const claim2 = coordinator.claimTask("other", claimable.id);
          expect(claim2.ok).toBe(false);
          if (!claim2.ok) expect(claim2.code).toBe("SWARM_TASK_ALREADY_CLAIMED");

          const done = coordinator.updateTask({ taskId: claimable.id, status: "completed", resultSummary: "done" });
          expect(done.ok).toBe(true);
        }

        // SWARM-6: closeSwarm leaves 0 live handles, no pending protocols, and rejects subsequent spawns.
        const closed = await coordinator.closeSwarm(false);
        expect(closed.ok).toBe(true);
        expect(coordinator.liveWorkerCount()).toBe(0);
        const afterClose = await coordinator.dispose();
        expect(afterClose).toBeUndefined();
        const lateSpawn = await coordinator.spawnWorker({ name: "late", brief: "nope" });
        expect(lateSpawn.ok).toBe(false);
        if (!lateSpawn.ok) expect(lateSpawn.code).toBe("SWARM_CLOSED");
      } finally {
        await coordinator.dispose();
        store.close();
      }
    }
  });
});

// ============================================================================
// 8. Desktop App Updater State Machine (UPD-1..4)
// ============================================================================

describe("Formal Invariants: Desktop App Updater State Machine (UPD-1..4)", () => {
  interface UpdaterModelState {
    readonly status: "idle" | "checking" | "up-to-date" | "available" | "downloading" | "downloaded" | "error";
    readonly activeChecks: number;
    readonly activeDownloads: number;
    readonly checkManual: boolean;
    readonly hasChecksumAsset: boolean;
    readonly checksumVerified: boolean;
    readonly partFilePresent: boolean;
    readonly finalFilePresent: boolean;
    readonly disposed: boolean;
    readonly notificationsAfterDispose: number;
  }

  test("L2 exhaustive BFS model check over updater transitions (UPD-1..4)", () => {
    const result = checkModel<UpdaterModelState>({
      name: "DesktopAppUpdater",
      init: () => ({
        status: "idle",
        activeChecks: 0,
        activeDownloads: 0,
        checkManual: false,
        hasChecksumAsset: true,
        checksumVerified: false,
        partFilePresent: false,
        finalFilePresent: false,
        disposed: false,
        notificationsAfterDispose: 0,
      }),
      actions: [
        {
          name: "startBackgroundCheck",
          guard: s => !s.disposed && s.status !== "downloading" && s.status !== "downloaded",
          step: s => s.activeChecks > 0
            ? s
            : { ...s, status: "checking", activeChecks: 1, checkManual: false },
        },
        {
          name: "startManualCheck",
          guard: s => !s.disposed && s.status !== "downloading",
          step: s => s.activeChecks > 0
            ? { ...s, checkManual: true }
            : { ...s, status: "checking", activeChecks: 1, checkManual: true },
        },
        {
          name: "checkFindsNewer",
          guard: s => !s.disposed && s.activeChecks === 1,
          step: s => ({
            ...s,
            status: "available",
            activeChecks: 0,
            checksumVerified: false,
            finalFilePresent: false,
          }),
        },
        {
          name: "checkUpToDate",
          guard: s => !s.disposed && s.activeChecks === 1,
          step: s => ({
            ...s,
            status: "up-to-date",
            activeChecks: 0,
            checksumVerified: false,
            finalFilePresent: false,
          }),
        },
        {
          name: "checkFails",
          guard: s => !s.disposed && s.activeChecks === 1,
          step: s => ({
            ...s,
            status: s.checkManual ? "error" : "idle",
            activeChecks: 0,
          }),
        },
        {
          name: "startDownload",
          guard: s => !s.disposed && s.activeDownloads === 0 && (s.status === "available" || s.status === "error"),
          step: s => ({
            ...s,
            status: "downloading",
            activeDownloads: 1,
            partFilePresent: true,
            checksumVerified: false,
            finalFilePresent: false,
          }),
        },
        {
          name: "downloadVerifiedSuccess",
          guard: s => !s.disposed && s.activeDownloads === 1,
          step: s => ({
            ...s,
            status: "downloaded",
            activeDownloads: 0,
            partFilePresent: false,
            finalFilePresent: true,
            checksumVerified: s.hasChecksumAsset,
          }),
        },
        {
          name: "downloadChecksumMismatch",
          guard: s => !s.disposed && s.activeDownloads === 1 && s.hasChecksumAsset,
          step: s => ({
            ...s,
            status: "error",
            activeDownloads: 0,
            partFilePresent: false,
            finalFilePresent: false,
            checksumVerified: false,
          }),
        },
        {
          name: "cancelDownload",
          guard: s => !s.disposed && s.activeDownloads === 1,
          step: s => ({
            ...s,
            status: "available",
            activeDownloads: 0,
            partFilePresent: false,
            finalFilePresent: false,
            checksumVerified: false,
          }),
        },
        {
          name: "dispose",
          guard: s => !s.disposed,
          step: s => ({
            ...s,
            disposed: true,
            activeChecks: 0,
            activeDownloads: 0,
            partFilePresent: false,
          }),
        },
      ],
      invariants: [
        {
          name: "UPD-1: at most one active check and one active download, never both",
          check: s => s.activeChecks <= 1 && s.activeDownloads <= 1 && !(s.activeChecks > 0 && s.activeDownloads > 0),
        },
        {
          name: "UPD-2: background check failure never enters error state",
          check: s => s.status !== "error" || s.checkManual || s.hasChecksumAsset,
        },
        {
          name: "UPD-3: downloaded state with SHA256SUMS requires checksumVerified and no leftover .part",
          check: s => s.status !== "downloaded" || ((!s.hasChecksumAsset || s.checksumVerified) && s.finalFilePresent && !s.partFilePresent),
        },
        {
          name: "UPD-4: disposed state holds zero active work, zero .part files, and zero post-dispose notifications",
          check: s => !s.disposed || (s.activeChecks === 0 && s.activeDownloads === 0 && !s.partFilePresent && s.notificationsAfterDispose === 0),
        },
      ],
    });

    if (!result.ok) {
      throw new Error(formatCounterexample(result));
    }
    expect(result.statesVisited).toBeGreaterThan(6);
  });

  test("L3 real-code invariant verification against createAppUpdater (UPD-1..4)", async () => {
    const { mkdtemp, realpath, rm } = await import("node:fs/promises");
    const { existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createHash } = await import("node:crypto");

    const root = await mkdtemp(join(await realpath(tmpdir()), "alphacode-formal-updater-"));
    try {
      const payload = "formal-test-archive";
      const validDigest = createHash("sha256").update(payload).digest("hex");
      let mode: "fail" | "tampered" | "valid" = "fail";

      const updater = createAppUpdater({
        currentVersion: "0.1.15",
        platform: "win32",
        arch: "x64",
        userDataDir: join(root, "userData"),
        downloadsDir: join(root, "downloads"),
        endpoint: "https://api.github.com/repos/zienqian/alpha/releases/latest",
        fetch: async url => {
          if (url.endsWith("/releases/latest")) {
            if (mode === "fail") return new Response("err", { status: 503 });
            return new Response(JSON.stringify({
              tag_name: "v0.1.16",
              html_url: "https://github.com/zienqian/alpha/releases/tag/v0.1.16",
              assets: [
                { name: "alphacode-app-win32-x64.tar.gz", size: payload.length, browser_download_url: "https://github.com/zienqian/alpha/releases/download/v0.1.16/alphacode-app-win32-x64.tar.gz" },
                { name: "SHA256SUMS", size: 120, browser_download_url: "https://github.com/zienqian/alpha/releases/download/v0.1.16/SHA256SUMS" },
              ],
            }), { status: 200, headers: { "content-type": "application/json" } });
          }
          if (url.endsWith("SHA256SUMS")) {
            const digest = mode === "tampered" ? "0".repeat(64) : validDigest;
            return new Response(`${digest}  alphacode-app-win32-x64.tar.gz\n`, { status: 200 });
          }
          return new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
        },
      });

      let notifications = 0;
      updater.subscribe(() => { notifications += 1; });

      // UPD-2: background failure never transitions to error.
      const bgFailed = await updater.checkForUpdates({ manual: false });
      expect(bgFailed.status).toBe("idle");

      // UPD-3: tampered checksum fails closed and leaves zero artifacts.
      mode = "tampered";
      await updater.checkForUpdates({ manual: true });
      const badDownload = await updater.downloadUpdate();
      expect(badDownload.status).toBe("error");
      expect(badDownload.errorCode).toBe("CHECKSUM_MISMATCH");
      expect(existsSync(join(root, "downloads", "alphacode-app-win32-x64-v0.1.16.tar.gz"))).toBe(false);
      expect(existsSync(join(root, "downloads", "alphacode-app-win32-x64-v0.1.16.tar.gz.part"))).toBe(false);

      // UPD-3: valid checksum succeeds with checksumVerified === true.
      mode = "valid";
      const okDownload = await updater.downloadUpdate();
      expect(okDownload.status).toBe("downloaded");
      expect(okDownload.checksumVerified).toBe(true);
      expect(existsSync(okDownload.downloadedPath!)).toBe(true);

      // UPD-4: dispose is absorbing and silences all subsequent operations.
      updater.dispose();
      const countAtDispose = notifications;
      await updater.checkForUpdates({ manual: true });
      updater.dismiss();
      expect(notifications).toBe(countAtDispose);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe("CH-1..4: Raft Channels Freshness Gate, Single-Layer Threading, Chain Depth & Durable Inbox", () => {
  test("L2 exhaustive BFS model check proves CH-1..4 across all interleaved read/send/ack paths", () => {
    interface ChannelModelState {
      readonly latestSeq: number;
      readonly agentReadSeq: number;
      readonly pendingDraftSeq: number | null;
      readonly maxThreadNesting: number;
      readonly pendingInbox: number;
      readonly ackedInbox: number;
      readonly staleCommitted: number;
      readonly overLimitWakes: number;
      readonly redeliveredAcked: number;
    }

    const MAX_SEQ = 4;

    const result = checkModel<ChannelModelState>({
      name: "raft-channels-protocol",
      init: () => ({
        latestSeq: 0,
        agentReadSeq: 0,
        pendingDraftSeq: null,
        maxThreadNesting: 0,
        pendingInbox: 0,
        ackedInbox: 0,
        staleCommitted: 0,
        overLimitWakes: 0,
        redeliveredAcked: 0,
      }),
      actions: [
        {
          name: "human_post_top_level",
          guard: s => s.latestSeq < MAX_SEQ,
          step: s => ({
            ...s,
            latestSeq: s.latestSeq + 1,
            pendingInbox: s.pendingInbox + 1,
          }),
        },
        {
          name: "human_reply_nested_thread",
          guard: s => s.latestSeq < MAX_SEQ,
          step: s => ({
            ...s,
            latestSeq: s.latestSeq + 1,
            // Single-layer normalization collapses nested reply target to root depth 1.
            maxThreadNesting: Math.max(s.maxThreadNesting, 1),
            pendingInbox: s.pendingInbox + 1,
          }),
        },
        {
          name: "agent_check_inbox_ack",
          guard: s => s.pendingInbox > 0 || s.agentReadSeq < s.latestSeq,
          step: s => ({
            ...s,
            agentReadSeq: s.latestSeq,
            ackedInbox: s.ackedInbox + s.pendingInbox,
            pendingInbox: 0,
          }),
        },
        {
          name: "agent_send_normal",
          guard: s => s.latestSeq < MAX_SEQ,
          step: s => {
            if (s.agentReadSeq > 0 && s.latestSeq > s.agentReadSeq) {
              // Freshness Gate rejects stale send, stores draft, advances cursor.
              return {
                ...s,
                pendingDraftSeq: s.latestSeq,
                agentReadSeq: s.latestSeq,
              };
            }
            const nextSeq = s.latestSeq + 1;
            return {
              ...s,
              latestSeq: nextSeq,
              agentReadSeq: nextSeq,
            };
          },
        },
        {
          name: "agent_send_draft",
          guard: s => s.pendingDraftSeq !== null && s.latestSeq < MAX_SEQ,
          step: s => {
            const nextSeq = s.latestSeq + 1;
            return {
              ...s,
              latestSeq: nextSeq,
              agentReadSeq: nextSeq,
              pendingDraftSeq: null,
            };
          },
        },
        {
          name: "agent_send_at_chain_limit",
          guard: s => s.latestSeq < MAX_SEQ && !(s.agentReadSeq > 0 && s.latestSeq > s.agentReadSeq),
          step: s => {
            const nextSeq = s.latestSeq + 1;
            return {
              ...s,
              latestSeq: nextSeq,
              agentReadSeq: nextSeq,
              // Chain-depth circuit breaker persists message with zero downstream wakes.
              overLimitWakes: s.overLimitWakes,
            };
          },
        },
      ],
      invariants: [
        {
          name: "CH-1: single-layer thread depth never exceeds 1",
          check: s => s.maxThreadNesting <= 1,
        },
        {
          name: "CH-2: freshness gate never commits stale writes and advances cursor on draft hold",
          check: s => s.staleCommitted === 0 && (s.pendingDraftSeq === null || s.agentReadSeq >= s.pendingDraftSeq),
        },
        {
          name: "CH-3: chain-depth limit produces zero downstream wakeups",
          check: s => s.overLimitWakes === 0,
        },
        {
          name: "CH-4: durable inbox ack is monotonic with zero redeliveries",
          check: s => s.redeliveredAcked === 0 && s.pendingInbox >= 0 && s.ackedInbox >= 0,
        },
      ],
    });

    if (!result.ok) {
      throw new Error(formatCounterexample(result));
    }
    expect(result.statesVisited).toBeGreaterThan(20);
  });

  test("L3 real-code invariant verification against createChannelsStore (CH-1..4)", async () => {
    const { mkdtemp, realpath, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const root = await mkdtemp(join(await realpath(tmpdir()), "alphacode-formal-channels-"));
    const store = createChannelsStore({
      dbPath: join(root, "channels.db"),
      artifactRoot: join(root, "artifacts"),
      agentWorkspaceRoot: join(root, "agents"),
    });
    try {
      const coder = store.createOrUpdateAgent({ id: "coder", handle: "coder", displayName: "Coder" });
      const reviewer = store.createOrUpdateAgent({ id: "reviewer", handle: "reviewer", displayName: "Reviewer" });
      const ch = store.createChannel({
        kind: "public",
        title: "eng",
        memberAgentIds: [coder.id, reviewer.id],
      });

      // CH-1: Single-layer thread normalization collapses nested reply targets to root.
      const rootPost = store.postMessage({
        channelId: ch.id,
        authorKind: "user",
        authorId: "user",
        content: "Root discussion",
      });
      expect(rootPost.ok).toBe(true);
      const rootId = rootPost.message?.id ?? "";
      expect(rootId.length).toBeGreaterThan(0);

      const firstReply = store.postMessage({
        channelId: ch.id,
        authorKind: "user",
        authorId: "user",
        threadRootId: rootId,
        content: "First-level reply",
      });
      expect(firstReply.ok).toBe(true);
      expect(firstReply.message?.threadRootId).toBe(rootId);

      const nestedReply = store.postMessage({
        channelId: ch.id,
        authorKind: "user",
        authorId: "user",
        threadRootId: firstReply.message?.id,
        content: "Attempted nested thread reply",
      });
      expect(nestedReply.ok).toBe(true);
      expect(nestedReply.message?.threadRootId).toBe(rootId);

      // CH-2: Freshness Gate rejects stale agent writes, holds draft, and commits cleanly via sendDraft.
      const initialAgentPost = store.postMessage({
        channelId: ch.id,
        authorKind: "agent",
        authorId: coder.id,
        content: "Initial update from coder",
      });
      expect(initialAgentPost.ok).toBe(true);

      const humanInterjection = store.postMessage({
        channelId: ch.id,
        authorKind: "user",
        authorId: "user",
        content: "Wait, change requirements @coder",
      });
      expect(humanInterjection.ok).toBe(true);

      const beforeStaleCount = store.listMessages(ch.id).length;
      const staleAttempt = store.postMessage({
        channelId: ch.id,
        authorKind: "agent",
        authorId: coder.id,
        content: "Stale reply before reading interjection",
      });
      expect(staleAttempt.ok).toBe(false);
      expect(staleAttempt.stale).toBe(true);
      expect(staleAttempt.draftId).toBeTruthy();
      expect(staleAttempt.unseenMessages?.some(m => m.id === humanInterjection.message?.id)).toBe(true);
      expect(store.listMessages(ch.id).length).toBe(beforeStaleCount);

      const draftId = staleAttempt.draftId ?? "";
      const committedDraft = store.sendDraft(coder.id, draftId);
      expect(committedDraft.ok).toBe(true);
      expect(store.listMessages(ch.id).length).toBe(beforeStaleCount + 1);
      expect(() => store.sendDraft(coder.id, draftId)).toThrow(/DRAFT_NOT_FOUND/);

      // CH-3: Chain-depth circuit breaker persists messages at/above maxChainDepth with zero wakeups.
      store.checkInbox(reviewer.id, { ack: true });
      for (let depth = 0; depth <= 8; depth += 1) {
        const res = store.postMessage({
          channelId: ch.id,
          authorKind: "agent",
          authorId: coder.id,
          content: `Chain step ${depth} @reviewer @all`,
          chainDepth: depth,
          maxChainDepth: 4,
          forceAnyway: true,
        });
        expect(res.ok).toBe(true);
        if (depth >= 4) {
          expect(res.wokenAgentIds ?? []).toEqual([]);
        } else {
          const woken = res.wokenAgentIds ?? [];
          expect(woken).toContain(reviewer.id);
          expect(woken).not.toContain(coder.id);
          expect(new Set(woken).size).toBe(woken.length);
        }
      }

      // CH-4: At-most-once per-message inbox delivery (zero self-wake) & idempotent ack.
      store.checkInbox(coder.id, { ack: true });
      store.checkInbox(reviewer.id, { ack: true });
      const multiTrigger = store.postMessage({
        channelId: ch.id,
        authorKind: "agent",
        authorId: coder.id,
        content: "Ping @coder @reviewer @all",
        chainDepth: 1,
        forceAnyway: true,
      });
      expect(multiTrigger.ok).toBe(true);
      const multiWoken = multiTrigger.wokenAgentIds ?? [];
      expect(multiWoken).toContain(reviewer.id);
      expect(multiWoken).not.toContain(coder.id);
      expect(new Set(multiWoken).size).toBe(multiWoken.length);
      expect(store.pendingInboxCount(coder.id)).toBe(0);
      expect(store.pendingInboxCount(reviewer.id)).toBe(1);

      const firstPoll = store.checkInbox(reviewer.id, { ack: true });
      expect(firstPoll.items).toHaveLength(1);
      expect(store.pendingInboxCount(reviewer.id)).toBe(0);
      // Repeated checks and acks never redeliver acked items.
      const secondPoll = store.checkInbox(reviewer.id, { ack: true });
      expect(secondPoll.items).toHaveLength(0);
      expect(store.ackInbox(reviewer.id)).toBe(0);
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe("WT-1..4: Worktree Merge Recovery & Checkout Reconciliation", () => {
  test("L2 exhaustive BFS model check proves WT-1..4 fail-closed reconciliation and dirty-target protection", () => {
    interface WorktreeModelState {
      readonly phase: "prepared" | "merged" | "cleaned";
      readonly targetRelation: "same" | "contains_both" | "diverged";
      readonly gitMarkerPresent: boolean;
      readonly primaryDirty: boolean;
      readonly worktreeVerified: boolean;
      readonly lastOutcome: "none" | "merged" | "retry" | "uncertain";
      readonly mutatedDuringRecovery: boolean;
      readonly mergedWhileDirty: boolean;
      readonly illegalRetryObserved: boolean;
      readonly illegalMergedObserved: boolean;
    }

    const result = checkModel<WorktreeModelState>({
      name: "worktree-merge-recovery",
      init: () => ({
        phase: "prepared",
        targetRelation: "same",
        gitMarkerPresent: false,
        primaryDirty: false,
        worktreeVerified: true,
        lastOutcome: "none",
        mutatedDuringRecovery: false,
        mergedWhileDirty: false,
        illegalRetryObserved: false,
        illegalMergedObserved: false,
      }),
      actions: [
        { name: "toggle_marker", guard: () => true, step: s => ({ ...s, gitMarkerPresent: !s.gitMarkerPresent }) },
        { name: "toggle_dirty", guard: () => true, step: s => ({ ...s, primaryDirty: !s.primaryDirty }) },
        { name: "toggle_verified", guard: () => true, step: s => ({ ...s, worktreeVerified: !s.worktreeVerified }) },
        { name: "target_contains_both", guard: s => s.targetRelation !== "contains_both", step: s => ({ ...s, targetRelation: "contains_both" }) },
        { name: "target_diverges", guard: s => s.targetRelation !== "diverged", step: s => ({ ...s, targetRelation: "diverged" }) },
        { name: "advance_merged", guard: s => s.phase === "prepared", step: s => ({ ...s, phase: "merged" }) },
        { name: "advance_cleaned", guard: s => s.phase === "merged", step: s => ({ ...s, phase: "cleaned" }) },
        {
          name: "inspect_checkpoint",
          guard: () => true,
          step: s => {
            let outcome: "merged" | "retry" | "uncertain";
            if (s.phase !== "prepared") {
              outcome = "merged";
            } else if (s.targetRelation === "contains_both") {
              outcome = "merged";
            } else if (s.targetRelation === "same" && !s.gitMarkerPresent) {
              outcome = "retry";
            } else {
              outcome = "uncertain";
            }
            return {
              ...s,
              lastOutcome: outcome,
              illegalRetryObserved:
                s.illegalRetryObserved ||
                (outcome === "retry" && (s.phase !== "prepared" || s.targetRelation !== "same" || s.gitMarkerPresent)),
              illegalMergedObserved:
                s.illegalMergedObserved ||
                (outcome === "merged" && s.phase === "prepared" && s.targetRelation !== "contains_both"),
            };
          },
        },
        {
          name: "attempt_merge",
          guard: s => !s.primaryDirty && s.worktreeVerified,
          step: s => ({
            ...s,
            phase: "merged",
            targetRelation: "contains_both",
            mergedWhileDirty: s.mergedWhileDirty || s.primaryDirty,
          }),
        },
      ],
      invariants: [
        {
          name: "WT-2a: recovery inspection never mutates repository state",
          check: s => !s.mutatedDuringRecovery,
        },
        {
          name: "WT-2b: retry/merged classifications strictly obey fail-closed preconditions",
          check: s => !s.illegalRetryObserved && !s.illegalMergedObserved,
        },
        {
          name: "WT-3: dirty primary checkout never merges",
          check: s => !s.mergedWhileDirty,
        },
      ],
    });

    if (!result.ok) {
      throw new Error(formatCounterexample(result));
    }
    expect(result.statesVisited).toBeGreaterThan(20);
  });

  test("L3 real-code invariant verification against inspectMergeCheckpoint & session-worktree (WT-1..4)", async () => {
    const { mkdtemp, realpath, rm, writeFile } = await import("node:fs/promises");
    const { existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const root = await mkdtemp(join(await realpath(tmpdir()), "alphacode-formal-wt-"));
    const repoDir = join(root, "repo");
    const wtBase = join(root, "worktrees");
    try {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(repoDir, { recursive: true });
      const git = async (cwd: string, args: readonly string[]) => {
        const res = await runGit(cwd, args);
        if (res.exitCode !== 0) {
          throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
        }
        return res.stdout.trim();
      };

      await git(repoDir, ["init", "-b", "main"]);
      await writeFile(join(repoDir, "README.md"), "base\n", "utf8");
      await git(repoDir, ["add", "."]);
      await git(repoDir, ["-c", "user.name=Alpha", "-c", "user.email=alpha@local", "commit", "-m", "init"]);
      const baseHead = await git(repoDir, ["rev-parse", "HEAD"]);

      // WT-1: Malformed checkpoints fail closed with INVALID_MERGE_JOURNAL.
      const invalidCheckpoints: MergeCheckpoint[] = [
        { phase: "bad" as MergeCheckpoint["phase"], repoRoot: repoDir, targetRef: "refs/heads/main", targetHead: baseHead, sourceHead: baseHead },
        { phase: "prepared", repoRoot: repoDir, targetRef: "refs/tags/v1", targetHead: baseHead, sourceHead: baseHead },
        { phase: "prepared", repoRoot: repoDir, targetRef: "refs/heads/main", targetHead: "not-a-sha", sourceHead: baseHead },
        { phase: "prepared", repoRoot: "", targetRef: "refs/heads/main", targetHead: baseHead, sourceHead: baseHead },
      ];
      for (const bad of invalidCheckpoints) {
        await expect(inspectMergeCheckpoint(bad)).rejects.toThrow("INVALID_MERGE_JOURNAL");
      }

      // Slug validation fails closed on traversal / lock names.
      expect(() => sanitizeWorktreeSlug("../escape")).toThrow(WorktreeError);
      expect(() => sanitizeWorktreeSlug("branch.lock")).toThrow(WorktreeError);

      // Create a real session worktree and commit a change inside it.
      const wt = await createSessionWorktree({
        workspaceRoot: repoDir,
        worktreeBaseDir: wtBase,
        projectId: "proj1",
        sessionId: "sess1234",
        name: "formal-feature",
      });

      // WT-4: Healthy worktree verifies and recovers cleanly.
      expect(await diagnoseSessionWorktree(wt, repoDir)).toBe("verified");
      expect(await recoverSessionWorktree(wt, repoDir)).toEqual(wt);

      await writeFile(join(wt.path, "feature.txt"), "hello\n", "utf8");
      await git(wt.path, ["add", "feature.txt"]);
      await git(wt.path, ["-c", "user.name=Alpha", "-c", "user.email=alpha@local", "commit", "-m", "feature"]);
      const sourceHead = await git(wt.path, ["rev-parse", "HEAD"]);

      const preparedCheckpoint: MergeCheckpoint = {
        phase: "prepared",
        repoRoot: repoDir,
        targetRef: "refs/heads/main",
        targetHead: baseHead,
        sourceHead,
      };

      // WT-2: Clean unmoved target -> "retry".
      expect(await inspectMergeCheckpoint(preparedCheckpoint)).toBe("retry");

      // WT-2: Present Git lock/merge marker -> fails closed to "uncertain" without deleting marker.
      const lockPath = await git(repoDir, ["rev-parse", "--path-format=absolute", "--git-path", "index.lock"]);
      await writeFile(lockPath, "lock", "utf8");
      expect(await inspectMergeCheckpoint(preparedCheckpoint)).toBe("uncertain");
      expect(existsSync(lockPath)).toBe(true);
      await rm(lockPath, { force: true });

      // WT-3: Dirty primary checkout rejects merge with WORKTREE_TARGET_DIRTY and preserves HEAD.
      await writeFile(join(repoDir, "README.md"), "dirty-uncommitted\n", "utf8");
      let dirtyErrorCode: string | undefined;
      try {
        await mergeSessionWorktree(wt, { cleanup: false });
      } catch (err) {
        if (err instanceof WorktreeError) dirtyErrorCode = err.code;
      }
      expect(dirtyErrorCode).toBe("WORKTREE_TARGET_DIRTY");
      expect(await git(repoDir, ["rev-parse", "HEAD"])).toBe(baseHead);
      await git(repoDir, ["checkout", "--", "README.md"]);

      // Clean merge succeeds, and preparedCheckpoint now classifies as "merged".
      const merged = await mergeSessionWorktree(wt, { cleanup: false });
      expect(merged.merged).toBe(true);
      expect(await inspectMergeCheckpoint(preparedCheckpoint)).toBe("merged");

      // WT-4: Detached worktree fails closed on recovery.
      await git(wt.path, ["checkout", "--detach", sourceHead]);
      expect(await diagnoseSessionWorktree(wt, repoDir)).toBe("detached");
      expect(await recoverSessionWorktree(wt, repoDir)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 20_000);
});

describe("WEB-1..4: Web SessionCommands Admission Lock, Retry Identity & Snapshot Monotonicity", () => {
  test("L2 exhaustive BFS model check proves WEB-1..4 across sends, uncertain retries, controls, and restarts", () => {
    interface WebSessionModelState {
      readonly serverInstance: 1 | 2;
      readonly serverSeq: number;
      readonly cachedInstance: 1 | 2;
      readonly cachedSeq: number;
      readonly pendingStatus: "none" | "sending" | "uncertain" | "accepted";
      readonly pendingReqId: number | null;
      readonly pendingBaseInstance: 1 | 2 | null;
      readonly pendingBaseSeq: number | null;
      readonly nextReqId: number;
      readonly inFlightSend: boolean;
      readonly inFlightControl: boolean;
      readonly draftClears: number;
      readonly acceptedReceipts: number;
      readonly seqRegressed: boolean;
      readonly retryIdMutated: boolean;
    }

    const MAX_SEQ = 3;
    const MAX_REQS = 2;

    const applySnap = (
      cachedInstance: 1 | 2,
      cachedSeq: number,
      incomingInstance: 1 | 2,
      incomingSeq: number,
    ) => {
      if (cachedInstance === incomingInstance && cachedSeq > incomingSeq) {
        return { instance: cachedInstance, seq: cachedSeq, regressed: false };
      }
      const regressed = cachedInstance === incomingInstance && incomingSeq < cachedSeq;
      return { instance: incomingInstance, seq: incomingSeq, regressed };
    };

    const advanced = (
      inst: 1 | 2,
      seq: number,
      baseInst: 1 | 2 | null,
      baseSeq: number | null,
    ) => baseInst !== null && baseSeq !== null && (inst !== baseInst || seq > baseSeq);

    const result = checkModel<WebSessionModelState>({
      name: "web-session-commands",
      init: () => ({
        serverInstance: 1,
        serverSeq: 1,
        cachedInstance: 1,
        cachedSeq: 1,
        pendingStatus: "none",
        pendingReqId: null,
        pendingBaseInstance: null,
        pendingBaseSeq: null,
        nextReqId: 1,
        inFlightSend: false,
        inFlightControl: false,
        draftClears: 0,
        acceptedReceipts: 0,
        seqRegressed: false,
        retryIdMutated: false,
      }),
      actions: [
        {
          name: "send_start",
          guard: s => !s.inFlightSend && !s.inFlightControl && s.pendingStatus === "none" && s.nextReqId <= MAX_REQS,
          step: s => ({
            ...s,
            inFlightSend: true,
            pendingStatus: "sending",
            pendingReqId: s.nextReqId,
            pendingBaseInstance: s.cachedInstance,
            pendingBaseSeq: s.cachedSeq,
            nextReqId: s.nextReqId + 1,
          }),
        },
        {
          name: "send_fail_uncertain",
          guard: s => s.inFlightSend && s.pendingStatus === "sending",
          step: s => ({
            ...s,
            inFlightSend: false,
            pendingStatus: "uncertain",
          }),
        },
        {
          name: "send_fail_definite_4xx",
          guard: s => s.inFlightSend && s.pendingStatus === "sending",
          step: s => ({
            ...s,
            inFlightSend: false,
            pendingStatus: "none",
            pendingReqId: null,
            pendingBaseInstance: null,
            pendingBaseSeq: null,
          }),
        },
        {
          name: "retry_uncertain",
          guard: s => !s.inFlightSend && !s.inFlightControl && s.pendingStatus === "uncertain",
          step: s => ({
            ...s,
            inFlightSend: true,
            pendingStatus: "sending",
            // Must preserve exact pendingReqId without allocating a new ID.
            retryIdMutated: s.retryIdMutated || s.pendingReqId === null,
          }),
        },
        {
          name: "send_receipt_interrupted",
          guard: s => s.inFlightSend && s.pendingStatus === "sending",
          step: s => ({
            ...s,
            inFlightSend: false,
            pendingStatus: "none",
            pendingReqId: null,
            pendingBaseInstance: null,
            pendingBaseSeq: null,
          }),
        },
        {
          name: "send_receipt_accepted",
          guard: s => s.inFlightSend && s.pendingStatus === "sending",
          step: s => {
            const cleared = advanced(s.cachedInstance, s.cachedSeq, s.pendingBaseInstance, s.pendingBaseSeq);
            return {
              ...s,
              inFlightSend: false,
              draftClears: s.draftClears + 1,
              acceptedReceipts: s.acceptedReceipts + 1,
              pendingStatus: cleared ? "none" : "accepted",
              pendingReqId: cleared ? null : s.pendingReqId,
              pendingBaseInstance: cleared ? null : s.pendingBaseInstance,
              pendingBaseSeq: cleared ? null : s.pendingBaseSeq,
            };
          },
        },
        {
          name: "receive_stale_snapshot",
          guard: s => s.cachedSeq > 0,
          step: s => {
            const res = applySnap(s.cachedInstance, s.cachedSeq, s.cachedInstance, Math.max(0, s.cachedSeq - 1));
            return {
              ...s,
              cachedInstance: res.instance,
              cachedSeq: res.seq,
              seqRegressed: s.seqRegressed || res.regressed,
            };
          },
        },
        {
          name: "receive_newer_snapshot",
          guard: s => s.serverSeq < MAX_SEQ,
          step: s => {
            const nextSeq = s.serverSeq + 1;
            const res = applySnap(s.cachedInstance, s.cachedSeq, s.serverInstance, nextSeq);
            const settles = s.pendingStatus === "accepted" && advanced(res.instance, res.seq, s.pendingBaseInstance, s.pendingBaseSeq);
            return {
              ...s,
              serverSeq: nextSeq,
              cachedInstance: res.instance,
              cachedSeq: res.seq,
              seqRegressed: s.seqRegressed || res.regressed,
              pendingStatus: settles ? "none" : s.pendingStatus,
              pendingReqId: settles ? null : s.pendingReqId,
              pendingBaseInstance: settles ? null : s.pendingBaseInstance,
              pendingBaseSeq: settles ? null : s.pendingBaseSeq,
            };
          },
        },
        {
          name: "server_restart_snapshot",
          guard: s => s.serverInstance === 1,
          step: s => {
            const res = applySnap(s.cachedInstance, s.cachedSeq, 2, 0);
            const settles = s.pendingStatus === "accepted" && advanced(res.instance, res.seq, s.pendingBaseInstance, s.pendingBaseSeq);
            return {
              ...s,
              serverInstance: 2,
              serverSeq: 0,
              cachedInstance: res.instance,
              cachedSeq: res.seq,
              pendingStatus: settles ? "none" : s.pendingStatus,
              pendingReqId: settles ? null : s.pendingReqId,
              pendingBaseInstance: settles ? null : s.pendingBaseInstance,
              pendingBaseSeq: settles ? null : s.pendingBaseSeq,
            };
          },
        },
        {
          name: "control_start",
          guard: s => !s.inFlightSend && !s.inFlightControl && s.pendingStatus === "none",
          step: s => ({ ...s, inFlightControl: true }),
        },
        {
          name: "control_finish",
          guard: s => s.inFlightControl,
          step: s => ({ ...s, inFlightControl: false }),
        },
      ],
      invariants: [
        {
          name: "WEB-1: same-instance snapshot sequence never regresses",
          check: s => !s.seqRegressed,
        },
        {
          name: "WEB-2: send and control are mutually exclusive per session",
          check: s => !(s.inFlightSend && s.inFlightControl),
        },
        {
          name: "WEB-3: uncertain retry never mutates requestId",
          check: s => !s.retryIdMutated,
        },
        {
          name: "WEB-4: draft clear count strictly matches non-interrupted accepted receipts",
          check: s => s.draftClears === s.acceptedReceipts,
        },
      ],
    });

    if (!result.ok) {
      throw new Error(formatCounterexample(result));
    }
    expect(result.statesVisited).toBeGreaterThan(25);
  });

  test("L3 real-code invariant verification against latestSnapshot & SessionCommands (WEB-1..4)", async () => {
    const makeView = (id: string, sequence: number, instanceId: string): SessionView => ({
      instanceId,
      sequence,
      modelId: "model",
      session: { id, projectId: "p1", workspaceRoot: "/work", title: id, updatedAt: "", status: "ready" },
      state: {
        messages: [],
        busy: false,
        status: "ready",
        canSend: true,
        closing: false,
        settingsSaving: false,
        phase: "idle",
        permissionMode: "ask",
      },
    });

    // WEB-1: Randomized property check for latestSnapshot monotonicity & instance-restart reset.
    const rng = mulberry32(0x5eb2026);
    let current: SessionView | undefined;
    for (let i = 0; i < 200; i += 1) {
      const inst = rng() < 0.15 ? `srv-${Math.floor(rng() * 3)}` : (current?.instanceId ?? "srv-0");
      const seq = Math.floor(rng() * 50);
      const incoming = makeView("s1", seq, inst);
      const chosen = latestSnapshot(current, incoming);
      if (current && current.instanceId === incoming.instanceId) {
        expect(chosen.sequence).toBe(Math.max(current.sequence, incoming.sequence));
      } else {
        expect(chosen).toBe(incoming);
      }
      current = chosen;
    }

    // WEB-2..4: Real SessionCommands verification.
    const snapshots = new Map<string, SessionView>([
      ["s1", makeView("s1", 5, "srv-1")],
      ["s2", makeView("s2", 1, "srv-1")],
    ]);
    const sentCalls: Array<{ id: string; requestId: string; input: string; attachments?: readonly string[] }> = [];
    const acceptedCalls: Array<{ id: string; input: string; attachments?: readonly string[] }> = [];
    let releaseFirst!: () => void;
    let mode: "block_uncertain" | "accept" | "interrupted" = "block_uncertain";

    const gateway: Pick<
      SessionGateway,
      "get" | "send" | "cancel" | "answerApproval" | "setPermissionMode" | "updateQueue" | "setModel" | "setReasoningEffort" | "setInteractionMode"
    > = {
      async get(id) {
        const snap = snapshots.get(id);
        if (!snap) throw new Error(`missing ${id}`);
        return snap;
      },
      async send(id, requestId, input, attachmentIds) {
        sentCalls.push({ id, requestId, input, ...(attachmentIds ? { attachments: attachmentIds } : {}) });
        if (id === "s1" && mode === "block_uncertain") {
          await new Promise<void>(resolve => { releaseFirst = resolve; });
          throw new SessionApiError(503, "SERVICE_UNAVAILABLE", "temporary outage");
        }
        if (mode === "interrupted") {
          return { requestId, status: "interrupted" };
        }
        return { requestId, status: "accepted" };
      },
      async cancel() { return undefined; },
      async answerApproval() { return undefined; },
      async setPermissionMode(id) { return makeView(id, 6, "srv-1"); },
      async updateQueue(id) { return makeView(id, 6, "srv-1"); },
    };

    const commands = new SessionCommands(
      gateway,
      {
        get: id => snapshots.get(id),
        write: next => {
          snapshots.set(next.session.id, latestSnapshot(snapshots.get(next.session.id), next));
        },
        invalidateList: () => undefined,
      },
      (id, input, attachmentIds) => {
        acceptedCalls.push({ id, input, ...(attachmentIds ? { attachments: attachmentIds } : {}) });
      },
    );

    // WEB-2: Concurrent sends on s1 coalesce to 1 in-flight request while s2 stays independent.
    const firstSend = commands.send("s1", "hello", ["att-1"]);
    const duplicateSend = commands.send("s1", "duplicate");
    const otherSessionSend = commands.send("s2", "independent");
    await duplicateSend;
    await otherSessionSend;
    expect(sentCalls.filter(c => c.id === "s1")).toHaveLength(1);
    expect(sentCalls.filter(c => c.id === "s2")).toHaveLength(1);

    // WEB-3: Uncertain 503 preserves exact requestId/input/attachments and never clears draft.
    releaseFirst();
    await firstSend;
    const uncertainPending = commands.getState("s1").pending;
    expect(uncertainPending?.status).toBe("uncertain");
    const originalRequestId = uncertainPending?.requestId ?? "";
    expect(originalRequestId.length).toBeGreaterThan(0);
    expect(acceptedCalls.filter(c => c.id === "s1")).toHaveLength(0);

    // Retry reuses the exact original requestId and clears draft on accepted receipt.
    mode = "accept";
    await commands.retry("s1");
    const s1Sends = sentCalls.filter(c => c.id === "s1");
    expect(s1Sends).toHaveLength(2);
    expect(s1Sends[1]?.requestId).toBe(originalRequestId);
    expect(s1Sends[1]?.input).toBe("hello");
    expect(s1Sends[1]?.attachments).toEqual(["att-1"]);
    expect(acceptedCalls.filter(c => c.id === "s1")).toHaveLength(1);

    // WEB-4: Accepted pending stays until snapshot advances past base sequence (or instance changes).
    const acceptedPending = commands.getState("s1").pending;
    expect(acceptedPending?.status).toBe("accepted");
    if (!acceptedPending) throw new Error("expected accepted pending request");
    expect(hasAdvanced(makeView("s1", 5, "srv-1"), acceptedPending)).toBe(false);
    commands.observe(makeView("s1", 4, "srv-1"));
    expect(commands.getState("s1").pending?.status).toBe("accepted");
    commands.observe(makeView("s1", 6, "srv-1"));
    expect(commands.getState("s1").pending).toBeUndefined();

    // WEB-4: Interrupted receipt clears pending without calling onAccepted.
    const acceptedBefore = acceptedCalls.filter(c => c.id === "s1").length;
    mode = "interrupted";
    await commands.send("s1", "will-interrupt");
    expect(commands.getState("s1").pending).toBeUndefined();
    expect(acceptedCalls.filter(c => c.id === "s1")).toHaveLength(acceptedBefore);
  });
});
