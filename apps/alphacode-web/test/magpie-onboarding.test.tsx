import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { mockSessionApi } from "./fixtures/session-api";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  localStorage.removeItem("alphacode-theme");
});

const renderApp = () => render(<AppProviders><App /></AppProviders>);

describe("Onboarding Landing and Magpie auto-discovery", () => {
  it("shows onboarding landing when unconfigured, displays privacy notice for uninstalled Magpie, and allows skipping", async () => {
    const api = mockSessionApi();
    let catalog = {
      presetModels: [],
      providers: [],
      hasConfiguredProvider: false,
      onboardingDismissed: false,
      needsOnboarding: true,
    };
    api.overrides.set("/api/settings/providers", () => Response.json(catalog));
    api.overrides.set("/api/settings/onboarding/dismiss", () => {
      catalog = { ...catalog, onboardingDismissed: true, needsOnboarding: false };
      return Response.json(catalog);
    });

    renderApp();

    expect(await screen.findByRole("heading", { name: "配置你的 AI 模型" })).toBeTruthy();
    expect(await screen.findByText(/GitHub Releases 下载开源 Magpie CLI/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "一键安装并发现额度" })).toBeTruthy();

    // Skipping dismisses onboarding and loads the main workspace
    fireEvent.click(screen.getByRole("button", { name: "稍后配置，先进入工作区" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "配置你的 AI 模型" })).toBeNull());
  });

  it("shows manual install fallback when Magpie automatic install fails", async () => {
    const api = mockSessionApi();
    api.overrides.set("/api/settings/providers", () => Response.json({
      presetModels: [],
      providers: [],
      hasConfiguredProvider: false,
      onboardingDismissed: false,
      needsOnboarding: true,
    }));
    api.overrides.set("/api/settings/magpie/install", () => Response.json({
      phase: "failed",
      downloadedBytes: 0,
      errorCode: "DOWNLOAD_FAILED",
      installCommand: "curl -fsSL https://usemagpie.ai/install.sh | sh",
    }, { status: 202 }));

    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "一键安装并发现额度" }));
    expect(await screen.findByText(/自动下载失败/)).toBeTruthy();
    expect(screen.getByText("curl -fsSL https://usemagpie.ai/install.sh | sh")).toBeTruthy();
  });

  it("auto-discovers running Magpie quotas, connects models, and displays quota badge in model picker", async () => {
    const api = mockSessionApi();
    let catalog: Record<string, unknown> = {
      presetModels: [],
      providers: [],
      hasConfiguredProvider: false,
      onboardingDismissed: false,
      needsOnboarding: true,
    };
    let connected = false;

    api.overrides.set("/api/settings/providers", () => Response.json(catalog));
    api.overrides.set("/api/settings/magpie/status", () => Response.json({
      state: "running",
      source: "user",
      baseURL: "http://127.0.0.1:3425/v1",
      managedByApp: false,
      alreadyConnected: connected,
      installCommand: "curl -fsSL https://usemagpie.ai/install.sh | sh",
    }));
    api.overrides.set("/api/settings/magpie/overview", () => Response.json({
      status: {
        state: "running",
        source: "user",
        baseURL: "http://127.0.0.1:3425/v1",
        managedByApp: false,
        alreadyConnected: connected,
        installCommand: "curl -fsSL https://usemagpie.ai/install.sh | sh",
      },
      providers: [
        {
          provider: "claude",
          name: "Claude Max",
          kind: "subscription",
          status: "ok",
          windows: [{ label: "5h", remainingPercent: 78 }],
        },
      ],
      models: ["claude/claude-sonnet-4", "codex/gpt-5.4"],
      fetchedAt: "2026-12-12T10:00:00.000Z",
    }));
    api.overrides.set("/api/settings/magpie/connect", () => {
      connected = true;
      catalog = {
        defaultProviderId: "magpie",
        defaultModelId: "claude/claude-sonnet-4",
        presetModels: [],
        providers: [
          {
            id: "magpie",
            name: "Magpie",
            adapter: "openai-completions",
            baseURL: "http://127.0.0.1:3425/v1",
            authKind: "none",
            authConfigured: true,
            models: [{ id: "claude/claude-sonnet-4" }, { id: "codex/gpt-5.4" }],
          },
        ],
        hasConfiguredProvider: true,
        onboardingDismissed: false,
        needsOnboarding: false,
      };
      return Response.json(catalog);
    });

    renderApp();

    // Discovered quota card and models appear on Onboarding Landing
    expect(await screen.findByText("Claude Max")).toBeTruthy();
    expect(screen.getByText("剩余 78%")).toBeTruthy();
    expect(screen.getAllByText("claude/claude-sonnet-4").length).toBeGreaterThanOrEqual(1);

    // One-click connect enters the main workspace
    fireEvent.click(screen.getByRole("button", { name: "一键接入并使用" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "配置你的 AI 模型" })).toBeNull());

    // Open a saved session and check quota badge in the composer model picker
    fireEvent.click(await screen.findByRole("button", { name: "项目说明与约定" }));
    const modelTrigger = await screen.findByRole("button", { name: /切换模型：offline-model/ });
    fireEvent.click(modelTrigger);

    expect(await screen.findByText("claude/claude-sonnet-4")).toBeTruthy();
    expect(await screen.findByText("78%")).toBeTruthy();
  });
});
