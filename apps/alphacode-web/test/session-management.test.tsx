import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { mockSessionApi } from "./fixtures/session-api";
import { replaceDraft } from "./fixtures/draft-editor";

const id = "project-notes";
const original = "项目说明与约定";

async function setup() {
  const api = mockSessionApi();
  window.history.replaceState(null, "", `/?session=${id}`);
  render(<AppProviders><App /></AppProviders>);
  await screen.findByRole("heading", { name: original });
  await waitFor(() => expect(api.streams.get(`/api/sessions/${id}/events`)?.size).toBe(1));
  return api;
}

async function menu(title = original) {
  fireEvent.keyDown(screen.getByRole("button", { name: `${title} 的更多操作` }), { key: "Enter" });
  return screen.findByRole("menu");
}

function submitTitle(input: HTMLElement) {
  const form = input.closest("form");
  if (!form) throw new Error("Missing title form");
  fireEvent.submit(form);
}

it("renames from the sidebar, preserves the message draft, and updates the header and search", async () => {
  const api = await setup();
  const draft = screen.getByRole("textbox", { name: "消息草稿" });
  replaceDraft(draft, "未发送消息");
  fireEvent.click(within(await menu()).getByRole("menuitem", { name: "重命名" }));
  const input = await screen.findByRole("textbox", { name: "会话标题" });
  await waitFor(() => expect(document.activeElement).toBe(input));
  fireEvent.change(input, { target: { value: "  新的会话标题 📝  " } });
  submitTitle(input);
  await screen.findByRole("heading", { name: "新的会话标题 📝" });
  expect(api.info(id).title).toBe("新的会话标题 📝");
  expect(draft.textContent).toBe("未发送消息");
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  expect(await screen.findByRole("option", { name: /新的会话标题/ })).toBeTruthy();
});

it("keeps a failed rename editable, rejects blank names, and cancels with Escape", async () => {
  const api = await setup();
  api.overrides.set(`/api/sessions/${id}`, init => init.method === "PATCH"
    ? Response.json({ code: "SERVER_ERROR" }, { status: 500 }) : Response.json(api.view(id)));
  fireEvent.click(within(await menu()).getByRole("menuitem", { name: "重命名" }));
  const input = screen.getByRole("textbox", { name: "会话标题" });
  fireEvent.change(input, { target: { value: " " } });
  expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(input, { target: { value: "保留编辑" } });
  submitTitle(input);
  expect((await screen.findByRole("alert")).textContent).toContain("保存失败");
  expect((input as HTMLInputElement).value).toBe("保留编辑");
  expect(screen.getByRole("heading", { name: original })).toBeTruthy();
  fireEvent.keyDown(input, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("textbox", { name: "会话标题" })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: `${original} 的更多操作` })));
});

it("hides the leading status icon while renaming a running session and restores it afterwards", async () => {
  const api = await setup();
  api.info(id).status = "running";
  api.view(id).session.status = "running";
  api.view(id).state.busy = true;
  await act(async () => api.publish(id));

  const navigation = screen.getByRole("navigation", { name: "文件夹与会话" });
  const item = within(navigation).getByRole("button", { name: original }).closest("li");
  if (!item) throw new Error("Missing session list item");
  expect(within(item).getByRole("img", { name: "正在运行…" })).toBeTruthy();

  fireEvent.click(within(await menu()).getByRole("menuitem", { name: "重命名" }));
  const input = await screen.findByRole("textbox", { name: "会话标题" });
  expect(within(item).queryByRole("img", { name: "正在运行…" })).toBeNull();

  fireEvent.change(input, { target: { value: "运行中改名" } });
  submitTitle(input);
  await screen.findByRole("heading", { name: "运行中改名" });
  await waitFor(() => expect(within(item).getByRole("img", { name: "正在运行…" })).toBeTruthy());
});

