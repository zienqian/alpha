import { expect, test } from "bun:test";
import { PlanStrip, summarizeCliPlan } from "../src/ui/components/plan-strip";
import { testRender } from "./render";

test("summarizeCliPlan calculates active totals and completion state", () => {
  const active = summarizeCliPlan([
    { id: "1", step: "Inspect", status: "completed" },
    { id: "2", step: "Edit", status: "in_progress" },
    { id: "3", step: "Skip", status: "cancelled" },
  ]);
  expect(active.completed).toBe(1);
  expect(active.total).toBe(2);
  expect(active.hasActive).toBe(true);
  expect(active.allCompleted).toBe(false);
  expect(active.activeItem?.step).toBe("Edit");

  const done = summarizeCliPlan([
    { id: "1", step: "Inspect", status: "completed" },
    { id: "2", step: "Verify", status: "completed" },
  ]);
  expect(done.allCompleted).toBe(true);
  expect(done.hasActive).toBe(false);
});

test("PlanStrip renders active steps with status glyphs and overflow count", async () => {
  const rendered = await testRender(
    <PlanStrip
      plan={{
        updatedAt: "2026-12-10T05:30:00.000Z",
        items: [
          { id: "1", step: "Inspect files", status: "completed" },
          { id: "2", step: "Update server", status: "in_progress" },
          { id: "3", step: "Update web UI", status: "pending" },
          { id: "4", step: "Update CLI UI", status: "pending" },
          { id: "5", step: "Write tests", status: "pending" },
          { id: "6", step: "Run verification", status: "pending" },
        ],
      }}
    />,
    { width: 96, height: 12 },
  );
  try {
    await rendered.renderOnce();
    const frame = rendered.captureCharFrame();
    expect(frame).toContain("Plan 1/6");
    expect(frame).toContain("✓ Inspect files");
    expect(frame).toContain("▸ Update server");
    expect(frame).toContain("○ Update web UI");
    expect(frame).toContain("+1 more step");
  } finally {
    await rendered.dispose();
  }
});

test("PlanStrip collapses to a single summary line once all steps are completed", async () => {
  const rendered = await testRender(
    <PlanStrip
      plan={{
        updatedAt: "2026-12-10T05:32:00.000Z",
        items: [
          { id: "1", step: "Inspect files", status: "completed" },
          { id: "2", step: "Run tests", status: "completed" },
        ],
      }}
    />,
    { width: 96, height: 8 },
  );
  try {
    await rendered.renderOnce();
    const frame = rendered.captureCharFrame();
    expect(frame).toContain("Plan 2/2");
    expect(frame).toContain("All steps completed");
    expect(frame).not.toContain("Inspect files");
  } finally {
    await rendered.dispose();
  }
});
