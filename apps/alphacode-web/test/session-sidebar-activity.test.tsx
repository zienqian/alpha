import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { mockSessionApi } from "./fixtures/session-api";

it("does not show the unread completion icon when the already-open conversation finishes", async () => {
  const api = mockSessionApi();
  const id = "project-notes";
  window.history.replaceState(null, "", `/?session=${id}`);
  render(<AppProviders><App /></AppProviders>);
  await screen.findByRole("button", { name: "项目说明与约定" });
  await waitFor(() => expect(api.streams.get(`/api/sessions/${id}/events`)?.size).toBe(1));
  expect(screen.queryByRole("img", { name: "任务已结束，点击查看" })).toBeNull();
  const update = async (status: string) => {
    await act(async () => {
      api.info(id).status = status;
      const current = api.view(id);
      current.state = { ...current.state, busy: status === "running", phase: status === "running" ? "thinking" : "idle" };
      api.publish(id);
    });
  };
  await update("running");
  const runningIndicator = await screen.findByRole("img", { name: "正在运行…" });
  expect(runningIndicator.querySelector('[data-swap-key="running"][data-visible="true"] [data-tool-icon="hammer"]')).toBeTruthy();
  await update("ready");
  await waitFor(() => expect(screen.queryByRole("img", { name: "正在运行…" })).toBeNull());
  expect(screen.queryByRole("img", { name: "任务已结束，点击查看" })).toBeNull();
  // Switching to another conversation must not retroactively mark the already-viewed completion as unread.
  fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
  expect(screen.queryByRole("img", { name: "任务已结束，点击查看" })).toBeNull();
  // A non-ready transition (running -> blocked) on an unopened session also does not show the completion icon.
  await update("running");
  expect(await screen.findByRole("img", { name: "正在运行…" })).toBeTruthy();
  await update("blocked");
  await waitFor(() => expect(screen.queryByRole("img", { name: "正在运行…" })).toBeNull());
  expect(screen.queryByRole("img", { name: "任务已结束，点击查看" })).toBeNull();
});

it("tracks background tasks from the index without opening their conversation and keeps unread state across folder collapse", async () => {
  const api = mockSessionApi();
  window.history.replaceState(null, "", "/?session=project-notes");
  render(<AppProviders><App /></AppProviders>);
  await screen.findByRole("button", { name: "搭建前端工作区" });
  const id = "workspace-layout";
  await act(async () => { api.info(id).status = "running"; api.publish(id); });
  expect(await screen.findByRole("img", { name: "正在运行…" })).toBeTruthy();
  await act(async () => { api.info(id).status = "ready"; api.publish(id); });
  const completedIndicator = await screen.findByRole("img", { name: "任务已结束，点击查看" });
  expect(completedIndicator.querySelector('[data-swap-key="completed"][data-visible="true"] svg.lucide-badge-check')).toBeTruthy();
  expect(screen.queryByRole("img", { name: "正在运行…" })).toBeNull();
  expect(api.streams.get(`/api/sessions/${id}/events`)?.size ?? 0).toBe(0);
  // Closing the project tree must not lose the unread completion.
  const folder = screen.getByRole("button", { name: `文件夹 ${api.info(id).workspaceRoot.split("/").at(-1)}` });
  fireEvent.click(folder);
  fireEvent.click(folder);
  expect(screen.getByRole("img", { name: "任务已结束，点击查看" })).toBeTruthy();
  // Opening the conversation clears the unread completion permanently.
  fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
  expect(screen.queryByRole("img", { name: "任务已结束，点击查看" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
  expect(screen.queryByRole("img", { name: "任务已结束，点击查看" })).toBeNull();
});

it("marks a conversation unread when it finishes while another page is open and clears it on return", async () => {
  const api = mockSessionApi();
  const id = "project-notes";
  window.history.replaceState(null, "", `/?session=${id}`);
  render(<AppProviders><App /></AppProviders>);
  await screen.findByRole("button", { name: "项目说明与约定" });
  await act(async () => { api.info(id).status = "running"; api.publish(id); });
  expect(await screen.findByRole("img", { name: "正在运行…" })).toBeTruthy();
  // Navigate away from the session view to Settings while the run is still active.
  fireEvent.click(screen.getByRole("button", { name: "设置" }));
  await waitFor(() => expect(window.location.pathname).toBe("/settings"));
  await act(async () => { api.info(id).status = "ready"; api.publish(id); });
  expect(await screen.findByRole("img", { name: "任务已结束，点击查看" })).toBeTruthy();
  // Returning to the conversation via browser back clears the unread completion without clicking the sidebar row.
  fireEvent.click(screen.getByRole("button", { name: "后退" }));
  await waitFor(() => expect(window.location.pathname).toBe("/"));
  await waitFor(() => expect(screen.queryByRole("img", { name: "任务已结束，点击查看" })).toBeNull());
});

it("clears the unread completion icon when opening the conversation from session search", async () => {
  const api = mockSessionApi();
  window.history.replaceState(null, "", "/?session=project-notes");
  render(<AppProviders><App /></AppProviders>);
  await screen.findByRole("button", { name: "搭建前端工作区" });
  const id = "workspace-layout";
  await act(async () => { api.info(id).status = "running"; api.publish(id); });
  expect(await screen.findByRole("img", { name: "正在运行…" })).toBeTruthy();
  await act(async () => { api.info(id).status = "ready"; api.publish(id); });
  expect(await screen.findByRole("img", { name: "任务已结束，点击查看" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "搜索会话" }));
  const option = await screen.findByRole("option", { name: /搭建前端工作区/ });
  fireEvent.click(option);
  await waitFor(() => expect(window.location.search).toBe(`?session=${id}`));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByRole("button", { name: "搭建前端工作区" }).getAttribute("aria-current")).toBe("page");
  expect(screen.queryByRole("img", { name: "任务已结束，点击查看" })).toBeNull();
});

it("does not show the unread completion icon for a second session already visible in split canvas", async () => {
  const widthSpy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1120);
  const heightSpy = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(700);
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1120, 700));
  try {
    const api = mockSessionApi();
    window.history.replaceState(null, "", "/?session=project-notes");
    render(<AppProviders><App /></AppProviders>);
    await screen.findByRole("region", { name: "项目说明与约定" });
    await screen.findByRole("button", { name: "搭建前端工作区" });

    // Open a second conversation side by side in the canvas; focus moves to workspace-layout while project-notes stays visible.
    fireEvent.keyDown(screen.getByRole("button", { name: "搭建前端工作区 的更多操作" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "添加到画布" }));
    await waitFor(() => expect(document.querySelectorAll(".session-canvas-panel")).toHaveLength(2));

    // Finishing the unfocused-but-visible left pane must not mark it unread.
    await act(async () => { api.info("project-notes").status = "running"; api.publish("project-notes"); });
    expect(await screen.findByRole("img", { name: "正在运行…" })).toBeTruthy();
    await act(async () => { api.info("project-notes").status = "ready"; api.publish("project-notes"); });
    await waitFor(() => expect(screen.queryByRole("img", { name: "正在运行…" })).toBeNull());
    expect(screen.queryByRole("img", { name: "任务已结束，点击查看" })).toBeNull();

    // Finishing a third unopened conversation still shows the unread completion icon.
    await act(async () => { api.info("markdown-preview").status = "running"; api.publish("markdown-preview"); });
    expect(await screen.findByRole("img", { name: "正在运行…" })).toBeTruthy();
    await act(async () => { api.info("markdown-preview").status = "ready"; api.publish("markdown-preview"); });
    expect(await screen.findByRole("img", { name: "任务已结束，点击查看" })).toBeTruthy();
  } finally {
    widthSpy.mockRestore();
    heightSpy.mockRestore();
    rectSpy.mockRestore();
  }
});

