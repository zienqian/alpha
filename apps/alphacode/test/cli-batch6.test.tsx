import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TextareaRenderable } from "@opentui/core";
import type {
  Chat,
  ChatState,
  ProviderCatalog,
  SaveCustomProviderInput,
  SessionManager,
} from "@alpha/alphacode-app-server/contracts";
import { loadCliContext } from "../src/config";
import { runDoctor } from "../src/doctor";
import { App } from "../src/ui/app";
import { waitFor } from "./helpers";
import { testRender } from "./render";

test("loadCliContext resolves default custom provider from config.yaml and respects CLI overrides", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-provider-cfg-"));
  try {
    await writeFile(join(dir, "config.yaml"), [
      "model:",
      "  id: deepseek-chat",
      "  provider: deepseek",
      "providers:",
      "  deepseek:",
      "    name: DeepSeek",
      "    adapter: openai-completions",
      "    baseURL: https://api.deepseek.com/v1",
      "    apiKey:",
      "      stored: true",
      "    models:",
      "      - id: deepseek-chat",
      "        contextWindow: 128000",
    ].join("\n"), "utf8");

    const ctx = await loadCliContext({ ALPHACODE_HOME: dir }, [], dir);
    expect(ctx.config.modelId).toBe("deepseek-chat");
    expect(ctx.config.providerId).toBe("deepseek");
    expect(ctx.config.adapter).toBe("openai-completions");
    expect(ctx.config.baseURL).toBe("https://api.deepseek.com/v1");
    expect(ctx.config.noAuth).toBe(false);

    // Explicit --base-url overrides default custom provider
    const overridden = await loadCliContext({ ALPHACODE_HOME: dir }, ["--base-url", "http://127.0.0.1:9999/v1"], dir);
    expect(overridden.config.providerId).toBeUndefined();
    expect(overridden.config.baseURL).toBe("http://127.0.0.1:9999/v1");

    // Doctor reports missing stored key cleanly when auth.json is absent
    const missingAuthReport = await runDoctor({ env: { ALPHACODE_HOME: dir }, args: ["doctor"], cwd: dir });
    expect(missingAuthReport.ok).toBe(false);
    expect(missingAuthReport.checks.find(c => c.id === "model")?.detail).toBe("deepseek/deepseek-chat");
    expect(missingAuthReport.checks.find(c => c.id === "auth")?.status).toBe("error");
    expect(missingAuthReport.checks.find(c => c.id === "auth")?.detail).toContain("auth.json");

    // Once auth.json has the stored key, doctor passes without needing any env var
    await writeFile(join(dir, "auth.json"), JSON.stringify({
      deepseek: { apiKey: "sk-stored-9999", updatedAt: new Date().toISOString() },
    }), "utf8");
    const healthyReport = await runDoctor({ env: { ALPHACODE_HOME: dir }, args: ["doctor"], cwd: dir });
    expect(healthyReport.ok).toBe(true);
    expect(healthyReport.checks.find(c => c.id === "auth")?.status).toBe("ok");
    expect(healthyReport.checks.find(c => c.id === "auth")?.detail).toContain("sk-s…9999");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OpenCode-style /models and /providers interactive panel connects provider, masks API key, discovers models, and hot-switches", async () => {
  let modelId = "gpt-5.4";
  let providerId: string | undefined;
  let state: ChatState = {
    sessionTitle: "Providers Test",
    messages: [],
    busy: false,
    closing: false,
    canSend: true,
    status: "Ready",
    phase: "idle",
    permissionMode: "ask",
    settingsSaving: false,
    connection: "connected",
  };
  const listeners = new Set<(next: ChatState) => void>();
  const emit = () => { for (const listener of listeners) listener(state); };

  const chat: Chat = {
    get state() { return state; },
    get modelId() { return modelId; },
    workspaceRoot: "/workspace/alpha",
    sessionId: "b6-session",
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async send() { /* No-op. */ },
    cancel() { /* No-op. */ },
    answerApproval() { /* No-op. */ },
    async setPermissionMode(mode) { state = { ...state, permissionMode: mode }; emit(); return true; },
    async setModelId(nextModel, nextProvider) {
      modelId = nextModel;
      providerId = nextProvider === undefined ? providerId : (nextProvider || undefined);
      state = { ...state, providerId };
      emit();
      return true;
    },
    async close() { /* No-op. */ },
  };

  let catalog: ProviderCatalog = {
    defaultModelId: "gpt-5.4",
    presetModels: [{ id: "gpt-5.4", label: "Default Flagship" }],
    providers: [],
  };
  const savedInputs: SaveCustomProviderInput[] = [];
  const defaultCalls: Array<{ modelId: string; providerId?: string }> = [];
  const deletedProviders: string[] = [];

  const manager: SessionManager = {
    projectId: "p1",
    workspaceRoot: "/workspace/alpha",
    async listSessions() { return []; },
    async searchSessions() { return []; },
    async createSession() { return chat; },
    async openSession() { return chat; },
    async deleteSession() { /* No-op. */ },
    async getProviderCatalog() { return catalog; },
    async saveCustomProvider(input) {
      savedInputs.push(input);
      const masked = input.apiKey ? `${input.apiKey.slice(0, 4)}••••${input.apiKey.slice(-4)}` : undefined;
      const existing = catalog.providers.filter(item => item.id !== input.id);
      catalog = {
        ...catalog,
        ...(input.setDefaultModelId ? { defaultModelId: input.setDefaultModelId, defaultProviderId: input.id } : {}),
        providers: [
          ...existing,
          {
            id: input.id,
            name: input.name || input.id,
            adapter: input.adapter,
            baseURL: input.baseURL,
            authKind: input.authKind,
            ...(input.apiKeyEnv ? { apiKeyEnv: input.apiKeyEnv } : {}),
            authConfigured: true,
            ...(masked ? { maskedKey: masked } : {}),
            models: input.models ?? [],
          },
        ],
      };
      return catalog;
    },
    async deleteCustomProvider(id) {
      deletedProviders.push(id);
      catalog = { ...catalog, providers: catalog.providers.filter(item => item.id !== id) };
      return catalog;
    },
    async addProviderModel(targetProviderId, model) {
      catalog = {
        ...catalog,
        providers: catalog.providers.map(item => item.id === targetProviderId
          ? { ...item, models: [...item.models.filter(m => m.id !== model.id), model] }
          : item),
      };
      return catalog;
    },
    async removeProviderModel(targetProviderId, targetModelId) {
      catalog = {
        ...catalog,
        providers: catalog.providers.map(item => item.id === targetProviderId
          ? { ...item, models: item.models.filter(m => m.id !== targetModelId) }
          : item),
      };
      return catalog;
    },
    async setDefaultModel(nextModelId, nextProviderId) {
      defaultCalls.push({ modelId: nextModelId, providerId: nextProviderId });
      catalog = { ...catalog, defaultModelId: nextModelId, defaultProviderId: nextProviderId };
      return catalog;
    },
    async discoverProviderModels() {
      return ["deepseek-chat", "deepseek-reasoner"];
    },
  };

  const ui = await testRender(<App chat={chat} manager={manager} onExit={() => undefined} />, { width: 100, height: 30 });
  const input = ui.renderer.root.findDescendantById("prompt") as TextareaRenderable;
  try {
    await ui.renderOnce();

    // 1. /models opens ModelPanel with [Models] and Providers tabs
    input.setText("/models");
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      const frame = ui.captureCharFrame();
      return Boolean(ui.renderer.root.findDescendantById("model-panel")) && frame.includes("[Models]") && frame.includes("Providers");
    });

    // 2. Ctrl+P switches to [Providers] tab, then Enter opens Connect template picker
    ui.mockInput.pressKey("p", { ctrl: true });
    await waitFor(async () => {
      await ui.renderOnce();
      return ui.captureCharFrame().includes("[Providers]");
    });
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      return ui.captureCharFrame().includes("Connect Custom Provider");
    });

    // 3. Select DeepSeek template (2nd item) -> opens form focused on API Key field
    ui.mockInput.pressArrow("down");
    await ui.renderOnce();
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      return ui.captureCharFrame().includes("New Custom Provider");
    });

    // Type secret API key -> MUST render masked dots, never plaintext key!
    await ui.mockInput.typeText("sk-live-supersecret");
    await ui.renderOnce();
    const maskedFrame = ui.captureCharFrame();
    expect(maskedFrame).toContain("••••••••");
    expect(maskedFrame).not.toContain("sk-live-supersecret");

    // 4. Press Ctrl+F to live-discover models from endpoint, pick deepseek-reasoner
    ui.mockInput.pressKey("f", { ctrl: true });
    await waitFor(async () => {
      await ui.renderOnce();
      return ui.captureCharFrame().includes("Discovered Models (2)");
    });
    ui.mockInput.pressArrow("down");
    await ui.renderOnce();
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      return ui.captureCharFrame().includes("deepseek-reasoner");
    });

    // 5. Press Ctrl+S to save provider & hot-switch active session!
    ui.mockInput.pressKey("s", { ctrl: true });
    await waitFor(async () => {
      await ui.renderOnce();
      return !ui.renderer.root.findDescendantById("model-panel") && modelId === "deepseek-reasoner";
    });
    expect(providerId).toBe("deepseek");
    expect(savedInputs).toHaveLength(1);
    expect(savedInputs[0]?.apiKey).toBe("sk-live-supersecret");
    expect(ui.captureCharFrame()).toContain("deepseek/deepseek-reasoner");

    // 6. Direct /model deepseek/deepseek-chat command switches via provider/model syntax
    input.setText("/model deepseek/deepseek-chat");
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      return modelId === "deepseek-chat" && providerId === "deepseek";
    });

    // 7. /models: pressing Enter on the ALREADY active model closes cleanly without spurious switch; Ctrl+D sets default
    const switchCountBefore = { count: 0 };
    const origSetModel = chat.setModelId;
    chat.setModelId = async (m, p) => {
      switchCountBefore.count++;
      return origSetModel ? origSetModel(m, p) : true;
    };
    input.setText("/models");
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      return Boolean(ui.renderer.root.findDescendantById("model-panel"));
    });
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      return !ui.renderer.root.findDescendantById("model-panel");
    });
    expect(switchCountBefore.count).toBe(0);
    chat.setModelId = origSetModel;

    input.setText("/models");
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      return Boolean(ui.renderer.root.findDescendantById("model-panel"));
    });
    ui.mockInput.pressKey("d", { ctrl: true });
    await waitFor(() => defaultCalls.length === 1);
    expect(defaultCalls[0]).toEqual({ modelId: "deepseek-chat", providerId: "deepseek" });
    ui.mockInput.pressEscape();
    await waitFor(async () => {
      await ui.renderOnce();
      return !ui.renderer.root.findDescendantById("model-panel");
    });
    await Bun.sleep(40);

    // 8. /providers opens directly on [Providers] tab; pressing x twice confirms and deletes provider
    input.setText("/providers");
    ui.mockInput.pressEnter();
    await waitFor(async () => {
      await ui.renderOnce();
      const frame = ui.captureCharFrame();
      return frame.includes("[Providers]") && frame.includes("DeepSeek (deepseek)");
    });
    ui.mockInput.pressKey("x");
    await waitFor(async () => {
      await ui.renderOnce();
      return ui.captureCharFrame().includes("Press x again to delete");
    });
    ui.mockInput.pressKey("x");
    await waitFor(() => deletedProviders.includes("deepseek"));
    await ui.renderOnce();
    expect(ui.captureCharFrame()).toContain("No custom providers yet");
  } finally {
    ui.renderer.destroy();
  }
});
