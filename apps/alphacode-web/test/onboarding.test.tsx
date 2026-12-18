import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProviders } from "@/components/providers";
import { OnboardingLanding } from "@/features/onboarding/onboarding-landing";
import { mockSessionApi } from "./fixtures/session-api";

beforeEach(() => {
  localStorage.removeItem("alphacode-theme");
});

describe("Onboarding Landing", () => {
  it("renders provider onboarding form and allows skipping into the workspace", async () => {
    const api = mockSessionApi();
    const onFinished = vi.fn();
    api.overrides.set("/api/settings/onboarding/dismiss", () => Response.json({
      presetModels: [],
      providers: [],
      hasConfiguredProvider: false,
      onboardingDismissed: true,
      needsOnboarding: false,
    }));

    render(
      <AppProviders>
        <OnboardingLanding onFinished={onFinished} />
      </AppProviders>,
    );

    expect(await screen.findByRole("heading", { name: "配置你的 AI 模型" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "使用自己的 API Key 或本地模型" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "稍后配置，先进入工作区" }));
    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
    expect(onFinished.mock.calls[0]?.[0]).toMatchObject({
      onboardingDismissed: true,
      needsOnboarding: false,
    });
  });

  it("saves a provider from onboarding and calls onFinished with the updated catalog", async () => {
    const api = mockSessionApi();
    const onFinished = vi.fn();
    let savedBody: Record<string, unknown> | undefined;

    api.overrides.set("/api/settings/providers", init => {
      savedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return Response.json({
        defaultProviderId: "ollama",
        defaultModelId: "qwen2.5-coder:14b",
        presetModels: [],
        providers: [
          {
            id: "ollama",
            name: "Ollama",
            adapter: "openai-completions",
            baseURL: "http://127.0.0.1:11434/v1",
            authKind: "none",
            authConfigured: true,
            models: [{ id: "qwen2.5-coder:14b" }],
          },
        ],
        hasConfiguredProvider: true,
        onboardingDismissed: false,
        needsOnboarding: false,
      });
    });

    render(
      <AppProviders>
        <OnboardingLanding onFinished={onFinished} />
      </AppProviders>,
    );

    expect(await screen.findByRole("heading", { name: "配置你的 AI 模型" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ollama（本地）" }));
    fireEvent.click(screen.getByRole("button", { name: "保存并开始" }));

    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
    expect(savedBody).toMatchObject({
      id: "ollama",
      authKind: "none",
      setDefaultModelId: "qwen2.5-coder:14b",
    });
  });
});
