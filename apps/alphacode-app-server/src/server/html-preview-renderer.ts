import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HTML_PREVIEW_EMBED_CSP, type PreviewThemeMode } from "./html-preview";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_SCREENSHOT_HEIGHT = 2400;
const MAX_CONSOLE_CHARS = 4000;

export interface HeadlessHtmlRenderOptions {
  readonly wrappedHtml: string;
  readonly width: number;
  readonly appearance: PreviewThemeMode;
  readonly timeoutMs?: number;
  readonly browserPath?: string;
}

export interface HeadlessHtmlRenderResult {
  readonly available: boolean;
  readonly contentHeight?: number;
  readonly pngBytes?: Uint8Array;
  readonly consoleOutput?: string;
  readonly errors?: string;
  readonly browserPath?: string;
}

function candidateBrowserPaths(): string[] {
  const explicit = process.env.ALPHACODE_BROWSER_EXECUTABLE?.trim();
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? "";
    const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    candidates.push(
      join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      ...(localAppData ? [join(localAppData, "Google", "Chrome", "Application", "chrome.exe")] : []),
      join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
      "/snap/bin/chromium",
    );
  }

  return candidates;
}

export function findSystemChromiumExecutable(preferred?: string): string | undefined {
  if (preferred && existsSync(preferred)) return preferred;
  for (const candidate of candidateBrowserPaths()) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  if (process.platform !== "win32") {
    for (const cmd of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
      const resolved = Bun.which(cmd);
      if (resolved) return resolved;
    }
  }
  return undefined;
}

