import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import {
  buildHighlightSegments,
  extractFileMentionQuery,
  formatMentionInsertion,
  gitStatusBadgeLetter,
  splitFilePath,
} from "@/features/sessions/file-mention-palette";
import { mockSessionApi } from "./fixtures/session-api";
import { replaceDraft } from "./fixtures/draft-editor";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  localStorage.removeItem("alphacode-theme");
});

const renderApp = () => render(<AppProviders><App /></AppProviders>);
const editorInput = () => screen.getByRole("textbox", { name: "消息草稿" });

describe("Workspace @file mention helpers", () => {
  it("extracts active @file queries at word boundaries while ignoring email addresses", () => {
    expect(extractFileMentionQuery("@")).toEqual({ query: "", replaceLength: 1, token: "@" });
    expect(extractFileMentionQuery("inspect @src/app.ts")).toEqual({
      query: "src/app.ts",
      replaceLength: 11,
      token: "@src/app.ts",
    });
    expect(extractFileMentionQuery("对比（@pane")).toEqual({
      query: "pane",
      replaceLength: 5,
      token: "@pane",
    });
    expect(extractFileMentionQuery("contact dev@example.com")).toBeNull();
    expect(extractFileMentionQuery("hello @src/a.ts and more")).toBeNull();
    expect(extractFileMentionQuery("plain text")).toBeNull();
  });

  it("formats insertions cleanly including paths with spaces", () => {
    expect(formatMentionInsertion("src/app.tsx")).toBe("@src/app.tsx ");
    expect(formatMentionInsertion("docs/design notes.md")).toBe('@"docs/design notes.md" ');
  });

  it("splits file paths and builds offset-aware highlight segments", () => {
    expect(splitFilePath("README.md")).toEqual({ fileName: "README.md", directory: "", fileNameOffset: 0 });
    expect(splitFilePath("src/features/app.tsx")).toEqual({
      fileName: "app.tsx",
      directory: "src/features",
      fileNameOffset: 13,
    });
    expect(buildHighlightSegments("app.tsx", [13, 14, 15], 13)).toEqual([
      { text: "app", matched: true },
      { text: ".tsx", matched: false },
    ]);
    expect(gitStatusBadgeLetter("modified")).toBe("M");
    expect(gitStatusBadgeLetter("added")).toBe("A");
    expect(gitStatusBadgeLetter("renamed")).toBe("R");
    expect(gitStatusBadgeLetter("untracked")).toBe("U");
  });
});

describe("Composer @file context mention palette", () => {
  it("lazily fetches workspace files on '@', groups modified files, supports keyboard selection and mid-sentence insertion", async () => {
    const api = mockSessionApi();
    renderApp();

    // Open a saved session
    fireEvent.click(await screen.findByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "开发约定" }, { timeout: 5000 });

    // No file search request before typing '@'
    expect(api.fetch.mock.calls.some(([url]) => String(url).includes("/files/search"))).toBe(false);

    // Type mid-sentence '@' -> opens grouped palette with modified files first
    replaceDraft(editorInput(), "请检查 @");
    const listbox = await screen.findByRole("listbox", { name: "工作区文件列表" });
    expect(await within(listbox).findByText("已修改的文件")).toBeTruthy();
    expect(within(listbox).getByText("全部文件")).toBeTruthy();

    const firstOption = within(listbox).getByRole("option", { name: /session-pane\.tsx/ });
    expect(firstOption.getAttribute("aria-selected")).toBe("true");
    expect(within(firstOption).getByText("已修改")).toBeTruthy();

    // ArrowDown moves selection to second file, Enter inserts @path with trailing space
    fireEvent.keyDown(editorInput(), { key: "ArrowDown" });
    const secondOption = within(listbox).getByRole("option", { name: /file-mention-palette\.tsx/ });
    expect(secondOption.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(editorInput(), { key: "Enter" });

    await waitFor(() => expect(editorInput().textContent).toBe("请检查 @apps/alphacode-web/src/features/sessions/file-mention-palette.tsx "));
    expect(screen.queryByRole("listbox", { name: "工作区文件列表" })).toBeNull();
    // Should NOT have sent the message
    expect(api.fetch.mock.calls.some(([url]) => String(url).endsWith("/requests"))).toBe(false);
  });

  it("filters by query, highlights matched characters, dismisses on Escape, and opens from the toolbar @ button", async () => {
    mockSessionApi();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "开发约定" }, { timeout: 5000 });

    // Filter with fuzzy query
    replaceDraft(editorInput(), "对比 @create");
    const listbox = await screen.findByRole("listbox", { name: "工作区文件列表" });
    const matchOption = await within(listbox).findByRole("option", { name: /create-agent\.ts/ });
    expect(matchOption.querySelector("mark")?.textContent).toBe("create");

    // Escape closes without clearing the draft
    fireEvent.keyDown(editorInput(), { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "工作区文件列表" })).toBeNull();
    expect(editorInput().textContent).toBe("对比 @create");

    // Clicking the toolbar '@' trigger inserts ' @' and opens the palette
    fireEvent.click(screen.getByRole("button", { name: "引用工作区文件" }));
    const reopened = await screen.findByRole("listbox", { name: "工作区文件列表" });
    expect(await within(reopened).findByRole("option", { name: /README\.md/ })).toBeTruthy();

    // Selecting a path with spaces quotes it safely
    fireEvent.click(within(reopened).getByRole("option", { name: /design notes\.md/ }));
    await waitFor(() => expect(editorInput().textContent).toContain('@"docs/design notes.md" '));
  });

  it("stays suppressed while slash command palette is open and ignores email addresses", async () => {
    const api = mockSessionApi();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "开发约定" }, { timeout: 5000 });

    // Email address should not trigger file search
    replaceDraft(editorInput(), "Send mail to alice@example.com");
    await waitFor(() => expect(editorInput().textContent).toBe("Send mail to alice@example.com"));
    expect(screen.queryByRole("listbox", { name: "工作区文件列表" })).toBeNull();
    expect(api.fetch.mock.calls.some(([url]) => String(url).includes("/files/search"))).toBe(false);

    // Leading slash opens slash palette only
    replaceDraft(editorInput(), "/plan");
    expect(await screen.findByRole("listbox", { name: "命令与技能列表" })).toBeTruthy();
    expect(screen.queryByRole("listbox", { name: "工作区文件列表" })).toBeNull();
  });
});
