import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app";
import type { DesktopAppUpdateState, DesktopCommand } from "@/components/desktop-titlebar";
import { AppProviders } from "@/components/providers";
import { mockSessionApi } from "./fixtures/session-api";

function installDesktopUpdaterMock(initialState: DesktopAppUpdateState) {
  let current = initialState;
  const stateListeners = new Set<(state: DesktopAppUpdateState) => void>();
  const commandListeners = new Set<(command: DesktopCommand) => void>();

  const emitState = (next: DesktopAppUpdateState) => {
    current = next;
    stateListeners.forEach(listener => listener(next));
  };

  const emitCommand = (command: DesktopCommand) => {
    commandListeners.forEach(listener => listener(command));
  };

  const updater = {
    getState: vi.fn(async () => current),
    onStateChange: vi.fn((listener: (state: DesktopAppUpdateState) => void) => {
      stateListeners.add(listener);
      return () => { stateListeners.delete(listener); };
    }),
    checkForUpdates: vi.fn(async () => current),
    downloadUpdate: vi.fn(async () => current),
    cancelDownload: vi.fn(async () => current),
    openReleasePage: vi.fn(async () => true),
    revealDownload: vi.fn(async () => true),
    dismiss: vi.fn(async () => {
      emitState({ ...current, dismissed: true });
      return current;
    }),
    skipVersion: vi.fn(async () => {
      emitState({ ...current, skippedVersion: current.latestVersion, dismissed: true });
      return current;
    }),
    setAutoCheck: vi.fn(async (enabled: boolean) => {
      emitState({ ...current, autoCheck: enabled });
      return current;
    }),
  };

  window.alphacodeDesktop = {
    platform: "win32",
    setAppearance: vi.fn(),
    onCommand: vi.fn((listener: (command: DesktopCommand) => void) => {
      commandListeners.add(listener);
      return () => { commandListeners.delete(listener); };
    }),
    updater,
  };

  return { updater, emitState, emitCommand };
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  mockSessionApi();
});

afterEach(() => {
  delete window.alphacodeDesktop;
});

describe("Desktop app auto-update UI", () => {
  it("renders no update banner or settings card in plain browser mode", async () => {
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("textbox", { name: "消息草稿" });
    expect(screen.queryByRole("status", { name: "应用更新通知" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    await screen.findByRole("heading", { name: "常规" });
    expect(screen.queryByRole("heading", { name: "应用更新" })).toBeNull();
  });

  it("prompts the user when a new version is available, supports dismiss, details dialog, download, and reveal", async () => {
    const mock = installDesktopUpdaterMock({
      status: "available",
      currentVersion: "0.1.15",
      latestVersion: "0.1.16",
      releaseName: "AlphaCode v0.1.16",
      releaseNotes: "- Faster startup\n- Auto update check",
      releaseUrl: "https://github.com/zienqian/alpha/releases/tag/v0.1.16",
      publishedAt: "2026-12-30T06:00:00Z",
      assetName: "alphacode-app-win32-x64.tar.gz",
      assetSize: 42 * 1024 * 1024,
      hasDirectDownload: true,
      autoCheck: true,
      dismissed: false,
      manualCheck: false,
    });

    render(<AppProviders><App /></AppProviders>);

    // Floating prompt appears automatically when an update is available.
    const banner = await screen.findByRole("status", { name: "应用更新通知" });
    expect(banner.textContent).toContain("发现新版本 v0.1.16");
    expect(banner.textContent).toContain("v0.1.15 → v0.1.16");

    // Dismissing hides the floating banner while keeping the sidebar update icon accessible.
    fireEvent.click(screen.getByRole("button", { name: "稍后提醒" }));
    await waitFor(() => expect(screen.queryByRole("status", { name: "应用更新通知" })).toBeNull());
    expect(mock.updater.dismiss).toHaveBeenCalledTimes(1);

    // Clicking the sidebar update icon opens the update details dialog with release notes.
    fireEvent.click(screen.getByRole("button", { name: "有新版本可用（v0.1.16）" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("发现新版本 v0.1.16");
    expect(dialog.textContent).toContain("Faster startup");

    // Clicking Download triggers updater.downloadUpdate().
    fireEvent.click(screen.getByRole("button", { name: "下载更新" }));
    await waitFor(() => expect(mock.updater.downloadUpdate).toHaveBeenCalledTimes(1));

    // Streaming progress state renders progress and cancel action.
    act(() => {
      mock.emitState({
        status: "downloading",
        currentVersion: "0.1.15",
        latestVersion: "0.1.16",
        releaseUrl: "https://github.com/zienqian/alpha/releases/tag/v0.1.16",
        hasDirectDownload: true,
        downloadedBytes: 21 * 1024 * 1024,
        totalBytes: 42 * 1024 * 1024,
        autoCheck: true,
        dismissed: false,
        manualCheck: false,
      });
    });
    expect(await screen.findByText(/50%/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "取消" }));
    await waitFor(() => expect(mock.updater.cancelDownload).toHaveBeenCalledTimes(1));

    // Downloaded state displays SHA-256 verification badge and opens folder.
    act(() => {
      mock.emitState({
        status: "downloaded",
        currentVersion: "0.1.15",
        latestVersion: "0.1.16",
        releaseUrl: "https://github.com/zienqian/alpha/releases/tag/v0.1.16",
        hasDirectDownload: true,
        downloadedPath: "/tmp/alphacode-app-win32-x64-v0.1.16.tar.gz",
        checksumVerified: true,
        autoCheck: true,
        dismissed: false,
        manualCheck: false,
      });
    });
    expect(await screen.findByText("SHA-256 校验通过")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开所在文件夹" }));
    expect(mock.updater.revealDownload).toHaveBeenCalledTimes(1);
  });

  it("opens the update dialog on menu command and lets users manage auto-check in Settings", async () => {
    const mock = installDesktopUpdaterMock({
      status: "up-to-date",
      currentVersion: "0.1.15",
      latestVersion: "0.1.15",
      hasDirectDownload: false,
      autoCheck: true,
      dismissed: false,
      manualCheck: true,
    });

    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("textbox", { name: "消息草稿" });

    // Triggering menu "Check for Updates…" opens the dialog immediately.
    act(() => {
      mock.emitCommand("check-for-updates");
    });
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("当前已是最新版本");
    expect(dialog.textContent).toContain("v0.1.15");

    // Close dialog and open Settings -> General -> App updates.
    const [closeButton] = screen.getAllByRole("button", { name: "关闭" });
    expect(closeButton).toBeTruthy();
    if (closeButton) fireEvent.click(closeButton);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    await screen.findByRole("heading", { name: "应用更新" });
    expect(screen.getByText("AlphaCode v0.1.15")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    expect(mock.updater.checkForUpdates).toHaveBeenCalledTimes(1);

    const autoCheckSwitch = screen.getByRole("switch", { name: "自动检查更新" });
    expect(autoCheckSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(autoCheckSwitch);
    await waitFor(() => expect(mock.updater.setAutoCheck).toHaveBeenCalledWith(false));

    // Search filters to the updates section cleanly.
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "更新" } });
    expect(screen.getByRole("heading", { name: "应用更新" })).toBeTruthy();
  });
});
