import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app";
import type { DesktopCommand } from "@/components/desktop-titlebar";
import { AppProviders } from "@/components/providers";
import {
  formatCompactShortcut,
  formatShortcutKeys,
  isEditableTarget,
  matchWorkspaceShortcut,
} from "@/lib/keyboard";
import { mockSessionApi } from "./fixtures/session-api";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  mockSessionApi();
});

afterEach(() => {
  cleanup();
  delete window.alphacodeDesktop;
});

describe("keyboard shortcut helpers", () => {
  it("formats platform-aware keycaps for macOS and Windows/Linux", () => {
    expect(formatShortcutKeys(["Mod", "Shift", "D"], true)).toEqual(["⌘", "⇧", "D"]);
    expect(formatCompactShortcut(["Mod", "Shift", "D"], true)).toBe("⌘⇧D");
    expect(formatShortcutKeys(["Mod", "Shift", "D"], false)).toEqual(["Ctrl", "Shift", "D"]);
    expect(formatCompactShortcut(["Mod", "Shift", "D"], false)).toBe("Ctrl+Shift+D");
    expect(formatCompactShortcut(["Mod", "K"], true)).toBe("⌘K");
    expect(formatCompactShortcut(["Mod", "K"], false)).toBe("Ctrl+K");
  });

  it("matches global workspace chords and guards IME, repeats, editable inputs, and modals", () => {
    expect(matchWorkspaceShortcut({ key: "k", ctrlKey: true })).toBe("command-palette");
    expect(matchWorkspaceShortcut({ key: ",", metaKey: true })).toBe("open-settings");
    expect(matchWorkspaceShortcut({ key: "/", ctrlKey: true })).toBe("keyboard-shortcuts");
    expect(matchWorkspaceShortcut({ key: "D", ctrlKey: true, shiftKey: true })).toBe("toggle-diff");
    expect(matchWorkspaceShortcut({ key: "N", metaKey: true, shiftKey: true })).toBe("new-chat");
    expect(matchWorkspaceShortcut({ key: "?" }, { inEditable: false, modalOpen: false })).toBe("keyboard-shortcuts");

    expect(matchWorkspaceShortcut({ key: "?" }, { inEditable: true, modalOpen: false })).toBeNull();
    expect(matchWorkspaceShortcut({ key: "?" }, { inEditable: false, modalOpen: true })).toBeNull();
    expect(matchWorkspaceShortcut({ key: "k", ctrlKey: true, isComposing: true })).toBeNull();
    expect(matchWorkspaceShortcut({ key: "k", ctrlKey: true, keyCode: 229 })).toBeNull();
    expect(matchWorkspaceShortcut({ key: "k", ctrlKey: true, repeat: true })).toBeNull();
    expect(matchWorkspaceShortcut({ key: "k", ctrlKey: true, altKey: true })).toBeNull();
  });

  it("detects editable targets accurately", () => {
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const editableDiv = document.createElement("div");
    editableDiv.setAttribute("role", "textbox");
    const button = document.createElement("button");

    expect(isEditableTarget(input)).toBe(true);
    expect(isEditableTarget(textarea)).toBe(true);
    expect(isEditableTarget(editableDiv)).toBe(true);
    expect(isEditableTarget(button)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe("workspace command palette, keyboard shortcuts, and desktop bridge", () => {
  it("opens and closes the keyboard shortcuts dialog via Ctrl+/, ?, and the sidebar trigger while ignoring ? inside inputs", async () => {
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });

    const composer = screen.getByRole("textbox", { name: "消息草稿" });
    composer.focus();
    fireEvent.keyDown(composer, { key: "?" });
    expect(screen.queryByRole("dialog", { name: "快捷键" })).toBeNull();

    fireEvent.keyDown(window, { key: "/", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "快捷键" });
    expect(screen.getByText("打开命令面板与会话搜索")).toBeTruthy();
    expect(screen.getByText("工作区与导航")).toBeTruthy();

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "快捷键" })).toBeNull());

    fireEvent.keyDown(document.body, { key: "?" });
    expect(await screen.findByRole("dialog", { name: "快捷键" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "快捷键" })).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "快捷键" }));
    expect(await screen.findByRole("dialog", { name: "快捷键" })).toBeTruthy();
  });

  it("runs expanded workspace commands from the Ctrl+K command palette", async () => {
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });

    // Open keyboard shortcuts via command palette without stacking dialogs
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = screen.getByRole("combobox", { name: "搜索会话内容" });
    fireEvent.change(input, { target: { value: "shortcuts" } });
    fireEvent.click(await screen.findByRole("option", { name: /查看快捷键/ }));
    await screen.findByRole("dialog", { name: "快捷键" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "搜索会话" })).toBeNull());
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Cycle theme via command palette and announce polite status
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    fireEvent.change(screen.getByRole("combobox", { name: "搜索会话内容" }), { target: { value: "theme" } });
    fireEvent.click(await screen.findByRole("option", { name: /切换外观主题/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(localStorage.getItem("alphacode-theme")).toBe("light"));
    expect(await screen.findByText("已切换为浅色主题")).toBeTruthy();

    // Navigate to settings via Ctrl+,
    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    await waitFor(() => expect(window.location.pathname).toBe("/settings"));
  });

  it("dispatches Electron desktop menu commands via alphacodeDesktop.onCommand and cleans up on unmount", async () => {
    let listener: ((command: DesktopCommand) => void) | undefined;
    const unsubscribe = vi.fn(() => { listener = undefined; });
    window.alphacodeDesktop = {
      platform: "darwin",
      setAppearance: vi.fn(),
      onCommand: (cb) => {
        listener = cb;
        return unsubscribe;
      },
    };

    const view = render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    expect(listener).toBeDefined();

    listener?.("keyboard-shortcuts");
    expect(await screen.findByRole("dialog", { name: "快捷键" })).toBeTruthy();

    listener?.("open-project");
    expect(await screen.findByRole("dialog", { name: "创建项目" })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "快捷键" })).toBeNull());

    listener?.("open-settings");
    await waitFor(() => expect(window.location.pathname).toBe("/settings"));

    view.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
