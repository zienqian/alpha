import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryArtifactStore } from "@alpha/adk-artifact";
import type { ToolContext } from "@alpha/adk/core";
import type { CodingAction, CodingContext } from "@alpha/coding-agent";
import { buildHtmlPreviewDocument, createEphemeralHtmlPreviewStore, HTML_PREVIEW_EMBED_CSP } from "../src/server/html-preview";
import { findSystemChromiumExecutable, renderHtmlHeadless } from "../src/server/html-preview-renderer";
import { documentResponse } from "../src/server/document-response";
import { startServer } from "../src/server/server";
import { serverPaths } from "../src/server/storage";
import { createApplication } from "../src/application";
import type { AppConfig } from "../src/config";
import { createHtmlPreviewTools, inlineLocalHtmlImages } from "../src/runtime/html-preview-tools";
import { evaluatePermissionPolicy } from "../src/runtime/permission-policy";
import { completeToolRecord, createToolRecord } from "../src/runtime/tool-records";

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

test("buildHtmlPreviewDocument wraps fragments and full documents with theme tokens and resize bridge", () => {
  const fragment = buildHtmlPreviewDocument("<div class='card'>Hello</div><script>console.log(1)</script>", {
    theme: "dark",
    frameId: "frame_123!@#",
  });
  expect(fragment).toContain('class="dark"');
  expect(fragment).toContain("alphacode-preview-base");
  expect(fragment).toContain("alphacode-preview-bridge");
  expect(fragment).toContain('"frame_123"');
  expect(fragment).toContain("<div class='card'>Hello</div>");

  const fullDoc = buildHtmlPreviewDocument("<!doctype html><html><head><title>Demo</title></head><body><p>Hi</p></body></html>", {
    theme: "light",
    frameId: "abc",
  });
  expect(fullDoc).toContain('<html class="light">');
  expect(fullDoc).toContain("alphacode-preview-base");
  expect(fullDoc).toContain("alphacode-preview-bridge");
  expect(fullDoc).toContain("<p>Hi</p>");
});

