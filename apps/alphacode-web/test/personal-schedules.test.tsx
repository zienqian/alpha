import { fireEvent, render, screen, waitFor, within } from "./render";
import { expect, it, vi } from "vitest";
import { AlfiSchedulesDialog } from "@/features/personal/schedules-dialog";
import { fetchAlfiSchedules, updateAlfiSchedule, type PersonalScheduleView } from "@/features/personal/api";

vi.mock("@/features/personal/api", () => ({
  fetchAlfiSchedules: vi.fn(), updateAlfiSchedule: vi.fn(),
  createAlfiSchedule: vi.fn(), deleteAlfiSchedule: vi.fn(), runAlfiScheduleNow: vi.fn(),
}));

it("shows the future year and lets users repair an invalid legacy cadence before running it", async () => {
  const futureYear = new Date().getFullYear() + 4;
  const base: PersonalScheduleView = {
    id: "legacy", name: "Legacy patrol", prompt: "Inspect the repository", expression: "* * * * *",
    valid: false, enabled: true, autoArchiveNoop: true, running: false, lastRunStatus: "idle",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const leap: PersonalScheduleView = {
    ...base, id: "future", name: "Future patrol", valid: true, expression: "0 9 1 2 *",
    nextRunAt: new Date(futureYear, 1, 1, 9).toISOString(),
  };
  vi.mocked(fetchAlfiSchedules).mockResolvedValue({ schedules: [base, leap], projects: [] });
  vi.mocked(updateAlfiSchedule).mockResolvedValue({ schedule: { ...base, valid: true, expression: "*/5 * * * *" } });
  render(<AlfiSchedulesDialog open onOpenChange={() => undefined} />);
  const legacy = within(await screen.findByRole("article", { name: base.name }));
  expect(legacy.getByText("周期无效")).toBeTruthy();
  expect((legacy.getByRole("button", { name: "立即运行" }) as HTMLButtonElement).disabled).toBe(true);
  const future = within(screen.getByRole("article", { name: leap.name }));
  expect(future.getByText(text => text.startsWith("下次") && text.includes(String(futureYear)))).toBeTruthy();
  fireEvent.click(legacy.getByRole("button", { name: "编辑 Legacy patrol" }));
  expect(screen.getByText(/按服务所在时区执行，计划时刻至少相隔 5 分钟/)).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "运行周期" }), { target: { value: "*/5 * * * *" } });
  fireEvent.click(screen.getByRole("button", { name: "保存定时任务" }));
  await waitFor(() => expect(updateAlfiSchedule).toHaveBeenCalledWith("legacy", expect.objectContaining({ expression: "*/5 * * * *" })));
  await waitFor(() => expect(legacy.queryByText("周期无效")).toBeNull());
  expect((legacy.getByRole("button", { name: "立即运行" }) as HTMLButtonElement).disabled).toBe(false);
});
