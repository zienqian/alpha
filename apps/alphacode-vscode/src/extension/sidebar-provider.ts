import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as vscode from "vscode";
import type {
  BootstrapPayload,
  ForkSessionOptions,
  HostToWebviewMessage,
  InteractionMode,
  PermissionMode,
  PrefillPromptPayload,
  ProjectInfo,
  ProviderCatalog,
  QueueAction,
  ReasoningEffort,
  RequestReceipt,
  RewindSessionOptions,
  RewindSessionResult,
  RpcMethod,
  SessionInfo,
  SessionSearchResult,
  SessionView,
  SnippetAttachment,
  WebviewToHostMessage,
} from "../shared/protocol";
import { IdeContextTracker } from "./ide-context";
import { AlphaCodeServerBridge, ServerApiError } from "./server-bridge";
import { buildDevHtml, buildFallbackHtml, buildProductionHtml, resolveSidebarTarget } from "./webview-html";

const RENDERER_READY_TIMEOUT_MS = 30_000;

interface SurfaceState {
  readonly kind: "sidebar" | "panel";
  readonly webview: vscode.Webview;
  readonly disposables: vscode.Disposable[];
  ready: boolean;
  pendingMessages: HostToWebviewMessage[];
  readyTimer?: ReturnType<typeof setTimeout>;
  sessionAbort?: AbortController;
  subscribedSessionId: string | null;
  initialSessionId?: string | null;
}

function encodeSessionPath(id: string): string {
  return `/api/sessions/${encodeURIComponent(id)}`;
}

