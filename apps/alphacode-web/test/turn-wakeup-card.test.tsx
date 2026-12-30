import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "@/i18n/provider";
import { resolveWakeupTriggerMeta, TurnWakeupCard, WakeupTriggerDivider } from "@/features/sessions/turn-wakeup-card";

describe("TurnWakeupCard & WakeupTriggerDivider", () => {
  it("renders monitor badge, remaining deadline, event counter, and monitor headline in English", () => {
    const now = Date.now();
    render(
      <LanguageProvider initialPreference="en">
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

    expect(screen.getByText("1 monitor watching")).toBeTruthy();
    expect(screen.getByText("watch deploy errors")).toBeTruthy();
    expect(screen.getByText("Monitor")).toBeTruthy();
    expect(screen.getByText(/3\/30 events/)).toBeTruthy();
    expect(screen.getByText(/03:0\d left/)).toBeTruthy();
  });

  it("renders monitor badge and labels in Simplified Chinese", () => {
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

    expect(screen.getByText("1 个事件监听中")).toBeTruthy();
    expect(screen.getByText("监听")).toBeTruthy();
    expect(screen.getByText(/3\/30 次事件/)).toBeTruthy();
    expect(screen.getByText(/剩余 03:0\d/)).toBeTruthy();
  });

  it("renders structured completed background task cleanly without redundant exit 0", () => {
    const onInspectTask = vi.fn();
    render(
      <LanguageProvider initialPreference="zh-CN">
        <WakeupTriggerDivider
          trigger={{
            kind: "background_task",
            sourceIds: ["bg_1"],
            label: "后台任务 bg_1 (Set up the browser helper with the available Bun runtime) 已完成 · exit 0 · 2s",
            title: "Set up the browser helper with the available Bun runtime",
            status: "completed",
            exitCode: 0,
            elapsed: "2s",
          }}
          onInspectTask={onInspectTask}
        />
      </LanguageProvider>,
    );

    const card = screen.getByRole("note");
    expect(card.getAttribute("data-slot")).toBe("wakeup-trigger");
    expect(card.getAttribute("data-tone")).toBe("success");
    expect(screen.getByText("Set up the browser helper with the available Bun runtime")).toBeTruthy();
    expect(screen.getByText("后台任务")).toBeTruthy();
    expect(screen.getByText("已完成")).toBeTruthy();
    expect(screen.getByText("2s")).toBeTruthy();
    expect(screen.getByText("bg_1")).toBeTruthy();
    expect(screen.queryByText(/exit 0|退出码 0/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "日志" }));
    expect(onInspectTask).toHaveBeenCalledWith("bg_1");
  });

  it("renders legacy mixed-language failed background task with localized failure status and exit code", () => {
    const onInspectTask = vi.fn();
    render(
      <LanguageProvider initialPreference="zh-CN">
        <WakeupTriggerDivider
          trigger={{
            kind: "background_task",
            sourceIds: ["bg_2"],
            label: "后台任务 bg_2 (Lint only the header and regression-test files changed for this task) failed · exit 1 · 36s",
          }}
          onInspectTask={onInspectTask}
        />
      </LanguageProvider>,
    );

    const card = screen.getByRole("note");
    expect(card.getAttribute("data-tone")).toBe("danger");
    expect(screen.getByText("Lint only the header and regression-test files changed for this task")).toBeTruthy();
    expect(screen.getByText("已失败")).toBeTruthy();
    expect(screen.getByText("退出码 1")).toBeTruthy();
    expect(screen.getByText("36s")).toBeTruthy();
    expect(screen.getByText("bg_2")).toBeTruthy();
    expect(screen.queryByText("failed")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "日志" }));
    expect(onInspectTask).toHaveBeenCalledWith("bg_2");
  });

  it("localizes background task card completely in English", () => {
    render(
      <LanguageProvider initialPreference="en">
        <WakeupTriggerDivider
          trigger={{
            kind: "background_task",
            sourceIds: ["bg_2"],
            label: "后台任务 bg_2 (Run typecheck) failed · exit 1 · 12s",
          }}
          onInspectTask={vi.fn()}
        />
      </LanguageProvider>,
    );

    expect(screen.getByText("Run typecheck")).toBeTruthy();
    expect(screen.getByText("Background task")).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
    expect(screen.getByText("Exit code 1")).toBeTruthy();
    expect(screen.getByText("12s")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Logs" })).toBeTruthy();
  });

  it("renders WakeupTriggerDivider for monitor events with parsed title, detail, and clickable log inspection", () => {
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
    expect(screen.getByText("2 行 · 3/30")).toBeTruthy();
    expect(screen.getByText("bg_1")).toBeTruthy();
    const logButton = screen.getByRole("button", { name: "Logs" });
    fireEvent.click(logButton);
    expect(onInspectTask).toHaveBeenCalledWith("bg_1");
  });

  it("renders coalesced multi-task updates with localized count and source ids", () => {
    render(
      <LanguageProvider initialPreference="en">
        <WakeupTriggerDivider
          trigger={{
            kind: "background_task",
            sourceIds: ["bg_1", "bg_2"],
            label: "2 个后台任务状态更新 (bg_1, bg_2)",
            count: 2,
            status: "failed",
          }}
        />
      </LanguageProvider>,
    );

    expect(screen.getByText("2 background tasks updated")).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
    expect(screen.getByText("bg_1, bg_2")).toBeTruthy();
  });

  it("constrains long WakeupTriggerDivider titles inside the chat width without horizontal overflow", () => {
    const longCommand = "alphacode bg list; exit $LASTEXITCODE ".repeat(6).trim();
    const longLabel = `后台任务 bg_1 (${longCommand}) failed · exit 1`;
    render(
      <LanguageProvider initialPreference="zh-CN">
        <WakeupTriggerDivider
          trigger={{
            kind: "background_task",
            sourceIds: ["bg_1"],
            label: longLabel,
          }}
        />
      </LanguageProvider>,
    );

    const note = screen.getByRole("note", { name: longLabel });
    expect(note.className).toContain("min-w-0");
    expect(note.className).toContain("overflow-hidden");
    const titleEl = screen.getByTitle(longCommand);
    expect(titleEl.className).toContain("min-w-0");
    expect(titleEl.className).toContain("truncate");
  });

  it("parses legacy running, loop, and swarm trigger labels cleanly", () => {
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

    expect(resolveWakeupTriggerMeta({
      kind: "swarm",
      sourceIds: ["explorer"],
      label: "[Swarm:explorer] completed",
    })).toEqual({
      title: "explorer",
      status: "completed",
    });
  });
});
