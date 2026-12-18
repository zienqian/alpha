import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { mockSessionApi } from "./fixtures/session-api";

it("shows live loading, then a completion dot until the task is opened, and resets on the next run", async () => {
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
  const completedIndicator = await screen.findByRole("img", { name: "任务已结束，点击查看" });
  expect(completedIndicator.querySelector('[data-swap-key="completed"][data-visible="true"] svg.lucide-badge-check')).toBeTruthy();
  expect(screen.queryByRole("img", { name: "正在运行…" })).toBeNull();
  // Closing the project tree must not lose the unread completion.
  const folder = screen.getByRole("button", { name: `文件夹 ${api.info(id).workspaceRoot.split("/").at(-1)}` });
  fireEvent.click(folder);
  fireEvent.click(folder);
  expect(screen.getByRole("img", { name: "任务已结束，点击查看" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "项目说明与约定" }));
  expect(screen.queryByRole("img", { name: "任务已结束，点击查看" })).toBeNull();
  await update("running");
  expect(await screen.findByRole("img", { name: "正在运行…" })).toBeTruthy();
  await update("blocked");
  expect(screen.queryByRole("img", { name: "任务已结束，点击查看" })).toBeNull();
});

it("tracks background tasks from the index without opening their conversation", async () => {
  const api = mockSessionApi();
  window.history.replaceState(null, "", "/?session=project-notes");
  render(<AppProviders><App /></AppProviders>);
  await screen.findByRole("button", { name: "搭建前端工作区" });
  const id = "workspace-layout";
  await act(async () => { api.info(id).status = "running"; api.publish(id); });
  expect(await screen.findByRole("img", { name: "正在运行…" })).toBeTruthy();
  await act(async () => { api.info(id).status = "ready"; api.publish(id); });
  expect(await screen.findByRole("img", { name: "任务已结束，点击查看" })).toBeTruthy();
  expect(api.streams.get(`/api/sessions/${id}/events`)?.size ?? 0).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "搭建前端工作区" }));
  expect(screen.queryByRole("img", { name: "任务已结束，点击查看" })).toBeNull();
});

it("shows awaiting_approval indicator and toggles active-only sidebar filter", async () => {
  const api = mockSessionApi();
  window.history.replaceState(null, "", "/?session=project-notes");
  render(<AppProviders><App /></AppProviders>);
  await screen.findByRole("button", { name: "搭建前端工作区" });

  // No active sessions yet -> active filter pill is hidden
  expect(screen.queryByRole("button", { name: /活跃/ })).toBeNull();

  // Transition a background session to awaiting_approval
  const id = "workspace-layout";
  await act(async () => {
    api.info(id).status = "awaiting_approval";
    api.publish(id);
  });

  const approvalIndicator = await screen.findByRole("img", { name: "等待审批" });
  expect(approvalIndicator.querySelector('[data-swap-key="approval"][data-visible="true"] [data-variant="approval"]')).toBeTruthy();
  const activeFilterBtn = screen.getByRole("button", { name: /活跃 1/ });
  expect(activeFilterBtn.getAttribute("aria-pressed")).toBe("false");

  // Toggle active-only filter: idle sessions disappear while awaiting_approval session stays visible
  fireEvent.click(activeFilterBtn);
  expect(activeFilterBtn.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: "搭建前端工作区" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "项目说明与约定" })).toBeNull();

  // Toggle back to all sessions
  fireEvent.click(activeFilterBtn);
  expect(await screen.findByRole("button", { name: "项目说明与约定" })).toBeTruthy();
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
