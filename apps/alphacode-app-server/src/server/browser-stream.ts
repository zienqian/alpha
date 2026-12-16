import { createServer } from "node:net";

export type BrowserConnectionState = "idle" | "connecting" | "live" | "reconnecting" | "closed";

export interface BrowserViewportFrame {
  readonly data: string;
  readonly seq?: number;
  readonly metadata: {
    readonly deviceWidth: number;
    readonly deviceHeight: number;
    readonly pageScaleFactor?: number;
    readonly offsetTop?: number;
    readonly scrollOffsetX?: number;
    readonly scrollOffsetY?: number;
    readonly timestamp?: number;
  };
}

export interface BrowserSessionStatus {
  readonly sessionId: string;
  readonly browserSessionName: string;
  readonly streamPort: number;
  readonly active: boolean;
  readonly state: BrowserConnectionState;
  readonly url?: string;
  readonly title?: string;
  readonly lastCommand?: string;
  readonly lastCommandAt?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly hasFrame: boolean;
  readonly error?: string;
}

export type BrowserStreamEvent =
  | { readonly type: "status"; readonly status: BrowserSessionStatus }
  | { readonly type: "frame"; readonly frame: BrowserViewportFrame; readonly status: BrowserSessionStatus };

export type BrowserInputPayload =
  | {
    readonly type: "input_mouse";
    readonly eventType: "mousePressed" | "mouseReleased" | "mouseMoved" | "mouseWheel";
    readonly x: number;
    readonly y: number;
    readonly button?: "left" | "right" | "middle";
    readonly clickCount?: number;
    readonly deltaX?: number;
    readonly deltaY?: number;
    readonly modifiers?: number;
  }
  | {
    readonly type: "input_keyboard";
    readonly eventType: "keyDown" | "keyUp" | "char";
    readonly key?: string;
    readonly code?: string;
    readonly text?: string;
    readonly modifiers?: number;
  };

export interface BrowserElementRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface BrowserInspectedElement {
  readonly tag: string;
  readonly id?: string;
  readonly role?: string;
  readonly text?: string;
  readonly selector?: string;
  readonly url?: string;
  readonly rect?: BrowserElementRect;
  readonly styles?: {
    readonly color?: string;
    readonly backgroundColor?: string;
    readonly fontSize?: string;
  };
}

export interface BrowserConsoleEntry {
  readonly level: "error" | "warn" | "info" | "log";
  readonly text: string;
  readonly source?: "console" | "pageerror";
  readonly timestamp?: string;
}

export type BrowserActionPayload =
  | { readonly action: "navigate"; readonly url: string; readonly width?: number; readonly height?: number }
  | { readonly action: "resize"; readonly width: number; readonly height: number }
  | { readonly action: "inspect"; readonly x: number; readonly y: number }
  | { readonly action: "console" | "clearConsole" | "back" | "forward" | "reload" | "close" | "reconnect" };

export interface BrowserActionResponse extends BrowserSessionStatus {
  readonly inspected?: BrowserInspectedElement;
  readonly consoleEntries?: readonly BrowserConsoleEntry[];
}

export interface BrowserWebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface BrowserCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface BrowserStreamManagerOptions {
  readonly allocatePort?: () => Promise<number>;
  readonly createWebSocket?: (url: string) => BrowserWebSocketLike;
  readonly runCli?: (
    args: readonly string[],
    env: Readonly<Record<string, string>>,
    cwd?: string,
    timeoutMs?: number,
  ) => Promise<BrowserCliResult>;
}

const WS_OPEN = 1;
const FRAME_MIN_INTERVAL_MS = 60;
const MAX_FRAME_BASE64_LENGTH = 4 * 1024 * 1024;
const SSE_KEEPALIVE_MS = 15_000;
const MAX_RECONNECT_MS = 3_000;
const INITIAL_RECONNECT_MS = 350;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeBrowserSessionName(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 16) || "session";
  return `alphacode-${safe}`;
}

async function defaultAllocatePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("BROWSER_PORT_ALLOCATION_FAILED"));
      });
    });
  });
}

async function defaultRunCli(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  cwd?: string,
  timeoutMs = 15_000,
): Promise<BrowserCliResult> {
  try {
    const proc = Bun.spawn(["agent-browser", ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* Already exited. */ }
    }, timeoutMs);
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : "agent-browser not found",
    };
  }
}

export function normalizeBrowserNavigationUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) return undefined;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(trimmed)
      ? `http://${trimmed}`
      : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function parseAgentBrowserCommand(command: string): {
  readonly subcommand: string;
  readonly summary: string;
  readonly url?: string;
  readonly isClose: boolean;
  readonly shouldSyncPage: boolean;
} | undefined {
  const trimmed = command.trim();
  if (!/^agent-browser(?:\s|$)/i.test(trimmed)) return undefined;
  const tokens = trimmed.split(/\s+/);
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index];
    if (!token) break;
    if (token === "--version" || token === "-v" || token === "--help" || token === "-h") return undefined;
    if (token === "--session" || token === "--cdp" || token === "--profile" || token === "--port") {
      index += 2;
      continue;
    }
    if (token.startsWith("-")) {
      index += 1;
      continue;
    }
    break;
  }
  const subcommand = tokens[index]?.toLowerCase();
  if (!subcommand || subcommand === "skills" || subcommand === "install" || subcommand === "upgrade") {
    return undefined;
  }
  const summary = tokens.slice(index).join(" ").slice(0, 160);
  const rawArg = tokens[index + 1]?.replace(/^["']|["']$/g, "");
  const url = (subcommand === "open" || subcommand === "goto") && rawArg
    ? normalizeBrowserNavigationUrl(rawArg)
    : undefined;
  const isClose = subcommand === "close";
  const shouldSyncPage = ["open", "goto", "click", "press", "back", "forward", "reload", "tab"].includes(subcommand);
  return { subcommand, summary, ...(url ? { url } : {}), isClose, shouldSyncPage };
}

export function parseBrowserInput(body: Record<string, unknown>): BrowserInputPayload | undefined {
  const type = body.type;
  if (type === "input_mouse") {
    const eventType = body.eventType;
    if (eventType !== "mousePressed" && eventType !== "mouseReleased" && eventType !== "mouseMoved" && eventType !== "mouseWheel") {
      return undefined;
    }
    if (typeof body.x !== "number" || !Number.isFinite(body.x) || typeof body.y !== "number" || !Number.isFinite(body.y)) {
      return undefined;
    }
    const button = body.button === undefined
      ? undefined
      : (body.button === "left" || body.button === "right" || body.button === "middle")
        ? body.button
        : null;
    if (button === null) return undefined;
    const clickCount = typeof body.clickCount === "number" && Number.isInteger(body.clickCount) && body.clickCount >= 0 && body.clickCount <= 5
      ? body.clickCount
      : undefined;
    const deltaX = typeof body.deltaX === "number" && Number.isFinite(body.deltaX) ? body.deltaX : undefined;
    const deltaY = typeof body.deltaY === "number" && Number.isFinite(body.deltaY) ? body.deltaY : undefined;
    const modifiers = typeof body.modifiers === "number" && Number.isInteger(body.modifiers) && body.modifiers >= 0 && body.modifiers <= 15
      ? body.modifiers
      : undefined;
    return {
      type: "input_mouse",
      eventType,
      x: Math.max(0, Math.round(body.x)),
      y: Math.max(0, Math.round(body.y)),
      ...(button ? { button } : {}),
      ...(clickCount !== undefined ? { clickCount } : {}),
      ...(deltaX !== undefined ? { deltaX } : {}),
      ...(deltaY !== undefined ? { deltaY } : {}),
      ...(modifiers !== undefined ? { modifiers } : {}),
    };
  }
  if (type === "input_keyboard") {
    const eventType = body.eventType;
    if (eventType !== "keyDown" && eventType !== "keyUp" && eventType !== "char") return undefined;
    const key = typeof body.key === "string" && body.key.length <= 64 ? body.key : undefined;
    const code = typeof body.code === "string" && body.code.length <= 64 ? body.code : undefined;
    const text = typeof body.text === "string" && body.text.length <= 64 ? body.text : undefined;
    if (eventType === "char" && !text) return undefined;
    if (eventType !== "char" && !key && !code) return undefined;
    const modifiers = typeof body.modifiers === "number" && Number.isInteger(body.modifiers) && body.modifiers >= 0 && body.modifiers <= 15
      ? body.modifiers
      : undefined;
    return {
      type: "input_keyboard",
      eventType,
      ...(key ? { key } : {}),
      ...(code ? { code } : {}),
      ...(text ? { text } : {}),
      ...(modifiers !== undefined ? { modifiers } : {}),
    };
  }
  return undefined;
}

export function parseBrowserAction(body: Record<string, unknown>): BrowserActionPayload | undefined {
  const action = body.action;
  if (action === "navigate") {
    if (typeof body.url !== "string") return undefined;
    const url = normalizeBrowserNavigationUrl(body.url);
    if (!url) return undefined;
    const width = typeof body.width === "number" && Number.isFinite(body.width)
      ? Math.max(320, Math.min(2560, Math.round(body.width)))
      : undefined;
    const height = typeof body.height === "number" && Number.isFinite(body.height)
      ? Math.max(320, Math.min(2000, Math.round(body.height)))
      : undefined;
    return { action: "navigate", url, ...(width !== undefined && height !== undefined ? { width, height } : {}) };
  }
  if (action === "resize") {
    if (typeof body.width !== "number" || !Number.isFinite(body.width)
      || typeof body.height !== "number" || !Number.isFinite(body.height)) {
      return undefined;
    }
    return {
      action: "resize",
      width: Math.max(320, Math.min(2560, Math.round(body.width))),
      height: Math.max(320, Math.min(2000, Math.round(body.height))),
    };
  }
  if (action === "inspect") {
    if (typeof body.x !== "number" || !Number.isFinite(body.x)
      || typeof body.y !== "number" || !Number.isFinite(body.y)) {
      return undefined;
    }
    return {
      action: "inspect",
      x: Math.max(0, Math.round(body.x)),
      y: Math.max(0, Math.round(body.y)),
    };
  }
  if (action === "console" || action === "clearConsole" || action === "back" || action === "forward" || action === "reload" || action === "close" || action === "reconnect") {
    return { action };
  }
  return undefined;
}

function normalizeConsoleLevel(raw: unknown, fallback: BrowserConsoleEntry["level"]): BrowserConsoleEntry["level"] {
  if (typeof raw !== "string") return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === "error" || lower === "err" || lower === "exception" || lower === "pageerror") return "error";
  if (lower === "warn" || lower === "warning") return "warn";
  if (lower === "info" || lower === "debug") return "info";
  if (lower === "log") return "log";
  return fallback;
}

