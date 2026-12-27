import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  it("exposes merge recovery in the chat and preserves keyboard focus on its controls", async () => {
    const initial = makeState({ mergeRecoveries: [{ taskId: "task-1", title: "Recover interrupted merge", phase: "prepared",
      repoRoot: "C:/repo", targetRef: "refs/heads/main", targetHead: "a".repeat(40), sourceHead: "b".repeat(40), busy: false }] });
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/events")) return new Response(new ReadableStream(), { headers: { "Content-Type": "text/event-stream" } });
      const payload = String(input).endsWith("/merge-recovery")
        ? { outcome: "retry", state: makeState({ sequence: 2, mergeRecoveries: [] }) } : initial;
      return new Response(JSON.stringify(payload), { headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetch);
    renderAlfi();
    const summary = await screen.findByText("Recover interrupted merge");
    summary.focus();
    fireEvent.keyDown(summary, { key: " " });
    expect(document.activeElement).toBe(summary);
    fireEvent.click(summary);
    fireEvent.click(screen.getByRole("button", { name: "重新对账" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("可在对话中重新确认"));
    expect(screen.queryByText("Recover interrupted merge")).toBeNull();
  });

  it("renders pure chat stream with file links, omits confirm buttons, and sends messages", async () => {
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
    // Confirmations happen purely through chat replies — no confirm buttons clutter the stream.
    expect(screen.queryByRole("button", { name: "合吧" })).toBeNull();
    expect(screen.queryByRole("button", { name: "先放分支里" })).toBeNull();

    const input = screen.getByPlaceholderText("发送消息");
    fireEvent.change(input, { target: { value: "合吧" } });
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

    // Open Connectors dialog via the top-right Alfi config popover, validate blank secret, then configure GitHub.
    fireEvent.click(screen.getByRole("button", { name: "Alfi 配置" }));
    fireEvent.click(await screen.findByRole("button", { name: /连接器/ }));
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

    // Open Connectors via Alfi config popover -> Add MCP Server -> Cancel cleanly closes the inline form.
    fireEvent.click(screen.getByRole("button", { name: "Alfi 配置" }));
    fireEvent.click(await screen.findByRole("button", { name: /连接器/ }));
    fireEvent.click(await screen.findByRole("button", { name: "添加 MCP 服务" }));
    expect(screen.getByLabelText("MCP 服务地址（HTTP）")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByLabelText("MCP 服务地址（HTTP）")).toBeNull();
  });

  it("manages recurring schedules: validates on submit, creates, runs now, pauses, and confirms delete", async () => {
    const initial = makeState({
      schedules: [],
      connectors: [],
    });
    const createdSchedule = {
      id: "sched-1",
      name: "晨间 PR 巡检",
      prompt: "检查打开的 PR 并汇总需要评审的内容",
      projectId: "proj-alpha",
      projectName: "Alpha",
      expression: "every 30m",
      valid: true,
      autoArchiveNoop: true,
      enabled: true,
      nextRunAt: "2026-12-10T10:30:00.000Z",
      lastRunStatus: "idle" as const,
      running: false,
      createdAt: "2026-12-10T10:00:00.000Z",
      updatedAt: "2026-12-10T10:00:00.000Z",
    };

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
      if (url === "/api/personal/schedules" && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({
          schedules: [],
          projects: [{ id: "proj-alpha", name: "Alpha" }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/personal/schedules" && init?.method === "POST") {
        return new Response(JSON.stringify({ schedule: createdSchedule }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/personal/schedules/sched-1/run" && init?.method === "POST") {
        return new Response(JSON.stringify({
          ok: true,
          schedule: { ...createdSchedule, running: true, lastRunStatus: "running", lastRunAt: "2026-12-10T10:01:00.000Z" },
        }), { status: 202, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/personal/schedules/sched-1" && init?.method === "PATCH") {
        return new Response(JSON.stringify({
          schedule: { ...createdSchedule, enabled: false, nextRunAt: undefined },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/personal/schedules/sched-1" && init?.method === "DELETE") {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderAlfi();
    expect(await screen.findByText(/嗨，我是 Alfi/)).toBeTruthy();

    // Open Automations dialog from the top-right Alfi config popover.
    fireEvent.click(screen.getByRole("button", { name: "Alfi 配置" }));
    fireEvent.click(await screen.findByRole("button", { name: /定时巡检/ }));
    expect(await screen.findByText("还没有定时巡检")).toBeTruthy();

    // Click primary empty-state CTA to open form.
    const createButtons = screen.getAllByRole("button", { name: "新建定时任务" });
    fireEvent.click(createButtons[0]!);

    // Submit empty form -> inline validation errors appear without disabling submit.
    const submitButton = screen.getByRole("button", { name: "新建定时任务" });
    fireEvent.click(submitButton);
    expect(await screen.findByText("填写定时任务名称。")).toBeTruthy();
    expect(screen.getByText("填写需要 Alfi 检查的内容。")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/personal/schedules", expect.objectContaining({ method: "POST" }));

    // Fill fields using preset chip & project select.
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "晨间 PR 巡检" } });
    fireEvent.click(screen.getByRole("button", { name: "每 30 分钟" }));
    fireEvent.change(screen.getByLabelText("巡检说明"), { target: { value: "检查打开的 PR 并汇总需要评审的内容" } });
    fireEvent.change(screen.getByLabelText("作用范围"), { target: { value: "proj-alpha" } });
    fireEvent.click(screen.getByRole("button", { name: "新建定时任务" }));

    // Schedule card renders with name, cadence, project, and active status.
    expect(await screen.findByText("晨间 PR 巡检")).toBeTruthy();
    expect(screen.getByText("every 30m")).toBeTruthy();
    expect(screen.getByText("Alpha")).toBeTruthy();

    // Trigger Run now -> POST /api/personal/schedules/sched-1/run.
    fireEvent.click(screen.getByRole("button", { name: "立即运行" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/personal/schedules/sched-1/run",
        expect.objectContaining({ method: "POST" }),
      );
    });

    // Pause toggle -> PATCH /api/personal/schedules/sched-1.
    fireEvent.click(screen.getByRole("switch", { name: "启用定时任务 晨间 PR 巡检" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/personal/schedules/sched-1",
        expect.objectContaining({ method: "PATCH" }),
      );
    });
    expect(await screen.findByText("已暂停")).toBeTruthy();

    // Two-step inline Delete confirmation -> Escape cancels, then confirm deletes.
    fireEvent.click(screen.getByRole("button", { name: "删除 晨间 PR 巡检" }));
    const confirmDeleteBtn = await screen.findByRole("button", { name: "删除定时任务" });
    fireEvent.keyDown(confirmDeleteBtn, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "删除定时任务" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "删除 晨间 PR 巡检" }));
    fireEvent.click(await screen.findByRole("button", { name: "删除定时任务" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/personal/schedules/sched-1",
        expect.objectContaining({ method: "DELETE" }),
      );
    });
    expect(await screen.findByText("还没有定时巡检")).toBeTruthy();
  });

  it("keeps the composer clean and opens the floating Alfi overview card from the avatar and top-right controls", async () => {
    const initial = makeState({
      messages: [
        { id: "m1", role: "assistant", text: "已生成截图 [01-聊天与成果.png](shots/01-聊天与成果.png) 和报告 [summary.md](summary.md)。" },
      ],
      activeTasks: [
        {
          id: "t1",
          title: "整理前端构建日志",
          kind: "coding",
          status: "running",
          workerSessionId: "w-1",
          outputRef: "artifacts/build-log.md",
        },
      ],
      connectors: [
        {
          id: "github",
          type: "github",
          name: "GitHub",
          enabled: true,
          config: {},
          hasSecret: true,
          status: "connected",
        },
      ],
      schedules: [],
    });

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/personal/alfi") {
        return new Response(JSON.stringify(initial), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/personal/alfi/events") {
        return new Response(new ReadableStream(), { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response("{}", { status: 404 });
    }));

    renderAlfi();
    expect(await screen.findByText(/已生成截图/)).toBeTruthy();

    // Bottom composer should contain only the Send button (no connectors, schedules, or phone buttons).
    const input = screen.getByPlaceholderText("发送消息");
    const form = input.closest("form");
    if (!form) throw new Error("Expected composer form");
    const composerButtons = within(form).getAllByRole("button");
    expect(composerButtons).toHaveLength(1);
    expect(composerButtons[0]?.getAttribute("aria-label")).toBe("发送消息");

    // Top-right toolbar exposes More, Voice Call, Configure, and Panel toggle.
    expect(screen.getByRole("button", { name: "更多操作" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "给 Alfi 打电话" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Alfi 配置" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "展开或收起 Alfi 面板" })).toBeTruthy();

    // Clicking the centered Alfi avatar opens the floating overview card with status, activity, and outputs.
    fireEvent.click(screen.getByRole("button", { name: "查看 Alfi 状态与配置" }));
    const card = await screen.findByRole("complementary", { name: "Alfi 概览" });
    expect(within(card).getByText("1 个已连接")).toBeTruthy();
    expect(within(card).getByText("整理前端构建日志")).toBeTruthy();
    expect(within(card).getByRole("link", { name: "build-log.md" })).toBeTruthy();
    expect(within(card).getByRole("link", { name: "01-聊天与成果.png" })).toBeTruthy();

    // Pressing Escape dismisses the floating overview card.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("complementary", { name: "Alfi 概览" })).toBeNull();
    });
  });

  it("opens the background session drawer from recent activity and renders tool calls and replies", async () => {
    const initial = makeState({
      activeTasks: [
        {
          id: "task-live",
          title: "排查构建日志",
          kind: "coding",
          status: "running",
          workerSessionId: "w-live",
        },
      ],
      recentTasks: [
        {
          id: "task-live",
          title: "排查构建日志",
          kind: "coding",
          status: "running",
          workerSessionId: "w-live",
          updatedAt: "2026-12-25T10:00:00.000Z",
        },
        {
          id: "task-done",
          title: "汇总周报要点",
          kind: "research",
          status: "completed",
          workerSessionId: "w-done",
          outputRef: "notes/weekly.md",
          updatedAt: "2026-12-25T09:30:00.000Z",
        },
      ],
    });

    const liveSessionInitial = {
      instanceId: "inst-1",
      sequence: 1,
      task: {
        id: "task-live",
        shortId: "live0001",
        title: "排查构建日志",
        goal: "检查构建失败原因",
        kind: "coding",
        status: "running",
        isolationMode: "git_worktree",
        workspaceRoot: "/repo",
        worktreeBranch: "alfi/build-fix",
        workerSessionId: "w-live",
        createdAt: "2026-12-25T09:59:00.000Z",
        updatedAt: "2026-12-25T10:00:00.000Z",
        lastActivityAt: "2026-12-25T10:00:00.000Z",
      },
      busy: true,
      phase: "running",
      status: "Running",
      modelId: "gpt-5",
      pendingInputCount: 2,
      archived: false,
      messages: [
        { id: "u1", role: "user", text: "任务目标：检查构建失败原因" },
        {
          id: "tool-1",
          role: "tool",
          text: "run_command",
          note: "Completed",
          noteCode: "succeeded",
          tool: {
            id: "tool-1",
            assistantId: "a1",
            callId: "c1",
            name: "run_command",
            status: "succeeded",
            description: "bun run build",
            command: "bun run build",
            output: "Build succeeded in 1.2s",
            exitCode: 0,
          },
        },
      ],
    };

    const liveSessionUpdated = {
      ...liveSessionInitial,
      sequence: 2,
      busy: false,
      phase: "idle",
      status: "completed",
      task: { ...liveSessionInitial.task, status: "completed" },
      messages: [
        ...liveSessionInitial.messages,
        { id: "a2", role: "assistant", text: "已经定位到缺少环境变量并验证构建通过。" },
      ],
    };

    const archivedSession = {
      instanceId: "inst-1",
      sequence: 1,
      task: {
        id: "task-done",
        shortId: "done0001",
        title: "汇总周报要点",
        goal: "整理本周进展",
        kind: "research",
        status: "completed",
        isolationMode: "shared_readonly",
        workspaceRoot: "/repo",
        workerSessionId: "w-done",
        outputRef: "notes/weekly.md",
        createdAt: "2026-12-25T09:20:00.000Z",
        updatedAt: "2026-12-25T09:30:00.000Z",
        lastActivityAt: "2026-12-25T09:30:00.000Z",
      },
      busy: false,
      phase: "idle",
      status: "completed",
      archived: true,
      messages: [
        { id: "u-done", role: "user", text: "任务目标：整理本周进展" },
        { id: "a-done", role: "assistant", text: "本周完成了 3 项核心需求并已写入周报。" },
      ],
    };

    let liveSseController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/personal/alfi") {
        return new Response(JSON.stringify(initial), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/personal/alfi/events") {
        return new Response(new ReadableStream(), { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url === "/api/personal/tasks/task-live/session") {
        return new Response(JSON.stringify(liveSessionInitial), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/personal/tasks/task-live/session/events") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            liveSseController = controller;
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url === "/api/personal/tasks/task-done/session") {
        return new Response(JSON.stringify(archivedSession), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderAlfi();
    await screen.findByPlaceholderText("发送消息");

    // Open overview card and verify both running and completed tasks appear in Recent activity.
    fireEvent.click(screen.getByRole("button", { name: "展开或收起 Alfi 面板" }));
    const card = await screen.findByRole("complementary", { name: "Alfi 概览" });
    const liveTaskBtn = within(card).getByRole("button", { name: "查看「排查构建日志」的后台会话" });
    expect(within(card).getByRole("button", { name: "查看「汇总周报要点」的后台会话" })).toBeTruthy();

    // Click running task -> opens right-side sheet, loads initial snapshot, and streams live updates.
    fireEvent.click(liveTaskBtn);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("排查构建日志")).toBeTruthy();
    expect(await within(dialog).findByText("alfi/build-fix")).toBeTruthy();
    expect(await within(dialog).findByText("待合并指令 2 条")).toBeTruthy();
    expect((await within(dialog).findAllByText("bun run build")).length).toBeGreaterThan(0);
    expect(await within(dialog).findByText("Build succeeded in 1.2s")).toBeTruthy();

    // Push live SSE completion update and verify assistant final reply renders.
    await waitFor(() => expect(liveSseController).toBeDefined());
    liveSseController?.enqueue(encoder.encode(`data: ${JSON.stringify(liveSessionUpdated)}\n\n`));
    expect(await within(dialog).findByText("已经定位到缺少环境变量并验证构建通过。")).toBeTruthy();

    // Close sheet, reopen card, and inspect the completed archived task (should NOT open SSE).
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "展开或收起 Alfi 面板" }));
    const cardAgain = await screen.findByRole("complementary", { name: "Alfi 概览" });
    fireEvent.click(within(cardAgain).getByRole("button", { name: "查看「汇总周报要点」的后台会话" }));

    const archivedDialog = await screen.findByRole("dialog");
    expect(await within(archivedDialog).findByText("本周完成了 3 项核心需求并已写入周报。")).toBeTruthy();
    expect(within(archivedDialog).getByRole("link", { name: "weekly.md" })).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/personal/tasks/task-done/session/events",
      expect.anything(),
    );
  });

  it("surfaces tool_confirm approvals above the composer and resolves them via /api/personal/alfi/confirm", async () => {
    const waitingState = makeState({
      sequence: 1,
      pendingConfirms: [
        {
          id: "conf-tool-1",
          taskId: "task-clean",
          kind: "tool_confirm",
          prompt: "后台处理「清理缓存」时准备执行 `rm -rf ./dist`，确认要继续吗？",
          options: [
            { id: "allow", label: "继续执行", style: "primary" },
            { id: "deny", label: "先别执行", style: "neutral" },
          ],
          createdAt: "2026-12-27T02:50:00.000Z",
        },
      ],
    });
    const resolvedState = makeState({
      sequence: 2,
      pendingConfirms: [],
      messages: [
        { id: "m-confirm-1", role: "assistant", text: "好，已经放行继续执行了。" },
      ],
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/personal/alfi") {
        return new Response(JSON.stringify(waitingState), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/personal/alfi/events") {
        return new Response(new ReadableStream(), { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url === "/api/personal/alfi/confirm" && init?.method === "POST") {
        return new Response(JSON.stringify(resolvedState), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderAlfi();

    const confirmRegion = await screen.findByRole("region", { name: "后台命令确认" });
    expect(within(confirmRegion).getByText(/rm -rf \.\/dist/)).toBeTruthy();

    fireEvent.click(within(confirmRegion).getByRole("button", { name: "继续执行" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/personal/alfi/confirm",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ taskId: "task-clean", confirmId: "conf-tool-1", choice: "allow" }),
        }),
      );
    });
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "后台命令确认" })).toBeNull();
    });
    expect(await screen.findByText("好，已经放行继续执行了。")).toBeTruthy();
  });
});
