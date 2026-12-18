import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { MotionProvider } from "@/components/motion-provider";
import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ChannelPage } from "@/features/teams/channel-page";
import { EmployeeDmPage } from "@/features/teams/employee-dm-page";
import { clearTeamRoomCache, markTeamRoomRead } from "@/features/teams/room-cache";
import { SessionSidebar } from "@/features/sessions/session-sidebar";
import type { TeamEmployeeProfileView, TeamRoomView, TeamsStateView } from "@/features/teams/api";
import { render } from "./render";

afterEach(() => {
  clearTeamRoomCache();
  try {
    window.localStorage.clear();
  } catch {
    // Ignore storage unavailability in test env.
  }
});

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

    vi.unstubAllGlobals();
  });

  it("ChannelPage renders multi-actor parallel streaming, shared blackboard, expandable trace steps, inline approval cards, and routines", async () => {
    const approvalDecisions: { id: string; decision: string; note?: string }[] = [];
    const savedRoutines: unknown[] = [];

    const swarmRoom: TeamRoomView = makeRoomView({
      busy: true,
      blackboard: {
        summary: "已共识采用流式持久会话池",
        tasks: [
          { id: "t1", title: "设计持久会话池", ownerId: "pm", status: "done" },
          { id: "t2", title: "实现多智能体并发流式", ownerId: "coder", status: "in_progress" },
        ],
        decisions: ["保持稳定 Prompt 前缀"],
        keyFiles: ["apps/alphacode-app-server/src/teams/session-pool.ts"],
        updatedAt: "2026-12-17T09:00:00Z",
      },
      pendingApprovals: [
        {
          id: "appr-1",
          roomId: "ch-oauth",
          employeeId: "coder",
          employeeName: "陈墨",
          actionKind: "external",
          title: "推送生产配置",
          detail: "需要老板拍板后继续部署。",
          command: "bun run deploy",
          status: "pending",
          createdAt: "2026-12-17T09:01:00Z",
        },
      ],
      activeActivities: [
        {
          runId: "run-1",
          employeeId: "pm",
          employeeName: "林策",
          employeeRole: "产品",
          employeeInitial: "策",
          employeeTone: "violet",
          stage: "discuss",
          phase: "streaming",
          streamText: "正在实时整理产品验收标准…",
          toolCount: 1,
          recentTools: [
            { id: "s1", name: "read_file", detail: "docs/agent-teams-technical-design.md", status: "succeeded", startedAt: "2026-12-17T09:00:01Z", durationMs: 320 },
          ],
          startedAt: new Date(Date.now() - 8000).toISOString(),
        },
        {
          runId: "run-2",
          employeeId: "coder",
          employeeName: "陈墨",
          employeeRole: "研发",
          employeeInitial: "墨",
          employeeTone: "sky",
          stage: "implement",
          phase: "thinking",
          thinkingBytes: 2048,
          toolName: "edit_file",
          toolDetail: "src/teams/coordinator.ts",
          toolCount: 2,
          retryInfo: { attempt: 1, maxAttempts: 3, errorCode: "429" },
          lastSteerNote: "先跑单测再改样式",
          startedAt: new Date(Date.now() - 5000).toISOString(),
        },
      ],
      messages: [
        {
          id: "m-trace",
          roomId: "ch-oauth",
          authorKind: "employee",
          authorId: "pm",
          authorName: "林策",
          authorRole: "产品",
          authorInitial: "策",
          authorTone: "violet",
          content: "已完成勘察并交棒给研发。",
          traceSummary: "2 tools · 3.1s",
          traceSteps: [
            { id: "ts1", name: "grep", detail: "activeRuntimes", status: "succeeded", startedAt: "2026-12-17T09:00:00Z", durationMs: 410 },
          ],
          handoffTo: ["coder"],
          createdAt: "2026-12-17T09:00:05Z",
        },
      ],
    });

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/teams/rooms/ch-oauth") {
        return new Response(JSON.stringify(swarmRoom), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/teams/rooms/ch-oauth/events") {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(swarmRoom)}\n\n`));
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url === "/api/teams/channels/ch-oauth/approvals/appr-1" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { decision: string; note?: string };
        approvalDecisions.push({ id: "appr-1", decision: body.decision, ...(body.note ? { note: body.note } : {}) });
        return new Response(JSON.stringify({ ok: true, message: "approved", room: { ...swarmRoom, pendingApprovals: [] } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/teams/routines" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        savedRoutines.push(body);
        return new Response(JSON.stringify({ routine: { id: "rt-1", ...body, enabled: true, createdAt: "2026-12-17T09:02:00Z", updatedAt: "2026-12-17T09:02:00Z" } }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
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

    await waitFor(() => {
      expect(screen.getByText("2 位成员并行协作中")).toBeTruthy();
      expect(screen.getByText("正在实时整理产品验收标准…")).toBeTruthy();
      expect(screen.getByText(/深度思考中 · 2\.0 KB/)).toBeTruthy();
      expect(screen.getByText(/模型重试 1\/3 \(429\)/)).toBeTruthy();
      expect(screen.getByText(/已传达插话：先跑单测再改样式/)).toBeTruthy();
      expect(screen.getByText(/edit_file: src\/teams\/coordinator\.ts/)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /共享黑板/ }));
    expect(screen.getByText("实现多智能体并发流式")).toBeTruthy();
    expect(screen.getByText(/保持稳定 Prompt 前缀/)).toBeTruthy();

    expect(screen.getAllByText("@陈墨").length).toBeGreaterThanOrEqual(2);
    fireEvent.click(screen.getByRole("button", { name: "2 tools · 3.1s" }));
    expect(screen.getByText("activeRuntimes")).toBeTruthy();

    expect(screen.getByText("推送生产配置")).toBeTruthy();
    expect(screen.getByText("bun run deploy")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("附带指示或备注（可选）…"), { target: { value: "只推 staging" } });
    fireEvent.click(screen.getByRole("button", { name: "批准继续" }));
    await waitFor(() => {
      expect(approvalDecisions).toEqual([{ id: "appr-1", decision: "approve", note: "只推 staging" }]);
    });

    fireEvent.click(screen.getByRole("button", { name: "切换频道产物与 GitHub 侧栏" }));
    fireEvent.click(await screen.findByRole("button", { name: "存为 Routine" }));
    await waitFor(() => {
      expect(savedRoutines.length).toBe(1);
    });

    vi.unstubAllGlobals();
  });

  it("SessionSidebar displays live busy coworker presence, pending approval count, and launches a new channel dialog", async () => {
    const onOpenChannel = vi.fn();
    let launchedBody: unknown;

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/teams/channels" && init?.method === "POST") {
        launchedBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ room: { id: "ch-new-1", title: "新频道" } }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }));

    const baseChannel = MOCK_TEAMS_STATE.channelGroups[0]?.channels[0];
    if (!baseChannel) throw new Error("expected base channel");
    const liveState: TeamsStateView = {
      ...MOCK_TEAMS_STATE,
      busyEmployeeIds: ["coder"],
      channelGroups: [
        {
          projectId: "proj-alpha",
          name: "alpha",
          channels: [
            {
              ...baseChannel,
              pendingApprovalCount: 2,
            },
          ],
        },
      ],
    };

    render(
      <MotionProvider>
        <SidebarProvider defaultOpen>
          <SessionSidebar
            folders={[{ id: "proj-alpha", name: "alpha", path: "/repo/alpha", sessions: [] }]}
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
            teamsState={liveState}
            onOpenChannel={onOpenChannel}
            onOpenEmployee={vi.fn()}
          />
        </SidebarProvider>
      </MotionProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "频道" }));
    expect(screen.getByText("处理中")).toBeTruthy();
    expect(screen.getByTitle("待确认")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "新建频道" }));
    const titleInput = await screen.findByLabelText("频道标题");
    fireEvent.change(titleInput, { target: { value: "流式架构升级" } });
    fireEvent.click(screen.getByRole("button", { name: "立即开干" }));

    await waitFor(() => {
      expect(launchedBody).toMatchObject({ title: "流式架构升级", projectId: "proj-alpha" });
      expect(onOpenChannel).toHaveBeenCalledWith("ch-new-1");
    });

    vi.unstubAllGlobals();
  });

  it("ChannelPage supports multi-line Shift+Enter composer, optimistic send, slash commands, retry/steer telemetry, copy message, and live member invite/remove", async () => {
    const sentMessages: string[] = [];
    const invitedIds: string[] = [];
    const removedIds: string[] = [];
    const clipboardWrites: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => { clipboardWrites.push(text); } },
    });

    const pmEmp = FOUNDING_EMPLOYEES[1];
    const coderEmp = FOUNDING_EMPLOYEES[2];
    const qaEmp = FOUNDING_EMPLOYEES[3];
    if (!pmEmp || !coderEmp || !qaEmp) throw new Error("expected founding employees");

    const baseRoom = makeRoomView({
      busy: true,
      members: [pmEmp, coderEmp],
      room: {
        ...makeRoomView().room,
        memberIds: ["pm", "coder"],
      },
      activeActivities: [
        {
          employeeId: "coder",
          employeeName: "陈墨",
          employeeRole: "研发",
          employeeInitial: "墨",
          employeeTone: "sky",
          stage: "implement",
          phase: "streaming",
          streamText: "正在重构流式状态机…",
          toolCount: 1,
          retryInfo: { attempt: 2, maxAttempts: 3, errorCode: "429" },
          lastSteerNote: "优先保留 Prompt Cache",
          startedAt: new Date(Date.now() - 4_000).toISOString(),
        },
      ],
    });

    const roomWithQa: TeamRoomView = {
      ...baseRoom,
      sequence: baseRoom.sequence + 1,
      members: [pmEmp, coderEmp, qaEmp],
      room: { ...baseRoom.room, memberIds: ["pm", "coder", "qa"] },
    };

    const roomAfterRemove: TeamRoomView = {
      ...baseRoom,
      sequence: baseRoom.sequence + 2,
      members: [pmEmp, coderEmp],
      room: { ...baseRoom.room, memberIds: ["pm", "coder"] },
    };

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/teams/rooms/ch-oauth") {
        return new Response(JSON.stringify(baseRoom), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/teams/rooms/ch-oauth/events") {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(baseRoom)}\n\n`));
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url === "/api/teams/state") {
        return new Response(JSON.stringify(MOCK_TEAMS_STATE), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/teams/rooms/ch-oauth/messages" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { content: string };
        sentMessages.push(body.content);
        return new Response(JSON.stringify({ room: baseRoom }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/teams/channels/ch-oauth/members" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { employeeId: string };
        invitedIds.push(body.employeeId);
        return new Response(JSON.stringify({ ok: true, message: "invited", room: roomWithQa }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/teams/channels/ch-oauth/members/qa" && init?.method === "DELETE") {
        removedIds.push("qa");
        return new Response(JSON.stringify({ ok: true, message: "removed", room: roomAfterRemove }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }));

    render(
      <TooltipProvider>
        <MotionProvider>
          <MemoryRouter initialEntries={["/teams/channels/ch-oauth"]}>
            <Routes>
              <Route path="/teams/channels/:roomId" element={<ChannelPage />} />
            </Routes>
          </MemoryRouter>
        </MotionProvider>
      </TooltipProvider>,
    );

    // Retry telemetry and live steer pills render on active streaming bubble
    expect(await screen.findByText(/模型重试 2\/3 \(429\)/)).toBeTruthy();
    expect(screen.getByText(/已传达插话：优先保留 Prompt Cache/)).toBeTruthy();

    // Hover copy button copies message content
    const copyBtns = screen.getAllByRole("button", { name: "复制消息" });
    if (!copyBtns[0]) throw new Error("expected copy button");
    fireEvent.click(copyBtns[0]);
    await waitFor(() => {
      expect(clipboardWrites.length).toBe(1);
    });

    // Multi-line composer: Shift+Enter does NOT send; Enter sends immediately
    const textbox = screen.getByRole("textbox");
    fireEvent.change(textbox, { target: { value: "第一行\n第二行" } });
    fireEvent.keyDown(textbox, { key: "Enter", shiftKey: true });
    expect(sentMessages.length).toBe(0);
    fireEvent.keyDown(textbox, { key: "Enter" });
    await waitFor(() => {
      expect(sentMessages).toEqual(["第一行\n第二行"]);
    });

    // Slash command palette opens on `/` and `/assets` opens the right drawer
    fireEvent.change(textbox, { target: { value: "/assets" } });
    expect(screen.getByRole("listbox", { name: "频道快捷指令" })).toBeTruthy();
    fireEvent.keyDown(textbox, { key: "Enter" });

    // Live invite teammate in the opened right drawer
    const inviteBtn = await screen.findByRole("button", { name: "邀请同事" });
    fireEvent.click(inviteBtn);
    const qaCandidate = await screen.findByRole("button", { name: "苏柠 QA" });
    fireEvent.click(qaCandidate);
    await waitFor(() => {
      expect(invitedIds).toEqual(["qa"]);
    });

    // Live remove teammate
    const removeQaBtn = await screen.findByRole("button", { name: "移出频道 苏柠" });
    fireEvent.click(removeQaBtn);
    await waitFor(() => {
      expect(removedIds).toEqual(["qa"]);
    });

    vi.unstubAllGlobals();
  });

  it("SessionSidebar shows unread channel dot and launches a Routine in one click", async () => {
    const onOpenChannel = vi.fn();
    let ranRoutineId: string | undefined;

    markTeamRoomRead("ch-oauth", "2026-12-08T00:00:00Z");

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/teams/routines/rt-daily/run" && init?.method === "POST") {
        ranRoutineId = "rt-daily";
        return new Response(JSON.stringify({ ok: true, room: { id: "ch-from-rt", title: "每日巡检" } }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }));

    const baseChannel = MOCK_TEAMS_STATE.channelGroups[0]?.channels[0];
    if (!baseChannel) throw new Error("expected base channel");
    const stateWithRoutine: TeamsStateView = {
      ...MOCK_TEAMS_STATE,
      channelGroups: [
        {
          projectId: "proj-alpha",
          name: "alpha",
          channels: [
            {
              ...baseChannel,
              status: "waiting_pr",
              ghPrNumber: undefined,
              updatedAt: "2026-12-18T09:00:00Z",
            },
          ],
        },
      ],
      routines: [
        {
          id: "rt-daily",
          name: "每日代码健康巡检",
          goal: "扫描测试与 lint 退化",
          mode: "standard",
          memberIds: ["pm", "coder", "qa"],
          schedule: "daily",
          enabled: true,
          createdAt: "2026-12-10T00:00:00Z",
          updatedAt: "2026-12-10T00:00:00Z",
        },
      ],
    };

    render(
      <MotionProvider>
        <SidebarProvider defaultOpen>
          <SessionSidebar
            folders={[{ id: "proj-alpha", name: "alpha", path: "/repo/alpha", sessions: [] }]}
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
            teamsState={stateWithRoutine}
            onOpenChannel={onOpenChannel}
            onOpenEmployee={vi.fn()}
          />
        </SidebarProvider>
      </MotionProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "频道" }));
    expect(screen.getByLabelText("有新进展")).toBeTruthy();
    expect(screen.getByText("每日代码健康巡检")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "立即运行 每日代码健康巡检" }));
    await waitFor(() => {
      expect(ranRoutineId).toBe("rt-daily");
      expect(onOpenChannel).toHaveBeenCalledWith("ch-from-rt");
    });

    vi.unstubAllGlobals();
  });
});
