import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../src/config";
import type { SessionView } from "../src/server/protocol";
import { createApplication } from "../src/application";
import { startServer } from "../src/server/server";
import { serverPaths } from "../src/server/storage";
import { createClient } from "../src/server/transport";
import { controlledStream, textResponse, toolResponse, waitFor, type RequestBody } from "./helpers";

async function fixture(reply: (body: RequestBody, count: number) => Response = () => textResponse("ok")) {
  const root = await mkdtemp(join(tmpdir(), "alphacode-pending-settings-"));
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot);
  const paths = await serverPaths(join(root, "sessions.db"));
  const config: AppConfig = {
    workspaceRoot,
    databasePath: paths.database,
    configDirectory: join(root, "config"),
    modelId: "offline-model",
    baseURL: "https://offline.invalid/v1",
    apiKeyEnv: "UNUSED",
    noAuth: true,
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
  };
  const calls: RequestBody[] = [];
  const server = await startServer({
    databasePath: paths.database,
    directory: paths.directory,
    idleMs: 60_000,
    createChat: async input => createApplication(input, {
      provider: {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as RequestBody;
          if (!body.stream) return Response.json({ choices: [{ message: { content: "Test title" }, finish_reason: "stop" }] });
          calls.push(body);
          return reply(body, calls.length);
        },
      },
    }),
  });
  const client = () => createClient(server);
  return {
    config,
    calls,
    client,
    async connect(input = config) {
      return client().request<SessionView>("/api/connect", { config: input });
    },
    async dispose() {
      await server.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    },
  };
}

test("settings changed while busy are staged in pendingSettings and automatically applied before the next queued turn", async () => {
  const turn1 = controlledStream();
  const app = await fixture((_body, count) => count === 1 ? turn1.response : textResponse("turn 2 ok"));
  try {
    const initial = await app.connect();
    const base = `/api/sessions/${initial.session.id}`;

    await app.client().request(`${base}/requests`, { input: "first turn", requestId: "req-1" });
    await waitFor(() => app.calls.length === 1);

    // Stage model, reasoning effort, interaction mode, and permission mode during active generation.
    const stagedModel = await app.client().request<SessionView>(`${base}/model`, { modelId: "next-turn-model", providerId: "" });
    expect(stagedModel.modelId).toBe("offline-model");
    expect(stagedModel.state.pendingSettings?.modelId).toBe("next-turn-model");

    const stagedReasoning = await app.client().request<SessionView>(`${base}/reasoning`, { effort: "high" });
    expect(stagedReasoning.state.reasoningEffort).toBe("off");
    expect(stagedReasoning.state.pendingSettings?.reasoningEffort).toBe("high");

    const stagedPlan = await app.client().request<SessionView>(`${base}/interaction-mode`, { mode: "plan" });
    expect(stagedPlan.state.interactionMode).toBe("default");
    expect(stagedPlan.state.pendingSettings?.interactionMode).toBe("plan");

    const stagedPermission = await app.client().request<SessionView>(`${base}/permission`, { mode: "full" });
    expect(stagedPermission.state.permissionMode).toBe("ask");
    expect(stagedPermission.state.pendingSettings).toEqual({
      modelId: "next-turn-model",
      providerId: "",
      reasoningEffort: "high",
      interactionMode: "plan",
      permissionMode: "full",
    });

    // Queue a second turn while turn 1 is still streaming.
    await app.client().request(`${base}/requests`, { input: "second turn", requestId: "req-2" });

    // Finish turn 1; pendingSettings must apply before turn 2 starts.
    turn1.text("turn 1 done");
    turn1.end();

    await waitFor(async () => {
      const current = await app.client().request<SessionView>(base);
      return !current.state.busy && !current.requestId && !current.state.queuedRequests?.length && !current.state.pendingSettings;
    });

    expect(app.calls).toHaveLength(2);
    expect(app.calls[0]?.model).toBe("offline-model");
    expect(JSON.stringify(app.calls[0])).not.toContain("Plan mode (read-only)");

    expect(app.calls[1]?.model).toBe("next-turn-model");
    expect(JSON.stringify(app.calls[1])).toContain("Plan mode (read-only)");

    const settled = await app.client().request<SessionView>(base);
    expect(settled.modelId).toBe("next-turn-model");
    expect(settled.state.reasoningEffort).toBe("high");
    expect(settled.state.interactionMode).toBe("plan");
    expect(settled.state.permissionMode).toBe("full");
    expect(settled.state.pendingSettings).toBeUndefined();
  } finally {
    turn1.end();
    await app.dispose();
  }
});

