import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fetch } from "@alpha/provider";
import type { AppConfig } from "../src/config";
import { createRuntime } from "../src/runtime/create-runtime";
import { createChat } from "../src/chat/controller";
import { createApprovals } from "../src/chat/approval";
import { extractPlanFromTurns, hasOpenPlanSteps, resolveRestoredSessionPlan, restoreSessionPlan, serializeSessionPlan } from "../src/runtime/session-plan";
import { completeToolRecord, createToolRecord } from "../src/runtime/tool-records";
import { textResponse, toolResponse, type RequestBody } from "./helpers";

async function planWorkspace(
  reply: (body: RequestBody, index: number) => Response,
  overrides: Partial<AppConfig> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "alphacode-plan-test-"));
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot);
  await writeFile(join(workspaceRoot, "hello.txt"), "hello");
  let calls = 0;
  const fetch: Fetch = async (_url, init) => {
    init?.signal?.throwIfAborted();
    const body = JSON.parse(String(init?.body)) as RequestBody;
    if (!body.stream) {
      return Response.json({ choices: [{ message: { content: "Plan session" }, finish_reason: "stop" }] });
    }
    calls++;
    return reply(body, calls);
  };
  const config: AppConfig = {
    configDirectory: join(root, "config"),
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
    workspaceRoot,
    databasePath: join(root, "sessions.db"),
    modelId: "test-model",
    baseURL: "https://offline.invalid/v1",
    apiKeyEnv: "UNUSED_KEY",
    noAuth: true,
    ...overrides,
  };
  return {
    config,
    provider: { fetch },
    dispose: () => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }),
  };
}

test("alphacode plan CLI streams live plan state, persists across session reopen, and clears cleanly", async () => {
  const ws = await planWorkspace((_body, index) => {
    if (index === 1) {
      return toolResponse("run_command", {
        command: 'alphacode plan set --explanation "Deliver plan tracker" --step "completed:Inspect runtime" --step "in_progress:Persist plan metadata" --step "pending:Render UI strip"',
      });
    }
    if (index === 2) return textResponse("Plan created.");
    if (index === 3) {
      return toolResponse("run_command", { command: "alphacode plan clear" });
    }
    return textResponse("Plan cleared.");
  });

  try {
    const runtime = await createRuntime(ws.config, { provider: ws.provider });
    const chat = createChat(runtime, createApprovals());
    const sessionId = chat.sessionId;
    const snapshots: Array<number | undefined> = [];
    chat.subscribe(state => snapshots.push(state.plan?.items.length));

    try {
      await chat.send("Start multi-step work");
      expect(chat.state.plan?.explanation).toBe("Deliver plan tracker");
      expect(chat.state.plan?.items).toHaveLength(3);
      expect(chat.state.plan?.items[1]?.status).toBe("in_progress");
      expect(snapshots).toContain(3);

      const planToolMessage = chat.state.messages.find(m => m.tool?.name === "run_command" && m.tool.command?.includes("alphacode plan"));
      expect(planToolMessage?.tool?.status).toBe("succeeded");
      expect(planToolMessage?.tool?.output).toContain("1/3 completed");
      expect(planToolMessage?.tool?.output).toContain("Persist plan metadata");
    } finally {
      await chat.close();
    }

    // Reopen the same session and verify plan restored from persisted metadata.
    const reopenedRuntime = await createRuntime({ ...ws.config, sessionId }, { provider: ws.provider });
    const reopenedChat = createChat(reopenedRuntime, createApprovals());
    try {
      expect(reopenedChat.state.plan?.explanation).toBe("Deliver plan tracker");
      expect(reopenedChat.state.plan?.items).toHaveLength(3);
      expect(reopenedChat.state.plan?.items[1]?.step).toBe("Persist plan metadata");

      // Clear plan and verify it persists as cleared.
      await reopenedChat.send("Clear the plan");
      expect(reopenedChat.state.plan).toBeUndefined();
    } finally {
      await reopenedChat.close();
    }

    const afterClearRuntime = await createRuntime({ ...ws.config, sessionId }, { provider: ws.provider });
    try {
      expect(afterClearRuntime.plan).toBeUndefined();
    } finally {
      await afterClearRuntime.close();
    }
  } finally {
    await ws.dispose();
  }
});

