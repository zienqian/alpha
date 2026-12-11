import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fetch } from "@alpha/provider";
import type { AppConfig } from "../src/config";
import { createRuntime } from "../src/runtime/create-runtime";
import { createChat } from "../src/chat/controller";
import { createApprovals } from "../src/chat/approval";
import { extractPlanFromTurns, restoreSessionPlan, serializeSessionPlan } from "../src/runtime/session-plan";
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
});