it("shows awaiting_approval indicator without rendering an active-count filter pill", async () => {
  const api = mockSessionApi();
  window.history.replaceState(null, "", "/?session=project-notes");
  render(<AppProviders><App /></AppProviders>);
  await screen.findByRole("button", { name: "搭建前端工作区" });

  // Transition a background session to awaiting_approval
  const id = "workspace-layout";
  await act(async () => {
    api.info(id).status = "awaiting_approval";
    api.publish(id);
  });

  const approvalIndicator = await screen.findByRole("img", { name: "等待审批" });
  expect(approvalIndicator.querySelector('[data-swap-key="approval"][data-visible="true"] [data-variant="approval"]')).toBeTruthy();
  expect(screen.queryByRole("button", { name: /活跃/ })).toBeNull();
  expect(screen.getByRole("button", { name: "搭建前端工作区" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "项目说明与约定" })).toBeTruthy();
});

it("switches sidebar folder icon between open and closed states", async () => {
  const api = mockSessionApi();
  window.history.replaceState(null, "", "/?session=project-notes");
  render(<AppProviders><App /></AppProviders>);
  const folderName = api.info("project-notes").workspaceRoot.split("/").at(-1);
  const folder = await screen.findByRole("button", { name: `文件夹 ${folderName}` });

  expect(folder.getAttribute("aria-expanded")).toBe("true");
  expect(folder.querySelector('[data-swap-key="open"][data-visible="true"] svg.lucide-folder-open')).toBeTruthy();
  expect(folder.querySelector('[data-swap-key="closed"][data-visible="false"] svg.lucide-folder')).toBeTruthy();

  fireEvent.click(folder);
  expect(folder.getAttribute("aria-expanded")).toBe("false");
  expect(folder.querySelector('[data-swap-key="closed"][data-visible="true"] svg.lucide-folder')).toBeTruthy();
  expect(folder.querySelector('[data-swap-key="open"][data-visible="false"] svg.lucide-folder-open')).toBeTruthy();

  fireEvent.click(folder);
  expect(folder.getAttribute("aria-expanded")).toBe("true");
  expect(folder.querySelector('[data-swap-key="open"][data-visible="true"] svg.lucide-folder-open')).toBeTruthy();
});
