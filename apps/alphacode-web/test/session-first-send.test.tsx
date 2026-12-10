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
      modelId: "selected-model", providerId: "selected-provider", reasoningEffort: "high" } } });
  const fetch = api.fetch.getMockImplementation();
  if (!fetch) throw new Error("Missing fetch fixture");
  return { api, fetch };
}

describe("first message preparation", () => {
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
    fireEvent.keyDown(screen.getByRole("button", { name: "切换审批模式：完全访问" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^请求审批/ }));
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
