import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { mockSessionApi } from "./fixtures/session-api";

const receipt = { requestId: "creation-1", projectId: "project-1", sessionId: "recovered-1", createdAt: "2026-12-10T06:00:00.000Z", status: "pending" };
const worktree = { path: "C:/projects/中文 workspace/worktrees/task", branch: "alpha/task", repoRoot: "C:/projects/中文 workspace", baseCommit: "a".repeat(40), createdAt: receipt.createdAt };
const diagnostic = (state = "available", reason = "verified") => ({ ...receipt, worktree, recovery: { state, reason } });
const json = (value: unknown, status = 200) => Response.json(value, { status });
type Handler = (path: string, init: RequestInit) => Response | Promise<Response>;
function setup(handler: Handler) {
  const api = mockSessionApi();
  const fetch = vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = String(input);
    return path.startsWith("/api/session-creations") ? Promise.resolve(handler(path, init)) : api.fetch(path, init);
  });
  vi.stubGlobal("fetch", fetch);
  return { api, fetch };
}
function mount() { return render(<AppProviders><App /></AppProviders>); }
async function open() {
  if (!screen.queryByRole("button", { name: "查看未完成的创建" })) {
    fireEvent.click(await screen.findByRole("button", { name: "恢复" }));
  }
  fireEvent.click(await screen.findByRole("button", { name: "查看未完成的创建" }));
}
const calls = (fetch: ReturnType<typeof vi.fn>, method?: string) => fetch.mock.calls.filter(([path, init]) => String(path).startsWith("/api/session-creations") && (!method || init?.method === method));

beforeEach(() => { window.history.replaceState(null, "", "/settings"); });

it("loads only on demand, checks evidence, resumes once, and opens the original session", async () => {
  let finish: (response: Response) => void = () => { throw new Error("Recovery not started"); };
  const { api, fetch } = setup((path, init) => {
    if (init.method === "POST") return new Promise(resolve => { finish = resolve; });
    return json(path.includes("creation-1") ? diagnostic() : { creations: [receipt], nextCursor: null });
  });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "恢复" }));
  await screen.findByRole("heading", { name: "会话创建恢复" });
  expect(calls(fetch)).toHaveLength(0);
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "检查工作区" }));
  expect(await screen.findByText(worktree.path)).toBeTruthy();
  const resume = await screen.findByRole<HTMLButtonElement>("button", { name: "续接原会话" });
  fireEvent.click(resume);
  fireEvent.click(resume);
  await waitFor(() => expect(resume.disabled).toBe(true));
  await waitFor(() => expect(calls(fetch, "POST")).toHaveLength(1));
  expect(calls(fetch, "POST")[0]).toEqual(["/api/session-creations/creation-1/recover", expect.objectContaining({ body: "{}", credentials: "omit", redirect: "error", cache: "no-store" })]);
  const view = { ...api.view("project-notes"), session: { ...api.view("project-notes").session, id: receipt.sessionId, title: "Recovered workspace", worktree } };
  api.views.set(receipt.sessionId, view);
  api.infos.push(view.session);
  await act(async () => { finish(json(view)); });
  expect(window.location.pathname).toBe("/settings");
  fireEvent.click(await screen.findByRole("link", { name: "打开原会话" }));
  await waitFor(() => expect(window.location.search).toBe("?session=recovered-1"));
  expect(await screen.findByRole("heading", { name: "Recovered workspace" })).toBeTruthy();
  expect(fetch.mock.calls.filter(([path, init]) => String(path) === "/api/sessions" && init?.method === "POST")).toHaveLength(0);
});

it("retains evidence on failure and requires a fresh check before another recovery", async () => {
  let checks = 0;
  const { fetch } = setup((path, init) => {
    if (init.method === "POST") return json({ code: "SESSION_CREATE_INTERRUPTED" }, 409);
    if (path.includes("creation-1")) return json(++checks === 1 ? diagnostic() : diagnostic("blocked", "locked"));
    return json({ creations: [receipt], nextCursor: null });
  });
  mount(); await open();
  fireEvent.click(await screen.findByRole("button", { name: "检查工作区" }));
  fireEvent.click(await screen.findByRole("button", { name: "续接原会话" }));
  await screen.findByRole("alert");
  expect(screen.getByText(worktree.path)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "续接原会话" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
  expect(await screen.findByText(/工作区已锁定/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "续接原会话" })).toBeNull();
  expect(calls(fetch, "POST")).toHaveLength(1);
});