export class AlphaCodeSidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly surfaces = new Map<vscode.Webview, SurfaceState>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly pendingStartupActions: HostToWebviewMessage[] = [];
  private indexAbort?: AbortController;
  private cachedHtmlTemplate?: string;
  private primarySidebarWebview?: vscode.Webview;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly serverBridge: AlphaCodeServerBridge,
    private readonly ideContext: IdeContextTracker,
  ) {
    this.disposables.push(
      this.ideContext.onDidChange(context => {
        this.broadcast({ type: "ide:context", context });
      }),
    );
  }

  async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
    this.primarySidebarWebview = webviewView.webview;
    await this.mountWebview(webviewView.webview, "sidebar", undefined, listener => webviewView.onDidDispose(listener));
  }

  async openEditorPanel(initialSessionId?: string | null): Promise<void> {
    const webviewRoot = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");
    const panel = vscode.window.createWebviewPanel(
      "alphacode.chatPanel",
      "AlphaCode",
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        enableCommandUris: false,
        retainContextWhenHidden: true,
        localResourceRoots: [webviewRoot],
      },
    );
    panel.iconPath = {
      light: vscode.Uri.joinPath(this.extensionUri, "resources", "alphacode-light.svg"),
      dark: vscode.Uri.joinPath(this.extensionUri, "resources", "alphacode-dark.svg"),
    };
    await this.mountWebview(panel.webview, "panel", initialSessionId, listener => panel.onDidDispose(listener));
  }

  async focusSidebar(): Promise<void> {
    const target = resolveSidebarTarget(vscode.version, vscode.env.appName);
    try {
      await vscode.commands.executeCommand(`workbench.view.extension.${target.containerId}`);
      await vscode.commands.executeCommand(`${target.viewId}.focus`);
    } catch {
      await vscode.commands.executeCommand("workbench.view.extension.alphacodeViewContainer");
    }
  }

  async triggerNewChat(): Promise<void> {
    await this.focusSidebar();
    const target = this.getActiveWebview();
    if (target) {
      this.sendToSurface(target, { type: "ide:newChat" });
    } else {
      this.pendingStartupActions.push({ type: "ide:newChat" });
    }
  }

  async sendSnippetToChat(snippet: SnippetAttachment): Promise<void> {
    await this.focusSidebar();
    const target = this.getActiveWebview();
    if (target) {
      this.sendToSurface(target, { type: "ide:addSnippet", snippet });
    } else {
      this.pendingStartupActions.push({ type: "ide:addSnippet", snippet });
    }
  }

  async sendPromptToChat(payload: PrefillPromptPayload): Promise<void> {
    await this.focusSidebar();
    const target = this.getActiveWebview();
    if (target) {
      this.sendToSurface(target, { type: "ide:prefillPrompt", payload });
    } else {
      this.pendingStartupActions.push({ type: "ide:prefillPrompt", payload });
    }
  }

  async reconnectServer(): Promise<void> {
    this.serverBridge.reset();
    this.restartGlobalIndexStream();
    this.broadcast({ type: "server:status", status: "connecting" });
    try {
      await this.serverBridge.connect();
      const workspaceRoot = this.ideContext.getState().workspaceRoot;
      const workspaceProject = workspaceRoot
        ? await this.serverBridge.ensureWorkspaceProject(workspaceRoot).catch(() => undefined)
        : undefined;
      this.broadcast({ type: "server:status", status: "connected", workspaceProject });
      this.broadcast({ type: "sessions:invalidated", sequence: Date.now() });
    } catch (error) {
      this.broadcast({
        type: "server:status",
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private getActiveWebview(): vscode.Webview | undefined {
    if (this.primarySidebarWebview && this.surfaces.has(this.primarySidebarWebview)) {
      return this.primarySidebarWebview;
    }
    return this.surfaces.keys().next().value;
  }

  private async mountWebview(
    webview: vscode.Webview,
    kind: "sidebar" | "panel",
    initialSessionId: string | null | undefined,
    onDidDispose: (listener: () => void) => vscode.Disposable,
  ): Promise<void> {
    const webviewRoot = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");
    webview.options = {
      enableScripts: true,
      enableCommandUris: false,
      localResourceRoots: [webviewRoot],
    };

    const state: SurfaceState = {
      kind,
      webview,
      disposables: [],
      ready: false,
      pendingMessages: [],
      subscribedSessionId: null,
      initialSessionId,
    };
    this.surfaces.set(webview, state);

    state.readyTimer = setTimeout(() => {
      if (!state.ready && this.surfaces.has(webview)) {
        webview.html = buildFallbackHtml(
          "AlphaCode UI could not start",
          "The webview did not finish initializing within 30 seconds. Run `bun run --cwd apps/alphacode-vscode build` and reload the window.",
        );
      }
    }, RENDERER_READY_TIMEOUT_MS);

    state.disposables.push(
      webview.onDidReceiveMessage((raw: unknown) => {
        void this.handleWebviewMessage(state, raw as WebviewToHostMessage);
      }),
      onDidDispose(() => {
        this.disposeSurface(webview);
      }),
    );

    webview.html = await this.getWebviewHtml(webview);
    this.ensureGlobalIndexStream();
  }

  private disposeSurface(webview: vscode.Webview): void {
    const state = this.surfaces.get(webview);
    if (!state) return;
    if (state.readyTimer) clearTimeout(state.readyTimer);
    state.sessionAbort?.abort();
    for (const item of state.disposables) item.dispose();
    this.surfaces.delete(webview);
    if (this.primarySidebarWebview === webview) {
      this.primarySidebarWebview = undefined;
    }
    if (this.surfaces.size === 0) {
      this.indexAbort?.abort();
      this.indexAbort = undefined;
    }
  }

  private async getWebviewHtml(webview: vscode.Webview): Promise<string> {
    const devUrl = process.env.ALPHACODE_VSCODE_WEBVIEW_DEV_URL?.trim();
    if (devUrl) {
      return buildDevHtml(devUrl, webview.cspSource);
    }

    const webviewDir = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");
    try {
      if (!this.cachedHtmlTemplate) {
        this.cachedHtmlTemplate = await readFile(join(webviewDir.fsPath, "index.html"), "utf8");
      }
      const baseUri = webview.asWebviewUri(webviewDir).toString();
      return buildProductionHtml(this.cachedHtmlTemplate, baseUri, webview.cspSource);
    } catch {
      return buildFallbackHtml(
        "AlphaCode webview bundle missing",
        "Run `bun run --cwd apps/alphacode-vscode build` to generate dist/webview before launching the extension.",
      );
    }
  }

  private sendToSurface(webview: vscode.Webview, message: HostToWebviewMessage): void {
    const state = this.surfaces.get(webview);
    if (!state) return;
    if (!state.ready) {
      state.pendingMessages.push(message);
      return;
    }
    void webview.postMessage(message);
  }

  private broadcast(message: HostToWebviewMessage): void {
    for (const webview of this.surfaces.keys()) {
      this.sendToSurface(webview, message);
    }
  }

  private ensureGlobalIndexStream(): void {
    if (this.indexAbort && !this.indexAbort.signal.aborted) return;
    this.restartGlobalIndexStream();
  }

  private restartGlobalIndexStream(): void {
    this.indexAbort?.abort();
    if (this.surfaces.size === 0) return;
    const controller = new AbortController();
    this.indexAbort = controller;
    this.serverBridge.subscribeSse<{ instanceId: string; sequence: number }>(
      "/api/events",
      event => {
        this.broadcast({ type: "sessions:invalidated", sequence: event.sequence });
      },
      status => {
        if (status === "connected") {
          this.broadcast({ type: "server:status", status: "connected" });
        } else if (status === "reconnecting") {
          this.broadcast({ type: "server:status", status: "connecting" });
        }
      },
      controller.signal,
    );
  }

  private subscribeSurfaceSession(state: SurfaceState, sessionId: string | null): void {
    if (state.subscribedSessionId === sessionId && state.sessionAbort && !state.sessionAbort.signal.aborted) {
      return;
    }
    state.sessionAbort?.abort();
    state.sessionAbort = undefined;
    state.subscribedSessionId = sessionId;
    if (!sessionId) return;

    const controller = new AbortController();
    state.sessionAbort = controller;
    this.serverBridge.subscribeSse<SessionView>(
      `${encodeSessionPath(sessionId)}/events`,
      view => {
        this.sendToSurface(state.webview, { type: "session:snapshot", sessionId, view });
      },
      status => {
        this.sendToSurface(state.webview, { type: "session:streamStatus", sessionId, status });
      },
      controller.signal,
    );
  }

  private async handleWebviewMessage(state: SurfaceState, message: WebviewToHostMessage): Promise<void> {
    if (!message || typeof message !== "object" || typeof message.type !== "string") return;

    switch (message.type) {
      case "webview:ready": {
        state.ready = true;
        if (state.readyTimer) {
          clearTimeout(state.readyTimer);
          state.readyTimer = undefined;
        }
        const queued = state.pendingMessages.splice(0, state.pendingMessages.length);
        for (const item of queued) {
          void state.webview.postMessage(item);
        }
        if (state.kind === "sidebar" && this.pendingStartupActions.length > 0) {
          const startupActions = this.pendingStartupActions.splice(0, this.pendingStartupActions.length);
          for (const action of startupActions) {
            void state.webview.postMessage(action);
          }
        }
        this.sendToSurface(state.webview, { type: "ide:context", context: this.ideContext.getState() });
        break;
      }

      case "session:subscribe": {
        this.subscribeSurfaceSession(state, message.sessionId);
        break;
      }

      case "ide:openFile": {
        try {
          await this.ideContext.openFile(message.path, message.line);
        } catch (error) {
          void vscode.window.showWarningMessage(
            `AlphaCode could not open file "${message.path}": ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        break;
      }

      case "ide:openDiff": {
        try {
          await this.ideContext.openDiff(message.path);
        } catch (error) {
          void vscode.window.showWarningMessage(
            `AlphaCode could not open diff for "${message.path}": ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        break;
      }

      case "ide:openExternal": {
        if (/^https?:\/\//i.test(message.url)) {
          await vscode.env.openExternal(vscode.Uri.parse(message.url));
        }
        break;
      }

      case "ide:openInEditorTab": {
        await this.openEditorPanel(message.sessionId);
        break;
      }

      case "ide:copyText": {
        await vscode.env.clipboard.writeText(message.text);
        break;
      }

      case "server:reconnect": {
        await this.reconnectServer();
        break;
      }

      case "rpc:request": {
        await this.handleRpc(state, message.id, message.method, message.params ?? {});
        break;
      }
    }
  }

  private async handleRpc(
    state: SurfaceState,
    id: string,
    method: RpcMethod,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      const data = await this.dispatchRpc(state, method, params);
      this.sendToSurface(state.webview, { type: "rpc:response", id, ok: true, data });
    } catch (error) {
      const code = error instanceof ServerApiError ? error.code : "INTERNAL_ERROR";
      const message = error instanceof Error ? error.message : String(error);
      this.sendToSurface(state.webview, { type: "rpc:response", id, ok: false, code, message });
    }
  }

  private async dispatchRpc(
    state: SurfaceState,
    method: RpcMethod,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case "bootstrap": {
        const ideContext = this.ideContext.getState();
        try {
          await this.serverBridge.connect();
          const workspaceProject = ideContext.workspaceRoot
            ? await this.serverBridge.ensureWorkspaceProject(ideContext.workspaceRoot).catch(() => undefined)
            : undefined;
          const [{ projects }, { sessions }, providers] = await Promise.all([
            this.serverBridge.requestJson<{ projects: ProjectInfo[] }>("/api/projects", "GET"),
            this.serverBridge.requestJson<{ sessions: SessionInfo[] }>("/api/sessions", "GET"),
            this.serverBridge.requestJson<ProviderCatalog>("/api/settings/providers", "GET").catch(() => undefined),
          ]);
          this.ensureGlobalIndexStream();
          const payload: BootstrapPayload = {
            serverStatus: "connected",
            workspaceRoot: ideContext.workspaceRoot,
            workspaceName: ideContext.workspaceName,
            workspaceProject,
            projects,
            sessions,
            providers,
            ideContext,
            initialSessionId: state.initialSessionId ?? undefined,
            surface: state.kind,
          };
          return payload;
        } catch (error) {
          const payload: BootstrapPayload = {
            serverStatus: "error",
            serverError: error instanceof Error ? error.message : String(error),
            workspaceRoot: ideContext.workspaceRoot,
            workspaceName: ideContext.workspaceName,
            projects: [],
            sessions: [],
            ideContext,
            initialSessionId: state.initialSessionId ?? undefined,
            surface: state.kind,
          };
          return payload;
        }
      }

      case "listProjects": {
        const result = await this.serverBridge.requestJson<{ projects: ProjectInfo[] }>("/api/projects", "GET");
        return result.projects;
      }

      case "listSessions": {
        const result = await this.serverBridge.requestJson<{ sessions: SessionInfo[] }>("/api/sessions", "GET");
        return result.sessions;
      }

      case "searchSessions": {
        const query = typeof params.query === "string" ? params.query : "";
        const result = await this.serverBridge.requestJson<{ results: SessionSearchResult[] }>(
          `/api/sessions/search?q=${encodeURIComponent(query)}`,
          "GET",
        );
        return result.results;
      }

      case "createSession": {
        const projectId = typeof params.projectId === "string" && params.projectId ? params.projectId : undefined;
        return await this.serverBridge.requestJson<SessionView>(
          "/api/sessions",
          "POST",
          projectId ? { projectId } : {},
        );
      }

      case "getSession": {
        const sessionId = String(params.sessionId ?? "");
        return await this.serverBridge.requestJson<SessionView>(encodeSessionPath(sessionId), "GET");
      }

      case "renameSession": {
        const sessionId = String(params.sessionId ?? "");
        const title = String(params.title ?? "");
        return await this.serverBridge.requestJson<{ session: SessionInfo }>(
          encodeSessionPath(sessionId),
          "PATCH",
          { title },
        );
      }

      case "deleteSession": {
        const sessionId = String(params.sessionId ?? "");
        return await this.serverBridge.requestJson<{ ok: true }>(encodeSessionPath(sessionId), "DELETE");
      }

      case "forkSession": {
        const sessionId = String(params.sessionId ?? "");
        const options = (params.options ?? {}) as ForkSessionOptions;
        return await this.serverBridge.requestJson<SessionView>(
          `${encodeSessionPath(sessionId)}/fork`,
          "POST",
          options,
        );
      }

      case "rewindSession": {
        const sessionId = String(params.sessionId ?? "");
        const options = (params.options ?? {}) as RewindSessionOptions;
        return await this.serverBridge.requestJson<RewindSessionResult>(
          `${encodeSessionPath(sessionId)}/rewind`,
          "POST",
          options,
        );
      }

      case "sendMessage": {
        const sessionId = String(params.sessionId ?? "");
        const requestId = String(params.requestId ?? "");
        const input = String(params.input ?? "");
        return await this.serverBridge.requestJson<RequestReceipt>(
          `${encodeSessionPath(sessionId)}/requests`,
          "POST",
          { requestId, input },
        );
      }

      case "cancelRequest": {
        const sessionId = String(params.sessionId ?? "");
        const requestId = String(params.requestId ?? "");
        const queuedOnly = Boolean(params.queuedOnly);
        return await this.serverBridge.requestJson(
          `${encodeSessionPath(sessionId)}/cancel`,
          "POST",
          { requestId, ...(queuedOnly ? { queuedOnly: true } : {}) },
        );
      }

      case "updateQueue": {
        const sessionId = String(params.sessionId ?? "");
        const action = params.action as QueueAction;
        return await this.serverBridge.requestJson<SessionView>(
          `${encodeSessionPath(sessionId)}/queue`,
          "POST",
          action,
        );
      }

      case "answerApproval": {
        const sessionId = String(params.sessionId ?? "");
        const requestId = String(params.requestId ?? "");
        const approvalId = String(params.approvalId ?? "");
        const allow = Boolean(params.allow);
        return await this.serverBridge.requestJson(
          `${encodeSessionPath(sessionId)}/approval`,
          "POST",
          { requestId, approvalId, allow },
        );
      }

      case "setPermissionMode": {
        const sessionId = String(params.sessionId ?? "");
        const mode = params.mode as PermissionMode;
        return await this.serverBridge.requestJson<SessionView>(
          `${encodeSessionPath(sessionId)}/permission`,
          "POST",
          { mode },
        );
      }

      case "setInteractionMode": {
        const sessionId = String(params.sessionId ?? "");
        const mode = params.mode as InteractionMode;
        return await this.serverBridge.requestJson<SessionView>(
          `${encodeSessionPath(sessionId)}/interaction-mode`,
          "POST",
          { mode },
        );
      }

      case "setModel": {
        const sessionId = String(params.sessionId ?? "");
        const modelId = String(params.modelId ?? "");
        const providerId = typeof params.providerId === "string" ? params.providerId : undefined;
        return await this.serverBridge.requestJson<SessionView>(
          `${encodeSessionPath(sessionId)}/model`,
          "POST",
          { modelId, ...(providerId !== undefined ? { providerId } : {}) },
        );
      }

      case "setReasoningEffort": {
        const sessionId = String(params.sessionId ?? "");
        const effort = params.effort as ReasoningEffort;
        return await this.serverBridge.requestJson<SessionView>(
          `${encodeSessionPath(sessionId)}/reasoning`,
          "POST",
          { effort },
        );
      }

      case "getProviders": {
        return await this.serverBridge.requestJson<ProviderCatalog>("/api/settings/providers", "GET");
      }
    }
  }

  dispose(): void {
    this.indexAbort?.abort();
    this.indexAbort = undefined;
    for (const webview of [...this.surfaces.keys()]) {
      this.disposeSurface(webview);
    }
    for (const item of this.disposables) item.dispose();
  }
}
