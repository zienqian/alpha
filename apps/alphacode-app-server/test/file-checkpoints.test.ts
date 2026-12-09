import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeClient, createSessionManager, remoteChat } from "../src/client";
import {
  checkpointDatabasePath,
  createSqliteFileCheckpointStore,
  normalizeCheckpointPath,
} from "../src/runtime/file-checkpoints";
import { startServer } from "../src/server/server";
import { createApplication } from "../src/testing";

function sseStream(events: readonly Record<string, unknown>[]): Response {
  const payload = [
    ...events.map(event => `data: ${JSON.stringify(event)}`),
    "data: [DONE]",
    "",
  ].join("\n\n");
  return new Response(payload, { headers: { "Content-Type": "text/event-stream" } });
}

function toolCallResponse(callId: string, name: string, args: Record<string, unknown>): Response {
  return sseStream([
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: callId,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          }],
        },
        finish_reason: null,
      }],
    },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 40, completion_tokens: 15 } },
  ]);
}

function textResponse(text: string): Response {
  return sseStream([
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 10 } },
  ]);
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for condition");
}

test("normalizeCheckpointPath accepts workspace files and rejects escapes or .git", () => {
  const root = join(tmpdir(), "alpha-norm-root");
  expect(normalizeCheckpointPath(root, "src/index.ts")).toBe("src/index.ts");
  expect(normalizeCheckpointPath(root, join(root, "src", "nested", "a.ts"))).toBe("src/nested/a.ts");
  expect(normalizeCheckpointPath(root, "../outside.ts")).toBeNull();
  expect(normalizeCheckpointPath(root, ".git/config")).toBeNull();
  expect(normalizeCheckpointPath(root, ".git/HEAD")).toBeNull();
  expect(normalizeCheckpointPath(root, "bad\0file.ts")).toBeNull();
  expect(normalizeCheckpointPath(root, "")).toBeNull();
});

