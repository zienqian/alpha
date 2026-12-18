import { subscribeSnapshots } from "./stream";
import type { ConnectionStatus } from "./application/session-gateway";
import type { SessionView } from "./api";
type SessionChatMessage = SessionView["state"]["messages"][number];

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

function sessionBrowserBase(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/browser`;
}

export async function getSessionBrowserStatus(
  sessionId: string,
  signal?: AbortSignal,
): Promise<BrowserSessionStatus> {
  const response = await fetch(sessionBrowserBase(sessionId), {
    method: "GET",
    signal,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`BROWSER_STATUS_FAILED_${response.status}`);
  }
  return await response.json() as BrowserSessionStatus;
}

export function subscribeSessionBrowser(
  sessionId: string,
  onEvent: (event: BrowserStreamEvent) => void,
  signal: AbortSignal,
  onConnection?: (status: ConnectionStatus) => void,
): Promise<void> {
  return subscribeSnapshots<BrowserStreamEvent>(
    `${sessionBrowserBase(sessionId)}/stream`,
    onEvent,
    signal,
    onConnection,
  );
}

export async function sendSessionBrowserInput(
  sessionId: string,
  payload: BrowserInputPayload,
): Promise<void> {
  await fetch(`${sessionBrowserBase(sessionId)}/input`, {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function runSessionBrowserAction(
  sessionId: string,
  payload: BrowserActionPayload,
): Promise<BrowserActionResponse> {
  const response = await fetch(`${sessionBrowserBase(sessionId)}/action`, {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(`BROWSER_ACTION_FAILED_${response.status}`);
  }
  return await response.json() as BrowserActionResponse;
}

export interface DetectedBrowserActivity {
  readonly hasActivity: boolean;
  readonly active: boolean;
  readonly runningCommand?: string;
  readonly lastCommand?: string;
  readonly commandCount: number;
}

export function isInteractiveBrowserCommand(command: string | undefined): boolean {
  if (!command) return false;
  const trimmed = command.trim();
  if (!/^agent-browser(?:\s|$)/i.test(trimmed)) return false;
  if (/^agent-browser\s+(?:--version|-v|--help|-h|skills\b|install\b|upgrade\b)/i.test(trimmed)) {
    return false;
  }
  return true;
}

export function detectSessionBrowserActivity(messages: readonly SessionChatMessage[] | undefined): DetectedBrowserActivity {
  if (!messages?.length) {
    return { hasActivity: false, active: false, commandCount: 0 };
  }
  let commandCount = 0;
  let lastCommand: string | undefined;
  let runningCommand: string | undefined;
  let lastWasClose = false;

  for (const message of messages) {
    const tool = message.tool;
    const rawCommand = tool?.command;
    if (!tool || tool.name !== "run_command" || !rawCommand || !isInteractiveBrowserCommand(rawCommand)) {
      continue;
    }
    const cmd = rawCommand.trim();
    commandCount++;
    lastCommand = cmd;
    const isClose = /\bclose(?:\s|$)/i.test(cmd);
    if (tool.status === "queued" || tool.status === "running") {
      runningCommand = cmd;
    }
    lastWasClose = isClose && tool.status === "succeeded";
  }

  return {
    hasActivity: commandCount > 0,
    active: commandCount > 0 && !lastWasClose,
    ...(runningCommand ? { runningCommand } : {}),
    ...(lastCommand ? { lastCommand } : {}),
    commandCount,
  };
}

const LOCAL_URL_REGEX = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{2,5})(?:\/[^\s"'`<>)\]}]*)?/gi;

/**
 * Extracts live local dev-server URLs mentioned in recent tool commands/outputs
 * so the In-App Browser empty state prioritizes real running services over guessed ports.
 */
export function detectSessionDevServerUrls(
  messages: readonly SessionChatMessage[] | undefined,
  limit = 4,
): readonly string[] {
  if (!messages?.length) return [];
  const seen = new Set<string>();
  const found: string[] = [];

  for (let i = messages.length - 1; i >= 0 && found.length < limit; i--) {
    const tool = messages[i]?.tool;
    if (!tool) continue;
    const sources = [tool.output, tool.command, tool.target].filter((value): value is string => Boolean(value));
    for (const source of sources) {
      LOCAL_URL_REGEX.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = LOCAL_URL_REGEX.exec(source)) !== null) {
        const raw = match[0].replace(/[.,;:!?]+$/, "");
        try {
          const parsed = new URL(raw);
          const port = Number(parsed.port);
          // Skip high ephemeral CDP/stream ports (e.g. 19000+) and non-HTTP ports.
          if (!Number.isFinite(port) || port < 80 || port >= 19000) continue;
          const normalizedHost = parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]"
            ? "localhost"
            : parsed.hostname;
          const compact = `${normalizedHost}:${parsed.port}${parsed.pathname === "/" ? "" : parsed.pathname}`;
          if (!seen.has(compact)) {
            seen.add(compact);
            found.push(compact);
            if (found.length >= limit) break;
          }
        } catch {
          // Ignore malformed URL matches.
        }
      }
      if (found.length >= limit) break;
    }
  }

  return found;
}
