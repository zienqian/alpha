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

describe("Settings Governance Workbench (Memory sub-toggles, Permission Rules, Simulator & Lifecycle Hooks)", () => {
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
      const body = JSON.parse(String(init.body)) as { tool: string; target?: string; mode?: string };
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

    expect(await screen.findByRole("heading", { name: "权限与安全规则" })).toBeTruthy();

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

  it("displays lifecycle hooks grouped by event, diagnostics, and supports refresh & Settings search filtering", async () => {
    const fetchHooks = vi.fn(() =>
      Response.json({
        projectId: "proj-1",
        projects: [{ id: "proj-1", name: "alpha", path: "/repo/alpha", trusted: false }],
        hooks: [
          {
            id: "guard-env",
            event: "PreToolUse",
            matcher: "edit_file",
            command: "bun scripts/check-env.ts",
            timeoutMs: 15000,
            failClosed: true,
            source: "user",
          },
          {
            id: "notify-done",
            event: "Stop",
            command: "echo finished",
            source: "user",
          },
        ],
        sources: [
          { source: "user", path: "/home/test/.alphacode/hooks.json", exists: true, trusted: true, loaded: 2 },
          { source: "project", path: "/repo/alpha/.alphacode/hooks.json", exists: true, trusted: false, loaded: 0 },
        ],
        diagnostics: [
          {
            severity: "warning",
            code: "HOOK_UNTRUSTED_PROJECT",
            path: "/repo/alpha/.alphacode/hooks.json",
            detail: "Project is not in skills.trustedProjects",
          },
        ],
      }),
    );
    apiMock.overrides.set("/api/settings/hooks", fetchHooks);

    renderApp();

    expect(await screen.findByRole("heading", { name: "生命周期钩子" })).toBeTruthy();
    expect(await screen.findByText("guard-env")).toBeTruthy();
    expect(screen.getByText("bun scripts/check-env.ts")).toBeTruthy();
    expect(screen.getByText("失败拦截")).toBeTruthy();
    expect(screen.getByText("15 秒超时")).toBeTruthy();
    expect(screen.getByText("HOOK_UNTRUSTED_PROJECT")).toBeTruthy();
    expect(screen.getByText("已跳过（未信任）")).toBeTruthy();

    // Refresh triggers another fetch.
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(fetchHooks.mock.calls.length).toBeGreaterThanOrEqual(2));

    // Settings search filters down cleanly to Lifecycle Hooks.
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "PreToolUse" } });
    expect(screen.getByRole("heading", { name: "生命周期钩子" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "权限与安全规则" })).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "主题" })).toBeNull();

    // Searching bilingual governance term isolates Permissions & Safety Rules.
    fireEvent.change(search, { target: { value: "规则模拟器" } });
    expect(screen.getByRole("heading", { name: "权限与安全规则" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "生命周期钩子" })).toBeNull();
  });

  it("displays hierarchical project instructions, @imports, path-scoped rules, diagnostics, and filters via Settings search", async () => {
    const fetchInstructions = vi.fn(() =>
      Response.json({
        projectId: "proj-1",
        projects: [{ id: "proj-1", name: "alpha", path: "/repo/alpha", trusted: true }],
        global: {
          path: "/home/test/.alphacode/AGENTS.md",
          exists: true,
          bytes: 512,
        },
        project: {
          id: "proj-1",
          name: "alpha",
          workspaceRoot: "/repo/alpha",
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
      }),
    );
    apiMock.overrides.set("/api/settings/instructions", fetchInstructions);

    renderApp();

    expect(await screen.findByRole("heading", { name: "项目指令与分层规则" })).toBeTruthy();
    expect(await screen.findByText("docs/style.md")).toBeTruthy();
    expect(screen.getByText(".alphacode/rules/web.md")).toBeTruthy();
    expect(screen.getByText("apps/web/**/*.tsx")).toBeTruthy();
    expect(screen.getByText("React accessibility rules")).toBeTruthy();
    expect(screen.getByText("按路径激活")).toBeTruthy();
    expect(screen.getByText(/IMPORT_NOT_FOUND/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "刷新项目指令" }));
    await waitFor(() => expect(fetchInstructions.mock.calls.length).toBeGreaterThanOrEqual(2));

    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "AGENTS.md" } });
    expect(screen.getByRole("heading", { name: "项目指令与分层规则" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "生命周期钩子" })).toBeNull();
  });

  it("renders MCP servers, shows untrusted badges, and tests live connections in Settings", async () => {
    apiMock.overrides.set(
      "/api/settings/mcp",
      vi.fn(async () => Response.json({
        userConfigPath: "/home/test/.alphacode/mcp.json",
        projectId: "proj-1",
        projects: [{ id: "proj-1", name: "alpha", path: "/repo/alpha", trusted: false }],
        servers: [
          {
            name: "docs",
            transport: "http",
            scope: "user",
            sourcePath: "/home/test/.alphacode/mcp.json",
            disabled: false,
            trusted: true,
            url: "https://mcp.example.com/mcp",
            headerKeys: ["Authorization"],
          },
          {
            name: "repo-tool",
            transport: "stdio",
            scope: "project",
            sourcePath: "/repo/alpha/.alphacode/mcp.json",
            disabled: false,
            trusted: false,
            command: "node",
            args: ["server.js"],
          },
        ],
        sources: [
          { scope: "user", path: "/home/test/.alphacode/mcp.json", exists: true, trusted: true, loaded: 1 },
          { scope: "project", path: "/repo/alpha/.alphacode/mcp.json", exists: true, trusted: false, loaded: 0 },
        ],
        diagnostics: [
          {
            severity: "warning",
            code: "MCP_PROJECT_UNTRUSTED",
            path: "/repo/alpha/.alphacode/mcp.json",
            detail: "Skipped 1 project MCP server(s).",
          },
        ],
      })),
    );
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

    expect(await screen.findByRole("heading", { name: "MCP 服务" })).toBeTruthy();
    expect(await screen.findByText("docs")).toBeTruthy();
    expect(screen.getByText("repo-tool")).toBeTruthy();
    expect(screen.getByText("请求头：Authorization")).toBeTruthy();
    expect(screen.getByText(/MCP_PROJECT_UNTRUSTED/)).toBeTruthy();

    // Only the trusted enabled server gets a Test connection button.
    const testButtons = screen.getAllByRole("button", { name: "测试连接" });
    expect(testButtons).toHaveLength(1);
    fireEvent.click(testButtons[0]!);

    await waitFor(() => expect(testMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("search_docs")).toBeTruthy();
    expect(screen.getByText("只读")).toBeTruthy();
    expect(screen.getByText("1 个工具 · 24 ms")).toBeTruthy();

    // Settings search filters to MCP section cleanly.
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "mcp.json" } });
    expect(screen.getByRole("heading", { name: "MCP 服务" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "生命周期钩子" })).toBeNull();
  });
});
