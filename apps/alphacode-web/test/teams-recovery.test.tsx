import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { it, expect, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { ChannelPage } from "@/features/teams/channel-page";
import { deleteTeamChannel, TeamApiError, type TeamRoomView, type TeamsStateView } from "@/features/teams/api";
import { render } from "./render";
import { mockSessionApi } from "./fixtures/session-api";

function room(): TeamRoomView {
  return { instanceId: "test", sequence: 1, busy: false, members: [], messages: [], ghLinks: [], artifacts: [],
    room: { id: "recover", title: "Recovery channel", kind: "channel", status: "failed", origin: "user", memberIds: [], artifacts: [],
      worktreeBranch: "team/branch", createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z" } };
}
function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}
function mockRoom(getRoom: () => TeamRoomView, action: (url: string, init?: RequestInit) => Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/teams/rooms/recover") return Promise.resolve(json(getRoom()));
    if (url.endsWith("/events")) return Promise.resolve(new Response(new ReadableStream(), { headers: { "Content-Type": "text/event-stream" } }));
    return action(url, init);
  }));
}
function renderChannel() {
  return render(<MemoryRouter initialEntries={["/teams/channels/recover"]}><Routes>
    <Route path="/teams/channels/:roomId" element={<ChannelPage />} />
    <Route path="/alfi" element={<div>Alfi Home</div>} />
  </Routes></MemoryRouter>);
}

it("keeps channel and deletion confirmation on failure, preserves details, and navigates only after explicit retry succeeds", async () => {
  let view = room();
  let calls = 0;
  mockRoom(() => view, async (url, init) => {
    expect(url).toBe("/api/teams/channels/recover");
    expect(init?.method).toBe("DELETE");
    calls++;
    if (calls === 1) {
      view = { ...view, recovery: { action: "delete", phase: "prepared", worktreePath: "/repo/locked-worktree" } };
      return json({ ok: false, message: "WORKTREE_LOCKED" }, 404);
    }
    return json({ ok: true });
  });
  renderChannel();
  await screen.findByRole("heading", { name: "Recovery channel" });
  fireEvent.click(screen.getByRole("button", { name: "删除频道" }));
  expect(calls).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "确认删除频道" }));
  expect(await screen.findByText("WORKTREE_LOCKED")).toBeTruthy();
  expect(screen.queryByText("Alfi Home")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(await screen.findByRole("region", { name: "频道需要恢复" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "继续推进" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "继续删除…" }));
  fireEvent.click(screen.getByRole("button", { name: "确认删除频道" }));
  expect(await screen.findByText("Alfi Home")).toBeTruthy();
  expect(calls).toBe(2);
});

it("allows cleanup retry on a closed channel and removes evidence after refreshed completion", async () => {
  let view = room();
  view = { ...view, room: { ...view.room, status: "closed" }, recovery: { action: "closed", phase: "prepared", worktreePath: "/repo/wt" } };
  const settle = vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe("/api/teams/channels/recover/settle");
    expect(JSON.parse(String(init?.body))).toEqual({ outcome: "closed" });
    view = { ...view, recovery: undefined };
    return json({ ok: true, message: "清理完成" });
  });
  mockRoom(() => view, settle);
  renderChannel();
  fireEvent.click(await screen.findByRole("button", { name: "继续关闭清理" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "频道需要恢复" })).toBeNull());
  expect(screen.getByRole("status").textContent).toBe("清理完成");
  expect(settle).toHaveBeenCalledTimes(1);
});

