import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeClient, createSessionManager, remoteChat } from "../src/client";
import { startServer } from "../src/server/server";

function sseReply(text: string): Response {
  const payload = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 42, completion_tokens: 12 } })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
  return new Response(payload, { headers: { "Content-Type": "text/event-stream" } });
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for condition");
}

test("Custom providers: secure auth.json storage, live /models discovery, hot-switching, persistence, and cleanup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-providers-"));
  const dbPath = join(dir, "sessions.db");
  const workspace = join(dir, "workspace");
  const configDir = join(dir, "config");
  await Bun.write(join(workspace, "README.md"), "# demo\n");

  const secretKey = "sk-custom-secret-9999";
  const upstreamCalls: Array<{ path: string; auth: string | null; model?: string }> = [];

  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const auth = request.headers.get("authorization");
      if (url.pathname === "/v1/models" && request.method === "GET") {
        upstreamCalls.push({ path: url.pathname, auth });
        if (auth !== `Bearer ${secretKey}`) return new Response("unauthorized", { status: 401 });
        return Response.json({
          data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }],
        });
      }
      if (url.pathname === "/v1/chat/completions" && request.method === "POST") {
        const body = await request.json() as { stream?: boolean; model?: string };
        upstreamCalls.push({ path: url.pathname, auth, model: body.model });
        if (auth !== `Bearer ${secretKey}`) return new Response("unauthorized", { status: 401 });
        if (!body.stream) {
          return Response.json({ choices: [{ message: { content: "Custom Provider Chat" }, finish_reason: "stop" }] });
        }
        return sseReply(`Hello from ${body.model ?? "unknown"}`);
      }
      return new Response("not found", { status: 404 });
    },
  });

  const server = await startServer({
    databasePath: dbPath,
    directory: join(dir, "server"),
    configDirectory: configDir,
  });

  try {
    const client = createNativeClient({ origin: server.origin, token: server.token });
    const initialView = await client.request<Parameters<typeof remoteChat>[1]>("/api/connect", {
      config: {
        workspaceRoot: workspace,
        databasePath: dbPath,
        modelId: "initial-model",
        baseURL: "http://127.0.0.1:1/v1",
        apiKeyEnv: "OPENAI_API_KEY",
        noAuth: true,
        permissionMode: "auto",
        traceEnabled: false,
      },
    });
    const chat = remoteChat(client, initialView);
    const manager = createSessionManager(client, initialView.session.projectId, initialView.session.workspaceRoot);
    await waitFor(() => chat.state.connection === "connected");

    // 1. Save custom provider with stored API key
    const savedCatalog = await manager.saveCustomProvider?.({
      id: "deepseek",
      name: "DeepSeek",
      adapter: "openai-completions",
      baseURL: `${upstream.url.origin}/v1`,
      authKind: "stored",
      apiKey: secretKey,
      models: [{ id: "deepseek-chat", label: "General" }],
      setDefaultModelId: "deepseek-chat",
    });
    expect(savedCatalog?.defaultProviderId).toBe("deepseek");
    expect(savedCatalog?.defaultModelId).toBe("deepseek-chat");
    const ds = savedCatalog?.providers.find(item => item.id === "deepseek");
    expect(ds?.authConfigured).toBe(true);
    expect(ds?.maskedKey).toBe("sk-c…9999");
    expect(JSON.stringify(savedCatalog)).not.toContain(secretKey);

    // Security invariant: config.yaml MUST NOT contain raw API key; auth.json stores it
    const rawConfigYaml = await readFile(join(configDir, "config.yaml"), "utf8");
    expect(rawConfigYaml).toContain("deepseek");
    expect(rawConfigYaml).toContain("stored: true");
    expect(rawConfigYaml).not.toContain(secretKey);
    const rawAuthJson = await readFile(join(configDir, "auth.json"), "utf8");
    expect(rawAuthJson).toContain(secretKey);

    // 2. Live /models discovery uses stored key from auth.json
    const discovered = await manager.discoverProviderModels?.({ providerId: "deepseek" });
    expect(discovered).toEqual(["deepseek-chat", "deepseek-reasoner"]);

    // 3. Add discovered model to provider
    const withAdded = await manager.addProviderModel?.("deepseek", { id: "deepseek-reasoner", label: "Reasoning" });
    expect(withAdded?.providers.find(item => item.id === "deepseek")?.models.map(m => m.id)).toContain("deepseek-reasoner");

    // 4. Hot-switch active session to custom provider + model and send a real turn
    expect(await chat.setModelId?.("deepseek-reasoner", "deepseek")).toBe(true);
    expect(chat.modelId).toBe("deepseek-reasoner");
    expect(chat.state.providerId).toBe("deepseek");

    await chat.send("Ping custom provider");
    await waitFor(() => !chat.state.busy && chat.state.messages.some(m => m.text === "Hello from deepseek-reasoner"));

    const chatCall = upstreamCalls.find(call => call.path === "/v1/chat/completions");
    expect(chatCall?.auth).toBe(`Bearer ${secretKey}`);
    expect(chatCall?.model).toBe("deepseek-reasoner");

    // 5. Reopen persisted session -> retains providerId & modelId
    await chat.close();
    const reopened = await manager.openSession(initialView.session.id);
    await waitFor(() => reopened.state.connection === "connected");
    expect(reopened.modelId).toBe("deepseek-reasoner");
    expect(reopened.state.providerId).toBe("deepseek");
    await reopened.close();

    // 6. Fresh /api/connect using stored providerId works WITHOUT env credential
    const storedConnectView = await client.request<Parameters<typeof remoteChat>[1]>("/api/connect", {
      config: {
        workspaceRoot: workspace,
        databasePath: dbPath,
        modelId: "deepseek-chat",
        providerId: "deepseek",
        adapter: "openai-completions",
        baseURL: `${upstream.url.origin}/v1`,
        apiKeyEnv: "OPENAI_API_KEY",
        noAuth: false,
        permissionMode: "auto",
        traceEnabled: false,
      },
    });
    expect(storedConnectView.modelId).toBe("deepseek-chat");
    expect(storedConnectView.state.providerId).toBe("deepseek");

    // 7. Set default model, remove model, and delete provider (cleans auth.json too)
    const defaultUpdated = await manager.setDefaultModel?.("deepseek-reasoner", "deepseek");
    expect(defaultUpdated?.defaultModelId).toBe("deepseek-reasoner");

    const afterRemoveModel = await manager.removeProviderModel?.("deepseek", "deepseek-chat");
    expect(afterRemoveModel?.providers.find(item => item.id === "deepseek")?.models.map(m => m.id)).toEqual(["deepseek-reasoner"]);

    const afterDelete = await manager.deleteCustomProvider?.("deepseek");
    expect(afterDelete?.providers).toHaveLength(0);
    const authAfterDelete = await readFile(join(configDir, "auth.json"), "utf8");
    expect(authAfterDelete).not.toContain(secretKey);
  } finally {
    await server.close();
    await upstream.stop(true);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

function anthropicSseReply(text: string): Response {
  const payload = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 20 } } })}`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } })}`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
    "",
  ].join("\n\n");
  return new Response(payload, { headers: { "Content-Type": "text/event-stream" } });
}

