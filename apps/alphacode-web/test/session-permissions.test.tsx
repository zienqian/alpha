import { replaceDraft } from "./fixtures/draft-editor";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { mockSessionApi } from "./fixtures/session-api";

let api: ReturnType<typeof mockSessionApi>;
const id = "project-notes";
const path = `/api/sessions/${id}`;
beforeEach(() => { window.history.replaceState(null, "", `/?session=${id}`); api = mockSessionApi(); });
const input = () => screen.getByRole("textbox", { name: "消息草稿" });
const modelTrigger = () => screen.getByRole("button", { name: /^切换模型：/ });
const trigger = (name = "请求审批") => screen.getByRole("button", { name: `切换审批模式：${name}` });
const sends = () => api.fetch.mock.calls.filter(([url]) => url.endsWith("/requests"));
async function open() {
  render(<AppProviders><App /></AppProviders>);
  await waitFor(() => expect(api.streams.get(`${path}/events`)?.size).toBe(1));
}
function ensureModelPickerOpen() {
  if (!screen.queryByRole("button", { name: /^(切换审批模式：|正在保存…|本次任务结束后可切换审批模式|会话就绪后可切换审批模式)/ })) {
    fireEvent.click(modelTrigger());
  }
}
async function choose(name: string, current = "请求审批") {
  ensureModelPickerOpen();
  fireEvent.click(await screen.findByRole("button", { name: `切换审批模式：${current}` }));
  fireEvent.click(await screen.findByRole("radio", { name }));
}