function parseConsoleOutput(raw: string, source: "console" | "pageerror"): BrowserConsoleEntry[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const defaultLevel: BrowserConsoleEntry["level"] = source === "pageerror" ? "error" : "log";
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const list: unknown[] = Array.isArray(parsed)
      ? parsed
      : isObjectRecord(parsed) && Array.isArray(parsed.data)
        ? parsed.data
        : isObjectRecord(parsed) && isObjectRecord(parsed.data) && Array.isArray(parsed.data.messages)
          ? parsed.data.messages
          : isObjectRecord(parsed) && isObjectRecord(parsed.data) && Array.isArray(parsed.data.errors)
            ? parsed.data.errors
            : isObjectRecord(parsed) && Array.isArray(parsed.messages)
              ? parsed.messages
              : isObjectRecord(parsed) && Array.isArray(parsed.errors)
                ? parsed.errors
                : [];
    if (list.length > 0) {
      const entries: BrowserConsoleEntry[] = [];
      for (const item of list) {
        if (typeof item === "string" && item.trim()) {
          entries.push({ level: defaultLevel, text: item.trim().slice(0, 600), source });
        } else if (isObjectRecord(item)) {
          const text = typeof item.text === "string"
            ? item.text
            : typeof item.message === "string"
              ? item.message
              : typeof item.error === "string"
                ? item.error
                : undefined;
          if (!text?.trim()) continue;
          const level = normalizeConsoleLevel(item.type ?? item.level, defaultLevel);
          const ts = typeof item.timestamp === "string"
            ? item.timestamp
            : typeof item.timestamp === "number" && Number.isFinite(item.timestamp)
              ? new Date(item.timestamp).toISOString()
              : undefined;
          entries.push({
            level,
            text: text.trim().slice(0, 600),
            source,
            ...(ts ? { timestamp: ts } : {}),
          });
        }
      }
      return entries;
    }
    if (isObjectRecord(parsed) && parsed.success === true) return [];
  } catch {
    // Fall back to line-based parsing.
  }

  const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const entries: BrowserConsoleEntry[] = [];
  for (const line of lines) {
    if (/^no (?:console |page )?(?:messages|errors|logs)/i.test(line)) continue;
    const match = /^\[(error|warn|warning|info|log|debug)\]\s*(.+)$/i.exec(line);
    if (match?.[1] && match[2]) {
      entries.push({
        level: normalizeConsoleLevel(match[1], defaultLevel),
        text: match[2].trim().slice(0, 600),
        source,
      });
    } else {
      entries.push({ level: defaultLevel, text: line.slice(0, 600), source });
    }
  }
  return entries;
}

