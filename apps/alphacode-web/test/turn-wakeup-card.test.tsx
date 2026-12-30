import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "@/i18n/provider";
import { TurnWakeupCard, WakeupTriggerDivider } from "@/features/sessions/turn-wakeup-card";

describe("TurnWakeupCard & WakeupTriggerDivider monitor support", () => {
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

  it("renders WakeupTriggerDivider for monitor events with clickable log inspection", () => {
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

    expect(screen.getByText("监听事件 bg_1 (watch deploy errors) · 2 行 · 3/30")).toBeTruthy();
    const logButton = screen.getByRole("button", { name: "Logs" });
    fireEvent.click(logButton);
    expect(onInspectTask).toHaveBeenCalledWith("bg_1");
  });

  it("constrains long WakeupTriggerDivider labels inside the chat width without horizontal overflow", () => {
    const longLabel = `后台任务 bg_1 (${"alphacode bg list; exit $LASTEXITCODE ".repeat(6)}) failed · exit 1`;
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
    const labelEl = screen.getByTitle(longLabel);
    expect(labelEl.className).toContain("min-w-0");
    expect(labelEl.className).toContain("truncate");
  });
});
