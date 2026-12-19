import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build as buildElectron } from "vite-plugin-electron";
import {
  DEFAULT_APP_PORT,
  DEFAULT_WEB_PORT,
  desktopEntryViteConfig,
  developmentServerOrigin,
  findAvailablePort,
  parseDevelopmentOptions,
} from "../scripts/dev";
import { developmentAPI } from "../scripts/dev-api";

test("the development bridge forwards JSON and SSE, rejects cross-site requests, and cancels streams", async () => {
  let origin = "";
  const requests: Request[] = [];
  let cancelled = false;
  const middleware = developmentAPI({ async forward(request) {
    requests.push(request);
    if (new URL(request.url).pathname === "/api/events") {
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('data: {"ready":true}\n\n')); },
        cancel() { cancelled = true; },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ body: await request.json(), authorization: request.headers.get("authorization") });
  } }, () => origin);
  const server = createServer((request, response) => { void middleware(request, response, () => response.writeHead(404).end()); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test address");
  origin = `http://127.0.0.1:${address.port}`;
  try {
    const post = await fetch(`${origin}/api/sessions`, { proxy: false, method: "POST",
      headers: { origin, "content-type": "application/json", authorization: "Bearer renderer-controlled" }, body: '{"projectId":"one"}' });
    expect(await post.json()).toEqual({ body: { projectId: "one" }, authorization: null });
    const rejected: Record<string, string>[] = [{ origin: "https://evil.test" }, { "sec-fetch-site": "cross-site" }, { host: "evil.test" }];
    for (const headers of rejected) {
      expect((await fetch(`${origin}/api/sessions`, { proxy: false, method: "POST", headers })).status).toBe(403);
    }
    expect(requests).toHaveLength(1);
    const abort = new AbortController();
    const events = await fetch(`${origin}/api/events`, { proxy: false, signal: abort.signal });
    expect(events.headers.get("content-type")).toBe("text/event-stream");
    const reader = events.body?.getReader();
    expect(new TextDecoder().decode((await reader?.read())?.value)).toContain('data: {"ready":true}');
    abort.abort();
    await reader?.cancel().catch(() => { /* Abort already closed the reader. */ });
    for (let i = 0; i < 100 && !cancelled; i++) await Bun.sleep(10);
    expect(cancelled).toBe(true);
    expect(requests[1]?.signal.aborted).toBe(true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("development Electron entries build as self-contained .cjs files without shared .js chunks", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "alphacode-app-dev-build-"));
  try {
    await buildElectron({ vite: desktopEntryViteConfig("preload", outDir) });
    await buildElectron({ vite: desktopEntryViteConfig("main", outDir) });
    const entries = (await readdir(outDir)).sort();
    expect(entries).toEqual(["main.cjs", "preload.cjs"]);
    for (const file of entries) {
      const code = await readFile(join(outDir, file), "utf8");
      expect(code).not.toMatch(/\brequire\(\s*["']\.\.?\//);
    }
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("development options separate desktop and web default ports and allow auto-fallback for desktop", () => {
  const desktop = parseDevelopmentOptions([]);
  expect(desktop.browserOnly).toBe(false);
  expect(desktop.port).toBe(DEFAULT_APP_PORT);
  expect(desktop.port).not.toBe(DEFAULT_WEB_PORT);
  expect(desktop.explicitPort).toBe(false);
  expect(desktop.strictPort).toBe(false);
  expect(desktop.electronArgs).toEqual([]);

  const web = parseDevelopmentOptions(["--web"]);
  expect(web.browserOnly).toBe(true);
  expect(web.port).toBe(DEFAULT_WEB_PORT);
  expect(web.explicitPort).toBe(false);
  expect(web.strictPort).toBe(true);

  const explicitSplit = parseDevelopmentOptions(["--database", "sessions.db", "--port", "5200"]);
  expect(explicitSplit.port).toBe(5200);
  expect(explicitSplit.explicitPort).toBe(true);
  expect(explicitSplit.strictPort).toBe(true);
  expect(explicitSplit.database).toBe(resolve("sessions.db"));
  expect(explicitSplit.electronArgs).toEqual(["--database", resolve("sessions.db")]);

  const explicitEquals = parseDevelopmentOptions(["--port=5201", "--database", "sessions.db"]);
  expect(explicitEquals.port).toBe(5201);
  expect(explicitEquals.explicitPort).toBe(true);
  expect(explicitEquals.strictPort).toBe(true);
  expect(explicitEquals.electronArgs).toEqual(["--database", resolve("sessions.db")]);

  for (const invalid of [["--port"], ["--port="], ["--port", "abc"], ["--port", "0"], ["--port", "65536"], ["--port=1e3"]]) {
    expect(() => parseDevelopmentOptions(invalid)).toThrow("INVALID_DEVELOPMENT_PORT");
  }
});

test("findAvailablePort skips occupied loopback ports and falls back to an ephemeral port if exhausted", async () => {
  const blocker = createNetServer();
  await new Promise<void>(done => blocker.listen(0, "127.0.0.1", done));
  const address = blocker.address();
  if (!address || typeof address === "string") throw new Error("Missing blocker address");
  try {
    const selected = await findAvailablePort(address.port, "127.0.0.1", 20);
    expect(selected).not.toBe(address.port);
    expect(selected).toBeGreaterThan(0);
    expect(selected).toBeLessThanOrEqual(65535);
  } finally {
    await new Promise<void>(done => blocker.close(() => done()));
  }

  expect(await findAvailablePort(15173, "127.0.0.1", 3, async () => false)).toBe(0);
});

test("developmentServerOrigin derives the bound 127.0.0.1 origin from the listening socket", () => {
  expect(developmentServerOrigin({
    httpServer: { address: () => ({ address: "127.0.0.1", family: "IPv4", port: 15174 }) } as never,
    resolvedUrls: null,
  })).toBe("http://127.0.0.1:15174");

  expect(developmentServerOrigin({
    httpServer: null,
    resolvedUrls: { local: ["http://127.0.0.1:15175/"], network: [] },
  })).toBe("http://127.0.0.1:15175");

  expect(() => developmentServerOrigin({ httpServer: null, resolvedUrls: null })).toThrow("DEVELOPMENT_SERVER_NOT_READY");
});