test("alphacode plan CLI is permitted without approval in read-only plan interaction mode", async () => {
  let approvalsRequested = 0;
  const ws = await planWorkspace((_body, index) => {
    if (index === 1) {
      return toolResponse("run_command", {
        command: 'alphacode plan set --step "in_progress:Audit callers" --step "pending:Draft migration plan"',
      });
    }
    return textResponse("Here is the plan.");
  }, { interactionMode: "plan" });

  try {
    const runtime = await createRuntime(ws.config, {
      provider: ws.provider,
      approve: async () => {
        approvalsRequested++;
        return false;
      },
    });
    const chat = createChat(runtime, createApprovals());
    try {
      await chat.send("Plan this refactor");
      expect(approvalsRequested).toBe(0);
      expect(chat.state.interactionMode).toBe("plan");
      expect(chat.state.plan?.items).toHaveLength(2);
      expect(chat.state.plan?.items[0]?.step).toBe("Audit callers");
    } finally {
      await chat.close();
    }
  } finally {
    await ws.dispose();
  }
});

test("session-plan helpers normalize, serialize, format tool records, and reconstruct plan across turns", () => {
  const restored = restoreSessionPlan({
    explanation: "  Clean\u0007 explanation  ",
    items: [
      { id: "dup", step: "First step", status: "completed" },
      { id: "dup", step: "Second step", status: "in_progress" },
      { step: "Invalid status", status: "bogus" },
    ],
    updatedAt: "2026-12-10T05:00:00.000Z",
  });
  expect(restored?.explanation).toBe("Clean explanation");
  expect(restored?.items).toEqual([
    { id: "dup", step: "First step", status: "completed" },
    { id: "dup-2", step: "Second step", status: "in_progress" },
  ]);
  expect(serializeSessionPlan(restored)).toEqual({
    explanation: "Clean explanation",
    items: [
      { id: "dup", step: "First step", status: "completed" },
      { id: "dup-2", step: "Second step", status: "in_progress" },
    ],
    updatedAt: "2026-12-10T05:00:00.000Z",
  });

  const record = createToolRecord("a1", {
    id: "c1",
    name: "update_plan",
    arguments: { plan: [{ step: "One", status: "completed" }, { step: "Two", status: "pending" }] },
  });
  expect(record.description).toBe("Update task plan");
  const completed = completeToolRecord(record, {
    execution: "succeeded",
    content: JSON.stringify({
      ok: true,
      data: {
        summary: "1/2 completed",
        items: [
          { id: "step-1", step: "One", status: "completed" },
          { id: "step-2", step: "Two", status: "pending" },
        ],
      },
    }),
  });
  expect(completed.output).toBe("1/2 completed\n[x] One\n[ ] Two");

  const turn1 = {
    committedAt: "2026-12-10T05:01:00.000Z",
    messages: [
      { id: "a1", role: "assistant", text: "", toolCalls: [{ id: "c1", name: "update_plan", arguments: {} }] },
      {
        id: "r1",
        role: "toolResult",
        assistantId: "a1",
        callId: "c1",
        execution: "succeeded",
        content: JSON.stringify({
          ok: true,
          data: {
            items: [{ id: "s1", step: "Step 1", status: "in_progress" }],
          },
        }),
      },
    ],
  } as unknown as Parameters<typeof extractPlanFromTurns>[0][number];
  const turn2 = {
    committedAt: "2026-12-10T05:02:00.000Z",
    messages: [
      { id: "a2", role: "assistant", text: "", toolCalls: [{ id: "c2", name: "update_plan", arguments: {} }] },
      {
        id: "r2",
        role: "toolResult",
        assistantId: "a2",
        callId: "c2",
        execution: "succeeded",
        content: JSON.stringify({ ok: true, data: { cleared: true, items: [] } }),
      },
    ],
  } as unknown as Parameters<typeof extractPlanFromTurns>[0][number];

  expect(extractPlanFromTurns([turn1])?.items[0]?.step).toBe("Step 1");
  expect(extractPlanFromTurns([turn1, turn2])).toBeUndefined();

  const completedTurn = {
    committedAt: "2026-12-10T05:03:00.000Z",
    messages: [
      { id: "a3", role: "assistant", text: "", toolCalls: [{ id: "c3", name: "update_plan", arguments: {} }] },
      {
        id: "r3",
        role: "toolResult",
        assistantId: "a3",
        callId: "c3",
        execution: "succeeded",
        content: JSON.stringify({
          ok: true,
          data: {
            items: [
              { id: "s1", step: "Step 1", status: "completed" },
              { id: "s2", step: "Step 2", status: "cancelled" },
            ],
          },
        }),
      },
    ],
  } as unknown as Parameters<typeof extractPlanFromTurns>[0][number];
  const plainFollowupTurn = {
    committedAt: "2026-12-10T05:04:00.000Z",
    messages: [
      { id: "u4", role: "user", content: "icon 和文字的距离是4px哈" },
      { id: "a4", role: "assistant", text: "已调整为 4px。" },
    ],
  } as unknown as Parameters<typeof extractPlanFromTurns>[0][number];

  // Finished plan remains visible when it belongs to the latest turn, but is not
  // carried forward once a subsequent turn runs without setting a new plan.
  expect(hasOpenPlanSteps(extractPlanFromTurns([completedTurn]))).toBe(false);
  expect(extractPlanFromTurns([completedTurn])?.items).toHaveLength(2);
  expect(extractPlanFromTurns([completedTurn, plainFollowupTurn])).toBeUndefined();
  // Active (unfinished) plans still carry forward across subsequent turns.
  expect(extractPlanFromTurns([turn1, plainFollowupTurn])?.items[0]?.step).toBe("Step 1");
  // Reopening a legacy session with stale finished metadata drops the old plan.
  const staleMeta = serializeSessionPlan(extractPlanFromTurns([completedTurn]));
  expect(resolveRestoredSessionPlan(staleMeta, [completedTurn])?.items).toHaveLength(2);
  expect(resolveRestoredSessionPlan(staleMeta, [completedTurn, plainFollowupTurn])).toBeUndefined();
});