test("reverting a staged setting back to the active value clears pendingSettings", async () => {
  const turn1 = controlledStream();
  const app = await fixture(() => turn1.response);
  try {
    const initial = await app.connect();
    const base = `/api/sessions/${initial.session.id}`;
    await app.client().request(`${base}/requests`, { input: "hold stream", requestId: "req-revert" });
    await waitFor(() => app.calls.length === 1);

    const staged = await app.client().request<SessionView>(`${base}/model`, { modelId: "temp-model", providerId: "" });
    expect(staged.state.pendingSettings?.modelId).toBe("temp-model");

    const reverted = await app.client().request<SessionView>(`${base}/model`, { modelId: "offline-model", providerId: "" });
    expect(reverted.state.pendingSettings).toBeUndefined();

    turn1.text("done");
    turn1.end();
    await waitFor(async () => !(await app.client().request<SessionView>(base)).state.busy);
  } finally {
    turn1.end();
    await app.dispose();
  }
});

test("pending approval blocks /permission while still allowing /model and /interaction-mode to stage for next turn", async () => {
  const app = await fixture((_body, count) => count === 1
    ? toolResponse("run_command", { command: "echo approval-staging-test" })
    : textResponse("denied safely"));
  try {
    const initial = await app.connect();
    const base = `/api/sessions/${initial.session.id}`;

    await app.client().request(`${base}/requests`, { input: "trigger approval", requestId: "req-approval" });
    await waitFor(async () => Boolean((await app.client().request<SessionView>(base)).approvalId));
    const awaiting = await app.client().request<SessionView>(base);

    await expect(app.client().request(`${base}/permission`, { mode: "full" })).rejects.toMatchObject({ status: 409, code: "SESSION_BUSY" });

    const stagedModel = await app.client().request<SessionView>(`${base}/model`, { modelId: "after-approval-model", providerId: "" });
    expect(stagedModel.state.pendingSettings?.modelId).toBe("after-approval-model");

    const stagedPlan = await app.client().request<SessionView>(`${base}/interaction-mode`, { mode: "plan" });
    expect(stagedPlan.state.pendingSettings?.interactionMode).toBe("plan");

    await app.client().request(`${base}/approval`, {
      requestId: awaiting.requestId,
      approvalId: awaiting.approvalId,
      allow: false,
    });

    await waitFor(async () => {
      const current = await app.client().request<SessionView>(base);
      return !current.state.busy && !current.state.pendingSettings && current.modelId === "after-approval-model";
    });

    const settled = await app.client().request<SessionView>(base);
    expect(settled.modelId).toBe("after-approval-model");
    expect(settled.state.interactionMode).toBe("plan");
    expect(settled.state.permissionMode).toBe("ask");
  } finally {
    await app.dispose();
  }
});

test("local slash commands queued while busy execute right after the turn finishes without extra model calls", async () => {
  const turn1 = controlledStream();
  const app = await fixture(() => turn1.response);
  try {
    await writeFile(join(app.config.workspaceRoot, "AGENTS.md"), "# Project rules\n");
    const initial = await app.connect();
    const base = `/api/sessions/${initial.session.id}`;

    await app.client().request(`${base}/requests`, { input: "run first turn", requestId: "req-local-1" });
    await waitFor(() => app.calls.length === 1);

    await app.client().request(`${base}/requests`, { input: "/cost", requestId: "req-local-cost" });
    const queuedView = await app.client().request<SessionView>(base);
    expect(queuedView.state.queuedRequests?.map(item => item.input)).toEqual(["/cost"]);

    turn1.text("first turn complete");
    turn1.end();

    await waitFor(async () => {
      const current = await app.client().request<SessionView>(base);
      return !current.state.busy && !current.state.queuedRequests?.length
        && current.state.messages.some(message => message.localResult?.kind === "cost");
    });

    expect(app.calls).toHaveLength(1);
  } finally {
    turn1.end();
    await app.dispose();
  }
});

