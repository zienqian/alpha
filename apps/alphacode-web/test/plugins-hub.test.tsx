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
      authKind: "none",
      connectionState: "not_installed",
      hasOAuthToken: false,
      hasStoredSecrets: false,
      mcpCount: 1,
      skillCount: 4,
      capabilities: ["mcp", "skills"],
    },
    {
      id: "github",
      version: "1.0.0",
      displayName: "GitHub",
      developerName: "GitHub, Inc.",
      category: "developer",
      iconKey: "github",
      brandColor: "#24292F",
      tagline: "Inspect repos and PRs",
      taglineZh: "直连 GitHub 仓库与 PR",
      curated: true,
      installed: true,
      enabled: true,
      source: "user",
      format: "codex",
      authKind: "credential",
      connectionState: "auth_required",
      hasOAuthToken: false,
      hasStoredSecrets: false,
      mcpCount: 1,
      skillCount: 2,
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
  longDescription: "Connect AlphaCode directly to the official Figma Desktop MCP server.",
  longDescriptionZh: "通过 Figma 官方桌面端本地 MCP 服务直接打通设计稿与代码开发。",
  websiteUrl: "https://www.figma.com",
  defaultPrompts: ["Implement this Figma frame: "],
  defaultPromptsZh: ["根据这个 Figma 设计稿链接高还原实现页面："],
  auth: { kind: "none", mcpServerName: "figma" },
  mcpServers: [
    {
      name: "figma",
      displayName: "Figma Desktop MCP",
      description: "Official Figma Desktop local MCP server.",
      descriptionZh: "Figma 官方桌面端本地 MCP 服务。",
      transport: "http",
      scope: "plugin",
      sourcePath: "marketplace:figma",
      pluginId: "figma",
      disabled: true,
      trusted: true,
      url: "http://127.0.0.1:3845/mcp",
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

const sampleGithubDetail = {
  ...sampleMarketplace.items[1],
  longDescription: "Connect AlphaCode to GitHub's official MCP server with a Personal Access Token.",
  longDescriptionZh: "通过 Personal Access Token 连接 GitHub 官方远程 MCP 服务。",
  websiteUrl: "https://github.com",
  defaultPrompts: ["Summarize open pull requests"],
  defaultPromptsZh: ["汇总当前仓库待我 Review 的 PR"],
  auth: {
    kind: "credential",
    trigger: "on_install",
    mcpServerName: "github",
    credentialFields: [
      {
        key: "token",
        label: "GitHub Personal Access Token",
        placeholder: "ghp_... or github_pat_...",
        required: true,
        secret: true,
        target: "header",
        headerName: "Authorization",
        headerPrefix: "Bearer ",
      },
    ],
  },
  mcpServers: [
    {
      name: "github",
      displayName: "GitHub MCP",
      description: "Official GitHub remote MCP server.",
      descriptionZh: "GitHub 官方远程 MCP 服务。",
      transport: "http",
      scope: "plugin",
      sourcePath: "marketplace:github",
      pluginId: "github",
      disabled: false,
      trusted: true,
      url: "https://api.githubcopilot.com/mcp/",
    },
  ],
  skills: [],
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
    if (url.startsWith("/api/plugins/detail/github")) {
      return Response.json(sampleGithubDetail);
    }
    if (url === "/api/plugins/install") {
      return Response.json({
        ok: true,
        nextAction: "ready",
        requiresNewSession: true,
        detail: { ...sampleFigmaDetail, installed: true, enabled: true, connectionState: "ready" },
      }, { status: 201 });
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

  it("renders Figma Desktop MCP detail page and installs without triggering OAuth", async () => {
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
    expect(screen.getByText("Figma Desktop MCP")).toBeTruthy();
    expect(screen.getByText("http://127.0.0.1:3845/mcp")).toBeTruthy();
    expect(screen.getByText("Figma Design to Code")).toBeTruthy();
    const installBtn = screen.getByRole("button", { name: "安装" });
    expect(installBtn).toBeTruthy();

    fireEvent.click(installBtn);
    await waitFor(() => {
      const fetchCalls = vi.mocked(fetch).mock.calls.map(c => String(c[0]));
      expect(fetchCalls).toContain("/api/plugins/install");
      expect(fetchCalls.some(url => url.includes("/oauth/start"))).toBe(false);
    });

    const starterBtn = screen.getByRole("button", { name: /根据这个 Figma 设计稿链接高还原实现页面/ });
    fireEvent.click(starterBtn);
    expect(onUsePrompt).toHaveBeenCalledWith("根据这个 Figma 设计稿链接高还原实现页面：");
  });

  it("auto-opens credentials form for auth_required credential plugins such as GitHub", async () => {
    wrap(
      <PluginDetailPage
        pluginId="github"
        onBack={vi.fn()}
        onUsePrompt={vi.fn()}
        onUseSkill={vi.fn()}
      />,
    );

    expect(await screen.findByRole("heading", { name: "GitHub" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "配置凭据" })).toBeTruthy();
    expect(screen.getByPlaceholderText("ghp_... or github_pat_...")).toBeTruthy();
  });
});
