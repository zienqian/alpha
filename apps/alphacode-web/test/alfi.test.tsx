import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { MotionProvider } from "@/components/motion-provider";
import { LanguageProvider } from "@/i18n/provider";
import { AlfiPage } from "@/features/personal/alfi-page";
import type { AlfiStateView } from "@/features/personal/api";

function makeState(overrides: Partial<AlfiStateView> = {}): AlfiStateView {
  return {
    instanceId: "inst-1",
    sequence: 1,
    sessionId: "alfi-session-1",
    projectId: "proj-default",
    modelId: "test-model",
    busy: false,
    canSend: true,
    messages: [],
    pendingConfirms: [],
    activeTasks: [],
    ...overrides,
  };
}

function renderAlfi() {
  return render(
    <MotionProvider>
      <LanguageProvider initialPreference="zh-CN">
        <MemoryRouter initialEntries={["/alfi"]}>
          <Routes>
            <Route path="/alfi" element={<AlfiPage />} />
            <Route path="/settings" element={<div>SETTINGS_PAGE</div>} />
          </Routes>
        </MemoryRouter>
      </LanguageProvider>
    </MotionProvider>,
  );
}

describe("AlfiPage", () => {
  it("renders pure chat stream, sends messages, and resolves inline confirm pills", async () => {
    const initial = makeState({
      messages: [
        { id: "m1", role: "user", text: "帮我修下构建慢的问题", createdAt: "2026-12-06T09:00:00.000Z" },
        { id: "m2", role: "assistant", text: "改完 [report.md](report.md) 并跑绿测试了，要直接合并到 main 吗？", createdAt: "2026-12-06T09:10:00.000Z" },
      ],
      pendingConfirms: [
        {
          id: "conf-1",
          taskId: "task-1",
          kind: "merge_worktree",
          prompt: "要直接合并到 main 吗？",
          options: [
            { id: "merge", label: "合吧", style: "primary" },
            { id: "keep", label: "先放分支里", style: "neutral" },
          ],
          createdAt: "2026-12-05T23:00:00.000Z",
        },
      ],
    });
    const afterConfirm = makeState({
      sequence: 2,
      messages: [
        ...initial.messages,
        { id: "m3", role: "user", text: "合吧" },
        { id: "m4", role: "assistant", text: "好，已经合回主分支了。" },
      ],
      pendingConfirms: [],
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/personal/alfi") {
        return new Response(JSON.stringify(initial), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/personal/alfi/events") {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(initial)}\n\n`));
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url === "/api/personal/alfi/confirm" && init?.method === "POST") {
        return new Response(JSON.stringify(afterConfirm), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/personal/alfi/messages" && init?.method === "POST") {
        return new Response(JSON.stringify({ requestId: "r1", status: "accepted" }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderAlfi();

    expect(await screen.findByText("帮我修下构建慢的问题")).toBeTruthy();
    expect(document.querySelector('[data-slot="session-outline"]')).toBeNull();
    const fileLink = await screen.findByRole("link", { name: "report.md" });
    expect(fileLink.getAttribute("href")).toBe("/api/personal/alfi/files?path=report.md&mode=open");
    const mergeBtn = await screen.findByRole("button", { name: "合吧" });
    fireEvent.click(mergeBtn);

    expect(await screen.findByText("好，已经合回主分支了。")).toBeTruthy();

    const input = screen.getByPlaceholderText("发送消息");
    fireEvent.change(input, { target: { value: "帮我整理下周计划" } });
    // IME composition Enter must not submit prematurely.
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(fetchMock).not.toHaveBeenCalledWith("/api/personal/alfi/messages", expect.anything());

    const form = input.closest("form");
    if (!form) throw new Error("Expected composer form");
    fireEvent.submit(form);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/personal/alfi/messages",
        expect.objectContaining({ method: "POST" }),
      );
    });
  });

  it("allows continuous multi-message sending while busy and configures connectors", async () => {
    const busyState = makeState({
      busy: true,
      canSend: true,
      messages: [
        { id: "m1", role: "user", text: "第一条" },
      ],
      connectors: [],
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/personal/alfi") {
        return new Response(JSON.stringify(busyState), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/personal/alfi/events") {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(busyState)}\n\n`));
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url === "/api/personal/alfi/messages" && init?.method === "POST") {
        return new Response(JSON.stringify({ requestId: "r-burst", status: "accepted" }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/personal/connectors" && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ catalog: [], connectors: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/personal/connectors" && init?.method === "POST") {
        return new Response(JSON.stringify({
          connector: {
            id: "github",
            type: "github",
            name: "GitHub",
            enabled: true,
            config: {},
            hasSecret: true,
            maskedSecret: "ghp_…7890",
            status: "connected",
          },
        }), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/personal/connectors/github/test" && init?.method === "POST") {
        return new Response(JSON.stringify({
          ok: true,
          status: "connected",
          message: "已连接 GitHub (@ziyang)",
          connector: {
            id: "github",
            type: "github",
            name: "GitHub",
            enabled: true,
            config: {},
            hasSecret: true,
            maskedSecret: "ghp_…7890",
            status: "connected",
            statusMessage: "已连接 GitHub (@ziyang)",
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderAlfi();

    expect(await screen.findByText("第一条")).toBeTruthy();
    // Like Codex Dot, the composer always keeps the Send button (never swaps to a Stop square).
    expect(screen.queryByRole("button", { name: "停止回复" })).toBeNull();
    expect(screen.getByRole("button", { name: "发送消息" })).toBeTruthy();

    // Typing while busy enables Send immediately and allows firing multiple messages.
    const input = screen.getByPlaceholderText("发送消息");
    fireEvent.change(input, { target: { value: "第二条紧跟着发" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    expect(await screen.findByText("第二条紧跟着发")).toBeTruthy();

    fireEvent.change(input, { target: { value: "第三条也马上发" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    expect(await screen.findByText("第三条也马上发")).toBeTruthy();

    // Open Connectors dialog, validate blank secret is rejected before POST, then configure GitHub.
    fireEvent.click(screen.getByRole("button", { name: "连接器" }));
    expect(await screen.findByText("GitHub")).toBeTruthy();
    const configureButtons = screen.getAllByRole("button", { name: "配置" });
    const firstConfigure = configureButtons[0];
    if (!firstConfigure) throw new Error("Expected configure button");
    fireEvent.click(firstConfigure);

    fireEvent.click(screen.getByRole("button", { name: "保存并测试" }));
    expect(await screen.findByText("请先填写有效的 Token 或地址。")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/personal/connectors", expect.objectContaining({ method: "POST" }));

    const tokenInput = screen.getByPlaceholderText("Token / API Key");
    fireEvent.change(tokenInput, { target: { value: "ghp_demo1234567890" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并测试" }));

    expect((await screen.findAllByText("已连接 GitHub (@ziyang)")).length).toBeGreaterThan(0);
  });

  it("shows a clean settings shortcut when MODEL_REQUIRED is returned", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "MODEL_REQUIRED" }), {
      status: 409,
      headers: { "Content-Type": "application/json" },
    })));

    renderAlfi();
    const settingsBtn = await screen.findByRole("button", { name: "前往设置" });
    fireEvent.click(settingsBtn);
    expect(await screen.findByText("SETTINGS_PAGE")).toBeTruthy();
  });

  it("hides phantom typing bubble when thinking is false and supports Cancel in MCP editor", async () => {
    const postCommitState = makeState({
      busy: true,
      thinking: false,
      canSend: true,
      messages: [
        { id: "u1", role: "user", text: "好了吗" },
        { id: "a1", role: "assistant", text: "已经处理好了。" },
      ],
      connectors: [],
    });

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/personal/alfi") {
        return new Response(JSON.stringify(postCommitState), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/personal/alfi/events") {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(postCommitState)}\n\n`));
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url === "/api/personal/connectors") {
        return new Response(JSON.stringify({ catalog: [], connectors: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    }));

    renderAlfi();
    expect(await screen.findByText("已经处理好了。")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Alfi 正在回复" })).toBeNull();

    // Open Connectors -> Add MCP Server -> Cancel cleanly closes the inline form.
    fireEvent.click(screen.getByRole("button", { name: "连接器" }));
    fireEvent.click(await screen.findByRole("button", { name: "添加 MCP 服务" }));
    expect(screen.getByLabelText("MCP 服务地址（HTTP）")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByLabelText("MCP 服务地址（HTTP）")).toBeNull();
  });
});
