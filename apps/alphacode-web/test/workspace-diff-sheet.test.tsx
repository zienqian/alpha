import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { mockSessionApi } from "./fixtures/session-api";
import { replaceDraft } from "./fixtures/draft-editor";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  localStorage.removeItem("alphacode-theme");
});

const renderApp = () => render(<AppProviders><App /></AppProviders>);
const editorInput = () => screen.getByRole("textbox", { name: "消息草稿" });

describe("Phase 4: Workspace Git Summary Popover -> Docked Diff Sidebar and Review / Init workflows", () => {
  it("hides Git triggers on blank default New session, opens summary popover in pane header, enters docked sidebar on click, and triggers Review", async () => {
    const api = mockSessionApi();
    renderApp();

    // Blank welcome screen (no project bound) should not show stray Git controls
    expect(screen.queryByRole("button", { name: "查看更改摘要" })).toBeNull();
    expect(screen.queryByRole("button", { name: "切换右侧变更栏" })).toBeNull();

    // New session bound to a project folder should also not show Git controls
    fireEvent.click(await screen.findByRole("button", { name: "在 alphacode-web 中新建会话" }));
    expect(screen.getByRole("heading", { name: "从 alphacode-web 开始构建" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看更改摘要" })).toBeNull();
    expect(screen.queryByRole("button", { name: "切换右侧变更栏" })).toBeNull();

    // Open a saved session and wait for history
    fireEvent.click(await screen.findByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "开发约定" }, { timeout: 5000 });

    // No /git fetch before user opens summary or sidebar
    expect(api.fetch.mock.calls.some(([url]) => String(url).endsWith("/git"))).toBe(false);

    // Click pane header summary button -> opens compact "更改" summary popover
    fireEvent.click(screen.getByRole("button", { name: "查看更改摘要" }));
    expect(await screen.findByText("更改")).toBeTruthy();
    const repoRow = await screen.findByRole("button", { name: /alpha · main/ });
    expect(repoRow.textContent).toContain("+18");
    expect(repoRow.textContent).toContain("-4");

    // Clicking a file in the summary popover opens the docked right-hand sidebar focused on that file
    fireEvent.click(screen.getByRole("button", { name: /git-api\.ts/ }));

    const sidebar = await screen.findByRole("complementary", { name: "工作区变更" });
    expect(within(sidebar).getByText("2 个变更文件 · +18 -4")).toBeTruthy();
    expect(within(sidebar).getByText("+export const ready = true;")).toBeTruthy();
    expect(within(sidebar).getByText("+  return <NewView />;", { normalizer: value => value })).toBeTruthy();

    // Collapsing a file diff card hides its patch lines cleanly
    const appCardBtn = within(sidebar).getByRole("button", { name: /app\.tsx/ });
    expect(appCardBtn.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(appCardBtn);
    expect(appCardBtn.getAttribute("aria-expanded")).toBe("false");
    expect(within(sidebar).queryByText("+  return <NewView />;", { normalizer: value => value })).toBeNull();

    // Right sidebar stays focused on diffs without extra Init / Review buttons
    expect(within(sidebar).queryByRole("button", { name: "一键代码审查" })).toBeNull();
    expect(within(sidebar).queryByRole("button", { name: "初始化 AGENTS.md" })).toBeNull();
  });

  it("opens docked Diff sidebar via /diff slash command and toggles closed from pane header", async () => {
    const api = mockSessionApi();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "搭建前端工作区" }));
    await waitFor(() => expect(
      api.fetch.mock.calls.some(([url]) => String(url).includes("/api/sessions/workspace-layout")),
    ).toBe(true));

    // Type "/diff" and press Enter -> opens docked right-hand sidebar
    replaceDraft(editorInput(), "/diff");
    const listbox = await screen.findByRole("listbox", { name: "命令与技能列表" });
    expect(within(listbox).getByRole("option", { name: /\/diff/ })).toBeTruthy();
    fireEvent.keyDown(editorInput(), { key: "Enter" });

    const sidebar = await screen.findByRole("complementary", { name: "工作区变更" });
    expect(await within(sidebar).findByText("2 个变更文件 · +18 -4")).toBeTruthy();

    // Toggle sidebar closed via pane header PanelRight button
    fireEvent.click(screen.getByRole("button", { name: "切换右侧变更栏" }));
    expect(screen.queryByRole("complementary", { name: "工作区变更" })).toBeNull();
  });

  it("supports filtering, stage/unstage, inline discard confirmation, expand/collapse all, and ask-in-chat", async () => {
    mockSessionApi();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "开发约定" }, { timeout: 5000 });

    // Open docked diff sidebar
    fireEvent.click(screen.getByRole("button", { name: "切换右侧变更栏" }));
    const sidebar = await screen.findByRole("complementary", { name: "工作区变更" });
    expect(await within(sidebar).findByText("2 个变更文件 · +18 -4")).toBeTruthy();

    // Filter files by path search and clear filter when empty
    const filterInput = within(sidebar).getByRole("searchbox", { name: "筛选变更文件" });
    fireEvent.change(filterInput, { target: { value: "git-api" } });
    expect(within(sidebar).queryByRole("button", { name: /app\.tsx/ })).toBeNull();
    expect(within(sidebar).getByRole("button", { name: /git-api\.ts/ })).toBeTruthy();

    fireEvent.change(filterInput, { target: { value: "nonexistent" } });
    expect(within(sidebar).getByText("没有匹配“nonexistent”的变更文件。")).toBeTruthy();
    fireEvent.click(within(sidebar).getByText("清除筛选"));
    expect(within(sidebar).getByRole("button", { name: /app\.tsx/ })).toBeTruthy();

    // Collapse all & expand all diffs
    fireEvent.click(within(sidebar).getByRole("button", { name: "折叠全部差异" }));
    expect(within(sidebar).queryByText("+export const ready = true;")).toBeNull();
    fireEvent.click(within(sidebar).getByRole("button", { name: "展开全部差异" }));
    expect(within(sidebar).getByText("+export const ready = true;")).toBeTruthy();

    // Stage src/app.tsx -> moves to Staged tab and displays Staged badge
    const appCard = within(sidebar).getByRole("article", { name: "src/app.tsx" });
    fireEvent.click(within(appCard).getByRole("button", { name: "暂存文件" }));
    await waitFor(() => {
      expect(within(appCard).getByRole("button", { name: "取消暂存" })).toBeTruthy();
    });
    fireEvent.click(within(sidebar).getByRole("button", { name: /已暂存 1/ }));
    expect(within(sidebar).getByRole("button", { name: /app\.tsx/ })).toBeTruthy();
    expect(within(sidebar).queryByRole("button", { name: /git-api\.ts/ })).toBeNull();

    // Unstage src/app.tsx and return to All
    const stagedAppCard = within(sidebar).getByRole("article", { name: "src/app.tsx" });
    fireEvent.click(within(stagedAppCard).getByRole("button", { name: "取消暂存" }));
    await waitFor(() => {
      expect(within(sidebar).getByText("没有符合当前筛选条件的变更文件。")).toBeTruthy();
    });
    fireEvent.click(within(sidebar).getByRole("button", { name: /全部 2/ }));

    // Ask AlphaCode about src/app.tsx populates the chat draft
    const refreshedAppCard = within(sidebar).getByRole("article", { name: "src/app.tsx" });
    fireEvent.click(within(refreshedAppCard).getByRole("button", { name: "向 AlphaCode 询问此文件" }));
    await waitFor(() => {
      expect(editorInput().textContent).toContain("src/app.tsx");
    });

    // Ask AlphaCode about a specific hunk injects file path + hunk range into the chat draft
    fireEvent.click(within(refreshedAppCard).getByRole("button", { name: "向 AlphaCode 询问此变更块" }));
    await waitFor(() => {
      expect(editorInput().textContent).toContain("src/app.tsx (-10,4 +10,6)");
    });

    // Discard requires explicit inline confirmation; cancelling preserves file, confirming removes it
    const gitApiCard = within(sidebar).getByRole("article", { name: "src/features/git-api.ts" });
    fireEvent.click(within(gitApiCard).getByRole("button", { name: "放弃文件更改" }));
    expect(within(gitApiCard).getByText("放弃 src/features/git-api.ts 的未提交更改？")).toBeTruthy();
    expect(within(gitApiCard).getByText("此操作无法撤销，该未跟踪文件将被永久删除。")).toBeTruthy();
    fireEvent.click(within(gitApiCard).getByRole("button", { name: "取消" }));
    expect(within(gitApiCard).queryByText("放弃 src/features/git-api.ts 的未提交更改？")).toBeNull();

    fireEvent.click(within(gitApiCard).getByRole("button", { name: "放弃文件更改" }));
    fireEvent.click(within(gitApiCard).getByRole("button", { name: "放弃更改" }));
    await waitFor(() => {
      expect(within(sidebar).getByText("1 个变更文件 · +12 -4")).toBeTruthy();
    });
    expect(within(sidebar).queryByRole("button", { name: /git-api\.ts/ })).toBeNull();
  });
});
