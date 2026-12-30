import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { request as httpRequest } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import type { SessionView, RequestReceipt, SessionInfo, SessionSearchResult } from "../src/server/protocol";
import { createClient } from "../src/server/transport";
import { createApplication } from "../src/application";
import { remoteChat } from "../src/server/client";
import { createNativeClient } from "../src/server/http";
import { startServer } from "../src/server/server";
import { digest, serverPaths, writeJson } from "../src/server/storage";
import { openBrowser } from "../src/server/web";
import type { AppConfig } from "../src/config";
import type { Chat } from "../src/chat/contracts";
import { controlledStream, textResponse, toolResponse, waitFor, type RequestBody } from "./helpers";
import { createSqliteArtifactStore } from "@alpha/artifact/sqlite";
import { sessionNamespace } from "../src/runtime/create-runtime";

async function serverFixture(reply: (body: RequestBody, count: number) => Response = () => textResponse("hello"), idleMs = 60000,
  wrap: (chat: Chat) => Chat = chat => chat) {
  const root = await mkdtemp(join(tmpdir(), "alphacode-server-test-"));
  const workspaceRoot = join(root, "workspace");
  const webRoot = join(root, "web");
  await mkdir(workspaceRoot);
  await mkdir(webRoot);
  await writeFile(join(webRoot, "index.html"), "<!doctype html><title>AlphaCode</title>");
  const paths = await serverPaths(join(root, "sessions.db"));
  const config: AppConfig = {
    workspaceRoot, databasePath: paths.database, configDirectory: join(root, "config"),
    modelId: "offline-model", baseURL: "https://offline.invalid/v1", apiKeyEnv: "UNUSED", noAuth: true,
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
  };
  const calls: RequestBody[] = [];
  let creations = 0;
  let webBuilds = 0;
  const options = { databasePath: paths.database, directory: paths.directory, idleMs,
    createChat: async (input: AppConfig) => {
      creations++;
      return wrap(await createApplication(input, { provider: { fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as RequestBody;
        if (!body.stream) return Response.json({ choices: [{ message: { content: "Test conversation" }, finish_reason: "stop" }] });
        calls.push(body);
        return reply(body, calls.length);
      } } }));
    },
    enableWeb: async () => { webBuilds++; return webRoot; },
  };
  let server = await startServer(options);
  const client = () => createClient(server);
  const browser = () => createClient({ origin: server.origin, fetch: (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("Origin", server.origin);
    headers.set("Sec-Fetch-Site", "same-origin");
    return fetch(url, { ...init, headers, proxy: false });
  } });
  const aborts: AbortController[] = [];
  return {
    root, paths, config, calls, client, browser,
    get server() { return server; },
    get creations() { return creations; },
    get webBuilds() { return webBuilds; },
    async connect(input = config) { return client().request<SessionView>("/api/connect", { config: input }); },
    subscribe(id: string) {
      const abort = new AbortController();
      aborts.push(abort);
      const values: SessionView[] = [];
      const finished = browser().subscribe<SessionView>(`/api/sessions/${id}/events`, view => values.push(view), abort.signal);
      return { values, close: async () => { abort.abort(); await finished; } };
    },
    async restart() { for (const abort of aborts) abort.abort(); await server.close(); server = await startServer(options); },
    async dispose() {
      for (const abort of aborts) abort.abort();
      await server.close();
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("alphacode-server-test-")) throw new Error("Unsafe fixture cleanup");
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test('document artifacts survive workspace changes and restart; model input and reply links use immutable references', async () => {
  const original = '<!doctype html><h1>Original</h1><!--' + 'DOCUMENT-BODY'.repeat(1500) + '-->';
  const revised = original.replace('Original', 'Revised');
  const refs: string[] = [];
  const fixture = await serverFixture((body, count) => {
    if (count === 1) return toolResponse('edit_file', { path: 'report.html', content: original });
    if (count === 2) {
      const data = JSON.parse(body.messages.at(-1)?.content ?? '{}').data;
      refs.push(data.artifact.reference);
      expect(JSON.stringify(body)).not.toContain('DOCUMENT-BODY');
      expect(JSON.stringify(body)).toContain(refs[0] ?? 'missing artifact');
      return textResponse(`[Report](${refs[0]})`);
    }
    if (count === 3) return toolResponse('read_file', { path: 'report.html' });
    if (count === 4) return toolResponse('edit_file', { path: 'report.html', oldText: 'Original', newText: 'Revised' });
    if (count === 5) {
      refs.push(JSON.parse(body.messages.at(-1)?.content ?? '{}').data.artifact.reference);
      return textResponse('[Report](report.html)');
    }
    return textResponse('done');
  });
  try {
    const view = await fixture.connect({ ...fixture.config, permissionMode: 'full' });
    const base = `/api/sessions/${view.session.id}`;
    const send = async (requestId: string) => {
      await fixture.client().request(`${base}/requests`, { requestId, input: requestId });
      await waitFor(async () => !(await fixture.client().request<SessionView>(base)).state.busy);
      return fixture.client().request<SessionView>(base);
    };
    const first = await send('create'), firstReply = first.state.messages.findLast(message => message.role === 'assistant')?.sourceId ?? '';
    const second = await send('edit'), secondReply = second.state.messages.findLast(message => message.role === 'assistant')?.sourceId ?? '';
    expect(firstReply).not.toBe(''); expect(secondReply).not.toBe('');
    expect(refs).toHaveLength(2);
    expect(refs[0]).not.toBe(refs[1]);
    await writeFile(join(fixture.config.workspaceRoot, 'report.html'), 'UNRELATED FILE');
    for (const [replyId, reference] of [[firstReply, refs[0]], [secondReply, refs[1]]] as const) {
      const info = await fixture.browser().request<{ reference: string }>(`${base}/files?${new URLSearchParams({ path: 'report.html', replyId })}`);
      expect(info.reference).toBe(reference ?? 'missing artifact');
    }
    await rm(join(fixture.config.workspaceRoot, 'report.html'));
    await fixture.restart();
    for (const [reference, expected] of [[refs[0], original], [refs[1], revised]] as const) {
      const path = `${base}/artifacts?${new URLSearchParams({ reference: reference ?? '', mode: 'download' })}`;
      const response = await fetch(fixture.server.origin + path, { proxy: false });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-disposition')).toContain('report.html');
      expect(await response.text()).toBe(expected);
    }
    expect(await fixture.browser().request(`${base}/files?${new URLSearchParams({ path: 'report.html', replyId: firstReply })}`)).toMatchObject({ reference: refs[0] });
    const opened = await fetch(fixture.server.origin + `${base}/artifacts?${new URLSearchParams({ reference: refs[0] ?? '', mode: 'open' })}`, { proxy: false });
    expect(opened.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
    expect(await opened.text()).toBe(original);
    const other = await fixture.connect();
    await expect(fixture.browser().request(`/api/sessions/${other.session.id}/artifacts?${new URLSearchParams({ reference: refs[0] ?? '' })}`)).rejects.toThrow('CONTEXT_SCOPE_MISMATCH');
    await expect(fixture.browser().request(`${base}/artifacts?reference=file:///secret`)).rejects.toThrow('CONTEXT_REFERENCE_INVALID');
  } finally { await fixture.dispose(); }
});

test("session file links resolve absolute, file URL and relative paths to the real document", async () => {
  const fixture = await serverFixture();
  try {
    const view = await fixture.connect();
    const directory = join(fixture.config.workspaceRoot, "docs");
    await mkdir(directory);
    const path = join(directory, "方案 demo.html");
    const content = '<!doctype html><title>方案</title><button onclick="this.textContent=123">Demo</button>';
    await writeFile(path, content);
    const route = `/api/sessions/${view.session.id}/files?`;
    for (const input of [path, path.replaceAll("\\", "/"), pathToFileURL(path).href, "docs/方案%20demo.html", "./docs/方案 demo.html#demo", `${path}:12:2`]) {
      const response = await fixture.browser().request<{ path: string; name: string; mediaType: string }>(route + new URLSearchParams({ path: input }));
      expect(response.path).toBe(await realpath(path));
      expect(response.name).toBe("方案 demo.html");
      expect(response.mediaType).toBe("text/html");
    }
    for (const mode of ["open", "download"]) {
      const response = await fetch(fixture.server.origin + route + new URLSearchParams({ path, mode }), { proxy: false });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
      if (mode === "open") {
        expect(response.headers.get("content-type")).toContain("text/html");
        const html = await response.text();
        expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
        expect(html).toBe(content);
      } else {
        expect(response.headers.get("content-disposition")).toContain("attachment; filename*=UTF-8''");
        expect(await response.text()).toBe(content);
      }
    }
    await fixture.client().request(`/api/sessions/${view.session.id}/requests`, { requestId: "persist-file-session", input: "hello" });
    await waitFor(async () => !(await fixture.client().request<SessionView>(`/api/sessions/${view.session.id}`)).state.busy);
    await fixture.restart();
    const creations = fixture.creations;
    expect(await fixture.browser().request(route + new URLSearchParams({ path }))).toMatchObject({ name: "方案 demo.html" });
    expect(fixture.creations).toBe(creations);
  } finally { await fixture.dispose(); }
});

test("file browser routes reject workspace escapes, network paths and missing files with explicit errors", async () => {
  const fixture = await serverFixture();
  try {
    const view = await fixture.connect();
    await writeFile(join(fixture.root, "outside.txt"), "private");
    const outside = join(fixture.root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "private");
    await symlink(outside, join(fixture.config.workspaceRoot, "escape"), process.platform === "win32" ? "junction" : "dir");
    const route = `/api/sessions/${view.session.id}/files?`;
    for (const [path, code] of [
      ["../outside.txt", "FILE_OUTSIDE_WORKSPACE"], ["%2e%2e/outside.txt", "FILE_OUTSIDE_WORKSPACE"],
      [join(fixture.root, "outside.txt"), "FILE_OUTSIDE_WORKSPACE"], ["escape/secret.txt", "FILE_OUTSIDE_WORKSPACE"],
      ["missing.html", "FILE_NOT_FOUND"], [".", "NOT_A_FILE"],
      ["https://example.com/secret", "INVALID_FILE_PATH"], ["file://remote/share/doc.html", "INVALID_FILE_PATH"],
      ["\\\\remote\\share\\doc.html", "INVALID_FILE_PATH"], ["C:/path/file.txt:secret", "INVALID_FILE_PATH"],
      ["%00.html", "INVALID_FILE_PATH"], ["%ZZ", "INVALID_FILE_PATH"],
    ] as const) await expect(fixture.browser().request(route + new URLSearchParams({ path }))).rejects.toThrow(code);
    await expect(fixture.browser().request("/api/sessions/missing/files?path=README.md")).rejects.toThrow("SESSION_NOT_FOUND");
    const crossSite = await fetch(fixture.server.origin + route + "path=missing.html", { headers: { Origin: "https://evil.invalid" }, proxy: false });
    expect(crossSite.status).toBe(403);
    await writeFile(join(fixture.config.workspaceRoot, "large.html"), "x".repeat(8 * 1024 * 1024 + 1));
    const large = await fetch(fixture.server.origin + route + "path=large.html&mode=open", { proxy: false });
    expect(large.status).toBe(200);
    expect((await large.text()).length).toBe(8 * 1024 * 1024 + 1);
    await expect(fixture.browser().request(route + "path=large.html&mode=preview")).rejects.toThrow("INVALID_FILE_MODE");
    await writeFile(join(fixture.config.workspaceRoot, "script.svg"), '<svg onload="alert(1)"/>');
    const download = await fetch(fixture.server.origin + route + "path=script.svg&mode=open", { proxy: false });
    expect(download.headers.get('content-disposition')).toContain('attachment');
  } finally { await fixture.dispose(); }
});

test("Web page routes serve the entry document without masking missing assets or APIs", async () => {
  const fixture = await serverFixture();
  try {
    const session = await fixture.connect();
    await fixture.client().request("/api/web", { sessionId: session.session.id });
    for (const path of ["/", "/settings", "/settings/", "/skills", "/skills/"]) {
      const response = await fetch(`${fixture.server.origin}${path}`, { proxy: false });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(await response.text()).toContain("<title>AlphaCode</title>");
    }
    for (const path of ["/assets/missing.js", "/api/missing", "/settings/missing.js"]) {
      expect((await fetch(`${fixture.server.origin}${path}`, { proxy: false })).status).toBe(404);
    }
  } finally { await fixture.dispose(); }
});

test("projects can be registered without a session, deduplicate directories and survive restart", async () => {
  const fixture = await serverFixture();
  try {
    const initial = await fixture.connect();
    const workspaceRoot = join(fixture.root, "second project 中文");
    await mkdir(workspaceRoot);
    const created = await fixture.browser().request<{ project: { projectId: string; workspaceRoot: string; name: string } }>("/api/projects", {
      name: "第二个项目", workspaceRoot, sourceProjectId: initial.session.projectId,
    });
    expect(created.project.name).toBe("第二个项目");
    expect(created.project.projectId).not.toBe(initial.session.projectId);
    expect(fixture.creations).toBe(1);
    const duplicate = await fixture.browser().request<typeof created>("/api/projects", { name: "重复", workspaceRoot: join(workspaceRoot, ".") });
    expect(duplicate.project).toEqual(created.project);
    await fixture.restart();
    const listed = await fixture.browser().request<{ projects: unknown[] }>("/api/projects");
    expect(listed.projects).toHaveLength(2);
    expect(listed.projects).toContainEqual(created.project);
    expect(JSON.stringify(listed)).not.toContain("baseURL");
    const view = await fixture.browser().request<SessionView>("/api/sessions", { projectId: created.project.projectId });
    expect(view.session.workspaceRoot).toBe(created.project.workspaceRoot);
    expect(view.session.projectId).toBe(created.project.projectId);
    expect(view.state.messages).toHaveLength(0);
  } finally { await fixture.dispose(); }
});

test("deleting a project unregisters it across restarts and keeps files and conversation history recoverable", async () => {
  const fixture = await serverFixture();
  try {
    const initial = await fixture.connect();
    const projectId = initial.session.projectId;
    const sessionPath = `/api/sessions/${initial.session.id}`;
    const file = join(fixture.config.workspaceRoot, "keep.txt");
    await writeFile(file, "keep this file");
    await fixture.client().request(`${sessionPath}/requests`, { input: "saved before removing workspace", requestId: "remove-project" });
    await waitFor(async () => !(await fixture.client().request<SessionView>(sessionPath)).requestId);
    const other = join(fixture.root, "other");
    await mkdir(other);
    await fixture.browser().request("/api/projects", { name: "Other", workspaceRoot: other });
    const response = await fetch(`${fixture.server.origin}${sessionPath}/events`, { proxy: false });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing session stream");
    await reader.read();
    const remove = (origin = fixture.server.origin) => fetch(`${fixture.server.origin}/api/projects/${projectId}`, {
      method: "DELETE", headers: { Origin: origin }, proxy: false,
    });
    expect((await remove("https://other.invalid")).status).toBe(403);
    expect((await remove()).status).toBe(200);
    while (!(await reader.read()).done) { /* Removal closes the live stream. */ }
    expect((await remove()).status).toBe(200);
    expect((await fixture.browser().request<{ projects: { projectId: string }[] }>("/api/projects")).projects.map(project => project.projectId)).not.toContain(projectId);
    expect((await fixture.browser().request<{ sessions: SessionInfo[] }>("/api/sessions")).sessions).toHaveLength(0);
    expect((await fixture.browser().request<{ results: unknown[] }>("/api/sessions/search?q=saved")).results).toHaveLength(0);
    await expect(fixture.browser().request(sessionPath)).rejects.toMatchObject({ status: 404 });
    await expect(fixture.browser().request("/api/sessions", { projectId })).rejects.toMatchObject({ status: 404 });
    await fixture.restart();
    expect((await fixture.browser().request<{ projects: unknown[] }>("/api/projects")).projects).toHaveLength(1);
    expect(await readFile(file, "utf8")).toBe("keep this file");
    const restored = await fixture.browser().request<{ project: { projectId: string } }>("/api/projects", { name: "Restored", workspaceRoot: fixture.config.workspaceRoot });
    expect(restored.project.projectId).toBe(projectId);
    const view = await fixture.browser().request<SessionView>(sessionPath);
    expect(view.state.messages.some(message => message.text === "saved before removing workspace")).toBe(true);
  } finally { await fixture.dispose(); }
});

test("project deletion rejects running work without removing the project", async () => {
  const model = controlledStream();
  const fixture = await serverFixture(() => model.response);
  try {
    const session = await fixture.connect();
    await fixture.client().request(`/api/sessions/${session.session.id}/requests`, { input: "running", requestId: "project-busy" });
    await waitFor(() => fixture.calls.length === 1);
    const response = await fetch(`${fixture.server.origin}/api/projects/${session.session.projectId}`, {
      method: "DELETE", headers: { Origin: fixture.server.origin }, proxy: false,
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "PROJECT_BUSY" });
    expect((await fixture.browser().request<{ projects: unknown[] }>("/api/projects")).projects).toHaveLength(1);
    model.text("done"); model.end();
    await waitFor(async () => !(await fixture.client().request<SessionView>(`/api/sessions/${session.session.id}`)).requestId);
  } finally { model.end(); await fixture.dispose(); }
});

test("project removal locks session creation and mutations while runtimes close", async () => {
  let release!: () => void;
  let closing = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fixture = await serverFixture(undefined, undefined, chat => ({ ...chat, close: async () => { closing = true; await gate; await chat.close(); } }));
  try {
    const session = await fixture.connect();
    const deletion = fetch(`${fixture.server.origin}/api/projects/${session.session.projectId}`, {
      method: "DELETE", headers: { Origin: fixture.server.origin }, proxy: false,
    });
    await waitFor(() => closing);
    await expect(fixture.browser().request("/api/sessions", { projectId: session.session.projectId })).rejects.toMatchObject({ status: 409, code: "PROJECT_BUSY" });
    await expect(fixture.browser().request(`/api/sessions/${session.session.id}/requests`, { input: "too late", requestId: "late" })).rejects.toMatchObject({ status: 409 });
    release();
    expect((await deletion).status).toBe(200);
  } finally { release(); await fixture.dispose(); }
});

test("project registration rejects missing folders, files and invalid names without changing the registry", async () => {
  const fixture = await serverFixture();
  try {
    await fixture.connect();
    const file = join(fixture.root, "not-a-folder.txt");
    await writeFile(file, "test");
    for (const body of [
      { name: "Test", workspaceRoot: join(fixture.root, "missing") },
      { name: "Test", workspaceRoot: file },
      { name: "Test", workspaceRoot: "relative/path" },
      { name: " ", workspaceRoot: fixture.root },
      { name: "x".repeat(101), workspaceRoot: fixture.root },
    ]) await expect(fixture.browser().request("/api/projects", body)).rejects.toMatchObject({ status: 400 });
    expect((await fixture.browser().request<{ projects: unknown[] }>("/api/projects")).projects).toHaveLength(1);
  } finally { await fixture.dispose(); }
});

test("the first project uses global model settings without requiring a CLI session", async () => {
  const fixture = await serverFixture();
  const previous = { ALPHACODE_HOME: process.env.ALPHACODE_HOME, ADK_MODEL: process.env.ADK_MODEL, ADK_AUTH: process.env.ADK_AUTH };
  try {
    process.env.ALPHACODE_HOME = fixture.config.configDirectory;
    process.env.ADK_MODEL = "offline-model";
    process.env.ADK_AUTH = "none";
    const created = await fixture.browser().request<{ project: { projectId: string } }>("/api/projects", { name: "First", workspaceRoot: fixture.config.workspaceRoot });
    expect(fixture.creations).toBe(0);
    const view = await fixture.browser().request<SessionView>("/api/sessions", { projectId: created.project.projectId });
    expect(view.modelId).toBe("offline-model");
    expect(view.state.permissionMode).toBe("ask");
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await fixture.dispose();
  }
});

test("allows creating projects without a global model and blocks only when starting a session", async () => {
  const previous = { ALPHACODE_HOME: process.env.ALPHACODE_HOME, ADK_MODEL: process.env.ADK_MODEL, ADK_AUTH: process.env.ADK_AUTH };
  const configDir = await mkdtemp(join(tmpdir(), "alphacode-empty-config-"));
  process.env.ALPHACODE_HOME = configDir;
  delete process.env.ADK_MODEL;
  process.env.ADK_AUTH = "none";
  const fixture = await serverFixture();
  try {
    // Creating a project must succeed even when no global model is configured.
    const created = await fixture.browser().request<{ project: { projectId: string; name: string; defaultContext?: unknown } }>(
      "/api/projects",
      { name: "NoModelYet", workspaceRoot: fixture.config.workspaceRoot },
    );
    expect(created.project.name).toBe("NoModelYet");
    expect(created.project.defaultContext).toBeUndefined();
    expect(fixture.creations).toBe(0);

    // Starting a chat on the project without a configured or selected model blocks with MODEL_REQUIRED
    // and leaves no pending creation receipt behind.
    await expect(fixture.browser().request("/api/sessions", {
      projectId: created.project.projectId,
      requestId: "req-no-model",
    })).rejects.toMatchObject({ status: 409, code: "MODEL_REQUIRED" });
    const pending = await fixture.browser().request<{ creations: unknown[] }>("/api/session-creations");
    expect(pending.creations).toHaveLength(0);

    // Default workspace chat without a model also blocks with MODEL_REQUIRED without creating the folder.
    await expect(fixture.browser().request("/api/sessions", {})).rejects.toMatchObject({ status: 409, code: "MODEL_REQUIRED" });
    await expect(stat(join(configDir, "workspace"))).rejects.toMatchObject({ code: "ENOENT" });

    // Sibling Alfi endpoint still reports 409 MODEL_REQUIRED instead of 500 when only model-less projects exist.
    await expect(fixture.browser().request("/api/personal/alfi")).rejects.toMatchObject({ status: 409, code: "MODEL_REQUIRED" });

    // Retrying with an explicit model selected in the composer succeeds using the same requestId.
    const explicitView = await fixture.browser().request<SessionView>("/api/sessions", {
      projectId: created.project.projectId,
      requestId: "req-no-model",
      modelId: "draft-model",
    });
    expect(explicitView.modelId).toBe("draft-model");

    // Once a global default model is configured, starting a session without an override succeeds too.
    await writeFile(join(configDir, "config.yaml"), "model:\n  id: global-model\n");
    const syncedView = await fixture.browser().request<SessionView>("/api/sessions", {
      projectId: created.project.projectId,
    });
    expect(syncedView.modelId).toBe("global-model");
    const projectsRes = await fixture.browser().request<{ projects: Array<{ projectId: string; defaultContext?: { modelId: string } }> }>("/api/projects");
    expect(projectsRes.projects.find(item => item.projectId === created.project.projectId)?.defaultContext?.modelId).toBe("global-model");
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await fixture.dispose();
    await rm(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("unselected chats lazily create one default workspace, persist there and recover after restart", async () => {
  const fixture = await serverFixture();
  const previous = process.env.ALPHACODE_HOME;
  try {
    process.env.ALPHACODE_HOME = fixture.config.configDirectory;
    const selected = await fixture.connect();
    const path = join(fixture.root, "config", "workspace");
    expect((await fixture.browser().request<{ projects: unknown[] }>("/api/projects")).projects).toHaveLength(1);
    await expect(stat(join(fixture.root, "config", "config.yaml"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    const [first, second] = await Promise.all([
      fixture.browser().request<SessionView>("/api/sessions", {}),
      fixture.browser().request<SessionView>("/api/sessions", {}),
    ]);
    expect(first.session.workspaceRoot).toBe(await realpath(path));
    expect(first.session.projectId).not.toBe(selected.session.projectId);
    expect(second.session.projectId).toBe(first.session.projectId);
    expect(second.session.id).not.toBe(first.session.id);
    expect(first.state.permissionMode).toBe("ask");
    expect((await fixture.browser().request<{ projects: unknown[] }>("/api/projects")).projects).toHaveLength(2);
    await fixture.browser().request(`/api/sessions/${first.session.id}/requests`, { input: "default workspace message", requestId: "default-first" });
    await waitFor(async () => (await fixture.browser().request<{ sessions: SessionInfo[] }>("/api/sessions")).sessions.some(item => item.id === first.session.id));
    await waitFor(async () => !(await fixture.browser().request<SessionView>(`/api/sessions/${first.session.id}`)).state.busy);
    await fixture.restart();
    const restored = await fixture.browser().request<SessionView>(`/api/sessions/${first.session.id}`);
    expect(restored.session.workspaceRoot).toBe(first.session.workspaceRoot);
    expect(restored.state.messages.some(message => message.text === "default workspace message")).toBe(true);
    const projects = (await fixture.browser().request<{ projects: { projectId: string; isDefaultWorkspace?: boolean }[] }>("/api/projects")).projects;
    expect(projects.find(project => project.projectId === first.session.projectId)?.isDefaultWorkspace).toBe(true);
    expect(projects.find(project => project.projectId === selected.session.projectId)?.isDefaultWorkspace).toBeUndefined();
    const next = await fixture.browser().request<SessionView>("/api/sessions", {});
    expect(next.session.projectId).toBe(first.session.projectId);
    const explicit = await fixture.browser().request<SessionView>("/api/sessions", { projectId: selected.session.projectId });
    expect(explicit.session.workspaceRoot).toBe(selected.session.workspaceRoot);
    for (const projectId of [null, "", "missing-project"]) {
      await expect(fixture.browser().request("/api/sessions", { projectId })).rejects.toMatchObject({ status: projectId === "missing-project" ? 404 : 400 });
    }
  } finally {
    if (previous === undefined) delete process.env.ALPHACODE_HOME; else process.env.ALPHACODE_HOME = previous;
    await fixture.dispose();
  }
});

test("a fresh installation uses the configured default workspace and global model without a registered project", async () => {
  const fixture = await serverFixture();
  const previous = { ALPHACODE_HOME: process.env.ALPHACODE_HOME, ADK_MODEL: process.env.ADK_MODEL, ADK_AUTH: process.env.ADK_AUTH };
  try {
    const directory = join(fixture.root, "config");
    process.env.ALPHACODE_HOME = directory;
    delete process.env.ADK_MODEL;
    process.env.ADK_AUTH = "none";
    await mkdir(directory);
    await writeFile(join(directory, "config.yaml"), "model: { id: offline-model }\ndefaultWorkspace: drafts/默认工作区\n");
    const view = await fixture.browser().request<SessionView>("/api/sessions", {});
    expect(view.session.workspaceRoot).toBe(await realpath(join(directory, "drafts/默认工作区")));
    expect(view.modelId).toBe("offline-model");
    expect(view.state.permissionMode).toBe("ask");
    const nextPath = join(fixture.root, "custom workspace");
    await writeFile(join(directory, "config.yaml"), `defaultWorkspace: ${JSON.stringify(nextPath)}\n`);
    const next = await fixture.browser().request<SessionView>("/api/sessions", {});
    expect(next.session.workspaceRoot).toBe(await realpath(nextPath));
    expect(view.session.projectId).not.toBe(next.session.projectId);
    const projects = (await fixture.browser().request<{ projects: { projectId: string; isDefaultWorkspace?: boolean }[] }>("/api/projects")).projects;
    expect(projects.find(project => project.projectId === next.session.projectId)?.isDefaultWorkspace).toBe(true);
    expect(projects.find(project => project.projectId === view.session.projectId)?.isDefaultWorkspace).toBeUndefined();
    expect((await fixture.browser().request<SessionView>(`/api/sessions/${view.session.id}`)).session.workspaceRoot).toBe(view.session.workspaceRoot);
    const file = join(fixture.root, "not-a-directory");
    await writeFile(file, "test");
    await writeFile(join(directory, "config.yaml"), `defaultWorkspace: ${JSON.stringify(file)}\n`);
    await expect(fixture.browser().request("/api/sessions", {})).rejects.toMatchObject({ status: 400, code: "DIRECTORY_UNAVAILABLE" });
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await fixture.dispose();
  }
});

test("session management persists renames, syncs subscribers, deletes archives and rejects busy mutations", async () => {
  const model = controlledStream();
  const fixture = await serverFixture((_body, count) => count === 1 ? model.response : textResponse("done"));
  try {
    const initial = await fixture.connect();
    const id = initial.session.id;
    const path = `/api/sessions/${id}`;
    const mutate = (method: string, title?: unknown, origin = fixture.server.origin) => fetch(`${fixture.server.origin}${path}`, {
      method, headers: { Origin: origin, "Content-Type": "application/json" },
      body: title === undefined ? undefined : JSON.stringify({ title }), proxy: false,
    });
    const live = fixture.subscribe(id);
    await fixture.client().request(`${path}/requests`, { input: "first", requestId: "manage-first" });
    await waitFor(() => fixture.calls.length === 1);
    expect((await mutate("DELETE")).status).toBe(409);
    expect((await mutate("PATCH", "Running title")).status).toBe(200);
    await waitFor(() => live.values.some(view => view.state.sessionTitle === "Running title"));
    model.text("done"); model.end();
    await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    expect((await fixture.client().request<SessionView>(path)).session.title).toBe("Running title");
    for (const invalid of ["", " ", "x".repeat(201), "line\nbreak", 42]) expect((await mutate("PATCH", invalid)).status).toBe(400);
    expect((await mutate("PATCH", "No access", "https://other.invalid")).status).toBe(403);
    expect((await mutate("PATCH", "  手动标题 📝  ")).status).toBe(200);
    await waitFor(() => live.values.some(view => view.state.sessionTitle === "手动标题 📝"));
    await live.close();
    await fixture.restart();
    const creations = fixture.creations;
    expect((await mutate("PATCH", "Archive renamed")).status).toBe(200);
    expect(fixture.creations).toBe(creations);
    const results = await fixture.browser().request<{ results: SessionSearchResult[] }>("/api/sessions/search?q=Archive%20renamed");
    expect(results.results[0]?.session.title).toBe("Archive renamed");
    expect((await mutate("DELETE")).status).toBe(200);
    expect((await mutate("DELETE")).status).toBe(200);
    expect(fixture.creations).toBe(creations);
    await fixture.restart();
    const list = await fixture.browser().request<{ sessions: SessionInfo[] }>("/api/sessions");
    expect(list.sessions.some(session => session.id === id)).toBe(false);
    expect((await fetch(`${fixture.server.origin}${path}`, { proxy: false })).status).toBe(404);
    expect((await fixture.browser().request<{ results: SessionSearchResult[] }>("/api/sessions/search?q=first")).results).toHaveLength(0);
  } finally { model.end(); await fixture.dispose(); }
});

test("deleting an open session closes its stream and prevents runtime resurrection", async () => {
  const fixture = await serverFixture();
  try {
    const initial = await fixture.connect();
    const path = `/api/sessions/${initial.session.id}`;
    await fixture.client().request(`${path}/requests`, { input: "delete open session", requestId: "delete-open" });
    await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    const response = await fetch(`${fixture.server.origin}${path}/events`, { proxy: false });
    const reader = response.body!.getReader();
    await reader.read();
    const artifactScope = { namespace: sessionNamespace(await realpath(fixture.config.workspaceRoot)), sessionId: initial.session.id };
    const artifacts = createSqliteArtifactStore(`${fixture.config.databasePath}.artifacts.db`);
    try { await artifacts.put(artifactScope, { content: 'session evidence' }); } finally { artifacts.close(); }
    const removed = await fetch(`${fixture.server.origin}${path}`, { method: "DELETE", headers: { Origin: fixture.server.origin }, proxy: false });
    expect(removed.status).toBe(200);
    const remaining = createSqliteArtifactStore(`${fixture.config.databasePath}.artifacts.db`);
    try {
      expect(await remaining.list(artifactScope)).toHaveLength(0);
      await expect(remaining.put(artifactScope, { content: 'stale write' })).rejects.toMatchObject({ code: 'ARTIFACT_SCOPE_DELETED' });
    } finally { remaining.close(); }
    while (!(await reader.read()).done) { /* Drain closing snapshots. */ }
    expect((await fetch(`${fixture.server.origin}${path}`, { proxy: false })).status).toBe(404);
  } finally { await fixture.dispose(); }
});

test("global search finds persisted message contents across projects without resuming runtimes", async () => {
  const fixture = await serverFixture(() => textResponse(`${"前文 ".repeat(100)}全文检索 a+b ${"后文 ".repeat(100)}`));
  try {
    const first = await fixture.connect();
    const otherWorkspace = join(fixture.root, "search-project");
    await mkdir(otherWorkspace);
    const second = await fixture.connect({ ...fixture.config, workspaceRoot: otherWorkspace });
    for (const view of [first, second]) {
      const path = `/api/sessions/${view.session.id}`;
      await fixture.client().request(`${path}/requests`, { input: "保存一条普通消息", requestId: "search-message" });
      await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    }
    const search = (query: string) => fixture.browser().request<{ results: SessionSearchResult[] }>(`/api/sessions/search?q=${encodeURIComponent(query)}`);
    const live = await search("全文检索");
    expect(live.results).toHaveLength(2);
    expect(live.results.every(result => result.matchCount === 1)).toBe(true);
    expect((await search("保存一条普通消息")).results.every(result => result.matchCount === 1)).toBe(true);
    await fixture.restart();
    const creations = fixture.creations;
    const found = await search("全文检索");
    expect(found.results).toHaveLength(2);
    expect(found.results.every(result => result.matchCount === 1 && result.snippets[0]?.text.includes("全文检索"))).toBe(true);
    expect(found.results[0]?.snippets[0]?.text.length).toBeLessThan(220);
    expect((await search("A+B")).results).toHaveLength(2);
    expect((await search("search-project")).results.map(result => result.session.id)).toEqual([second.session.id]);
    expect((await search("保存一条普通消息")).results).toHaveLength(2);
    expect((await search("does-not-exist")).results).toHaveLength(0);
    expect((await search("   ")).results).toHaveLength(0);
    await expect(search("x".repeat(501))).rejects.toMatchObject({ code: "INVALID_QUERY" });
    expect(fixture.creations).toBe(creations);
    expect(fixture.calls).toHaveLength(2);
  } finally { await fixture.dispose(); }
});

test("search includes omitted tool output and old turns both live and after restart", async () => {
  const fixture = await serverFixture((_body, count) => count === 1
    ? toolResponse("read_file", { path: "search-fixture.txt" }) : textResponse("读取完成"));
  try {
    const lines = Array.from({ length: 20 }, (_, index) => index === 10 ? "middle-output-needle" : `line ${index}`);
    lines[0] = `${"x".repeat(300)}long-line-needle`;
    await writeFile(join(fixture.config.workspaceRoot, "search-fixture.txt"), lines.join("\n"));
    const view = await fixture.connect({ ...fixture.config, permissionMode: "full" });
    const path = `/api/sessions/${view.session.id}`;
    await fixture.client().request(`${path}/requests`, { input: "读取文件", requestId: "tool-search" });
    await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    const current = await fixture.client().request<SessionView>(path);
    expect(current.state.messages.find(message => message.tool)?.tool?.output).not.toContain("middle-output-needle");
    const assertFound = async () => {
      for (const needle of ["middle-output-needle", "long-line-needle"]) {
        const response = await fixture.browser().request<{ results: SessionSearchResult[] }>(`/api/sessions/search?q=${needle}`);
        expect(response.results).toHaveLength(1);
        expect(response.results[0]?.matchCount).toBe(1);
        expect(response.results[0]?.snippets[0]?.text).toContain(needle);
      }
    };
    await assertFound();
    await fixture.client().request(`${path}/requests`, { input: "继续对话", requestId: "next-turn" });
    await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    await assertFound();
    await fixture.restart();
    await assertFound();
  } finally { await fixture.dispose(); }
});

test("Web snapshots retain tool steps in each turn during later requests and after a server restart", async () => {
  const nextReply = controlledStream();
  const fixture = await serverFixture((_body, count) => count === 1 || count === 3
    ? toolResponse("read_file", { path: "history.txt" })
    : count === 5 ? nextReply.response : textResponse("文件读取完成"));
  try {
    await writeFile(join(fixture.config.workspaceRoot, "history.txt"), "persisted tool output");
    const initial = await fixture.connect({ ...fixture.config, permissionMode: "full" });
    const id = initial.session.id;
    const path = `/api/sessions/${id}`;
    const web = fixture.subscribe(id);
    for (const turn of [1, 2]) {
      await fixture.client().request(`${path}/requests`, { input: `读取第 ${turn} 轮`, requestId: `history-${turn}` });
      await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    }
    const before = await fixture.browser().request<SessionView>(path);
    expect(before.state.error).toBeUndefined();
    expect(fixture.calls).toHaveLength(4);
    const tools = before.state.messages.filter(message => message.tool);
    expect(tools).toHaveLength(2);
    // Both provider replies deliberately reuse the same call ID in different turns.
    expect(tools[0]?.tool?.callId).toBe(tools[1]?.tool?.callId);
    expect(tools[0]?.id).not.toBe(tools[1]?.id);
    await fixture.client().request(`${path}/requests`, { input: "继续总结", requestId: "history-3" });
    await waitFor(() => fixture.calls.length === 5 && web.values.some(view => view.requestId === "history-3" && view.state.busy));
    const during = web.values.findLast(view => view.requestId === "history-3");
    expect(during?.state.messages.filter(message => message.tool).map(message => message.id)).toEqual(tools.map(message => message.id));
    nextReply.text("总结完成"); nextReply.end();
    await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    await web.close();
    await fixture.restart();
    const restored = await fixture.browser().request<SessionView>(path);
    const restoredTools = restored.state.messages.filter(message => message.tool);
    expect(restoredTools.map(message => message.id)).toEqual(tools.map(message => message.id));
    expect(restoredTools.every(message => message.tool?.status === "succeeded" && message.tool.output === "persisted tool output")).toBe(true);
    const order = restored.state.messages.filter(message => message.role === "user" || message.tool).map(message => message.role);
    expect(order).toEqual(["user", "tool", "user", "tool", "user"]);
    expect(fixture.calls).toHaveLength(5);
  } finally { nextReply.end(); await fixture.dispose(); }
});

test("one runtime streams to CLI and Web; detach does not cancel; duplicate requests do not rerun", async () => {
  const model = controlledStream();
  const fixture = await serverFixture(() => model.response);
  const initial = await fixture.connect();
  const id = initial.session.id;
  const cli = remoteChat(fixture.client(), initial);
  const web = fixture.subscribe(id);
  try {
    const again = await fixture.connect({ ...fixture.config, sessionId: id });
    expect(again.session.id).toBe(id);
    expect(fixture.creations).toBe(1);
    await waitFor(() => cli.state.canSend && web.values.length > 0);
    await cli.send("shared request", "same-request");
    await waitFor(() => fixture.calls.length === 1);
    model.text("live draft");
    await waitFor(() => cli.state.messages.some(message => message.text === "live draft") && web.values.at(-1)?.state.messages.some(message => message.text === "live draft") === true);
    expect(cli.state.activeRunStartedAt).toBeLessThanOrEqual(performance.now());
    expect(web.values.at(-1)?.state.activeRunStartedAt).toBeGreaterThan(Date.now() - 10000);
    await cli.close();
    const duplicate = await fixture.browser().request<RequestReceipt>(`/api/sessions/${id}/requests`, { input: "shared request", requestId: "same-request" });
    expect(duplicate.status).toBe("accepted");
    await expect(fixture.client().request(`/api/sessions/${id}/requests`, { input: "different", requestId: "same-request" })).rejects.toMatchObject({ status: 409, code: "REQUEST_ID_CONFLICT" });
    model.text(" final"); model.end();
    await waitFor(() => web.values.at(-1)?.state.busy === false && web.values.at(-1)?.state.messages.at(-1)?.text === "live draft final");
    expect(fixture.calls).toHaveLength(1);
    await web.close();
    const reconnected = fixture.subscribe(id);
    await waitFor(() => reconnected.values.length > 0);
    expect(reconnected.values[0]?.state.messages.at(-1)?.text).toBe("live draft final");
    await reconnected.close();
    await fixture.restart();
    const restored = await fixture.client().request<SessionView>(`/api/sessions/${id}`);
    expect(restored.state.messages.at(-1)?.text).toBe("live draft final");
    expect((await fixture.client().request<RequestReceipt>(`/api/sessions/${id}/requests`, { input: "shared request", requestId: "same-request" })).status).toBe("settled");
    expect(fixture.calls).toHaveLength(1);
  } finally { model.end(); await cli.close(); await fixture.dispose(); }
});

test("CLI and Web queue messages in FIFO order, deduplicate admission and preserve prior replies", async () => {
  const first = controlledStream(), second = controlledStream();
  const fixture = await serverFixture((_body, count) => count === 1 ? first.response : count === 2 ? second.response : textResponse("third reply"));
  const initial = await fixture.connect();
  const path = `/api/sessions/${initial.session.id}`;
  const cli = remoteChat(fixture.client(), initial);
  try {
    await waitFor(() => cli.state.canSend);
    await cli.send("first input", "first");
    await waitFor(() => fixture.calls.length === 1 && cli.state.canQueue === true);
    const receipts = await Promise.all([fixture.browser(), fixture.client()].map(client =>
      client.request<RequestReceipt>(`${path}/requests`, { input: "second input", requestId: "second" })));
    expect(receipts.map(receipt => receipt.status)).toEqual(["accepted", "accepted"]);
    await cli.send("third input", "third");
    await waitFor(() => cli.state.queuedRequests?.length === 2);
    const snapshot = await fixture.browser().request<SessionView>(path);
    expect(snapshot.requestId).toBe("first");
    expect(snapshot.state.queuedRequests).toEqual([
      { requestId: "second", input: "second input" }, { requestId: "third", input: "third input" },
    ]);
    expect(snapshot.state.messages.filter(message => message.role === "user").map(message => message.text)).toEqual(["first input"]);
    expect(fixture.calls).toHaveLength(1);
    await expect(fixture.client().request(`${path}/requests`, { input: "changed", requestId: "second" }))
      .rejects.toMatchObject({ code: "REQUEST_ID_CONFLICT" });
    // Detaching every current client does not own or discard the queue.
    await cli.close();
    first.text("first reply"); first.end();
    await waitFor(() => fixture.calls.length === 2);
    expect(fixture.calls[1]?.messages.map(message => message.content)).toContain("first reply");
    const running = await fixture.browser().request<SessionView>(path);
    expect(running.requestId).toBe("second");
    expect(running.state.queuedRequests?.map(item => item.requestId)).toEqual(["third"]);
    // A stale queue-remove action must never stop a request that has started.
    await expect(fixture.browser().request(`${path}/cancel`, { requestId: "second", queuedOnly: true }))
      .rejects.toMatchObject({ code: "STALE_REQUEST" });
    second.text("second reply"); second.end();
    await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    const done = await fixture.browser().request<SessionView>(path);
    expect(done.state.messages.map(message => message.text)).toEqual([
      "first input", "first reply", "second input", "second reply", "third input", "third reply",
    ]);
    expect(done.state.queuedRequests).toEqual([]);
    expect(fixture.calls).toHaveLength(3);
    expect((await fixture.client().request<RequestReceipt>(`${path}/requests`, { input: "second input", requestId: "second" })).status).toBe("settled");
  } finally { first.end(); second.end(); await cli.close(); await fixture.dispose(); }
});

test("removing a queued request leaves the current turn and other sessions running; stopping advances the queue", async () => {
  const model = controlledStream();
  const fixture = await serverFixture((_body, count) => count === 1 ? model.response : textResponse("finished"));
  try {
    const initial = await fixture.connect();
    const path = `/api/sessions/${initial.session.id}`;
    await fixture.client().request(`${path}/requests`, { input: "active", requestId: "active" });
    await waitFor(() => fixture.calls.length === 1);
    for (const requestId of ["remove", "keep"]) {
      await fixture.browser().request(`${path}/requests`, { input: requestId, requestId });
    }
    await fixture.browser().request(`${path}/cancel`, { requestId: "remove", queuedOnly: true });
    const view = await fixture.client().request<SessionView>(path);
    expect(view.requestId).toBe("active");
    expect(view.state.busy).toBe(true);
    expect(view.state.queuedRequests?.map(item => item.requestId)).toEqual(["keep"]);
    expect((await fixture.client().request<RequestReceipt>(`${path}/requests`, { input: "remove", requestId: "remove" })).status).toBe("interrupted");
    const other = await fixture.browser().request<SessionView>("/api/sessions", { projectId: initial.session.projectId });
    const otherPath = `/api/sessions/${other.session.id}`;
    await fixture.browser().request(`${otherPath}/requests`, { input: "independent", requestId: "independent" });
    await waitFor(async () => !(await fixture.client().request<SessionView>(otherPath)).requestId);
    expect(fixture.calls).toHaveLength(2);
    await fixture.browser().request(`${path}/cancel`, { requestId: "active" });
    await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    const finished = await fixture.client().request<SessionView>(path);
    expect(finished.state.queuedRequests).toEqual([]);
    expect(finished.state.messages.filter(message => message.role === "user").map(message => message.text)).toEqual(["active", "keep"]);
    expect(fixture.calls).toHaveLength(3);
  } finally { model.end(); await fixture.dispose(); }
});

test("queued messages can be edited and reordered without changing admission identity or current history", async () => {
  const model = controlledStream();
  const fixture = await serverFixture((_body, count) => count === 1 ? model.response : textResponse("reply"));
  try {
    const initial = await fixture.connect();
    const path = `/api/sessions/${initial.session.id}`;
    await fixture.client().request(`${path}/requests`, { input: "active", requestId: "active" });
    await waitFor(() => fixture.calls.length === 1);
    for (const requestId of ["one", "two", "three"]) await fixture.client().request(`${path}/requests`, { input: requestId, requestId });
    const edit = { action: "edit", requestId: "two", input: "edited two", expectedInput: "two" };
    await fixture.browser().request(`${path}/queue`, edit);
    await fixture.browser().request(`${path}/queue`, edit); // Lost acknowledgement retry is idempotent.
    await expect(fixture.client().request(`${path}/queue`, { ...edit, input: "stale edit" })).rejects.toMatchObject({ code: "QUEUE_CONFLICT" });
    await fixture.browser().request(`${path}/queue`, { action: "move", requestId: "three", beforeRequestId: "one" });
    await fixture.browser().request(`${path}/queue`, { action: "move", requestId: "one", beforeRequestId: null });
    const view = await fixture.client().request<SessionView>(path);
    expect(view.state.queuedRequests?.map(item => item.input)).toEqual(["three", "edited two", "one"]);
    expect(view.requestId).toBe("active");
    expect(view.state.messages.filter(message => message.role === "user").map(message => message.text)).toEqual(["active"]);
    expect((await fixture.client().request<RequestReceipt>(`${path}/requests`, { input: "two", requestId: "two" })).status).toBe("accepted");
    model.text("done"); model.end();
    await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    const done = await fixture.client().request<SessionView>(path);
    expect(done.state.messages.filter(message => message.role === "user").map(message => message.text)).toEqual(["active", "three", "edited two", "one"]);
    await expect(fixture.client().request(`${path}/queue`, edit)).rejects.toMatchObject({ code: "STALE_REQUEST" });
    expect(fixture.calls).toHaveLength(4);
  } finally { model.end(); await fixture.dispose(); }
});

test("steering interrupts an open model stream and persists the continued run without replay", async () => {
  const first = controlledStream(), guided = controlledStream();
  const fixture = await serverFixture((_body, count) => count === 1 ? first.response : count === 2 ? guided.response : textResponse("queued reply"));
  try {
    const initial = await fixture.connect();
    const path = `/api/sessions/${initial.session.id}`;
    await fixture.client().request(`${path}/requests`, { input: "original task", requestId: "active" });
    await waitFor(async () => Boolean((await fixture.client().request<SessionView>(path)).state.canSteer));
    first.text("initial preview");
    await waitFor(async () => (await fixture.client().request<SessionView>(path)).state.messages.some(message => message.text === "initial preview"));
    for (const requestId of ["later", "guide"]) await fixture.client().request(`${path}/requests`, { input: requestId, requestId });
    const steering = await fixture.browser().request<SessionView>(`${path}/queue`, { action: "steer", requestId: "guide" });
    expect(steering.state.queuedRequests?.find(item => item.requestId === "guide")?.steering).toBe(true);
    // Never complete the original stream: steering must close it and resume.
    await waitFor(() => fixture.calls.length === 2);
    const during = await fixture.client().request<SessionView>(path);
    expect(during.requestId).toBe("active");
    expect(during.state.busy).toBe(true);
    expect(during.state.error).toBeUndefined();
    expect(during.state.messages.find(message => message.text === "initial preview")?.noteCode).toBe("RESPONSE_STEERED");
    await expect(fixture.client().request(`${path}/queue`, { action: "edit", requestId: "guide", expectedInput: "guide", input: "changed" }))
      .rejects.toMatchObject({ code: "STALE_REQUEST" });
    expect(during.state.queuedRequests?.map(item => item.requestId)).toEqual(["later"]);
    expect(during.state.messages.filter(message => message.role === "user").map(message => message.text)).toEqual(["original task", "guide"]);
    expect(fixture.calls[1]?.messages.at(-1)?.content).toBe("guide");
    expect((await fixture.client().request<RequestReceipt>(`${path}/requests`, { input: "guide", requestId: "guide" })).status).toBe("accepted");
    guided.text("guided result"); guided.end();
    await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    await fixture.restart();
    const restored = await fixture.client().request<SessionView>(path);
    expect(restored.state.messages.map(message => message.text)).toEqual(["original task", "initial preview", "guide", "guided result", "later", "queued reply"]);
    expect(restored.state.messages.find(message => message.text === "initial preview")?.noteCode).toBe("RESPONSE_STEERED");
    expect((await fixture.client().request<RequestReceipt>(`${path}/requests`, { input: "guide", requestId: "guide" })).status).toBe("settled");
    expect(fixture.calls).toHaveLength(3);
  } finally { first.end(); guided.end(); await fixture.dispose(); }
});

test("steering withdraws a pending approval and continues without executing the command", async () => {
  const fixture = await serverFixture((_body, count) => count === 1
    ? toolResponse("run_command", { command: "echo should-not-run" }) : textResponse("updated plan"));
  try {
    const initial = await fixture.connect();
    const path = `/api/sessions/${initial.session.id}`;
    await fixture.client().request(`${path}/requests`, { input: "original", requestId: "active" });
    await waitFor(async () => Boolean((await fixture.client().request<SessionView>(path)).approvalId));
    const approval = await fixture.client().request<SessionView>(path);
    await fixture.client().request(`${path}/requests`, { input: "do not run that command", requestId: "guide" });
    await fixture.client().request(`${path}/queue`, { action: "steer", requestId: "guide" });
    await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    const view = await fixture.client().request<SessionView>(path);
    expect(view.state.lastRunStatus).toBe("completed");
    expect(view.approvalId).toBeUndefined();
    expect(view.state.approval).toBeUndefined();
    expect(view.state.messages.find(message => message.tool)?.tool?.status).toBe("not_executed");
    expect(view.state.messages.at(-1)?.text).toBe("updated plan");
    expect(fixture.calls).toHaveLength(2);
    expect(fixture.calls[1]?.messages.at(-1)?.content).toBe("do not run that command");
    await expect(fixture.client().request(`${path}/approval`, {
      requestId: "active", approvalId: approval.approvalId, allow: true,
    })).rejects.toMatchObject({ code: "STALE_REQUEST" });
  } finally { await fixture.dispose(); }
});

test("a blocked runtime keeps queued messages visible without running them or accepting more", async () => {
  const model = controlledStream();
  let blocked = false;
  const fixture = await serverFixture(() => model.response, 60000, chat => ({
    ...chat,
    get state() { return { ...chat.state, canSend: !blocked && chat.state.canSend }; },
    async send(input, requestId) { await chat.send(input, requestId); blocked = true; },
  }));
  try {
    const initial = await fixture.connect();
    const path = `/api/sessions/${initial.session.id}`;
    await fixture.client().request(`${path}/requests`, { input: "active", requestId: "active" });
    await waitFor(() => fixture.calls.length === 1);
    await fixture.client().request(`${path}/requests`, { input: "waiting", requestId: "waiting" });
    model.text("saved state cannot be confirmed"); model.end();
    await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    const view = await fixture.client().request<SessionView>(path);
    expect(view.state.canQueue).toBe(false);
    expect(view.state.queuedRequests).toEqual([{ requestId: "waiting", input: "waiting" }]);
    expect(fixture.server.canReload()).toBe(false);
    await expect(fixture.client().request(`${path}/requests`, { input: "extra", requestId: "extra" }))
      .rejects.toMatchObject({ code: "SESSION_BUSY" });
    await fixture.client().request(`${path}/cancel`, { requestId: "waiting", queuedOnly: true });
    expect((await fixture.client().request<SessionView>(path)).state.queuedRequests).toEqual([]);
    expect(fixture.calls).toHaveLength(1);
  } finally { model.end(); await fixture.dispose(); }
});

test("server shutdown interrupts queued receipts without executing them after restart", async () => {
  const model = controlledStream();
  const fixture = await serverFixture(() => model.response);
  try {
    const initial = await fixture.connect();
    const path = `/api/sessions/${initial.session.id}`;
    await fixture.client().request(`${path}/requests`, { input: "active", requestId: "active" });
    await waitFor(() => fixture.calls.length === 1);
    await fixture.client().request(`${path}/requests`, { input: "queued", requestId: "queued" });
    await fixture.restart();
    expect((await fixture.client().request<RequestReceipt>(`${path}/requests`, { input: "queued", requestId: "queued" })).status).toBe("interrupted");
    expect((await fixture.client().request<SessionView>(path)).state.queuedRequests).toEqual([]);
    expect(fixture.calls).toHaveLength(1);
  } finally { model.end(); await fixture.dispose(); }
});

test("Web starts a shared conversation and CLI continues it with the same runtime and history", async () => {
  const model = controlledStream();
  const fixture = await serverFixture((_body, count) => count === 1 ? model.response : textResponse("CLI continuation"));
  const registered = await fixture.connect();
  const initial = await fixture.browser().request<SessionView>("/api/sessions", { projectId: registered.session.projectId });
  const cli = remoteChat(fixture.client(), initial);
  const web = fixture.subscribe(initial.session.id);
  try {
    await waitFor(() => cli.state.canSend && web.values.length > 0);
    const receipt = await fixture.browser().request<RequestReceipt>(`/api/sessions/${initial.session.id}/requests`, {
      requestId: "web-first", input: "来自 Web 的中文消息",
    });
    expect(receipt.status).toBe("accepted");
    await waitFor(() => fixture.calls.length === 1 && cli.state.messages.some(message => message.text === "来自 Web 的中文消息"));
    model.text("同步的部分回复");
    await waitFor(() => cli.state.messages.at(-1)?.text === "同步的部分回复" && web.values.at(-1)?.state.messages.at(-1)?.text === "同步的部分回复");
    expect(cli.state.busy).toBe(true);
    model.text("，已完成。"); model.end();
    await waitFor(() => cli.state.canSend && web.values.at(-1)?.state.busy === false);
    await cli.send("continue from CLI", "cli-next");
    await waitFor(() => web.values.at(-1)?.state.messages.at(-1)?.text === "CLI continuation" && !cli.state.busy);
    expect(fixture.creations).toBe(2); // Registered session plus the one created by Web.
    expect(fixture.calls).toHaveLength(2);
    expect(JSON.stringify(fixture.calls[1])).toContain("来自 Web 的中文消息");
    expect(cli.state.messages.map(message => message.text)).toEqual(web.values.at(-1)?.state.messages.map(message => message.text) ?? []);
  } finally { model.end(); await cli.close(); await fixture.dispose(); }
});

test("approval is shared and exactly one client can decide; cancellation is scoped to its request", async () => {
  const fixture = await serverFixture((_body, count) => count === 1 ? toolResponse("run_command", { command: "echo approval-test" }) : textResponse("denied safely"));
  try {
    const initial = await fixture.connect();
    const path = `/api/sessions/${initial.session.id}`;
    const first = fixture.subscribe(initial.session.id);
    const second = fixture.subscribe(initial.session.id);
    await fixture.client().request(`${path}/requests`, { input: "ask", requestId: "approval-request" });
    await waitFor(() => Boolean(first.values.at(-1)?.approvalId) && Boolean(second.values.at(-1)?.approvalId));
    const decision = first.values.at(-1);
    if (!decision) throw new Error("Missing approval snapshot");
    expect(second.values.at(-1)?.approvalId).toBe(decision.approvalId);
    await expect(fixture.client().request(`${path}/permission`, { mode: "full" })).rejects.toMatchObject({ status: 409 });
    await expect(fixture.client().request(`${path}/cancel`, { requestId: "old-request" })).rejects.toMatchObject({ code: "STALE_REQUEST" });
    const answers = await Promise.allSettled([fixture.client(), fixture.browser()].map(client => client.request(`${path}/approval`, {
      requestId: decision.requestId, approvalId: decision.approvalId, allow: false,
    })));
    expect(answers.filter(answer => answer.status === "fulfilled")).toHaveLength(1);
    expect(answers.filter(answer => answer.status === "rejected")).toHaveLength(1);
    await waitFor(() => first.values.at(-1)?.state.busy === false);
    expect(fixture.calls).toHaveLength(2);
    expect(JSON.stringify(fixture.calls[1])).toContain("denied");
    expect((await fixture.client().request<SessionView>(`${path}/permission`, { mode: "auto" })).state.permissionMode).toBe("auto");
    await waitFor(() => second.values.at(-1)?.state.permissionMode === "auto");
  } finally { await fixture.dispose(); }
});

test("CLI and Web drafts are usable but absent from history and disappear after server restart", async () => {
  const fixture = await serverFixture();
  try {
    const cli = await fixture.connect();
    const web = await fixture.browser().request<SessionView>("/api/sessions", { projectId: cli.session.projectId });
    expect(web.session.id).not.toBe(cli.session.id);
    for (const draft of [cli, web]) {
      const path = `/api/sessions/${draft.session.id}`;
      expect((await fixture.browser().request<SessionView>(path)).state.messages).toHaveLength(0);
      expect((await fixture.browser().request<SessionView>(`${path}/permission`, { mode: "auto" })).state.permissionMode).toBe("auto");
    }
    expect((await fixture.client().request<{ sessions: SessionInfo[] }>("/api/sessions")).sessions).toHaveLength(0);
    await fixture.restart();
    expect((await fixture.client().request<{ sessions: SessionInfo[] }>("/api/sessions")).sessions).toHaveLength(0);
    for (const draft of [cli, web]) {
      await expect(fixture.client().request(`/api/sessions/${draft.session.id}`)).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
    }
    expect(fixture.calls).toHaveLength(0);
  } finally { await fixture.dispose(); }
});

test("global session index includes registered projects and persisted histories, with single-flight resume", async () => {
  const fixture = await serverFixture();
  try {
    const first = await fixture.connect();
    const otherWorkspace = join(fixture.root, "other-project");
    await mkdir(otherWorkspace);
    const second = await fixture.connect({ ...fixture.config, workspaceRoot: otherWorkspace });
    for (const session of [first, second]) {
      const path = `/api/sessions/${session.session.id}`;
      await fixture.client().request(`${path}/requests`, { input: "save history", requestId: "first-message" });
      await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    }
    const listed = await fixture.client().request<{ sessions: SessionInfo[] }>("/api/sessions");
    expect(new Set(listed.sessions.map(session => session.workspaceRoot)).size).toBe(2);
    await fixture.restart();
    const resumed = await Promise.all(Array.from({ length: 5 }, () => fixture.client().request<SessionView>(`/api/sessions/${first.session.id}`)));
    expect(new Set(resumed.map(view => view.session.id)).size).toBe(1);
    expect(fixture.creations).toBe(3);
    const saved = await fixture.client().request<{ sessions: SessionInfo[] }>("/api/sessions");
    expect(saved.sessions.map(session => session.id).sort()).toEqual([first.session.id, second.session.id].sort());
    expect(await readFile(join(fixture.paths.directory, "projects.json"), "utf8")).not.toContain(fixture.server.token);
  } finally { await fixture.dispose(); }
});

test("session recency survives reopening history and follows live activity", async () => {
  const fixture = await serverFixture();
  try {
    const first = await fixture.connect();
    const second = await fixture.connect();
    for (const view of [first, second]) {
      const path = `/api/sessions/${view.session.id}`;
      await fixture.client().request(`${path}/requests`, { input: "save history", requestId: "saved-message" });
      await waitFor(async () => {
        const current = await fixture.client().request<SessionView>(path);
        return !current.requestId && current.state.titleStatus !== "pending";
      });
    }
    await fixture.restart();
    const list = async () => (await fixture.browser().request<{ sessions: SessionInfo[] }>("/api/sessions")).sessions;
    const saved = await list();
    expect(saved.map(session => session.id)).toEqual([second.session.id, first.session.id]);
    const path = `/api/sessions/${first.session.id}`;
    const reopened = await fixture.browser().request<SessionView>(path);
    expect(saved[1]?.updatedAt).toBe(reopened.session.updatedAt);
    const stream = fixture.subscribe(first.session.id);
    await waitFor(() => stream.values.length > 0);
    expect(stream.values[0]?.session.updatedAt).toBe(reopened.session.updatedAt);
    expect(await list()).toEqual(saved);

    // Local commands update the live conversation without changing its archive.
    await fixture.browser().request(`${path}/requests`, { input: "/skills", requestId: "live-activity" });
    await waitFor(async () => !(await fixture.browser().request<SessionView>(path)).requestId);
    const updated = await list();
    expect(updated.map(session => session.id)).toEqual([first.session.id, second.session.id]);
    expect(Date.parse(updated[0]?.updatedAt ?? "")).toBeGreaterThan(Date.parse(saved[0]?.updatedAt ?? ""));
    await stream.close();
  } finally { await fixture.dispose(); }
});

test("Web is lazy and opens a reusable session URL without browser authentication", async () => {
  const fixture = await serverFixture();
  try {
    const session = await fixture.connect();
    const origin = fixture.server.origin;
    expect((await fetch(origin)).status).toBe(404);
    expect((await fetch(`${origin}/api/sessions`)).status).toBe(200);
    const launch = await fixture.client().request<{ url: string }>("/api/web", { sessionId: session.session.id });
    expect(fixture.webBuilds).toBe(1);
    expect(launch.url).toBe(`${origin}/?session=${encodeURIComponent(session.session.id)}`);
    expect(new URL(launch.url).hash).toBe("");
    expect(launch.url).not.toContain(fixture.server.token);
    const page = await fetch(launch.url);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("set-cookie")).toBeNull();
    expect((await fetch(launch.url)).status).toBe(200);
    const browser = fixture.browser();
    expect((await browser.request<SessionView>(`/api/sessions/${session.session.id}`)).session.id).toBe(session.session.id);
    expect((await browser.request<SessionView>(`/api/sessions/${session.session.id}/permission`, { mode: "auto" })).state.permissionMode).toBe("auto");
    await expect(browser.request("/api/browser")).rejects.toMatchObject({ status: 404 });
    await expect(browser.request("/api/browser/exchange", { code: "removed" })).rejects.toMatchObject({ status: 404 });
    expect(await fixture.client().request("/api/web", { sessionId: session.session.id })).toEqual(launch);
    expect(fixture.webBuilds).toBe(1);
  } finally { await fixture.dispose(); }
});

test("local API retains Host, Origin, JSON, cross-site and native-only boundaries", async () => {
  const fixture = await serverFixture();
  try {
    const session = await fixture.connect();
    const origin = fixture.server.origin;
    const path = `/api/sessions/${session.session.id}/permission`;
    for (const source of [undefined, "null", "https://attacker.invalid", "http://127.0.0.1:1", `${origin}.attacker.invalid`]) {
      const headers = new Headers({ "Content-Type": "application/json" });
      if (source !== undefined) headers.set("Origin", source);
      const response = await fetch(`${origin}${path}`, { method: "POST", headers, body: JSON.stringify({ mode: "full" }) });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ code: "INVALID_ORIGIN" });
    }
    const blocked: Record<string, string>[] = [
      { Origin: "https://attacker.invalid" },
      { "Sec-Fetch-Site": "cross-site" },
      { Origin: origin, "Sec-Fetch-Site": "cross-site" },
      { Authorization: `Bearer ${fixture.server.token}`, Origin: "https://attacker.invalid" },
    ];
    for (const headers of blocked) expect((await fetch(`${origin}/api/sessions`, { headers })).status).toBe(403);
    const invalidHost = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(`${origin}/api/info`, { headers: { Host: "attacker.invalid" } }, response => {
        response.resume(); resolve(response.statusCode);
      });
      request.once("error", reject); request.end();
    });
    expect(invalidHost).toBe(403);
    const preflight = await fetch(`${origin}${path}`, { method: "OPTIONS", headers: {
      Origin: "https://attacker.invalid", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type",
    } });
    expect(preflight.status).toBe(403);
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
    for (const contentType of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=test"]) {
      const response = await fetch(`${origin}${path}`, { method: "POST", headers: { Origin: origin, "Content-Type": contentType }, body: JSON.stringify({ mode: "full" }) });
      expect(response.status).toBe(415);
      expect(await response.json()).toEqual({ code: "JSON_REQUIRED" });
    }
    const browser = fixture.browser();
    await expect(browser.request("/api/connect", { config: fixture.config })).rejects.toMatchObject({ status: 401, code: "NATIVE_CLIENT_REQUIRED" });
    await expect(browser.request("/api/web", { sessionId: session.session.id })).rejects.toMatchObject({ status: 401, code: "NATIVE_CLIENT_REQUIRED" });
    expect(fixture.webBuilds).toBe(0);
    expect((await browser.request<SessionView>(`/api/sessions/${session.session.id}`)).state.permissionMode).toBe("ask");
    const changed = await browser.request<SessionView>(path, { mode: "auto" });
    expect(changed.state.permissionMode).toBe("auto");
    expect((await fixture.client().request<SessionView>(path, { mode: "ask" })).state.permissionMode).toBe("ask");
  } finally { await fixture.dispose(); }
});

test("native RPC and SSE bypass proxy environment variables without forwarding credentials", async () => {
  const fixture = await serverFixture();
  let intercepted = 0;
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { intercepted++; return new Response("unexpected proxy", { status: 502 }); } });
  const names = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
  const previous = names.map(name => process.env[name]);
  const abort = new AbortController();
  try {
    const initial = await fixture.connect();
    for (const name of names) process.env[name] = name.toLowerCase() === "no_proxy" ? "" : `http://127.0.0.1:${proxy.port}`;
    const client = createNativeClient(fixture.server);
    expect((await client.request<{ instanceId: string }>("/api/info")).instanceId).toBe(fixture.server.instanceId);
    let snapshot: SessionView | undefined;
    const subscribed = client.subscribe<SessionView>(`/api/sessions/${initial.session.id}/events`, view => { snapshot = view; }, abort.signal);
    await waitFor(() => Boolean(snapshot));
    abort.abort(); await subscribed;
    expect(intercepted).toBe(0);
    expect(() => createNativeClient({ origin: "https://external.invalid", token: "private" })).toThrow("INVALID_LOCAL_ORIGIN");
  } finally {
    abort.abort();
    names.forEach((name, index) => { const value = previous[index]; if (value === undefined) delete process.env[name]; else process.env[name] = value; });
    await proxy.stop(true); await fixture.dispose();
  }
});

test("/web keeps an empty CLI draft unpersisted until its first Web message", async () => {
  const fixture = await serverFixture();
  const initial = await fixture.connect();
  let opened = "";
  const cli = remoteChat(fixture.client(), initial, async url => { opened = url; });
  try {
    await waitFor(() => cli.state.canSend);
    await cli.send("/web");
    await cli.send("/web");
    expect(opened).toBe(`${fixture.server.origin}/?session=${encodeURIComponent(initial.session.id)}`);
    expect(fixture.creations).toBe(1);
    expect(fixture.calls).toHaveLength(0);
    expect(cli.state.messages).toHaveLength(0);
    expect((await fixture.browser().request<{ sessions: SessionInfo[] }>("/api/sessions")).sessions).toHaveLength(0);

    const path = `/api/sessions/${initial.session.id}`;
    await fixture.browser().request(`${path}/requests`, { input: "first Web message", requestId: "first-web-message" });
    await waitFor(async () => !(await fixture.browser().request<SessionView>(path)).requestId);
    expect((await fixture.browser().request<{ sessions: SessionInfo[] }>("/api/sessions")).sessions.map(session => session.id)).toEqual([initial.session.id]);
    await waitFor(() => cli.state.messages.some(message => message.text === "first Web message"));
    expect(fixture.creations).toBe(1);
  } finally { await cli.close(); await fixture.dispose(); }
});

test("/web opens the current busy session without creating or prompting another agent", async () => {
  const model = controlledStream();
  const fixture = await serverFixture(() => model.response);
  const initial = await fixture.connect();
  let opened = "";
  const cli = remoteChat(fixture.client(), initial, async url => { opened = url; });
  try {
    await waitFor(() => cli.state.canSend);
    await cli.send("keep running", "web-request");
    await waitFor(() => cli.state.busy && fixture.calls.length === 1);
    await cli.send("/web");
    expect(opened).toBe(`${fixture.server.origin}/?session=${encodeURIComponent(initial.session.id)}`);
    expect(cli.sessionId).toBe(initial.session.id);
    expect(fixture.creations).toBe(1);
    expect(cli.state.messages.filter(message => message.role === "user")).toHaveLength(1);
    cli.cancel();
    await waitFor(() => !cli.state.busy);
    expect(cli.state.status).toBe("Stopped");
  } finally { model.end(); await cli.close(); await fixture.dispose(); }
});

test("failed browser opening shows a reusable session link without an authorization deadline", async () => {
  const fixture = await serverFixture();
  const initial = await fixture.connect();
  const cli = remoteChat(fixture.client(), initial, async () => { throw new Error("NO_BROWSER"); });
  try {
    await waitFor(() => cli.state.canSend);
    await cli.send("/web");
    expect(cli.state.error).toBe(`Open this URL in your browser: ${fixture.server.origin}/?session=${encodeURIComponent(initial.session.id)}`);
    expect(fixture.calls).toHaveLength(0);
  } finally { await cli.close(); await fixture.dispose(); }
});

test("browser launcher rejects remote URLs and shell metacharacters", async () => {
  for (const url of ["https://attacker.invalid/?session=test", "http://127.0.0.1:1234/?session=test'", "http://127.0.0.1:1234/?session=test;calc", "http://127.0.0.1:1234/?session=test\n", "http://127.0.0.1:1234/#code=old"]) {
    await expect(openBrowser(url)).rejects.toThrow("INVALID_WEB_URL");
  }
});

test("an admitted but unconfirmed request after restart is not automatically executed again", async () => {
  const fixture = await serverFixture();
  try {
    const initial = await fixture.connect();
    const path = `/api/sessions/${initial.session.id}`;
    await fixture.client().request(`${path}/requests`, { input: "saved history", requestId: "saved-request" });
    await waitFor(async () => !(await fixture.client().request<SessionView>(path)).requestId);
    fixture.calls.length = 0;
    const requestId = "crash-after-admission";
    const input = "never repeat unknown side effects";
    const file = join(fixture.paths.directory, "requests", `${digest(`${initial.session.id}:${requestId}`)}.json`);
    await writeJson(file, { requestId, hash: digest(input), status: "accepted", instanceId: fixture.server.instanceId });
    await fixture.restart();
    const receipt = await fixture.client().request<RequestReceipt>(`/api/sessions/${initial.session.id}/requests`, { requestId, input });
    expect(receipt.status).toBe("interrupted");
    expect(fixture.calls).toHaveLength(0);
    expect((await fixture.client().request<SessionView>(`/api/sessions/${initial.session.id}`)).state.messages.map(message => message.text)).toEqual(["saved history", "hello"]);
  } finally { await fixture.dispose(); }
});

test("idle server keeps a disconnected running task alive, then exits once saved", async () => {
  const model = controlledStream();
  const fixture = await serverFixture(() => model.response, 100);
  try {
    const initial = await fixture.connect();
    await fixture.client().request(`/api/sessions/${initial.session.id}/requests`, { input: "finish without clients", requestId: "detached-request" });
    await waitFor(() => fixture.calls.length === 1);
    await Bun.sleep(350);
    expect((await fixture.client().request<SessionView>(`/api/sessions/${initial.session.id}`)).state.busy).toBe(true);
    model.text("saved"); model.end();
    await Bun.sleep(700);
    await expect(fixture.client().request("/api/info", undefined, AbortSignal.timeout(100))).rejects.toBeDefined();
  } finally { model.end(); await fixture.dispose(); }
});

test("/api/connect validates and applies per-session maxModelCalls without persisting it to project config", async () => {
  const fixture = await serverFixture((_body, index) => index === 1
    ? toolResponse("read_file", { path: "hello.txt" })
    : textResponse("second model call completed"));
  try {
    await writeFile(join(fixture.config.workspaceRoot, "hello.txt"), "hi");
    for (const invalid of [0, -1, 1.5, 1001]) {
      await expect(fixture.client().request("/api/connect", {
        config: { ...fixture.config, maxModelCalls: invalid },
      })).rejects.toMatchObject({ status: 400, code: "INVALID_CONFIG" });
    }

    const capped = await fixture.client().request<SessionView>("/api/connect", {
      config: { ...fixture.config, maxModelCalls: 1 },
    });
    await fixture.client().request(`/api/sessions/${capped.session.id}/requests`, {
      input: "read hello.txt and reply",
      requestId: "capped-turn",
    });
    await waitFor(async () => !(await fixture.client().request<SessionView>(`/api/sessions/${capped.session.id}`)).requestId);
    const cappedFinal = await fixture.client().request<SessionView>(`/api/sessions/${capped.session.id}`);
    expect(cappedFinal.state.lastRunStatus).toBe("limited");
    expect(fixture.calls).toHaveLength(1);

    // Persisted project config must not retain one-off maxModelCalls override.
    const projectsJson = JSON.parse(await readFile(join(fixture.paths.directory, "projects.json"), "utf8")) as Record<string, { maxModelCalls?: number }>;
    expect(projectsJson[capped.session.projectId]?.maxModelCalls).toBeUndefined();

    // A normal session created on the same project completes multi-step turns cleanly.
    fixture.calls.length = 0;
    const normal = await fixture.client().request<SessionView>("/api/sessions", { projectId: capped.session.projectId });
    await fixture.client().request(`/api/sessions/${normal.session.id}/requests`, {
      input: "read hello.txt and reply",
      requestId: "normal-turn",
    });
    await waitFor(async () => !(await fixture.client().request<SessionView>(`/api/sessions/${normal.session.id}`)).requestId);
    const normalFinal = await fixture.client().request<SessionView>(`/api/sessions/${normal.session.id}`);
    expect(normalFinal.state.lastRunStatus).toBe("completed");
    expect(fixture.calls.length).toBeGreaterThanOrEqual(2);
  } finally { await fixture.dispose(); }
});

test("POST /api/sessions/:id/requests returns an advanced SessionView with the admitted message immediately", async () => {
  const model = controlledStream();
  const fixture = await serverFixture(() => model.response);
  try {
    const initial = await fixture.connect();
    const path = `/api/sessions/${initial.session.id}`;
    const first = await fixture.client().request<RequestReceipt>(`${path}/requests`, {
      requestId: "immediate-turn",
      input: "instant user message",
    });
    expect(first.status).toBe("accepted");
    const firstView = first.view;
    if (!firstView) throw new Error("Expected view in 202 receipt");
    expect(firstView.sequence).toBeGreaterThan(initial.sequence);
    expect(firstView.requestId).toBe("immediate-turn");
    expect(firstView.state.busy).toBe(true);
    expect(firstView.state.messages.some(m => m.role === "user" && m.text === "instant user message")).toBe(true);

    const second = await fixture.client().request<RequestReceipt>(`${path}/requests`, {
      requestId: "queued-turn",
      input: "instant queued message",
    });
    expect(second.status).toBe("accepted");
    const secondView = second.view;
    if (!secondView) throw new Error("Expected view in queued 202 receipt");
    expect(secondView.sequence).toBeGreaterThan(firstView.sequence);
    expect(secondView.state.queuedRequests?.map(q => q.requestId)).toEqual(["queued-turn"]);

    model.text("done");
    model.end();
    await waitFor(async () => !(await fixture.client().request<SessionView>(path)).state.busy);
  } finally { model.end(); await fixture.dispose(); }
});
