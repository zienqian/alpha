import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { MotionProvider } from "@/components/motion-provider";
import { LanguageProvider } from "@/i18n/provider";
import { SchedulesPage } from "@/features/personal/schedules-page";
import { ToolMessage } from "@/features/sessions/tool-message";
import {
  createAlfiSchedule,
  deleteAlfiSchedule,
  fetchAlfiSchedules,
  runAlfiScheduleNow,
  subscribeSchedules,
  updateAlfiSchedule,
  type PersonalScheduleView,
} from "@/features/personal/api";
import { mockSessionApi } from "./fixtures/session-api";

vi.mock("@/features/personal/api", async importOriginal => {
  const actual = await importOriginal<typeof import("@/features/personal/api")>();
  return {
    ...actual,
    fetchAlfiSchedules: vi.fn(),
    createAlfiSchedule: vi.fn(),
    updateAlfiSchedule: vi.fn(),
    deleteAlfiSchedule: vi.fn(),
    runAlfiScheduleNow: vi.fn(),
    subscribeSchedules: vi.fn(async () => undefined),
  };
});

function makeSchedule(overrides: Partial<PersonalScheduleView> = {}): PersonalScheduleView {
  return {
    id: "sched-1",
    name: "每日 PR 巡检",
    prompt: "检查所有未合并 PR 并汇总阻塞项",
    projectId: "proj-1",
    projectName: "alphacode-web",
    expression: "weekdays 09:00",
    valid: true,
    autoArchiveNoop: true,
    enabled: true,
    nextRunAt: "2026-12-14T01:00:00.000Z",
    lastRunAt: "2026-12-11T01:00:00.000Z",
    lastRunStatus: "completed",
    lastResultSummary: "发现 2 个待评审 PR",
    sourceSessionId: "sess-42",
    sourceSessionTitle: "PR 流程自动化",
    recentRuns: [
      {
        taskId: "task-1",
        status: "completed",
        summary: "发现 2 个待评审 PR",
        createdAt: "2026-12-11T01:00:00.000Z",
        updatedAt: "2026-12-11T01:01:00.000Z",
      },
    ],
    running: false,
    createdAt: "2026-12-10T01:00:00.000Z",
    updatedAt: "2026-12-11T01:01:00.000Z",
    ...overrides,
  };
}

