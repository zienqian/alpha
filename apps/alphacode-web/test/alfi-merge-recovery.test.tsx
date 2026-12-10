import { useState } from "react";
import { expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LanguageProvider } from "@/i18n/provider";
import { AlfiMergeRecovery } from "@/features/personal/merge-recovery";
import type { AlfiStateView, PersonalMergeRecoveryView } from "@/features/personal/api";

const evidence: PersonalMergeRecoveryView = {
  taskId: "task-1", title: "Repair build", phase: "prepared", repoRoot: "C:/projects/my repo",
  targetRef: "refs/heads/original", targetHead: "a".repeat(40), sourceHead: "b".repeat(40),
  worktreePath: "C:/retained/worktree", worktreeBranch: "alfi/task-1", busy: false,
  summary: "MERGE_RECOVERY_REQUIRED",
};
function state(items: readonly PersonalMergeRecoveryView[]): AlfiStateView {
  return { instanceId: "test", sequence: 1, sessionId: "session", projectId: "project", modelId: "offline",
    busy: false, canSend: true, messages: [], pendingConfirms: [], activeTasks: [], mergeRecoveries: items };
}
function Harness({ item = evidence }: { item?: PersonalMergeRecoveryView }) {
  const [view, setView] = useState(state([item]));
  return <AlfiMergeRecovery items={view.mergeRecoveries ?? []} onState={setView} />;
}
function renderRecovery(item = evidence) {
  render(<LanguageProvider initialPreference="zh-CN"><Harness item={item} /></LanguageProvider>);
  fireEvent.click(screen.getByText("Repair build"));
}
function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

it("shows retained evidence and prevents duplicate rechecks while the request is pending", async () => {
  let finish: (response: Response) => void = () => { throw new Error("Request not started"); };
  const fetch = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
  vi.stubGlobal("fetch", fetch);
  renderRecovery();
  expect(screen.getByText(evidence.targetRef)).toBeTruthy();
  expect(screen.getByText(evidence.targetHead)).toBeTruthy();
  expect(screen.getByText(evidence.sourceHead)).toBeTruthy();
  expect(screen.getByText(evidence.repoRoot)).toBeTruthy();
  const button = screen.getByRole("button", { name: "重新对账" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect((button as HTMLButtonElement).disabled).toBe(true);
  expect(fetch).toHaveBeenCalledWith("/api/personal/alfi/merge-recovery", expect.objectContaining({
    method: "POST", body: JSON.stringify({ taskId: evidence.taskId }),
  }));
  await act(async () => { finish(json({ outcome: "unresolved", state: state([evidence]) })); });
  expect(screen.getByRole("status").textContent).toContain("日志和工作区已保留");
  expect((screen.getByRole("button", { name: "重新对账" }) as HTMLButtonElement).disabled).toBe(false);
});

for (const [outcome, message] of [["completed", "任务已完成"], ["retry", "可在对话中重新确认"], ["unchanged", "状态已刷新"]]) {
  it(`announces ${outcome} after the recovery evidence disappears`, async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ outcome, state: state([]) })));
    renderRecovery();
    fireEvent.click(screen.getByRole("button", { name: "重新对账" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain(message));
    expect(screen.queryByRole("button", { name: "重新对账" })).toBeNull();
  });
}

it("preserves evidence on request failure and allows an explicit retry", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(json({ code: "TASK_BUSY" }, 409))
    .mockResolvedValueOnce(json({ outcome: "unresolved", state: state([evidence]) }));
  vi.stubGlobal("fetch", fetch);
  renderRecovery();
  fireEvent.click(screen.getByRole("button", { name: "重新对账" }));
  expect((await screen.findByRole("alert")).textContent).toContain("请稍后重试");
  expect(screen.getByText(evidence.sourceHead)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "重新对账" }));
  await waitFor(() => expect(screen.getByRole("status").textContent).toContain("仍无法确定结果"));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("disables recheck when another client owns the operation", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  renderRecovery({ ...evidence, busy: true });
  const button = screen.getByRole("button", { name: "正在核对…" });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(button);
  expect(fetch).not.toHaveBeenCalled();
});
