import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { ContextUsageIndicator } from "@/features/sessions/context-usage";
import { SessionApproval } from "@/features/sessions/session-approval";
import { mockSessionApi } from "./fixtures/session-api";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  localStorage.removeItem("alphacode-theme");
});

const renderApp = () => render(<AppProviders><App /></AppProviders>);

describe("Phase 2: Plan mode, Fork & Rewind, Session usage, and Allow & Auto approval", () => {
  it("keeps Plan chip hidden in default mode, activates via Shift+Tab, and dismisses on click", async () => {
    const api = mockSessionApi();
    renderApp();

    // Open a saved session and wait for it to finish connecting
    fireEvent.click(await screen.findByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "开发约定" }, { timeout: 5000 });
    const modelBtn = await screen.findByRole("button", { name: /切换模型：offline-model/ });
    await waitFor(() => expect((modelBtn as HTMLButtonElement).disabled).toBe(false));

    // In default mode, no permanent Build/Plan button clutters the composer bar
    expect(screen.queryByRole("button", { name: /切回执行模式/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /切换为只读规划模式/ })).toBeNull();

    // Shift+Tab inside the editor activates Plan mode and reveals the dismissible Plan chip
    const editor = screen.getByRole("textbox", { name: "消息草稿" });
    fireEvent.keyDown(editor, { key: "Tab", shiftKey: true });
    const activePlanButton = await screen.findByRole("button", { name: /切回执行模式/ });
    expect(activePlanButton.getAttribute("aria-pressed")).toBe("true");
    expect(api.fetch.mock.calls.some(([url, init]) => String(url).endsWith("/interaction-mode") && String(init?.body).includes('"plan"'))).toBe(true);

    // Clicking the active Plan chip exits Plan mode and hides the chip again
    await waitFor(() => expect((activePlanButton as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(activePlanButton);
    await waitFor(() => expect(screen.queryByRole("button", { name: /切回执行模式/ })).toBeNull());
  });

  it("forks from a user message and rewinds a turn back into the composer with confirmation", async () => {
    const api = mockSessionApi();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "开发约定" }, { timeout: 5000 });

    // Click Rewind on the first user message -> opens confirmation dialog -> restores prompt to composer
    const rewindButtons = screen.getAllByRole("button", { name: "回退并重新编辑" });
    expect(rewindButtons.length).toBeGreaterThan(0);
    const firstRewind = rewindButtons[0] as HTMLButtonElement | undefined;
    if (!firstRewind) throw new Error("Expected rewind button");
    await waitFor(() => expect(firstRewind.disabled).toBe(false));
    fireEvent.click(firstRewind);

    expect(await screen.findByText("回退到这条提问之前？")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "回退并编辑" }));

    await waitFor(() => expect(api.fetch.mock.calls.some(([url]) => String(url).endsWith("/rewind"))).toBe(true));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "消息草稿" }).textContent?.trim().length).toBeGreaterThan(0));

    // Switch to another saved session and fork from a user message
    fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
    const forkButtons = await screen.findAllByRole("button", { name: "从此处分叉新会话" });
    const firstFork = forkButtons[0] as HTMLButtonElement | undefined;
    if (!firstFork) throw new Error("Expected fork button");
    await waitFor(() => expect(firstFork.disabled).toBe(false));
    fireEvent.click(firstFork);

    await waitFor(() => expect(api.fetch.mock.calls.some(([url]) => String(url).endsWith("/fork"))).toBe(true));
    const forkCall = api.fetch.mock.calls.find(([url]) => String(url).endsWith("/fork"));
    expect(JSON.parse(String(forkCall?.[1]?.body))).toMatchObject({ upToUserMessageId: "layout-request", turnCount: 1 });
    await waitFor(() => expect(screen.getByRole("button", { name: "搭建前端工作区 (fork)" })).toBeTruthy());
    expect(await screen.findByRole("heading", { name: "一个简单、专注的工作区" })).toBeTruthy();
  });

  it("displays cumulative session usage inside ContextUsageIndicator popover", async () => {
    render(
      <AppProviders>
        <ContextUsageIndicator
          usage={{
            modelId: "deepseek-chat",
            contextWindow: 200_000,
            windowSource: "model",
            tokens: { system: 4000, tools: 6000, messages: 18000, total: 28000 },
          }}
          sessionUsage={{ inputTokens: 42800, outputTokens: 9600, totalTokens: 52400, turns: 6 }}
        />
      </AppProviders>,
    );

    fireEvent.click(screen.getByRole("button", { name: /查看上下文用量/ }));
    expect(await screen.findByText("本会话累计消耗")).toBeTruthy();
    expect(screen.getByText("6 轮")).toBeTruthy();
    expect(screen.getByText(/42\.8K/)).toBeTruthy();
    expect(screen.getByText(/9\.6K/)).toBeTruthy();
  });

  it("renders Allow & Auto button on SessionApproval when ask mode callback is provided", () => {
    let allowAutoClicked = false;
    let allowOnceClicked = false;
    render(
      <AppProviders>
        <SessionApproval
          approval={{ name: "run_command", preview: { type: "command", shell: "pwsh", cwd: "/repo", command: "bun test" } }}
          disabled={false}
          onAnswer={allow => { if (allow) allowOnceClicked = true; }}
          onAllowAuto={() => { allowAutoClicked = true; }}
        />
      </AppProviders>,
    );

    fireEvent.click(screen.getByRole("button", { name: "允许并切自动" }));
    expect(allowAutoClicked).toBe(true);
    expect(allowOnceClicked).toBe(false);
  });
});
