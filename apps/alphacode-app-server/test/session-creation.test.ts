import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type ServerOptions } from "../src/server/server";
import type { SessionView } from "../src/server/protocol";
import { createApplication } from "../src/application";
import { createSessionCreationStore } from "../src/server/session-creation";
import { digest } from "../src/server/storage";

async function fixture(overrides: Partial<ServerOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "alpha-create-retry-"));
  const options = { databasePath: join(dir, "sessions.db"), directory: join(dir, "server"), configDirectory: dir };
  let server = await startServer({ ...options, ...overrides });
  const request = (path: string, body?: unknown, method = "POST") => fetch(`${server.origin}${path}`, {
    method, headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const connected = await request("/api/connect", { config: { workspaceRoot: dir, databasePath: options.databasePath,
    modelId: "offline-model", baseURL: "https://offline.invalid/v1", apiKeyEnv: "UNUSED", noAuth: true, traceEnabled: false } });
  expect(connected.status).toBe(200);
  const { session: { projectId } } = await connected.json() as SessionView;
  return { dir, options, projectId, request, stop: () => server.close(), async restart() { await server.close(); server = await startServer({ ...options, ...overrides }); },
    async close() { await server.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }); } };
}

test("lost creation response and simultaneous retries return one draft, including after restart", async () => {
  const f = await fixture();
  try {
    const body = { projectId: f.projectId, requestId: "lost-create-response" };
    // The client never receives/uses this response body.
    const lost = await f.request("/api/sessions", body);
    expect(lost.status).toBe(201);
    await lost.body?.cancel();
    const retries = await Promise.all(Array.from({ length: 6 }, () => f.request("/api/sessions", body)));
    const views = await Promise.all(retries.map(async response => {
      expect(response.status).toBe(201);
      return response.json() as Promise<SessionView>;
    }));
    expect(new Set(views.map(view => view.session.id)).size).toBe(1);
    const id = views[0]?.session.id;
    if (!id) throw new Error("Missing session identity");
    const sessions = await (await f.request("/api/sessions", undefined, "GET")).json() as { sessions: { id: string }[] };
    expect(sessions.sessions).toHaveLength(0); // Empty drafts still do not become saved conversations.
    await f.restart();
    const restored = await f.request("/api/sessions", body);
    expect(restored.status).toBe(201);
    expect((await restored.json() as SessionView).session.id).toBe(id);
  } finally { await f.close(); }
});

async function git(cwd: string, args: string[]) {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out;
}

async function initRepo(dir: string) {
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.name", "Offline Test"]);
  await git(dir, ["config", "user.email", "offline@example.invalid"]);
  await writeFile(join(dir, "fixture.txt"), "initial\n");
  await git(dir, ["add", "fixture.txt"]);
  await git(dir, ["commit", "-m", "initial"]);
}