it("shows merge evidence, blocks conflicting controls and duplicate rechecks, then keeps the unresolved result visible", async () => {
  const view = { ...room(), recovery: { action: "merge" as const, phase: "prepared" as const,
    workspaceRoot: "/repo", worktreePath: "/repo/wt", targetRef: "refs/heads/main", targetHead: "a".repeat(40), sourceHead: "b".repeat(40) } };
  let finish: (response: Response) => void = () => { throw new Error("Not pending"); };
  const recover = vi.fn((url: string, init?: RequestInit) => {
    expect(url).toBe("/api/teams/channels/recover/recover");
    expect(init?.method).toBe("POST");
    return new Promise<Response>(resolve => { finish = resolve; });
  });
  mockRoom(() => view, recover);
  renderChannel();
  const button = await screen.findByRole("button", { name: "重新对账" });
  fireEvent.click(screen.getByText("查看恢复证据"));
  expect(screen.getByText("a".repeat(40))).toBeTruthy();
  expect(screen.getByText("b".repeat(40))).toBeTruthy();
  expect((screen.getByRole("textbox") as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "删除频道" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(button);
  fireEvent.click(button);
  expect(recover).toHaveBeenCalledTimes(1);
  await act(async () => { finish(json({ ok: true, outcome: "unresolved" })); });
  expect(screen.getByRole("status").textContent).toContain("日志和工作区已保留");
  expect(screen.getByRole("button", { name: "重新对账" })).toBeTruthy();
});

it("keeps recovery evidence and explains a rejected recheck without an unhandled rejection", async () => {
  const view = { ...room(), recovery: { action: "merge" as const, phase: "prepared" as const } };
  mockRoom(() => view, async () => json({ ok: false, message: "CHANNEL_SETTLEMENT_RUNNING" }, 409));
  renderChannel();
  fireEvent.click(await screen.findByRole("button", { name: "重新对账" }));
  expect(await screen.findByText("CHANNEL_SETTLEMENT_RUNNING")).toBeTruthy();
  expect(screen.getByRole("button", { name: "重新对账" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "频道需要恢复" })).toBeTruthy();
});

it("rejects a logical API failure even with HTTP 200 and retains the server explanation", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json({ ok: false, message: "CLEANUP_FAILED" })));
  await expect(deleteTeamChannel("recover")).rejects.toMatchObject({ detail: "CLEANUP_FAILED" });
  await expect(deleteTeamChannel("recover")).rejects.toBeInstanceOf(TeamApiError);
});

it("the actual app sidebar confirms deletion, stays in the channel on failure and coalesces repeated clicks", async () => {
  window.history.replaceState(null, "", "/teams/channels/recover");
  mockSessionApi();
  const fallback = globalThis.fetch;
  const view = room();
  const state: TeamsStateView = { instanceId: "test", sequence: 1, ghAvailable: false, openPrCount: 0, archivedChannelCount: 0, dormantCount: 0, employees: [],
    channelGroups: [{ name: "Project", channels: [{ ...view.room, group: "Project", recoveryRequired: true }] }] };
  let finish: (response: Response) => void = () => { throw new Error("Not pending"); };
  let deletes = 0;
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/teams/state") return Promise.resolve(json(state));
    if (url === "/api/teams/rooms/recover") return Promise.resolve(json(view));
    if (url.startsWith("/api/teams/") && url.endsWith("/events")) return Promise.resolve(new Response(new ReadableStream(), { headers: { "Content-Type": "text/event-stream" } }));
    if (url === "/api/teams/channels/recover" && init?.method === "DELETE") {
      deletes++;
      return new Promise<Response>(resolve => { finish = resolve; });
    }
    return fallback(input, init);
  }));
  render(<AppProviders><App /></AppProviders>);
  fireEvent.click(await screen.findByRole("button", { name: "删除频道 Recovery channel" }));
  expect(deletes).toBe(0);
  const dialog = screen.getByRole("alertdialog");
  const confirm = within(dialog).getByRole("button", { name: "确认删除频道" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(deletes).toBe(1);
  await act(async () => { finish(json({ ok: false, message: "WORKTREE_LOCKED" }, 404)); });
  expect(await screen.findByText("WORKTREE_LOCKED")).toBeTruthy();
  expect(window.location.pathname).toBe("/teams/channels/recover");
  fireEvent.click(within(dialog).getByRole("button", { name: "确认删除频道" }));
  await act(async () => { finish(json({ ok: true })); });
  await waitFor(() => expect(window.location.pathname).toBe("/alfi"));
});