test("inlineLocalHtmlImages inlines local workspace images and skips traversal or remote URLs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-inline-img-"));
  const outsideDir = await mkdtemp(join(tmpdir(), "alphacode-outside-img-"));
  try {
    await writeFile(join(dir, "logo.png"), TINY_PNG);
    await writeFile(join(outsideDir, "secret.png"), TINY_PNG);
    const html = `<img src="./logo.png"><img src="https://example.com/a.png"><img src="${join(outsideDir, "secret.png")}">`;
    const result = await inlineLocalHtmlImages(html, dir, dir);
    expect(result.inlinedCount).toBe(1);
    expect(result.html).toContain("data:image/png;base64,");
    expect(result.html).toContain('src="https://example.com/a.png"');
    expect(result.warnings.some(w => w.includes("outside workspace"))).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test("html_render stores an immutable preview artifact and parses cleanly into ToolRecord.preview", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-html-render-"));
  try {
    await writeFile(join(dir, "demo.html"), "<div>Demo page</div>");
    const store = createMemoryArtifactStore();
    const scope = { namespace: "proj-1", sessionId: "sess-1" };
    const tools = createHtmlPreviewTools({ cwd: dir, artifactStore: store, scope });
    const renderTool = tools.find(tool => tool.info.name === "html_render");
    const previewTool = tools.find(tool => tool.info.name === "html_preview");
    expect(renderTool).toBeDefined();
    expect(previewTool).toBeDefined();
    if (!renderTool) throw new Error("html_render tool missing");

    const fakeCtx = {
      runId: "run-1",
      assistantId: "asst-1",
      callId: "call-1",
      signal: new AbortController().signal,
      app: {} as CodingContext<undefined>,
    } as ToolContext<CodingContext<undefined>>;

    const prepared = await renderTool.prepare(
      {
        path: "demo.html",
        title: "Splash demo",
        height: 420,
      },
      fakeCtx.signal,
    );
    const rawResult = await prepared.execute(fakeCtx);
    const parsed = JSON.parse(rawResult) as { ok: boolean; data?: { artifactRef: string; title: string; height: number; sourcePath: string } };
    expect(parsed.ok).toBe(true);
    const artifactRef = parsed.data?.artifactRef;
    expect(artifactRef).toStartWith("context://");
    if (!artifactRef) throw new Error("artifactRef missing");
    expect(parsed.data?.title).toBe("Splash demo");
    expect(parsed.data?.height).toBe(420);
    expect(parsed.data?.sourcePath).toBe("demo.html");

    const stored = await store.get(scope, artifactRef);
    expect(stored.artifact.mediaType).toBe("text/html; charset=utf-8");
    expect(stored.artifact.source?.channel).toBe("preview");
    expect(stored.content).toContain("<div>Demo page</div>");

    const initialRecord = createToolRecord("asst-1", {
      id: "call-1",
      name: "html_render",
      arguments: { path: "demo.html", title: "Splash demo", height: 420 },
    });
    const completed = completeToolRecord(initialRecord, { execution: "succeeded", content: rawResult });
    expect(completed.status).toBe("succeeded");
    expect(completed.preview).toEqual({
      artifactRef,
      title: "Splash demo",
      height: 420,
      sourcePath: "demo.html",
    });

    // Reject files outside workspace.
    const outsidePrepared = await renderTool.prepare({ path: "../outside.html", title: "Bad", height: 200 }, fakeCtx.signal);
    const outsideRes = JSON.parse(await outsidePrepared.execute(fakeCtx)) as { ok: boolean; code: string };
    expect(outsideRes.ok).toBe(false);
    expect(outsideRes.code).toBe("PATH_OUTSIDE_WORKSPACE");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("renderHtmlHeadless measures contentHeight, console output, and captures PNG via system Chromium CDP", async () => {
  const executable = findSystemChromiumExecutable();
  if (!executable) {
    // Gracefully skip assertion on headless CI images without Chrome/Edge.
    expect(executable).toBeUndefined();
    return;
  }

  const wrappedHtml = buildHtmlPreviewDocument(
    `<div style="height: 260px; padding: 16px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--card);">
      <p id="status">Initial</p>
    </div>
    <script>
      document.getElementById("status").textContent = "Hydrated";
      console.log("preview-boot-ok");
    </script>`,
    { theme: "light", frameId: "cdp_test" },
  );

  const result = await renderHtmlHeadless({
    wrappedHtml,
    width: 728,
    appearance: "light",
  });

  expect(result.available).toBe(true);
  // 260px box + 16px html gutter (8px top + 8px bottom) = 276px.
  expect(result.contentHeight).toBeGreaterThanOrEqual(270);
  expect(result.contentHeight).toBeLessThanOrEqual(290);
  expect(result.consoleOutput).toContain("preview-boot-ok");
  expect(result.errors).toBeUndefined();
  expect(result.pngBytes).toBeDefined();
  // PNG magic header: 89 50 4E 47
  expect(result.pngBytes?.[0]).toBe(0x89);
  expect(result.pngBytes?.[1]).toBe(0x50);
  expect(result.pngBytes?.[2]).toBe(0x4e);
  expect(result.pngBytes?.[3]).toBe(0x47);
});

test("documentResponse mode=embed serves wrapped HTML with isolated sandbox CSP and rejects non-HTML", async () => {
  const htmlUrl = new URL("http://127.0.0.1/api/sessions/s1/artifacts?reference=ref&mode=embed&theme=dark&frameId=f1");
  const htmlResp = await documentResponse(
    { path: "demo.html", name: "demo.html", size: 20, mediaType: "text/html; charset=utf-8", body: "<section>Hi</section>" },
    htmlUrl,
  );
  expect(htmlResp.status).toBe(200);
  expect(htmlResp.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(htmlResp.headers.get("content-security-policy")).toBe(HTML_PREVIEW_EMBED_CSP);
  const body = await htmlResp.text();
  expect(body).toContain('class="dark"');
  expect(body).toContain("<section>Hi</section>");

  const sourceUrl = new URL("http://127.0.0.1/api/sessions/s1/artifacts?reference=ref&mode=source");
  const sourceResp = await documentResponse(
    { path: "demo.html", name: "demo.html", size: 20, mediaType: "text/html; charset=utf-8", body: "<section>Hi</section>" },
    sourceUrl,
  );
  expect(sourceResp.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(await sourceResp.text()).toBe("<section>Hi</section>");

  const textUrl = new URL("http://127.0.0.1/api/sessions/s1/artifacts?reference=ref&mode=embed");
  await expect(
    documentResponse(
      { path: "notes.txt", name: "notes.txt", size: 5, mediaType: "text/plain", body: "hello" },
      textUrl,
    ),
  ).rejects.toThrow("EMBED_HTML_ONLY");
});

test("permission policy allows html_render and html_preview across modes unless explicitly denied", () => {
  const action = {
    kind: "custom",
    call: { name: "html_render", effect: "read", assistantId: "a1", callId: "c1", arguments: {} },
    preview: { type: "custom", description: "html_render" },
  } as unknown as CodingAction;

  expect(evaluatePermissionPolicy("ask", action, "default").decision).toBe("allow");
  expect(evaluatePermissionPolicy("auto", action, "default").decision).toBe("allow");
  expect(evaluatePermissionPolicy("full", action, "default").decision).toBe("allow");
  expect(evaluatePermissionPolicy("ask", action, "plan").decision).toBe("allow");

  const denied = evaluatePermissionPolicy("auto", action, "default", {
    session: { allow: [], ask: [], deny: ["html_render"] },
  });
  expect(denied.decision).toBe("deny");
});

test("ephemeral HTML preview store stores, retrieves, and evicts entries when over capacity", () => {
  const store = createEphemeralHtmlPreviewStore({ maxEntries: 2, ttlMs: 60_000 });
  const id1 = store.put("<p>1</p>");
  const id2 = store.put("<p>2</p>");
  expect(store.get(id1)).toBe("<p>1</p>");
  const id3 = store.put("<p>3</p>");
  // id2 was least recently used after id1 was read.
  expect(store.get(id2)).toBeUndefined();
  expect(store.get(id1)).toBe("<p>1</p>");
  expect(store.get(id3)).toBe("<p>3</p>");
});

test("HTTP /api/html-preview stores snippet and serves sandboxed HTML with isolated CSP", async () => {
  const root = await mkdtemp(join(tmpdir(), "alphacode-html-preview-http-"));
  const workspaceRoot = join(root, "workspace");
  const webRoot = join(root, "web");
  await mkdir(workspaceRoot);
  await mkdir(webRoot);
  await writeFile(join(webRoot, "index.html"), "<!doctype html><title>AlphaCode</title>");
  const paths = await serverPaths(join(root, "sessions.db"));
  const server = await startServer({
    databasePath: paths.database,
    directory: paths.directory,
    idleMs: 60_000,
    createChat: async (input: AppConfig) => createApplication(input),
    enableWeb: async () => webRoot,
  });
  try {
    const emptyResp = await fetch(`${server.origin}/api/html-preview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: server.origin,
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ html: "   " }),
    });
    expect(emptyResp.status).toBe(400);

    const createResp = await fetch(`${server.origin}/api/html-preview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: server.origin,
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ html: "<button id='btn'>Click</button><script>document.getElementById('btn').dataset.ready='1'</script>" }),
    });
    expect(createResp.status).toBe(200);
    const created = await createResp.json() as { id: string; url: string };
    expect(created.id).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(created.url).toBe(`/api/html-preview/${created.id}`);

    const getResp = await fetch(`${server.origin}${created.url}?theme=dark&frameId=frame_http_1`);
    expect(getResp.status).toBe(200);
    expect(getResp.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(getResp.headers.get("content-security-policy")).toBe(HTML_PREVIEW_EMBED_CSP);
    const html = await getResp.text();
    expect(html).toContain('class="dark"');
    expect(html).toContain('"frame_http_1"');
    expect(html).toContain("<button id='btn'>Click</button>");

    const missingResp = await fetch(`${server.origin}/api/html-preview/nonexistent_token_1234`);
    expect(missingResp.status).toBe(404);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }
});