it("requires confirmation and removes the active session, URL and draft while keeping its project usable", async () => {
  const api = await setup();
  replaceDraft(screen.getByRole("textbox", { name: "消息草稿" }), "即将删除的草稿");
  fireEvent.click(within(await menu()).getByRole("menuitem", { name: "删除会话" }));
  let dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  expect(api.views.has(id)).toBe(true);
  fireEvent.click(within(await menu()).getByRole("menuitem", { name: "删除会话" }));
  dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "删除会话" }));
  await waitFor(() => expect(api.views.has(id)).toBe(false));
  await waitFor(() => expect(screen.queryByRole("button", { name: original })).toBeNull());
  expect(new URL(window.location.href).searchParams.has("session")).toBe(false);
  expect(screen.getByRole("textbox", { name: "消息草稿" }).textContent).toBe("");
  await waitFor(() => expect(api.streams.get(`/api/sessions/${id}/events`)?.size ?? 0).toBe(0));
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  expect(screen.queryByRole("option", { name: /项目说明与约定/ })).toBeNull();
});

it("keeps failed deletes visible and prevents duplicate requests until a pending delete finishes", async () => {
  const api = await setup();
  let finish!: (response: Response) => void;
  api.overrides.set(`/api/sessions/${id}`, init => init.method === "DELETE"
    ? new Promise(resolve => { finish = resolve; }) : Response.json(api.view(id)));
  fireEvent.click(within(await menu()).getByRole("menuitem", { name: "删除会话" }));
  const dialog = await screen.findByRole("alertdialog");
  const remove = within(dialog).getByRole("button", { name: "删除会话" });
  fireEvent.click(remove); fireEvent.click(remove);
  expect((remove as HTMLButtonElement).disabled).toBe(true);
  expect(api.fetch.mock.calls.filter(([path, init]) => path.endsWith(id) && init.method === "DELETE")).toHaveLength(1);
  await act(async () => finish(Response.json({ code: "SESSION_BUSY" }, { status: 409 })));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("会话正在运行或保存");
  expect(api.views.has(id)).toBe(true);
  expect(new URL(window.location.href).searchParams.get("session")).toBe(id);
});

it("deleting a background session preserves the active selection and message draft", async () => {
  const api = await setup();
  const other = api.infos.find(info => info.id !== id);
  if (!other) throw new Error("Missing background session fixture");
  replaceDraft(screen.getByRole("textbox", { name: "消息草稿" }), "保留当前草稿");
  fireEvent.click(within(await menu(other.title)).getByRole("menuitem", { name: "删除会话" }));
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "删除会话" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(new URL(window.location.href).searchParams.get("session")).toBe(id);
  expect(screen.getByRole("textbox", { name: "消息草稿" }).textContent).toBe("保留当前草稿");
  expect(screen.getByRole("heading", { name: original })).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: original })));
});

it.each(["default", "project"])("keeps an unsent %s draft hidden from the sidebar until sent and restores it after switching", async (workspace) => {
  const api = mockSessionApi();
  window.history.replaceState(null, "", "/");
  render(<AppProviders><App /></AppProviders>);
  await screen.findByRole("button", { name: original });
  const navigation = screen.getByRole("navigation", { name: "文件夹与会话" });
  const folderName = api.info(id).workspaceRoot.split(/[\\/]/).at(-1);
  if (workspace === "project") {
    fireEvent.click(screen.getByRole("button", { name: `在 ${folderName} 中新建会话` }));
  }
  const draft = screen.getByRole("textbox", { name: "消息草稿" });
  expect(within(navigation).queryByRole("button", { name: "新会话" })).toBeNull();
  replaceDraft(draft, "第一条消息");
  expect(within(navigation).queryByRole("button", { name: "新会话" })).toBeNull();
  expect(api.fetch.mock.calls.some(([path, init]) => path === "/api/sessions" && init.method === "POST")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: original }));
  await screen.findByRole("heading", { name: original });
  fireEvent.click(screen.getByRole("button", { name: workspace === "project" ? `在 ${folderName} 中新建会话` : "新建对话" }));
  expect(screen.getByRole("textbox", { name: "消息草稿" }).textContent).toBe("第一条消息");
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(api.fetch.mock.calls.some(([path]) => path.endsWith("/requests"))).toBe(true));
  const createdId = new URL(window.location.href).searchParams.get("session");
  if (!createdId) throw new Error("Missing created session");
  await waitFor(() => expect(within(navigation).getByRole("button", { name: api.info(createdId).title || "新会话" }).getAttribute("aria-current")).toBe("page"));
});
