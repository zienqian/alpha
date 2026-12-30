import { replaceDraft } from "./fixtures/draft-editor";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { focusManager } from "@tanstack/react-query";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { mockSessionApi } from "./fixtures/session-api";

let api: ReturnType<typeof mockSessionApi>;
const id = "project-notes";
const path = `/api/sessions/${id}`;
beforeEach(() => { window.history.replaceState(null, "", `/?session=${id}`); api = mockSessionApi(); });
async function open() {
  const app = render(<AppProviders><App /></AppProviders>);
  await waitFor(() => expect(api.streams.get(`${path}/events`)?.size).toBe(1));
  return app;
}
const input = () => screen.getByRole("textbox", { name: "消息草稿" });
const sends = () => api.fetch.mock.calls.filter(([url]) => url.endsWith("/requests"));

describe("live conversation", () => {
  it("sends Markdown from the rich editor and clears it after acceptance", async () => {
    await open();
    const source = "# 任务\n\n**保留原文**\n\n- 第一项\n- 第二项\n\n```ts\nconst ready = true;\n```";
    replaceDraft(input(), source);
    const preview = input();
    expect(await within(preview).findByRole("heading", { name: "任务" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(JSON.parse(String(sends()[0]?.[1].body)).input).toBe(source);
    await waitFor(() => expect(input().textContent).toBe(""));
  });

  it("keeps formatted drafts scoped to their conversation after navigation", async () => {
    await open();
    const source = "**这个会话的草稿**";
    replaceDraft(input(), source);
    expect(within(input()).getByText("这个会话的草稿").tagName).toBe("STRONG");
    fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
    await screen.findByRole("heading", { name: "一个简单、专注的工作区" }, { timeout: 5000 });
    expect(input().textContent).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    expect(input().textContent).toBe("这个会话的草稿");
    expect(sends()).toHaveLength(0);
  });

  it("opens an empty /web draft without a sidebar placeholder and sends in the shared CLI session", async () => {
    api.view(id).state.messages = [];
    api.view(id).state.contextUsage = { modelId: "codex/gpt-6.1-sol", contextWindow: 500_000, windowSource: "configuration" };
    api.view(id).session.title = "AlphaCode";
    api.infos.splice(0);
    await open();
    expect(screen.getByRole("heading", { name: /^从 .* 开始构建$/ })).toBeTruthy();
    const navigation = screen.getByRole("navigation", { name: "文件夹与会话" });
    expect(within(navigation).queryByRole("button", { name: "AlphaCode" })).toBeNull();
    expect(within(navigation).queryByRole("button", { name: "新会话" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "这个会话还没有消息" })).toBeNull();
    expect(screen.queryByRole("button", { name: /查看上下文用量/ })).toBeNull();
    expect(api.fetch.mock.calls.every(([, init]) => (init.method ?? "GET") === "GET")).toBe(true);

    replaceDraft(input(), "第一条消息");
    expect(screen.queryByRole("button", { name: /查看上下文用量/ })).toBeNull();
    expect(within(navigation).queryByRole("button", { name: "新会话" })).toBeNull();
    expect(api.fetch.mock.calls.every(([, init]) => (init.method ?? "GET") === "GET")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]?.[0]).toBe(`${path}/requests`);
    expect(api.fetch.mock.calls.some(([url, init]) => url === "/api/sessions" && init.method === "POST")).toBe(false);
    expect(await screen.findByText("第一条消息", {}, { timeout: 5000 })).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: /查看上下文用量/ }));
    expect(screen.getByRole("dialog").textContent).toContain("500K");
    expect(within(navigation).getByRole("button", { name: "AlphaCode" }).getAttribute("aria-current")).toBe("page");
    expect(within(navigation).queryByRole("button", { name: "新会话" })).toBeNull();
  });

  it("keeps an empty /web project's composer usable after choosing a new draft", async () => {
    api.view(id).state.messages = [];
    api.infos.splice(0);
    await open();
    fireEvent.click(screen.getByRole("button", { name: "在 docs 中新建会话" }));
    expect(screen.queryByRole("button", { name: "新会话" })).toBeNull();
    replaceDraft(input(), "保留当前项目");
    expect((screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole("button", { name: "文件夹 docs" })).toBeTruthy();
    expect(api.fetch.mock.calls.every(([, init]) => (init.method ?? "GET") === "GET")).toBe(true);
  });

  it("keeps typed /web drafts across navigation without adding sidebar placeholders", async () => {
    api.view(id).state.messages = [];
    api.infos.splice(api.infos.findIndex(info => info.id === id), 1);
    await open();
    expect(screen.queryByRole("button", { name: "新会话" })).toBeNull();
    replaceDraft(input(), "尚未发送的草稿");
    expect(screen.queryByRole("button", { name: "新会话" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
    await screen.findByRole("heading", { name: "一个简单、专注的工作区" });
    expect(screen.queryByRole("button", { name: "新会话" })).toBeNull();
    act(() => window.history.back());
    await waitFor(() => expect(input().textContent).toBe("尚未发送的草稿"));
    expect(new URL(window.location.href).searchParams.get("session")).toBe(id);
    replaceDraft(input(), "");
    expect(screen.queryByRole("button", { name: "新会话" })).toBeNull();
    expect(api.fetch.mock.calls.every(([, init]) => (init.method ?? "GET") === "GET")).toBe(true);
  });

  it("reveals an empty /web conversation when its first message arrives from CLI", async () => {
    api.view(id).state.messages = [];
    api.infos.splice(0);
    await open();
    expect(screen.getByRole("heading", { name: /^从 .* 开始构建$/ })).toBeTruthy();
    await act(async () => {
      api.view(id).state.messages = [{ id: "cli-first", role: "user", text: "从终端开始" }];
      api.publish(id);
    });
    expect(await screen.findByText("从终端开始")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /^从 .* 开始构建$/ })).toBeNull();
    expect(screen.getByRole("button", { name: "项目说明与约定" }).getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("button", { name: "新会话" })).toBeNull();
  });

  it("keeps history retry available if an empty /web draft fails to refresh", async () => {
    api.view(id).state.messages = [];
    api.infos.splice(0);
    await open();
    api.overrides.set(path, () => Response.json({ code: "SESSION_NOT_FOUND" }, { status: 404 }));
    await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true); });
    const retry = await screen.findByRole("button", { name: "重试加载历史" });
    expect(screen.queryByRole("button", { name: "新会话" })).toBeNull();
    api.overrides.delete(path);
    fireEvent.click(retry);
    expect(await screen.findByRole("heading", { name: /^从 .* 开始构建$/ })).toBeTruthy();
  });

  it("sends once, renders CLI deltas immediately, keeps the next draft, and cancels the shared request", async () => {
    await open();
    replaceDraft(input(), "你好 server");
    const button = screen.getByRole("button", { name: "发送消息" });
    fireEvent.click(button); fireEvent.click(button);
    await waitFor(() => expect(sends()).toHaveLength(1));
    await waitFor(() => expect(input().textContent).toBe(""));
    expect(await screen.findByText("你好 server", {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText("正在思考")).toBeTruthy();
    const request = JSON.parse(String(sends()[0]?.[1].body));
    expect(request.requestId).toBeTruthy();
    expect(sends()[0]?.[1]).toMatchObject({ method: "POST", credentials: "omit", redirect: "error", headers: { "Content-Type": "application/json" } });
    replaceDraft(input(), "下一条草稿");
    await act(async () => {
      api.view(id).state.messages = [...api.view(id).state.messages, { id: "reply", role: "assistant", text: "**流式", streaming: true }];
      api.publish(id);
    });
    expect(await screen.findByText("**流式")).toBeTruthy();
    expect(screen.queryByText("正在思考")).toBeNull();
    expect(screen.queryByText("正在回复")).toBeNull();
    await act(async () => {
      api.view(id).state.messages = api.view(id).state.messages.map(message => message.id === "reply" ? { ...message, text: "**流式回复**" } : message);
      api.publish(id);
    });
    expect(await screen.findByText("流式回复")).toBeTruthy();
    expect(input().textContent).toBe("下一条草稿");
    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    await waitFor(() => expect(api.fetch.mock.calls.find(([url]) => url === `${path}/cancel`)?.[1].body).toBe(JSON.stringify({ requestId: request.requestId })));
    await waitFor(() => expect((screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("queues successive messages during a reply, restores the queue on navigation and removes only the selected item", async () => {
    await open();
    replaceDraft(input(), "当前任务");
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(input().textContent).toBe(""));
    const activeId = api.view(id).requestId;
    replaceDraft(input(), "第一条排队消息");
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(input(), { key: "Enter", shiftKey: true });
    expect(sends()).toHaveLength(1);
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(input().textContent).toBe(""));
    await screen.findByText("第一条排队消息");
    replaceDraft(input(), "第二条排队消息");
    fireEvent.click(screen.getByRole("button", { name: "加入队列" }));
    await waitFor(() => expect(input().textContent).toBe(""));
    expect(sends()).toHaveLength(3);
    expect(api.view(id).requestId).toBe(activeId);
    expect(screen.getByText("2 条消息排队中 · 当前回复结束后依次发送")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
    expect(screen.queryByRole("region", { name: "待发送消息" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    await screen.findByText("第二条排队消息");
    const queuedId = api.view(id).state.queuedRequests?.[0]?.requestId;
    fireEvent.click(screen.getByRole("button", { name: "移除第 1 条排队消息" }));
    await waitFor(() => expect(screen.queryByText("第一条排队消息")).toBeNull());
    expect(screen.getByText("第二条排队消息")).toBeTruthy();
    expect(api.view(id).requestId).toBe(activeId);
    expect(api.fetch.mock.calls.find(([url]) => url === `${path}/cancel`)?.[1].body)
      .toBe(JSON.stringify({ requestId: queuedId, queuedOnly: true }));
  });

  it("creates a real session in the selected project before submitting its first message", async () => {
    window.history.replaceState(null, "", "/");
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "搭建前端工作区" });
    fireEvent.click(screen.getByRole("button", { name: "在 alphacode-web 中新建会话" }));
    expect(screen.queryByRole("button", { name: /查看上下文用量/ })).toBeNull();
    replaceDraft(input(), "新的任务");
    expect(screen.queryByRole("button", { name: /查看上下文用量/ })).toBeNull();
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(sends()).toHaveLength(1));
    const createdId = new URL(window.location.href).searchParams.get("session");
    expect(createdId).toBeTruthy();
    expect(createdId).not.toMatch(/^local-/);
    expect(sends()[0]?.[0]).toBe(`/api/sessions/${createdId}/requests`);
    if (!createdId) throw new Error("Missing created session");
    expect(api.view(createdId).session.projectId).toBe(api.info("workspace-layout").projectId);
    expect(await screen.findByText("新的任务")).toBeTruthy();
    expect(await screen.findByRole("button", { name: /查看上下文用量/ })).toBeTruthy();
    await waitFor(() => expect(input().textContent).toBe(""));
    expect(within(screen.getByRole("navigation", { name: "文件夹与会话" })).getAllByRole("button", { name: "新会话" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "在 alphacode-web 中新建会话" }));
    expect(screen.queryByRole("button", { name: /查看上下文用量/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
    expect(await screen.findByRole("button", { name: /查看上下文用量/ })).toBeTruthy();
  });

  it("retries an uncertain submission with exactly the same ID and original input without clearing edited text", async () => {
    await open();
    api.overrides.set(`${path}/requests`, () => { throw new TypeError("connection lost after admission"); });
    replaceDraft(input(), "原请求");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await screen.findByRole("button", { name: "重试发送" });
    expect(input().textContent).toBe("原请求");
    replaceDraft(input(), "保留后续草稿");
    api.overrides.delete(`${path}/requests`);
    fireEvent.click(screen.getByRole("button", { name: "重试发送" }));
    await waitFor(() => expect(sends()).toHaveLength(2));
    expect(sends()[1]?.[1].body).toBe(sends()[0]?.[1].body);
    expect(await screen.findByText("原请求")).toBeTruthy();
    expect(input().textContent).toBe("保留后续草稿");
  });

  it("submits on Enter but not Shift+Enter or IME confirmation", async () => {
    await open();
    replaceDraft(input(), "中文输入");
    fireEvent.keyDown(input(), { key: "Enter", shiftKey: true });
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 });
    expect(sends()).toHaveLength(0);
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(sends()).toHaveLength(1));
  });

  it("keeps a late send response attached to its original session after navigation", async () => {
    await open();
    let finish!: (response: Response) => void;
    api.overrides.set(`${path}/requests`, () => new Promise(resolve => { finish = resolve; }));
    replaceDraft(input(), "原会话消息");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(sends()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
    replaceDraft(input(), "另一会话草稿");
    await act(async () => finish(Response.json({ requestId: JSON.parse(String(sends()[0]?.[1].body)).requestId, status: "accepted" })));
    expect(new URL(window.location.href).searchParams.get("session")).toBe("workspace-layout");
    expect(input().textContent).toBe("另一会话草稿");
    fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
    expect(input().textContent).toBe("");
  });

  it("disables sending while disconnected and resumes from a full snapshot", async () => {
    await open();
    replaceDraft(input(), "断线保留草稿");
    await act(async () => {
      for (const controller of api.streams.get(`${path}/events`) ?? []) controller.close();
      api.streams.get(`${path}/events`)?.clear();
    });
    await waitFor(() => expect((screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement).disabled).toBe(true));
    api.view(id).state.messages = [{ id: "during-disconnect", role: "assistant", text: "断线期间完成的回复" }];
    expect(await screen.findByText("断线期间完成的回复", {}, { timeout: 3000 })).toBeTruthy();
    expect(input().textContent).toBe("断线保留草稿");
    expect((screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement).disabled).toBe(false);
    expect(api.fetch.mock.calls.some(([url]) => url.endsWith("/cancel"))).toBe(false);
  });

  it("ignores late GET and older SSE snapshots and releases subscriptions when switching/unmounting", async () => {
    const app = await open();
    let resolve!: (response: Response) => void;
    api.overrides.set(path, () => new Promise(done => { resolve = done; }));
    const old = structuredClone(api.view(id));
    await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true); });
    await act(async () => {
      api.view(id).state.messages = [{ id: "new", role: "assistant", text: "最新回复" }];
      api.publish(id);
    });
    await screen.findByText("最新回复");
    await act(async () => { resolve(Response.json(old)); api.emit(`${path}/events`, old); });
    expect(screen.getByText("最新回复")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
    await waitFor(() => expect(api.streams.get(`${path}/events`)?.size).toBe(0));
    await waitFor(() => expect(api.streams.get("/api/sessions/workspace-layout/events")?.size).toBe(1));
    app.unmount();
    await waitFor(() => expect([...api.streams.values()].every(set => set.size === 0)).toBe(true));
  });

  it("shows shared approvals and posts the exact request and approval IDs", async () => {
    await open();
    await act(async () => {
      Object.assign(api.view(id), { requestId: "cli-request", approvalId: "approval-1" });
      Object.assign(api.view(id).state, { busy: true, canSend: false, approval: {
        name: "run_command", preview: { type: "command", shell: "pwsh", cwd: "C:/work", command: "echo hello" },
      } });
      api.publish(id);
    });
    await screen.findByText("echo hello");
    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    await waitFor(() => expect(api.fetch.mock.calls.find(([url]) => url === `${path}/approval`)?.[1].body)
      .toBe(JSON.stringify({ requestId: "cli-request", approvalId: "approval-1", allow: true })));
    await waitFor(() => expect(screen.queryByRole("button", { name: "允许一次" })).toBeNull());
  });

  it("uploads attached files, sends attachment-only or text+file messages, and renders them in history", async () => {
    const app = await open();
    const fileInput = app.container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();

    const doc = new File(["# 规格文档"], "spec.md", { type: "text/markdown" });
    fireEvent.change(fileInput, { target: { files: [doc] } });
    expect(await screen.findByText("spec.md")).toBeTruthy();
    expect((screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement).disabled).toBe(false);

    // Send with attachment only (empty text).
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(sends()).toHaveLength(1));
    const uploadCall = api.fetch.mock.calls.find(([url, init]) => url === `${path}/uploads` && init.method === "POST");
    expect(uploadCall).toBeTruthy();
    const sentBody = JSON.parse(String(sends()[0]?.[1].body)) as { input: string; attachmentIds?: string[] };
    expect(sentBody.input).toBe("");
    expect(sentBody.attachmentIds).toHaveLength(1);
    expect(await screen.findByRole("link", { name: "打开附件 spec.md" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "移除附件 spec.md" })).toBeNull();
  });

  it("creates a real session before uploading files from a local welcome draft", async () => {
    window.history.replaceState(null, "", "/");
    const app = render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "搭建前端工作区" });
    fireEvent.click(screen.getByRole("button", { name: "在 alphacode-web 中新建会话" }));

    const fileInput = app.container.querySelector('input[type="file"]') as HTMLInputElement;
    const report = new File(["hello world"], "report.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [report] } });
    replaceDraft(input(), "请总结这份报告");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => expect(sends()).toHaveLength(1));
    const createdId = new URL(window.location.href).searchParams.get("session");
    expect(createdId).toBeTruthy();
    expect(api.fetch.mock.calls.some(([url, init]) => url === `/api/sessions/${createdId}/uploads` && init.method === "POST")).toBe(true);
    const body = JSON.parse(String(sends()[0]?.[1].body)) as { input: string; attachmentIds?: string[] };
    expect(body.input).toBe("请总结这份报告");
    expect(body.attachmentIds).toHaveLength(1);
    expect(await screen.findByRole("link", { name: "打开附件 report.txt" })).toBeTruthy();
  });

  it("keeps the draft and allows retrying when file upload fails", async () => {
    const app = await open();
    api.overrides.set(`${path}/uploads`, () => Response.json({ code: "UPLOAD_TOO_LARGE" }, { status: 413 }));
    const fileInput = app.container.querySelector('input[type="file"]') as HTMLInputElement;
    const big = new File(["payload"], "large.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [big] } });
    replaceDraft(input(), "重试上传");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    expect(await screen.findByText(/文件超过大小上限/)).toBeTruthy();
    expect(sends()).toHaveLength(0);
    expect(screen.getByRole("button", { name: "移除附件 large.txt" })).toBeTruthy();

    api.overrides.delete(`${path}/uploads`);
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(await screen.findByRole("link", { name: "打开附件 large.txt" })).toBeTruthy();
  });

  it("inserts multiple pasted images inline in order, rewrites uploaded ref IDs on send, and clears the draft", async () => {
    const app = await open();
    const pngA = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1])], "image.png", { type: "image/png" });
    const pngB = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 3])], "image.png", { type: "image/png" });

    replaceDraft(input(), "请对比");
    fireEvent.paste(input(), { clipboardData: { files: [pngA], items: [], getData: () => "" } });
    fireEvent.paste(input(), { clipboardData: { files: [pngB], items: [], getData: () => "" } });

    await waitFor(() => {
      const inlineDraftChips = Array.from(input().querySelectorAll('[data-attachment-ref]'));
      expect(inlineDraftChips).toHaveLength(2);
    });

    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(sends()).toHaveLength(1));

    const sentBody = JSON.parse(String(sends()[0]?.[1].body)) as { input: string; attachmentIds?: string[] };
    expect(sentBody.attachmentIds).toHaveLength(2);
    const [firstId, secondId] = sentBody.attachmentIds ?? [];
    expect(firstId).toBeTruthy();
    expect(secondId).toBeTruthy();
    expect(sentBody.input).toContain(`![image.png](attachment:${firstId})`);
    expect(sentBody.input).toContain(`![image.png](attachment:${secondId})`);
    expect(sentBody.input.indexOf(`attachment:${firstId}`)).toBeLessThan(sentBody.input.indexOf(`attachment:${secondId}`));

    // Draft clears cleanly after send even though draft IDs were rewritten to uploaded server IDs.
    await waitFor(() => {
      expect(input().querySelectorAll('[data-attachment-ref]')).toHaveLength(0);
      expect(app.container.querySelectorAll('[data-slot="attachment"]')).toHaveLength(0);
    });

    // Sent message renders inline image pills in exact order.
    await waitFor(() => {
      const sentPills = Array.from(app.container.querySelectorAll('[data-slot="inline-message-attachment"]'));
      expect(sentPills.map(el => el.getAttribute("data-attachment-ref"))).toEqual([firstId, secondId]);
    });
  });

  it("renders the user message and thinking state optimistically before /requests resolves, and rolls back on rejection", async () => {
    await open();
    let finish!: (response: Response) => void;
    api.overrides.set(`${path}/requests`, () => new Promise<Response>(resolve => { finish = resolve; }));

    replaceDraft(input(), "立刻乐观显示");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    // Immediately cleared and rendered optimistically while POST /requests is still in flight.
    await waitFor(() => expect(input().textContent).toBe(""));
    expect(await screen.findByText("立刻乐观显示")).toBeTruthy();
    expect(screen.getByText("正在思考")).toBeTruthy();
    expect(screen.queryByText("正在提交…")).toBeNull();
    expect(sends()).toHaveLength(1);

    // Definite rejection removes the optimistic bubble and restores the unsent draft.
    await act(async () => finish(Response.json({ code: "INVALID_INPUT" }, { status: 400 })));
    await waitFor(() => expect(input().textContent).toBe("立刻乐观显示"));
    expect(screen.queryByText("正在思考")).toBeNull();
  });

  it("renders a queued follow-up optimistically while busy without hanging the composer", async () => {
    Object.assign(api.view(id), { requestId: "active-req" });
    Object.assign(api.view(id).state, { busy: true, canSend: false, canQueue: true, phase: "thinking" });
    await open();
    let finish!: (response: Response) => void;
    api.overrides.set(`${path}/requests`, () => new Promise<Response>(resolve => { finish = resolve; }));

    replaceDraft(input(), "乐观排队消息");
    fireEvent.click(screen.getByRole("button", { name: "加入队列" }));

    await waitFor(() => expect(input().textContent).toBe(""));
    expect(await screen.findByText("乐观排队消息")).toBeTruthy();
    expect(screen.queryByText("正在提交…")).toBeNull();

    const sentBody = JSON.parse(String(sends()[0]?.[1].body)) as { requestId: string; input: string };
    const updated = {
      ...api.view(id),
      sequence: api.view(id).sequence + 1,
      state: { ...api.view(id).state, queuedRequests: [{ requestId: sentBody.requestId, input: sentBody.input }] },
    };
    await act(async () => finish(Response.json({ requestId: sentBody.requestId, status: "accepted", view: updated }, { status: 202 })));
    expect(screen.getByText("乐观排队消息")).toBeTruthy();
  });

  it("sends initial draft settings in POST /api/sessions and skips follow-up setup requests when applied", async () => {
    window.history.replaceState(null, "", "/");
    const baseFetch = api.fetch.getMockImplementation();
    if (!baseFetch) throw new Error("Missing fetch fixture");
    api.fetch.mockImplementation(async (url, init) => {
      if (url === "/api/sessions" && init.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          permissionMode?: "ask" | "auto" | "full";
          interactionMode?: "default" | "plan";
          reasoningEffort?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
          title?: string;
        };
        const response = await baseFetch(url, init);
        const created = await response.json() as ReturnType<typeof api.view>;
        if (body.permissionMode) {
          created.state.permissionMode = body.permissionMode;
          created.state.permissionModeSource = "local";
        }
        if (body.interactionMode) created.state.interactionMode = body.interactionMode;
        if (body.reasoningEffort) created.state.reasoningEffort = body.reasoningEffort;
        if (body.title) created.session.title = body.title;
        api.views.set(created.session.id, created);
        return Response.json(created, { status: 201 });
      }
      return baseFetch(url, init);
    });

    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });
    fireEvent.click(screen.getByRole("button", { name: /^切换模型：/ }));
    fireEvent.click(await screen.findByRole("button", { name: "切换审批模式：请求审批" }));
    fireEvent.click(await screen.findByRole("radio", { name: "完全访问" }));
    replaceDraft(input(), "单次初始化消息");
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/permission"))).toHaveLength(0);
    expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/interaction-mode"))).toHaveLength(0);
    expect(api.fetch.mock.calls.filter(([url]) => url.endsWith("/reasoning"))).toHaveLength(0);
  });
});
