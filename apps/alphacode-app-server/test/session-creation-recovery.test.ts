import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type ServerOptions } from "../src/server/server";
import { createSessionCreationStore } from "../src/server/session-creation";
import type { SessionView } from "../src/server/protocol";
import { createApplication } from "../src/application";
import { diagnoseSessionWorktree } from "../src/runtime/session-worktree";

async function git(cwd: string, args: string[]) {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out;
}

async function fixture(overrides: Partial<ServerOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "alpha-create-diagnostics-"));
  const options = { databasePath: join(dir, "sessions.db"), directory: join(dir, "server"), configDirectory: dir };
  let server = await startServer({ ...options, ...overrides });
  const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => fetch(`${server.origin}${path}`, {
    method, headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const connected = await request("/api/connect", { config: { workspaceRoot: dir, databasePath: options.databasePath,
    modelId: "offline-model", baseURL: "https://offline.invalid/v1", apiKeyEnv: "UNUSED", noAuth: true, traceEnabled: false } });
  expect(connected.status).toBe(200);
  const { session: { projectId } } = await connected.json() as SessionView;
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.name", "Offline Test"]);
  await git(dir, ["config", "user.email", "offline@example.invalid"]);
  await writeFile(join(dir, "fixture.txt"), "initial\n");
  await git(dir, ["add", "fixture.txt"]);
  await git(dir, ["commit", "-m", "initial"]);
  const blocker = join(options.directory, "worktrees.json");
  return { dir, options, projectId, blocker, request,
    crossOrigin: (path: string) => fetch(`${server.origin}${path}`, { headers: { Origin: "https://untrusted.invalid" } }),
    async interrupt(requestId = "lost-client-key") {
      await mkdir(blocker, { recursive: true });
      expect((await request("/api/sessions", { projectId, requestId, worktree: { name: requestId } })).status).toBe(500);
      const store = createSessionCreationStore(join(options.directory, "session-creations.db"));
      try {
        const receipt = store.get(requestId);
        const worktree = store.getWorktree(requestId);
        if (!receipt || !worktree) throw new Error("Missing interrupted creation");
        return { receipt, worktree };
      } finally { store.close(); }
    },
    stop: () => server.close(),
    async restart() { await server.close(); server = await startServer({ ...options, ...overrides }); },
    async close() { await server.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }); },
  };
}

test("discover, diagnose and explicitly resume an interrupted creation after losing client state", async () => {
  const f = await fixture();
  try {
    const { receipt, worktree } = await f.interrupt();
    await writeFile(join(worktree.path, "user-edit.txt"), "preserve me");
    // Fix the injected registry I/O fault before the server reads that file at startup.
    await f.stop();
    await rm(f.blocker, { recursive: true });
    await f.restart();
    const before = await git(f.dir, ["worktree", "list", "--porcelain"]);
    const listing = await f.request("/api/session-creations");
    expect(listing.status).toBe(200);
    expect(listing.headers.get("cache-control")).toBe("no-store");
    expect(await listing.json()).toMatchObject({ creations: [{ requestId: receipt.requestId, sessionId: receipt.sessionId }], nextCursor: null });
    const diagnostic = await f.request(`/api/session-creations/${receipt.requestId}`);
    expect(diagnostic.status).toBe(200);
    const body = await diagnostic.json();
    expect(body).toMatchObject({ requestId: receipt.requestId, status: "pending", worktree,
      recovery: { state: "available", reason: "verified" } });
    expect(JSON.stringify(body)).not.toContain(receipt.hash);
    const store = createSessionCreationStore(join(f.options.directory, "session-creations.db"));
    try { expect(store.get(receipt.requestId)?.status).toBe("pending"); } finally { store.close(); }
    expect(await git(f.dir, ["worktree", "list", "--porcelain"])).toBe(before);
    const responses = await Promise.all(Array.from({ length: 6 }, () => f.request(`/api/session-creations/${receipt.requestId}/recover`, {})));
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ session: { id: receipt.sessionId, worktree }, state: { messages: [] } });
    }
    expect(await readFile(join(worktree.path, "user-edit.txt"), "utf8")).toBe("preserve me");
    expect(await git(f.dir, ["worktree", "list", "--porcelain"])).toBe(before);
    expect(await (await f.request("/api/session-creations")).json()).toEqual({ creations: [], nextCursor: null });
    expect(await (await f.request(`/api/session-creations/${receipt.requestId}`)).json()).toMatchObject({ recovery: { state: "ready" } });
    await f.restart();
    const replay = await f.request(`/api/session-creations/${receipt.requestId}/recover`, {});
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ session: { id: receipt.sessionId, worktree } });
    expect((await f.request(`/api/sessions/${receipt.sessionId}`, undefined, "DELETE")).status).toBe(200);
    expect((await f.request(`/api/session-creations/${receipt.requestId}/recover`, {})).status).toBe(410);
  } finally { await f.close(); }
});

