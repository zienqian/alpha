import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { LanguageProvider } from "@/i18n/provider";
import { SessionContent } from "@/features/sessions/session-content";
import { resolveWakeupTriggerMeta, TurnWakeupCard, WakeupTriggerDivider } from "@/features/sessions/turn-wakeup-card";
import { BackgroundTaskOutputPanel } from "@/features/sessions/workspace-background-tasks-sidebar";

describe("TurnWakeupCard, BackgroundTaskOutputPanel & SessionContent background tasks", () => {
  it("renders minimal inline running trigger and opens hover/click popover with task list in English", () => {
    const now = Date.now();
    const onInspectTask = vi.fn();
    render(
      <LanguageProvider initialPreference="en">
        <TurnWakeupCard
          sessionId="s1"
          awaitingWakeup
          onInspectTask={onInspectTask}
          backgroundTasks={[
            {
              taskId: "bg_1",
              kind: "command",
              command: "mo clean --dry-run",
              label: "Preview new Mole clean candidates",
              cwd: "/repo",
              status: "running",
              isDaemon: false,
              startedAt: now - 15_000,
            },
          ]}
        />
      </LanguageProvider>,
    );

    const trigger = screen.getByRole("button", { name: "1 task running" });
    expect(trigger).toBeTruthy();
    expect(screen.queryByText("Preview new Mole clean candidates")).toBeNull();

    fireEvent.click(trigger);
    expect(screen.getByText("Background tasks")).toBeTruthy();
    const taskButton = screen.getByRole("button", { name: "Preview new Mole clean candidates" });
    fireEvent.click(taskButton);
    expect(onInspectTask).toHaveBeenCalledWith("bg_1");
  });

  it("renders monitor running trigger and popover metadata in Simplified Chinese", () => {
    const now = Date.now();
    render(
      <LanguageProvider initialPreference="zh-CN">
        <TurnWakeupCard
          sessionId="s1"
          awaitingWakeup
          backgroundTasks={[
            {
              taskId: "bg_1",
              kind: "monitor",
              command: "tail -f deploy.log",
              label: "watch deploy errors",
              cwd: "/repo",
              status: "running",
              isDaemon: false,
              startedAt: now - 15_000,
              expiresAt: now + 185_000,
              eventCount: 3,
              maxEvents: 30,
            },
          ]}
        />
      </LanguageProvider>,
    );

    const trigger = screen.getByRole("button", { name: "1 个事件监听中" });
    fireEvent.click(trigger);
    expect(screen.getByText("后台任务")).toBeTruthy();
    expect(screen.getByText("watch deploy errors")).toBeTruthy();
    expect(screen.getByText(/3\/30/)).toBeTruthy();
  });

  it("renders nothing in TurnWakeupCard once all background tasks have finished", () => {
    const now = Date.now();
    const { container } = render(
      <LanguageProvider initialPreference="zh-CN">
        <TurnWakeupCard
          sessionId="s1"
          backgroundTasks={[
            {
              taskId: "bg_1",
              kind: "command",
              command: "bun test",
              label: "Run tests",
              cwd: "/repo",
              status: "completed",
              isDaemon: false,
              startedAt: now - 15_000,
              endedAt: now - 5_000,
              exitCode: 0,
            },
          ]}
        />
      </LanguageProvider>,
    );

    expect(container.firstChild).toBeNull();
  });

  it("hides finished background_task wakeup triggers from SessionContent conversation body", () => {
    const now = new Date().toISOString();
    render(
      <LanguageProvider initialPreference="zh-CN">
        <TooltipProvider>
          <SessionContent
            session={{
              id: "s1",
              title: "Test",
              description: "",
              createdAt: now,
              updatedAt: now,
              historyLoaded: true,
              messages: [
                { id: "u1", role: "user", content: "检查磁盘" },
                { id: "a1", role: "assistant", content: "正在后台检查磁盘占用。" },
                {
                  id: "u2",
                  role: "user",
                  content: "[Background Task Finished: bg_1]",
                  trigger: {
                    kind: "background_task",
                    sourceIds: ["bg_1"],
                    label: "后台任务 bg_1 (Check disk) 已完成 · exit 0 · 2s",
                    title: "Check disk",
                    status: "completed",
                    exitCode: 0,
                    elapsed: "2s",
                  },
                },
                { id: "a2", role: "assistant", content: "检查完成，当前可用空间 120 GB。" },
              ],
            }}
            backgroundTasks={[
              {
                taskId: "bg_1",
                kind: "command",
                command: "df -h",
                label: "Check disk",
                cwd: "/repo",
                status: "completed",
                isDaemon: false,
                startedAt: Date.now() - 5000,
                endedAt: Date.now() - 3000,
                exitCode: 0,
              },
            ]}
          />
        </TooltipProvider>
      </LanguageProvider>,
    );

    expect(screen.getByText("正在后台检查磁盘占用。")).toBeTruthy();
    expect(screen.getByText("检查完成，当前可用空间 120 GB。")).toBeTruthy();
    expect(screen.queryByText("Check disk")).toBeNull();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("renders BackgroundTaskOutputPanel with command bar, line-numbered output, and toggleable task list", () => {
    const now = Date.now();
    const onSelectTask = vi.fn();
    render(
      <LanguageProvider initialPreference="zh-CN">
        <TooltipProvider>
          <BackgroundTaskOutputPanel
            tasks={[
              {
                taskId: "bg_1",
                kind: "command",
                command: "mo clean --dry-run < /dev/null 2>&1 | cat",
                label: "Preview new Mole clean candidates",
                cwd: "/repo",
                status: "running",
                isDaemon: false,
                startedAt: now - 10_000,
              },
              {
                taskId: "bg_2",
                kind: "command",
                command: "bun run lint",
                label: "Analyze Users, opt, and var",
                cwd: "/repo",
                status: "failed",
                isDaemon: false,
                startedAt: now - 30_000,
                endedAt: now - 20_000,
                exitCode: 1,
              },
            ]}
            selectedTaskId="bg_1"
            onSelectTask={onSelectTask}
            output={{
              taskId: "bg_1",
              command: "mo clean --dry-run < /dev/null 2>&1 | cat",
              cwd: "/repo",
              label: "Preview new Mole clean candidates",
              status: "running",
              isDaemon: false,
              stdout: "Apple Silicon | Free space: 111.45GB\nWhitelist: 19 core patterns active\n",
              stderr: "",
              truncated: false,
            }}
          />
        </TooltipProvider>
      </LanguageProvider>,
    );

    expect(screen.getByText("后台任务输出")).toBeTruthy();
    expect(screen.getByText("mo clean --dry-run < /dev/null 2>&1 | cat")).toBeTruthy();
    expect(screen.getByText("Apple Silicon | Free space: 111.45GB")).toBeTruthy();
    expect(screen.getByText("Whitelist: 19 core patterns active")).toBeTruthy();
    expect(screen.getByText("后台任务")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Analyze Users, opt, and var" }));
    expect(onSelectTask).toHaveBeenCalledWith("bg_2");

    const toggleList = screen.getByRole("button", { name: "切换任务列表" });
    fireEvent.click(toggleList);
    expect(screen.queryByText("Analyze Users, opt, and var")).toBeNull();
  });

  it("renders WakeupTriggerDivider for monitor events and parses legacy triggers cleanly", () => {
    const onInspectTask = vi.fn();
    render(
      <LanguageProvider initialPreference="en">
        <WakeupTriggerDivider
          trigger={{
            kind: "monitor",
            sourceIds: ["bg_1"],
            label: "监听事件 bg_1 (watch deploy errors) · 2 行 · 3/30",
          }}
          onInspectTask={onInspectTask}
        />
      </LanguageProvider>,
    );

    expect(screen.getByText("watch deploy errors")).toBeTruthy();
    expect(screen.getByText("Monitor")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Logs" }));
    expect(onInspectTask).toHaveBeenCalledWith("bg_1");

    expect(resolveWakeupTriggerMeta({
      kind: "background_task",
      sourceIds: ["bg_3"],
      label: "后台任务 bg_3 已运行 30s 仍在进行",
    })).toEqual({
      title: "bg_3",
      status: "running",
      elapsed: "30s",
    });

    expect(resolveWakeupTriggerMeta({
      kind: "loop",
      sourceIds: ["abcd"],
      label: "自动循环 #4 · Check CI status",
      runNumber: 4,
    })).toEqual({
      title: "Check CI status",
      runNumber: 4,
    });
  });
});