describe("SchedulesPage workbench", () => {
  beforeEach(() => {
    vi.mocked(fetchAlfiSchedules).mockReset();
    vi.mocked(createAlfiSchedule).mockReset();
    vi.mocked(updateAlfiSchedule).mockReset();
    vi.mocked(deleteAlfiSchedule).mockReset();
    vi.mocked(runAlfiScheduleNow).mockReset();
    vi.mocked(subscribeSchedules).mockReset().mockResolvedValue(undefined);
  });

  it("renders schedules with source conversation links, run history, filtering, and CRUD", async () => {
    const first = makeSchedule();
    const paused = makeSchedule({
      id: "sched-2",
      name: "周末依赖审计",
      expression: "weekends 10:00",
      enabled: false,
      lastRunStatus: "idle",
      lastResultSummary: undefined,
      sourceSessionId: "alfi",
      sourceSessionTitle: "Alfi",
      recentRuns: [],
    });

    vi.mocked(fetchAlfiSchedules).mockResolvedValue({
      schedules: [first, paused],
      projects: [{ id: "proj-1", name: "alphacode-web" }],
    });
    vi.mocked(createAlfiSchedule).mockResolvedValue({
      schedule: makeSchedule({
        id: "sched-3",
        name: "构建监控",
        expression: "every 30m",
        prompt: "检查构建日志",
        sourceSessionId: undefined,
        sourceSessionTitle: undefined,
      }),
    });
    vi.mocked(updateAlfiSchedule).mockResolvedValue({
      schedule: { ...first, enabled: false },
    });
    vi.mocked(runAlfiScheduleNow).mockResolvedValue({
      ok: true,
      schedule: { ...first, running: true, lastRunStatus: "running" },
    });
    vi.mocked(deleteAlfiSchedule).mockResolvedValue({ ok: true });

    const onOpenSession = vi.fn();
    const onOpenAlfi = vi.fn();

    render(
      <MotionProvider>
        <LanguageProvider initialPreference="zh-CN">
          <SchedulesPage
            defaultProjectId="proj-1"
            onOpenSession={onOpenSession}
            onOpenAlfi={onOpenAlfi}
          />
        </LanguageProvider>
      </MotionProvider>,
    );

    const card = await screen.findByRole("article", { name: "每日 PR 巡检" });
    expect(within(card).getByText("发现 2 个待评审 PR")).toBeTruthy();

    // Jump back to creating conversation & Alfi.
    fireEvent.click(within(card).getByRole("button", { name: "来自对话：PR 流程自动化" }));
    expect(onOpenSession).toHaveBeenCalledWith("sess-42");

    const alfiCard = screen.getByRole("article", { name: "周末依赖审计" });
    fireEvent.click(within(alfiCard).getByRole("button", { name: "来自 Alfi 对话" }));
    expect(onOpenAlfi).toHaveBeenCalledTimes(1);

    // Expand recent runs history.
    fireEvent.click(within(card).getByRole("button", { name: "最近 1 次执行记录" }));
    expect(within(card).getByText("已完成")).toBeTruthy();

    // Filter to paused only.
    fireEvent.click(screen.getByRole("tab", { name: /已暂停/ }));
    expect(screen.queryByRole("article", { name: "每日 PR 巡检" })).toBeNull();
    expect(screen.getByRole("article", { name: "周末依赖审计" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /全部/ }));

    // Create in chat button is not rendered.
    expect(screen.queryByRole("button", { name: "在对话中创建" })).toBeNull();

    // Create a new schedule via form.
    fireEvent.click(screen.getByRole("button", { name: "新建定时任务" }));
    fireEvent.change(screen.getByRole("textbox", { name: "名称" }), { target: { value: "构建监控" } });
    fireEvent.click(screen.getByRole("button", { name: "每 30 分钟" }));
    fireEvent.change(screen.getByRole("textbox", { name: "巡检说明" }), { target: { value: "检查构建日志" } });
    fireEvent.click(screen.getByRole("button", { name: "新建定时任务" }));
    await waitFor(() => expect(createAlfiSchedule).toHaveBeenCalledWith(expect.objectContaining({
      name: "构建监控",
      expression: "every 30m",
      prompt: "检查构建日志",
      projectId: "proj-1",
    })));
    expect(await screen.findByRole("article", { name: "构建监控" })).toBeTruthy();

    // Run now & delete with inline confirm.
    const prCard = screen.getByRole("article", { name: "每日 PR 巡检" });
    fireEvent.click(within(prCard).getByRole("button", { name: "立即运行" }));
    await waitFor(() => expect(runAlfiScheduleNow).toHaveBeenCalledWith("sched-1"));

    fireEvent.click(within(prCard).getByRole("button", { name: "删除 每日 PR 巡检" }));
    fireEvent.click(within(prCard).getByRole("button", { name: "删除定时任务" }));
    await waitFor(() => expect(deleteAlfiSchedule).toHaveBeenCalledWith("sched-1"));
    await waitFor(() => expect(screen.queryByRole("article", { name: "每日 PR 巡检" })).toBeNull());
  });
});

