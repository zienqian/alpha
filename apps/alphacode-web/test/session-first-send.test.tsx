import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { preserveReloadDrafts } from "@/features/sessions/reload-drafts";
import { mockSessionApi } from "./fixtures/session-api";
import { replaceDraft } from "./fixtures/draft-editor";

const input = () => screen.getByRole("textbox", { name: "消息草稿" });
const send = () => screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement;

function setup() {
  window.history.replaceState(null, "", "/");
  const api = mockSessionApi();
  preserveReloadDrafts({ selectedSessionId: "local-first", localSessions: [{ id: "local-first", title: "保留标题" }],
    drafts: { "local-first": { text: "按我的设置执行", attachments: [], permissionMode: "full", interactionMode: "plan",
      modelId: "selected-model", providerId: "selected-provider", reasoningEffort: "high", creationRequestId: "restored-first-creation" } } });
  const fetch = api.fetch.getMockImplementation();
  if (!fetch) throw new Error("Missing fetch fixture");
  return { api, fetch };
}

describe("first message preparation", () => {
  it("retains a worktree creation key across a failed response and resets it after success", async () => {
    const { api, fetch } = setup();
    const keys: string[] = [];
    let lost: string | undefined;
    api.fetch.mockImplementation(async (url, init) => {
      if (url !== "/api/sessions" || init.method !== "POST") return fetch(url, init);
      const body = JSON.parse(String(init.body)) as { requestId: string; worktree: boolean };
      expect(body.worktree).toBe(true);
      keys.push(body.requestId);
      if (keys.length === 1) {
        lost = await (await fetch(url, init)).text();
        throw new TypeError("Creation response lost");
      }
      if (keys.length === 2) return new Response(lost, { status: 201, headers: { "Content-Type": "application/json" } });
      return fetch(url, init);
    });
    render(<AppProviders><App /></AppProviders>);
    const createWorktree = async () => {
      fireEvent.keyDown(await screen.findByRole("button", { name: "alphacode-web 的工作区操作" }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "新建 Worktree 隔离会话" }));
    };
    await createWorktree();
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await createWorktree();
    await waitFor(() => expect(new URL(window.location.href).searchParams.get("session")).toBeTruthy());
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[0]).toBe(keys[1]);
    await createWorktree();
    await waitFor(() => expect(keys).toHaveLength(3));
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("reuses a draft's creation key after a lost response, navigation and changed text", async () => {
    const { api, fetch } = setup();
    const receipts = new Map<string, string>();
    const keys: string[] = [];
    let created = 0;
    api.fetch.mockImplementation(async (url, init) => {
      if (url !== "/api/sessions" || init.method !== "POST") return fetch(url, init);
      const body = JSON.parse(String(init.body)) as { requestId?: string };
      const key = body.requestId ?? `missing-${keys.length}`;
      keys.push(key);
      const prior = receipts.get(key);
      if (prior) return new Response(prior, { status: 201, headers: { "Content-Type": "application/json" } });
      const response = await fetch(url, init);
      receipts.set(key, await response.text());
      created++;
      throw new TypeError("Creation response lost");
    });
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("textbox", { name: "消息草稿" });
    fireEvent.click(send());
    await waitFor(() => expect(keys).toHaveLength(1));
    await waitFor(() => expect(send().disabled).toBe(false));
    expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/requests"))).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "项目说明与约定" });
    expect(screen.queryByRole("button", { name: "保留标题" })).toBeNull();
    const [newConversationButton] = screen.getAllByRole("button", { name: "新建对话" });
    if (!newConversationButton) throw new Error("Missing new conversation button");
    fireEvent.click(newConversationButton);
    await waitFor(() => expect(input().textContent).toBe("按我的设置执行"));
    replaceDraft(input(), "重试时更新了提示词");
    fireEvent.click(send());
    await waitFor(() => expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/requests"))).toHaveLength(1));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toBe("restored-first-creation");
    expect(created).toBe(1);
    const id = new URL(window.location.href).searchParams.get("session");
    if (!id) throw new Error("Missing created session");
    expect(api.view(id).state.permissionMode).toBe("full");
    expect(api.view(id).state.interactionMode).toBe("plan");
    expect(api.view(id).state.reasoningEffort).toBe("high");
  });

  it("restores unfinished remote preparation from a saved text draft and waits for an explicit send", async () => {
    window.history.replaceState(null, "", "/?session=project-notes");
    const api = mockSessionApi();
    api.view("project-notes").state.messages = [];
    preserveReloadDrafts({ selectedSessionId: "project-notes", localSessions: [], drafts: { "project-notes": {
      text: "恢复后仍按原选择执行", attachments: [], permissionMode: "full", interactionMode: "plan", initialSetup: {},
    } } });
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("textbox", { name: "消息草稿" });
    await waitFor(() => expect(send().disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /^切换模型：/ }));
    expect(screen.getByRole("button", { name: "切换审批模式：完全访问" })).toBeTruthy();
    expect(api.fetch.mock.calls.some(([, init]) => init.method === "POST")).toBe(false);
    fireEvent.click(send());
    await waitFor(() => expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/requests"))).toHaveLength(1));
    expect(api.view("project-notes").state.permissionMode).toBe("full");
    expect(api.view("project-notes").state.interactionMode).toBe("plan");
    expect(api.fetch.mock.calls.filter(([url, init]) => url === "/api/sessions" && init.method === "POST")).toHaveLength(0);
  });

  it("keeps both session identities locked while saving the title, including after navigating away", async () => {
    const { api, fetch } = setup();
    let finish!: () => void;
    let renames = 0;
    api.fetch.mockImplementation((url, init) => {
      if (init.method === "PATCH") {
        renames++;
        return new Promise<Response>(resolve => { finish = () => { void fetch(url, init).then(resolve); }; });
      }
      return fetch(url, init);
    });
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("textbox", { name: "消息草稿" });
    fireEvent.click(send());
    await waitFor(() => expect(renames).toBe(1));
    await waitFor(() => expect(new URL(window.location.href).searchParams.get("session")).toBeTruthy());
    expect(send().disabled).toBe(true);
    fireEvent.keyDown(input(), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "项目说明与约定" });
    act(() => window.history.back());
    await waitFor(() => expect(input().textContent).toBe("按我的设置执行"));
    expect(send().disabled).toBe(true);
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/requests"))).toHaveLength(0);
    await act(async () => finish());
    await waitFor(() => expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/requests"))).toHaveLength(1));
    expect(renames).toBe(1);
    expect(api.fetch.mock.calls.filter(([url, init]) => url === "/api/sessions" && init.method === "POST")).toHaveLength(1);
  });

  it("applies displayed default interaction and reasoning settings instead of inheriting a project's values", async () => {
    window.history.replaceState(null, "", "/");
    const api = mockSessionApi();
    api.view("workspace-layout").state.interactionMode = "plan";
    api.view("workspace-layout").state.reasoningEffort = "high";
    render(<AppProviders><App /></AppProviders>);
    fireEvent.click(await screen.findByRole("button", { name: "在 alphacode-web 中新建会话" }));
    replaceDraft(input(), "使用界面当前的默认设置");
    fireEvent.click(send());
    await waitFor(() => expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/requests"))).toHaveLength(1));
    const id = new URL(window.location.href).searchParams.get("session");
    if (!id) throw new Error("Missing created session");
    expect(api.view(id).state.interactionMode).toBe("default");
    expect(api.view(id).state.reasoningEffort).toBe("off");
  });

  it("allows changing the retained settings after a failed save without creating another session", async () => {
    const { api, fetch } = setup();
    api.fetch.mockImplementation((url, init) => url.endsWith("/permission")
      ? Promise.resolve(Response.json({ code: "SESSION_BUSY" }, { status: 409 })) : fetch(url, init));
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("textbox", { name: "消息草稿" });
    fireEvent.click(send());
    await screen.findByText("权限保存失败，请重试。");
    await waitFor(() => expect(send().disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /^切换模型：/ }));
    fireEvent.click(await screen.findByRole("button", { name: "切换审批模式：完全访问" }));
    fireEvent.click(await screen.findByRole("radio", { name: "请求审批" }));
    expect(screen.getByRole("button", { name: "切换审批模式：请求审批" })).toBeTruthy();
    fireEvent.click(send());
    await waitFor(() => expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/requests"))).toHaveLength(1));
    expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/permission"))).toHaveLength(1);
    const id = new URL(window.location.href).searchParams.get("session");
    if (!id) throw new Error("Missing created session");
    expect(api.view(id).state.permissionMode).toBe("ask");
    expect(api.view(id).state.reasoningEffort).toBe("high");
  });

  it.each(["permission", "interaction-mode", "model", "reasoning", "title"])("retries failed %s preparation on the same session before sending", async stage => {
    const { api, fetch } = setup();
    let fail = true;
    let failed = 0;
    let admitted: unknown;
    api.fetch.mockImplementation((url, init) => {
      if (fail && (stage === "title" ? init.method === "PATCH" : url.endsWith(`/${stage}`))) {
        failed++;
        return Promise.resolve(Response.json({ code: "SESSION_BUSY" }, { status: 409 }));
      }
      if (url.endsWith("/requests")) {
        const id = url.split("/")[3];
        if (!id) throw new Error("Missing request session");
        const view = api.view(id);
        admitted = { title: view.session.title, modelId: view.modelId, permission: view.state.permissionMode,
          mode: view.state.interactionMode, provider: view.state.providerId, effort: view.state.reasoningEffort };
      }
      return fetch(url, init);
    });
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("textbox", { name: "消息草稿" });
    fireEvent.click(send());
    await waitFor(() => expect(failed).toBe(1));
    await waitFor(() => expect(send().disabled).toBe(false));
    expect(admitted).toBeUndefined();
    expect(input().textContent).toBe("按我的设置执行");
    fail = false;
    // Preparation state belongs to the workspace, and survives switching away.
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "项目说明与约定" });
    act(() => window.history.back());
    await waitFor(() => expect(input().textContent).toBe("按我的设置执行"));
    await waitFor(() => expect(send().disabled).toBe(false));
    fireEvent.click(send());
    await waitFor(() => expect(admitted).toEqual({ title: "保留标题", modelId: "selected-model", permission: "full",
      mode: "plan", provider: "selected-provider", effort: "high" }));
    expect(api.fetch.mock.calls.filter(([url, init]) => url === "/api/sessions" && init.method === "POST")).toHaveLength(1);
    expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/requests"))).toHaveLength(1);
    await waitFor(() => expect(input().textContent?.trim()).toBe(""));
  });
});
