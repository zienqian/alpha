import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chooseSelect } from "./select";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { languageStorageKey } from "@/i18n/provider";
import { mockSessionApi } from "./fixtures/session-api";
import { replaceDraft } from "./fixtures/draft-editor";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  localStorage.removeItem("alphacode-theme");
  mockSessionApi();
});

const renderApp = () => render(<AppProviders><App /></AppProviders>);
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

describe("Workspace settings and navigation", () => {
  it("applies appearance mode changes immediately and keeps drafts", async () => {
    renderApp();
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    replaceDraft(screen.getByRole("textbox", { name: "消息草稿" }), "切换主题时保留草稿");
    fireEvent.click(button("设置"));
    fireEvent.click(await screen.findByRole("radio", { name: "深色" }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(localStorage.getItem("alphacode-theme")).toBe("dark");
    expect(screen.queryByRole("button", { name: "返回对话" })).toBeNull();
    fireEvent.click(button("后退"));
    expect((await screen.findByRole("textbox", { name: "消息草稿" })).textContent).toBe("切换主题时保留草稿");
  });

  it("filters only settings by translated labels and options, and clears empty results", async () => {
    window.history.replaceState(null, "", "/settings");
    renderApp();
    const search = await screen.findByRole<HTMLInputElement>("searchbox", { name: "搜索设置" });
    expect(document.activeElement).not.toBe(search);
    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "  DARK  " } });
    expect(screen.getByRole("radiogroup", { name: "主题" })).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "语言" })).toBeNull();
    expect(await screen.findByRole("button", { name: "项目说明与约定" })).toBeTruthy();
    fireEvent.change(search, { target: { value: "missing-setting" } });
    expect(screen.getByText("未找到匹配的设置")).toBeTruthy();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(button("清空搜索"));
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(search);
    expect(screen.getByRole("radiogroup", { name: "主题" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "语言" })).toBeTruthy();

    fireEvent.change(search, { target: { value: "语言" } });
    const language = screen.getByRole("combobox", { name: "语言" });
    language.focus();
    await chooseSelect(language, "English");
    expect(await screen.findByRole("combobox", { name: "Language" })).toBe(language);
    await waitFor(() => expect(document.activeElement).toBe(language));
    expect(search.value).toBe("语言");
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.getByRole("radiogroup", { name: "Theme" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Language" })).toBeTruthy();
  });

  it("preserves the workspace sidebar and supports opening sessions directly from settings", async () => {
    renderApp();
    const session = await screen.findByRole("button", { name: "项目说明与约定" });
    const sidebar = session.closest('[data-slot="sidebar"]');
    const shell = session.closest('[data-slot="sidebar-wrapper"]');
    const width = (shell as HTMLElement).style.getPropertyValue("--sidebar-width");
    fireEvent.click(button("设置"));
    await screen.findByRole("searchbox", { name: "搜索设置" });
    expect(button("项目说明与约定")).toBe(session);
    expect(session.closest('[data-slot="sidebar"]')).toBe(sidebar);
    expect((shell as HTMLElement).style.getPropertyValue("--sidebar-width")).toBe(width);
    fireEvent.click(session);
    // The first history opens the lazy Markdown/highlighter bundle; allow its cold import.
    expect(await screen.findByRole("heading", { name: "开发约定" }, { timeout: 5000 })).toBeTruthy();
    expect(window.location.pathname).toBe("/");
  });

  it("opens a direct settings route and persists appearance and language across a remount", async () => {
    window.history.replaceState(null, "", "/settings");
    const app = renderApp();
    await screen.findByRole("heading", { name: "常规" });
    expect(button("后退").disabled).toBe(true);
    expect(button("前进").disabled).toBe(true);
    expect(screen.queryByRole("textbox", { name: "消息草稿" })).toBeNull();
    expect(button("设置").closest('[data-slot="sidebar-footer"]')).toBeTruthy();
    expect(screen.queryByRole("button", { name: "切换主题" })).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "深色" }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(localStorage.getItem("alphacode-theme")).toBe("dark");
    await chooseSelect(screen.getByRole("combobox", { name: "语言" }), "English");
    expect(await screen.findByRole("heading", { name: "General" })).toBeTruthy();
    expect(localStorage.getItem(languageStorageKey)).toBe("en");
    app.unmount();
    renderApp();
    expect((await screen.findByRole("radio", { name: "Dark" })).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("combobox", { name: "Language" }).textContent).toBe("English");
    fireEvent.click(screen.getByRole("radio", { name: "Light" }));
    expect(document.documentElement.classList.contains("light")).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "System" }));
    expect(localStorage.getItem("alphacode-theme")).toBe("system");
  });

  it("restores drafts with back/forward and discards forward history after a new navigation", async () => {
    renderApp();
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    const input = screen.getByRole("textbox", { name: "消息草稿" });
    replaceDraft(input, "保留这条未发送的消息");
    fireEvent.click(button("设置"));
    await screen.findByRole("heading", { name: "常规" });
    const historyLength = window.history.length;
    fireEvent.click(button("设置"));
    expect(window.history.length).toBe(historyLength);
    fireEvent.click(button("后退"));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "消息草稿" }).textContent).toBe("保留这条未发送的消息"));
    expect(button("后退").disabled).toBe(true);
    expect(button("前进").disabled).toBe(false);
    fireEvent.click(button("前进"));
    await screen.findByRole("heading", { name: "常规" });
    fireEvent.click(button("后退"));
    await screen.findByRole("textbox", { name: "消息草稿" });
    fireEvent.click(button("项目说明与约定"));
    await screen.findByRole("heading", { name: "开发约定" });
    expect(button("前进").disabled).toBe(true);
  });

  it("selects a session from settings with one history entry and restores settings on back", async () => {
    window.history.replaceState(null, "", "/?session=project-notes");
    renderApp();
    await screen.findByRole("heading", { name: "开发约定" });
    fireEvent.click(button("设置"));
    await screen.findByRole("heading", { name: "常规" });
    expect(button("项目说明与约定")).toBeTruthy();
    expect(button("技能市场")).toBeTruthy();
    expect(button("搜索会话")).toBeTruthy();
    const historyLength = window.history.length;
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    fireEvent.change(screen.getByRole("combobox", { name: "搜索会话内容" }), { target: { value: "搭建前端工作区" } });
    fireEvent.click(await screen.findByRole("option", { name: /搭建前端工作区/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(window.history.length).toBe(historyLength + 1);
    expect(window.location.pathname).toBe("/");
    fireEvent.click(button("后退"));
    await screen.findByRole("heading", { name: "常规" });
    expect(window.location.pathname).toBe("/settings");
    expect(window.location.search).toBe("");
    fireEvent.click(button("项目说明与约定"));
    await screen.findByRole("heading", { name: "项目说明与约定" });
    fireEvent.click(button("后退"));
    await screen.findByRole("heading", { name: "常规" });
    fireEvent.click(button("后退"));
    await screen.findByRole("heading", { name: "项目说明与约定" });
  });

  it("uses /skills and /settings path routes with React Router history", async () => {
    renderApp();
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    fireEvent.click(button("技能市场"));
    await screen.findByRole("heading", { name: "技能市场" });
    expect(window.location.pathname).toBe("/skills");
    fireEvent.click(button("设置"));
    await screen.findByRole("heading", { name: "常规" });
    expect(window.location.pathname).toBe("/settings");
    expect(window.location.search).toBe("");
    fireEvent.click(button("后退"));
    await screen.findByRole("heading", { name: "技能市场" });
    // POP renders the page before the history availability effect settles.
    await waitFor(() => expect(button("前进").disabled).toBe(false));
    fireEvent.click(button("前进"));
    await screen.findByRole("heading", { name: "常规" });
  });

  it("keeps the settings entry available in the collapsed rail", async () => {
    renderApp();
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    fireEvent.click(button("切换侧栏"));
    fireEvent.click(button("设置"));
    await screen.findByRole("heading", { name: "常规" });
    expect(button("设置").getAttribute("aria-current")).toBe("page");
  });

  it("keeps the small-screen sidebar expanded when entering settings", async () => {
    vi.stubGlobal("innerWidth", 390);
    renderApp();
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    fireEvent.click(button("设置"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.querySelector('[data-slot="sidebar"][data-state]')?.getAttribute("data-state")).toBe("expanded");
    expect(await screen.findByRole("radiogroup", { name: "主题" })).toBeTruthy();
  });

  it("scrolls to section anchors from sidebar navigation and syncs active item on scroll", async () => {
    window.history.replaceState(null, "", "/settings");
    renderApp();
    const generalBtn = await screen.findByRole("button", { name: "常规" });
    const providersBtn = screen.getByRole("button", { name: "服务商" });
    const governanceBtn = screen.getByRole("button", { name: "权限" });
    const container = document.getElementById("settings-content") as HTMLElement;

    expect(screen.getByRole("radiogroup", { name: "主题" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "模型与服务商" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "权限与安全规则" })).toBeTruthy();

    const scrollToSpy = vi.fn();
    container.scrollTo = scrollToSpy;
    vi.spyOn(container, "getBoundingClientRect").mockReturnValue({ top: 100 } as DOMRect);
    const setSectionTops = (tops: Record<string, number>) => {
      for (const el of container.querySelectorAll<HTMLElement>("[data-settings-section]")) {
        const key = el.dataset.settingsSection ?? "";
        vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ top: tops[key] ?? 2400 } as DOMRect);
      }
    };
    setSectionTops({ general: 124, providers: 624, governance: 1224 });

    generalBtn.focus();
    fireEvent.keyDown(generalBtn, { key: "ArrowDown" });
    expect(document.activeElement).toBe(providersBtn);
    expect(providersBtn.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("heading", { level: 1, name: "服务商" })).toBeTruthy();
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 500, behavior: "smooth" });

    fireEvent.click(governanceBtn);
    expect(governanceBtn.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("heading", { level: 1, name: "权限" })).toBeTruthy();
    expect(scrollToSpy).toHaveBeenLastCalledWith({ top: 1100, behavior: "smooth" });

    // Simulate user wheel + scroll back to Providers section so scroll-spy updates the sidebar highlight.
    fireEvent.wheel(container);
    setSectionTops({ general: -480, providers: 120, governance: 720 });
    fireEvent.scroll(container);
    await waitFor(() => expect(providersBtn.getAttribute("aria-current")).toBe("page"));

    fireEvent.keyDown(providersBtn, { key: "Home" });
    expect(document.activeElement).toBe(generalBtn);
    expect(generalBtn.getAttribute("aria-current")).toBe("page");
  });

  it("opens Memory Markdown browser when Auto Memory is enabled and saves edited content", async () => {
    window.history.replaceState(null, "", "/settings");
    renderApp();

    const memorySwitch = await screen.findByRole("switch", { name: "长期记忆" });
    await waitFor(() => expect(memorySwitch.hasAttribute("disabled")).toBe(false));
    fireEvent.click(memorySwitch);

    const browseBtn = await screen.findByRole("button", { name: /查看与编辑记忆/ });
    fireEvent.click(browseBtn);

    const [fileBtn] = await screen.findAllByRole("button", { name: /user\/preferences\.md/ });
    if (!fileBtn) throw new Error("Expected memory file button");
    fireEvent.click(fileBtn);

    const editor = await screen.findByRole("textbox", { name: "user/preferences.md" });
    expect((editor as HTMLTextAreaElement).value).toContain("Always run bun test.");
    fireEvent.change(editor, { target: { value: "# Preferences\n\nAlways run bun test and typecheck.\n" } });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

    expect(await screen.findByText("已保存")).toBeTruthy();
  });
});