interface CdpPendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class CdpSession {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, CdpPendingRequest>();
  private readonly eventListeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = event => {
      try {
        const msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)) as Record<string, unknown>;
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error && typeof msg.error === "object") {
            const errObj = msg.error as { message?: unknown };
            entry.reject(new Error(typeof errObj.message === "string" ? errObj.message : "CDP_ERROR"));
          } else {
            entry.resolve((msg.result && typeof msg.result === "object" ? msg.result : {}) as Record<string, unknown>);
          }
          return;
        }
        if (typeof msg.method === "string") {
          const listeners = this.eventListeners.get(msg.method);
          if (!listeners) return;
          const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
          for (const listener of listeners) listener(params);
        }
      } catch {
        // Ignore malformed frames.
      }
    };
    ws.onclose = () => {
      this.closed = true;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error("CDP_SOCKET_CLOSED"));
        this.pending.delete(id);
      }
    };
  }

  static connect(wsUrl: string, timeoutMs: number): Promise<CdpSession> {
    return new Promise((resolvePromise, rejectPromise) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        rejectPromise(new Error("CDP_CONNECT_TIMEOUT"));
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        resolvePromise(new CdpSession(ws));
      };
      ws.onerror = () => {
        clearTimeout(timer);
        rejectPromise(new Error("CDP_CONNECT_ERROR"));
      };
    });
  }

  on(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(listener);
    return () => { set?.delete(listener); };
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 8_000): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("CDP_CLOSED"));
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`CDP_TIMEOUT:${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(error instanceof Error ? error : new Error("CDP_SEND_FAILED"));
      }
    });
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

async function waitForDevToolsPort(stderr: ReadableStream<Uint8Array>, timeoutMs: number): Promise<number> {
  const reader = stderr.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(50, deadline - Date.now());
      const readResult = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>(resolvePromise =>
          setTimeout(() => resolvePromise({ done: true, value: undefined }), remaining),
        ),
      ]);
      if (readResult.done || !readResult.value) break;
      buffer += decoder.decode(readResult.value, { stream: true });
      const match = /DevTools listening on ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)\//i.exec(buffer);
      if (match?.[1]) {
        const port = Number.parseInt(match[1], 10);
        if (Number.isFinite(port) && port > 0) return port;
      }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  throw new Error("DEVTOOLS_PORT_NOT_FOUND");
}

function formatRemoteObject(arg: Record<string, unknown>): string {
  if (typeof arg.value === "string") return arg.value;
  if (typeof arg.value === "number" || typeof arg.value === "boolean" || arg.value === null) {
    return String(arg.value);
  }
  if (typeof arg.description === "string") return arg.description;
  if (typeof arg.type === "string") return `[${arg.type}]`;
  return "";
}

/**
 * Renders wrapped HTML in a real headless Chromium/Edge instance over CDP,
 * enforcing the exact same `HTML_PREVIEW_EMBED_CSP` header as live `html_render`,
 * and returns the measured CSS `contentHeight`, console/runtime errors, and a 2x PNG screenshot.
 */
export async function renderHtmlHeadless(options: HeadlessHtmlRenderOptions): Promise<HeadlessHtmlRenderResult> {
  const executable = findSystemChromiumExecutable(options.browserPath);
  if (!executable) {
    return { available: false };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const userDataDir = await mkdtemp(join(tmpdir(), "alphacode-cdp-preview-"));
  let previewServer: ReturnType<typeof Bun.serve> | undefined;
  let browserProc: ReturnType<typeof Bun.spawn> | undefined;
  let cdp: CdpSession | undefined;

  try {
    // Serve over an ephemeral loopback server so Chromium applies the exact same CSP as live embedding.
    previewServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/preview") {
          return new Response(options.wrappedHtml, {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Content-Security-Policy": HTML_PREVIEW_EMBED_CSP.replace(/;\s*frame-ancestors 'self'/i, ""),
              "Cache-Control": "no-store",
            },
          });
        }
        if (url.pathname === "/favicon.ico") {
          return new Response(null, { status: 204 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    const previewUrl = `http://127.0.0.1:${previewServer.port}/preview`;

    browserProc = Bun.spawn(
      [
        executable,
        "--headless=new",
        "--remote-debugging-port=0",
        "--remote-debugging-address=127.0.0.1",
        `--user-data-dir=${userDataDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--disable-gpu",
        "--hide-scrollbars",
        "--mute-audio",
        "--disable-dev-shm-usage",
        "about:blank",
      ],
      {
        stdout: "ignore",
        stderr: "pipe",
        windowsHide: true,
      },
    );

    if (!browserProc.stderr || typeof browserProc.stderr === "number") {
      throw new Error("DEVTOOLS_STDERR_UNAVAILABLE");
    }
    const debugPort = await waitForDevToolsPort(browserProc.stderr, Math.min(timeoutMs, 10_000));
    const listResp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    if (!listResp.ok) {
      throw new Error(`CDP_LIST_FAILED:${listResp.status}`);
    }
    const targets = await listResp.json() as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find(t => t.type === "page" && typeof t.webSocketDebuggerUrl === "string");
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("CDP_PAGE_TARGET_MISSING");
    }

    cdp = await CdpSession.connect(pageTarget.webSocketDebuggerUrl, 5_000);
    await Promise.all([
      cdp.send("Page.enable"),
      cdp.send("Runtime.enable"),
      cdp.send("Log.enable"),
    ]);

    const consoleLines: string[] = [];
    const errorLines: string[] = [];

    cdp.on("Runtime.consoleAPICalled", params => {
      const level = typeof params.type === "string" ? params.type : "log";
      const args = Array.isArray(params.args) ? params.args : [];
      const text = args
        .map(arg => (arg && typeof arg === "object" ? formatRemoteObject(arg as Record<string, unknown>) : String(arg)))
        .filter(Boolean)
        .join(" ")
        .trim();
      if (!text) return;
      const line = `[${level}] ${text}`;
      consoleLines.push(line);
      if (level === "error") errorLines.push(text);
    });

    cdp.on("Runtime.exceptionThrown", params => {
      const details = params.exceptionDetails as { text?: unknown; exception?: { description?: unknown } } | undefined;
      const desc = typeof details?.exception?.description === "string"
        ? details.exception.description
        : typeof details?.text === "string"
          ? details.text
          : "Uncaught exception";
      errorLines.push(desc.split("\n")[0] ?? desc);
    });

    cdp.on("Log.entryAdded", params => {
      const entry = params.entry as { level?: unknown; text?: unknown } | undefined;
      if (!entry || typeof entry.text !== "string") return;
      if (entry.level === "error") {
        errorLines.push(entry.text);
      } else if (entry.level === "warning") {
        consoleLines.push(`[warn] ${entry.text}`);
      }
    });

    const isMobile = options.width <= 430;
    const bgColor = options.appearance === "dark"
      ? { r: 10, g: 10, b: 10, a: 1 }
      : { r: 255, g: 255, b: 255, a: 1 };

    await cdp.send("Emulation.setDefaultBackgroundColorOverride", { color: bgColor });
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: options.appearance }],
    });
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: options.width,
      height: 900,
      deviceScaleFactor: 2,
      mobile: isMobile,
    });

    const loadDone = new Promise<void>(resolveLoad => {
      const off = cdp?.on("Page.loadEventFired", () => {
        off?.();
        resolveLoad();
      });
      setTimeout(() => {
        off?.();
        resolveLoad();
      }, 6_000);
    });

    await cdp.send("Page.navigate", { url: previewUrl });
    await loadDone;

    // Wait for fonts + 2 animation frames so JS-rendered widgets settle cleanly.
    const measureResult = await cdp.send("Runtime.evaluate", {
      expression: `(async () => {
        if (document.fonts && document.fonts.ready) {
          try { await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 800))]); } catch {}
        }
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const root = document.documentElement;
        const body = document.body;
        const rs = getComputedStyle(root);
        const pad = (parseFloat(rs.paddingTop) || 0) + (parseFloat(rs.paddingBottom) || 0);
        const h = Math.ceil(Math.max(body.getBoundingClientRect().height, body.scrollHeight) + pad);
        return h;
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });

    const rawHeight = (measureResult.result as { value?: unknown } | undefined)?.value;
    const contentHeight = typeof rawHeight === "number" && Number.isFinite(rawHeight) && rawHeight > 0
      ? Math.max(80, Math.round(rawHeight))
      : undefined;

    const captureHeight = Math.min(Math.max(contentHeight ?? 360, 80), MAX_SCREENSHOT_HEIGHT);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: options.width,
      height: captureHeight,
      deviceScaleFactor: 2,
      mobile: isMobile,
    });
    // One extra animation frame after viewport resize before capturing PNG.
    await cdp.send("Runtime.evaluate", {
      expression: "new Promise(r => requestAnimationFrame(r))",
      awaitPromise: true,
    });

    const shotResult = await cdp.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      clip: {
        x: 0,
        y: 0,
        width: options.width,
        height: captureHeight,
        scale: 1,
      },
    });
    const base64Png = typeof shotResult.data === "string" ? shotResult.data : undefined;
    const pngBytes = base64Png ? new Uint8Array(Buffer.from(base64Png, "base64")) : undefined;

    const consoleOutput = consoleLines.join("\n").trim().slice(0, MAX_CONSOLE_CHARS) || undefined;
    const errors = errorLines.join("\n").trim().slice(0, MAX_CONSOLE_CHARS) || undefined;

    return {
      available: true,
      ...(contentHeight !== undefined ? { contentHeight } : {}),
      ...(pngBytes ? { pngBytes } : {}),
      ...(consoleOutput ? { consoleOutput } : {}),
      ...(errors ? { errors } : {}),
      browserPath: executable,
    };
  } catch (error) {
    return {
      available: false,
      errors: error instanceof Error ? error.message : "HEADLESS_RENDER_FAILED",
    };
  } finally {
    cdp?.close();
    if (browserProc) {
      try { browserProc.kill(); } catch { /* ignore */ }
      await Promise.race([browserProc.exited.catch(() => undefined), new Promise(r => setTimeout(r, 1500))]);
    }
    if (previewServer) {
      try { previewServer.stop(true); } catch { /* ignore */ }
    }
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }
}