it("keeps earlier pages on load-more failure and retries the same cursor", async () => {
  let next = 0;
  const { fetch } = setup(path => path.includes("after=")
    ? ++next === 1 ? json({ code: "INTERNAL_ERROR" }, 500) : json({ creations: [{ ...receipt, requestId: "creation-2", sessionId: "recovered-2" }], nextCursor: null })
    : json({ creations: [receipt], nextCursor: receipt.requestId }));
  mount(); await open();
  fireEvent.click(await screen.findByRole("button", { name: "加载更多" }));
  await screen.findByRole("alert");
  expect(screen.getByText(receipt.sessionId)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
  expect(await screen.findByText("recovered-2")).toBeTruthy();
  expect(screen.getByText(receipt.sessionId)).toBeTruthy();
  expect(calls(fetch).filter(([path]) => String(path).includes("after=creation-1"))).toHaveLength(2);
  expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
});

it("finds recovery in bilingual settings search and can retry an unavailable list", async () => {
  let lists = 0;
  setup(() => ++lists === 1 ? json({ code: "NOT_FOUND" }, 404) : json({ creations: [], nextCursor: null }));
  mount();
  fireEvent.change(await screen.findByRole("searchbox", { name: "搜索设置" }), { target: { value: "recovery" } });
  const section = await screen.findByRole("region", { name: "会话创建恢复" });
  expect(screen.queryByRole("radiogroup")).toBeNull();
  await open();
  expect(await within(section).findByRole("alert")).toBeTruthy();
  fireEvent.click(within(section).getByRole("button", { name: "刷新列表" }));
  expect(await within(section).findByText("没有未完成的会话创建。" )).toBeTruthy();
});

it.each([
  ["busy", "operation_in_progress", "此创建或项目操作仍在进行中"],
  ["blocked", "missing_evidence", "此创建缺少工作区恢复记录"],
  ["blocked", "history_mismatch", "工作分支不包含原始提交"],
  ["deleted", "creation_deleted", "此创建已被删除"],
  ["ready", "creation_complete", "会话已就绪"],
])("handles %s / %s without offering resource recreation", async (state, reason, text) => {
  const { fetch } = setup(path => json(path.includes("creation-1") ? diagnostic(state, reason) : { creations: [receipt], nextCursor: null }));
  mount(); await open();
  fireEvent.click(await screen.findByRole("button", { name: "检查工作区" }));
  expect(await screen.findByText(new RegExp(text))).toBeTruthy();
  expect(screen.queryByRole("button", { name: "续接原会话" })).toBeNull();
  expect(Boolean(screen.queryByRole("link", { name: "打开原会话" }))).toBe(state === "ready");
  expect(calls(fetch, "POST")).toHaveLength(0);
});

it("rechecks an uncertain POST result and opens the now-ready session without another POST", async () => {
  let checks = 0;
  const { fetch } = setup((path, init) => {
    if (init.method === "POST") return Promise.reject(new TypeError("Connection lost after commit"));
    if (path.includes("creation-1")) return json(++checks === 1 ? diagnostic() : diagnostic("ready", "creation_complete"));
    return json({ creations: [receipt], nextCursor: null });
  });
  mount(); await open();
  fireEvent.click(await screen.findByRole("button", { name: "检查工作区" }));
  fireEvent.click(await screen.findByRole("button", { name: "续接原会话" }));
  await screen.findByRole("alert");
  expect(screen.queryByRole("button", { name: "续接原会话" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
  expect(await screen.findByRole("link", { name: "打开原会话" })).toBeTruthy();
  expect(calls(fetch, "POST")).toHaveLength(1);
});

it("requires a new check after collapse and does not reuse stale available evidence", async () => {
  let checks = 0;
  setup(path => json(path.includes("creation-1")
    ? ++checks === 1 ? diagnostic() : diagnostic("blocked", "locked") : { creations: [receipt], nextCursor: null }));
  mount(); await open();
  fireEvent.click(await screen.findByRole("button", { name: "检查工作区" }));
  await screen.findByRole("button", { name: "续接原会话" });
  fireEvent.click(screen.getByRole("button", { name: "收起恢复列表" }));
  await open();
  expect(screen.queryByRole("button", { name: "续接原会话" })).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "重新检查" }));
  expect(await screen.findByText(/工作区已锁定/)).toBeTruthy();
  expect(checks).toBe(2);
});

it("keeps a recovery in flight across collapse without allowing a second operation or navigation", async () => {
  let finish: (response: Response) => void = () => { throw new Error("Recovery not started"); };
  let checks = 0;
  const { api, fetch } = setup((path, init) => {
    if (init.method === "POST") return new Promise(resolve => { finish = resolve; });
    if (path.includes("creation-1")) { checks++; return json(diagnostic()); }
    return json({ creations: [receipt], nextCursor: null });
  });
  mount(); await open();
  fireEvent.click(await screen.findByRole("button", { name: "检查工作区" }));
  fireEvent.click(await screen.findByRole("button", { name: "续接原会话" }));
  await waitFor(() => expect(calls(fetch, "POST")).toHaveLength(1));
  fireEvent.click(screen.getByRole("button", { name: "收起恢复列表" }));
  await open();
  const check = await screen.findByRole<HTMLButtonElement>("button", { name: "重新检查" });
  expect(check.disabled).toBe(true);
  fireEvent.click(check);
  expect(checks).toBe(1);
  const view = { ...api.view("project-notes"), session: { ...api.view("project-notes").session, id: receipt.sessionId } };
  await act(async () => { finish(json(view)); });
  await waitFor(() => expect(check.disabled).toBe(false));
  expect(window.location.pathname).toBe("/settings");
  expect(calls(fetch, "POST")).toHaveLength(1);
});

it("aborts diagnosis when leaving and ignores a late result", async () => {
  let checkSignal: AbortSignal | null | undefined;
  let finish: (response: Response) => void = () => { throw new Error("Check not started"); };
  setup((path, init) => {
    if (path.includes("creation-1")) { checkSignal = init.signal; return new Promise(resolve => { finish = resolve; }); }
    return json({ creations: [receipt], nextCursor: null });
  });
  mount(); await open();
  fireEvent.click(await screen.findByRole("button", { name: "检查工作区" }));
  await waitFor(() => expect(checkSignal).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: "收起恢复列表" }));
  expect(checkSignal?.aborted).toBe(true);
  await act(async () => { finish(json(diagnostic())); });
  await open();
  expect(screen.queryByRole("button", { name: "续接原会话" })).toBeNull();
});
