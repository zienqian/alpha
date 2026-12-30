import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render as renderReact, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import { MotionProvider } from "@/components/motion-provider";
import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { LanguageProvider } from "@/i18n/provider";
import { SessionSidebar } from "@/features/sessions/session-sidebar";
import { ChannelsActivityPage } from "@/features/channels/activity-page";
import { TasksKanbanPage } from "@/features/channels/tasks-kanban-page";
import { ChannelWorkspacePage } from "@/features/channels/channel-workspace-page";
import type {
  ChannelRoomView,
  ChannelsStateView,
  ChannelThreadView,
  DetectedChannelRuntime,
} from "@/features/channels/api";
import { render } from "./render";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const MOCK_RUNTIMES: readonly DetectedChannelRuntime[] = [
  { id: "alphacode", label: "AlphaCode", description: "开箱即用，复用当前 Provider", available: true, isDefault: true },
  { id: "claude-code", label: "Claude Code", description: "本机 Claude Code CLI 引擎", available: true },
  { id: "codex", label: "Codex", description: "本机 OpenAI Codex CLI 引擎", available: false, installHint: "npm i -g @openai/codex" },
  { id: "external", label: "External Agent", description: "外部独立程序", available: true, advanced: true },
];

const MOCK_AGENTS: ChannelsStateView["agents"] = [
  {
    id: "cindy",
    handle: "cindy",
    displayName: "Cindy",
    description: "引导搭档，帮你通过 Action Card 搭建 Agent 团队与频道",
    runtime: "alphacode",
    isOnboarding: true,
    capabilityScopes: ["channel:read", "message:send", "action:prepare"],
    presence: "online",
    dmChannelId: "dm:cindy",
    lastSeenAt: "2026-12-19T08:00:00Z",
    createdAt: "2026-12-19T08:00:00Z",
  },
  {
    id: "architect",
    handle: "architect",
    displayName: "architect",
    description: "负责系统架构评审与安全走查",
    runtime: "claude-code",
    model: "claude-sonnet-4-5",
    capabilityScopes: ["channel:read", "message:send", "task:manage"],
    presence: "online",
    dmChannelId: "dm:architect",
    lastSeenAt: "2026-12-19T08:00:00Z",
    createdAt: "2026-12-19T08:01:00Z",
  },
];

function makeChannelsState(): ChannelsStateView {
  return {
    instanceId: "inst-ch-1",
    sequence: 1,
    channels: [
      { id: "all", kind: "public", slug: "all", title: "all", topic: "全员广播", unreadCount: 0, mentionCount: 0, latestSeq: 1, updatedAt: "2026-12-19T08:00:00Z" },
      { id: "onboarding", kind: "private", slug: "onboarding", title: "onboarding", topic: "与 Cindy 搭建团队", unreadCount: 1, mentionCount: 0, latestSeq: 2, updatedAt: "2026-12-19T08:05:00Z" },
      { id: "ch:launch", kind: "private", slug: "launch", title: "上线排查", topic: "私密频道", unreadCount: 0, mentionCount: 0, latestSeq: 2, updatedAt: "2026-12-19T08:05:00Z" },
    ],
    dms: [
      { id: "dm:cindy", kind: "dm", slug: "dm-cindy", title: "Cindy", dmAgentId: "cindy", unreadCount: 0, mentionCount: 0, latestSeq: 1, updatedAt: "2026-12-19T08:00:00Z" },
      { id: "dm:architect", kind: "dm", slug: "dm-architect", title: "architect", dmAgentId: "architect", unreadCount: 1, mentionCount: 0, latestSeq: 2, updatedAt: "2026-12-19T08:01:00Z" },
    ],
    agents: MOCK_AGENTS,
    tasks: [
      {
        id: "task-1",
        key: "ALF-1",
        channelId: "all",
        threadRootId: "msg-root-1",
        title: "修复 SSE 重连断流",
        description: "补齐重连退避与 seq 续传",
        status: "in_progress",
        priority: "P1",
        assigneeAgentId: "cindy",
        runSummary: "● cindy 正在验证",
        createdBy: "user",
        createdAt: "2026-12-19T08:00:00Z",
        updatedAt: "2026-12-19T08:05:00Z",
      },
      {
        id: "task-2",
        key: "ALF-2",
        channelId: "all",
        title: "评审认证边界安全策略",
        status: "in_review",
        priority: "P2",
        assigneeAgentId: "architect",
        createdBy: "user",
        createdAt: "2026-12-19T08:01:00Z",
        updatedAt: "2026-12-19T08:06:00Z",
      },
    ],
    activity: [],
    runtimes: MOCK_RUNTIMES,
    unreadActivityCount: 2,
  };
}