test("FileCheckpointStore preserves earliest pre-turn snapshot, detects external edits, and blocks symlinks on restore", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-checkpoints-unit-"));
  const workspace = join(dir, "workspace");
  const outside = join(dir, "outside.txt");
  const dbFile = join(dir, "sessions.db.checkpoints.db");
  await Bun.write(join(workspace, "app.ts"), "v0\n");
  await Bun.write(outside, "secret-outside\n");

  const store = createSqliteFileCheckpointStore(dbFile);
  const scope = { namespace: "ns-1", sessionId: "sess-1" };
  try {
    // Turn 0 edits app.ts twice (v0 -> v1 -> v2) and creates created.ts
    expect(store.recordFileChange({
      ...scope,
      turnIndex: 0,
      workspaceRoot: workspace,
      filePath: join(workspace, "app.ts"),
      beforeContent: "v0\n",
      afterContent: "v1\n",
    })).toBe(true);
    expect(store.recordFileChange({
      ...scope,
      turnIndex: 0,
      workspaceRoot: workspace,
      filePath: "app.ts",
      beforeContent: "v1\n",
      afterContent: "v2\n",
    })).toBe(true);
    expect(store.recordFileChange({
      ...scope,
      turnIndex: 0,
      workspaceRoot: workspace,
      filePath: "created.ts",
      beforeContent: null,
      afterContent: "new-file\n",
    })).toBe(true);
    // Turn 1 edits app.ts again (v2 -> v3) and created.ts (new-file -> new-file-v2)
    expect(store.recordFileChange({
      ...scope,
      turnIndex: 1,
      workspaceRoot: workspace,
      filePath: "app.ts",
      beforeContent: "v2\n",
      afterContent: "v3\n",
    })).toBe(true);
    expect(store.recordFileChange({
      ...scope,
      turnIndex: 1,
      workspaceRoot: workspace,
      filePath: "created.ts",
      beforeContent: "new-file\n",
      afterContent: "new-file-v2\n",
    })).toBe(true);
    // Outside workspace file is ignored
    expect(store.recordFileChange({
      ...scope,
      turnIndex: 1,
      workspaceRoot: workspace,
      filePath: outside,
      beforeContent: "secret-outside\n",
      afterContent: "modified-outside\n",
    })).toBe(false);

    // Simulate final disk state, with an external manual edit on app.ts
    await writeFile(join(workspace, "app.ts"), "v3-manual-edit\n", "utf8");
    await writeFile(join(workspace, "created.ts"), "new-file-v2\n", "utf8");

    const summary = store.summarizeSession(scope);
    expect(summary.totalCheckpointedFiles).toBe(2);
    expect(summary.turns).toHaveLength(2);
    expect(summary.turns[0]?.editCount).toBe(3);

    // Preview before turn 1: app.ts restores to v2 (externally modified), created.ts restores to new-file
    const previewTurn1 = await store.previewRewind(scope, workspace, 1);
    expect(previewTurn1.totalFiles).toBe(2);
    expect(previewTurn1.externallyModifiedCount).toBe(1);
    const appTurn1 = previewTurn1.files.find(f => f.path === "app.ts");
    const createdTurn1 = previewTurn1.files.find(f => f.path === "created.ts");
    expect(appTurn1?.action).toBe("restore");
    expect(appTurn1?.externallyModified).toBe(true);
    expect(createdTurn1?.action).toBe("restore");
    expect(createdTurn1?.externallyModified).toBe(false);

    // Preview before turn 0: app.ts restores to v0, created.ts is marked for deletion
    const previewTurn0 = await store.previewRewind(scope, workspace, 0);
    expect(previewTurn0.files.find(f => f.path === "created.ts")?.action).toBe("delete");

    // Restore before turn 1 -> app.ts back to v2, created.ts back to new-file
    const restore1 = await store.restoreToBeforeTurn(scope, workspace, 1);
    expect(restore1.restored).toEqual(["app.ts", "created.ts"]);
    expect(restore1.deleted).toEqual([]);
    expect(await readFile(join(workspace, "app.ts"), "utf8")).toBe("v2\n");
    expect(await readFile(join(workspace, "created.ts"), "utf8")).toBe("new-file\n");

    // Restore before turn 0 -> app.ts back to v0, created.ts deleted
    const restore0 = await store.restoreToBeforeTurn(scope, workspace, 0);
    expect(restore0.restored).toEqual(["app.ts"]);
    expect(restore0.deleted).toEqual(["created.ts"]);
    expect(await readFile(join(workspace, "app.ts"), "utf8")).toBe("v0\n");
    expect(await Bun.file(join(workspace, "created.ts")).exists()).toBe(false);

    // Second restore to turn 0 reports both files already unchanged
    const restore0Again = await store.restoreToBeforeTurn(scope, workspace, 0);
    expect(restore0Again.unchanged).toEqual(["app.ts", "created.ts"]);

    // Symlink safety: if a symlink is planted at a checkpointed path, restore refuses to touch target
    try {
      await symlink(outside, join(workspace, "created.ts"));
      const symlinkRestore = await store.restoreToBeforeTurn(scope, workspace, 0);
      expect(symlinkRestore.skipped.some(item => item.path === "created.ts")).toBe(true);
      expect(await readFile(outside, "utf8")).toBe("secret-outside\n");
    } catch {
      // Windows environments without symlink privileges skip this sub-check.
    }

    store.removeSession(scope);
    expect(store.summarizeSession(scope).turns).toHaveLength(0);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("HTTP server captures turn file checkpoints and supports code, both, and conversation rewind modes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-checkpoints-http-"));
  const dbPath = join(dir, "sessions.db");
  const workspace = join(dir, "workspace");
  await Bun.write(join(workspace, "hello.ts"), "export const version = 0;\n");

  let step = 0;
  const server = await startServer({
    databasePath: dbPath,
    directory: join(dir, "server"),
    createChat: (config, _cred, restore) => createApplication(config, {
      restore,
      provider: {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { stream?: boolean };
          if (!body.stream) {
            return Response.json({ choices: [{ message: { content: "Checkpoint Test" }, finish_reason: "stop" }] });
          }
          step++;
          // Turn 0: read hello.ts -> edit hello.ts to version 1
          if (step === 1) return toolCallResponse("c1", "read_file", { path: "hello.ts" });
          if (step === 2) return toolCallResponse("c2", "edit_file", { path: "hello.ts", oldText: "version = 0", newText: "version = 1" });
          if (step === 3) return textResponse("Updated hello.ts to v1.");
          // Turn 1: edit hello.ts to version 2 + create extra.ts
          if (step === 4) return toolCallResponse("c3", "edit_file", { path: "hello.ts", oldText: "version = 1", newText: "version = 2" });
          if (step === 5) return toolCallResponse("c4", "create_file", { path: "extra.ts", content: "export const extra = true;\n" });
          if (step === 6) return textResponse("Updated hello.ts to v2 and created extra.ts.");
          return textResponse("Done.");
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

    await chat.send("Turn 0: update to v1");
    await waitFor(() => !chat.state.busy && chat.state.messages.some(m => m.text === "Updated hello.ts to v1."));
    expect(await readFile(join(workspace, "hello.ts"), "utf8")).toBe("export const version = 1;\n");

    await chat.send("Turn 1: update to v2 and create extra.ts");
    await waitFor(() => !chat.state.busy && chat.state.messages.some(m => m.text === "Updated hello.ts to v2 and created extra.ts."));
    expect(await readFile(join(workspace, "hello.ts"), "utf8")).toBe("export const version = 2;\n");
    expect(await readFile(join(workspace, "extra.ts"), "utf8")).toBe("export const extra = true;\n");

    // Inspect checkpoints preview before turn 1
    const summary = await manager.getSessionCheckpoints?.(chat.sessionId, { turnIndex: 1 });
    expect(summary?.turns).toHaveLength(2);
    expect(summary?.totalCheckpointedFiles).toBe(2);
    expect(summary?.preview?.totalFiles).toBe(2);
    expect(summary?.preview?.files.find(f => f.path === "hello.ts")?.action).toBe("restore");
    expect(summary?.preview?.files.find(f => f.path === "extra.ts")?.action).toBe("delete");

    // 1. Code-only rewind before turn 1: restores hello.ts -> v1 & deletes extra.ts, keeps all 2 conversation turns!
    const codeOnly = await manager.rewindSession?.(chat.sessionId, { turnIndex: 1, mode: "code" });
    expect(codeOnly?.mode).toBe("code");
    expect(codeOnly?.rewoundPrompt).toBe("");
    expect(codeOnly?.fileRestore?.restored).toEqual(["hello.ts"]);
    expect(codeOnly?.fileRestore?.deleted).toEqual(["extra.ts"]);
    expect(await readFile(join(workspace, "hello.ts"), "utf8")).toBe("export const version = 1;\n");
    expect(await Bun.file(join(workspace, "extra.ts")).exists()).toBe(false);
    await waitFor(() => codeOnly!.chat.state.connection === "connected");
    expect(codeOnly?.chat.state.messages.filter(m => m.role === "user")).toHaveLength(2);

    // 2. Both (code + conversation) rewind before turn 0: restores hello.ts -> v0 AND removes turns, returns turn 0 prompt!
    const bothRewind = await manager.rewindSession?.(chat.sessionId, { turnIndex: 0, mode: "both" });
    expect(bothRewind?.mode).toBe("both");
    expect(bothRewind?.rewoundPrompt).toBe("Turn 0: update to v1");
    expect(bothRewind?.fileRestore?.restored).toEqual(["hello.ts"]);
    expect(await readFile(join(workspace, "hello.ts"), "utf8")).toBe("export const version = 0;\n");
    await waitFor(() => bothRewind!.chat.state.connection === "connected");
    expect(bothRewind?.chat.state.messages.filter(m => m.role === "user")).toHaveLength(0);

    // Verify checkpoints were pruned after rewind
    const afterRewind = await manager.getSessionCheckpoints?.(chat.sessionId);
    expect(afterRewind?.turns).toHaveLength(0);

    await chat.close();
    await codeOnly?.chat.close();
    await bothRewind?.chat.close();

    // Deleting the session cleans up checkpoint rows cleanly
    await manager.deleteSession(chat.sessionId);
    if (await Bun.file(checkpointDatabasePath(dbPath)).exists()) {
      const checkStore = createSqliteFileCheckpointStore(checkpointDatabasePath(dbPath));
      try {
        expect(checkStore.summarizeSession({
          namespace: initialView.session.projectId,
          sessionId: chat.sessionId,
        }).turns).toHaveLength(0);
      } finally {
        checkStore.close();
      }
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
