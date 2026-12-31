import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppProviders } from "@/components/providers";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionContent } from "@/features/sessions/session-content";
import { SessionPlanBar, shouldDisplaySessionPlan, summarizeSessionPlan } from "@/features/sessions/session-plan";
import type { SessionMessage } from "@/features/sessions/types";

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

  it("renders a compact progress-ring pill expanded by default for active plans and toggles cleanly", () => {
    const { container } = render(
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
    expect(toggle.getAttribute("data-slot")).toBe("session-plan-trigger");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.className).toContain("text-muted-foreground");
    expect(toggle.className).not.toContain("text-foreground/90");
    expect(toggle.querySelector('[data-slot="session-plan-ring"]')).toBeTruthy();
    expect(toggle.textContent).toMatch(/1\/3\s*(steps?|步)/);

    const card = container.querySelector('[data-slot="session-plan-card"]');
    expect(card).toBeTruthy();
    expect(screen.getByText("Roll out live task plans")).toBeTruthy();
    const completedText = screen.getByText("Add coding-agent tool");
    expect(completedText.className).not.toContain("line-through");
    expect(screen.getByText("Build UI strip")).toBeTruthy();

    const progress = screen.getByRole("progressbar");
    expect(progress.getAttribute("aria-valuenow")).toBe("1");
    expect(progress.getAttribute("aria-valuemax")).toBe("3");

    const liveStatus = screen.getByRole("status");
    expect(liveStatus.textContent).toContain("Wire server persistence");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-slot="session-plan-card"]')).toBeNull();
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
    expect(toggle.textContent).toMatch(/2\/2\s*(steps?|步)/);
    expect(screen.queryByText("Step one")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Step one")).toBeTruthy();
    expect(screen.getByText("Step two")).toBeTruthy();
  });

  it("collapses stale in-progress plans when idle and marks paused steps with pause state instead of running", () => {
    const { container } = render(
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
    expect(toggle.textContent).toMatch(/1\/3\s*(steps?|步)/);
    expect(screen.queryByText("Redesign right panel")).toBeNull();
    expect(screen.getByRole("status").textContent).not.toContain("Implement status bar");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Redesign right panel")).toBeTruthy();
    expect(screen.queryByText(/^(In progress|进行中)$/)).toBeNull();
    expect(screen.getByText(/^(Paused|已暂停)$/)).toBeTruthy();
    const pausedRow = container.querySelector('[data-step-status="paused"]');
    expect(pausedRow?.textContent).toContain("Implement status bar");
    expect(pausedRow?.querySelector('[data-swap-key="in_progress_idle"][data-visible="true"]')).toBeTruthy();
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

  it("embeds the plan pill inline beside the worked-duration trigger and expands the card above the final assistant reply", () => {
    const partialPlan = {
      updatedAt: "2026-12-31T03:20:00.000Z",
      items: [
        { id: "s1", step: "Add batch one-click helpers", status: "completed" as const },
        { id: "s2", step: "Update UI to match design", status: "completed" as const },
        { id: "s3", step: "Add unit and integration tests", status: "completed" as const },
        { id: "s4", step: "Run lint, typecheck, and tests", status: "in_progress" as const },
      ],
    };
    const messages: SessionMessage[] = [
      { id: "u1", role: "user", content: "继续实现" },
      {
        id: "t1",
        role: "tool",
        content: "run_command",
        tool: {
          name: "run_command",
          description: "运行测试",
          command: "bun test",
          status: "succeeded",
        },
      },
      {
        id: "a1",
        role: "assistant",
        content: "测试已全部通过，当前正在后台等待类型检查和 lint 完成。",
        turnDurationMs: 8 * 60 * 1000,
      },
    ];

    const { container } = render(
      <AppProviders>
        <TooltipProvider>
          <SessionContent
            session={{ id: "s-inline", title: "Demo", description: "", messages }}
            plan={partialPlan}
            busy={false}
          />
        </TooltipProvider>
      </AppProviders>,
    );

    const header = container.querySelector('[data-slot="turn-process-header"]');
    expect(header).toBeTruthy();
    const workedButton = within(header as HTMLElement).getByRole("button", { name: /工作了 8 分钟|Worked for 8m/ });
    const planButton = within(header as HTMLElement).getByRole("button", { name: /3\/4\s*(steps?|步)/ });

    // Both triggers live as siblings in the same header row (no nested buttons), collapsed by default when idle.
    expect(workedButton.contains(planButton)).toBe(false);
    expect(planButton.contains(workedButton)).toBe(false);
    expect(workedButton.getAttribute("aria-expanded")).toBe("false");
    expect(planButton.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-slot="session-plan-card"]')).toBeNull();

    // Expanding the plan pill opens only the plan card directly before the final reply prose.
    fireEvent.click(planButton);
    expect(planButton.getAttribute("aria-expanded")).toBe("true");
    expect(workedButton.getAttribute("aria-expanded")).toBe("false");
    const planCard = container.querySelector('[data-slot="session-plan-card"]');
    const reply = screen.getByText("测试已全部通过，当前正在后台等待类型检查和 lint 完成。");
    expect(planCard).toBeTruthy();
    expect(Boolean(planCard && (planCard.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);

    // Expanding the worked-duration trigger toggles tool records independently of the plan card.
    fireEvent.click(workedButton);
    expect(workedButton.getAttribute("aria-expanded")).toBe("true");
    expect(planButton.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("运行测试")).toBeTruthy();
  });

  it("renders a standalone plan bar above the assistant reply when the latest turn has no TurnProcess", () => {
    const activePlan = {
      updatedAt: "2026-12-31T03:20:00.000Z",
      items: [
        { id: "s1", step: "Outline changes", status: "completed" as const },
        { id: "s2", step: "Implement polish", status: "in_progress" as const },
      ],
    };
    const messages: SessionMessage[] = [
      { id: "u1", role: "user", content: "先给个计划" },
      { id: "a1", role: "assistant", content: "已整理好两步计划。" },
    ];

    const { container } = render(
      <AppProviders>
        <TooltipProvider>
          <SessionContent
            session={{ id: "s-no-process", title: "No process", description: "", messages }}
            plan={activePlan}
            busy={false}
          />
        </TooltipProvider>
      </AppProviders>,
    );

    const planTrigger = container.querySelector('[data-slot="session-plan-trigger"]');
    const reply = screen.getByText("已整理好两步计划。");
    expect(planTrigger).toBeTruthy();
    expect(Boolean(planTrigger && (planTrigger.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  });

  it("hides a finished plan from an earlier turn once a new user turn starts, while keeping active plans visible", () => {
    const completedPlan = {
      updatedAt: "2026-12-30T07:30:00.000Z",
      items: [
        { id: "s1", step: "Add button", status: "completed" as const },
        { id: "s2", step: "Wire query", status: "completed" as const },
        { id: "s3", step: "Run tests", status: "completed" as const },
      ],
    };
    const activePlan = {
      updatedAt: "2026-12-30T07:30:00.000Z",
      items: [
        { id: "s1", step: "Add button", status: "completed" as const },
        { id: "s2", step: "Wire query", status: "in_progress" as const },
        { id: "s3", step: "Run tests", status: "pending" as const },
      ],
    };
    const turn1Messages: SessionMessage[] = [
      { id: "u1", role: "user", content: "继续" },
      {
        id: "t1",
        role: "tool",
        content: "run_command",
        tool: {
          name: "run_command",
          description: "Run command",
          target: "alphacode plan set",
          command: 'alphacode plan set --step "completed:Add button"',
          status: "succeeded",
        },
      },
      { id: "a1", role: "assistant", content: "已在 DiAlpha 添加查询按钮。" },
    ];
    const turn2Messages: SessionMessage[] = [
      ...turn1Messages,
      { id: "u2", role: "user", content: "icon 和文字的距离是4px哈" },
    ];

    expect(shouldDisplaySessionPlan(completedPlan, turn1Messages)).toBe(true);
    expect(shouldDisplaySessionPlan(completedPlan, turn2Messages)).toBe(false);
    expect(shouldDisplaySessionPlan(activePlan, turn2Messages)).toBe(true);

    const { container, rerender } = render(
      <AppProviders>
        <TooltipProvider>
          <SessionContent
            session={{ id: "s-plan", title: "DiAlpha", description: "", messages: turn1Messages }}
            plan={completedPlan}
          />
        </TooltipProvider>
      </AppProviders>,
    );
    expect(container.querySelector('[data-slot="session-plan"]')).toBeTruthy();

    // Once Turn 2 starts, Turn 1's finished plan must not attach underneath Turn 2.
    rerender(
      <AppProviders>
        <TooltipProvider>
          <SessionContent
            session={{ id: "s-plan", title: "DiAlpha", description: "", messages: turn2Messages }}
            busy
            phase="thinking"
            plan={completedPlan}
          />
        </TooltipProvider>
      </AppProviders>,
    );
    expect(container.querySelector('[data-slot="session-plan"]')).toBeNull();

    // An unfinished plan still attaches across Turn 2 so ongoing work remains tracked.
    rerender(
      <AppProviders>
        <TooltipProvider>
          <SessionContent
            session={{ id: "s-plan", title: "DiAlpha", description: "", messages: turn2Messages }}
            busy
            phase="thinking"
            plan={activePlan}
          />
        </TooltipProvider>
      </AppProviders>,
    );
    expect(container.querySelector('[data-slot="session-plan"]')).toBeTruthy();
    expect(container.querySelector('[data-slot="session-plan-card"]')).toBeTruthy();
  });
});
