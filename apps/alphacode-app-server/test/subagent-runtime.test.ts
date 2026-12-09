import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fetch } from "@alpha/provider";
import type { AppConfig } from "../src/config";
import type { ChatEvent } from "../src/chat/contracts";
import { createRuntime, sessionNamespace } from "../src/runtime/create-runtime";
import { createChat } from "../src/chat/controller";
import { createApprovals } from "../src/chat/approval";
import { checkpointDatabasePath, createSqliteFileCheckpointStore } from "../src/runtime/file-checkpoints";
import { completeToolRecord, createToolRecord } from "../src/runtime/tool-records";
import { textResponse, toolResponse, type RequestBody } from "./helpers";

async function subagentWorkspace(
  reply: (body: RequestBody, index: number) => Response,
  overrides: Partial<AppConfig> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "alphacode-subagent-test-"));
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot);
  await writeFile(join(workspaceRoot, "hello.txt"), "hello world\n");
  let calls = 0;
  const fetch: Fetch = async (_url, init) => {
    init?.signal?.throwIfAborted();
    const body = JSON.parse(String(init?.body)) as RequestBody;
    if (!body.stream) {
      return Response.json({ choices: [{ message: { content: "Subagent session" }, finish_reason: "stop" }] });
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
    root,
    workspaceRoot,
    config,
    provider: { fetch },
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

test("delegate_task streams live subagent progress, formats clean summary, and restores metadata on session reopen", async () => {
  const ws = await subagentWorkspace((_body, index) => {
    // 1: parent delegates explore task
    if (index === 1) {
      return toolResponse("delegate_task", {
        description: "Inspect hello.txt",
        prompt: "Read hello.txt and summarize its contents.",
        profile: "explore",
      });
    }
    // 2: child explore subagent calls read_file
    if (index === 2) {
      return toolResponse("read_file", { path: "hello.txt" });
    }
    // 3: child explore subagent returns final summary
    if (index === 3) {
      return textResponse("hello.txt contains a single greeting line: hello world.");
    }
    // 4: parent finishes
    return textResponse("Done exploring.");
  });

  try {
    const approvals = createApprovals();
    const runtime = await createRuntime(ws.config, { provider: ws.provider, approve: approvals.request });
    const events: ChatEvent[] = [];
    const unsub = runtime.subscribe(event => events.push(event));
    const chat = createChat(runtime, approvals);

    await chat.send("Inspect hello.txt via subagent");

    expect(chat.state.lastRunStatus).toBe("completed");
    expect(events.some(e => e.type === "tool.update" && e.subagent.profile === "explore" && e.subagent.toolCalls === 1)).toBe(true);

    const toolMessage = chat.state.messages.find(m => m.tool?.name === "delegate_task");
    expect(toolMessage?.tool?.status).toBe("succeeded");
    expect(toolMessage?.tool?.subagent?.profile).toBe("explore");
    expect(toolMessage?.tool?.subagent?.toolCalls).toBe(1);
    expect(toolMessage?.tool?.subagent?.modelCalls).toBe(2);
    expect(toolMessage?.tool?.output).toContain("hello.txt contains a single greeting line");
    expect(toolMessage?.tool?.output).not.toContain('"ok"');

    const sessionId = runtime.sessionId;
    unsub();
    await chat.close();

    // Reopen session and verify persisted toolResult restores full subagent metadata & readable summary
    const reopened = await createRuntime({ ...ws.config, sessionId }, { provider: ws.provider });
    const restoredTool = reopened.messages.find(m => m.tool?.name === "delegate_task");
    expect(restoredTool?.tool?.status).toBe("succeeded");
    expect(restoredTool?.tool?.subagent?.profile).toBe("explore");
    expect(restoredTool?.tool?.subagent?.toolCalls).toBe(1);
    expect(restoredTool?.tool?.subagent?.modelCalls).toBe(2);
    expect(restoredTool?.tool?.output).toContain("hello.txt contains a single greeting line");
    await reopened.close();
  } finally {
    await ws.dispose();
  }
});

test("plan mode permits explore subagent without approval and blocks general subagent", async () => {
  let approvalPrompts = 0;
  const ws = await subagentWorkspace((_body, index) => {
    if (index === 1) {
      return toolResponse("delegate_task", {
        description: "Explore files",
        prompt: "List files in the workspace.",
        profile: "explore",
      });
    }
    if (index === 2) {
      return toolResponse("list_files", {});
    }
    if (index === 3) {
      return textResponse("Found hello.txt.");
    }
    if (index === 4) {
      return toolResponse("delegate_task", {
        description: "Edit hello.txt",
        prompt: "Change hello.txt.",
        profile: "general",
      });
    }
    return textResponse("Explore succeeded, general was blocked in plan mode.");
  }, { interactionMode: "plan", permissionMode: "ask" });

  try {
    const runtime = await createRuntime(ws.config, {
      provider: ws.provider,
      approve: async () => {
        approvalPrompts++;
        return true;
      },
    });
    const chat = createChat(runtime, createApprovals());
    await chat.send("Analyze in plan mode");

    expect(approvalPrompts).toBe(0);
    const delegateTools = chat.state.messages.filter(m => m.tool?.name === "delegate_task").map(m => m.tool);
    expect(delegateTools.length).toBe(2);
    expect(delegateTools[0]?.status).toBe("succeeded");
    expect(delegateTools[0]?.subagent?.profile).toBe("explore");
    expect(delegateTools[1]?.status).toBe("denied");
    expect(delegateTools[1]?.subagent?.profile).toBe("general");
    await chat.close();
  } finally {
    await ws.dispose();
  }
});

test("general subagent file edits are captured by parent turn file checkpoints", async () => {
  const ws = await subagentWorkspace((_body, index) => {
    if (index === 1) {
      return toolResponse("delegate_task", {
        description: "Update hello.txt",
        prompt: "Read hello.txt and replace hello world with hello subagent.",
        profile: "general",
      });
    }
    if (index === 2) {
      return toolResponse("read_file", { path: "hello.txt" });
    }
    if (index === 3) {
      return toolResponse("edit_file", { path: "hello.txt", oldText: "hello world", newText: "hello subagent" });
    }
    if (index === 4) {
      return textResponse("Updated hello.txt.");
    }
    return textResponse("Subagent updated hello.txt.");
  }, { permissionMode: "full" });

  try {
    const runtime = await createRuntime(ws.config, { provider: ws.provider });
    const chat = createChat(runtime, createApprovals());
    await chat.send("Edit hello.txt via subagent");

    expect(await readFile(join(ws.workspaceRoot, "hello.txt"), "utf8")).toBe("hello subagent\n");
    const toolMessage = chat.state.messages.find(m => m.tool?.name === "delegate_task");
    expect(toolMessage?.tool?.subagent?.filesChanged).toBe(1);

    const sessionId = runtime.sessionId;
    const namespace = sessionNamespace(runtime.workspaceRoot);
    await chat.close();

    // Verify turn-level checkpoint recorded the child subagent's pre-edit content
    const checkpoints = createSqliteFileCheckpointStore(checkpointDatabasePath(ws.config.databasePath));
    try {
      const summary = checkpoints.summarizeSession({ namespace, sessionId });
      expect(summary.turns.length).toBe(1);
      expect(summary.turns[0]?.files).toContain("hello.txt");
    } finally {
      checkpoints.close();
    }
  } finally {
    await ws.dispose();
  }
});

test("completeToolRecord formats delegate_task summary, warning, and subagent metrics cleanly", () => {
  const initial = createToolRecord("a1", {
    id: "c1",
    name: "delegate_task",
    arguments: { description: "Trace auth flow", profile: "explore", prompt: "Inspect auth" },
  });
  expect(initial.subagent?.profile).toBe("explore");
  expect(initial.target).toBe("Trace auth flow");

  const done = completeToolRecord(initial, {
    execution: "succeeded",
    content: JSON.stringify({
      ok: true,
      data: {
        profile: "explore",
        description: "Trace auth flow",
        status: "limited",
        summary: "Auth checks live in src/auth.ts.",
        warning: "Subagent reached its 4-turn limit; summary may be partial.",
        stats: {
          durationMs: 1850,
          modelCalls: 4,
          toolCalls: 6,
          filesChanged: 0,
          usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
        },
      },
    }),
  });
  expect(done.status).toBe("succeeded");
  expect(done.subagent).toEqual({
    profile: "explore",
    status: "limited",
    modelCalls: 4,
    toolCalls: 6,
    durationMs: 1850,
    totalTokens: 1500,
  });
  expect(done.output).toContain("Auth checks live in src/auth.ts.");
  expect(done.output).toContain("Note: Subagent reached its 4-turn limit");
});