test("diagnostics explain a lock and recovery rechecks evidence after a successful inspection", async () => {
  const f = await fixture();
  try {
    const { receipt, worktree } = await f.interrupt();
    const path = `/api/session-creations/${receipt.requestId}`;
    await rm(f.blocker, { recursive: true });
    expect((await f.request(`${path}/recover`, { worktree: { path: f.dir } })).status).toBe(400);
    expect(await (await f.request(path)).json()).toMatchObject({ recovery: { state: "available" } });
    await git(f.dir, ["worktree", "lock", "--reason", "user maintenance", worktree.path]);
    const before = await git(f.dir, ["worktree", "list", "--porcelain"]);
    expect(await (await f.request(path)).json()).toMatchObject({ recovery: { state: "blocked", reason: "locked" } });
    expect((await f.request(`${path}/recover`, {})).status).toBe(409);
    expect(await git(f.dir, ["worktree", "list", "--porcelain"])).toBe(before);
    await git(f.dir, ["worktree", "unlock", worktree.path]);
    expect((await f.request(`${path}/recover`, {})).status).toBe(200);
  } finally { await f.close(); }
});

test("diagnosis and recovery enforce local access and cannot resurrect deleted projects", async () => {
  const f = await fixture();
  try {
    const { receipt, worktree } = await f.interrupt();
    const path = `/api/session-creations/${receipt.requestId}`;
    expect((await f.crossOrigin("/api/session-creations")).status).toBe(403);
    expect((await f.crossOrigin(path)).status).toBe(403);
    expect((await f.request("/api/session-creations/unknown")).status).toBe(404);
    expect((await f.request("/api/session-creations/unknown/recover", {})).status).toBe(404);
    expect((await f.request(path, {}, "PUT")).status).toBe(405);
    expect((await f.request(`${path}/recover`)).status).toBe(405);
    expect((await f.request(`/api/projects/${f.projectId}`, undefined, "DELETE")).status).toBe(200);
    expect(await (await f.request(path)).json()).toMatchObject({ recovery: { state: "deleted" } });
    expect((await f.request(`${path}/recover`, {})).status).toBe(410);
    expect(await readFile(join(worktree.path, "fixture.txt"), "utf8")).toContain("initial");
    expect(await (await f.request("/api/session-creations")).json()).toEqual({ creations: [], nextCursor: null });
  } finally { await f.close(); }
});

test("pending discovery uses bounded keyset pages and preserves legacy receipts without evidence", async () => {
  const f = await fixture();
  try {
    const store = createSessionCreationStore(join(f.options.directory, "session-creations.db"));
    try {
      for (let i = 0; i < 105; i++) store.reserve(`pending-${String(i).padStart(3, "0")}`, "private-hash", f.projectId);
      store.reserve("completed", "private-hash", f.projectId);
      store.complete("completed");
      const deleted = store.reserve("deleted", "private-hash", f.projectId);
      store.deleteSession(deleted.sessionId);
    } finally { store.close(); }
    const first = await (await f.request("/api/session-creations?limit=100")).json() as { creations: { requestId: string }[]; nextCursor: string };
    expect(first.creations).toHaveLength(100);
    expect(first.nextCursor).toBe("pending-099");
    const second = await (await f.request(`/api/session-creations?limit=100&after=${first.nextCursor}`)).json() as { creations: { requestId: string }[]; nextCursor: string | null };
    expect(second.creations).toHaveLength(5);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.creations, ...second.creations].map(item => item.requestId)).size).toBe(105);
    expect(JSON.stringify(first)).not.toContain("private-hash");
    for (const query of ["limit=0", "limit=101", "limit=1.5", "limit=garbage", "after=../bad"]) {
      expect((await f.request(`/api/session-creations?${query}`)).status).toBe(400);
    }
    const diagnostic = await f.request("/api/session-creations/pending-000");
    expect(await diagnostic.json()).toMatchObject({ recovery: { state: "blocked", reason: "missing_evidence" } });
    expect((await f.request("/api/session-creations/pending-000/recover", {})).status).toBe(409);
    expect((await git(f.dir, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(1);
  } finally { await f.close(); }
});