test("failed staged model switch clears pendingSettings and preserves the error without hanging", async () => {
  const turn1 = controlledStream();
  const app = await fixture(() => turn1.response);
  try {
    const initial = await app.connect();
    const base = `/api/sessions/${initial.session.id}`;

    await app.client().request(`${base}/requests`, { input: "hold stream", requestId: "req-err-1" });
    await waitFor(() => app.calls.length === 1);

    // Stage a non-existent custom provider alongside reasoning effort; setModelId will fail on flush.
    await app.client().request(`${base}/model`, { modelId: "broken-model", providerId: "missing-provider" });
    await app.client().request(`${base}/reasoning`, { effort: "high" });

    turn1.text("done");
    turn1.end();

    await waitFor(async () => {
      const current = await app.client().request<SessionView>(base);
      return !current.state.busy && !current.state.pendingSettings && Boolean(current.state.error);
    });

    const settled = await app.client().request<SessionView>(base);
    expect(settled.modelId).toBe("offline-model");
    expect(settled.state.pendingSettings).toBeUndefined();
    expect(settled.state.error).toContain("PROVIDER_NOT_FOUND");
  } finally {
    turn1.end();
    await app.dispose();
  }
});

test("switching permission via /permission or POST /permission after cancelling a turn succeeds cleanly", async () => {
  const turn1 = controlledStream();
  const turn2 = controlledStream();
  const app = await fixture((_body, count) => count === 1 ? turn1.response : turn2.response);
  try {
    const initial = await app.connect();
    const base = `/api/sessions/${initial.session.id}`;

    await app.client().request(`${base}/requests`, { input: "long streaming turn", requestId: "req-stop-1" });
    await waitFor(() => app.calls.length === 1);
    turn1.text("partial reply");

    // Cancel the running turn and wait for it to settle cleanly.
    await app.client().request(`${base}/cancel`, { requestId: "req-stop-1" });
    turn1.end();
    await waitFor(async () => {
      const current = await app.client().request<SessionView>(base);
      return !current.state.busy && !current.requestId && current.state.canSend;
    });

    // Switch permission via slash command after stopping the turn.
    await app.client().request(`${base}/requests`, { input: "/permission full", requestId: "req-perm-slash" });
    await waitFor(async () => {
      const current = await app.client().request<SessionView>(base);
      return !current.state.busy && !current.requestId && current.state.permissionMode === "full";
    });
    const afterSlash = await app.client().request<SessionView>(base);
    expect(afterSlash.state.permissionMode).toBe("full");
    expect(afterSlash.state.error).toBeUndefined();
    expect(afterSlash.state.messages.at(-1)?.text).toContain("Permission mode switched from `ask` to `full`.");

    // Start a second turn, cancel it, and stage POST /permission while stopping.
    await app.client().request(`${base}/requests`, { input: "second streaming turn", requestId: "req-stop-2" });
    await waitFor(() => app.calls.length === 2);
    await app.client().request(`${base}/cancel`, { requestId: "req-stop-2" });
    const stagedWhileStopping = await app.client().request<SessionView>(`${base}/permission`, { mode: "auto" });
    expect(stagedWhileStopping.state.pendingSettings?.permissionMode === "auto" || stagedWhileStopping.state.permissionMode === "auto").toBe(true);
    turn2.end();

    await waitFor(async () => {
      const current = await app.client().request<SessionView>(base);
      return !current.state.busy && !current.requestId && !current.state.pendingSettings && current.state.permissionMode === "auto";
    });
    const settled = await app.client().request<SessionView>(base);
    expect(settled.state.permissionMode).toBe("auto");
    expect(settled.state.pendingSettings).toBeUndefined();
  } finally {
    turn1.end();
    turn2.end();
    await app.dispose();
  }
});