describe("Sidebar placement and chat tool link", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/");
    mockSessionApi();
    vi.mocked(fetchAlfiSchedules).mockResolvedValue({
      schedules: [makeSchedule()],
      projects: [{ id: "proj-1", name: "alphacode-web" }],
    });
    vi.mocked(subscribeSchedules).mockResolvedValue(undefined);
  });

  it("places Scheduled Tasks right below New Chat in the sidebar and opens /schedules", async () => {
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("button", { name: "更改此聊天的项目" });

    const newChatBtn = screen.getByRole("button", { name: "新建对话" });
    const schedulesBtn = screen.getByRole("button", { name: /定时任务/ });
    // Scheduled Tasks must immediately follow New Chat in DOM order.
    expect(newChatBtn.compareDocumentPosition(schedulesBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(schedulesBtn);
    expect(await screen.findByRole("heading", { name: "定时任务" })).toBeTruthy();
    expect(schedulesBtn.getAttribute("aria-current")).toBe("page");
    expect(await screen.findByRole("article", { name: "每日 PR 巡检" })).toBeTruthy();
    // Scheduled Tasks should not show a top-right close button or a manual refresh button.
    expect(screen.queryByRole("button", { name: "返回会话" })).toBeNull();
    expect(screen.queryByRole("button", { name: "刷新定时任务" })).toBeNull();
  });

  it("renders a link to /schedules inside a succeeded alphacode schedule run_command card", () => {
    render(
      <MotionProvider>
        <LanguageProvider initialPreference="zh-CN">
          <MemoryRouter>
            <ToolMessage
              message={{
                id: "t1",
                role: "tool",
                content: "Created schedule: [sched-1] 每日 PR 巡检 (weekdays 09:00)",
                tool: {
                  name: "run_command",
                  command: 'alphacode schedule create --name "每日 PR 巡检" --schedule "weekdays 09:00" --prompt "检查 PR"',
                  target: 'alphacode schedule create --name "每日 PR 巡检" --schedule "weekdays 09:00" --prompt "检查 PR"',
                  description: 'Run command: alphacode schedule create --name "每日 PR 巡检"',
                  descriptionSource: "fallback",
                  status: "succeeded",
                  output: "Created schedule: [sched-1] 每日 PR 巡检 (weekdays 09:00)",
                },
              }}
            />
          </MemoryRouter>
        </LanguageProvider>
      </MotionProvider>,
    );

    const link = screen.getByRole("link", { name: "查看定时任务" });
    expect(link.getAttribute("href")).toBe("/schedules");
  });

  it("offers one-click Diagnose in chat for failed schedules and failed runs", async () => {
    const failedSchedule = makeSchedule({
      id: "sched-fail",
      name: "夜间构建巡检",
      lastRunStatus: "failed",
      lastResultSummary: "Exit code 1: vitest failed on settings.test.tsx",
      recentRuns: [
        {
          taskId: "task-fail-1",
          status: "failed",
          createdAt: "2026-12-13T01:00:00.000Z",
          updatedAt: "2026-12-13T01:02:00.000Z",
          summary: "Exit code 1: vitest failed on settings.test.tsx",
        },
      ],
    });
    vi.mocked(fetchAlfiSchedules).mockResolvedValue({
      schedules: [failedSchedule],
      projects: [{ id: "proj-1", name: "alphacode-web" }],
    });
    const onDiagnoseSchedule = vi.fn();

    render(
      <LanguageProvider initialPreference="zh-CN">
        <SchedulesPage defaultProjectId="proj-1" onDiagnoseSchedule={onDiagnoseSchedule} />
      </LanguageProvider>,
    );

    const card = await screen.findByRole("article", { name: "夜间构建巡检" });
    const diagnoseBtn = within(card).getByRole("button", { name: "在对话中排查" });
    fireEvent.click(diagnoseBtn);

    expect(onDiagnoseSchedule).toHaveBeenCalledTimes(1);
    expect(onDiagnoseSchedule.mock.calls[0]?.[0]).toContain("夜间构建巡检");
    expect(onDiagnoseSchedule.mock.calls[0]?.[0]).toContain("vitest failed on settings.test.tsx");
    expect(onDiagnoseSchedule.mock.calls[0]?.[1]).toBe("proj-1");
  });
});
