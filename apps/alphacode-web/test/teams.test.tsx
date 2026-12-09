import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { MotionProvider } from "@/components/motion-provider";
import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ChannelPage } from "@/features/teams/channel-page";
import { EmployeeDmPage } from "@/features/teams/employee-dm-page";
import { SessionSidebar } from "@/features/sessions/session-sidebar";
import type { TeamEmployeeProfileView, TeamRoomView, TeamsStateView } from "@/features/teams/api";
import { render } from "./render";

const FOUNDING_EMPLOYEES: TeamsStateView["employees"] = [
  { id: "hr", name: "HR", initial: "HR", role: "人才官", avatarTone: "hr", bio: "组织与技能治理", isHr: true, isCore: true, status: "active", modelTier: "reasoning", toolPolicy: "hr_admin", mountedSkills: [], dmRoomId: "dm:hr", lastActiveAt: "2026-12-08T00:00:00Z", createdAt: "2026-12-08T00:00:00Z" },
  { id: "pm", name: "林策", initial: "策", role: "产品", avatarTone: "violet", bio: "需求收敛", isHr: false, isCore: true, status: "active", modelTier: "fast", toolPolicy: "readonly_doc", mountedSkills: [], dmRoomId: "dm:pm", lastActiveAt: "2026-12-08T00:00:00Z", createdAt: "2026-12-08T00:00:00Z" },
  { id: "coder", name: "陈墨", initial: "墨", role: "研发", avatarTone: "sky", bio: "代码实现", isHr: false, isCore: true, status: "active", modelTier: "coding", toolPolicy: "coding_worktree", mountedSkills: [], dmRoomId: "dm:coder", lastActiveAt: "2026-12-08T00:00:00Z", createdAt: "2026-12-08T00:00:00Z" },
  { id: "qa", name: "苏柠", initial: "柠", role: "QA", avatarTone: "emerald", bio: "独立验收", isHr: false, isCore: true, status: "active", modelTier: "reasoning", toolPolicy: "qa_verify", mountedSkills: [], dmRoomId: "dm:qa", lastActiveAt: "2026-12-08T00:00:00Z", createdAt: "2026-12-08T00:00:00Z" },
];

const MOCK_TEAMS_STATE: TeamsStateView = {
  instanceId: "inst-teams-1",
  sequence: 1,
  ghAvailable: true,
  openPrCount: 1,
  archivedChannelCount: 0,
  dormantCount: 0,
  channelGroups: [
    {
      projectId: "proj-alpha",
      name: "alpha",
      channels: [
        {
          id: "ch-oauth",
          title: "oauth-pkce",
          group: "alpha",
          projectId: "proj-alpha",
          status: "waiting_pr",
          origin: "user",
          ghPrNumber: 42,
          ghPrState: "open",
          updatedAt: "2026-12-08T09:10:00Z",
        },
      ],
    },
  ],
  employees: FOUNDING_EMPLOYEES,
};

function makeRoomView(overrides: Partial<TeamRoomView> = {}): TeamRoomView {
  return {
    instanceId: "inst-teams-1",
    sequence: 1,
    busy: false,
    room: {
      id: "ch-oauth",
      kind: "channel",
      title: "oauth-pkce",
      goal: "接入 OAuth PKCE",
      origin: "user",
      projectId: "proj-alpha",
      projectName: "alpha",
      ghRepo: "acme/alpha",
      ghIssueNumber: 12,
      ghIssueUrl: "https://github.com/acme/alpha/issues/12",
      ghPrNumber: 42,
      ghPrUrl: "https://github.com/acme/alpha/pull/42",
      ghPrState: "open",
      status: "waiting_pr",
      memberIds: ["pm", "coder", "qa"],
      artifacts: [
        { id: "a1", title: "pkce-spec.md", kind: "doc", meta: "+120 / -8", createdAt: "2026-12-08T09:05:00Z" },
      ],
      createdAt: "2026-12-08T09:00:00Z",
      updatedAt: "2026-12-08T09:10:00Z",
    },
    members: FOUNDING_EMPLOYEES.slice(1),
    artifacts: [
      { id: "a1", title: "pkce-spec.md", kind: "doc", meta: "+120 / -8", createdAt: "2026-12-08T09:05:00Z" },
    ],
    ghLinks: [
      { kind: "issue", number: 12, title: "Issue #12", url: "https://github.com/acme/alpha/issues/12", state: "open", command: "gh issue view 12" },
      { kind: "pr", number: 42, title: "PR #42", url: "https://github.com/acme/alpha/pull/42", state: "open", command: "gh pr checkout 42" },
    ],
    messages: [
      {
        id: "m1",
        roomId: "ch-oauth",
        authorKind: "employee",
        authorId: "coder",
        authorName: "陈墨",
        authorInitial: "墨",
        authorRole: "研发",
        authorTone: "sky",
        content: "已在独立 worktree 完成 PKCE 流程实现。",
        sideChatRoomId: "sc-1",
        sideChat: {
          roomId: "sc-1",
          label: "陈墨 ↔ 苏柠 · 私下核对边界用例",
          messages: [
            { authorName: "陈墨", content: "state 超时按 5 分钟处理？" },
            { authorName: "苏柠", content: "同意，再补一个过期单测。" },
          ],
        },
        createdAt: "2026-12-08T09:02:00Z",
      },
      {
        id: "m3",
        roomId: "ch-oauth",
        authorKind: "employee",
        authorId: "qa",
        authorName: "苏柠",
        authorInitial: "柠",
        authorRole: "QA",
        authorTone: "emerald",
        content: "全部测试通过，已自动推送 PR。",
        deliverMeta: {
          title: "PR #42 · oauth-pkce",
          meta: "+120 / -8",
          tag: "Ready",
        },
        createdAt: "2026-12-08T09:08:00Z",
      },
    ],
    ...overrides,
  };
}

