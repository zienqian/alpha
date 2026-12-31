import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppProviders } from "@/components/providers";
import { Button } from "@/components/ui/button";
import { SessionApproval } from "@/features/sessions/session-approval";
import { SessionInlineAlert } from "@/features/sessions/session-inline-alert";
import { SessionPlanBar } from "@/features/sessions/session-plan";
import { SessionRetry } from "@/features/sessions/session-retry";
import { TurnWakeupCard } from "@/features/sessions/turn-wakeup-card";

describe("SessionInlineAlert & unified chat surfaces", () => {
  it("renders a minimal neutral Codex-style inline alert with optional description, action, and hover timestamp", () => {
    const onRetry = vi.fn();
    const completedAt = Date.UTC(2026, 11, 30, 10, 15, 0);

    render(
      <AppProviders>
        <SessionInlineAlert
          slot="turn-error"
          title="模型请求失败"
          description="Upstream provider returned 502."
          time="18:15"
          completedAt={completedAt}
          action={<Button size="sm" variant="outline" onClick={onRetry}>重试</Button>}
        />
      </AppProviders>,
    );

    const alert = screen.getByRole("alert");
    expect(alert.getAttribute("data-slot")).toBe("turn-error");
    expect(alert.className).toContain("rounded-lg");
    expect(alert.className).toContain("border-border");
    expect(alert.className).toContain("bg-surface-sunken");
    expect(alert.className).not.toContain("bg-status-danger-bg");
    expect(alert.className).not.toContain("border-status-danger-border");
    expect(alert.textContent).toContain("模型请求失败");
    expect(alert.textContent).toContain("Upstream provider returned 502.");
    expect(alert.querySelector("time")?.textContent).toBe("18:15");
    expect(alert.querySelector("time")?.className).toContain("opacity-0");

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("aligns in-thread approval, plan, retry, and wakeup modules to the shared Markdown rounded-lg surface", () => {
    const now = Date.now();
    const { container } = render(
      <AppProviders>
        <SessionRetry
          retry={{ attempt: 1, maxAttempts: 3, nextAttemptAt: now + 3000, errorCode: "REQUEST_FAILED" }}
          disabled={false}
          onCancel={vi.fn()}
        />
        <SessionApproval
          approval={{
            name: "run_command",
            preview: { type: "command", shell: "pwsh", cwd: "/repo", command: "bun test" },
          }}
          disabled={false}
          onAnswer={vi.fn()}
        />
        <SessionPlanBar
          busy
          plan={{
            updatedAt: "2026-12-30T06:00:00.000Z",
            items: [
              { id: "p1", step: "Inspect layout", status: "completed" },
              { id: "p2", step: "Unify surfaces", status: "in_progress" },
            ],
          }}
        />
        <TurnWakeupCard
          sessionId="s1"
          backgroundTasks={[
            {
              taskId: "bg_1",
              command: "bun test --watch",
              cwd: "/repo",
              status: "running",
              startedAt: now - 5000,
              isDaemon: false,
            },
          ]}
        />
      </AppProviders>,
    );

    for (const slot of ["session-retry", "session-approval"]) {
      const el = container.querySelector(`[data-slot="${slot}"]`);
      expect(el, `missing data-slot=${slot}`).toBeTruthy();
      expect(el?.className).toContain("rounded-lg");
      expect(el?.className).toContain("border-border");
      expect(el?.className).toContain("bg-surface-sunken");
      expect(el?.className).not.toContain("rounded-2xl");
      expect(el?.className).not.toContain("rounded-xl");
    }

    const planCard = container.querySelector(`[data-slot="session-plan-card"]`);
    expect(planCard, "missing data-slot=session-plan-card").toBeTruthy();
    expect(planCard?.className).toContain("rounded-lg");
    expect(planCard?.className).toContain("border-border");
    expect(planCard?.className).not.toContain("rounded-2xl");
    expect(planCard?.className).not.toContain("rounded-xl");

    const wakeup = container.querySelector(`[data-slot="turn-wakeup-card"]`);
    expect(wakeup).toBeTruthy();
    expect(wakeup?.className).not.toContain("border-border");
    expect(wakeup?.className).not.toContain("bg-surface-sunken");
  });
});