test("finished plan clears when the next turn starts while unfinished plans carry across turns", async () => {
  let activeTurnSnapshotPlan: unknown = "unset";
  const ws = await planWorkspace((_body, index) => {
    if (index === 1) {
      return toolResponse("run_command", {
        command: 'alphacode plan set --step "completed:Inspect widget" --step "in_progress:Add query button" --step "pending:Verify tests"',
      });
    }
    if (index === 2) return textResponse("Paused mid-plan.");
    if (index === 3) {
      return toolResponse("run_command", {
        command: 'alphacode plan set --step "completed:Inspect widget" --step "completed:Add query button" --step "completed:Verify tests"',
      });
    }
    if (index === 4) return textResponse("All 3 steps finished.");
    return textResponse("Adjusted icon spacing to 4px.");
  });

  try {
    const runtime = await createRuntime(ws.config, { provider: ws.provider });
    const chat = createChat(runtime, createApprovals());
    const sessionId = chat.sessionId;
    try {
      // Turn 1: create an unfinished plan (1 completed, 1 in_progress, 1 pending).
      await chat.send("Start feature");
      expect(chat.state.plan?.items).toHaveLength(3);
      expect(hasOpenPlanSteps(chat.state.plan)).toBe(true);

      // Turn 2 ("继续"): unfinished plan MUST remain attached while Turn 2 starts and runs.
      let sawActivePlanOnTurn2Start = false;
      const unsubTurn2 = chat.subscribe(state => {
        if (state.busy && state.messages.at(-1)?.text === "继续") {
          sawActivePlanOnTurn2Start = Boolean(state.plan && hasOpenPlanSteps(state.plan));
        }
      });
      await chat.send("继续");
      unsubTurn2();
      expect(sawActivePlanOnTurn2Start).toBe(true);
      // Right after Turn 2 finishes, the completed 3/3 plan stays visible for Turn 2.
      expect(chat.state.plan?.items).toHaveLength(3);
      expect(hasOpenPlanSteps(chat.state.plan)).toBe(false);

      // Turn 3 ("icon 和文字的距离是4px哈"): finished plan from Turn 2 MUST clear
      // immediately as Turn 3 starts and must not hang beneath Turn 3.
      const unsubTurn3 = chat.subscribe(state => {
        if (state.busy && activeTurnSnapshotPlan === "unset" && state.messages.some(m => m.text === "icon 和文字的距离是4px哈")) {
          activeTurnSnapshotPlan = state.plan;
        }
      });
      await chat.send("icon 和文字的距离是4px哈");
      unsubTurn3();
      expect(activeTurnSnapshotPlan).toBeUndefined();
      expect(chat.state.plan).toBeUndefined();
    } finally {
      await chat.close();
    }

    // Reopen session after Turn 3: Turn 2's finished plan must not resurrect.
    const reopenedRuntime = await createRuntime({ ...ws.config, sessionId }, { provider: ws.provider });
    const reopenedChat = createChat(reopenedRuntime, createApprovals());
    try {
      expect(reopenedChat.state.plan).toBeUndefined();
    } finally {
      await reopenedChat.close();
    }
  } finally {
    await ws.dispose();
  }
});
