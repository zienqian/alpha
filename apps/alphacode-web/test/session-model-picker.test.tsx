import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProviders } from "@/components/providers";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  MODEL_PICKER_FAVORITES_STORAGE_KEY,
  buildPickerProviderGroups,
  filterPickerProviderGroups,
  groupProviderModels,
} from "@/features/sessions/model-picker-groups";
import { ProviderIcon, getProviderMonogram, resolveProviderBrand } from "@/features/sessions/provider-icon";
import { SessionModelPicker } from "@/features/sessions/session-model-picker";
import type { ProviderCatalog } from "@/features/settings/providers-api";
import { mockSessionApi } from "./fixtures/session-api";

beforeEach(() => {
  localStorage.removeItem(MODEL_PICKER_FAVORITES_STORAGE_KEY);
});

function renderPicker({
  catalog,
  modelId = "gpt-5.4",
  providerId = "openai",
  reasoningEffort = "medium",
  onSelectModel = vi.fn(),
  onSelectEffort = vi.fn(),
}: {
  catalog: ProviderCatalog;
  modelId?: string;
  providerId?: string;
  reasoningEffort?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  onSelectModel?: (modelId: string, providerId?: string, presetEffort?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh") => void;
  onSelectEffort?: (effort: "off" | "minimal" | "low" | "medium" | "high" | "xhigh") => void;
}) {
  const api = mockSessionApi();
  api.overrides.set("/api/settings/providers", () => Response.json(catalog));
  const view = render(
    <MemoryRouter>
      <AppProviders>
        <TooltipProvider>
          <SessionModelPicker
            modelId={modelId}
            providerId={providerId}
            reasoningEffort={reasoningEffort}
            disabled={false}
            saving={false}
            busy={false}
            onSelectModel={onSelectModel}
            onSelectEffort={onSelectEffort}
          />
        </TooltipProvider>
      </AppProviders>
    </MemoryRouter>,
  );
  return { ...view, onSelectModel, onSelectEffort };
}

describe("buildPickerProviderGroups & filterPickerProviderGroups", () => {
  it("groups direct providers separately and splits aggregator providers by upstream prefix", () => {
    const catalog: ProviderCatalog = {
      defaultProviderId: "openrouter",
      defaultModelId: "anthropic/claude-sonnet-4",
      presetModels: [{ id: "offline-model" }],
      providers: [
        {
          id: "openai",
          name: "OpenAI",
          adapter: "openai-responses",
          baseURL: "https://api.openai.com/v1",
          authKind: "stored",
          authConfigured: true,
          models: [{ id: "gpt-5.4" }, { id: "o3" }],
        },
        {
          id: "openrouter",
          name: "OpenRouter",
          adapter: "openai-completions",
          baseURL: "https://openrouter.ai/api/v1",
          authKind: "stored",
          authConfigured: true,
          models: [
            { id: "anthropic/claude-sonnet-4" },
            { id: "codex/gpt-5.4" },
            { id: "antigravity/gemini-4-neon" },
          ],
        },
        {
          id: "ollama",
          name: "Ollama",
          adapter: "openai-completions",
          baseURL: "http://127.0.0.1:11434/v1",
          authKind: "none",
          authConfigured: true,
          models: [{ id: "hf.co/qwen/qwen2.5-coder:14b" }],
        },
      ],
    };

    const groups = buildPickerProviderGroups({
      catalog,
      effectiveModelId: "gpt-5.4",
      effectiveProviderId: "openai",
      defaultGroupLabel: "默认",
    });

    expect(groups.map(group => ({
      key: group.key,
      label: group.label,
      sourceLabel: group.sourceLabel,
      ids: group.items.map(item => item.id),
    }))).toEqual([
      { key: "provider:openai", label: "OpenAI", sourceLabel: undefined, ids: ["gpt-5.4", "o3"] },
      { key: "provider:openrouter:anthropic", label: "Anthropic", sourceLabel: "OpenRouter", ids: ["anthropic/claude-sonnet-4"] },
      { key: "provider:openrouter:codex", label: "Codex", sourceLabel: "OpenRouter", ids: ["codex/gpt-5.4"] },
      { key: "provider:openrouter:antigravity", label: "Antigravity", sourceLabel: "OpenRouter", ids: ["antigravity/gemini-4-neon"] },
      { key: "provider:ollama", label: "Ollama", sourceLabel: undefined, ids: ["hf.co/qwen/qwen2.5-coder:14b"] },
      { key: "default", label: "默认", sourceLabel: undefined, ids: ["offline-model"] },
    ]);

    // Global search ignores active single-provider tab and matches across provider label and model id
    const searched = filterPickerProviderGroups({
      groups,
      activeTab: "provider:openai",
      searchQuery: "antigravity neon",
      favoriteKeys: new Set(),
    });
    expect(searched).toHaveLength(1);
    expect(searched[0]?.key).toBe("provider:openrouter:antigravity");
  });

  it("resolves official brand icons for mainstream providers and sanitizes fallback monograms", () => {
    expect(resolveProviderBrand("codex")).toBe("codex");
    expect(resolveProviderBrand("openai")).toBe("openai");
    expect(resolveProviderBrand("claude")).toBe("claude");
    expect(resolveProviderBrand("anthropic")).toBe("anthropic");
    expect(resolveProviderBrand("cloudbase")).toBe("tencentcloud");
    expect(resolveProviderBrand("hy4-flash")).toBe("hunyuan");
    expect(resolveProviderBrand("deepseek")).toBe("deepseek");
    expect(resolveProviderBrand("qwen")).toBe("qwen");
    expect(resolveProviderBrand("kimi")).toBe("kimi");
    expect(resolveProviderBrand("zhipu")).toBe("zhipu");
    expect(resolveProviderBrand("zcode")).toBe("zai");
    expect(resolveProviderBrand("minimax")).toBe("minimax");
    expect(resolveProviderBrand("grok")).toBe("grok");
    expect(resolveProviderBrand("gemini")).toBe("gemini");
    expect(resolveProviderBrand("openrouter")).toBe("openrouter");
    expect(resolveProviderBrand("ollama")).toBe("ollama");

    // Monogram strips parenthetical tags and splits camelCase so labels like "CloudBase (Magpie)" never become "C(".
    expect(getProviderMonogram("CloudBase (Magpie)")).toBe("CB");
    expect(getProviderMonogram("Custom Bridge (Local)")).toBe("CB");
    expect(getProviderMonogram("Acme")).toBe("AC");
  });

  it("groups aggregator provider models by upstream vendor and cleans redundant source suffixes", () => {
    const groups = groupProviderModels({
      id: "magpie",
      name: "Magpie",
      adapter: "openai-completions",
      baseURL: "http://127.0.0.1:3425/v1",
      authKind: "none",
      authConfigured: true,
      models: [
        { id: "codex/gpt-6-luna", label: "GPT-6 Luna · ChatGPT" },
        { id: "cloudbase/hy4-flash", label: "Hunyuan 4 Flash · CloudBase Bridge" },
        { id: "cloudbase/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash · CloudBase Bridge" },
      ],
    });

    expect(groups.map(group => ({
      key: group.key,
      label: group.label,
      iconHint: group.iconHint,
      items: group.items.map(item => ({
        shortName: item.shortName,
        displayName: item.displayName,
        sourceTag: item.sourceTag,
        iconHint: item.iconHint,
      })),
    }))).toEqual([
      {
        key: "codex",
        label: "Codex",
        iconHint: "codex",
        items: [
          { shortName: "gpt-6-luna", displayName: "GPT-6 Luna", sourceTag: undefined, iconHint: "codex" },
        ],
      },
      {
        key: "cloudbase",
        label: "CloudBase",
        iconHint: "cloudbase",
        items: [
          { shortName: "hy4-flash", displayName: "Hunyuan 4 Flash", sourceTag: undefined, iconHint: "hunyuan" },
          { shortName: "deepseek-v4.1-flash", displayName: "DeepSeek V4.1 Flash", sourceTag: undefined, iconHint: "deepseek" },
        ],
      },
    ]);
  });
});

describe("SessionModelPicker provider grouping UI", () => {
  const multiProviderCatalog: ProviderCatalog = {
    defaultProviderId: "openai",
    defaultModelId: "gpt-5.4",
    presetModels: [],
    providers: [
      {
        id: "openai",
        name: "OpenAI",
        adapter: "openai-responses",
        baseURL: "https://api.openai.com/v1",
        authKind: "stored",
        authConfigured: true,
        models: [{ id: "gpt-5.4" }, { id: "o3" }],
      },
      {
        id: "anthropic",
        name: "Anthropic",
        adapter: "anthropic-messages",
        baseURL: "https://api.anthropic.com/v1",
        authKind: "stored",
        authConfigured: true,
        models: [{ id: "claude-sonnet-4-20250514" }],
      },
      {
        id: "openrouter",
        name: "OpenRouter",
        adapter: "openai-completions",
        baseURL: "https://openrouter.ai/api/v1",
        authKind: "stored",
        authConfigured: true,
        models: [
          { id: "antigravity/gemini-4-neon", reasoningEffort: "high" },
          { id: "claude/claude-opus-4" },
        ],
      },
    ],
  };

  it("displays short model name on the trigger while preserving the full model ID in aria-label", () => {
    renderPicker({
      catalog: multiProviderCatalog,
      modelId: "antigravity/gemini-4-neon",
      providerId: "openrouter",
      reasoningEffort: "high",
    });

    const trigger = screen.getByRole("button", { name: /切换模型：antigravity\/gemini-4-neon/ });
    expect(trigger.textContent).toContain("gemini-4-neon");
    expect(trigger.textContent).not.toContain("antigravity/");
    expect(trigger.textContent).toContain("· high");
  });

  it("filters models by provider rail tabs, supports arrow-key rail navigation, and searches globally", async () => {
    const onSelectModel = vi.fn();
    renderPicker({
      catalog: multiProviderCatalog,
      onSelectModel,
    });

    fireEvent.click(screen.getByRole("button", { name: /切换模型：gpt-5\.4/ }));

    // Initially shows all providers grouped together
    const panel = await screen.findByRole("tabpanel");
    expect(await within(panel).findByRole("button", { name: /gpt-5\.4/ })).toBeTruthy();
    expect(within(panel).getByRole("button", { name: /claude-sonnet-4-20250514/ })).toBeTruthy();
    expect(within(panel).getByRole("button", { name: /antigravity\/gemini-4-neon/ })).toBeTruthy();

    // Clicking Anthropic rail tab filters strictly to Anthropic models
    const anthropicTab = screen.getByRole("tab", { name: "Anthropic" });
    fireEvent.click(anthropicTab);
    expect(anthropicTab.getAttribute("aria-selected")).toBe("true");
    expect(within(panel).getByRole("button", { name: /claude-sonnet-4-20250514/ })).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: /gpt-5\.4/ })).toBeNull();
    expect(within(panel).queryByRole("button", { name: /antigravity\/gemini-4-neon/ })).toBeNull();

    // ArrowDown on the vertical rail advances to the next provider (Antigravity via OpenRouter)
    fireEvent.keyDown(anthropicTab, { key: "ArrowDown" });
    const antigravityTab = screen.getByRole("tab", { name: "Antigravity (OpenRouter)" });
    expect(antigravityTab.getAttribute("aria-selected")).toBe("true");
    expect(within(panel).getByRole("button", { name: /antigravity\/gemini-4-neon/ })).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: /claude-sonnet-4-20250514/ })).toBeNull();

    // Typing in search searches across all providers regardless of active rail tab
    const searchInput = screen.getByRole("searchbox", { name: "搜索模型" });
    fireEvent.change(searchInput, { target: { value: "o3" } });
    const o3Btn = within(panel).getByRole("button", { name: /o3/ });
    expect(o3Btn).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: /antigravity\/gemini-4-neon/ })).toBeNull();

    // Clicking a matched model selects it with its providerId
    fireEvent.click(o3Btn);
    expect(onSelectModel).toHaveBeenCalledWith("o3", "openai", undefined);
  });

  it("pins favorite models to the Favorites rail tab and updates reasoning effort from the side column", async () => {
    const onSelectEffort = vi.fn();
    renderPicker({
      catalog: multiProviderCatalog,
      reasoningEffort: "medium",
      onSelectEffort,
    });

    fireEvent.click(screen.getByRole("button", { name: /切换模型：gpt-5\.4/ }));
    const panel = await screen.findByRole("tabpanel");
    expect(await within(panel).findByRole("button", { name: /antigravity\/gemini-4-neon/ })).toBeTruthy();

    // Favorites tab starts empty
    const favoritesTab = screen.getByRole("tab", { name: "收藏模型" });
    fireEvent.click(favoritesTab);
    expect(within(panel).getByText("暂无收藏模型")).toBeTruthy();

    // Switch back to All and favorite antigravity/gemini-4-neon
    fireEvent.click(screen.getByRole("tab", { name: "全部服务商" }));
    const starToggle = within(panel).getByRole("checkbox", { name: "收藏 antigravity/gemini-4-neon" });
    fireEvent.click(starToggle);
    expect(starToggle.getAttribute("aria-checked")).toBe("true");

    // Switching to Favorites now displays only the favorited model
    fireEvent.click(favoritesTab);
    expect(within(panel).getByRole("button", { name: /antigravity\/gemini-4-neon/ })).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: /gpt-5\.4/ })).toBeNull();

    // Stored in localStorage
    expect(JSON.parse(localStorage.getItem(MODEL_PICKER_FAVORITES_STORAGE_KEY) ?? "[]")).toEqual([
      "openrouter::antigravity/gemini-4-neon",
    ]);

    // Reasoning effort column allows changing level directly
    const highRadio = screen.getByRole("radio", { name: "high" });
    fireEvent.click(highRadio);
    await waitFor(() => expect(onSelectEffort).toHaveBeenCalledWith("high"));
  });

  it("houses approval permissions inside the footer popover with hover preview and selection", async () => {
    const onPermissionChange = vi.fn();
    const api = mockSessionApi();
    api.overrides.set("/api/settings/providers", () => Response.json(multiProviderCatalog));
    render(
      <MemoryRouter>
        <AppProviders>
          <TooltipProvider>
            <SessionModelPicker
              modelId="gpt-5.4"
              providerId="openai"
              reasoningEffort="medium"
              disabled={false}
              saving={false}
              busy={false}
              onSelectModel={vi.fn()}
              onSelectEffort={vi.fn()}
              permissionMode="auto"
              onPermissionChange={onPermissionChange}
              permissionSaving={false}
            />
          </TooltipProvider>
        </AppProviders>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: /切换模型：gpt-5\.4/ }));
    const permTrigger = await screen.findByRole("button", { name: "切换审批模式：自动审批" });
    fireEvent.click(permTrigger);

    const group = await screen.findByRole("radiogroup", { name: "审批模式" });
    expect(screen.getByText("权限")).toBeTruthy();
    expect(within(group).getByRole("radio", { name: "自动审批" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("自动批准预定义的常规命令；其他命令需询问")).toBeTruthy();

    // Hovering previews description without changing mode until clicked
    const fullRadio = within(group).getByRole("radio", { name: "完全访问" });
    fireEvent.mouseEnter(fullRadio);
    expect(screen.getByText("以当前进程权限允许全部工具和命令")).toBeTruthy();
    expect(onPermissionChange).not.toHaveBeenCalled();

    fireEvent.click(fullRadio);
    expect(onPermissionChange).toHaveBeenCalledWith("full");
    await waitFor(() => expect(screen.queryByRole("radiogroup", { name: "审批模式" })).toBeNull());
    // Outer model picker remains open after choosing permission
    expect(screen.getByRole("searchbox", { name: "搜索模型" })).toBeTruthy();
  });
});

describe("ProviderIcon rendering", () => {
  it("renders official SVGs for known providers and sanitized monograms for custom ones", () => {
    expect(getProviderMonogram("我的中转")).toBe("我");
    expect(getProviderMonogram("((()))")).toBe("");

    const { container, rerender } = render(<ProviderIcon hint="openai" label="OpenAI" />);
    expect(container.querySelector("svg")).toBeTruthy();

    rerender(<ProviderIcon hint="claude" label="Claude" />);
    expect(container.querySelector("svg")).toBeTruthy();

    rerender(<ProviderIcon hint="cloudbase" label="CloudBase (Magpie)" />);
    expect(container.querySelector("svg")).toBeTruthy();

    rerender(<ProviderIcon hint="my-custom-gw" label="Acme (Relay)" />);
    expect(container.textContent).toBe("AC");
  });
});
