import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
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

test("a real registry write failure after Git creation recovers the original worktree on retry", async () => {
  const f = await fixture();
  try {
    await initRepo(f.dir);
    const blocker = join(f.options.directory, "worktrees.json");
    await mkdir(blocker);
    const body = { projectId: f.projectId, requestId: "registry-failed", worktree: { name: "preserve-result" } };
    expect((await f.request("/api/sessions", body)).status).toBe(500);
    const before = await git(f.dir, ["worktree", "list", "--porcelain"]);
    expect(before.match(/^worktree /gm)).toHaveLength(2);
    const path = before.split("\n").filter(line => line.startsWith("worktree "))[1]?.slice(9);
    if (!path) throw new Error("Missing created worktree");
    await writeFile(join(path, "user-edit.txt"), "preserve this edit");
    await f.stop();
    await rm(blocker, { recursive: true });
    await f.restart();
    const retry = await f.request("/api/sessions", body);
    expect(retry.status).toBe(201);
    const recovered = await retry.json() as SessionView;
    expect(recovered.session.workspaceRoot).toBe(await realpath(path));
    expect(await readFile(join(path, "user-edit.txt"), "utf8")).toBe("preserve this edit");
    expect(recovered.state.messages).toEqual([]);
    expect(await git(f.dir, ["worktree", "list", "--porcelain"])).toBe(before);
  } finally { await f.close(); }
});

