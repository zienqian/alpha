import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppProviders } from "@/components/providers";
import { SessionPlanBar, summarizeSessionPlan } from "@/features/sessions/session-plan";

describe("SessionPlanBar", () => {
  it("computes plan counts excluding cancelled items from active denominator", () => {
    const summary = summarizeSessionPlan([
      { id: "s1", step: "Inspect runtime", status: "completed" },
      { id: "s2", step: "Persist plan", status: "in_progress" },
      { id: "s3", step: "Add tests", status: "pending" },
      { id: "s4", step: "Skip obsolete task", status: "cancelled" },
    ]);
    expect(summary.completed).toBe(1);
    expect(summary.total).toBe(3);
    expect(summary.percent).toBe(33);
    expect(summary.hasActiveSteps).toBe(true);
    expect(summary.allCompleted).toBe(false);
    expect(summary.activeItem?.id).toBe("s2");
  });

  it("renders expanded by default for active plans, exposes progressbar + status, and toggles cleanly", () => {
    render(
      <AppProviders>
        <SessionPlanBar
          busy
          plan={{
            explanation: "Roll out live task plans",
            updatedAt: "2026-12-10T05:25:00.000Z",
            items: [
              { id: "s1", step: "Add coding-agent tool", status: "completed" },
              { id: "s2", step: "Wire server persistence", status: "in_progress" },
              { id: "s3", step: "Build UI strip", status: "pending" },
            ],
          }}
        />
      </AppProviders>,
    );

    const toggle = screen.getByRole("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("1/3")).toBeTruthy();
    expect(screen.getByText("Roll out live task plans")).toBeTruthy();
    expect(screen.getByText("Add coding-agent tool")).toBeTruthy();
    expect(screen.getByText("Build UI strip")).toBeTruthy();

    const progress = screen.getByRole("progressbar");
    expect(progress.getAttribute("aria-valuenow")).toBe("1");
    expect(progress.getAttribute("aria-valuemax")).toBe("3");

    const liveStatus = screen.getByRole("status");
    expect(liveStatus.textContent).toContain("Wire server persistence");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Roll out live task plans")).toBeNull();
  });

  it("collapses automatically once all steps are completed and expands on click", () => {
    render(
      <AppProviders>
        <SessionPlanBar
          plan={{
            updatedAt: "2026-12-10T05:30:00.000Z",
            items: [
              { id: "s1", step: "Step one", status: "completed" },
              { id: "s2", step: "Step two", status: "completed" },
            ],
          }}
        />
      </AppProviders>,
    );

    const toggle = screen.getByRole("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("2/2")).toBeTruthy();
    expect(screen.queryByText("Step one")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Step one")).toBeTruthy();
    expect(screen.getByText("Step two")).toBeTruthy();
  });

  it("collapses stale in-progress plans when idle and labels them as paused instead of in progress", () => {
    render(
      <AppProviders>
        <SessionPlanBar
          busy={false}
          plan={{
            explanation: "Redesign right panel",
            updatedAt: "2026-12-18T08:54:06.218Z",
            items: [
              { id: "s1", step: "Capture baseline", status: "completed" },
              { id: "s2", step: "Implement status bar", status: "in_progress" },
              { id: "s3", step: "Verify layout", status: "pending" },
            ],
          }}
        />
      </AppProviders>,
    );

    const toggle = screen.getByRole("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText(/Implement status bar/)).toBeTruthy();
    expect(screen.queryByText("Redesign right panel")).toBeNull();
    expect(screen.getByRole("status").textContent).not.toContain("Implement status bar");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Redesign right panel")).toBeTruthy();
    expect(screen.queryByText(/^(In progress|进行中)$/)).toBeNull();
    expect(screen.getByText(/^(Paused|已暂停)$/)).toBeTruthy();
  });

  it("keeps an empty live status region mounted when no plan exists", () => {
    render(
      <AppProviders>
        <SessionPlanBar plan={undefined} />
      </AppProviders>,
    );

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
  });
});