test("concurrent worktree creation reserves one branch and survives restart without touching user edits", async () => {
  const f = await fixture();
  try {
    await initRepo(f.dir);
    const body = { projectId: f.projectId, requestId: "one-worktree", worktree: true };
    const responses = await Promise.all(Array.from({ length: 6 }, () => f.request("/api/sessions", body)));
    const views = await Promise.all(responses.map(async response => {
      expect(response.status).toBe(201);
      return response.json() as Promise<SessionView>;
    }));
    expect(new Set(views.map(view => view.session.id)).size).toBe(1);
    const original = views[0];
    if (!original?.session.worktree) throw new Error("Missing worktree");
    const file = join(original.session.workspaceRoot, "user-edit.txt");
    await writeFile(file, "keep me");
    await f.restart();
    const replay = await (await f.request("/api/sessions", body)).json() as SessionView;
    expect(replay.session.id).toBe(original.session.id);
    expect(replay.session.worktree).toEqual(original.session.worktree);
    expect(await readFile(file, "utf8")).toBe("keep me");
    expect((await git(f.dir, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(2);
    // An externally removed isolation directory must never silently switch a retry to the main checkout.
    await f.stop();
    await git(f.dir, ["worktree", "remove", "--force", original.session.workspaceRoot]);
    await f.restart();
    const missing = await f.request("/api/sessions", body);
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ code: "WORKTREE_NOT_FOUND" });
  } finally { await f.close(); }
});

test("legacy creates remain independent; invalid keys and project changes cannot reuse receipts", async () => {
  const f = await fixture();
  try {
    const first = await (await f.request("/api/sessions", { projectId: f.projectId })).json() as SessionView;
    const second = await (await f.request("/api/sessions", { projectId: f.projectId })).json() as SessionView;
    expect(first.session.id).not.toBe(second.session.id);
    for (const requestId of ["", "../escape", "x".repeat(129), 1, null]) {
      expect((await f.request("/api/sessions", { projectId: f.projectId, requestId })).status).toBe(400);
    }
    const body = { projectId: f.projectId, requestId: "project-owner" };
    expect((await f.request("/api/sessions", body)).status).toBe(201);
    expect((await f.request("/api/sessions", { ...body, projectId: "another-project" })).status).toBe(409);
    expect((await f.request(`/api/projects/${encodeURIComponent(f.projectId)}`, undefined, "DELETE")).status).toBe(200);
    await f.restart();
    expect((await f.request("/api/sessions", body)).status).toBe(410);
  } finally { await f.close(); }
});

test("pending worktree receipts fail closed but known preflight failures can be retried", async () => {
  const f = await fixture();
  try {
    const body = { projectId: f.projectId, requestId: "preflight", worktree: true };
    expect((await f.request("/api/sessions", body)).status).toBe(400);
    await initRepo(f.dir);
    expect((await f.request("/api/sessions", body)).status).toBe(201);
    const store = createSessionCreationStore(join(f.options.directory, "session-creations.db"));
    try { store.reserve("unknown-git-result", digest(JSON.stringify([f.projectId, true, null])), f.projectId); }
    finally { store.close(); }
    await f.restart();
    const response = await f.request("/api/sessions", { ...body, requestId: "unknown-git-result" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "SESSION_CREATE_INTERRUPTED" });
    expect((await git(f.dir, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(2);
  } finally { await f.close(); }
});

test("a real registry write failure after Git creation preserves the worktree and blocks blind replay", async () => {
  const f = await fixture();
  try {
    await initRepo(f.dir);
    const blocker = join(f.options.directory, "worktrees.json");
    await mkdir(blocker);
    const body = { projectId: f.projectId, requestId: "registry-failed", worktree: { name: "preserve-result" } };
    expect((await f.request("/api/sessions", body)).status).toBe(500);
    const before = await git(f.dir, ["worktree", "list", "--porcelain"]);
    expect(before.match(/^worktree /gm)).toHaveLength(2);
    await f.stop();
    await rm(blocker, { recursive: true });
    await f.restart();
    const retry = await f.request("/api/sessions", body);
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ code: "SESSION_CREATE_INTERRUPTED" });
    expect(await git(f.dir, ["worktree", "list", "--porcelain"])).toBe(before);
  } finally { await f.close(); }
});

test("default-project replay keeps its original workspace after global defaults change", async () => {
  const f = await fixture();
  const previous = process.env.ALPHACODE_HOME;
  process.env.ALPHACODE_HOME = f.dir;
  try {
    await writeFile(join(f.dir, "config.yaml"), "defaultWorkspace: first\n");
    const body = { requestId: "default-workspace" };
    const original = await (await f.request("/api/sessions", body)).json() as SessionView;
    expect(original.session.workspaceRoot).toBe(await realpath(join(f.dir, "first")));
    await writeFile(join(f.dir, "config.yaml"), "defaultWorkspace: second\n");
    await f.restart();
    const replay = await (await f.request("/api/sessions", body)).json() as SessionView;
    expect(replay.session.id).toBe(original.session.id);
    expect(replay.session.projectId).toBe(original.session.projectId);
    const next = await (await f.request("/api/sessions", { requestId: "new-default-workspace" })).json() as SessionView;
    expect(next.session.workspaceRoot).toBe(await realpath(join(f.dir, "second")));
  } finally {
    if (previous === undefined) delete process.env.ALPHACODE_HOME;
    else process.env.ALPHACODE_HOME = previous;
    await f.close();
  }
});

test("creation holds project admission and shutdown waits for the shared initialization", async () => {
  let finish!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let creations = 0;
  const f = await fixture({ createChat: async (config, _credential, restore) => {
    if (restore) { creations++; entered(); await gate; }
    return createApplication(config, { restore });
  } });
  try {
    const body = { projectId: f.projectId, requestId: "slow-create" };
    const first = f.request("/api/sessions", body);
    await started;
    const second = f.request("/api/sessions", body);
    expect((await f.request(`/api/projects/${encodeURIComponent(f.projectId)}`, undefined, "DELETE")).status).toBe(409);
    let stopped = false;
    const stopping = f.stop().then(() => { stopped = true; });
    await Bun.sleep(30);
    expect(stopped).toBe(false);
    finish();
    const results = await Promise.all([first, second]);
    expect(results.map(result => result.status)).toEqual([201, 201]);
    expect(creations).toBe(1);
    await stopping;
    await f.restart();
    expect((await f.request("/api/sessions", body)).status).toBe(201);
  } finally { finish(); await f.close(); }
});

for (const worktree of [false, true]) {
  test(`process exits after ${worktree ? "worktree" : "plain"} initialization before acknowledgement; retry keeps the reserved identity`, async () => {
    const f = await fixture();
    try {
      if (worktree) await initRepo(f.dir);
      await f.stop();
      const body = { projectId: f.projectId, requestId: "process-exit", worktree };
      const source = `
        import { startServer } from ${JSON.stringify(new URL("../src/server/server.ts", import.meta.url).href)};
        import { createApplication } from ${JSON.stringify(new URL("../src/application.ts", import.meta.url).href)};
        const server = await startServer({ ...${JSON.stringify(f.options)}, createChat: async (config, credential, restore) => {
          await createApplication(config, { restore }); process.exit(86);
        } });
        await fetch(server.origin + "/api/sessions", { method: "POST", headers: { Authorization: "Bearer " + server.token,
          "Content-Type": "application/json" }, body: ${JSON.stringify(JSON.stringify(body))} });
      `;
      const child = Bun.spawn([process.execPath, "--eval", source], { stdout: "pipe", stderr: "pipe" });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect({ code, stderr }).toEqual({ code: 86, stderr: "" });
      const store = createSessionCreationStore(join(f.options.directory, "session-creations.db"));
      const reserved = store.get(body.requestId);
      store.close();
      expect(reserved?.status).toBe("pending");
      if (!reserved) throw new Error("Missing durable reservation");
      await f.restart();
      const response = await f.request("/api/sessions", body);
      expect(response.status).toBe(201);
      const restored = await response.json() as SessionView;
      expect(restored.session.id).toBe(reserved.sessionId);
      if (worktree) expect((await git(f.dir, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(2);
    } finally { await f.close(); }
  });
}

test("request keys reject changed payloads and never resurrect deleted sessions", async () => {
  const f = await fixture();
  try {
    const body = { projectId: f.projectId, requestId: "delete-create-receipt" };
    const original = await (await f.request("/api/sessions", body)).json() as SessionView;
    expect((await f.request("/api/sessions", { ...body, worktree: true })).status).toBe(409);
    expect((await f.request(`/api/sessions/${original.session.id}`, undefined, "DELETE")).status).toBe(200);
    await f.restart();
    expect((await f.request("/api/sessions", body)).status).toBe(410);
  } finally { await f.close(); }
});

test("replaying a creation returns current settings and restores saved conversation history", async () => {
  const f = await fixture({ createChat: (config, _credential, restore) => createApplication(config, { restore, provider: {
    fetch: async () => new Response([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "offline reply" }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
      "data: [DONE]", "",
    ].join("\n\n"), { headers: { "Content-Type": "text/event-stream" } }),
  } }) });
  try {
    const body = { projectId: f.projectId, requestId: "saved-session" };
    const original = await (await f.request("/api/sessions", body)).json() as SessionView;
    const path = `/api/sessions/${original.session.id}`;
    expect((await f.request(path, { title: "User title" }, "PATCH")).status).toBe(200);
    expect((await f.request(`${path}/permission`, { mode: "full" })).status).toBe(200);
    const live = await (await f.request("/api/sessions", body)).json() as SessionView;
    expect(live.session.title).toBe("User title");
    expect(live.state.permissionMode).toBe("full");
    expect((await f.request(`${path}/requests`, { requestId: "first-prompt", input: "offline prompt" })).status).toBe(202);
    const deadline = Date.now() + 5000;
    let view: SessionView;
    do {
      view = await (await f.request(path, undefined, "GET")).json() as SessionView;
      if (!view.state.busy && view.state.messages.some(message => message.text === "offline reply")) break;
      await Bun.sleep(10);
    } while (Date.now() < deadline);
    expect(view.state.messages.some(message => message.text === "offline reply")).toBe(true);
    await f.restart();
    const restored = await (await f.request("/api/sessions", body)).json() as SessionView;
    expect(restored.session.id).toBe(original.session.id);
    expect(restored.session.title).toBe("User title");
    expect(restored.state.permissionMode).toBe("full");
    expect(restored.state.messages.filter(message => message.role === "user").map(message => message.text)).toEqual(["offline prompt"]);
    expect((await f.request(path, undefined, "DELETE")).status).toBe(200);
    await f.restart();
    expect((await f.request("/api/sessions", body)).status).toBe(410);
  } finally { await f.close(); }
});
