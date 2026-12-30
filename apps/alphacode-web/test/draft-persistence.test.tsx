import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import {
  buildPersistedDraftsState,
  persistedDraftsKey,
  readPersistedDrafts,
} from "@/features/sessions/draft-storage";
import { createLocalSession } from "@/features/sessions/workspace-state";
import { mockSessionApi } from "./fixtures/session-api";
import { replaceDraft } from "./fixtures/draft-editor";

let api: ReturnType<typeof mockSessionApi>;

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  api = mockSessionApi();
});

const input = () => screen.getByRole("textbox", { name: "消息草稿" });
const sendButton = () => screen.getByRole("button", { name: "发送消息" });

describe("local draft persistence and deferred session creation", () => {
  it("hides unsent drafts from the sidebar until sent and preserves drafts when switching between sessions", async () => {
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    const navigation = screen.getByRole("navigation", { name: "文件夹与会话" });

    replaceDraft(input(), "默认工作区未发送草稿");
    expect(within(navigation).queryByRole("button", { name: "新会话" })).toBeNull();
    expect(within(navigation).queryByRole("region", { name: "最近" })).toBeNull();
    expect(api.fetch.mock.calls.some(([, init]) => init.method === "POST")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "在 alphacode-web 中新建会话" }));
    expect(input().textContent).toBe("");
    replaceDraft(input(), "项目未发送草稿");
    expect(within(navigation).queryByRole("button", { name: "新会话" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "项目说明与约定" });
    expect(input().textContent).toBe("");
    replaceDraft(input(), "已有会话草稿");

    fireEvent.click(screen.getByRole("button", { name: "新建对话" }));
    expect(input().textContent).toBe("默认工作区未发送草稿");

    fireEvent.click(screen.getByRole("button", { name: "在 alphacode-web 中新建会话" }));
    expect(input().textContent).toBe("项目未发送草稿");

    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "项目说明与约定" });
    expect(input().textContent).toBe("已有会话草稿");

    expect(within(navigation).queryByRole("button", { name: "新会话" })).toBeNull();
    expect(api.fetch.mock.calls.some(([, init]) => init.method === "POST")).toBe(false);
  });

  it("restores existing-session, default-workspace, and project new-conversation drafts across page reloads", async () => {
    const first = render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });

    replaceDraft(input(), "默认草稿刷新保留");
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "项目说明与约定" });
    replaceDraft(input(), "已有会话草稿刷新保留");

    fireEvent.click(screen.getByRole("button", { name: "在 alphacode-web 中新建会话" }));
    replaceDraft(input(), "项目草稿刷新保留");

    const stored = readPersistedDrafts();
    expect(stored?.sessions["project-notes"]?.text).toBe("已有会话草稿刷新保留");
    expect(stored?.newConversations[""]?.text).toBe("默认草稿刷新保留");
    expect(stored?.newConversations["alphacode-web"]?.text).toBe("项目草稿刷新保留");
    expect(stored?.activeNewConversationScope).toBe("alphacode-web");

    first.unmount();

    // Reloading at "/" restores the active project new-conversation draft.
    window.history.replaceState(null, "", "/");
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    expect(screen.getByRole("heading", { name: "从 alphacode-web 开始构建" })).toBeTruthy();
    expect(input().textContent).toBe("项目草稿刷新保留");

    // Default workspace draft is restored when clicking 新建对话.
    fireEvent.click(screen.getByRole("button", { name: "新建对话" }));
    expect(screen.getByRole("heading", { name: "从 默认工作区 开始构建" })).toBeTruthy();
    expect(input().textContent).toBe("默认草稿刷新保留");

    // Existing remote session draft is restored when switching to that session.
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "项目说明与约定" });
    expect(input().textContent).toBe("已有会话草稿刷新保留");
  });

  it("clears persisted draft after accepted send and keeps it across reload when creation or send fails", async () => {
    api.overrides.set("/api/sessions", init => init.method === "POST"
      ? Response.json({ code: "DIRECTORY_UNAVAILABLE" }, { status: 400 })
      : Response.json({ sessions: api.infos }));

    const first = render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    replaceDraft(input(), "失败后需要保留并重试");
    fireEvent.click(sendButton());
    await screen.findByRole("alert");
    const requestIdBeforeReload = readPersistedDrafts()?.newConversations[""]?.creationRequestId;
    expect(requestIdBeforeReload).toBeTruthy();

    first.unmount();

    api.overrides.delete("/api/sessions");
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    expect(input().textContent).toBe("失败后需要保留并重试");

    fireEvent.click(sendButton());
    await waitFor(() => expect(api.fetch.mock.calls.some(([url]) => url.endsWith("/requests"))).toBe(true));
    const createCall = api.fetch.mock.calls.find(([url, init]) => url === "/api/sessions" && init.method === "POST");
    expect(JSON.parse(String(createCall?.[1].body)).requestId).toBe(requestIdBeforeReload);
    await waitFor(() => expect(input().textContent?.trim()).toBe(""));
    await waitFor(() => expect(localStorage.getItem(persistedDraftsKey)).toBeNull());
  });

  it("clears persisted drafts when their session or project is deleted", async () => {
    window.history.replaceState(null, "", "/?session=project-notes");
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("heading", { name: "项目说明与约定" });

    replaceDraft(input(), "将被删除的会话草稿");
    expect(readPersistedDrafts()?.sessions["project-notes"]?.text).toBe("将被删除的会话草稿");

    fireEvent.keyDown(screen.getByRole("button", { name: "项目说明与约定 的更多操作" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除会话" }));
    const deleteSessionDialog = await screen.findByRole("alertdialog", { name: "删除这个会话？" });
    fireEvent.click(within(deleteSessionDialog).getByRole("button", { name: "删除会话" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(readPersistedDrafts()?.sessions["project-notes"]).toBeUndefined());

    fireEvent.click(screen.getByRole("button", { name: "在 alphacode-web 中新建会话" }));
    replaceDraft(input(), "将被删除的项目草稿");
    expect(readPersistedDrafts()?.newConversations["alphacode-web"]?.text).toBe("将被删除的项目草稿");

    fireEvent.keyDown(screen.getByRole("button", { name: "alphacode-web 的工作区操作" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除工作区" }));
    const deleteProjectDialog = await screen.findByRole("alertdialog", { name: "删除工作区“alphacode-web”？" });
    fireEvent.click(within(deleteProjectDialog).getByRole("button", { name: "删除工作区" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(readPersistedDrafts()?.newConversations["alphacode-web"]).toBeUndefined());
  });

  it("ignores corrupt persisted storage safely and strips unserializable attachment tokens", async () => {
    localStorage.setItem(persistedDraftsKey, "{corrupt json");
    expect(readPersistedDrafts()).toBeUndefined();

    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    expect(input().textContent).toBe("");

    const built = buildPersistedDraftsState({
      localSessions: [createLocalSession("local-initial")],
      drafts: {
        "local-initial": { text: "请看 ![demo.png](attachment:draft-1) 这张图", attachments: [] },
      },
      selectedSessionId: "local-initial",
      now: 1_000,
    });
    expect(built.newConversations[""]?.text).toBe("请看 这张图");
  });

  it("evicts oldest non-active persisted entries when exceeding the storage cap", () => {
    const drafts: Record<string, { text: string; attachments: [] }> = {};
    const previousSessions: Record<string, { text: string; updatedAt: number }> = {};
    for (let i = 0; i < 105; i++) {
      const id = `session-${i}`;
      drafts[id] = { text: `draft ${i}`, attachments: [] };
      previousSessions[id] = { text: `draft ${i}`, updatedAt: i + 1 };
    }
    const state = buildPersistedDraftsState({
      localSessions: [createLocalSession("local-initial")],
      drafts,
      selectedSessionId: "session-0",
      previous: { version: 1, sessions: previousSessions, newConversations: {} },
      now: 999,
    });
    expect(Object.keys(state.sessions)).toHaveLength(100);
    // Active session-0 is protected from eviction even though its updatedAt is oldest.
    expect(state.sessions["session-0"]?.text).toBe("draft 0");
    expect(state.sessions["session-1"]).toBeUndefined();
    expect(state.sessions["session-104"]?.text).toBe("draft 104");
  });
});