test("cancelling a turn during a side-effecting tool clears staged pendingSettings when the session becomes blocked", async () => {
  const command = process.platform === "win32"
    ? "powershell -NoProfile -Command \"Start-Sleep -Seconds 5\""
    : "sleep 5";
  const app = await fixture((_body, count) => count === 1
    ? toolResponse("run_command", { command })
    : textResponse("unused"));
  try {
    const initial = await app.connect();
    const base = `/api/sessions/${initial.session.id}`;
    await app.client().request<SessionView>(`${base}/permission`, { mode: "full" });

    await app.client().request(`${base}/requests`, { input: "run slow command", requestId: "req-slow-cmd" });
    await waitFor(async () => {
      const current = await app.client().request<SessionView>(base);
      return current.state.busy && current.state.messages.some(message => message.tool?.status === "running");
    });

    // Stage a permission change while the tool is running, then cancel the turn.
    const staged = await app.client().request<SessionView>(`${base}/permission`, { mode: "ask" });
    expect(staged.state.pendingSettings?.permissionMode).toBe("ask");

    await app.client().request(`${base}/cancel`, { requestId: "req-slow-cmd" });
    await waitFor(async () => {
      const current = await app.client().request<SessionView>(base);
      return !current.state.busy && !current.requestId;
    }, 10_000);

    const settled = await app.client().request<SessionView>(base);
    expect(settled.state.canSend).toBe(false);
    expect(settled.state.pendingSettings).toBeUndefined();
  } finally {
    await app.dispose();
  }
});

test("concurrent POST /permission while settingsSaving is active stages and applies instead of returning 409", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-concurrent-perm-"));
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot);
  const paths = await serverPaths(join(root, "sessions.db"));
  const config: AppConfig = {
    workspaceRoot,
    databasePath: paths.database,
    configDirectory: join(root, "config"),
    modelId: "offline-model",
    baseURL: "https://offline.invalid/v1",
    apiKeyEnv: "UNUSED",
    noAuth: true,
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
  };
  let releaseFirstSave!: () => void;
  let firstSaveEntered!: () => void;
  const firstSaveGate = new Promise<void>(resolve => { releaseFirstSave = resolve; });
  const firstSaveStarted = new Promise<void>(resolve => { firstSaveEntered = resolve; });
  let slowOnce = true;
  let holdingSaving = false;

  const server = await startServer({
    databasePath: paths.database,
    directory: paths.directory,
    idleMs: 60_000,
    createChat: async input => {
      const chat = await createApplication(input, {
        provider: { fetch: async () => textResponse("ok") },
      });
      const originalSetPermissionMode = chat.setPermissionMode.bind(chat);
      const listeners = new Set<(state: typeof chat.state) => void>();
      const currentState = () => holdingSaving
        ? { ...chat.state, settingsSaving: true, canSend: false }
        : chat.state;
      return {
        ...chat,
        get state() { return currentState(); },
        get modelId() { return chat.modelId; },
        get canSteer() { return chat.canSteer; },
        subscribe(listener) {
          listeners.add(listener);
          const unsub = chat.subscribe(() => listener(currentState()));
          return () => {
            listeners.delete(listener);
            unsub();
          };
        },
        async setPermissionMode(mode) {
          if (slowOnce) {
            slowOnce = false;
            holdingSaving = true;
            for (const listener of listeners) listener(currentState());
            firstSaveEntered();
            await firstSaveGate;
            holdingSaving = false;
            return originalSetPermissionMode(mode);
          }
          return originalSetPermissionMode(mode);
        },
      };
    },
  });
  const client = () => createClient(server);
  try {
    const initial = await client().request<SessionView>("/api/connect", { config });
    const base = `/api/sessions/${initial.session.id}`;

    // Wait for slow first permission save to hold settingsSaving=true, then fire second permission switch.
    const firstReq = client().request<SessionView>(`${base}/permission`, { mode: "auto" });
    await firstSaveStarted;

    const secondView = await client().request<SessionView>(`${base}/permission`, { mode: "full" });
    expect(secondView.state.settingsSaving).toBe(true);
    expect(secondView.state.pendingSettings?.permissionMode).toBe("full");

    releaseFirstSave();
    await firstReq;

    await waitFor(async () => {
      const current = await client().request<SessionView>(base);
      return !current.state.settingsSaving && !current.state.pendingSettings && current.state.permissionMode === "full";
    });
    const settled = await client().request<SessionView>(base);
    expect(settled.state.permissionMode).toBe("full");
    expect(settled.state.pendingSettings).toBeUndefined();
  } finally {
    releaseFirstSave();
    await server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});