describe("composer approval modes", () => {
  it("saves the selected mode via the real HTTP boundary and follows CLI snapshots", async () => {
    await open();
    // Permissions are tucked inside the model picker popover rather than rendered in the outer composer bar.
    expect(screen.queryByRole("button", { name: /^切换审批模式：/ })).toBeNull();
    ensureModelPickerOpen();
    fireEvent.click(await screen.findByRole("button", { name: "切换审批模式：请求审批" }));
    expect((await screen.findByRole("radio", { name: "请求审批" })).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: "完全访问" }));
    await waitFor(() => expect(trigger("完全访问")).toBeTruthy());
    const request = api.fetch.mock.calls.find(([url]) => url === `${path}/permission`);
    expect(request?.[1]).toMatchObject({ method: "POST", credentials: "omit", redirect: "error", body: JSON.stringify({ mode: "full" }) });
    expect(screen.queryByRole("radiogroup", { name: "审批模式" })).toBeNull();
    await act(async () => { api.view(id).state.permissionMode = "auto"; api.publish(id); });
    expect(trigger("自动审批")).toBeTruthy();
    fireEvent.click(trigger("自动审批"));
    expect((await screen.findByRole("radio", { name: "自动审批" })).getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(screen.getByRole("radiogroup", { name: "审批模式" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("radiogroup", { name: "审批模式" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger("自动审批")));
  });

  it("blocks sending during a permission save and retains the mode and draft on failure", async () => {
    await open();
    let resolve!: (response: Response) => void;
    api.overrides.set(`${path}/permission`, () => new Promise<Response>(done => { resolve = done; }));
    replaceDraft(input(), "保留草稿");
    await choose("完全访问");
    const savingButtons = screen.getAllByRole("button", { name: "正在保存…" }) as HTMLButtonElement[];
    expect(savingButtons.length).toBeGreaterThan(0);
    expect(savingButtons.every(button => button.disabled)).toBe(true);
    expect((screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(sends()).toHaveLength(0);
    await act(async () => { resolve(Response.json({ code: "SESSION_BUSY" }, { status: 409 })); });
    expect(await screen.findByText("权限保存失败，请重试。")).toBeTruthy();
    ensureModelPickerOpen();
    expect(trigger()).toBeTruthy();
    expect(input().textContent).toBe("保留草稿");
    api.overrides.delete(`${path}/permission`);
    await choose("自动审批");
    await waitFor(() => expect(trigger("自动审批")).toBeTruthy());
    expect(screen.queryByText("权限保存失败，请重试。")).toBeNull();
  });

  it.each(["settingsSaving", "closing"] as const)("disables switching while the server is %s", async state => {
    api.view(id).state[state] = true;
    await open();
    const button = screen.getByRole("button", {
      name: state === "settingsSaving" ? "正在切换…" : "会话就绪后可切换模型",
    });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(screen.queryByRole("button", { name: /^切换审批模式/ })).toBeNull();
  });

  it("allows staging model, reasoning, and approval mode for the next turn while busy, while locking permissions during active approval", async () => {
    api.view(id).state.busy = true;
    api.view(id).state.canSend = false;
    api.view(id).state.canQueue = true;
    await open();

    const pickerTrigger = screen.getByRole("button", { name: "切换模型（下一轮生效）：offline-model" }) as HTMLButtonElement;
    expect(pickerTrigger.disabled).toBe(false);
    fireEvent.click(pickerTrigger);

    const permTrigger = await screen.findByRole("button", { name: "切换审批模式（下一轮生效）：请求审批" }) as HTMLButtonElement;
    expect(permTrigger.disabled).toBe(false);
    fireEvent.click(permTrigger);
    fireEvent.click(await screen.findByRole("radio", { name: "完全访问" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "下一轮生效的审批模式：完全访问" })).toBeTruthy());
    expect(api.view(id).state.permissionMode).toBe("ask");
    expect(api.view(id).state.pendingSettings?.permissionMode).toBe("full");

    // While an approval prompt is active, approval mode switching is disabled but model picker remains openable.
    await act(async () => {
      api.view(id).state.approval = { name: "run_command", preview: { type: "command", shell: "bash", cwd: "/work", command: "rm -rf tmp" } };
      api.view(id).approvalId = "approval-1";
      api.publish(id);
    });
    const lockedPermTrigger = screen.getByRole("button", { name: "本次任务结束后可切换审批模式" }) as HTMLButtonElement;
    expect(lockedPermTrigger.disabled).toBe(true);
    expect(pickerTrigger.disabled).toBe(false);
  });

  it("keeps a local draft choice across navigation and applies it before the first send", async () => {
    window.history.replaceState(null, "", "/");
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    replaceDraft(input(), "以完全访问开始");
    await choose("完全访问");
    expect(api.fetch.mock.calls.some(([, init]) => init.method === "POST")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    await waitFor(() => {
      ensureModelPickerOpen();
      expect(trigger()).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: "新会话" }).getAttribute("aria-current")).toBeNull();
    act(() => window.history.back());
    await waitFor(() => {
      ensureModelPickerOpen();
      expect(trigger("完全访问")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(sends()).toHaveLength(1));
    const mutations = api.fetch.mock.calls.filter(([, init]) => init.method === "POST");
    expect(mutations.map(([url]) => url.split("/").at(-1))).toEqual(["sessions", "permission", "requests"]);
    expect(JSON.parse(String(mutations[1]?.[1].body))).toEqual({ mode: "full" });
    const createdId = new URL(window.location.href).searchParams.get("session");
    if (!createdId) throw new Error("Missing created session");
    expect(api.view(createdId).state.permissionMode).toBe("full");
  });

  it("applies the displayed Ask default even when the server's new-session default is Full", async () => {
    window.history.replaceState(null, "", "/");
    api.view("workspace-layout").state.permissionMode = "full";
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    fireEvent.click(screen.getByRole("button", { name: "在 alphacode-web 中新建会话" }));
    ensureModelPickerOpen();
    expect(trigger()).toBeTruthy();
    replaceDraft(input(), "按当前显示的模式执行");
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(sends()).toHaveLength(1));
    const permission = api.fetch.mock.calls.find(([url]) => url.endsWith("/permission"));
    expect(permission?.[1].body).toBe(JSON.stringify({ mode: "ask" }));
  });

  it("does not send the first message if applying the draft's permissions fails", async () => {
    window.history.replaceState(null, "", "/");
    const fetch = api.fetch.getMockImplementation();
    if (!fetch) throw new Error("Missing fetch fixture");
    api.fetch.mockImplementation((url, init) => url.endsWith("/permission")
      ? Promise.resolve(Response.json({ code: "SESSION_BUSY" }, { status: 409 })) : fetch(url, init));
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    await choose("完全访问");
    replaceDraft(input(), "不要直接执行");
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(await screen.findByText("权限保存失败，请重试。")).toBeTruthy();
    expect(sends()).toHaveLength(0);
    expect(input().textContent).toBe("不要直接执行");
    await waitFor(() => {
      ensureModelPickerOpen();
      expect(trigger("完全访问")).toBeTruthy();
    });
  });
});