function parseFrameMessage(raw: unknown): BrowserViewportFrame | undefined {
  if (!isObjectRecord(raw) || raw.type !== "frame") return undefined;
  if (typeof raw.data !== "string" || !raw.data || raw.data.length > MAX_FRAME_BASE64_LENGTH) return undefined;
  const meta = isObjectRecord(raw.metadata) ? raw.metadata : {};
  const deviceWidth = typeof meta.deviceWidth === "number" && Number.isFinite(meta.deviceWidth) && meta.deviceWidth > 0
    ? Math.round(meta.deviceWidth)
    : 1280;
  const deviceHeight = typeof meta.deviceHeight === "number" && Number.isFinite(meta.deviceHeight) && meta.deviceHeight > 0
    ? Math.round(meta.deviceHeight)
    : 720;
  return {
    data: raw.data,
    ...(typeof raw.seq === "number" && Number.isFinite(raw.seq) ? { seq: raw.seq } : {}),
    metadata: {
      deviceWidth,
      deviceHeight,
      ...(typeof meta.pageScaleFactor === "number" && Number.isFinite(meta.pageScaleFactor) ? { pageScaleFactor: meta.pageScaleFactor } : {}),
      ...(typeof meta.offsetTop === "number" && Number.isFinite(meta.offsetTop) ? { offsetTop: meta.offsetTop } : {}),
      ...(typeof meta.scrollOffsetX === "number" && Number.isFinite(meta.scrollOffsetX) ? { scrollOffsetX: meta.scrollOffsetX } : {}),
      ...(typeof meta.scrollOffsetY === "number" && Number.isFinite(meta.scrollOffsetY) ? { scrollOffsetY: meta.scrollOffsetY } : {}),
      ...(typeof meta.timestamp === "number" && Number.isFinite(meta.timestamp) ? { timestamp: meta.timestamp } : {}),
    },
  };
}

interface SessionStreamEntry {
  readonly sessionId: string;
  readonly browserSessionName: string;
  streamPort: number;
  active: boolean;
  state: BrowserConnectionState;
  url?: string;
  title?: string;
  lastCommand?: string;
  lastCommandAt?: string;
  viewport?: { readonly width: number; readonly height: number };
  latestFrame?: BrowserViewportFrame;
  error?: string;
  ws?: BrowserWebSocketLike;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  reconnectDelayMs: number;
  syncTimer?: ReturnType<typeof setTimeout>;
  lastFrameSentAt: number;
  readonly subscribers: Set<(event: BrowserStreamEvent) => void>;
}

export class BrowserStreamManager {
  private readonly entries = new Map<string, SessionStreamEntry>();
  private readonly pendingPorts = new Map<string, Promise<SessionStreamEntry>>();
  private readonly allocatePort: () => Promise<number>;
  private readonly createWebSocket: (url: string) => BrowserWebSocketLike;
  private readonly runCli: NonNullable<BrowserStreamManagerOptions["runCli"]>;

  constructor(options: BrowserStreamManagerOptions = {}) {
    this.allocatePort = options.allocatePort ?? defaultAllocatePort;
    this.createWebSocket = options.createWebSocket ?? (url => new WebSocket(url) as unknown as BrowserWebSocketLike);
    this.runCli = options.runCli ?? defaultRunCli;
  }

  private async getOrCreate(sessionId: string): Promise<SessionStreamEntry> {
    const existing = this.entries.get(sessionId);
    if (existing) return existing;
    const inflight = this.pendingPorts.get(sessionId);
    if (inflight) return inflight;
    const promise = (async () => {
      const streamPort = await this.allocatePort();
      const entry: SessionStreamEntry = {
        sessionId,
        browserSessionName: sanitizeBrowserSessionName(sessionId),
        streamPort,
        active: false,
        state: "idle",
        reconnectDelayMs: INITIAL_RECONNECT_MS,
        lastFrameSentAt: 0,
        subscribers: new Set(),
      };
      this.entries.set(sessionId, entry);
      return entry;
    })().finally(() => {
      this.pendingPorts.delete(sessionId);
    });
    this.pendingPorts.set(sessionId, promise);
    return promise;
  }

