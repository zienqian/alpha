import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { mockSessionApi } from "./fixtures/session-api";

let apiMock: ReturnType<typeof mockSessionApi>;

beforeEach(() => {
  window.history.replaceState(null, "", "/settings");
  localStorage.removeItem("alphacode-theme");
  apiMock = mockSessionApi();
});

const renderApp = () => render(<AppProviders><App /></AppProviders>);
const openSettingsSection = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));

describe("Settings Governance Workbench (Codex-aligned Global Settings & Per-Project Configuration)", () => {
  it("reveals Auto-extract and Background consolidation sub-toggles when Auto Memory is enabled", async () => {
    renderApp();

    const memorySwitch = await screen.findByRole("switch", { name: "长期记忆" });
    await waitFor(() => expect(memorySwitch.hasAttribute("disabled")).toBe(false));
    expect(screen.queryByRole("switch", { name: "自动提取记忆" })).toBeNull();

    fireEvent.click(memorySwitch);
    const extractSwitch = await screen.findByRole("switch", { name: "自动提取记忆" });
    const dreamSwitch = screen.getByRole("switch", { name: "后台记忆整理" });
    expect(extractSwitch.getAttribute("aria-checked")).toBe("true");
    expect(dreamSwitch.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(extractSwitch);
    await waitFor(() => expect(extractSwitch.getAttribute("aria-checked")).toBe("false"));
    expect(dreamSwitch.getAttribute("aria-checked")).toBe("true");
  });

  it("validates empty submit, applies quick presets, adds and removes global permission rules, and simulates policy verdicts", async () => {
    apiMock.overrides.set("/api/settings/permissions/simulate", async init => {
      const body = JSON.parse(String(init.body)) as { tool: string; target?: string; mode?: string; scope?: string };
      expect(body.scope).toBe("global");
      return Response.json({
        tool: body.tool,
        target: body.target ?? ".env.local",
        mode: body.mode ?? "ask",
        interactionMode: "default",
        decision: "deny",
        source: "deny",
        ruleOrigin: "user",
        matchedRule: "edit_file(.env*)",
        reason: 'Blocked by user deny rule "edit_file(.env*)".',
      });
    });

    renderApp();

    await openSettingsSection("权限");
    expect(await screen.findByRole("heading", { name: "权限与安全规则" })).toBeTruthy();
    // Global Settings never shows per-project selectors, raw config paths, or refresh buttons.
    expect(screen.queryByLabelText("项目范围")).toBeNull();
    expect(screen.queryByRole("button", { name: "刷新" })).toBeNull();
    expect(screen.queryByText(/config\.yaml/)).toBeNull();

    // Submit with empty pattern validates on submit without disabling button.
    const addButton = screen.getByRole("button", { name: "添加规则" });
    expect(addButton.hasAttribute("disabled")).toBe(false);
    fireEvent.click(addButton);
    const patternInput = screen.getByLabelText("规则表达式");
    expect(patternInput.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(/请输入规则表达式/)).toBeTruthy();

    // Click quick preset "禁止修改 .env".
    const presetButton = screen.getByRole("button", { name: /禁止修改 \.env/ });
    fireEvent.click(presetButton);
    expect(await screen.findByText("edit_file(.env*)")).toBeTruthy();
    expect(presetButton.hasAttribute("disabled")).toBe(true);

    // Add a custom rule via the form.
    fireEvent.change(patternInput, { target: { value: "run_command(rm -rf *)" } });
    fireEvent.click(addButton);
    expect(await screen.findByText("run_command(rm -rf *)")).toBeTruthy();

    // Expand Policy Simulator and run a simulation.
    fireEvent.click(screen.getByRole("button", { name: "规则模拟器" }));
    const targetInput = await screen.findByLabelText("命令或文件路径");
    fireEvent.change(targetInput, { target: { value: ".env.local" } });
    fireEvent.click(screen.getByRole("button", { name: "测试规则" }));
    expect(await screen.findByText("命中全局拒绝规则")).toBeTruthy();

    // Remove the custom rule.
    fireEvent.click(screen.getByRole("button", { name: "移除规则 run_command(rm -rf *)" }));
    await waitFor(() => expect(screen.queryByText("run_command(rm -rf *)")).toBeNull());
  });

  it("edits global instructions directly, adds/toggles/tests global MCP servers, and manages global hooks without file-path clutter or refresh buttons", async () => {
    const testMock = vi.fn(async () => Response.json({
      status: {
        name: "docs",
        transport: "http",
        scope: "user",
        sourcePath: "/home/test/.alphacode/mcp.json",
        disabled: false,
        status: "connected",
        latencyMs: 24,
        tools: [
          {
            name: "search_docs",
            qualifiedName: "mcp__docs__search_docs",
            serverName: "docs",
            description: "Search docs",
            annotations: { readOnlyHint: true },
          },
        ],
      },
    }));
    apiMock.overrides.set("/api/settings/mcp/test", testMock);

    renderApp();

    // No refresh buttons or raw config file paths on Global Settings.
    expect(await screen.findByRole("heading", { name: "全局指令" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "刷新" })).toBeNull();
    expect(screen.queryByText(/\/home\/test\/\.alphacode\/AGENTS\.md/)).toBeNull();
    expect(screen.queryByText(/\/home\/test\/\.alphacode\/mcp\.json/)).toBeNull();

    // Edit & save global instructions directly in textarea.
    const instructionsBox = screen.getByRole("textbox", { name: "全局指令" });
    await waitFor(() => expect(instructionsBox.hasAttribute("disabled")).toBe(false));
    fireEvent.change(instructionsBox, { target: { value: "始终使用中文回复。" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("已保存")).toBeTruthy();

    // Add an MCP server via dialog, test connection, toggle it off, and remove it.
    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    fireEvent.change(await screen.findByLabelText("名称"), { target: { value: "docs" } });
    fireEvent.change(screen.getByLabelText("服务地址"), { target: { value: "https://mcp.example.com/mcp" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("https://mcp.example.com/mcp")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
    await waitFor(() => expect(testMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("search_docs")).toBeTruthy();
    expect(screen.getByText("1 个工具 · 24 ms")).toBeTruthy();

    const toggleSwitch = screen.getByRole("switch", { name: "启用或停用 docs" });
    fireEvent.click(toggleSwitch);
    await waitFor(() => expect(toggleSwitch.getAttribute("aria-checked")).toBe("false"));

    fireEvent.click(screen.getByRole("button", { name: "删除服务 docs" }));
    await waitFor(() => expect(screen.queryByText("https://mcp.example.com/mcp")).toBeNull());

    // Add and remove a global hook via dialog.
    fireEvent.click(screen.getByRole("button", { name: "添加钩子" }));
    fireEvent.change(await screen.findByLabelText("执行命令"), { target: { value: "bun run lint" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("bun run lint")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "删除钩子 bun run lint" }));
    await waitFor(() => expect(screen.queryByText("bun run lint")).toBeNull());

    // Settings search filters cleanly across sections.
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "PreToolUse" } });
    expect(screen.getByRole("heading", { name: "生命周期钩子" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "权限与安全规则" })).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "主题" })).toBeNull();

    fireEvent.change(search, { target: { value: "AGENTS.md" } });
    expect(screen.getByRole("heading", { name: "全局指令" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "生命周期钩子" })).toBeNull();

    fireEvent.change(search, { target: { value: "mcp.json" } });
    expect(screen.getByRole("heading", { name: "MCP 服务" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "全局指令" })).toBeNull();
  });

  it("opens per-project configuration from /projects/:projectId/settings and displays project instructions, rules, hooks, and MCP servers", async () => {
    window.history.replaceState(null, "", "/projects/alphacode-web/settings");

    apiMock.overrides.set(
      "/api/settings/permissions",
      vi.fn(async () => Response.json({
        configPath: "/home/test/.alphacode/config.yaml",
        projectId: "alphacode-web",
        projects: [{ id: "alphacode-web", name: "alphacode-web", path: "apps/alphacode-web", trusted: true }],
        user: { allow: [], ask: [], deny: [] },
        project: {
          id: "alphacode-web",
          name: "alphacode-web",
          workspaceRoot: "apps/alphacode-web",
          path: "apps/alphacode-web/.alphacode/permissions.json",
          exists: true,
          trusted: true,
          rules: { allow: ["run_command(bun test *)"], ask: [], deny: [] },
        },
        diagnostics: [],
      })),
    );

    apiMock.overrides.set(
      "/api/settings/instructions",
      vi.fn(async () => Response.json({
        projectId: "alphacode-web",
        projects: [{ id: "alphacode-web", name: "alphacode-web", path: "apps/alphacode-web", trusted: true }],
        global: { path: "/home/test/.alphacode/AGENTS.md", exists: true, bytes: 512, content: "" },
        project: {
          id: "alphacode-web",
          name: "alphacode-web",
          workspaceRoot: "apps/alphacode-web",
          sources: [
            { path: "AGENTS.md", kind: "root", bytes: 1024, active: true },
            { path: "docs/style.md", kind: "import", bytes: 400, active: true, importedFrom: "AGENTS.md" },
            {
              path: ".alphacode/rules/web.md",
              kind: "rule",
              bytes: 320,
              active: false,
              paths: ["apps/web/**/*.tsx"],
              description: "React accessibility rules",
            },
          ],
          diagnostics: [
            {
              severity: "warning",
              code: "IMPORT_NOT_FOUND",
              path: "docs/missing.md",
              detail: "Referenced from AGENTS.md.",
            },
          ],
          totalActiveBytes: 1424,
          maxBytes: 32768,
          maxDynamicBytes: 24576,
        },
      })),
    );

    apiMock.overrides.set(
      "/api/settings/hooks",
      vi.fn(async () => Response.json({
        projectId: "alphacode-web",
        projects: [{ id: "alphacode-web", name: "alphacode-web", path: "apps/alphacode-web", trusted: false }],
        hooks: [
          { id: "user-only-hook", event: "Stop", command: "echo global", source: "user" },
          { id: "proj-lint", event: "PostToolUse", matcher: "edit_file", command: "bun run lint", source: "project" },
        ],
        sources: [
          { source: "user", path: "/home/test/.alphacode/hooks.json", exists: true, trusted: true, loaded: 1 },
          { source: "project", path: "apps/alphacode-web/.alphacode/hooks.json", exists: true, trusted: false, loaded: 0 },
        ],
        diagnostics: [
          {
            severity: "warning",
            code: "HOOK_UNTRUSTED_PROJECT",
            path: "apps/alphacode-web/.alphacode/hooks.json",
            detail: "Project is not in skills.trustedProjects",
          },
        ],
      })),
    );

    apiMock.overrides.set(
      "/api/settings/mcp",
      vi.fn(async () => Response.json({
        userConfigPath: "/home/test/.alphacode/mcp.json",
        projectId: "alphacode-web",
        projects: [{ id: "alphacode-web", name: "alphacode-web", path: "apps/alphacode-web", trusted: false }],
        servers: [
          {
            name: "global-docs",
            transport: "http",
            scope: "user",
            sourcePath: "/home/test/.alphacode/mcp.json",
            disabled: false,
            trusted: true,
            url: "https://mcp.example.com/mcp",
          },
          {
            name: "repo-tool",
            transport: "stdio",
            scope: "project",
            sourcePath: "apps/alphacode-web/.alphacode/mcp.json",
            disabled: false,
            trusted: false,
            command: "node",
            args: ["server.js"],
          },
        ],
        sources: [
          { scope: "user", path: "/home/test/.alphacode/mcp.json", exists: true, trusted: true, loaded: 1 },
          { scope: "project", path: "apps/alphacode-web/.alphacode/mcp.json", exists: true, trusted: false, loaded: 0 },
        ],
        diagnostics: [
          {
            severity: "warning",
            code: "MCP_PROJECT_UNTRUSTED",
            path: "apps/alphacode-web/.alphacode/mcp.json",
            detail: "Skipped 1 project MCP server(s).",
          },
        ],
      })),
    );

    renderApp();

    // Project header + project-scoped sections render cleanly without refresh buttons.
    expect(await screen.findByRole("heading", { level: 1, name: "alphacode-web" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "刷新" })).toBeNull();
    expect(await screen.findByRole("heading", { name: "项目指令与分层规则" })).toBeTruthy();
    expect(await screen.findByText("docs/style.md")).toBeTruthy();
    expect(screen.getByText(".alphacode/rules/web.md")).toBeTruthy();
    expect(screen.getByText("apps/web/**/*.tsx")).toBeTruthy();
    expect(screen.getByText("React accessibility rules")).toBeTruthy();
    expect(screen.getByText("按路径激活")).toBeTruthy();
    expect(screen.getByText(/IMPORT_NOT_FOUND/)).toBeTruthy();

    // Project permission rule appears.
    expect(screen.getByRole("heading", { name: "项目权限规则" })).toBeTruthy();
    expect(await screen.findByText("run_command(bun test *)")).toBeTruthy();

    // Project hooks show project hook & untrusted diagnostic, and exclude global-only hook.
    expect(screen.getByRole("heading", { name: "项目生命周期钩子" })).toBeTruthy();
    expect(await screen.findByText("proj-lint")).toBeTruthy();
    expect(screen.getByText("HOOK_UNTRUSTED_PROJECT")).toBeTruthy();
    expect(screen.queryByText("user-only-hook")).toBeNull();

    // Project MCP shows project server & untrusted diagnostic, and excludes global-only server.
    expect(screen.getByRole("heading", { name: "项目 MCP 服务" })).toBeTruthy();
    expect(await screen.findByText("repo-tool")).toBeTruthy();
    expect(screen.getByText(/MCP_PROJECT_UNTRUSTED/)).toBeTruthy();
    expect(screen.queryByText("global-docs")).toBeNull();

    // Clicking "全局设置" navigates to /settings.
    fireEvent.click(screen.getByRole("button", { name: "全局设置" }));
    expect(await screen.findByRole("heading", { name: "常规" })).toBeTruthy();
    expect(window.location.pathname).toBe("/settings");
  });
});