describe("Agent Teams UI", () => {
  it("SessionSidebar switches between 项目 and 频道 tabs without cluttering 项目 view", () => {
    const onOpenChannel = vi.fn();
    const onOpenEmployee = vi.fn();

    render(
      <MotionProvider>
        <SidebarProvider defaultOpen>
          <SessionSidebar
            folders={[
              { id: "proj-alpha", name: "alpha", path: "/repo/alpha", sessions: [] },
            ]}
            selectedSessionId={undefined}
            loading={false}
            refreshing={false}
            error={null}
            creatingIds={{}}
            settingsActive={false}
            onRefresh={vi.fn()}
            onSelectSession={vi.fn()}
            onNewSession={vi.fn()}
            onCreateProject={vi.fn()}
            onDeleteProject={vi.fn()}
            onRenameSession={vi.fn()}
            onDeleteSession={vi.fn()}
            onForkSession={vi.fn()}
            onOpenAlfi={vi.fn()}
            onOpenSettings={vi.fn()}
            onOpenSkills={vi.fn()}
            teamsState={MOCK_TEAMS_STATE}
            onOpenChannel={onOpenChannel}
            onOpenEmployee={onOpenEmployee}
          />
        </SidebarProvider>
      </MotionProvider>,
    );

    // Default tab is 项目: folder visible, channel/team list hidden
    expect(screen.getByRole("button", { name: "项目" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText("oauth-pkce")).toBeNull();
    expect(screen.queryByText("陈墨")).toBeNull();

    // Switch to 频道 tab: project-grouped channels + team list appear
    fireEvent.click(screen.getByRole("button", { name: "频道" }));
    expect(screen.getByText("oauth-pkce")).toBeTruthy();
    expect(screen.getByText("#42")).toBeTruthy();
    expect(screen.getByText("陈墨")).toBeTruthy();

    fireEvent.click(screen.getByText("oauth-pkce"));
    expect(onOpenChannel).toHaveBeenCalledWith("ch-oauth");

    fireEvent.click(screen.getByText("陈墨"));
    expect(onOpenEmployee).toHaveBeenCalledWith("coder");
  });

  it("ChannelPage supports bubble chat, quote-reply submission, folded side-chat, and right 产物|GitHub sidebar", async () => {
    const roomView = makeRoomView();
    const postedPayloads: Record<string, unknown>[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/teams/rooms/ch-oauth") {
        return new Response(JSON.stringify(roomView), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/teams/rooms/ch-oauth/events") {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(roomView)}\n\n`));
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url === "/api/teams/rooms/ch-oauth/messages" && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
        postedPayloads.push(parsed);
        return new Response(JSON.stringify({ room: roomView }), { status: 202, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MotionProvider>
        <MemoryRouter initialEntries={["/teams/channels/ch-oauth"]}>
          <Routes>
            <Route path="/teams/channels/:roomId" element={<ChannelPage />} />
          </Routes>
        </MemoryRouter>
      </MotionProvider>,
    );

    expect(await screen.findByText("已在独立 worktree 完成 PKCE 流程实现。")).toBeTruthy();

    // Right sidebar is collapsed by default; header has no direct PR link pill
    expect(screen.queryByText("pkce-spec.md")).toBeNull();
    expect(screen.queryByRole("link", { name: /PR #42/ })).toBeNull();

    // Open folded side-chat
    fireEvent.click(screen.getByText(/陈墨 ↔ 苏柠/));
    expect(screen.getByText("state 超时按 5 分钟处理？")).toBeTruthy();

    // Quote-reply to coder message
    const quoteButtons = screen.getAllByRole("button", { name: "引用回复" });
    const firstQuote = quoteButtons[0];
    if (!firstQuote) throw new Error("Expected quote button");
    fireEvent.click(firstQuote);
    expect(screen.getByText(/回复 陈墨/)).toBeTruthy();

    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "把超时改成 10 分钟" } });
    const form = input.closest("form");
    if (!form) throw new Error("Expected channel composer form");
    fireEvent.submit(form);

    await waitFor(() => {
      expect(postedPayloads).toHaveLength(1);
    });
    expect(postedPayloads[0]).toEqual({
      content: "把超时改成 10 分钟",
      replyToMessageId: "m1",
    });

    // Toggle right 频道资产 sidebar and switch between 产物 and GitHub tabs
    fireEvent.click(screen.getByRole("button", { name: "切换频道产物与 GitHub 侧栏" }));
    expect(screen.getByText("pkce-spec.md")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /GitHub/ }));
    expect(screen.getByText("gh pr checkout 42")).toBeTruthy();
    const ghAnchors = screen.getAllByRole("link");
    expect(ghAnchors.some(a => a.getAttribute("href") === "https://github.com/acme/alpha/pull/42")).toBe(true);
  });

  it("EmployeeDmPage keeps profile drawer hidden by default and reveals HR culture & skills when toggled", async () => {
    const hrEmployee = FOUNDING_EMPLOYEES[0];
    if (!hrEmployee) throw new Error("Expected HR employee");

    const hrRoom: TeamRoomView = {
      instanceId: "inst-teams-1",
      sequence: 1,
      busy: false,
      room: {
        id: "dm:hr",
        kind: "dm",
        title: "HR",
        origin: "user",
        status: "running",
        memberIds: ["hr"],
        artifacts: [],
        createdAt: "2026-12-08T08:00:00Z",
        updatedAt: "2026-12-08T08:00:00Z",
      },
      members: [hrEmployee],
      artifacts: [],
      ghLinks: [],
      messages: [
        {
          id: "dm-1",
          roomId: "dm:hr",
          authorKind: "employee",
          authorId: "hr",
          authorName: "HR",
          authorInitial: "HR",
          authorRole: "人才官",
          authorTone: "hr",
          content: "需要我帮哪位同事装技能，还是扩编新角色？",
          createdAt: "2026-12-08T08:00:00Z",
        },
      ],
    };

    const hrProfile: TeamEmployeeProfileView = {
      employee: hrEmployee,
      skills: [{ name: "find-skills", source: "local", description: "发现外部技能" }],
      worklog: [],
      memoryHighlights: [],
      cultureMarkdown: "所有核心能力默认走 GitHub PR 终审。",
      dormantEmployees: [],
      autonomy: {
        enabled: true,
        dailyMaxProposals: 1,
        quietHoursOnly: false,
        todayProposalCount: 0,
      },
    };

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/teams/rooms/dm%3Ahr") {
        return new Response(JSON.stringify(hrRoom), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/teams/rooms/dm%3Ahr/events") {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(hrRoom)}\n\n`));
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url === "/api/teams/employees/hr/profile") {
        return new Response(JSON.stringify(hrProfile), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    }));

    render(
      <MotionProvider>
        <MemoryRouter initialEntries={["/teams/employees/hr"]}>
          <Routes>
            <Route path="/teams/employees/:employeeId" element={<EmployeeDmPage />} />
          </Routes>
        </MemoryRouter>
      </MotionProvider>,
    );

    expect(await screen.findByText("需要我帮哪位同事装技能，还是扩编新角色？")).toBeTruthy();
    expect(screen.queryByText("find-skills")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "档案" }));
    expect(await screen.findByText("find-skills")).toBeTruthy();
    expect(screen.getByText(/所有核心能力默认走 GitHub PR 终审/)).toBeTruthy();
    expect(screen.getByText(/已开启 · 今日 0\/1/)).toBeTruthy();
  });

  it("ChannelPage renders dual-path race blind judge cards, external alert badge, and conflict rebase banner", async () => {
    const raceRoom = makeRoomView({
      lastMergeable: "CONFLICTING",
      room: {
        ...makeRoomView().room,
        mode: "race",
        origin: "external_event",
      },
      messages: [
        {
          id: "race-1",
          roomId: "ch-oauth",
          authorKind: "employee",
          authorId: "qa",
          authorName: "苏柠",
          authorInitial: "柠",
          authorRole: "QA",
          authorTone: "emerald",
          content: "双路径盲评完成：方案 B 胜出。",
          deliverMeta: {
            title: "盲评胜出 · 方案 B",
            meta: "A 78 分 vs B 92 分",
            tag: "Race",
            raceCandidates: [
              { label: "A", employeeId: "coder", employeeName: "陈墨", branch: "race-a", score: 78, summary: "极简方案", winner: false },
              { label: "B", employeeId: "agent-1", employeeName: "沈砚", branch: "race-b", score: 92, summary: "架构解耦方案", winner: true },
            ],
          },
          createdAt: "2026-12-08T09:12:00Z",
        },
      ],
    });

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/teams/rooms/ch-oauth") {
        return new Response(JSON.stringify(raceRoom), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/teams/rooms/ch-oauth/events") {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(raceRoom)}\n\n`));
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response("{}", { status: 404 });
    }));

    render(
      <MotionProvider>
        <MemoryRouter initialEntries={["/teams/channels/ch-oauth"]}>
          <Routes>
            <Route path="/teams/channels/:roomId" element={<ChannelPage />} />
          </Routes>
        </MemoryRouter>
      </MotionProvider>,
    );

    expect(await screen.findByText("双路径赛马 · 盲评")).toBeTruthy();
    expect(screen.getByText("外部 Bug / CI 自动急救")).toBeTruthy();
    expect(screen.getByText(/B · 沈砚/)).toBeTruthy();
    expect(screen.getByText(/92 分 · 胜出/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "切换频道产物与 GitHub 侧栏" }));
    fireEvent.click(screen.getByRole("tab", { name: /GitHub/ }));
    expect(screen.getByText("检测到分支冲突 · 自动 Rebase 中")).toBeTruthy();
  });

  it("ChannelPage shows live typing indicator, centered system pill, and offline local branch settle buttons", async () => {
    const settledCalls: unknown[] = [];
    const localRoom = makeRoomView({
      busy: true,
      activeActorId: "coder",
      ghLinks: [],
      room: {
        ...makeRoomView().room,
        ghIssueNumber: undefined,
        ghPrNumber: undefined,
        ghPrUrl: undefined,
        worktreeBranch: "alphacode/alfi/local123",
        status: "waiting_pr",
      },
      messages: [
        {
          id: "sys-1",
          roomId: "ch-oauth",
          authorKind: "system",
          authorId: "system",
          authorName: "系统",
          content: "上次自动推进因服务重启中断，隔离分支仍完整保留。",
          createdAt: "2026-12-08T09:15:00Z",
        },
      ],
    });

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/teams/rooms/ch-oauth") {
        return new Response(JSON.stringify(localRoom), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/teams/rooms/ch-oauth/events") {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(localRoom)}\n\n`));
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url === "/api/teams/channels/ch-oauth/settle" && init?.method === "POST") {
        settledCalls.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ok: true, message: "merged" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    }));

    render(
      <MotionProvider>
        <MemoryRouter initialEntries={["/teams/channels/ch-oauth"]}>
          <Routes>
            <Route path="/teams/channels/:roomId" element={<ChannelPage />} />
          </Routes>
        </MemoryRouter>
      </MotionProvider>,
    );

    expect(await screen.findByText("陈墨 正在处理…")).toBeTruthy();
    expect(screen.getByText(/上次自动推进因服务重启中断/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "切换频道产物与 GitHub 侧栏" }));
    fireEvent.click(screen.getByRole("tab", { name: /GitHub/ }));
    expect(screen.getByText("alphacode/alfi/local123")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "合入主分支" }));

    await waitFor(() => {
      expect(settledCalls).toEqual([{ outcome: "merged" }]);
    });
  });

  it("ChannelPage displays live activity telemetry, traceSummary, Stop/Resume controls, safe delete confirmation, keyboard @mention, and diff artifact preview", async () => {
    let cancelCalled = false;
    let resumeCalled = false;
    let deleteCalled = false;

    const activeRoom = makeRoomView({
      busy: true,
      activeActorId: "coder",
      activeActivity: {
        employeeId: "coder",
        stage: "implement",
        toolName: "run_command",
        toolDetail: "bun test packages/coding-agent",
        toolCount: 3,
        startedAt: new Date(Date.now() - 12_000).toISOString(),
      },
      room: {
        ...makeRoomView().room,
        status: "running",
        ghPrNumber: undefined,
        ghPrUrl: undefined,
        worktreeBranch: "alphacode/team/demo",
        writeLockOwner: "coder",
        turnsUsed: 12,
        maxTurns: 16,
      },
      artifacts: [
        { id: "diff-1", title: "alphacode/team/demo", kind: "preview", meta: "2 files", path: "/repo/.wt/demo", createdAt: "2026-12-10T00:00:00Z" },
      ],
      messages: [
        {
          ...makeRoomView().messages[0]!,
          traceSummary: "2 tools · 3.4s",
        },
      ],
    });

    const pausedRoom: TeamRoomView = {
      ...activeRoom,
      busy: false,
      activeActorId: undefined,
      activeActivity: undefined,
      room: {
        ...activeRoom.room,
        status: "waiting_pr",
        writeLockOwner: undefined,
      },
    };

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/teams/rooms/ch-oauth") {
        return new Response(JSON.stringify(activeRoom), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/teams/rooms/ch-oauth/events") {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(activeRoom)}\n\n`));
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url === "/api/teams/channels/ch-oauth/cancel" && init?.method === "POST") {
        cancelCalled = true;
        return new Response(JSON.stringify({ ok: true, message: "paused", room: pausedRoom }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/teams/channels/ch-oauth/resume" && init?.method === "POST") {
        resumeCalled = true;
        return new Response(JSON.stringify({ ok: true, message: "resumed", room: activeRoom }), { status: 202, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/teams/channels/ch-oauth/artifacts/diff-1") {
        return new Response(JSON.stringify({ artifact: activeRoom.artifacts[0], content: "```diff\n+export const ok = true;\n```" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/teams/channels/ch-oauth" && init?.method === "DELETE") {
        deleteCalled = true;
        return new Response(JSON.stringify({ ok: true, message: "deleted" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    }));

    render(
      <TooltipProvider>
        <MotionProvider>
          <MemoryRouter initialEntries={["/teams/channels/ch-oauth"]}>
            <Routes>
              <Route path="/teams/channels/:roomId" element={<ChannelPage />} />
              <Route path="/alfi" element={<div>Alfi Home</div>} />
            </Routes>
          </MemoryRouter>
        </MotionProvider>
      </TooltipProvider>,
    );

    // Live activity telemetry, stage badge, tool detail, turn budget, and traceSummary render
    expect(await screen.findByText("实现")).toBeTruthy();
    expect(screen.getByText(/run_command: bun test packages\/coding-agent/)).toBeTruthy();
    expect(screen.getByText("3 次工具")).toBeTruthy();
    expect(screen.getByText("2 tools · 3.4s")).toBeTruthy();
    expect(screen.getByText("步数 12/16")).toBeTruthy();

    // Open Assets drawer: check write-lock badge and readable preview diff artifact
    fireEvent.click(screen.getByRole("button", { name: "切换频道产物与 GitHub 侧栏" }));
    expect(screen.getByText("写入中")).toBeTruthy();
    fireEvent.click(screen.getByText("alphacode/team/demo"));
    expect(await screen.findByText(/\+export const ok = true;/)).toBeTruthy();

    // Keyboard-navigable filtered @mention palette
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "请 @qa" } });
    expect(screen.getByRole("listbox", { name: "提及频道成员" })).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect((input as HTMLInputElement).value).toBe("请 @苏柠 ");

    // Stop active run -> transitions to paused state and reveals Resume button
    fireEvent.click(screen.getByRole("button", { name: "暂停推进" }));
    await waitFor(() => {
      expect(cancelCalled).toBe(true);
    });
    const resumeBtn = await screen.findByRole("button", { name: "继续推进" });
    fireEvent.click(resumeBtn);
    await waitFor(() => {
      expect(resumeCalled).toBe(true);
    });

    // Safe two-step delete confirmation (first click does NOT delete immediately)
    fireEvent.click(screen.getByRole("button", { name: "删除频道" }));
    expect(deleteCalled).toBe(false);
    expect(screen.getByRole("button", { name: "确认删除频道" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(deleteCalled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "删除频道" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除频道" }));
    await waitFor(() => {
      expect(deleteCalled).toBe(true);
    });
  });
});