function makeOnboardingRoomView(): ChannelRoomView {
  return {
    instanceId: "inst-ch-1",
    sequence: 2,
    channel: {
      id: "onboarding",
      kind: "private",
      slug: "onboarding",
      title: "onboarding",
      topic: "与 Cindy 对话，搭建 Agent 团队与频道",
      archived: false,
      createdAt: "2026-12-19T08:00:00Z",
      updatedAt: "2026-12-19T08:10:00Z",
    },
    members: [MOCK_AGENTS[0]!],
    messages: [
      {
        seq: 1,
        id: "msg-cindy-card",
        channelId: "onboarding",
        actionCardId: "act-agent-1",
        authorKind: "agent",
        authorId: "cindy",
        authorName: "Cindy",
        authorHandle: "@cindy",
        authorRuntime: "alphacode",
        content: "我帮你起草了一位负责前端界面的 Agent，确认即可创建。",
        mentions: [],
        readBy: [],
        replyCount: 0,
        actionCard: {
          id: "act-agent-1",
          kind: "agent:create",
          channelId: "onboarding",
          messageId: "msg-cindy-card",
          preparedByAgentId: "cindy",
          status: "pending",
          title: "创建 Agent @frontend",
          payload: {
            handle: "frontend",
            description: "负责前端组件与交互体验端到端交付",
            suggestedRuntime: "claude-code",
          },
          createdAt: "2026-12-19T08:02:00Z",
        },
        createdAt: "2026-12-19T08:02:00Z",
      },
      {
        seq: 2,
        id: "msg-cindy-q",
        channelId: "onboarding",
        actionCardId: "act-q-1",
        authorKind: "agent",
        authorId: "cindy",
        authorName: "Cindy",
        authorHandle: "@cindy",
        authorRuntime: "alphacode",
        content: "顺便确认一下，我们第一阶段先聚焦哪一块？",
        mentions: [],
        readBy: [],
        replyCount: 0,
        actionCard: {
          id: "act-q-1",
          kind: "question:ask",
          channelId: "onboarding",
          messageId: "msg-cindy-q",
          preparedByAgentId: "cindy",
          status: "pending",
          title: "第一阶段先聚焦哪一块？",
          payload: {
            question: "第一阶段先聚焦哪一块？",
            options: [
              { id: "o1", label: "任务看板体验" },
              { id: "o2", label: "文档自动化" },
            ],
          },
          createdAt: "2026-12-19T08:03:00Z",
        },
        createdAt: "2026-12-19T08:03:00Z",
      },
    ],
    tasks: [],
    artifacts: [],
    workingAgents: [],
  };
}

