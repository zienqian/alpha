import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginsHub } from "@/features/plugins/plugins-hub";
import { PluginDetailPage } from "@/features/plugins/plugin-detail";
import { LanguageProvider } from "@/i18n/provider";

function wrap(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <LanguageProvider>
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>
    </LanguageProvider>,
  );
}

const sampleMarketplace = {
  items: [
    {
      id: "figma",
      version: "1.0.0",
      displayName: "Figma",
      developerName: "Figma, Inc.",
      category: "creativity",
      iconKey: "figma",
      brandColor: "#A259FF",
      tagline: "Create designs, inspect layouts, ship pixel-accurate code",
      taglineZh: "直连 Figma 设计稿，一键提取布局与样式并生成高还原前端代码",
      curated: true,
      installed: false,
      enabled: false,
      source: "curated",
      format: "codex",
      authKind: "oauth",
      connectionState: "not_installed",
      hasOAuthToken: false,
      hasStoredSecrets: false,
      mcpCount: 1,
      skillCount: 4,
      capabilities: ["mcp", "skills"],
    },
    {
      id: "playwright",
      version: "1.0.0",
      displayName: "Playwright",
      developerName: "Microsoft",
      category: "developer",
      iconKey: "playwright",
      brandColor: "#2EAD33",
      tagline: "Automate real browsers",
      taglineZh: "一键启用真实浏览器自动化",
      curated: true,
      installed: true,
      enabled: true,
      source: "user",
      format: "codex",
      authKind: "none",
      connectionState: "ready",
      hasOAuthToken: false,
      hasStoredSecrets: false,
      mcpCount: 1,
      skillCount: 1,
      capabilities: ["mcp", "skills"],
    },
  ],
  builtins: [],
  slotOwners: {},
  diagnostics: [],
  installedCount: 1,
  connectedCount: 1,
};

const sampleFigmaDetail = {
  ...sampleMarketplace.items[0],
  longDescription: "Connect AlphaCode directly to Figma via the official Figma MCP server.",
  longDescriptionZh: "通过 Figma 官方 MCP 服务将 AlphaCode 与你的设计文件直接打通。",
  websiteUrl: "https://www.figma.com",
  defaultPrompts: ["Implement this Figma frame: "],
  defaultPromptsZh: ["根据这个 Figma 设计稿链接高还原实现页面："],
  auth: { kind: "oauth", trigger: "on_install", mcpServerName: "figma" },
  mcpServers: [
    {
      name: "figma",
      displayName: "Figma MCP",
      description: "Official Figma remote MCP server.",
      descriptionZh: "Figma 官方远程 MCP 服务。",
      transport: "http",
      scope: "plugin",
      sourcePath: "marketplace:figma",
      pluginId: "figma",
      disabled: true,
      trusted: true,
      url: "https://mcp.figma.com/mcp",
    },
  ],
  skills: [
    {
      name: "figma-implement-design",
      title: "Figma Design to Code",
      description: "Translate Figma frames into UI code.",
      descriptionZh: "将 Figma 画板高还原转换为前端代码。",
    },
  ],
};

beforeEach(() => {
  localStorage.setItem("alphacode-language", "zh-CN");
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("/api/plugins/marketplace")) {
      return Response.json(sampleMarketplace);
    }
    if (url.startsWith("/api/plugins/detail/figma")) {
      return Response.json(sampleFigmaDetail);
    }
    return Response.json({}, { status: 404 });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem("alphacode-language");
});

describe("Top-level Plugins Hub & Plugin Detail Page", () => {
  it("renders curated plugins marketplace cards, filters by search, and opens detail on click", async () => {
    const onOpenPlugin = vi.fn();
    wrap(
      <PluginsHub
        activeTab="marketplace"
        onTabChange={vi.fn()}
        onOpenPlugin={onOpenPlugin}
        onUseSkill={vi.fn()}
      />,
    );

    expect(await screen.findByText("Figma")).toBeTruthy();
    expect(screen.getByText("Playwright")).toBeTruthy();

    const searchInput = screen.getByPlaceholderText("搜索插件、MCP 应用或开发商…");
    fireEvent.change(searchInput, { target: { value: "figma" } });
    await waitFor(() => expect(screen.queryByText("Playwright")).toBeNull());
    expect(screen.getByText("Figma")).toBeTruthy();

    fireEvent.click(screen.getByText("Figma"));
    expect(onOpenPlugin).toHaveBeenCalledWith("figma");
  });

  it("renders Figma detail page with Starter Prompts, MCP app info, and bundled skills", async () => {
    const onUsePrompt = vi.fn();
    wrap(
      <PluginDetailPage
        pluginId="figma"
        onBack={vi.fn()}
        onUsePrompt={onUsePrompt}
        onUseSkill={vi.fn()}
      />,
    );

    expect(await screen.findByRole("heading", { name: "Figma" })).toBeTruthy();
    expect(screen.getByText("Figma MCP")).toBeTruthy();
    expect(screen.getByText("Figma Design to Code")).toBeTruthy();
    expect(screen.getByRole("button", { name: "安装并连接" })).toBeTruthy();

    const starterBtn = screen.getByRole("button", { name: /根据这个 Figma 设计稿链接高还原实现页面/ });
    fireEvent.click(starterBtn);
    expect(onUsePrompt).toHaveBeenCalledWith("根据这个 Figma 设计稿链接高还原实现页面：");
  });
});