  private statusOf(entry: SessionStreamEntry): BrowserSessionStatus {
    return {
      sessionId: entry.sessionId,
      browserSessionName: entry.browserSessionName,
      streamPort: entry.streamPort,
      active: entry.active,
      state: entry.state,
      ...(entry.url ? { url: entry.url } : {}),
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.lastCommand ? { lastCommand: entry.lastCommand } : {}),
      ...(entry.lastCommandAt ? { lastCommandAt: entry.lastCommandAt } : {}),
      ...(entry.viewport ? { viewport: entry.viewport } : {}),
      hasFrame: Boolean(entry.latestFrame),
      ...(entry.error ? { error: entry.error } : {}),
    };
  }

  private envOf(entry: SessionStreamEntry): Readonly<Record<string, string>> {
    return {
      AGENT_BROWSER_SESSION: entry.browserSessionName,
      AGENT_BROWSER_STREAM_PORT: String(entry.streamPort),
      AGENT_BROWSER_STREAM_QUALITY: "90",
    };
  }

  private broadcast(entry: SessionStreamEntry, event: BrowserStreamEvent): void {
    for (const listener of entry.subscribers) {
      try {
        listener(event);
      } catch {
        // Ignore closed stream listeners.
      }
    }
  }

  private emitStatus(entry: SessionStreamEntry): void {
    this.broadcast(entry, { type: "status", status: this.statusOf(entry) });
  }

  private teardownSocket(entry: SessionStreamEntry): void {
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = undefined;
    }
    const ws = entry.ws;
    entry.ws = undefined;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try { ws.close(); } catch { /* Already closed. */ }
    }
  }

  private scheduleReconnect(entry: SessionStreamEntry): void {
    if (entry.reconnectTimer) return;
    if (!entry.active && entry.subscribers.size === 0) return;
    const delay = entry.reconnectDelayMs;
    entry.reconnectDelayMs = Math.min(Math.round(entry.reconnectDelayMs * 1.6), MAX_RECONNECT_MS);
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = undefined;
      if (entry.active || entry.subscribers.size > 0) {
        this.connectUpstream(entry);
      }
    }, delay);
  }

  private connectUpstream(entry: SessionStreamEntry): void {
    if (entry.ws && (entry.ws.readyState === 0 || entry.ws.readyState === WS_OPEN)) return;
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = undefined;
    }
    entry.state = entry.latestFrame ? "reconnecting" : "connecting";
    this.emitStatus(entry);

    let ws: BrowserWebSocketLike;
    try {
      ws = this.createWebSocket(`ws://127.0.0.1:${entry.streamPort}`);
    } catch {
      entry.state = entry.active ? "reconnecting" : "idle";
      this.emitStatus(entry);
      if (entry.active) this.scheduleReconnect(entry);
      return;
    }

    entry.ws = ws;
    ws.onopen = () => {
      if (entry.ws !== ws) return;
      entry.active = true;
      entry.state = "live";
      entry.error = undefined;
      entry.reconnectDelayMs = INITIAL_RECONNECT_MS;
      this.emitStatus(entry);
    };

    ws.onmessage = event => {
      if (entry.ws !== ws) return;
      const text = typeof event.data === "string"
        ? event.data
        : event.data instanceof Uint8Array
          ? new TextDecoder().decode(event.data)
          : "";
      if (!text) return;
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return; }
      const frame = parseFrameMessage(parsed);
      if (frame) {
        entry.active = true;
        entry.state = "live";
        entry.error = undefined;
        entry.latestFrame = frame;
        entry.viewport = { width: frame.metadata.deviceWidth, height: frame.metadata.deviceHeight };
        const now = Date.now();
        if (now - entry.lastFrameSentAt >= FRAME_MIN_INTERVAL_MS) {
          entry.lastFrameSentAt = now;
          this.broadcast(entry, { type: "frame", frame, status: this.statusOf(entry) });
        }
        return;
      }
      if (isObjectRecord(parsed) && parsed.type === "status") {
        if (typeof parsed.viewportWidth === "number" && typeof parsed.viewportHeight === "number"
          && parsed.viewportWidth > 0 && parsed.viewportHeight > 0) {
          entry.viewport = { width: Math.round(parsed.viewportWidth), height: Math.round(parsed.viewportHeight) };
        }
        this.emitStatus(entry);
      }
    };

    ws.onerror = () => {
      // Closed handler drives retry semantics cleanly.
    };

    ws.onclose = () => {
      if (entry.ws !== ws) return;
      entry.ws = undefined;
      if (entry.active && entry.subscribers.size > 0) {
        entry.state = "reconnecting";
        this.emitStatus(entry);
        this.scheduleReconnect(entry);
      } else if (entry.active) {
        entry.state = "reconnecting";
        this.scheduleReconnect(entry);
      } else {
        entry.state = "idle";
        this.emitStatus(entry);
      }
    };
  }

  private schedulePageMetadataSync(entry: SessionStreamEntry, delayMs = 650): void {
    if (entry.syncTimer) clearTimeout(entry.syncTimer);
    entry.syncTimer = setTimeout(() => {
      entry.syncTimer = undefined;
      void this.syncPageMetadata(entry);
    }, delayMs);
  }

  private async syncPageMetadata(entry: SessionStreamEntry): Promise<void> {
    if (!entry.active) return;
    const env = this.envOf(entry);
    const [urlRes, titleRes] = await Promise.all([
      this.runCli(["get", "url"], env, undefined, 2500),
      this.runCli(["get", "title"], env, undefined, 2500),
    ]);
    let changed = false;
    const nextUrl = urlRes.exitCode === 0 ? urlRes.stdout.trim().split(/\r?\n/)[0]?.trim() : undefined;
    if (nextUrl && /^https?:\/\//i.test(nextUrl) && nextUrl !== entry.url) {
      entry.url = nextUrl;
      changed = true;
    }
    const nextTitle = titleRes.exitCode === 0 ? titleRes.stdout.trim().split(/\r?\n/)[0]?.trim() : undefined;
    if (nextTitle && nextTitle !== entry.title) {
      entry.title = nextTitle.slice(0, 200);
      changed = true;
    }
    if (changed) this.emitStatus(entry);
  }

  async ensureSessionEnv(sessionId: string): Promise<Readonly<Record<string, string>>> {
    const entry = await this.getOrCreate(sessionId);
    return this.envOf(entry);
  }

  async notifyCommand(sessionId: string, command: string): Promise<void> {
    const parsed = parseAgentBrowserCommand(command);
    if (!parsed) return;
    const entry = await this.getOrCreate(sessionId);
    entry.lastCommand = parsed.summary;
    entry.lastCommandAt = new Date().toISOString();
    if (parsed.url) entry.url = parsed.url;
    if (parsed.isClose) {
      entry.active = false;
      entry.state = "closed";
      entry.latestFrame = undefined;
      this.teardownSocket(entry);
      this.emitStatus(entry);
      return;
    }
    entry.active = true;
    entry.error = undefined;
    entry.reconnectDelayMs = INITIAL_RECONNECT_MS;
    this.emitStatus(entry);
    this.connectUpstream(entry);
    if (parsed.shouldSyncPage) {
      this.schedulePageMetadataSync(entry);
    }
  }

  async getStatus(sessionId: string): Promise<BrowserSessionStatus> {
    const entry = await this.getOrCreate(sessionId);
    return this.statusOf(entry);
  }

  async subscribe(sessionId: string, signal: AbortSignal): Promise<Response> {
    const entry = await this.getOrCreate(sessionId);
    const encoder = new TextEncoder();
    let keepalive: ReturnType<typeof setInterval> | undefined;
    let listener: ((event: BrowserStreamEvent) => void) | undefined;

    const stream = new ReadableStream<Uint8Array>({
      start: controller => {
        const send = (event: BrowserStreamEvent) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          } catch {
            // Stream already closed.
          }
        };
        listener = send;
        entry.subscribers.add(send);
        send({ type: "status", status: this.statusOf(entry) });
        if (entry.latestFrame) {
          send({ type: "frame", frame: entry.latestFrame, status: this.statusOf(entry) });
        }
        if (entry.active && !entry.ws) {
          this.connectUpstream(entry);
        }
        keepalive = setInterval(() => {
          try { controller.enqueue(encoder.encode(": keepalive\n\n")); } catch { /* Closed. */ }
        }, SSE_KEEPALIVE_MS);
        const cleanup = () => {
          if (keepalive) { clearInterval(keepalive); keepalive = undefined; }
          if (listener) { entry.subscribers.delete(listener); listener = undefined; }
          if (entry.subscribers.size === 0 && !entry.active) {
            this.teardownSocket(entry);
          }
          try { controller.close(); } catch { /* Already closed. */ }
        };
        signal.addEventListener("abort", cleanup, { once: true });
      },
      cancel: () => {
        if (keepalive) { clearInterval(keepalive); keepalive = undefined; }
        if (listener) { entry.subscribers.delete(listener); listener = undefined; }
        if (entry.subscribers.size === 0 && !entry.active) {
          this.teardownSocket(entry);
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      },
    });
  }

  sendInput(sessionId: string, payload: BrowserInputPayload): { readonly ok: true } | { readonly ok: false; readonly code: string } {
    const entry = this.entries.get(sessionId);
    if (!entry || !entry.ws || entry.ws.readyState !== WS_OPEN) {
      return { ok: false, code: "BROWSER_NOT_CONNECTED" };
    }
    try {
      entry.ws.send(JSON.stringify(payload));
      return { ok: true };
    } catch {
      return { ok: false, code: "BROWSER_INPUT_FAILED" };
    }
  }

  async runAction(sessionId: string, payload: BrowserActionPayload, cwd?: string): Promise<BrowserActionResponse> {
    const entry = await this.getOrCreate(sessionId);
    const env = this.envOf(entry);

    if (payload.action === "reconnect") {
      entry.error = undefined;
      entry.reconnectDelayMs = INITIAL_RECONNECT_MS;
      this.teardownSocket(entry);
      this.connectUpstream(entry);
      return this.statusOf(entry);
    }

    if (payload.action === "resize") {
      if (!entry.active) return this.statusOf(entry);
      await this.runCli(["set", "viewport", String(payload.width), String(payload.height)], env, cwd, 5_000);
      entry.viewport = { width: payload.width, height: payload.height };
      this.emitStatus(entry);
      return this.statusOf(entry);
    }

    if (payload.action === "inspect") {
      if (!entry.active) return this.statusOf(entry);
      const expr = `(() => {
        const el = document.elementFromPoint(${payload.x}, ${payload.y});
        if (!el) return null;
        const tag = el.tagName.toLowerCase();
        const id = el.id || undefined;
        const role = el.getAttribute("role") || undefined;
        const text = (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120) || undefined;
        const cls = typeof el.className === "string"
          ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).map(c => "." + c).join("")
          : "";
        const selector = id ? "#" + id : (tag + cls);
        const r = el.getBoundingClientRect();
        const rect = r && r.width > 0 && r.height > 0
          ? { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
          : undefined;
        const cs = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
        const styles = cs ? {
          color: cs.color || undefined,
          backgroundColor: cs.backgroundColor && cs.backgroundColor !== "rgba(0, 0, 0, 0)" ? cs.backgroundColor : undefined,
          fontSize: cs.fontSize || undefined,
        } : undefined;
        return JSON.stringify({ tag, id, role, text, selector, url: location.href, rect, styles });
      })()`;
      const outcome = await this.runCli(["eval", expr], env, cwd, 4_000);
      if (outcome.exitCode === 0) {
        try {
          const raw = outcome.stdout.trim();
          const first = JSON.parse(raw) as unknown;
          const parsed = typeof first === "string" ? JSON.parse(first) as unknown : first;
          if (isObjectRecord(parsed) && typeof parsed.tag === "string") {
            const rawRect = isObjectRecord(parsed.rect) ? parsed.rect : undefined;
            const rect: BrowserElementRect | undefined = rawRect
              && typeof rawRect.x === "number" && Number.isFinite(rawRect.x)
              && typeof rawRect.y === "number" && Number.isFinite(rawRect.y)
              && typeof rawRect.width === "number" && Number.isFinite(rawRect.width) && rawRect.width > 0
              && typeof rawRect.height === "number" && Number.isFinite(rawRect.height) && rawRect.height > 0
              ? {
                x: Math.round(rawRect.x),
                y: Math.round(rawRect.y),
                width: Math.round(rawRect.width),
                height: Math.round(rawRect.height),
              }
              : undefined;
            const rawStyles = isObjectRecord(parsed.styles) ? parsed.styles : undefined;
            const styles = rawStyles
              ? {
                ...(typeof rawStyles.color === "string" && rawStyles.color ? { color: rawStyles.color } : {}),
                ...(typeof rawStyles.backgroundColor === "string" && rawStyles.backgroundColor ? { backgroundColor: rawStyles.backgroundColor } : {}),
                ...(typeof rawStyles.fontSize === "string" && rawStyles.fontSize ? { fontSize: rawStyles.fontSize } : {}),
              }
              : undefined;
            const inspected: BrowserInspectedElement = {
              tag: parsed.tag,
              ...(typeof parsed.id === "string" && parsed.id ? { id: parsed.id } : {}),
              ...(typeof parsed.role === "string" && parsed.role ? { role: parsed.role } : {}),
              ...(typeof parsed.text === "string" && parsed.text ? { text: parsed.text } : {}),
              ...(typeof parsed.selector === "string" && parsed.selector ? { selector: parsed.selector } : {}),
              ...(typeof parsed.url === "string" && parsed.url ? { url: parsed.url } : {}),
              ...(rect ? { rect } : {}),
              ...(styles && Object.keys(styles).length > 0 ? { styles } : {}),
            };
            return { ...this.statusOf(entry), inspected };
          }
        } catch {
          // Ignore unparseable inspection result.
        }
      }
      return this.statusOf(entry);
    }

    if (payload.action === "console") {
      if (!entry.active) return { ...this.statusOf(entry), consoleEntries: [] };
      const [consoleRes, errorsRes] = await Promise.all([
        this.runCli(["console", "--json"], env, cwd, 4_000),
        this.runCli(["errors", "--json"], env, cwd, 4_000),
      ]);
      const entries = [
        ...(errorsRes.exitCode === 0 ? parseConsoleOutput(errorsRes.stdout, "pageerror") : []),
        ...(consoleRes.exitCode === 0 ? parseConsoleOutput(consoleRes.stdout, "console") : []),
      ].slice(-120);
      return { ...this.statusOf(entry), consoleEntries: entries };
    }

    if (payload.action === "clearConsole") {
      if (!entry.active) return { ...this.statusOf(entry), consoleEntries: [] };
      await Promise.all([
        this.runCli(["console", "--clear"], env, cwd, 3_000),
        this.runCli(["errors", "--clear"], env, cwd, 3_000),
      ]);
      return { ...this.statusOf(entry), consoleEntries: [] };
    }

    if (payload.action === "close") {
      entry.active = false;
      entry.state = "closed";
      entry.latestFrame = undefined;
      entry.error = undefined;
      this.teardownSocket(entry);
      this.emitStatus(entry);
      await this.runCli(["close"], env, cwd, 5_000);
      return this.statusOf(entry);
    }

    const args = payload.action === "navigate"
      ? ["open", payload.url]
      : [payload.action];

    entry.active = true;
    entry.state = entry.latestFrame ? "reconnecting" : "connecting";
    entry.error = undefined;
    entry.lastCommand = args.join(" ");
    entry.lastCommandAt = new Date().toISOString();
    if (payload.action === "navigate") entry.url = payload.url;
    this.emitStatus(entry);

    const outcome = await this.runCli(args, env, cwd, 20_000);
    if (outcome.exitCode !== 0) {
      entry.error = outcome.stderr.trim().slice(0, 240) || `agent-browser exited with code ${outcome.exitCode}`;
      if (outcome.exitCode === 127) {
        entry.active = false;
        entry.state = "idle";
      }
      this.emitStatus(entry);
      return this.statusOf(entry);
    }

    entry.reconnectDelayMs = INITIAL_RECONNECT_MS;
    this.connectUpstream(entry);
    if (payload.action === "navigate" && payload.width && payload.height) {
      const targetWidth = payload.width;
      const targetHeight = payload.height;
      void this.runCli(["set", "viewport", String(targetWidth), String(targetHeight)], env, cwd, 4_000)
        .then(res => {
          if (res.exitCode === 0) {
            entry.viewport = { width: targetWidth, height: targetHeight };
            this.emitStatus(entry);
          }
        })
        .catch(() => undefined);
    }
    this.schedulePageMetadataSync(entry, 350);
    return this.statusOf(entry);
  }

  closeSession(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    if (entry.syncTimer) clearTimeout(entry.syncTimer);
    this.teardownSocket(entry);
    this.entries.delete(sessionId);
  }

  closeAll(): void {
    for (const sessionId of [...this.entries.keys()]) {
      this.closeSession(sessionId);
    }
  }
}