function makeRoomView(kind: "public" | "dm"): ChannelRoomView {
  if (kind === "dm") {
    return {
      instanceId: "inst-ch-1",
      sequence: 2,
      channel: {
        id: "dm:architect",
        kind: "dm",
        slug: "dm-architect",
        title: "architect",
        dmAgentId: "architect",
        archived: false,
        createdAt: "2026-12-19T08:00:00Z",
        updatedAt: "2026-12-19T08:10:00Z",
      },
      members: [MOCK_AGENTS[1]!],
      messages: [
        {
          seq: 1,
          id: "dm-m1",
          channelId: "dm:architect",
          authorKind: "agent",
          authorId: "architect",
          authorName: "architect",
          authorHandle: "@architect",
          authorRuntime: "claude-code",
          content: "已使用本机 Claude Code 引擎就绪，随时派活。",
          mentions: [],
          readBy: [],
          replyCount: 0,
          createdAt: "2026-12-19T08:05:00Z",
        },
      ],
      tasks: [],
      artifacts: [],
      workingAgents: [],
    };
  }

  return {
    instanceId: "inst-ch-1",
    sequence: 2,
    channel: {
      id: "all",
      kind: "public",
      slug: "all",
      title: "all",
      topic: "全员广播频道",
      pinnedArtifactId: "art-1",
      archived: false,
      createdAt: "2026-12-19T08:00:00Z",
      updatedAt: "2026-12-19T08:10:00Z",
    },
    members: MOCK_AGENTS,
    messages: [
      {
        seq: 1,
        id: "msg-root-1",
        channelId: "all",
        authorKind: "user",
        authorId: "user",
        authorName: "你",
        content: "请 @cindy 和 @architect 看一下 SSE 重连方案",
        mentions: ["cindy", "architect"],
        readBy: ["cindy"],
        replyCount: 1,
        replyPreviews: [
          {
            id: "msg-rep-1",
            authorKind: "agent",
            authorId: "cindy",
            authorName: "Cindy",
            authorHandle: "@cindy",
            content: "已确认根因，正在补单测。",
            createdAt: "2026-12-19T08:03:00Z",
          },
        ],
        createdAt: "2026-12-19T08:02:00Z",
      },
    ],
    tasks: makeChannelsState().tasks,
    artifacts: [
      {
        id: "art-1",
        channelId: "all",
        title: "SSE 重连架构 RFC",
        version: 2,
        content: "# RFC v2\nExponential backoff + durable inbox.",
        isAnnouncement: true,
        lastNote: "补充幂等 ack",
        updatedBy: "architect",
        updatedAt: "2026-12-19T08:04:00Z",
      },
    ],
    pinnedArtifact: {
      id: "art-1",
      channelId: "all",
      title: "SSE 重连架构 RFC",
      version: 2,
      content: "# RFC v2\nExponential backoff + durable inbox.",
      isAnnouncement: true,
      lastNote: "补充幂等 ack",
      updatedBy: "architect",
      updatedAt: "2026-12-19T08:04:00Z",
    },
    workingAgents: [],
  };
}

function makeThreadView(): ChannelThreadView {
  return {
    channelId: "all",
    rootMessage: makeRoomView("public").messages[0]!,
    replies: [
      {
        seq: 2,
        id: "msg-rep-1",
        channelId: "all",
        threadRootId: "msg-root-1",
        authorKind: "agent",
        authorId: "cindy",
        authorName: "Cindy",
        authorHandle: "@cindy",
        authorRuntime: "alphacode",
        content: "已确认根因，正在补单测。",
        mentions: [],
        readBy: [],
        replyCount: 0,
        createdAt: "2026-12-19T08:03:00Z",
      },
    ],
    following: true,
    reminders: [],
  };
}