test("online recovery remains retryable, checks the branch, and shares one initialization", async () => {
  let initialized = 0;
  const f = await fixture({ createChat: (config, _credential, restore) => {
    if (restore) initialized++;
    return createApplication(config, { restore });
  } });
  try {
    await initRepo(f.dir);
    const blocker = join(f.options.directory, "worktrees.json");
    await mkdir(blocker);
    const body = { projectId: f.projectId, requestId: "online-recover", worktree: true };
    expect((await f.request("/api/sessions", body)).status).toBe(500);
    const store = createSessionCreationStore(join(f.options.directory, "session-creations.db"));
    const receipt = store.get(body.requestId);
    const worktree = store.getWorktree(body.requestId);
    store.close();
    if (!receipt || !worktree) throw new Error("Missing durable resource identity");
    expect(initialized).toBe(0);
    // Failure must not publish an in-memory registration and skip reconciliation.
    expect((await f.request("/api/sessions", body)).status).toBe(500);
    expect(initialized).toBe(0);
    await rm(blocker, { recursive: true });
    await git(worktree.path, ["switch", "-c", "user-branch"]);
    const mismatch = await f.request("/api/sessions", body);
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toMatchObject({ code: "SESSION_CREATE_INTERRUPTED" });
    expect(initialized).toBe(0);
    await git(worktree.path, ["switch", worktree.branch]);
    await writeFile(join(worktree.path, "fixture.txt"), "user committed change\n");
    await git(worktree.path, ["add", "fixture.txt"]);
    await git(worktree.path, ["commit", "-m", "user change"]);
    const head = await git(worktree.path, ["rev-parse", "HEAD"]);
    await writeFile(join(worktree.path, "keep.txt"), "untracked edit");
    const responses = await Promise.all(Array.from({ length: 6 }, () => f.request("/api/sessions", body)));
    for (const response of responses) {
      expect(response.status).toBe(201);
      const view = await response.json() as SessionView;
      expect(view.session.id).toBe(receipt.sessionId);
      expect(view.session.worktree).toEqual(worktree);
    }
    expect(initialized).toBe(1);
    expect(await git(worktree.path, ["rev-parse", "HEAD"])).toBe(head);
    expect(await readFile(join(worktree.path, "keep.txt"), "utf8")).toBe("untracked edit");
    expect((await git(f.dir, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(2);
    await f.restart();
    const replay = await (await f.request("/api/sessions", body)).json() as SessionView;
    expect(replay.session.id).toBe(receipt.sessionId);
    expect(replay.session.worktree).toEqual(worktree);
  } finally { await f.close(); }
});

for (const stage of ["before-git", "after-git"] as const) {
  test(`process exit ${stage} preserves the intent and only adopts proven Git resources`, async () => {
    const f = await fixture();
    try {
      await initRepo(f.dir);
      await f.stop();
      const body = { projectId: f.projectId, requestId: "intent-process-exit", worktree: true };
      const filename = join(f.options.directory, "session-creations.db");
      const store = createSessionCreationStore(filename);
      const receipt = store.reserve(body.requestId, digest(JSON.stringify([f.projectId, true, null])), f.projectId);
      store.close();
      const source = `
        import { createSessionCreationStore } from ${JSON.stringify(new URL("../src/server/session-creation.ts", import.meta.url).href)};
        import { createSessionWorktree } from ${JSON.stringify(new URL("../src/runtime/session-worktree.ts", import.meta.url).href)};
        const store = createSessionCreationStore(${JSON.stringify(filename)});
        await createSessionWorktree({ ...${JSON.stringify({ workspaceRoot: f.dir, worktreeBaseDir: join(f.options.directory, "worktrees"), projectId: f.projectId, sessionId: receipt.sessionId })},
          onPrepared: worktree => { store.prepareWorktree(${JSON.stringify(body.requestId)}, worktree);
            ${stage === "before-git" ? "process.exit(86);" : ""} }
        });
        process.exit(86);
      `;
      const child = Bun.spawn([process.execPath, "--eval", source], { stdout: "pipe", stderr: "pipe" });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect({ code, stderr }).toEqual({ code: 86, stderr: "" });
      const reopened = createSessionCreationStore(filename);
      const worktree = reopened.getWorktree(body.requestId);
      expect(reopened.get(body.requestId)?.status).toBe("pending");
      reopened.close();
      if (!worktree) throw new Error("Missing durable intent after process exit");
      if (stage === "after-git") await writeFile(join(worktree.path, "keep.txt"), "crash survivor");
      const before = await git(f.dir, ["worktree", "list", "--porcelain"]);
      await f.restart();
      const response = await f.request("/api/sessions", body);
      if (stage === "after-git") {
        expect(response.status).toBe(201);
        const view = await response.json() as SessionView;
        expect(view.session.id).toBe(receipt.sessionId);
        expect(view.session.worktree).toEqual(worktree);
        expect(await readFile(join(worktree.path, "keep.txt"), "utf8")).toBe("crash survivor");
      } else {
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code: "SESSION_CREATE_INTERRUPTED" });
      }
      expect(await git(f.dir, ["worktree", "list", "--porcelain"])).toBe(before);
    } finally { await f.close(); }
  });
}

test("an intent write failure prevents Git creation and deleted projects cannot recover orphan worktrees", async () => {
  const f = await fixture();
  try {
    await initRepo(f.dir);
    const db = new Database(join(f.options.directory, "session-creations.db"));
    try {
      db.exec("CREATE TRIGGER reject_intent BEFORE INSERT ON session_creation_worktrees BEGIN SELECT RAISE(ABORT, 'injected write failure'); END");
      expect((await f.request("/api/sessions", { projectId: f.projectId, requestId: "intent-write-failed", worktree: true })).status).toBe(500);
      expect((await git(f.dir, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(1);
      expect(await git(f.dir, ["branch", "--list", "alphacode/*"])).toBe("");
      db.exec("DROP TRIGGER reject_intent");
    } finally { db.close(); }
    const blocker = join(f.options.directory, "worktrees.json");
    await mkdir(blocker);
    const body = { projectId: f.projectId, requestId: "deleted-orphan", worktree: true };
    expect((await f.request("/api/sessions", body)).status).toBe(500);
    await rm(blocker, { recursive: true });
    expect((await f.request(`/api/projects/${encodeURIComponent(f.projectId)}`, undefined, "DELETE")).status).toBe(200);
    await f.restart();
    expect((await f.request("/api/sessions", body)).status).toBe(410);
    expect((await git(f.dir, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(2);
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

test("POST /api/sessions applies initial settings and title in a single request", async () => {
  const f = await fixture();
  try {
    expect((await f.request("/api/sessions", { projectId: f.projectId, permissionMode: "invalid" })).status).toBe(400);
    expect((await f.request("/api/sessions", { projectId: f.projectId, interactionMode: "invalid" })).status).toBe(400);
    expect((await f.request("/api/sessions", { projectId: f.projectId, reasoningEffort: "invalid" })).status).toBe(400);
    expect((await f.request("/api/sessions", { projectId: f.projectId, title: "   " })).status).toBe(400);

    const response = await f.request("/api/sessions", {
      projectId: f.projectId,
      requestId: "single-rtt-settings",
      permissionMode: "full",
      interactionMode: "plan",
      reasoningEffort: "high",
      title: "Initial custom title",
    });
    expect(response.status).toBe(201);
    const created = await response.json() as SessionView;
    expect(created.session.title).toBe("Initial custom title");
    expect(created.state.permissionMode).toBe("full");
    expect(created.state.permissionModeSource).toBe("local");
    expect(created.state.interactionMode).toBe("plan");
    expect(created.state.reasoningEffort).toBe("high");
  } finally { await f.close(); }
});
