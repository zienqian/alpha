import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { Chat, ChatAttachment, ChatState, MemorySettingsSummary, MergeSessionWorktreeResult, ProviderCatalog, SessionManager, SessionSearchHit, SessionSummary, SessionWorktree, SessionWorktreeStatus } from "../chat/contracts";
import type { SessionView } from "./protocol";
import type { AlphaClient } from "./transport";
import type { AppConfig } from "../config";
import { ensureServer } from "./lifecycle";
import { openBrowser } from "./web";
import { createNativeClient } from "./http";

export function remoteChat(client: AlphaClient, initial: SessionView, launch = openBrowser): Chat {
  let view = initial;
  let connected = false;
  let closed = false;
  let notice: string | undefined;
  let noticeData: ChatState["notice"];
  const listeners = new Set<(state: ChatState) => void>();
  const abort = new AbortController();
  const path = `/api/sessions/${encodeURIComponent(initial.session.id)}`;
  const state = (): ChatState => ({
    ...view.state, closing: closed,
    messages: view.state.messages.map(message => !message.tool ? message : { ...message, tool: { ...message.tool,
      startedAt: message.tool.startedAt === undefined ? undefined : message.tool.startedAt - performance.timeOrigin,
      finishedAt: message.tool.finishedAt === undefined ? undefined : message.tool.finishedAt - performance.timeOrigin,
    } }),
    canSend: connected && !closed && view.state.canSend,
    canQueue: connected && !closed && Boolean(view.state.canQueue),
    canSteer: connected && !closed && Boolean(view.state.canSteer),
    activeRunStartedAt: view.state.activeRunStartedAt === undefined ? undefined : view.state.activeRunStartedAt - performance.timeOrigin,
    error: notice ?? view.state.error, notice: noticeData ?? view.state.notice,
    connection: connected ? "connected" : "reconnecting",
    ...(!connected ? { status: "Reconnecting to local server…" } : {}),
  });
  const publish = () => { for (const listener of listeners) listener(state()); };
  const report = (error: unknown) => { notice = error instanceof Error ? error.message : "SERVER_UNAVAILABLE"; noticeData = { code: notice }; publish(); };
  const adopt = (next: SessionView) => {
    if (next.instanceId !== view.instanceId || next.sequence >= view.sequence) view = next;
    publish();
  };
  const action = async <T>(suffix: string, body: unknown, method?: "GET" | "POST" | "PATCH" | "DELETE") => {
    if (!connected || closed) throw new Error("SERVER_DISCONNECTED");
    notice = undefined; noticeData = undefined;
    const url = suffix ? `${path}/${suffix}` : path;
    return client.request<T>(url, body, AbortSignal.timeout(15000), method);
  };
  void client.subscribe<SessionView>(`${path}/events`, next => {
    view = next; connected = true; publish();
  }, abort.signal, online => { if (connected !== online) { connected = online; publish(); } });
  return {
    get state() { return state(); },
    get canSteer() { return Boolean(state().canSteer); },
    get modelId() { return view.modelId; },
    get workspaceRoot() { return view.session.workspaceRoot; },
    get sessionId() { return view.session.id; },
    get worktree() { return view.session.worktree; },
    get skills() { return view.skills; },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async send(input, requestId = randomUUID(), attachments) {
      if (closed) return;
      try {
        if (input.trim() === "/web" && !attachments?.length) {
          const result = await client.request<{ url: string }>("/api/web", { sessionId: view.session.id });
          try { await launch(result.url); }
          catch { notice = `Open this URL in your browser: ${result.url}`; noticeData = { code: "OPEN_BROWSER", params: { url: result.url } }; publish(); }
          return;
        }
        await action("requests", {
          requestId,
          input,
          ...(attachments?.length ? { attachmentIds: attachments.map(item => item.id) } : {}),
        });
      } catch (error) { report(error); }
    },
    async uploadFiles(paths) {
      if (closed || !paths.length) return [];
      const form = new FormData();
      for (const filePath of paths) {
        const file = Bun.file(filePath);
        if (!await file.exists()) throw new Error("UPLOAD_FILE_NOT_FOUND");
        const bytes = await file.arrayBuffer();
        form.append("files", new File([bytes], basename(filePath), { type: file.type || "application/octet-stream" }));
      }
      const result = await client.upload<{ attachments: ChatAttachment[] }>(`${path}/uploads`, form, AbortSignal.timeout(30000));
      return result.attachments;
    },
    async steer(input, attachments) {
      if (closed) return false;
      try {
        const requestId = randomUUID();
        await action("requests", {
          requestId,
          input,
          ...(attachments?.length ? { attachmentIds: attachments.map(item => item.id) } : {}),
        });
        const next = await action<SessionView>("queue", { requestId, action: "steer" });
        adopt(next);
        return true;
      } catch (error) { report(error); return false; }
    },
    async cancelQueued(requestId) {
      if (closed) return false;
      try {
        await action("cancel", { requestId, queuedOnly: true });
        return true;
      } catch (error) { report(error); return false; }
    },
    async steerQueued(requestId) {
      if (closed) return false;
      try {
        const next = await action<SessionView>("queue", { requestId, action: "steer" });
        adopt(next);
        return true;
      } catch (error) { report(error); return false; }
    },
    async editQueued(requestId, input, expectedInput) {
      if (closed) return false;
      try {
        const next = await action<SessionView>("queue", { requestId, action: "edit", input, expectedInput });
        adopt(next);
        return true;
      } catch (error) { report(error); return false; }
    },
    cancel() { void action("cancel", { requestId: view.requestId }).catch(report); },
    answerApproval(allow, options) {
      void action("approval", {
        requestId: view.requestId,
        approvalId: view.approvalId,
        allow,
        ...(options?.scope ? { scope: options.scope } : {}),
        ...(options?.rule ? { rule: options.rule } : {}),
      }).catch(report);
    },
    async setPermissionMode(mode) {
      try {
        const next = await action<SessionView>("permission", { mode });
        adopt(next);
        return true;
      }
      catch (error) { report(error); return false; }
    },
    async setInteractionMode(mode) {
      try {
        const next = await action<SessionView>("interaction-mode", { mode });
        adopt(next);
        return true;
      }
      catch (error) { report(error); return false; }
    },
    async setReasoningEffort(effort) {
      try {
        const next = await action<SessionView>("reasoning", { effort });
        adopt(next);
        return true;
      }
      catch (error) { report(error); return false; }
    },
    async setModelId(modelId, providerId) {
      try {
        const next = await action<SessionView>("model", {
          modelId,
          ...(providerId !== undefined ? { providerId } : {}),
        });
        adopt(next);
        return true;
      }
      catch (error) { report(error); return false; }
    },
    async setTitle(title) {
      const result = await action<{ session: SessionSummary }>("", { title }, "PATCH");
      view = {
        ...view,
        session: { ...view.session, title: result.session.title, titleStatus: result.session.titleStatus, updatedAt: result.session.updatedAt },
        state: { ...view.state, sessionTitle: result.session.title, titleStatus: result.session.titleStatus },
      };
      publish();
    },
    async close() { if (closed) return; closed = true; abort.abort(); listeners.clear(); },
  };
}

