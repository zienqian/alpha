import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeClient, createSessionManager, remoteChat } from "../src/client";
import { startServer } from "../src/server/server";
import { createApplication } from "../src/testing";

function textResponse(text: string): Response {
  const payload = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 120, completion_tokens: 30 } })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
  return new Response(payload, { headers: { "Content-Type": "text/event-stream" } });
}

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for condition");
}

test("HTTP server supports live interaction-mode, reasoning effort, /fork, /rewind, and cumulative sessionUsage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-session-actions-"));
  const dbPath = join(dir, "sessions.db");
  const workspace = join(dir, "workspace");
  await Bun.write(join(workspace, "index.ts"), "export const v = 1;\n");

  let turn = 0;
  const seenEfforts: Array<string | undefined> = [];
  const server = await startServer({
    databasePath: dbPath,
    directory: join(dir, "server"),
    createChat: (config, _cred, restore) => createApplication(config, {
      restore,
      provider: {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { stream?: boolean; reasoning_effort?: string };
          if (!body.stream) return Response.json({ choices: [{ message: { content: "Main Thread" }, finish_reason: "stop" }] });
          seenEfforts.push(body.reasoning_effort);
          turn++;
          return textResponse(`Assistant reply #${turn}`);
        },
      },
    }),
  });

  try {
    const client = createNativeClient({ origin: server.origin, token: server.token });
    const initialView = await client.request<Parameters<typeof remoteChat>[1]>("/api/connect", {
      config: {
        workspaceRoot: workspace,
        databasePath: dbPath,
        modelId: "gpt-5.4",
        baseURL: "https://offline.invalid/v1",
        apiKeyEnv: "OPENAI_API_KEY",
        noAuth: true,
        permissionMode: "auto",
        traceEnabled: false,
      },
    });
    const chat = remoteChat(client, initialView);
    const manager = createSessionManager(client, initialView.session.projectId, initialView.session.workspaceRoot);
    await waitFor(() => chat.state.connection === "connected");

    expect(await chat.setInteractionMode?.("plan")).toBe(true);
    expect(await chat.setReasoningEffort?.("medium")).toBe(true);
    expect(chat.state.interactionMode).toBe("plan");
    expect(chat.state.reasoningEffort).toBe("medium");

    await chat.send("First prompt");
    await waitFor(() => !chat.state.busy && chat.state.messages.some(m => m.text === "Assistant reply #1"));
    await chat.send("Second prompt");
    await waitFor(() => !chat.state.busy && chat.state.messages.some(m => m.text === "Assistant reply #2"));

    expect(seenEfforts).toEqual(["medium", "medium"]);
    expect(chat.state.sessionUsage?.turns).toBe(2);
    expect(chat.state.sessionUsage?.inputTokens).toBe(240);
    expect(chat.state.sessionUsage?.outputTokens).toBe(60);

    // Fork full session
    const forked = await manager.forkSession?.(chat.sessionId);
    expect(forked).toBeDefined();
    if (!forked) throw new Error("forkSession returned undefined");
    await waitFor(() => forked.state.connection === "connected");
    expect(forked.sessionId).not.toBe(chat.sessionId);
    expect(forked.state.messages.filter(m => m.role === "user")).toHaveLength(2);
    expect(forked.state.interactionMode).toBe("plan");
    expect(forked.state.reasoningEffort).toBe("medium");
    expect(forked.state.sessionUsage?.turns).toBe(2);
    await forked.close();

    // Fork strictly before turn #2 (turnCount = 1)
    const partialFork = await manager.forkSession?.(chat.sessionId, { turnCount: 1 });
    expect(partialFork?.state.messages.filter(m => m.role === "user")).toHaveLength(1);
    await partialFork?.close();

    // Rewind active session to before turn #2 -> returns rewoundPrompt and truncates persisted history
    const rewound = await manager.rewindSession?.(chat.sessionId, { turnIndex: 1 });
    expect(rewound?.rewoundPrompt).toBe("Second prompt");
    if (!rewound) throw new Error("rewindSession returned undefined");
    await waitFor(() => rewound.chat.state.connection === "connected");
    expect(rewound.chat.state.messages.filter(m => m.role === "user")).toHaveLength(1);
    expect(rewound.chat.state.messages.some(m => m.text === "Assistant reply #2")).toBe(false);
    expect(rewound.chat.state.sessionUsage?.turns).toBe(1);

    await chat.close();
    await rewound.chat.close();
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
