import { mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { Chat, ChatState } from "../src/chat/contracts";
import type { AppConfig } from "../src/config";
import type { SessionView } from "../src/server/protocol";
import { startServer } from "../src/server/server";
import { createClient } from "../src/server/transport";

/** Real HTTP/SQLite server with controllable offline chat notifications. */
export async function sseFixture(payloadBytes = 0) {
  const root = await mkdtemp(join(tmpdir(), "alpha-sse-test-"));
  const chats = new Map<string, { state: ChatState; emit: () => void }>();
  const config = { workspaceRoot: root, databasePath: join(root, "sessions.db"),
    configDirectory: join(root, "config"), modelId: "offline", baseURL: "https://offline.invalid",
    apiKeyEnv: "UNUSED", noAuth: true };
  const server = await startServer({ ...config, directory: join(root, "server"),
    createChat: async input => {
      const sessionId = input.sessionId ?? randomUUID();
      const state: ChatState = { messages: [{ id: "message", role: "assistant", text: "x".repeat(payloadBytes) }],
        sessionTitle: "offline", busy: false, closing: false, canSend: true,
        status: "ready", phase: "idle", permissionMode: "ask", settingsSaving: false };
      const listeners = new Set<(state: ChatState) => void>();
      const emit = () => { for (const listener of listeners) listener(state); };
      chats.set(sessionId, { state, emit });
      const chat: Chat = { sessionId, workspaceRoot: root, modelId: "offline", state,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async send() { /* Controlled by the test. */ }, cancel() { /* No model. */ },
        answerApproval() { /* No tools. */ }, async close() { /* No runtime resources. */ },
        async setPermissionMode(mode) { state.permissionMode = mode; emit(); return true; },
        async setTitle(title) { state.sessionTitle = title; emit(); },
      };
      return chat;
    },
  });
  const client = createClient({ ...server, fetch: (url, init) => fetch(url, { ...init, proxy: false }) });
  const aborts: AbortController[] = [];
  return { server, client, chats,
    async connect(overrides: Partial<AppConfig> = {}) { return client.request<SessionView>("/api/connect", { config: { ...config, ...overrides } }); },
    async stream(path: string) {
      const abort = new AbortController();
      aborts.push(abort);
      const response = await fetch(`${server.origin}${path}`, { signal: abort.signal, proxy: false });
      if (!response.ok || !response.body) throw new Error(`SSE failed: ${response.status}`);
      return { reader: response.body.getReader(), abort };
    },
    async dispose() {
      for (const abort of aborts) abort.abort();
      await server.close();
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("alpha-sse-test-")) throw new Error("Unsafe cleanup");
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}