describe("Raft Channels + Cindy Action Cards + Multica Kanban Frontend", () => {
  it("renders Multica board & list views, creates a task via modal, filters via popover, opens peek panel, initializes Worktree, and sends thread reply", async () => {
    let currentState = makeChannelsState();
    const thread = makeThreadView();
    const worktreeCalls: string[] = [];
    const replyCalls: string[] = [];
    const createdPayloads: Record<string, unknown>[] = [];
    const patchCalls: { taskId: string; body: Record<string, unknown> }[] = [];
    const deletedIds: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/channels/events")) {
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.endsWith("/api/channels/state")) {
        return Response.json(currentState);
      }
      if (url.endsWith("/api/channels/tasks") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          channelId: string;
          title: string;
          description?: string;
          status?: "backlog" | "todo" | "in_progress" | "in_review" | "blocked" | "done" | "cancelled";
          priority?: "urgent" | "P1" | "P2" | "P3" | "none";
          assigneeAgentId?: string;
        };
        createdPayloads.push(body);
        const createdTask = {
          id: `task-${createdPayloads.length + 2}`,
          key: `ALF-${createdPayloads.length + 2}`,
          channelId: body.channelId,
          title: body.title,
          description: body.description,
          status: body.status ?? "todo",
          priority: body.priority ?? "none",
          position: (createdPayloads.length + 2) * 1000,
          assigneeAgentId: body.assigneeAgentId,
          createdBy: "user",
          createdAt: "2026-12-19T08:10:00Z",
          updatedAt: "2026-12-19T08:10:00Z",
        };
        currentState = {
          ...currentState,
          sequence: currentState.sequence + 1,
          tasks: [...currentState.tasks, createdTask],
        };
        return Response.json({ task: createdTask, state: currentState }, { status: 201 });
      }
      const patchMatch = /\/api\/channels\/tasks\/([^/]+)$/.exec(url);
      if (patchMatch && init?.method === "PATCH") {
        const taskId = decodeURIComponent(patchMatch[1]!);
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patchCalls.push({ taskId, body });
        currentState = {
          ...currentState,
          sequence: currentState.sequence + 1,
          tasks: currentState.tasks.map(t =>
            t.id === taskId
              ? {
                  ...t,
                  ...(typeof body.status === "string" ? { status: body.status as typeof t.status } : {}),
                  ...(typeof body.priority === "string" ? { priority: body.priority as typeof t.priority } : {}),
                  ...(body.assigneeAgentId === null
                    ? { assigneeAgentId: undefined }
                    : typeof body.assigneeAgentId === "string"
                      ? { assigneeAgentId: body.assigneeAgentId }
                      : {}),
                }
              : t,
          ),
        };
        const updated = currentState.tasks.find(t => t.id === taskId);
        return Response.json({ task: updated, state: currentState });
      }
      if (patchMatch && init?.method === "DELETE") {
        const taskId = decodeURIComponent(patchMatch[1]!);
        deletedIds.push(taskId);
        currentState = {
          ...currentState,
          sequence: currentState.sequence + 1,
          tasks: currentState.tasks.filter(t => t.id !== taskId),
        };
        return Response.json({ ok: true, state: currentState });
      }
      if (url.includes("/threads/msg-root-1")) {
        return Response.json(thread);
      }
      if (url.endsWith("/api/channels/tasks/task-1/worktree") && init?.method === "POST") {
        worktreeCalls.push("task-1");
        const updatedTask = {
          ...currentState.tasks[0]!,
          worktreePath: "/tmp/wt/alf-1",
          worktreeBranch: "alphacode/task/alf-1",
        };
        currentState = {
          ...currentState,
          tasks: [updatedTask, ...currentState.tasks.slice(1)],
        };
        return Response.json({
          ok: true,
          task: updatedTask,
          state: currentState,
        });
      }
      if (url.endsWith("/api/channels/rooms/all/messages") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { content: string };
        replyCalls.push(body.content);
        return Response.json({
          thread: {
            ...thread,
            replies: [
              ...thread.replies,
              {
                seq: 3,
                id: "msg-rep-2",
                channelId: "all",
                threadRootId: "msg-root-1",
                authorKind: "user",
                authorId: "user",
                authorName: "你",
                content: body.content,
                mentions: [],
                readBy: [],
                replyCount: 0,
                createdAt: "2026-12-19T08:08:00Z",
              },
            ],
          },
        }, { status: 201 });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch;

    window.localStorage.clear();

    render(
      <MemoryRouter initialEntries={["/channels/tasks"]}>
        <Routes>
          <Route path="/channels/tasks" element={<TasksKanbanPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText("修复 SSE 重连断流")).toBeTruthy();
    expect(screen.getByText("Todo")).toBeTruthy();
    expect(screen.getByText("In Progress")).toBeTruthy();
    expect(screen.getByText("In Review")).toBeTruthy();
    expect(screen.getByText("Done")).toBeTruthy();

    // 1) Open Multica Create Modal (Manual mode -> switch to Agent mode -> back -> submit)
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    const titleInput = await screen.findByLabelText("任务标题");
    fireEvent.change(titleInput, { target: { value: "补齐看板弹窗测试" } });
    fireEvent.click(screen.getByRole("button", { name: "切换智能体创建" }));
    expect((await screen.findByLabelText("智能体需求描述") as HTMLTextAreaElement).value).toBe("补齐看板弹窗测试");
    fireEvent.click(screen.getByRole("button", { name: "切换手动表单" }));
    fireEvent.click(screen.getByRole("button", { name: /创建任务/ }));
    await waitFor(() => expect(createdPayloads).toHaveLength(1));
    expect(await screen.findByText("补齐看板弹窗测试")).toBeTruthy();

    // 2) Switch to List view & toggle Backlog via Multica Display menu, then switch back to Board
    fireEvent.click(screen.getByRole("button", { name: "显示设置" }));
    fireEvent.click(await screen.findByRole("button", { name: "列表" }));
    expect(screen.getByText("修复 SSE 重连断流")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "看板" }));
    fireEvent.click(screen.getByRole("button", { name: "显示设置" }));

    // 3) Filter by @architect via Filter popover, then clear
    fireEvent.click(screen.getByRole("button", { name: "筛选任务" }));
    fireEvent.click(await screen.findByRole("button", { name: "@architect" }));
    expect(screen.queryByText("修复 SSE 重连断流")).toBeNull();
    expect(screen.getByText("评审认证边界安全策略")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "清除全部" }));

    // 4) Open Side Peek for ALF-1, initialize Worktree, send thread reply
    fireEvent.click(screen.getByText("修复 SSE 重连断流"));
    expect(await screen.findByLabelText("任务详情")).toBeTruthy();
    expect(await screen.findByText("已确认根因，正在补单测。")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "初始化 Worktree" }));
    await waitFor(() => expect(worktreeCalls).toEqual(["task-1"]));
    expect((await screen.findAllByText("alphacode/task/alf-1")).length).toBeGreaterThanOrEqual(2);

    const replyInput = screen.getByPlaceholderText("回复或 @agent…");
    fireEvent.change(replyInput, { target: { value: "@cindy 完成后直接提 PR" } });
    fireEvent.click(screen.getByRole("button", { name: "发送任务线程回复" }));
    await waitFor(() => expect(replyCalls).toEqual(["@cindy 完成后直接提 PR"]));

    // 5) Reassign ALF-1 -> triggers Multica Run Confirm Gate -> choose "暂不开始" (noStart: true) -> Undo reverts with noStart: true
    fireEvent.click(screen.getByRole("button", { name: "修改负责人" }));
    fireEvent.click(await screen.findByRole("option", { name: /@architect/ }));
    expect(await screen.findByText(/指派并唤醒 @architect/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "暂不开始" }));
    await waitFor(() => expect(patchCalls).toHaveLength(1));
    expect(patchCalls[0]?.body).toMatchObject({ assigneeAgentId: "architect", noStart: true });

    // Click 8s Undo button -> reverts assignee back to cindy with noStart: true
    fireEvent.click(await screen.findByRole("button", { name: /撤销/ }));
    await waitFor(() => expect(patchCalls).toHaveLength(2));
    expect(patchCalls[1]?.body).toMatchObject({ assigneeAgentId: "cindy", noStart: true });

    // 6) Delete task via Peek header trash icon + AlertDialog confirm
    fireEvent.click(screen.getByRole("button", { name: "删除任务" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(deletedIds).toEqual(["task-1"]));
    await waitFor(() => expect(screen.queryByText("修复 SSE 重连断流")).toBeNull());
  });

  it("renders Cindy Action Cards in #onboarding: clicking Create Agent opens prefilled unified Runtime dialog and commits card; question card commits in one tap", async () => {
    const onboardingRoom = makeOnboardingRoomView();
    const committed: { cardId: string; body: Record<string, unknown> }[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/channels/events")) {
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.endsWith("/api/channels/runtimes")) {
        return Response.json({ runtimes: MOCK_RUNTIMES });
      }
      if (url.endsWith("/api/channels/rooms/onboarding")) {
        return Response.json(onboardingRoom);
      }
      if (url.includes("/api/channels/actions/act-agent-1/commit") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        committed.push({ cardId: "act-agent-1", body });
        const createdAgent = {
          id: "frontend",
          handle: "frontend",
          displayName: "frontend",
          description: String(body.description ?? ""),
          runtime: String(body.runtime ?? "claude-code") as "claude-code",
          capabilityScopes: ["channel:read", "message:send"],
          presence: "online" as const,
          dmChannelId: "dm:frontend",
          lastSeenAt: "2026-12-19T08:10:00Z",
          createdAt: "2026-12-19T08:10:00Z",
        };
        return Response.json({ ok: true, createdAgent, state: makeChannelsState() });
      }
      if (url.endsWith("/api/settings/providers")) {
        return Response.json({
          defaultModelId: "codex/gpt-6-luna",
          defaultProviderId: "magpie",
          defaultReasoningEffort: "off",
          defaultPermissionMode: "ask",
          presetModels: [],
          providers: [
            {
              id: "magpie",
              name: "Magpie",
              adapter: "openai-completions",
              baseURL: "http://127.0.0.1:3425/v1",
              authKind: "none",
              authConfigured: true,
              models: [{ id: "codex/gpt-6-luna" }, { id: "cloudbase/deepseek-v4.1-flash" }],
            },
          ],
          hasConfiguredProvider: true,
          onboardingDismissed: true,
          needsOnboarding: false,
        });
      }
      if (url.includes("/api/channels/actions/act-q-1/commit") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        committed.push({ cardId: "act-q-1", body });
        return Response.json({ ok: true, room: onboardingRoom, state: makeChannelsState() });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/channels/rooms/onboarding"]}>
          <Routes>
            <Route path="/channels/rooms/:channelId" element={<ChannelWorkspacePage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // Embedded agent:create Action Card is visible
    expect(await screen.findByText("创建 Agent @frontend")).toBeTruthy();

    // Clicking "创建 Agent" opens prefilled CreateAgentDialog with AlphaCode-only engine, SessionModelPicker, and 3-tier permission mode
    fireEvent.click(screen.getByRole("button", { name: "创建 Agent" }));
    expect(await screen.findByDisplayValue("frontend")).toBeTruthy();
    expect(screen.queryByText("内置 Agent")).toBeNull();
    expect(screen.queryByText("Claude Code")).toBeNull();
    expect(screen.queryByText("运行时引擎（Runtime）")).toBeNull();
    expect(await screen.findByText("codex/gpt-6-luna")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "请求审批" }));

    // Submit the prefilled dialog -> commits act-agent-1 with runtime: "alphacode" & permissionMode: "ask" and closes dialog
    const submitButtons = screen.getAllByRole("button", { name: "创建 Agent" });
    fireEvent.click(submitButtons[submitButtons.length - 1]!);
    await waitFor(() => expect(committed.some(c => c.cardId === "act-agent-1" && c.body.runtime === "alphacode" && c.body.permissionMode === "ask")).toBe(true));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // One-tap question:ask card commits immediately
    fireEvent.click(await screen.findByRole("button", { name: "任务看板体验" }));
    await waitFor(() => expect(committed.some(c => c.cardId === "act-q-1" && c.body.answer === "任务看板体验")).toBe(true));
  });

  it("renders ChannelWorkspacePage with @mentions, pinned announcement, single-level Thread drawer, and Agent profile 3-tier reset", async () => {
    const publicRoom = makeRoomView("public");
    const dmRoom = makeRoomView("dm");
    const thread = makeThreadView();
    const resetModes: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/channels/events")) {
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.endsWith("/api/channels/runtimes")) {
        return Response.json({ runtimes: MOCK_RUNTIMES });
      }
      if (url.endsWith("/api/channels/rooms/all")) {
        return Response.json(publicRoom);
      }
      if (url.includes("/api/channels/rooms/all/threads/msg-root-1")) {
        return Response.json(thread);
      }
      if (url.endsWith("/api/channels/rooms/dm%3Aarchitect") || url.endsWith("/api/channels/rooms/dm:architect")) {
        return Response.json(dmRoom);
      }
      if (url.endsWith("/api/channels/agents/architect/reminders")) {
        return Response.json({ reminders: [] });
      }
      if (url.endsWith("/api/channels/agents/architect/reset") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { mode: string };
        resetModes.push(body.mode);
        return Response.json({ ok: true, agent: MOCK_AGENTS[1], state: makeChannelsState() });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/channels/rooms/all"]}>
          <Routes>
            <Route path="/channels/rooms/:channelId" element={<ChannelWorkspacePage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/SSE 重连架构 RFC v2/)).toBeTruthy();

    const composer = screen.getByPlaceholderText(/发送消息至 #all/);
    fireEvent.change(composer, { target: { value: "请 @ci", selectionStart: 5 } });
    expect(await screen.findByRole("listbox", { name: "提及成员" })).toBeTruthy();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect((composer as HTMLTextAreaElement).value).toBe("请 @cindy ");

    // Clicking the Raft inline thread preview surface opens the right-hand "消息列" pane
    fireEvent.click(screen.getByRole("button", { name: /1 条回复/ }));
    expect(await screen.findByText("消息列")).toBeTruthy();
    expect(screen.getAllByText("已确认根因，正在补单测。").length).toBeGreaterThanOrEqual(1);
    first.unmount();

    // DM view with unified agent profile & 3-tier reset (NO Wake Bridge clutter!)
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/channels/rooms/dm%3Aarchitect"]}>
          <Routes>
            <Route path="/channels/rooms/:channelId" element={<ChannelWorkspacePage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect((await screen.findAllByText("claude-sonnet-4-5")).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("Wake Bridge 接入命令")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Session Reset/ }));
    await waitFor(() => expect(resetModes).toEqual(["session_reset"]));

    fireEvent.click(screen.getByRole("button", { name: /Full Reset/ }));
    expect(screen.getByText(/确认执行 Full Reset/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确认清空" }));
    await waitFor(() => expect(resetModes).toEqual(["session_reset", "full_reset"]));
  });

  it("renders Raft 2-tier sidebar (Activity, Tasks, Channels #/🔒, DMs with runtime badges) when onOpenRaftChannel is provided", () => {
    const state = makeChannelsState();
    const onOpenRaftChannel = vi.fn();
    const onOpenChannelsTasks = vi.fn();

    render(
      <MotionProvider>
        <TooltipProvider>
          <SidebarProvider defaultOpen>
            <SessionSidebar
              folders={[]}
              selectedSessionId={undefined}
              onCreateProject={vi.fn()}
              onDeleteProject={vi.fn(async () => undefined)}
              onSelectSession={vi.fn()}
              onNewSession={vi.fn()}
              onRenameSession={vi.fn(async () => undefined)}
              onDeleteSession={vi.fn(async () => undefined)}
              creatingIds={{}}
              loading={false}
              refreshing={false}
              error={null}
              onRefresh={vi.fn()}
              onOpenSettings={vi.fn()}
              settingsActive={false}
              channelsState={state}
              onOpenRaftChannel={onOpenRaftChannel}
              onOpenChannelsTasks={onOpenChannelsTasks}
              onOpenChannelsActivity={vi.fn()}
            />
          </SidebarProvider>
        </TooltipProvider>
      </MotionProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /频道/ }));

    expect(screen.getByText("动态")).toBeTruthy();
    expect(screen.getByText("任务看板")).toBeTruthy();
    expect(screen.getByText("all")).toBeTruthy();
    expect(screen.getByText("onboarding")).toBeTruthy();
    expect(screen.getByText("Cindy")).toBeTruthy();
    expect(screen.getByText("claude-sonnet-4-5")).toBeTruthy();

    fireEvent.click(screen.getByText("任务看板"));
    expect(onOpenChannelsTasks).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText("上线排查"));
    expect(onOpenRaftChannel).toHaveBeenCalledWith("ch:launch");
  });

  it("renders Channels sidebar, Activity, Kanban board, and Room workspace in English when language is en", async () => {
    const state = makeChannelsState();
    const publicRoom = makeRoomView("public");
    const thread = makeThreadView();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/channels/events")) {
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.endsWith("/api/channels/state")) return Response.json(state);
      if (url.endsWith("/api/channels/runtimes")) return Response.json({ runtimes: MOCK_RUNTIMES });
      if (url.endsWith("/api/channels/rooms/all")) return Response.json(publicRoom);
      if (url.includes("/api/channels/rooms/all/threads/msg-root-1")) return Response.json(thread);
      return Response.json({}, { status: 404 });
    }) as typeof fetch;

    const sidebarView = renderReact(
      <LanguageProvider initialPreference="en">
        <MotionProvider>
          <TooltipProvider>
            <SidebarProvider defaultOpen>
              <SessionSidebar
                folders={[]}
                selectedSessionId={undefined}
                onCreateProject={vi.fn()}
                onDeleteProject={vi.fn(async () => undefined)}
                onSelectSession={vi.fn()}
                onNewSession={vi.fn()}
                onRenameSession={vi.fn(async () => undefined)}
                onDeleteSession={vi.fn(async () => undefined)}
                creatingIds={{}}
                loading={false}
                refreshing={false}
                error={null}
                onRefresh={vi.fn()}
                onOpenSettings={vi.fn()}
                settingsActive={false}
                channelsState={state}
                onOpenRaftChannel={vi.fn()}
                onOpenChannelsTasks={vi.fn()}
                onOpenChannelsActivity={vi.fn()}
              />
            </SidebarProvider>
          </TooltipProvider>
        </MotionProvider>
      </LanguageProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Channels/ }));
    expect(screen.getByText("Activity")).toBeTruthy();
    expect(screen.getByText("Task board")).toBeTruthy();
    expect(screen.getByText("Direct messages")).toBeTruthy();
    expect(screen.getByText("Onboarding partner")).toBeTruthy();
    sidebarView.unmount();

    const activityView = renderReact(
      <LanguageProvider initialPreference="en">
        <MemoryRouter initialEntries={["/channels/activity"]}>
          <Routes>
            <Route path="/channels/activity" element={<ChannelsActivityPage />} />
          </Routes>
        </MemoryRouter>
      </LanguageProvider>,
    );
    expect(await screen.findByText("No activity yet.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Messages" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Threads" })).toBeTruthy();
    activityView.unmount();

    const kanbanView = renderReact(
      <LanguageProvider initialPreference="en">
        <TooltipProvider>
          <MemoryRouter initialEntries={["/channels/tasks"]}>
            <Routes>
              <Route path="/channels/tasks" element={<TasksKanbanPage />} />
            </Routes>
          </MemoryRouter>
        </TooltipProvider>
      </LanguageProvider>,
    );
    expect(await screen.findByRole("button", { name: "New task" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Filter tasks" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Display settings" })).toBeTruthy();
    kanbanView.unmount();

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const roomView = renderReact(
      <LanguageProvider initialPreference="en">
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/channels/rooms/all"]}>
            <Routes>
              <Route path="/channels/rooms/:channelId" element={<ChannelWorkspacePage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </LanguageProvider>,
    );
    expect(await screen.findByText("Announcement")).toBeTruthy();
    expect(screen.getByText("As task")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /1 reply/ }));
    expect(await screen.findByText("Thread")).toBeTruthy();
    roomView.unmount();
  });
});