test("explicit recovery shares original retries, holds project admission and waits during shutdown", async () => {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let initialized = 0;
  const f = await fixture({ createChat: async (config, _credential, restore) => {
    if (restore) { initialized++; entered(); await gate; }
    return createApplication(config, { restore });
  } });
  try {
    const { receipt } = await f.interrupt();
    await rm(f.blocker, { recursive: true });
    const path = `/api/session-creations/${receipt.requestId}`;
    const recovery = f.request(`${path}/recover`, {});
    await started;
    expect(await (await f.request(path)).json()).toMatchObject({ recovery: { state: "busy", reason: "operation_in_progress" } });
    const retry = f.request("/api/sessions", { projectId: f.projectId, requestId: receipt.requestId, worktree: { name: receipt.requestId } });
    expect((await f.request("/api/sessions", { projectId: f.projectId, requestId: receipt.requestId, worktree: true })).status).toBe(409);
    expect((await f.request(`/api/projects/${f.projectId}`, undefined, "DELETE")).status).toBe(409);
    let stopped = false;
    const closing = f.stop().then(() => { stopped = true; });
    await Bun.sleep(30);
    expect(stopped).toBe(false);
    release();
    expect((await recovery).status).toBe(200);
    expect((await retry).status).toBe(201);
    await closing;
    expect(initialized).toBe(1);
    const store = createSessionCreationStore(join(f.options.directory, "session-creations.db"));
    try { expect(store.get(receipt.requestId)?.status).toBe("ready"); } finally { store.close(); }
  } finally { release(); await f.close(); }
});

test("diagnostics distinguish detached, changed branch, unrelated history and missing resources without repairing them", async () => {
  const f = await fixture();
  try {
    const { receipt, worktree } = await f.interrupt();
    await rm(f.blocker, { recursive: true });
    const path = `/api/session-creations/${receipt.requestId}`;
    expect(await diagnoseSessionWorktree({ ...worktree, repoRoot: f.options.directory }, f.dir)).toBe("repository_mismatch");
    expect(await diagnoseSessionWorktree(worktree, join(f.dir, "missing-repo"))).toBe("repository_unavailable");
    expect(await diagnoseSessionWorktree({ ...worktree, path: f.dir }, f.dir)).toBe("branch_mismatch");
    await git(worktree.path, ["checkout", "--detach"]);
    expect(await (await f.request(path)).json()).toMatchObject({ recovery: { state: "blocked", reason: "detached" } });
    expect((await f.request(`${path}/recover`, {})).status).toBe(409);
    await git(worktree.path, ["switch", "-c", "user-branch"]);
    expect(await (await f.request(path)).json()).toMatchObject({ recovery: { state: "blocked", reason: "branch_mismatch" } });
    expect((await f.request(`${path}/recover`, {})).status).toBe(409);
    await git(worktree.path, ["switch", worktree.branch]);
    await git(worktree.path, ["checkout", "--orphan", "unrelated"]);
    await git(worktree.path, ["commit", "-m", "unrelated root"]);
    await git(worktree.path, ["branch", "-D", worktree.branch]);
    await git(worktree.path, ["branch", "-m", worktree.branch]);
    const before = await git(f.dir, ["worktree", "list", "--porcelain"]);
    expect(await (await f.request(path)).json()).toMatchObject({ recovery: { state: "blocked", reason: "history_mismatch" } });
    expect((await f.request(`${path}/recover`, {})).status).toBe(409);
    expect(await git(f.dir, ["worktree", "list", "--porcelain"])).toBe(before);
    await git(f.dir, ["worktree", "remove", worktree.path]);
    expect(await (await f.request(path)).json()).toMatchObject({ recovery: { state: "blocked", reason: "path_unavailable" } });
    expect((await f.request(`${path}/recover`, {})).status).toBe(409);
    expect((await git(f.dir, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(1);
  } finally { await f.close(); }
});

test("failed receipt completion cannot bypass evidence checks through an already initialized session", async () => {
  let initialized = 0;
  const f = await fixture({ createChat: async (config, _credential, restore) => {
    if (restore) initialized++;
    return createApplication(config, { restore });
  } });
  try {
    const { receipt, worktree } = await f.interrupt();
    const path = `/api/session-creations/${receipt.requestId}`;
    await rm(f.blocker, { recursive: true });
    const db = new Database(join(f.options.directory, "session-creations.db"));
    try {
      db.exec("CREATE TRIGGER reject_completion BEFORE UPDATE OF status ON session_creations WHEN NEW.status = 'ready' BEGIN SELECT RAISE(ABORT, 'injected completion failure'); END");
      expect((await f.request(`${path}/recover`, {})).status).toBe(500);
      expect(initialized).toBe(1);
      db.exec("DROP TRIGGER reject_completion");
      await git(f.dir, ["worktree", "lock", worktree.path]);
      expect(await (await f.request(path)).json()).toMatchObject({ status: "pending", recovery: { state: "blocked", reason: "locked" } });
      expect((await f.request(`${path}/recover`, {})).status).toBe(409);
      const store = createSessionCreationStore(join(f.options.directory, "session-creations.db"));
      try { expect(store.get(receipt.requestId)?.status).toBe("pending"); } finally { store.close(); }
      await git(f.dir, ["worktree", "unlock", worktree.path]);
      const resumed = await f.request(`${path}/recover`, {});
      expect(resumed.status).toBe(200);
      expect(await resumed.json()).toMatchObject({ session: { id: receipt.sessionId } });
      expect(initialized).toBe(1);
    } finally { db.close(); }
  } finally { await f.close(); }
});