export function createSessionManager(client: AlphaClient, projectId: string, workspaceRoot: string, launch = openBrowser): SessionManager {
  return {
    projectId,
    workspaceRoot,
    async listSessions() {
      const result = await client.request<{ sessions: SessionSummary[] }>("/api/sessions", undefined, AbortSignal.timeout(15000));
      return result.sessions;
    },
    async searchSessions(query) {
      const result = await client.request<{ results: SessionSearchHit[] }>(`/api/sessions/search?q=${encodeURIComponent(query)}`, undefined, AbortSignal.timeout(15000));
      return result.results;
    },
    async createSession(options) {
      const view = await client.request<SessionView>("/api/sessions", {
        projectId,
        ...(options?.worktree !== undefined ? { worktree: options.worktree } : {}),
      }, AbortSignal.timeout(30000));
      return remoteChat(client, view, launch);
    },
    async openSession(sessionId) {
      const view = await client.request<SessionView>(`/api/sessions/${encodeURIComponent(sessionId)}`, undefined, AbortSignal.timeout(30000));
      return remoteChat(client, view, launch);
    },
    async deleteSession(sessionId) {
      await client.request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}`, undefined, AbortSignal.timeout(15000), "DELETE");
    },
    async getSessionWorktree(sessionId) {
      return client.request<{ readonly worktree: SessionWorktree; readonly status: SessionWorktreeStatus }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/worktree`,
        undefined,
        AbortSignal.timeout(15000),
      );
    },
    async mergeSessionWorktree(sessionId, options) {
      return client.request<{ readonly worktree: SessionWorktree; readonly status: SessionWorktreeStatus; readonly result: MergeSessionWorktreeResult }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/worktree/merge`,
        options ?? {},
        AbortSignal.timeout(30000),
      );
    },
    async cleanupSessionWorktree(sessionId, options) {
      return client.request<{ readonly worktree: SessionWorktree; readonly status: SessionWorktreeStatus }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/worktree/cleanup`,
        options ?? {},
        AbortSignal.timeout(30000),
      );
    },
    async forkSession(sessionId, options) {
      const view = await client.request<SessionView>(
        `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
        options ?? {},
        AbortSignal.timeout(30000),
      );
      return remoteChat(client, view, launch);
    },
    async getSessionCheckpoints(sessionId, options) {
      const params = new URLSearchParams();
      if (options?.beforeUserMessageId) params.set("beforeUserMessageId", options.beforeUserMessageId);
      if (options?.turnIndex !== undefined) params.set("turnIndex", String(options.turnIndex));
      const query = params.toString();
      return client.request(
        `/api/sessions/${encodeURIComponent(sessionId)}/checkpoints${query ? `?${query}` : ""}`,
        undefined,
        AbortSignal.timeout(15000),
      );
    },
    async rewindSession(sessionId, options) {
      const result = await client.request<{
        view: SessionView;
        rewoundPrompt: string;
        mode?: "conversation" | "code" | "both";
        fileRestore?: {
          readonly restored: readonly string[];
          readonly deleted: readonly string[];
          readonly unchanged: readonly string[];
          readonly skipped: readonly { readonly path: string; readonly reason: string }[];
        };
      }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/rewind`,
        options,
        AbortSignal.timeout(30000),
      );
      return {
        chat: remoteChat(client, result.view, launch),
        rewoundPrompt: result.rewoundPrompt,
        ...(result.mode ? { mode: result.mode } : {}),
        ...(result.fileRestore ? { fileRestore: result.fileRestore } : {}),
      };
    },
    async getMemorySettings() {
      return client.request<MemorySettingsSummary>("/api/settings/memory", undefined, AbortSignal.timeout(15000));
    },
    async updateMemorySettings(patch) {
      return client.request<MemorySettingsSummary>("/api/settings/memory", patch, AbortSignal.timeout(15000), "PATCH");
    },
    async getProviderCatalog() {
      return client.request<ProviderCatalog>("/api/settings/providers", undefined, AbortSignal.timeout(15000));
    },
    async saveCustomProvider(input) {
      return client.request<ProviderCatalog>("/api/settings/providers", input, AbortSignal.timeout(15000));
    },
    async deleteCustomProvider(providerId) {
      return client.request<ProviderCatalog>(`/api/settings/providers/${encodeURIComponent(providerId)}`, undefined, AbortSignal.timeout(15000), "DELETE");
    },
    async addProviderModel(providerId, model) {
      return client.request<ProviderCatalog>(`/api/settings/providers/${encodeURIComponent(providerId)}/models`, model, AbortSignal.timeout(15000));
    },
    async removeProviderModel(providerId, modelId) {
      return client.request<ProviderCatalog>(
        `/api/settings/providers/${encodeURIComponent(providerId)}/models/${encodeURIComponent(modelId)}`,
        undefined,
        AbortSignal.timeout(15000),
        "DELETE",
      );
    },
    async setDefaultModel(modelId, providerId) {
      return client.request<ProviderCatalog>("/api/settings/default-model", {
        modelId,
        ...(providerId ? { providerId } : {}),
      }, AbortSignal.timeout(15000));
    },
    async discoverProviderModels(input) {
      const result = await client.request<{ models: readonly string[] }>("/api/settings/providers/discover", input, AbortSignal.timeout(15000));
      return result.models;
    },
    async getMagpieStatus() {
      return client.request("/api/settings/magpie/status", undefined, AbortSignal.timeout(10000));
    },
    async startMagpieInstall() {
      return client.request("/api/settings/magpie/install", {}, AbortSignal.timeout(10000));
    },
    async getMagpieInstallStatus() {
      return client.request("/api/settings/magpie/install/status", undefined, AbortSignal.timeout(10000));
    },
    async cancelMagpieInstall() {
      return client.request("/api/settings/magpie/install/cancel", {}, AbortSignal.timeout(10000));
    },
    async startMagpieGateway() {
      return client.request("/api/settings/magpie/start", {}, AbortSignal.timeout(15000));
    },
    async getMagpieOverview() {
      return client.request("/api/settings/magpie/overview", undefined, AbortSignal.timeout(15000));
    },
    async connectMagpie(input = {}) {
      return client.request("/api/settings/magpie/connect", input, AbortSignal.timeout(15000));
    },
    async dismissOnboarding() {
      return client.request("/api/settings/onboarding/dismiss", {}, AbortSignal.timeout(10000));
    },
  };
}

export async function connectWorkspace(
  config: AppConfig,
  options?: { readonly worktree?: boolean | { readonly name?: string } },
): Promise<{ chat: Chat; manager: SessionManager }> {
  const descriptor = await ensureServer(config.databasePath);
  const client = createNativeClient(descriptor);
  const serverConfig = { ...config };
  delete serverConfig.language;
  const view = await client.request<SessionView>("/api/connect", {
    config: { ...serverConfig, databasePath: descriptor.databasePath },
    credential: config.noAuth ? undefined : process.env[config.apiKeyEnv],
    ...(options?.worktree !== undefined ? { worktree: options.worktree } : {}),
  }, AbortSignal.timeout(30000));
  return {
    chat: remoteChat(client, view),
    manager: createSessionManager(client, view.session.projectId, view.session.worktree?.repoRoot ?? view.session.workspaceRoot),
  };
}

export async function connectApplication(config: AppConfig): Promise<Chat> {
  return (await connectWorkspace(config)).chat;
}
