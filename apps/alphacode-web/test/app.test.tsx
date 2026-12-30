import { replaceDraft } from "./fixtures/draft-editor";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { mockSessionApi } from "./fixtures/session-api";

let api: ReturnType<typeof mockSessionApi>;
beforeEach(() => { window.history.replaceState(null, "", "/"); api = mockSessionApi(); });

async function renderWorkspace() {
  const view = render(<AppProviders><App /></AppProviders>);
  await screen.findByRole("button", { name: "更改此聊天的项目" });
  return view;
}

describe("Session workspace", () => {
  it("starts on a new conversation with the composer as the primary action", async () => {
    await renderWorkspace();
    const heading = screen.getByRole("heading", { name: "从 默认工作区 开始构建" });
    expect(heading).toBeTruthy();
    expect(within(heading).getByRole("button", { name: "更改此聊天的项目" }).textContent).toBe("默认工作区");
    expect(screen.queryByText("此计算机")).toBeNull();
    expect(screen.queryByRole("toolbar", { name: "会话环境与状态" })).toBeNull();
    expect(screen.queryByRole("list", { name: "会话消息" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "消息草稿" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "添加上下文附件" })).toBeNull();
    expect(screen.getByRole("button", { name: "添加附件" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "新会话" })).toBeNull();
  });

  it("renders folder navigation and the initial Markdown conversation", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
    expect(screen.getByRole("navigation", { name: "文件夹与会话" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("搭建前端工作区");
    expect(await screen.findByRole("table", {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByText("Enter 发送 · Shift+Enter 换行")).toBeNull();
    expect(within(screen.getByRole("list", { name: "会话消息" })).getAllByRole("article")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "搭建前端工作区" }).getAttribute("aria-current")).toBe("page");
  });

  it("switches the active session, title and rendered messages", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("项目说明与约定");
    expect(await screen.findByRole("heading", { name: "开发约定" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "一个简单、专注的工作区" })).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).parentElement?.textContent).toBe("项目说明与约定");
    expect(screen.getByRole("button", { name: "项目说明与约定" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: "搭建前端工作区" }).hasAttribute("aria-current")).toBe(false);
  });

  it("collapses and expands a folder", async () => {
    await renderWorkspace();
    const folder = screen.getByRole("button", { name: "文件夹 alphacode-web" });
    fireEvent.click(folder);
    expect(folder.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Markdown 渲染预览" })).toBeNull();
    fireEvent.click(folder);
    expect(folder.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Markdown 渲染预览" })).toBeTruthy();
  });

  it("keeps drafts separate for each session", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
    replaceDraft(screen.getByRole("textbox", { name: "消息草稿" }), "下一步检查布局");
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    expect((screen.getByRole("textbox", { name: "消息草稿" })).textContent).toBe("");
    replaceDraft(screen.getByRole("textbox", { name: "消息草稿" }), "整理项目文档");
    fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
    expect((screen.getByRole("textbox", { name: "消息草稿" })).textContent).toBe("下一步检查布局");
    expect(screen.getByRole("button", { name: "发送消息" })).toBeTruthy();
  });

  it("opens a search dialog, highlights case-insensitive matches, and selects a collapsed session", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByRole("button", { name: "文件夹 alphacode-web" }));
    fireEvent.click(screen.getByRole("button", { name: "搜索会话" }));
    fireEvent.change(screen.getByRole("combobox", { name: "搜索会话内容" }), { target: { value: "  MARKDOWN  " } });
    const result = await screen.findByRole("option", { name: /Markdown 渲染预览/ });
    expect(result.querySelector("mark")?.textContent).toBe("Markdown");
    fireEvent.click(result);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("heading", { name: "Markdown 格式预览" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "文件夹 docs" })).toBeTruthy();
  });

  it("searches by folder path and keeps all of its sessions", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByRole("button", { name: "搜索会话" }));
    fireEvent.change(screen.getByRole("combobox", { name: "搜索会话内容" }), { target: { value: "apps/alphacode-web" } });
    expect(await screen.findByRole("option", { name: /搭建前端工作区/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /Markdown 渲染预览/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /项目说明与约定/ })).toBeNull();
  });

  it("shows a no-results state without discarding the selected conversation", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
    fireEvent.click(screen.getByRole("button", { name: "搜索会话" }));
    fireEvent.change(screen.getByRole("combobox", { name: "搜索会话内容" }), { target: { value: "not-found" } });
    expect(await screen.findByText("没有找到匹配的会话")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭搜索" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("搭建前端工作区");
  });

  it("shows an empty-message state", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByRole("button", { name: "待开始的会话" }));
    expect(await screen.findByRole("heading", { name: "这个会话还没有消息" })).toBeTruthy();
    expect(screen.queryByRole("list", { name: "会话消息" })).toBeNull();
  });

  it("handles a server with no sessions", async () => {
    api.infos.splice(0);
    render(<AppProviders><App /></AppProviders>);
    expect(screen.getByRole("heading", { name: "从 默认工作区 开始构建" })).toBeTruthy();
    expect(await screen.findByText("直接开始对话，或添加一个项目文件夹。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "新建会话" })).toBeNull();
  });

  it("keeps the sidebar inline at small widths and only collapses on request", async () => {
    vi.stubGlobal("innerWidth", 390);
    await renderWorkspace();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "项目说明与约定" })).toBeTruthy();
    const sidebar = document.querySelector('[data-slot="sidebar"][data-state]');
    expect(sidebar?.getAttribute("data-state")).toBe("expanded");
    fireEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
    expect(sidebar?.getAttribute("data-state")).toBe("collapsed");
    fireEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
    expect(sidebar?.getAttribute("data-state")).toBe("expanded");
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sidebar?.getAttribute("data-state")).toBe("expanded");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("项目说明与约定");
  });

  it("creates a new local draft without losing the previous text", async () => {
    await renderWorkspace();
    const navigation = screen.getByRole("navigation", { name: "文件夹与会话" });
    replaceDraft(screen.getByRole("textbox", { name: "消息草稿" }), "实现新的导航");
    expect(within(navigation).queryByRole("button", { name: "新会话" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "在 alphacode-web 中新建会话" }));
    expect((screen.getByRole("textbox", { name: "消息草稿" })).textContent).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "新建对话" }));
    expect((screen.getByRole("textbox", { name: "消息草稿" })).textContent).toBe("实现新的导航");
  });

  it("does not create duplicate empty drafts and focuses the composer", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByRole("button", { name: "在 alphacode-web 中新建会话" }));
    fireEvent.click(screen.getByRole("button", { name: "在 alphacode-web 中新建会话" }));
    expect(screen.queryByRole("button", { name: "新会话" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "消息草稿" }));
    expect(api.fetch.mock.calls.every(([, init]) => (init.method ?? "GET") === "GET")).toBe(true);
  });

  it("keeps a local draft out of the sidebar while typing, without creating a server session", async () => {
    await renderWorkspace();
    const navigation = screen.getByRole("navigation", { name: "文件夹与会话" });
    const input = screen.getByRole("textbox", { name: "消息草稿" });
    replaceDraft(input, "   ");
    expect(within(navigation).queryByRole("button", { name: "新会话" })).toBeNull();
    replaceDraft(input, "开始新的任务");
    expect(within(navigation).queryByRole("button", { name: "新会话" })).toBeNull();
    replaceDraft(input, "");
    expect(within(navigation).queryByRole("button", { name: "新会话" })).toBeNull();
    expect(api.fetch.mock.calls.every(([, init]) => (init.method ?? "GET") === "GET")).toBe(true);
  });

  it("opens and focuses search with the keyboard shortcut", async () => {
    await renderWorkspace();
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "搜索会话内容" }));
  });

  it("toggles the desktop sidebar with its trigger and keyboard shortcut", async () => {
    const { container } = await renderWorkspace();
    const sidebar = container.querySelector('[data-slot="sidebar"][data-state]');
    expect(sidebar?.getAttribute("data-state")).toBe("expanded");
    fireEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
    expect(sidebar?.getAttribute("data-state")).toBe("collapsed");
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(sidebar?.getAttribute("data-state")).toBe("expanded");
  });

  it("keeps search, skills and project navigation usable in the collapsed rail", async () => {
    const { container } = await renderWorkspace();
    fireEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
    expect(screen.queryByRole("button", { name: "搭建前端工作区" })).toBeNull();
    expect(screen.getByRole("button", { name: "新会话" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "技能市场" })).toBeTruthy();
    const search = screen.getByRole("button", { name: "搜索会话" });
    fireEvent.click(search);
    fireEvent.keyDown(screen.getByRole("combobox", { name: "搜索会话内容" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(search));
    fireEvent.click(screen.getByRole("button", { name: "文件夹 alphacode-web" }));
    expect(container.querySelector('[data-slot="sidebar"][data-state]')?.getAttribute("data-state")).toBe("expanded");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "文件夹 alphacode-web" }));
    expect(screen.getByRole("button", { name: "搭建前端工作区" })).toBeTruthy();
  });
});