test("Custom providers: Anthropic Messages max_tokens, /new inherits default, bare URL discovery, and graceful reopen after delete", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-providers-dogfood-"));
  const dbPath = join(dir, "sessions.db");
  const workspace = join(dir, "workspace");
  const configDir = join(dir, "config");
  await Bun.write(join(workspace, "README.md"), "# dogfood\n");

  const anthropicKey = "sk-ant-dogfood-1234";
  const seenAnthropicBodies: Array<{ model?: string; max_tokens?: number; apiKey: string | null }> = [];
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/models" && request.method === "GET") {
        return Response.json({ data: [{ id: "claude-sonnet-4-20250514" }] });
      }
      if (url.pathname === "/v1/messages" && request.method === "POST") {
        const body = await request.json() as { stream?: boolean; model?: string; max_tokens?: number };
        seenAnthropicBodies.push({ model: body.model, max_tokens: body.max_tokens, apiKey: request.headers.get("x-api-key") });
        if (!body.max_tokens) return new Response("missing max_tokens", { status: 400 });
        if (!body.stream) {
          return Response.json({
            content: [{ type: "text", text: "Anthropic Title" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 3 },
          });
        }
        return anthropicSseReply(`Anthropic OK: ${body.model}`);
      }
      return new Response("not found", { status: 404 });
    },
  });

  const server = await startServer({
    databasePath: dbPath,
    directory: join(dir, "server"),
    configDirectory: configDir,
  });

  try {
    const client = createNativeClient({ origin: server.origin, token: server.token });
    const initialView = await client.request<Parameters<typeof remoteChat>[1]>("/api/connect", {
      config: {
        workspaceRoot: workspace,
        databasePath: dbPath,
        modelId: "fallback-model",
        baseURL: "http://127.0.0.1:1/v1",
        apiKeyEnv: "OPENAI_API_KEY",
        noAuth: true,
        permissionMode: "auto",
        traceEnabled: false,
      },
    });
    const chat = remoteChat(client, initialView);
    const manager = createSessionManager(client, initialView.session.projectId, initialView.session.workspaceRoot);
    await waitFor(() => chat.state.connection === "connected");

    // 1. Bare host URL (no /v1) discovery falls back cleanly to /v1/models
    const discovered = await manager.discoverProviderModels?.({
      baseURL: upstream.url.origin,
      adapter: "anthropic-messages",
      authKind: "stored",
      apiKey: anthropicKey,
    });
    expect(discovered).toEqual(["claude-sonnet-4-20250514"]);

    // 2. Save Anthropic provider as global default
    await manager.saveCustomProvider?.({
      id: "anthropic",
      name: "Anthropic",
      adapter: "anthropic-messages",
      baseURL: `${upstream.url.origin}/v1`,
      authKind: "stored",
      apiKey: anthropicKey,
      models: [{ id: "claude-sonnet-4-20250514" }],
      setDefaultModelId: "claude-sonnet-4-20250514",
    });

    // 3. /new (createSession) in the SAME running server inherits the newly saved default provider/model!
    const fresh = await manager.createSession();
    await waitFor(() => fresh.state.connection === "connected");
    expect(fresh.modelId).toBe("claude-sonnet-4-20250514");
    expect(fresh.state.providerId).toBe("anthropic");

    // 4. Sending a real message to Anthropic Messages succeeds with auto-populated max_tokens + x-api-key!
    await fresh.send("Hello Claude");
    await waitFor(() => !fresh.state.busy && fresh.state.messages.some(m => m.text === "Anthropic OK: claude-sonnet-4-20250514"));
    expect(seenAnthropicBodies[0]?.apiKey).toBe(anthropicKey);
    expect((seenAnthropicBodies[0]?.max_tokens ?? 0) > 0).toBe(true);

    const archivedSessionId = fresh.sessionId;
    await fresh.close();

    // 5. Delete the Anthropic provider -> /new clears deleted provider AND reopening after server restart falls back gracefully!
    await manager.deleteCustomProvider?.("anthropic");
    const afterDeleteNew = await manager.createSession();
    await waitFor(() => afterDeleteNew.state.connection === "connected");
    expect(afterDeleteNew.state.providerId).toBeUndefined();
    await afterDeleteNew.close();
    await chat.close();
    await server.close();

    const restarted = await startServer({
      databasePath: dbPath,
      directory: join(dir, "server"),
      configDirectory: configDir,
    });
    try {
      const client2 = createNativeClient({ origin: restarted.origin, token: restarted.token });
      const view2 = await client2.request<Parameters<typeof remoteChat>[1]>("/api/connect", {
        config: {
          workspaceRoot: workspace,
          databasePath: dbPath,
          modelId: "fallback-model",
          baseURL: "http://127.0.0.1:1/v1",
          apiKeyEnv: "OPENAI_API_KEY",
          noAuth: true,
          permissionMode: "auto",
          traceEnabled: false,
        },
      });
      const manager2 = createSessionManager(client2, view2.session.projectId, view2.session.workspaceRoot);
      const reopened = await manager2.openSession(archivedSessionId);
      await waitFor(() => reopened.state.connection === "connected");
      expect(reopened.state.messages.some(m => m.text === "Anthropic OK: claude-sonnet-4-20250514")).toBe(true);
      expect(reopened.state.providerId).toBeUndefined();
      await reopened.close();
    } finally {
      await restarted.close();
    }
  } finally {
    await server.close();
    await upstream.stop(true);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

test("Runtime wires stream_options include_usage on completions and session-scoped prompt_cache_key on OpenAI responses", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-provider-resilience-"));
  const dbPath = join(dir, "sessions.db");
  const workspace = join(dir, "workspace");
  const configDir = join(dir, "config");
  await Bun.write(join(workspace, "README.md"), "# resilience\n");

  const capturedCompletions: Array<Record<string, unknown>> = [];
  const capturedResponses: Array<Record<string, unknown>> = [];

  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/chat/completions" && request.method === "POST") {
        const body = await request.json() as Record<string, unknown>;
        capturedCompletions.push(body);
        if (!body.stream) {
          return Response.json({
            choices: [{ finish_reason: "stop", message: { content: "Resilience Title" } }],
            usage: { prompt_tokens: 10, completion_tokens: 3 },
          });
        }
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Cached reply" }, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 600, completion_tokens: 15, prompt_cache_hit_tokens: 450 } })}`,
          "data: [DONE]",
          "",
        ].join("\n\n");
        return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.pathname === "/v1/responses" && request.method === "POST") {
        const body = await request.json() as Record<string, unknown>;
        capturedResponses.push(body);
        if (!body.stream) {
          return Response.json({
            status: "completed",
            output: [{ type: "message", content: [{ type: "output_text", text: "Responses Title" }] }],
          });
        }
        const sse = [
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Responses OK" })}`,
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              status: "completed",
              output: [{ type: "message", content: [{ type: "output_text", text: "Responses OK" }] }],
              usage: { input_tokens: 500, output_tokens: 12, input_tokens_details: { cached_tokens: 400 } },
            },
          })}`,
          "",
        ].join("\n\n");
        return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const server = await startServer({
    databasePath: dbPath,
    directory: join(dir, "server"),
    configDirectory: configDir,
  });

  try {
    const client = createNativeClient({ origin: server.origin, token: server.token });
    const compView = await client.request<Parameters<typeof remoteChat>[1]>("/api/connect", {
      config: {
        workspaceRoot: workspace,
        databasePath: dbPath,
        modelId: "deepseek-chat",
        adapter: "openai-completions",
        baseURL: `${upstream.url.origin}/v1`,
        apiKeyEnv: "OPENAI_API_KEY",
        noAuth: true,
        permissionMode: "auto",
        traceEnabled: false,
      },
    });
    const compChat = remoteChat(client, compView);
    await waitFor(() => compChat.state.connection === "connected");
    await compChat.send("Check streaming usage");
    await waitFor(() => !compChat.state.busy && compChat.state.messages.some(m => m.text === "Cached reply"));
    await waitFor(() => (compChat.state.sessionUsage?.inputTokens ?? 0) === 600);

    const streamCall = capturedCompletions.find(body => body.stream === true);
    expect(streamCall?.stream_options).toEqual({ include_usage: true });
    expect("prompt_cache_key" in (streamCall ?? {})).toBe(false);
    expect(compChat.state.sessionUsage?.inputTokens).toBe(600);
    expect(compChat.state.sessionUsage?.cacheReadTokens).toBe(450);
    await compChat.close();

    const respView = await client.request<Parameters<typeof remoteChat>[1]>("/api/connect", {
      config: {
        workspaceRoot: workspace,
        databasePath: dbPath,
        modelId: "gpt-5.4",
        adapter: "openai-responses",
        baseURL: `${upstream.url.origin}/v1`,
        apiKeyEnv: "OPENAI_API_KEY",
        noAuth: true,
        permissionMode: "auto",
        traceEnabled: false,
      },
    });
    const respChat = remoteChat(client, respView);
    await waitFor(() => respChat.state.connection === "connected");
    await respChat.send("Check responses cache key");
    await waitFor(() => !respChat.state.busy && respChat.state.messages.some(m => m.text === "Responses OK"));

    const respStreamCall = capturedResponses.find(body => body.stream === true);
    expect(respStreamCall?.prompt_cache_key).toBe(`alphacode:${respView.session.id}`);
    await respChat.close();
  } finally {
    await server.close();
    await upstream.stop(true);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

test("POST /api/settings/providers/test measures latency and reports model count or upstream errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-provider-test-"));
  const dbPath = join(dir, "sessions.db");
  const configDir = join(dir, "config");
  const secretKey = "sk-test-probe-42";

  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/models") {
        if (request.headers.get("authorization") !== `Bearer ${secretKey}`) {
          return new Response("unauthorized", { status: 401 });
        }
        return Response.json({ data: [{ id: "model-a" }, { id: "model-b" }] });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const server = await startServer({
    databasePath: dbPath,
    directory: join(dir, "server"),
    configDirectory: configDir,
  });

  try {
    const auth = { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" };

    // Healthy inline probe
    const okRes = await fetch(`${server.origin}/api/settings/providers/test`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        baseURL: `${upstream.url.origin}/v1`,
        adapter: "openai-completions",
        authKind: "stored",
        apiKey: secretKey,
      }),
    });
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json() as { ok: boolean; latencyMs: number; modelCount?: number };
    expect(okBody.ok).toBe(true);
    expect(okBody.modelCount).toBe(2);
    expect(typeof okBody.latencyMs).toBe("number");

    // Wrong API key returns structured failure with ok: false
    const badRes = await fetch(`${server.origin}/api/settings/providers/test`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        baseURL: `${upstream.url.origin}/v1`,
        adapter: "openai-completions",
        authKind: "stored",
        apiKey: "sk-wrong",
      }),
    });
    expect(badRes.status).toBe(200);
    const badBody = await badRes.json() as { ok: boolean; latencyMs: number; code?: string };
    expect(badBody.ok).toBe(false);
    expect(typeof badBody.latencyMs).toBe("number");
    expect(badBody.code).toBeTruthy();
  } finally {
    await server.close();
    await upstream.stop(true);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

test("PATCH /api/settings/defaults persists global reasoningEffort and permissionMode and propagates to new sessions and projects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-global-defaults-"));
  const dbPath = join(dir, "sessions.db");
  const workspaceA = join(dir, "workspace-a");
  const workspaceB = join(dir, "workspace-b");
  const configDir = join(dir, "config");
  await Bun.write(join(workspaceA, "README.md"), "# A\n");
  await Bun.write(join(workspaceB, "README.md"), "# B\n");

  const server = await startServer({
    databasePath: dbPath,
    directory: join(dir, "server"),
    configDirectory: configDir,
  });

  try {
    const client = createNativeClient({ origin: server.origin, token: server.token });
    const initialView = await client.request<Parameters<typeof remoteChat>[1]>("/api/connect", {
      config: {
        workspaceRoot: workspaceA,
        databasePath: dbPath,
        modelId: "test-model",
        baseURL: "http://127.0.0.1:1/v1",
        apiKeyEnv: "OPENAI_API_KEY",
        noAuth: true,
        permissionMode: "ask",
        traceEnabled: false,
      },
    });
    const manager = createSessionManager(client, initialView.session.projectId, initialView.session.workspaceRoot);

    // 1. Initial catalog defaults to ask + off
    const initialCatalog = await manager.getProviderCatalog?.();
    expect(initialCatalog?.defaultPermissionMode).toBe("ask");
    expect(initialCatalog?.defaultReasoningEffort).toBe("off");

    // 2. Reject invalid values cleanly
    const auth = { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" };
    const badMode = await fetch(`${server.origin}/api/settings/defaults`, {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ permissionMode: "invalid" }),
    });
    expect(badMode.status).toBe(400);
    const badEffort = await fetch(`${server.origin}/api/settings/defaults`, {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ reasoningEffort: "ultra" }),
    });
    expect(badEffort.status).toBe(400);

    // 3. Update global defaults to full + high
    const updatedCatalog = await manager.updateGlobalDefaults?.({
      permissionMode: "full",
      reasoningEffort: "high",
    });
    expect(updatedCatalog?.defaultPermissionMode).toBe("full");
    expect(updatedCatalog?.defaultReasoningEffort).toBe("high");

    // Verify config.yaml persistence
    const yamlAfterSet = await readFile(join(configDir, "config.yaml"), "utf8");
    expect(yamlAfterSet).toContain("permissionMode: full");
    expect(yamlAfterSet).toContain("reasoningEffort: high");

    // 4. Live idle session immediately adopts the new global permissionMode ("full"), while a brand-new session inherits "full" + "high"
    const existingView = await client.request<Parameters<typeof remoteChat>[1]>(`/api/sessions/${initialView.session.id}`);
    expect(existingView.state.permissionMode).toBe("full");

    const freshSession = await manager.createSession();
    await waitFor(() => freshSession.state.connection === "connected");
    expect(freshSession.state.permissionMode).toBe("full");
    expect(freshSession.state.reasoningEffort).toBe("high");
    await freshSession.close();

    // 5. Newly registered project and default workspace sessions also inherit global defaults
    const createdProject = await client.request<{ project: { projectId: string } }>("/api/projects", {
      name: "Workspace B",
      workspaceRoot: workspaceB,
    });
    const projectBSession = await client.request<Parameters<typeof remoteChat>[1]>("/api/sessions", {
      projectId: createdProject.project.projectId,
    });
    expect(projectBSession.state.permissionMode).toBe("full");
    expect(projectBSession.state.reasoningEffort).toBe("high");

    const defaultWorkspaceSession = await client.request<Parameters<typeof remoteChat>[1]>("/api/sessions", {});
    expect(defaultWorkspaceSession.state.permissionMode).toBe("full");
    expect(defaultWorkspaceSession.state.reasoningEffort).toBe("high");

    // 6. Resetting reasoningEffort back to "off" and permissionMode to "auto" works cleanly
    const resetCatalog = await manager.updateGlobalDefaults?.({
      permissionMode: "auto",
      reasoningEffort: "off",
    });
    expect(resetCatalog?.defaultPermissionMode).toBe("auto");
    expect(resetCatalog?.defaultReasoningEffort).toBe("off");
    const yamlAfterReset = await readFile(join(configDir, "config.yaml"), "utf8");
    expect(yamlAfterReset).toContain("permissionMode: auto");
    expect(yamlAfterReset).not.toContain("reasoningEffort:");

    const nextSession = await manager.createSession();
    await waitFor(() => nextSession.state.connection === "connected");
    expect(nextSession.state.permissionMode).toBe("auto");
    expect(nextSession.state.reasoningEffort).toBe("off");
    await nextSession.close();
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

test("External config.yaml updates (e.g. Magpie) reconcile stale projects.json on startup and while running", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-external-config-sync-"));
  const dbPath = join(dir, "sessions.db");
  const serverDir = join(dir, "server");
  const workspace = join(dir, "workspace");
  const configDir = join(dir, "config");
  await mkdir(serverDir, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await Bun.write(join(workspace, "README.md"), "# external config sync\n");

  const seenModels: string[] = [];
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/chat/completions" && request.method === "POST") {
        const body = await request.json() as { stream?: boolean; model?: string };
        if (body.model) seenModels.push(body.model);
        if (body.model === "deepseek-chat") {
          return Response.json({ error: { message: 'magpie knows no model "deepseek-chat"' } }, { status: 404 });
        }
        if (!body.stream) {
          return Response.json({ choices: [{ message: { content: "Synced Title" }, finish_reason: "stop" }] });
        }
        return sseReply(`OK:${body.model ?? "unknown"}`);
      }
      return new Response("not found", { status: 404 });
    },
  });

  // 1. Seed a stale projects.json referencing removed model "deepseek-chat" (no providerId).
  const firstServer = await startServer({
    databasePath: dbPath,
    directory: serverDir,
    configDirectory: configDir,
  });
  let projectId: string;
  try {
    const client = createNativeClient({ origin: firstServer.origin, token: firstServer.token });
    const view = await client.request<Parameters<typeof remoteChat>[1]>("/api/connect", {
      config: {
        workspaceRoot: workspace,
        databasePath: dbPath,
        modelId: "deepseek-chat",
        baseURL: `${upstream.url.origin}/v1`,
        apiKeyEnv: "OPENAI_API_KEY",
        noAuth: true,
        contextWindow: 1_000_000,
        permissionMode: "full",
        traceEnabled: false,
      },
    });
    projectId = view.session.projectId;
  } finally {
    await firstServer.close();
  }

  // 2. Externally update config.yaml (as Magpie does) BEFORE the next server starts.
  const configYamlPath = join(configDir, "config.yaml");
  await writeFile(configYamlPath, [
    "provider:",
    "  adapter: openai-completions",
    "  options:",
    `    baseURL: ${upstream.url.origin}/v1`,
    "    apiKey:",
    "      none: true",
    "model:",
    "  id: codex/gpt-6-luna",
    "  contextWindow: 272000",
    "  maxOutputTokens: 128000",
    "  reasoningEffort: high",
    "  provider: magpie",
    "providers:",
    "  magpie:",
    "    name: Magpie",
    "    adapter: openai-completions",
    `    baseURL: ${upstream.url.origin}/v1`,
    "    apiKey:",
    "      none: true",
    "    models:",
    "      - id: codex/gpt-6-luna",
    "        contextWindow: 272000",
    "        maxOutputTokens: 128000",
    "      - id: codex/gpt-5.6-luna",
    "        contextWindow: 200000",
    "        maxOutputTokens: 64000",
    "permissionMode: full",
    "",
  ].join("\n"), "utf8");

  const server = await startServer({
    databasePath: dbPath,
    directory: serverDir,
    configDirectory: configDir,
  });

  try {
    const client = createNativeClient({ origin: server.origin, token: server.token });
    const manager = createSessionManager(client, projectId, workspace);

    // Startup reconciled stale projects.json -> /api/projects shows codex/gpt-6-luna + 272000 window
    const projectsRes = await client.request<{ projects: Array<{ projectId: string; defaultContext: { modelId: string; contextWindow: number } }> }>("/api/projects");
    const syncedProject = projectsRes.projects.find(p => p.projectId === projectId);
    expect(syncedProject?.defaultContext.modelId).toBe("codex/gpt-6-luna");
    expect(syncedProject?.defaultContext.contextWindow).toBe(272_000);

    // New session uses codex/gpt-6-luna and succeeds against upstream (not stale deepseek-chat 404!)
    const session1 = await manager.createSession();
    await waitFor(() => session1.state.connection === "connected");
    expect(session1.modelId).toBe("codex/gpt-6-luna");
    expect(session1.state.providerId).toBe("magpie");
    await session1.send("hello after startup sync");
    await waitFor(() => !session1.state.busy && session1.state.messages.some(m => m.text === "OK:codex/gpt-6-luna"));
    expect(seenModels).toContain("codex/gpt-6-luna");
    expect(seenModels).not.toContain("deepseek-chat");

    // 3. While the server is STILL running, Magpie externally switches config.yaml to codex/gpt-5.6-luna.
    await writeFile(configYamlPath, [
      "provider:",
      "  adapter: openai-completions",
      "  options:",
      `    baseURL: ${upstream.url.origin}/v1`,
      "    apiKey:",
      "      none: true",
      "model:",
      "  id: codex/gpt-5.6-luna",
      "  contextWindow: 200000",
      "  maxOutputTokens: 64000",
      "  reasoningEffort: medium",
      "  provider: magpie",
      "providers:",
      "  magpie:",
      "    name: Magpie",
      "    adapter: openai-completions",
      `    baseURL: ${upstream.url.origin}/v1`,
      "    apiKey:",
      "      none: true",
      "    models:",
      "      - id: codex/gpt-6-luna",
      "        contextWindow: 272000",
      "        maxOutputTokens: 128000",
      "      - id: codex/gpt-5.6-luna",
      "        contextWindow: 200000",
      "        maxOutputTokens: 64000",
      "permissionMode: full",
      "",
    ].join("\n"), "utf8");

    // New session immediately picks up codex/gpt-5.6-luna without restarting the server.
    const session2 = await manager.createSession();
    await waitFor(() => session2.state.connection === "connected");
    expect(session2.modelId).toBe("codex/gpt-5.6-luna");
    expect(session2.state.providerId).toBe("magpie");
    expect(session2.state.reasoningEffort).toBe("medium");
    await session2.send("hello after live sync");
    await waitFor(() => !session2.state.busy && session2.state.messages.some(m => m.text === "OK:codex/gpt-5.6-luna"));

    // Existing session1 keeps its own pinned model.
    expect(session1.modelId).toBe("codex/gpt-6-luna");

    // 4. External disconnect back to top-level provider (no model.provider) clears stale providerId.
    await writeFile(configYamlPath, [
      "provider:",
      "  adapter: openai-completions",
      "  options:",
      `    baseURL: ${upstream.url.origin}/v1`,
      "    apiKey:",
      "      none: true",
      "model:",
      "  id: direct-model",
      "  contextWindow: 128000",
      "permissionMode: full",
      "",
    ].join("\n"), "utf8");

    const session3 = await manager.createSession();
    await waitFor(() => session3.state.connection === "connected");
    expect(session3.modelId).toBe("direct-model");
    expect(session3.state.providerId).toBeUndefined();

    // 5. Invalid YAML written externally does not crash or corrupt project configs.
    await writeFile(configYamlPath, "model: [unterminated\n", "utf8");
    const projectsAfterBadYaml = await client.request<{ projects: Array<{ projectId: string; defaultContext: { modelId: string } }> }>("/api/projects");
    expect(projectsAfterBadYaml.projects.find(p => p.projectId === projectId)?.defaultContext.modelId).toBe("direct-model");

    await session1.close();
    await session2.close();
    await session3.close();
  } finally {
    await server.close();
    await upstream.stop(true);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

test("Global permissionMode and permission rules apply immediately to live sessions (and stage while waiting for approval) and reconcile on startup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-live-permission-sync-"));
  const dbPath = join(dir, "sessions.db");
  const serverDir = join(dir, "server");
  const workspace = join(dir, "workspace");
  const configDir = join(dir, "config");
  await mkdir(serverDir, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await Bun.write(join(workspace, "README.md"), "# live permission sync\n");

  let callIndex = 0;
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/chat/completions" && request.method === "POST") {
        const body = await request.json() as { stream?: boolean; messages?: Array<{ role: string; content?: string }> };
        if (!body.stream) {
          return Response.json({ choices: [{ message: { content: "Perm Sync Title" }, finish_reason: "stop" }] });
        }
        const lastMessage = body.messages?.at(-1);
        if (lastMessage?.role === "tool") {
          return sseReply("CMD_DONE");
        }
        if (lastMessage?.role === "user" && typeof lastMessage.content === "string" && lastMessage.content.includes("persist local override")) {
          return sseReply("OVERRIDE_PERSISTED");
        }
        callIndex++;
        const chunks = [
          `data: ${JSON.stringify({
            id: `chatcmpl-${callIndex}`,
            object: "chat.completion.chunk",
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [{
                  index: 0,
                  id: `call_${callIndex}`,
                  type: "function",
                  function: { name: "run_command", arguments: JSON.stringify({ command: "echo live-perm-ok" }) },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: `chatcmpl-${callIndex}`,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          })}\n\n`,
          "data: [DONE]\n\n",
        ];
        return new Response(chunks.join(""), { headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const server = await startServer({
    databasePath: dbPath,
    directory: serverDir,
    configDirectory: configDir,
  });

  let projectId: string;
  let globalSessionId: string;
  let localOverrideSessionId: string;
  try {
    const client = createNativeClient({ origin: server.origin, token: server.token });
    const initialView = await client.request<Parameters<typeof remoteChat>[1]>("/api/connect", {
      config: {
        workspaceRoot: workspace,
        databasePath: dbPath,
        modelId: "test-model",
        baseURL: `${upstream.url.origin}/v1`,
        apiKeyEnv: "OPENAI_API_KEY",
        noAuth: true,
        permissionMode: "ask",
        traceEnabled: false,
      },
    });
    projectId = initialView.session.projectId;
    globalSessionId = initialView.session.id;
    const manager = createSessionManager(client, projectId, workspace);
    const liveChat = await manager.openSession(globalSessionId);
    await waitFor(() => liveChat.state.connection === "connected");
    expect(liveChat.state.permissionMode).toBe("ask");
    expect(liveChat.state.permissionModeSource).toBe("global");

    // Create a second live session and explicitly override its local permission to "auto".
    const secondView = await client.request<Parameters<typeof remoteChat>[1]>("/api/sessions", { projectId });
    localOverrideSessionId = secondView.session.id;
    const localOverrideView = await client.request<Parameters<typeof remoteChat>[1]>(
      `/api/sessions/${localOverrideSessionId}/permission`,
      { mode: "auto" },
    );
    expect(localOverrideView.state.permissionMode).toBe("auto");
    expect(localOverrideView.state.permissionModeSource).toBe("local");
    const overrideChat = await manager.openSession(localOverrideSessionId);
    await waitFor(() => overrideChat.state.connection === "connected");
    await overrideChat.send("/permissions");
    await waitFor(() => overrideChat.state.messages.some(m => m.role === "assistant" && m.text.includes("Mode: auto (session override)")));
    // Persist the locally overridden session so we can verify reopen behavior after restart too.
    await overrideChat.send("persist local override");
    await waitFor(() => !overrideChat.state.busy && overrideChat.state.messages.some(m => m.role === "assistant" && m.text.includes("OVERRIDE_PERSISTED")));

    // 1. Trigger a run_command in ask mode -> blocks on approval.
    const firstTurn = liveChat.send("run echo");
    await waitFor(() => Boolean(liveChat.state.approval));

    // 2. While waiting for approval, switch global permissionMode to "full" in Settings.
    //    Active approval must not be bypassed; new mode is staged for the next turn,
    //    while the locally overridden session MUST keep its local "auto" setting.
    await manager.updateGlobalDefaults?.({ permissionMode: "full" });
    const stagedView = await client.request<Parameters<typeof remoteChat>[1]>(`/api/sessions/${globalSessionId}`);
    expect(stagedView.state.permissionMode).toBe("ask");
    expect(stagedView.state.permissionModeSource).toBe("global");
    expect(stagedView.state.pendingSettings?.permissionMode).toBe("full");

    const preservedOverride = await client.request<Parameters<typeof remoteChat>[1]>(`/api/sessions/${localOverrideSessionId}`);
    expect(preservedOverride.state.permissionMode).toBe("auto");
    expect(preservedOverride.state.permissionModeSource).toBe("local");
    expect(preservedOverride.state.pendingSettings).toBeUndefined();

    // 3. Cancel the pending turn -> staged global permissionMode flushes automatically and stays "global".
    liveChat.cancel();
    await firstTurn;
    await waitFor(() => liveChat.state.permissionMode === "full" && !liveChat.state.busy);
    expect(liveChat.state.permissionModeSource).toBe("global");

    // 4. /permissions in the same live session immediately reflects "Mode: full (global)", and the next turn executes without approval.
    await liveChat.send("/permissions");
    await waitFor(() => liveChat.state.messages.some(m => m.role === "assistant" && m.text.includes("Mode: full (global)")));

    await liveChat.send("继续");
    await waitFor(() => !liveChat.state.busy && liveChat.state.messages.some(m => m.role === "assistant" && m.text.includes("CMD_DONE")));
    expect(liveChat.state.approval).toBeUndefined();

    // 5. Adding a global permission rule via Settings immediately updates the live session's /permissions output.
    const auth = { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" };
    const ruleRes = await fetch(`${server.origin}/api/settings/permissions/rules`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ bucket: "deny", rule: "edit_file(.env*)", scope: "global" }),
    });
    expect(ruleRes.status).toBe(200);
    await liveChat.send("/permissions");
    await waitFor(() => liveChat.state.messages.some(m => m.role === "assistant" && m.text.includes("edit_file(.env*)")));

    await overrideChat.close();
    await liveChat.close();
  } finally {
    await server.close();
  }

  // 6. Simulate stale projects.json with permissionMode "ask" while config.yaml has "full", then restart server.
  const projectsPath = join(serverDir, "projects.json");
  const persistedProjects = JSON.parse(await readFile(projectsPath, "utf8")) as Record<string, { permissionMode?: string }>;
  const targetProject = persistedProjects[projectId];
  expect(targetProject).toBeDefined();
  if (targetProject) targetProject.permissionMode = "ask";
  await writeFile(projectsPath, JSON.stringify(persistedProjects), "utf8");

  const restarted = await startServer({
    databasePath: dbPath,
    directory: serverDir,
    configDirectory: configDir,
  });
  try {
    const client = createNativeClient({ origin: restarted.origin, token: restarted.token });
    const freshAfterRestart = await client.request<Parameters<typeof remoteChat>[1]>("/api/sessions", {
      projectId,
    });
    expect(freshAfterRestart.state.permissionMode).toBe("full");
    expect(freshAfterRestart.state.permissionModeSource).toBe("global");

    // Change global default to "ask" while persisted sessions are closed; reopening them must:
    // - update the inheriting session to "ask" (global)
    // - preserve the locally overridden session at "auto" (local)
    const manager = createSessionManager(client, projectId, workspace);
    await manager.updateGlobalDefaults?.({ permissionMode: "ask" });

    const reopenedGlobal = await client.request<Parameters<typeof remoteChat>[1]>(`/api/sessions/${globalSessionId}`);
    expect(reopenedGlobal.state.permissionMode).toBe("ask");
    expect(reopenedGlobal.state.permissionModeSource).toBe("global");

    const reopenedOverride = await client.request<Parameters<typeof remoteChat>[1]>(`/api/sessions/${localOverrideSessionId}`);
    expect(reopenedOverride.state.permissionMode).toBe("auto");
    expect(reopenedOverride.state.permissionModeSource).toBe("local");

    // Resetting the local override back to "global" adopts the current global mode ("ask") and tracks future global changes.
    const resetView = await client.request<Parameters<typeof remoteChat>[1]>(
      `/api/sessions/${localOverrideSessionId}/permission`,
      { mode: "global" },
    );
    expect(resetView.state.permissionMode).toBe("ask");
    expect(resetView.state.permissionModeSource).toBe("global");

    await manager.updateGlobalDefaults?.({ permissionMode: "full" });
    const afterResetGlobalChange = await client.request<Parameters<typeof remoteChat>[1]>(`/api/sessions/${localOverrideSessionId}`);
    expect(afterResetGlobalChange.state.permissionMode).toBe("full");
    expect(afterResetGlobalChange.state.permissionModeSource).toBe("global");
  } finally {
    await restarted.close();
    await upstream.stop(true);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
}, 15_000);

