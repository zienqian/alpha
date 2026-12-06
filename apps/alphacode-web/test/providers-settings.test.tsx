import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { mockSessionApi } from "./fixtures/session-api";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  localStorage.removeItem("alphacode-theme");
  mockSessionApi();
});

const renderApp = () => render(<AppProviders><App /></AppProviders>);

describe("Phase 1: Settings Models & Providers and Composer Model/Effort Picker", () => {
  it("adds a custom provider with masked key, discovers /models, sets default, and deletes it in Settings", async () => {
    window.history.replaceState(null, "", "/settings");
    renderApp();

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
    expect(await screen.findByRole("heading", { name: "模型与服务商" })).toBeTruthy();
    expect(window.location.pathname).toBe("/settings");
  });
});
