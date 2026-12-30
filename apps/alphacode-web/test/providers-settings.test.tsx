import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import type { ProviderCatalog } from "@/features/settings/providers-api";
import { chooseSelect } from "./select";
import { mockSessionApi } from "./fixtures/session-api";
import { replaceDraft } from "./fixtures/draft-editor";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  localStorage.removeItem("alphacode-theme");
  mockSessionApi();
});

const renderApp = () => render(<AppProviders><App /></AppProviders>);
const openProviders = async () => fireEvent.click(await screen.findByRole("button", { name: "服务商" }));

describe("Phase 1: Settings Models & Providers and Composer Model/Effort Picker", () => {
  it("adds a custom provider with masked key, discovers /models, sets default, and deletes it in Settings", async () => {
    window.history.replaceState(null, "", "/settings");
    renderApp();

    await openProviders();
    expect(await screen.findByRole("heading", { name: "模型与服务商" })).toBeTruthy();

    // Open Create Provider dialog
    fireEvent.click(await screen.findByRole("button", { name: "添加服务商" }));
    expect(await screen.findByRole("heading", { name: "添加自定义服务商" })).toBeTruthy();

    // API key input must be a password input
    const apiKeyInput = screen.getByLabelText<HTMLInputElement>("API Key");
    expect(apiKeyInput.type).toBe("password");
    fireEvent.change(apiKeyInput, { target: { value: "sk-deepseek-9999" } });

    // Discover /models inside the form and pick deepseek-reasoner
    fireEvent.click(screen.getByRole("button", { name: "拉取 /models" }));
    const discoveredBtn = await screen.findByRole("button", { name: "deepseek-reasoner" });
    fireEvent.click(discoveredBtn);

    // Save provider
    fireEvent.click(screen.getByRole("button", { name: "保存服务商" }));

    // Provider card appears with masked key and default badge (never plaintext key)
    expect(await screen.findByText("auth.json · sk-d…9999")).toBeTruthy();
    expect(screen.getByText("deepseek/deepseek-reasoner")).toBeTruthy();
    expect(document.body.textContent).not.toContain("sk-deepseek-9999");

    // Add an extra model inline
    fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
    fireEvent.change(screen.getByLabelText("模型 ID"), { target: { value: "deepseek-coder" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    expect(await screen.findByText("deepseek-coder")).toBeTruthy();

    // Delete provider via AlertDialog confirmation
    fireEvent.click(screen.getByRole("button", { name: "删除服务商 DeepSeek" }));
    expect(await screen.findByText("删除这个服务商？")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "删除服务商" }));

    await waitFor(() => expect(screen.queryByText("auth.json · sk-d…9999")).toBeNull());
  });

  it("switches model and reasoning effort live from the Composer picker and navigates to Settings", async () => {
    // First configure DeepSeek via Settings, then return to a saved session and switch live
    window.history.replaceState(null, "", "/settings");
    renderApp();
    await openProviders();
    await screen.findByRole("heading", { name: "模型与服务商" });

    fireEvent.click(await screen.findByRole("button", { name: "添加服务商" }));
    fireEvent.change(await screen.findByLabelText("API Key"), { target: { value: "sk-live-1234" } });
    fireEvent.click(screen.getByRole("button", { name: "保存服务商" }));
    await screen.findByText("auth.json · sk-l…1234");

    // Open an existing saved session from the sidebar
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    const modelTrigger = await screen.findByRole("button", { name: /切换模型：offline-model/ });
    fireEvent.click(modelTrigger);

    // Popover shows DeepSeek's deepseek-chat model and Reasoning Effort radios
    const dsModelBtn = await screen.findByRole("button", { name: /deepseek-chat/ });
    fireEvent.click(dsModelBtn);

    // Model pill updates live to deepseek-chat
    const updatedTrigger = await screen.findByRole("button", { name: /切换模型：deepseek-chat/ });
    fireEvent.click(updatedTrigger);

    // Change reasoning effort to high
    const highRadio = await screen.findByRole("radio", { name: "high" });
    fireEvent.click(highRadio);
    await waitFor(() => expect(screen.getByRole("button", { name: /切换模型：deepseek-chat/ }).textContent).toContain("· high"));

    // Manage providers shortcut navigates straight to /settings
    fireEvent.click(screen.getByRole("button", { name: "管理服务商" }));
    await screen.findByRole("button", { name: "服务商" });
    expect(window.location.pathname).toBe("/settings");
  });

  it("supports /settings?section=providers deep-link and inline provider connection test badge", async () => {
    window.history.replaceState(null, "", "/settings?section=providers");
    renderApp();

    // Deep link lands directly on Providers section without clicking nav
    expect(await screen.findByRole("heading", { level: 1, name: "服务商" })).toBeTruthy();

    // Add a provider and run the inline connection test
    fireEvent.click(await screen.findByRole("button", { name: "添加服务商" }));
    fireEvent.change(await screen.findByLabelText("API Key"), { target: { value: "sk-probe-1234" } });
    fireEvent.click(screen.getByRole("button", { name: "保存服务商" }));
    await screen.findByText("auth.json · sk-p…1234");

    fireEvent.click(screen.getByRole("button", { name: "测连" }));
    expect(await screen.findByText("42ms · 2 模型")).toBeTruthy();
  });

  it("groups default model selector options by provider without repeating provider prefix", async () => {
    window.history.replaceState(null, "", "/settings?section=providers");
    renderApp();
    await screen.findByRole("heading", { level: 1, name: "服务商" });

    // Add DeepSeek
    fireEvent.click(await screen.findByRole("button", { name: "添加服务商" }));
    fireEvent.change(await screen.findByLabelText("API Key"), { target: { value: "sk-ds-1234" } });
    fireEvent.click(screen.getByRole("button", { name: "保存服务商" }));
    await screen.findByText("auth.json · sk-d…1234");

    // Add OpenRouter
    fireEvent.click(screen.getByRole("button", { name: "添加服务商" }));
    fireEvent.click(screen.getByRole("button", { name: "OpenRouter" }));
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-or-5678" } });
    fireEvent.click(screen.getByRole("button", { name: "保存服务商" }));
    await screen.findByText("auth.json · sk-o…5678");

    // Open the default model Select combobox
    const trigger = await screen.findByRole("combobox", { name: "切换全局默认模型" });
    expect(trigger.textContent).toContain("OpenRouter");
    expect(trigger.textContent).toContain("anthropic/claude-sonnet-4");
    expect(trigger.textContent).not.toContain(" / ");

    fireEvent.keyDown(trigger, { key: "ArrowDown" });

    const deepseekOption = await screen.findByRole("option", { name: "deepseek-chat" });
    const openrouterOption = await screen.findByRole("option", { name: "anthropic/claude-sonnet-4" });
    expect(deepseekOption.textContent).toBe("deepseek-chat");
    expect(openrouterOption.textContent).toBe("anthropic/claude-sonnet-4");

    const groups = screen.getAllByRole("group");
    expect(groups).toHaveLength(2);
    expect(groups[0]?.textContent).toContain("DeepSeek");
    expect(groups[1]?.textContent).toContain("OpenRouter");

    fireEvent.click(deepseekOption);
    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "切换全局默认模型" }).textContent).toContain("deepseek-chat");
    });
  });

  it("isolates aggregator models into upstream vendor tabs and isolates multiple configured providers", async () => {
    const api = mockSessionApi();
    const multiVendorCatalog: ProviderCatalog = {
      defaultProviderId: "magpie",
      defaultModelId: "cloudbase/deepseek-v4.1-flash-1017",
      presetModels: [],
      providers: [
        {
          id: "magpie",
          name: "Magpie",
          adapter: "openai-completions",
          baseURL: "http://127.0.0.1:3425/v1",
          authKind: "none",
          authConfigured: true,
          models: [
            { id: "codex/gpt-6-luna", label: "GPT-6 Luna · ChatGPT" },
            { id: "codex/gpt-5.6-luna", label: "GPT-5.6 Luna · ChatGPT" },
            { id: "cloudbase/hy4-flash", label: "Hunyuan 4 Flash · CloudBase Bridge" },
            { id: "cloudbase/hy4", label: "Hunyuan 4 · CloudBase Bridge" },
            { id: "cloudbase/hy4-preview", label: "Hunyuan 4 Preview · CloudBase Bridge" },
            { id: "cloudbase/hy3", label: "Hunyuan 3 · CloudBase Bridge" },
            { id: "cloudbase/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash · CloudBase Bridge" },
            { id: "cloudbase/deepseek-v4.1-flash-1017", label: "DeepSeek V4.1 Flash 1017 · CloudBase Bridge" },
          ],
        },
        {
          id: "openai",
          name: "OpenAI",
          adapter: "openai-responses",
          baseURL: "https://api.openai.com/v1",
          authKind: "stored",
          authConfigured: true,
          maskedKey: "sk-o…4321",
          models: [
            { id: "gpt-5.4" },
            { id: "o3" },
          ],
        },
      ],
    };
    api.overrides.set("/api/settings/providers", () => Response.json(multiVendorCatalog));

    window.history.replaceState(null, "", "/settings?section=providers");
    renderApp();

    // Wait for Magpie card and vendor tablist
    const vendorTablist = await screen.findByRole("tablist", { name: "Magpie 下的供应商分组" });
    const cloudbaseTab = within(vendorTablist).getByRole("tab", { name: /CloudBase/ });
    const codexTab = within(vendorTablist).getByRole("tab", { name: /Codex/ });
    const allVendorsTab = within(vendorTablist).getByRole("tab", { name: /全部/ });

    // Defaults to the vendor containing the active default model (CloudBase), hiding Codex models
    expect(cloudbaseTab.getAttribute("aria-selected")).toBe("true");
    const panel = screen.getByRole("tabpanel");
    expect(within(panel).getByText("DeepSeek V4.1 Flash 1017")).toBeTruthy();
    expect(within(panel).getByText("deepseek-v4.1-flash-1017")).toBeTruthy();
    expect(within(panel).queryByText("GPT-6 Luna")).toBeNull();
    // Redundant "CloudBase Bridge" suffix is stripped inside the CloudBase vendor view
    expect(within(panel).queryByText(/CloudBase Bridge/)).toBeNull();

    // Switching to Codex tab isolates strictly to Codex models
    fireEvent.click(codexTab);
    expect(codexTab.getAttribute("aria-selected")).toBe("true");
    expect(within(panel).getByText("GPT-6 Luna")).toBeTruthy();
    expect(within(panel).getByText("gpt-6-luna")).toBeTruthy();
    expect(within(panel).queryByText("DeepSeek V4.1 Flash 1017")).toBeNull();

    // Inline model filter searches across all upstream vendors under Magpie
    const filterInput = screen.getByRole("searchbox", { name: "筛选 Magpie 下的模型" });
    fireEvent.change(filterInput, { target: { value: "hy4-flash" } });
    expect(within(panel).getByText("Hunyuan 4 Flash")).toBeTruthy();
    expect(within(panel).queryByText("GPT-6 Luna")).toBeNull();

    // Clearing search and clicking All shows both vendors in grouped sub-sections
    fireEvent.click(screen.getByRole("button", { name: "清空筛选" }));
    fireEvent.click(allVendorsTab);
    expect(within(panel).getByText("GPT-6 Luna")).toBeTruthy();
    expect(within(panel).getByText("DeepSeek V4.1 Flash 1017")).toBeTruthy();

    // Top-level provider filter isolates individual configured providers
    const providerFilter = screen.getByRole("tablist", { name: "按服务商筛选" });
    fireEvent.click(within(providerFilter).getByRole("tab", { name: /OpenAI/ }));
    expect(screen.getByText("gpt-5.4")).toBeTruthy();
    expect(screen.queryByRole("tablist", { name: "Magpie 下的供应商分组" })).toBeNull();
  });

  it("configures global default reasoning effort and approval mode in Settings and applies them to new sessions", async () => {
    const api = mockSessionApi();
    window.history.replaceState(null, "", "/settings?section=providers");
    renderApp();

    const effortSelect = await screen.findByRole<HTMLButtonElement>("combobox", { name: "默认思考强度" });
    await waitFor(() => expect(effortSelect.disabled).toBe(false));
    expect(effortSelect.textContent).toContain("关闭");

    const modeGroup = screen.getByRole("radiogroup", { name: "默认审批模式" });
    expect(within(modeGroup).getByRole("radio", { name: "请求审批" }).getAttribute("aria-checked")).toBe("true");

    // Change global default reasoning effort to high
    await chooseSelect(effortSelect, "高 (high)");
    await waitFor(() => expect(effortSelect.textContent).toContain("高 (high)"));

    // Change global default approval mode to full (unrestricted)
    fireEvent.click(within(modeGroup).getByRole("radio", { name: "完全访问" }));
    await waitFor(() =>
      expect(within(modeGroup).getByRole("radio", { name: "完全访问" }).getAttribute("aria-checked")).toBe("true"),
    );

    // Verify PATCH /api/settings/defaults calls
    const defaultCalls = api.fetch.mock.calls.filter(([url, init]) => url === "/api/settings/defaults" && init?.method === "PATCH");
    expect(defaultCalls).toHaveLength(2);

    // Start a new chat and verify the draft immediately reflects both global defaults
    fireEvent.click(screen.getByRole("button", { name: "在 alphacode-web 中新建会话" }));
    const modelTrigger = await screen.findByRole("button", { name: /切换模型：offline-model/ });
    expect(modelTrigger.textContent).toContain("· high");

    fireEvent.click(modelTrigger);
    expect(await screen.findByRole("button", { name: "切换审批模式：完全访问" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });

    // Send first message and confirm the created session receives both global defaults
    replaceDraft(screen.getByRole("textbox", { name: "消息草稿" }), "使用全局默认思考强度和完全访问模式");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/requests"))).toHaveLength(1));
    const createdId = new URL(window.location.href).searchParams.get("session");
    if (!createdId) throw new Error("Missing created session");
    expect(api.view(createdId).state.permissionMode).toBe("full");
    expect(api.view(createdId).state.reasoningEffort).toBe("high");
  });

  it("propagates global approval mode changes in Settings back to an already-open session", async () => {
    const api = mockSessionApi();
    window.history.replaceState(null, "", "/?session=project-notes");
    renderApp();

    // Open existing session (initially in "ask" mode) so its detail snapshot is cached.
    await screen.findByRole("textbox", { name: "消息草稿" });
    const initialModelTrigger = await screen.findByRole("button", { name: /切换模型：/ });
    fireEvent.click(initialModelTrigger);
    expect(await screen.findByRole("button", { name: "切换审批模式：请求审批" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });

    // Navigate to Settings and switch global approval mode to full access.
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const modeGroup = await screen.findByRole("radiogroup", { name: "默认审批模式" });
    await waitFor(() =>
      expect(within(modeGroup).getByRole("radio", { name: "请求审批" }).getAttribute("aria-checked")).toBe("true"),
    );
    fireEvent.click(within(modeGroup).getByRole("radio", { name: "完全访问" }));
    await waitFor(() =>
      expect(within(modeGroup).getByRole("radio", { name: "完全访问" }).getAttribute("aria-checked")).toBe("true"),
    );

    // Return to the already-open session and confirm the updated approval mode is active.
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("textbox", { name: "消息草稿" });
    await waitFor(() => expect(api.view("project-notes").state.permissionMode).toBe("full"));
    const updatedModelTrigger = await screen.findByRole("button", { name: /切换模型：/ });
    fireEvent.click(updatedModelTrigger);
    expect(await screen.findByRole("button", { name: "切换审批模式：完全访问" })).toBeTruthy();
  });

  it("preserves a session's explicit local permission override when global defaults change and allows resetting back to global", async () => {
    const api = mockSessionApi();
    window.history.replaceState(null, "", "/?session=project-notes");
    renderApp();

    // Explicitly override the session's local permission to "auto".
    await screen.findByRole("textbox", { name: "消息草稿" });
    fireEvent.click(await screen.findByRole("button", { name: /切换模型：/ }));
    fireEvent.click(await screen.findByRole("button", { name: "切换审批模式：请求审批" }));
    fireEvent.click(await screen.findByRole("radio", { name: "自动审批" }));
    await waitFor(() => expect(api.view("project-notes").state.permissionMode).toBe("auto"));
    expect(api.view("project-notes").state.permissionModeSource).toBe("local");
    fireEvent.keyDown(document, { key: "Escape" });

    // Switch global default in Settings to "full".
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const modeGroup = await screen.findByRole("radiogroup", { name: "默认审批模式" });
    fireEvent.click(within(modeGroup).getByRole("radio", { name: "完全访问" }));
    await waitFor(() =>
      expect(within(modeGroup).getByRole("radio", { name: "完全访问" }).getAttribute("aria-checked")).toBe("true"),
    );

    // Return to the locally overridden session -> must remain "auto" (not overwritten by global "full").
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("textbox", { name: "消息草稿" });
    expect(api.view("project-notes").state.permissionMode).toBe("auto");
    expect(api.view("project-notes").state.permissionModeSource).toBe("local");

    fireEvent.click(await screen.findByRole("button", { name: /切换模型：/ }));
    fireEvent.click(await screen.findByRole("button", { name: "切换审批模式：自动审批" }));
    expect(await screen.findByText("局部覆盖")).toBeTruthy();

    // Reset back to follow global -> immediately adopts global "full" and clears local override.
    fireEvent.click(await screen.findByRole("button", { name: "恢复跟随全局（完全访问）" }));
    await waitFor(() => expect(api.view("project-notes").state.permissionMode).toBe("full"));
    expect(api.view("project-notes").state.permissionModeSource).toBe("global");
    expect(await screen.findByRole("button", { name: "切换审批模式：完全访问" })).toBeTruthy();
  });

  it("does not clobber the server global permissionMode back to ask when provider catalog has not loaded yet", async () => {
    const api = mockSessionApi();
    const baseFetch = api.fetch.getMockImplementation();
    if (!baseFetch) throw new Error("Missing fetch fixture");

    // Simulate server configured with global permissionMode "full", while /api/settings/providers is still pending.
    let resolveProviders!: (res: Response) => void;
    api.fetch.mockImplementation(async (url, init) => {
      if (url === "/api/settings/providers" && (!init.method || init.method === "GET")) {
        return new Promise<Response>(resolve => { resolveProviders = resolve; });
      }
      if (url === "/api/sessions" && init.method === "POST") {
        const res = await baseFetch(url, init);
        const created = await res.json() as { session: { id: string }; state: { permissionMode: string } };
        api.view(created.session.id).state.permissionMode = "full";
        created.state.permissionMode = "full";
        return Response.json(created, { status: 201 });
      }
      return baseFetch(url, init);
    });

    window.history.replaceState(null, "", "/");
    renderApp();
    replaceDraft(await screen.findByRole("textbox", { name: "消息草稿" }), "服务端已配置全局完全访问");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/requests"))).toHaveLength(1));
    const createdId = new URL(window.location.href).searchParams.get("session");
    if (!createdId) throw new Error("Missing created session");
    expect(api.view(createdId).state.permissionMode).toBe("full");
    expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/permission"))).toHaveLength(0);

    resolveProviders(Response.json({
      defaultPermissionMode: "full",
      defaultReasoningEffort: "off",
      presetModels: [],
      providers: [],
      hasConfiguredProvider: true,
      onboardingDismissed: true,
      needsOnboarding: false,
    }));
  });
});
