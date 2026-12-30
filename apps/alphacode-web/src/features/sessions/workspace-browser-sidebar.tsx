import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Camera,
  Check,
  CornerDownLeft,
  ExternalLink,
  Hand,
  Maximize2,
  MessageSquarePlus,
  Monitor,
  MoreHorizontal,
  Plus,
  Power,
  RefreshCw,
  RotateCw,
  Smartphone,
  Tablet,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { AnimatedToolIcon } from "@/components/ui/animated-tool-icon";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import { sessionKeys } from "./application/session-cache";
import type { SessionView } from "./api";
import {
  detectSessionBrowserActivity,
  detectSessionDevServerUrls,
  isInteractiveBrowserCommand,
  runSessionBrowserAction,
  sendSessionBrowserInput,
  subscribeSessionBrowser,
  type BrowserActionPayload,
  type BrowserConsoleEntry,
  type BrowserInputPayload,
  type BrowserInspectedElement,
  type BrowserSessionStatus,
  type BrowserViewportFrame,
} from "./browser-api";
import { isRasterImage } from "@/components/ai-elements/attachment-list";
import { formatAttachmentRef } from "@/lib/attachment-refs";
import { emptyDraft, useSharedWorkspace } from "./workspace-state";

type ViewportPreset = "fit" | "desktop" | "tablet" | "mobile";
type ConsoleFilter = "all" | "errors";

interface BrowserCommentPin {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly element: BrowserInspectedElement;
  readonly text: string;
}

const MIN_SIDEBAR_WIDTH = 380;
const MAX_SIDEBAR_WIDTH = 1040;
const DEFAULT_SIDEBAR_WIDTH = 560;
const MOVE_THROTTLE_MS = 45;
const RESIZE_DEBOUNCE_MS = 240;
const QUICK_URLS = ["localhost:3000", "localhost:5173", "localhost:8080", "localhost:4173"] as const;

function modifierMask(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
}

function mouseButtonOf(button: number): "left" | "middle" | "right" {
  if (button === 1) return "middle";
  if (button === 2) return "right";
  return "left";
}

function formatCompactUrl(raw: string | undefined): string {
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    const host = parsed.host;
    const path = parsed.pathname === "/" && !parsed.search && !parsed.hash
      ? ""
      : `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return `${host}${path}`;
  } catch {
    return raw;
  }
}

function mapViewportCoordinates(
  clientX: number,
  clientY: number,
  img: HTMLImageElement,
  deviceWidth: number,
  deviceHeight: number,
): { x: number; y: number } | undefined {
  const rect = img.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || deviceWidth <= 0 || deviceHeight <= 0) return undefined;
  const x = Math.round(((clientX - rect.left) / rect.width) * deviceWidth);
  const y = Math.round(((clientY - rect.top) / rect.height) * deviceHeight);
  return {
    x: Math.max(0, Math.min(deviceWidth, x)),
    y: Math.max(0, Math.min(deviceHeight, y)),
  };
}

function base64ToJpegFile(base64: string, filename: string): File | undefined {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new File([bytes], filename, { type: "image/jpeg" });
  } catch {
    return undefined;
  }
}

async function createViewportScreenshotFile(
  frame: BrowserViewportFrame,
  pins: readonly BrowserCommentPin[],
): Promise<File | undefined> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(11, 19);
  const filename = pins.length > 0 ? `browser-annotated-${stamp}.jpg` : `browser-screenshot-${stamp}.jpg`;
  const rawFile = base64ToJpegFile(frame.data, filename);
  if (pins.length === 0 || typeof document === "undefined" || typeof Image === "undefined") {
    return rawFile;
  }
  try {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return rawFile;

    const img = await new Promise<HTMLImageElement | null>(resolve => {
      const el = new Image();
      const timer = setTimeout(() => resolve(null), 1000);
      el.onload = () => { clearTimeout(timer); resolve(el); };
      el.onerror = () => { clearTimeout(timer); resolve(null); };
      el.src = `data:image/jpeg;base64,${frame.data}`;
    });
    if (!img) return rawFile;

    const width = img.naturalWidth || frame.metadata.deviceWidth;
    const height = img.naturalHeight || frame.metadata.deviceHeight;
    if (width <= 0 || height <= 0) return rawFile;

    canvas.width = width;
    canvas.height = height;

    ctx.drawImage(img, 0, 0, width, height);
    const scaleX = width / Math.max(1, frame.metadata.deviceWidth);
    const scaleY = height / Math.max(1, frame.metadata.deviceHeight);

    pins.forEach((pin, idx) => {
      const rect = pin.element.rect;
      if (rect) {
        const rx = rect.x * scaleX;
        const ry = rect.y * scaleY;
        const rw = rect.width * scaleX;
        const rh = rect.height * scaleY;
        ctx.fillStyle = "rgba(23, 23, 23, 0.12)";
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeStyle = "#171717";
        ctx.lineWidth = Math.max(2, Math.round(2 * scaleX));
        ctx.strokeRect(rx, ry, rw, rh);
      }
      const badgeX = (rect ? rect.x : pin.x) * scaleX;
      const badgeY = (rect ? rect.y : pin.y) * scaleY;
      const radius = Math.max(11, Math.round(12 * scaleX));
      ctx.beginPath();
      ctx.arc(badgeX, badgeY, radius, 0, Math.PI * 2);
      ctx.fillStyle = "#171717";
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      const badgeFontPx = Math.max(11, Math.round(12 * scaleX));
      ctx.font = ["600", `${badgeFontPx}px`, "sans-serif"].join(" ");
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(idx + 1), badgeX, badgeY + 0.5);
    });

    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", 0.9));
    return blob ? new File([blob], filename, { type: "image/jpeg" }) : rawFile;
  } catch {
    return rawFile;
  }
}

function formatCommentPinsForPrompt(pins: readonly BrowserCommentPin[], fallbackUrl?: string): string {
  const lines = pins.map((pin, index) => {
    const el = pin.element;
    const selector = el.selector || el.tag;
    const clippedText = el.text && el.text.length > 56 ? `${el.text.slice(0, 56).trimEnd()}…` : el.text;
    const textPart = clippedText ? ` "${clippedText}"` : "";
    const urlPart = formatCompactUrl(el.url || fallbackUrl);
    const loc = urlPart ? ` @ ${urlPart}` : "";
    const rectPart = el.rect ? ` (${el.rect.width}×${el.rect.height})` : "";
    const styleHints = [
      el.styles?.fontSize ? `font:${el.styles.fontSize}` : "",
      el.styles?.color ? `color:${el.styles.color}` : "",
      el.styles?.backgroundColor ? `bg:${el.styles.backgroundColor}` : "",
    ].filter(Boolean).join(", ");
    const styleSuffix = styleHints ? ` [${styleHints}]` : "";
    const header = `\`[Browser #${index + 1}: ${selector}${textPart}${rectPart}${loc}]\`${styleSuffix}`;
    return pin.text.trim() ? `${header}\n${pin.text.trim()}` : header;
  });
  return lines.join("\n\n");
}

function formatPinTargetLabel(el: BrowserInspectedElement): string {
  const selector = el.selector || el.tag;
  if (!el.text) return selector;
  const compact = el.text.length > 28 ? `${el.text.slice(0, 28)}…` : el.text;
  return `${selector} · "${compact}"`;
}

type BrowserAgentPhase = "running" | "working" | "idle" | "waiting";

interface BrowserAgentStep {
  readonly id: string;
  readonly command: string;
  readonly status: string;
}

/** Last few agent-browser commands from the transcript, newest first. */
function collectRecentBrowserSteps(
  messages: readonly SessionView["state"]["messages"][number][] | undefined,
  limit = 3,
): readonly BrowserAgentStep[] {
  if (!messages?.length) return [];
  const steps: BrowserAgentStep[] = [];
  for (const message of messages) {
    const tool = message.tool;
    const command = tool?.command;
    if (!tool || tool.name !== "run_command" || !command || !isInteractiveBrowserCommand(command)) continue;
    steps.push({ id: message.id, command: command.trim(), status: tool.status });
  }
  return steps.slice(-limit).reverse();
}

/** Localized "3 分钟前" label; undefined when the timestamp is missing or just now. */
function formatRelativeTime(iso: string | undefined, locale: string): string | undefined {
  if (!iso) return undefined;
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return undefined;
  const seconds = Math.round((timestamp - Date.now()) / 1000);
  if (Math.abs(seconds) < 45) return undefined;
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  for (const [unit, unitSeconds] of [["day", 86_400], ["hour", 3_600], ["minute", 60]] as const) {
    if (Math.abs(seconds) >= unitSeconds) return formatter.format(Math.round(seconds / unitSeconds), unit);
  }
  return formatter.format(seconds, "second");
}

/** Ticks once a second while a browser command runs so the status bar shows live elapsed time. */
function useAgentElapsedSeconds(command: string | undefined): number {
  const [elapsed, setElapsed] = useState<{ command?: string; seconds: number }>({ seconds: 0 });
  useEffect(() => {
    if (!command) return;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      setElapsed({ command, seconds: Math.max(0, Math.round((Date.now() - startedAt) / 1000)) });
    }, 1000);
    return () => clearInterval(timer);
  }, [command]);
  return command && elapsed.command === command ? elapsed.seconds : 0;
}

/**
 * Always-visible strip that answers "is the agent acting right now?".
 * Running commands pulse in warning tone; an idle agent settles to success.
 */
function BrowserAgentStatusBar({
  phase,
  command,
  meta,
  onTakeover,
  onResume,
}: {
  phase: BrowserAgentPhase;
  command?: string;
  meta?: string;
  onTakeover?: () => void;
  onResume?: () => void;
}) {
  const { t } = useTranslation();
  const label = phase === "running"
    ? t("sessions:browser.agentRunning")
    : phase === "working"
      ? t("sessions:browser.agentWorking")
      : phase === "idle"
        ? t("sessions:browser.agentIdle")
        : t("sessions:browser.agentWaiting");

  return (
    <div
      aria-label={t("sessions:browser.agentStatusLabel")}
      data-phase={phase}
      className={cn(
        "flex h-8 shrink-0 items-center gap-2 border-b px-2.5 transition-colors duration-150",
        phase === "running" && "border-status-warning-border/70 bg-status-warning-bg/55",
        phase === "working" && "border-status-warning-border/50 bg-status-warning-bg/35",
        phase === "idle" && "border-status-success-border/60 bg-status-success-bg/40",
        phase === "waiting" && "border-separator/80 bg-surface-sunken/85",
      )}
    >
      <span aria-hidden="true" className="relative flex size-1.5 shrink-0 items-center justify-center">
        {phase === "running" && (
          <span className="absolute inline-flex size-full rounded-full bg-status-warning/60 motion-safe:animate-ping" />
        )}
        <span
          className={cn(
            "relative inline-flex size-1.5 rounded-full transition-colors",
            phase === "running" && "bg-status-warning",
            phase === "working" && "bg-status-warning/75 motion-safe:animate-pulse",
            phase === "idle" && "bg-status-success",
            phase === "waiting" && "bg-muted-foreground/45",
          )}
        />
      </span>
      <span
        role="status"
        className={cn(
          "shrink-0 text-[11px] font-medium",
          phase === "running" && "text-status-warning",
          phase === "working" && "text-foreground",
          phase === "idle" && "text-status-success",
          phase === "waiting" && "text-muted-foreground",
        )}
      >
        {label}
      </span>
      {command && (
        <code
          title={command}
          className="min-w-0 flex-1 truncate rounded-md border border-border/60 bg-background/80 px-1.5 py-0.5 font-mono text-[10.5px] text-foreground/85 dark:bg-card/80"
        >
          {command}
        </code>
      )}
      <div className="ms-auto flex shrink-0 items-center gap-1.5">
        {meta && (
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
            {meta}
          </span>
        )}
        {onTakeover && (
          <button
            type="button"
            onClick={onTakeover}
            className="inline-flex h-5.5 items-center gap-1 rounded-md border border-status-warning-border bg-background/90 px-2 text-[11px] font-medium text-status-warning transition-colors hover:bg-status-warning-bg focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            <Hand className="size-3" aria-hidden="true" />
            <span>{t("sessions:browser.takeover")}</span>
          </button>
        )}
        {!onTakeover && onResume && (
          <button
            type="button"
            onClick={onResume}
            className="inline-flex h-5.5 items-center gap-1 rounded-md bg-foreground px-2 text-[11px] font-medium text-background transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            <CornerDownLeft className="size-3" aria-hidden="true" />
            <span>{t("sessions:browser.resumeAgent")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Top-right session toolbar button for toggling the docked In-App Browser sidebar.
 * Displays a subtle live emerald dot whenever `agent-browser` is active in the session.
 */
export function WorkspaceBrowserControl({ sessionId }: { sessionId?: string }) {
  const { t } = useTranslation();
  const shared = useSharedWorkspace();

  const activeSessionId = sessionId ?? shared.selectedSessionId;
  const isLocal = shared.localSessions.some(item => item.id === activeSessionId);
  const { data: cachedView } = useQuery<SessionView | undefined>({
    queryKey: sessionKeys.detail(isLocal ? undefined : activeSessionId),
    queryFn: () => undefined,
    enabled: false,
  });
  const activity = useMemo(
    () => detectSessionBrowserActivity(cachedView?.state.messages),
    [cachedView?.state.messages],
  );

  if (!activeSessionId || isLocal) return null;

  const isOpen = shared.browserSheetOpen;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-pressed={isOpen}
          aria-label={t("sessions:browser.toggleSidebar")}
          onClick={() => shared.setBrowserSheetOpen(previous => {
            const next = !previous;
            if (next) {
              shared.setDiffSheetOpen(false);
              shared.setBackgroundTasksSheetOpen(false);
            } else {
              shared.dismissBrowserAutoOpen(activeSessionId);
            }
            return next;
          })}
          className={cn(
            "relative text-muted-foreground hover:text-foreground",
            isOpen && "bg-accent text-foreground",
          )}
        >
          <AnimatedToolIcon kind="browser" active={Boolean(activity.runningCommand)} className="size-icon" />
          {activity.active && (
            <span
              aria-hidden="true"
              className={cn(
                "absolute end-1 top-1 size-1.5 rounded-full bg-status-success",
                activity.runningCommand && "motion-safe:animate-pulse",
              )}
            />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{t("sessions:browser.toggleSidebar")}</TooltipContent>
    </Tooltip>
  );
}

interface WorkspaceBrowserSidebarProps {
  open: boolean;
  onClose: () => void;
  sessionId?: string;
  messages?: readonly SessionView["state"]["messages"][number][];
  busy?: boolean;
  onCancelRun?: () => void;
  canCancelRun?: boolean;
  onResumeAgent?: (prompt: string) => void;
  canResumeAgent?: boolean;
}

export function WorkspaceBrowserSidebar(props: WorkspaceBrowserSidebarProps) {
  const [preset, setPreset] = useState<ViewportPreset>("fit");
  const [consoleFilter, setConsoleFilter] = useState<ConsoleFilter>("all");
  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_SIDEBAR_WIDTH);

  return (
    <WorkspaceBrowserSidebarSession
      key={props.sessionId ?? "__none__"}
      {...props}
      preset={preset}
      setPreset={setPreset}
      consoleFilter={consoleFilter}
      setConsoleFilter={setConsoleFilter}
      sidebarWidth={sidebarWidth}
      setSidebarWidth={setSidebarWidth}
    />
  );
}

function WorkspaceBrowserSidebarSession({
  open,
  onClose,
  sessionId,
  messages,
  busy = false,
  onCancelRun,
  canCancelRun = false,
  onResumeAgent,
  canResumeAgent = false,
  preset,
  setPreset,
  consoleFilter,
  setConsoleFilter,
  sidebarWidth,
  setSidebarWidth,
}: WorkspaceBrowserSidebarProps & {
  preset: ViewportPreset;
  setPreset: (next: ViewportPreset) => void;
  consoleFilter: ConsoleFilter;
  setConsoleFilter: (next: ConsoleFilter) => void;
  sidebarWidth: number;
  setSidebarWidth: (next: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const shared = useSharedWorkspace();
  const [status, setStatus] = useState<BrowserSessionStatus | undefined>(undefined);
  const [frame, setFrame] = useState<BrowserViewportFrame | undefined>(undefined);
  const [addressDraft, setAddressDraft] = useState("");
  const [editingAddress, setEditingAddress] = useState(false);
  const [commentMode, setCommentMode] = useState(false);
  const [pins, setPins] = useState<BrowserCommentPin[]>([]);
  const [activePinId, setActivePinId] = useState<string | null>(null);
  const [screenshotJustCaptured, setScreenshotJustCaptured] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [consoleEntries, setConsoleEntries] = useState<readonly BrowserConsoleEntry[]>([]);
  const [consoleLoading, setConsoleLoading] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const [localError, setLocalError] = useState<string | undefined>(undefined);

  const imageRef = useRef<HTMLImageElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const commentTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const screenshotTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastMoveAtRef = useRef(0);
  const lastRequestedSizeRef = useRef<{ width: number; height: number } | null>(null);
  const resizeStateRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const activity = useMemo(() => detectSessionBrowserActivity(messages), [messages]);
  const detectedUrls = useMemo(() => detectSessionDevServerUrls(messages), [messages]);
  const recentSteps = useMemo(() => collectRecentBrowserSteps(messages), [messages]);
  const runningElapsed = useAgentElapsedSeconds(activity.runningCommand);
  const agentPhase: BrowserAgentPhase = activity.runningCommand
    ? "running"
    : busy
      ? "working"
      : activity.hasActivity
        ? "idle"
        : "waiting";
  const lastActionLabel = formatRelativeTime(status?.lastCommandAt, i18n.language);
  const agentMeta = agentPhase === "running"
    ? t("sessions:browser.agentElapsed", { seconds: runningElapsed })
    : lastActionLabel
      ? t("sessions:browser.lastAction", { when: lastActionLabel })
      : activity.commandCount > 0
        ? t("sessions:browser.stepsCount", { count: activity.commandCount })
        : undefined;
  const isLive = status?.state === "live";
  const isConnecting = status?.state === "connecting" || status?.state === "reconnecting";
  const activePin = useMemo(() => pins.find(pin => pin.id === activePinId), [pins, activePinId]);
  const errorEntries = useMemo(() => consoleEntries.filter(entry => entry.level === "error"), [consoleEntries]);
  const visibleConsoleEntries = useMemo(
    () => (consoleFilter === "errors" ? errorEntries : consoleEntries),
    [consoleFilter, consoleEntries, errorEntries],
  );

  useEffect(() => () => {
    if (screenshotTimerRef.current) clearTimeout(screenshotTimerRef.current);
  }, []);

  // Subscribe to live viewport SSE frames while the sidebar is open.
  useEffect(() => {
    if (!open || !sessionId) return;
    const controller = new AbortController();
    void subscribeSessionBrowser(
      sessionId,
      event => {
        if (controller.signal.aborted) return;
        setStatus(event.status);
        if (event.status.state !== "live") {
          setCommentMode(false);
          setActivePinId(null);
        }
        if (event.type === "frame") {
          setFrame(event.frame);
        } else if (!event.status.hasFrame && event.status.state === "closed") {
          setFrame(undefined);
        }
      },
      controller.signal,
    );
    return () => {
      controller.abort();
    };
  }, [open, sessionId]);

  // Auto-focus inline comment textarea when a pin popover opens.
  useEffect(() => {
    if (!activePinId) return;
    const id = requestAnimationFrame(() => commentTextareaRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [activePinId]);

  const measurePanelSize = useCallback((): { width: number; height: number } | undefined => {
    const el = viewportRef.current;
    if (!el) return undefined;
    const rect = el.getBoundingClientRect();
    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    if (width < 200 || height < 200) return undefined;
    return {
      width: Math.max(320, Math.min(2560, width)),
      height: Math.max(320, Math.min(2000, height)),
    };
  }, []);

  const targetViewportForPreset = useCallback((mode: ViewportPreset): { width: number; height: number } | undefined => {
    if (mode === "mobile") return { width: 390, height: 844 };
    if (mode === "tablet") return { width: 768, height: 1024 };
    if (mode === "desktop") return { width: 1280, height: 800 };
    return measurePanelSize();
  }, [measurePanelSize]);

  // Automatically fit Chromium viewport to the docked sidebar dimensions so the page fills edge-to-edge.
  useEffect(() => {
    if (!open || !sessionId || !isLive) return;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const syncSize = () => {
      const target = targetViewportForPreset(preset);
      if (!target) return;
      const last = lastRequestedSizeRef.current;
      if (last && Math.abs(last.width - target.width) < 12 && Math.abs(last.height - target.height) < 12) {
        return;
      }
      const current = status?.viewport;
      if (current && Math.abs(current.width - target.width) < 12 && Math.abs(current.height - target.height) < 12) {
        lastRequestedSizeRef.current = target;
        return;
      }
      lastRequestedSizeRef.current = target;
      void runSessionBrowserAction(sessionId, { action: "resize", width: target.width, height: target.height }).catch(() => undefined);
    };

    const scheduleSync = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(syncSize, RESIZE_DEBOUNCE_MS);
    };

    scheduleSync();
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined" || preset !== "fit") {
      return () => { if (timer) clearTimeout(timer); };
    }
    const observer = new ResizeObserver(scheduleSync);
    observer.observe(el);
    return () => {
      if (timer) clearTimeout(timer);
      observer.disconnect();
    };
  }, [open, sessionId, isLive, preset, status?.viewport, targetViewportForPreset]);

  const dispatchInput = useCallback((payload: BrowserInputPayload) => {
    if (!sessionId || !isLive || commentMode || activePinId) return;
    void sendSessionBrowserInput(sessionId, payload).catch(() => undefined);
  }, [sessionId, isLive, commentMode, activePinId]);

  const handleAction = useCallback(async (payload: BrowserActionPayload) => {
    if (!sessionId || actionPending) return undefined;
    setActionPending(true);
    setLocalError(undefined);
    try {
      const next = await runSessionBrowserAction(sessionId, payload);
      setStatus(next);
      if (next.state !== "live") {
        setCommentMode(false);
        setActivePinId(null);
      }
      if (payload.action === "close") {
        setFrame(undefined);
        setCommentMode(false);
        setPins([]);
        setActivePinId(null);
        setConsoleEntries([]);
        lastRequestedSizeRef.current = null;
      }
      if (next.error) setLocalError(next.error);
      return next;
    } catch {
      setLocalError(t("sessions:browser.actionFailed"));
      return undefined;
    } finally {
      setActionPending(false);
    }
  }, [sessionId, actionPending, t]);

  const refreshConsole = useCallback(async () => {
    if (!sessionId || !status?.active) return;
    setConsoleLoading(true);
    try {
      const res = await runSessionBrowserAction(sessionId, { action: "console" });
      setConsoleEntries(res.consoleEntries ?? []);
    } catch {
      // Ignore transient console fetch errors.
    } finally {
      setConsoleLoading(false);
    }
  }, [sessionId, status?.active]);

  const clearConsole = useCallback(async () => {
    if (!sessionId || !status?.active) return;
    setConsoleLoading(true);
    try {
      await runSessionBrowserAction(sessionId, { action: "clearConsole" });
      setConsoleEntries([]);
    } catch {
      // Ignore clear failure.
    } finally {
      setConsoleLoading(false);
    }
  }, [sessionId, status?.active]);

  useEffect(() => {
    if (!consoleOpen || !isLive || !sessionId) return;
    let cancelled = false;
    void runSessionBrowserAction(sessionId, { action: "console" })
      .then(res => {
        if (!cancelled) setConsoleEntries(res.consoleEntries ?? []);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [consoleOpen, isLive, sessionId]);

  // Gently poll console entries while the live browser panel is open so error counts surface even when the console drawer is closed.
  useEffect(() => {
    if (!open || !isLive || !sessionId) return;
    const timer = window.setInterval(() => {
      void runSessionBrowserAction(sessionId, { action: "console" })
        .then(res => setConsoleEntries(res.consoleEntries ?? []))
        .catch(() => undefined);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [open, isLive, sessionId]);

  const handleResumeAgent = useCallback(() => {
    if (!onResumeAgent || !canResumeAgent) return;
    const urlLabel = status?.url ? formatCompactUrl(status.url) : t("sessions:browser.title");
    const prompt = status?.title
      ? t("sessions:browser.resumePromptWithTitle", { title: status.title, url: urlLabel })
      : t("sessions:browser.resumePrompt", { url: urlLabel });
    onResumeAgent(prompt);
  }, [onResumeAgent, canResumeAgent, status?.url, status?.title, t]);

  const navigateTo = useCallback((rawUrl: string) => {
    const trimmed = rawUrl.trim();
    if (!trimmed) return;
    const size = targetViewportForPreset(preset);
    setEditingAddress(false);
    setPins([]);
    setActivePinId(null);
    addressInputRef.current?.blur();
    void handleAction({
      action: "navigate",
      url: trimmed,
      ...(size ? { width: size.width, height: size.height } : {}),
    });
  }, [handleAction, preset, targetViewportForPreset]);

  const handleAddressSubmit = useCallback((event: React.FormEvent) => {
    event.preventDefault();
    navigateTo(editingAddress ? addressDraft : (status?.url ?? addressDraft));
  }, [editingAddress, addressDraft, status?.url, navigateTo]);

  const selectPreset = useCallback((next: ViewportPreset) => {
    setPreset(next);
    lastRequestedSizeRef.current = null;
    setMoreMenuOpen(false);
  }, [setPreset]);

  const deviceWidth = frame?.metadata.deviceWidth ?? status?.viewport?.width ?? 1280;
  const deviceHeight = frame?.metadata.deviceHeight ?? status?.viewport?.height ?? 720;

  const insertDraftUpdate = useCallback((textToAppend: string | undefined, file?: File) => {
    if (!sessionId) return;
    shared.draftStore.set(previous => {
      const current = previous[sessionId] ?? emptyDraft;
      const newAttachment = file ? { id: crypto.randomUUID(), file, status: "idle" as const } : undefined;
      const imageRef = newAttachment && isRasterImage(newAttachment.file.type, newAttachment.file.name)
        ? formatAttachmentRef(newAttachment.id, newAttachment.file.name)
        : undefined;
      const appendedBlock = [textToAppend, imageRef].filter(Boolean).join("\n\n");
      const nextText = appendedBlock
        ? (current.text.trim() ? `${current.text.trimEnd()}\n\n${appendedBlock}` : appendedBlock)
        : current.text;
      const nextAttachments = newAttachment
        ? [...current.attachments, newAttachment]
        : current.attachments;
      return {
        ...previous,
        [sessionId]: { ...current, text: nextText, attachments: nextAttachments },
      };
    });
    shared.setFocusTarget(previous => ({ sessionId, count: previous.count + 1 }));
  }, [sessionId, shared]);

  const handleCaptureScreenshot = useCallback(async () => {
    if (!sessionId || !frame) return;
    const file = await createViewportScreenshotFile(frame, pins);
    if (!file) return;
    insertDraftUpdate(undefined, file);
    setScreenshotJustCaptured(true);
    if (screenshotTimerRef.current) clearTimeout(screenshotTimerRef.current);
    screenshotTimerRef.current = setTimeout(() => setScreenshotJustCaptured(false), 1600);
  }, [sessionId, frame, pins, insertDraftUpdate]);

  const handleSendPinsToChat = useCallback(async (pinsToSend: readonly BrowserCommentPin[]) => {
    if (!sessionId || pinsToSend.length === 0) return;
    const prompt = formatCommentPinsForPrompt(pinsToSend, status?.url);
    const screenshot = frame ? await createViewportScreenshotFile(frame, pinsToSend) : undefined;
    insertDraftUpdate(prompt, screenshot);
    setPins([]);
    setActivePinId(null);
    setCommentMode(false);
  }, [sessionId, status?.url, frame, insertDraftUpdate]);

  const handleSendConsoleErrorsToChat = useCallback(() => {
    if (!sessionId || errorEntries.length === 0) return;
    const loc = formatCompactUrl(status?.url);
    const header = loc
      ? t("sessions:browser.consoleErrorsHeaderWithUrl", { url: loc })
      : t("sessions:browser.consoleErrorsHeader");
    const body = errorEntries.slice(0, 12).map(entry => `- ${entry.text}`).join("\n");
    insertDraftUpdate(`${header}\n\`\`\`\n${body}\n\`\`\``);
  }, [sessionId, errorEntries, status?.url, insertDraftUpdate, t]);

  const handleInspectClick = useCallback(async (x: number, y: number) => {
    if (!sessionId) return;
    const res = await handleAction({ action: "inspect", x, y });
    const inspected = res?.inspected;
    if (!inspected) return;
    const id = crypto.randomUUID();
    const nextPin: BrowserCommentPin = { id, x, y, element: inspected, text: "" };
    setPins(previous => [...previous, nextPin]);
    setActivePinId(id);
  }, [sessionId, handleAction]);

  const updateActivePinText = useCallback((value: string) => {
    if (!activePinId) return;
    setPins(previous => previous.map(pin => (pin.id === activePinId ? { ...pin, text: value } : pin)));
  }, [activePinId]);

  const removePin = useCallback((id: string) => {
    setPins(previous => previous.filter(pin => pin.id !== id));
    setActivePinId(previous => (previous === id ? null : previous));
  }, []);

  const handleMouseDown = useCallback((event: ReactMouseEvent<HTMLImageElement>) => {
    if (!isLive || !imageRef.current) return;
    event.preventDefault();
    viewportRef.current?.focus();
    const coords = mapViewportCoordinates(event.clientX, event.clientY, imageRef.current, deviceWidth, deviceHeight);
    if (!coords) return;
    if (commentMode) {
      void handleInspectClick(coords.x, coords.y);
      return;
    }
    if (activePinId) {
      setActivePinId(null);
      return;
    }
    dispatchInput({
      type: "input_mouse",
      eventType: "mousePressed",
      x: coords.x,
      y: coords.y,
      button: mouseButtonOf(event.button),
      clickCount: event.detail || 1,
      modifiers: modifierMask(event),
    });
  }, [isLive, commentMode, activePinId, deviceWidth, deviceHeight, handleInspectClick, dispatchInput]);

  const handleMouseUp = useCallback((event: ReactMouseEvent<HTMLImageElement>) => {
    if (!isLive || commentMode || activePinId || !imageRef.current) return;
    event.preventDefault();
    const coords = mapViewportCoordinates(event.clientX, event.clientY, imageRef.current, deviceWidth, deviceHeight);
    if (!coords) return;
    dispatchInput({
      type: "input_mouse",
      eventType: "mouseReleased",
      x: coords.x,
      y: coords.y,
      button: mouseButtonOf(event.button),
      clickCount: 1,
      modifiers: modifierMask(event),
    });
  }, [isLive, commentMode, activePinId, deviceWidth, deviceHeight, dispatchInput]);

  const handleMouseMove = useCallback((event: ReactMouseEvent<HTMLImageElement>) => {
    if (!isLive || commentMode || activePinId || !imageRef.current) return;
    const now = performance.now();
    if (now - lastMoveAtRef.current < MOVE_THROTTLE_MS) return;
    lastMoveAtRef.current = now;
    const coords = mapViewportCoordinates(event.clientX, event.clientY, imageRef.current, deviceWidth, deviceHeight);
    if (!coords) return;
    dispatchInput({
      type: "input_mouse",
      eventType: "mouseMoved",
      x: coords.x,
      y: coords.y,
      modifiers: modifierMask(event),
    });
  }, [isLive, commentMode, activePinId, deviceWidth, deviceHeight, dispatchInput]);

  const handleWheel = useCallback((event: ReactWheelEvent<HTMLImageElement>) => {
    if (!isLive || commentMode || activePinId || !imageRef.current) return;
    event.preventDefault();
    const coords = mapViewportCoordinates(event.clientX, event.clientY, imageRef.current, deviceWidth, deviceHeight);
    if (!coords) return;
    dispatchInput({
      type: "input_mouse",
      eventType: "mouseWheel",
      x: coords.x,
      y: coords.y,
      deltaX: Math.round(event.deltaX),
      deltaY: Math.round(event.deltaY),
      modifiers: modifierMask(event),
    });
  }, [isLive, commentMode, activePinId, deviceWidth, deviceHeight, dispatchInput]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if ((commentMode || activePinId) && event.key === "Escape") {
      event.preventDefault();
      if (activePinId) {
        const current = pins.find(pin => pin.id === activePinId);
        if (current && !current.text.trim()) {
          removePin(activePinId);
        } else {
          setActivePinId(null);
        }
      } else {
        setCommentMode(false);
      }
      return;
    }
    if (!isLive || commentMode || activePinId) return;
    event.preventDefault();
    const modifiers = modifierMask(event);
    dispatchInput({
      type: "input_keyboard",
      eventType: "keyDown",
      key: event.key,
      code: event.code,
      modifiers,
    });
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      dispatchInput({
        type: "input_keyboard",
        eventType: "char",
        text: event.key,
        modifiers,
      });
    }
  }, [isLive, commentMode, activePinId, pins, removePin, dispatchInput]);

  const handleKeyUp = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!isLive || commentMode || activePinId) return;
    event.preventDefault();
    dispatchInput({
      type: "input_keyboard",
      eventType: "keyUp",
      key: event.key,
      code: event.code,
      modifiers: modifierMask(event),
    });
  }, [isLive, commentMode, activePinId, dispatchInput]);

  const handleResizeStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    resizeStateRef.current = { startX: event.clientX, startWidth: sidebarWidth };
    const handleMove = (moveEvent: PointerEvent) => {
      const state = resizeStateRef.current;
      if (!state) return;
      const delta = state.startX - moveEvent.clientX;
      setSidebarWidth(Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, state.startWidth + delta)));
    };
    const handleEnd = () => {
      resizeStateRef.current = null;
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleEnd);
    };
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleEnd);
  }, [sidebarWidth, setSidebarWidth]);

  if (!open || !sessionId) return null;

  const displayError = localError ?? status?.error;
  const addressDisplayValue = editingAddress ? addressDraft : (status?.url ? formatCompactUrl(status.url) : addressDraft);
  const externalHref = status?.url && /^https?:\/\//i.test(status.url) ? status.url : undefined;
  const showLoadingBar = actionPending || isConnecting;

  const activePinAnchorPercent = activePin
    ? {
      x: Math.min(100, Math.max(0, ((activePin.element.rect ? activePin.element.rect.x + activePin.element.rect.width / 2 : activePin.x) / Math.max(1, deviceWidth)) * 100)),
      y: Math.min(100, Math.max(0, ((activePin.element.rect ? activePin.element.rect.y + activePin.element.rect.height : activePin.y) / Math.max(1, deviceHeight)) * 100)),
      topY: Math.min(100, Math.max(0, ((activePin.element.rect ? activePin.element.rect.y : activePin.y) / Math.max(1, deviceHeight)) * 100)),
    }
    : undefined;

  const popoverStyle: CSSProperties | undefined = activePinAnchorPercent
    ? {
      left: `${Math.min(72, Math.max(28, activePinAnchorPercent.x))}%`,
      ...(activePinAnchorPercent.y > 62
        ? { bottom: `${Math.min(92, Math.max(8, 100 - activePinAnchorPercent.topY + 2))}%` }
        : { top: `${Math.min(82, Math.max(8, activePinAnchorPercent.y + 2))}%` }),
    }
    : undefined;

  return (
    <aside
      aria-label={t("sessions:browser.title")}
      style={{ "--browser-sidebar-width": `${sidebarWidth}px` } as CSSProperties}
      className="fixed inset-y-0 end-0 z-40 flex h-full w-full max-w-2xl flex-col border-s border-separator bg-background shadow-(--shadow-overlay) md:static md:z-auto md:w-(--browser-sidebar-width) md:max-w-none md:shrink-0 md:shadow-none"
    >
      <div className="relative flex h-full min-h-0 w-full flex-col">
        {/* Draggable left resize edge */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("sessions:browser.resize")}
          onPointerDown={handleResizeStart}
          className="absolute inset-y-0 start-0 z-20 hidden w-1.5 cursor-col-resize transition-colors hover:bg-primary/20 md:block"
        />

        {/* Single-row 40px Codex-aligned browser chrome (flush with SessionCanvas header) */}
        <div className="flex h-10 shrink-0 items-center gap-1 border-b border-separator bg-background px-2">
          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={actionPending || !status?.active}
                  aria-label={t("sessions:browser.back")}
                  onClick={() => void handleAction({ action: "back" })}
                  className="size-7 text-muted-foreground hover:text-foreground"
                >
                  <ArrowLeft className="size-3.5" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("sessions:browser.back")}</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={actionPending || !status?.active}
                  aria-label={t("sessions:browser.forward")}
                  onClick={() => void handleAction({ action: "forward" })}
                  className="size-7 text-muted-foreground hover:text-foreground"
                >
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("sessions:browser.forward")}</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={actionPending}
                  aria-label={status?.active ? t("sessions:browser.reload") : t("sessions:browser.reconnect")}
                  onClick={() => void handleAction({ action: status?.active ? "reload" : "reconnect" })}
                  className="size-7 text-muted-foreground hover:text-foreground"
                >
                  <RotateCw className={cn("size-3.5", showLoadingBar && "motion-safe:animate-spin")} aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{status?.active ? t("sessions:browser.reload") : t("sessions:browser.reconnect")}</TooltipContent>
            </Tooltip>
          </div>

          {/* Compact rounded Codex URL bar */}
          <form onSubmit={handleAddressSubmit} className="min-w-0 flex-1">
            <div className="flex h-7 min-w-0 items-center gap-2 rounded-lg border border-border/75 bg-surface-sunken/80 ps-2.5 pe-1.5 transition-colors hover:border-input hover:bg-muted/70 focus-within:border-ring/80 focus-within:bg-background focus-within:ring-2 focus-within:ring-ring/20">
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full transition-colors",
                  isLive && "bg-status-success",
                  isConnecting && "motion-safe:animate-pulse bg-status-warning",
                  !isLive && !isConnecting && "bg-muted-foreground/40",
                )}
              />
              <input
                ref={addressInputRef}
                type="text"
                value={addressDisplayValue}
                onFocus={event => {
                  setEditingAddress(true);
                  if (status?.url) setAddressDraft(status.url);
                  event.currentTarget.select();
                }}
                onBlur={() => setEditingAddress(false)}
                onKeyDown={event => {
                  if (event.key === "Escape") {
                    setEditingAddress(false);
                    if (status?.url) setAddressDraft(status.url);
                    event.currentTarget.blur();
                  }
                }}
                onChange={event => setAddressDraft(event.target.value)}
                placeholder={t("sessions:browser.urlPlaceholder")}
                aria-label={t("sessions:browser.urlLabel")}
                className="h-full min-w-0 flex-1 bg-transparent font-mono text-[11.5px] text-foreground placeholder:font-sans placeholder:text-muted-foreground/65 focus:outline-none"
              />
              {editingAddress && addressDraft.trim().length > 0 && (
                <button
                  type="submit"
                  aria-label={t("sessions:browser.urlLabel")}
                  onMouseDown={event => event.preventDefault()}
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-foreground text-background transition-opacity hover:opacity-85"
                >
                  <ArrowRight className="size-3" aria-hidden="true" />
                </button>
              )}
            </div>
          </form>

          {/* Right developer toolbar: Comment · Screenshot · Console · More · Close */}
          <div className="flex shrink-0 items-center gap-0.5">
            {isLive && (
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-pressed={commentMode}
                      aria-label={t("sessions:browser.commentElement")}
                      onClick={() => {
                        setCommentMode(previous => !previous);
                        setActivePinId(null);
                      }}
                      className={cn(
                        "relative size-7 text-muted-foreground hover:text-foreground",
                        commentMode && "bg-accent text-foreground hover:bg-accent/80",
                      )}
                    >
                      <MessageSquarePlus className="size-3.5" aria-hidden="true" />
                      {pins.length > 0 && (
                        <span className="absolute -end-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-[9px] font-semibold leading-none text-primary-foreground">
                          {pins.length}
                        </span>
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{t("sessions:browser.commentElement")}</TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={!frame}
                      aria-label={t("sessions:browser.captureScreenshot")}
                      onClick={() => void handleCaptureScreenshot()}
                      className={cn(
                        "size-7 text-muted-foreground hover:text-foreground",
                        screenshotJustCaptured && "text-status-success",
                      )}
                    >
                      {screenshotJustCaptured
                        ? <Check className="size-3.5" aria-hidden="true" />
                        : <Camera className="size-3.5" aria-hidden="true" />}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {screenshotJustCaptured ? t("sessions:browser.screenshotCaptured") : t("sessions:browser.captureScreenshot")}
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-pressed={consoleOpen}
                      aria-label={t("sessions:browser.consoleToggle")}
                      onClick={() => setConsoleOpen(previous => !previous)}
                      className={cn(
                        "relative size-7 text-muted-foreground hover:text-foreground",
                        consoleOpen && "bg-accent text-foreground",
                      )}
                    >
                      <Terminal className="size-3.5" aria-hidden="true" />
                      {errorEntries.length > 0 && (
                        <span className="absolute -end-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-status-danger px-1 font-mono text-[9px] font-semibold leading-none text-white tabular-nums">
                          {errorEntries.length > 9 ? "9+" : errorEntries.length}
                        </span>
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{t("sessions:browser.consoleToggle")}</TooltipContent>
                </Tooltip>
              </>
            )}

            <Popover open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <PopoverTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("sessions:browser.moreActions")}
                      className="size-7 text-muted-foreground hover:text-foreground"
                    >
                      <MoreHorizontal className="size-3.5" aria-hidden="true" />
                    </Button>
                  </PopoverTrigger>
                </TooltipTrigger>
                <TooltipContent>{t("sessions:browser.moreActions")}</TooltipContent>
              </Tooltip>
              <PopoverContent align="end" sideOffset={6} className="w-60 p-2">
                <div className="mb-1.5 flex items-center justify-between px-1.5 text-[11px] font-medium text-muted-foreground">
                  <span>{t("sessions:browser.viewportSection")}</span>
                  {status?.viewport && (
                    <span className="font-mono tabular-nums text-[10px]">
                      {status.viewport.width}×{status.viewport.height}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-4 gap-1 rounded-lg bg-muted/60 p-1">
                  {([
                    ["fit", Maximize2, t("sessions:browser.presetFit")],
                    ["desktop", Monitor, t("sessions:browser.presetDesktop")],
                    ["tablet", Tablet, t("sessions:browser.presetTablet")],
                    ["mobile", Smartphone, t("sessions:browser.presetMobile")],
                  ] as const).map(([key, Icon, label]) => (
                    <button
                      key={key}
                      type="button"
                      aria-label={label}
                      aria-pressed={preset === key}
                      onClick={() => selectPreset(key)}
                      className={cn(
                        "flex flex-col items-center justify-center gap-1 rounded-md px-1 py-1.5 text-[10px] font-medium text-muted-foreground transition-colors hover:text-foreground",
                        preset === key && "bg-background text-foreground shadow-xs",
                      )}
                    >
                      <Icon className="size-3.5" aria-hidden="true" />
                      <span className="max-w-full truncate leading-none">{label}</span>
                    </button>
                  ))}
                </div>

                <div className="my-1.5 h-px bg-separator" />

                <div className="flex flex-col gap-0.5">
                  {externalHref && (
                    <a
                      href={externalHref}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() => setMoreMenuOpen(false)}
                      className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-foreground transition-colors hover:bg-accent"
                    >
                      <ExternalLink className="size-3.5 text-muted-foreground" aria-hidden="true" />
                      <span>{t("sessions:browser.openExternal")}</span>
                    </a>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleAction({ action: "reconnect" });
                    }}
                    className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
                  >
                    <RefreshCw className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    <span>{t("sessions:browser.reconnect")}</span>
                  </button>
                  {status?.active && (
                    <button
                      type="button"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void handleAction({ action: "close" });
                      }}
                      className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-status-danger transition-colors hover:bg-status-danger-bg/60"
                    >
                      <Power className="size-3.5" aria-hidden="true" />
                      <span>{t("sessions:browser.closeBrowser")}</span>
                    </button>
                  )}
                </div>
              </PopoverContent>
            </Popover>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("common:close")}
                  onClick={onClose}
                  className="size-7 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("common:close")}</TooltipContent>
            </Tooltip>
          </div>
        </div>

        {/* Inline error strip (only when an error occurs) */}
        {displayError && (
          <div
            role="alert"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-separator bg-status-danger-bg/60 px-3 py-1.5 text-xs text-status-danger"
          >
            <span className="min-w-0 flex-1 truncate" title={displayError}>{displayError}</span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => void handleAction({ action: "reconnect" })}
              className="h-6 shrink-0 gap-1 px-2 text-xs text-status-danger hover:bg-status-danger-bg"
            >
              <RefreshCw className="size-3" aria-hidden="true" />
              <span>{t("sessions:browser.reconnect")}</span>
            </Button>
          </div>
        )}

        {/* Live agent status: always tells whether the agent is driving the browser */}
        <BrowserAgentStatusBar
          phase={agentPhase}
          command={activity.runningCommand ?? activity.lastCommand}
          meta={agentMeta}
          onTakeover={busy && canCancelRun && onCancelRun ? onCancelRun : undefined}
          onResume={!busy && isLive && canResumeAgent && onResumeAgent ? handleResumeAgent : undefined}
        />

        {/* Full-bleed live browser viewport + Codex visual commenting overlay */}
        <div
          ref={viewportRef}
          tabIndex={isLive ? 0 : -1}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          className={cn(
            "relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden overscroll-contain outline-none",
            frame && preset === "fit" && "bg-background",
            (!frame || preset !== "fit") && "browser-canvas-backdrop",
            frame && preset !== "fit" && "p-5",
          )}
        >
          {/* Slim 2px top progress shimmer while navigating/connecting */}
          {showLoadingBar && (
            <div className="pointer-events-none absolute inset-x-0 top-0 z-30 h-0.5 overflow-hidden bg-muted">
              <div className="h-full w-1/2 bg-foreground/75 motion-safe:animate-pulse" />
            </div>
          )}

          {/* Top-center frosted hint banner when Comment Mode is active */}
          {commentMode && !activePin && (
            <div className="absolute top-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border/80 bg-popover/95 px-3 py-1 text-xs shadow-(--shadow-border) backdrop-blur-md">
              <MessageSquarePlus className="size-3.5 text-foreground" aria-hidden="true" />
              <span className="whitespace-nowrap font-medium text-foreground">
                {t("sessions:browser.commentActiveBanner")}
              </span>
              <button
                type="button"
                onClick={() => setCommentMode(false)}
                className="rounded-full px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                {t("common:close")}
              </button>
            </div>
          )}

          {frame ? (
            <div
              className={cn(
                "relative select-none",
                preset === "fit" && "h-full w-full",
                preset !== "fit" && "inline-flex max-h-full max-w-full",
              )}
            >
              <img
                ref={imageRef}
                src={`data:image/jpeg;base64,${frame.data}`}
                alt={status?.title || status?.url || t("sessions:browser.viewportAlt")}
                draggable={false}
                onContextMenu={event => event.preventDefault()}
                onMouseDown={handleMouseDown}
                onMouseUp={handleMouseUp}
                onMouseMove={handleMouseMove}
                onWheel={handleWheel}
                className={cn(
                  "block select-none bg-white object-contain",
                  commentMode ? "cursor-crosshair" : "cursor-default",
                  preset === "fit" && "h-full w-full object-top",
                  preset === "mobile" && "max-h-full max-w-full rounded-[22px] outline-1 outline-black/10 shadow-md dark:outline-white/10",
                  preset === "tablet" && "max-h-full max-w-full rounded-2xl outline-1 outline-black/10 shadow-md dark:outline-white/10",
                  preset === "desktop" && "max-h-full max-w-full rounded-xl outline-1 outline-black/10 shadow-sm dark:outline-white/10",
                )}
              />

              {/* Element bounding-box highlights & numbered Codex pins */}
              {pins.map((pin, index) => {
                const isSelected = pin.id === activePinId;
                const rect = pin.element.rect;
                const leftPct = ((rect ? rect.x : pin.x) / Math.max(1, deviceWidth)) * 100;
                const topPct = ((rect ? rect.y : pin.y) / Math.max(1, deviceHeight)) * 100;
                const widthPct = rect ? (rect.width / Math.max(1, deviceWidth)) * 100 : 0;
                const heightPct = rect ? (rect.height / Math.max(1, deviceHeight)) * 100 : 0;

                return (
                  <div key={pin.id} className="pointer-events-none absolute inset-0 z-10">
                    {rect && (
                      <div
                        style={{
                          left: `${leftPct}%`,
                          top: `${topPct}%`,
                          width: `${widthPct}%`,
                          height: `${heightPct}%`,
                        }}
                        className={cn(
                          "absolute rounded-[4px] border-2 transition-colors",
                          isSelected
                            ? "border-foreground bg-foreground/10 ring-1 ring-white/45"
                            : "border-foreground/70 bg-foreground/5",
                        )}
                      />
                    )}
                    <button
                      type="button"
                      aria-label={`#${index + 1} ${formatPinTargetLabel(pin.element)}`}
                      onClick={event => {
                        event.stopPropagation();
                        setActivePinId(pin.id);
                      }}
                      style={{ left: `${leftPct}%`, top: `${topPct}%` }}
                      className={cn(
                        "pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 flex size-6 items-center justify-center rounded-full bg-primary text-[11px] font-semibold text-primary-foreground shadow-md ring-2 ring-background transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                        isSelected && "scale-110",
                      )}
                    >
                      {index + 1}
                    </button>
                  </div>
                );
              })}

              {/* Codex-style inline floating comment popover anchored beside the selected element */}
              {activePin && popoverStyle && (
                <div
                  role="dialog"
                  aria-label={t("sessions:browser.commentElement")}
                  style={popoverStyle}
                  onMouseDown={event => event.stopPropagation()}
                  className="absolute z-30 w-72 -translate-x-1/2 rounded-xl border border-border/80 bg-popover/96 p-2.5 shadow-lg backdrop-blur-md"
                >
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span
                      className="min-w-0 flex-1 truncate rounded-md bg-muted/80 px-1.5 py-0.5 font-mono text-[11px] text-foreground/90"
                      title={formatPinTargetLabel(activePin.element)}
                    >
                      {formatPinTargetLabel(activePin.element)}
                    </span>
                    <button
                      type="button"
                      aria-label={t("sessions:browser.commentRemove")}
                      onClick={() => removePin(activePin.id)}
                      className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-status-danger"
                    >
                      <Trash2 className="size-3" aria-hidden="true" />
                    </button>
                  </div>

                  <textarea
                    ref={commentTextareaRef}
                    rows={2}
                    value={activePin.text}
                    onChange={event => updateActivePinText(event.target.value)}
                    onKeyDown={event => {
                      event.stopPropagation();
                      if (event.key === "Escape") {
                        event.preventDefault();
                        if (!activePin.text.trim()) removePin(activePin.id);
                        else setActivePinId(null);
                      } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                        event.preventDefault();
                        setActivePinId(null);
                      } else if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        void handleSendPinsToChat(pins);
                      }
                    }}
                    placeholder={t("sessions:browser.commentPlaceholder")}
                    className="w-full resize-none rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground/65 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/45 focus-visible:outline-none"
                  />

                  <div className="mt-2 flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setActivePinId(null)}
                      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <Plus className="size-3" aria-hidden="true" />
                      <span>{t("sessions:browser.commentAddPin")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSendPinsToChat(pins)}
                      className="inline-flex items-center gap-1 rounded-lg bg-foreground px-2.5 py-1 text-[11px] font-medium text-background transition-opacity hover:opacity-90"
                    >
                      <span>{t("sessions:browser.commentSend")}</span>
                      <ArrowUp className="size-3" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="mx-auto flex w-full max-w-[344px] flex-col gap-2.5 px-5">
              <div className="overflow-hidden rounded-2xl border border-border/80 bg-card shadow-(--shadow-border)">
                <div className="flex items-start gap-3 px-4 pt-4 pb-3.5">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-border/80 bg-surface-sunken text-muted-foreground shadow-2xs">
                    <AnimatedToolIcon
                      kind="browser"
                      active={isConnecting}
                      className={cn("size-4", isConnecting && "text-status-warning")}
                    />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-[0.875rem] leading-5 font-semibold tracking-[-0.015em] text-foreground">
                      {isConnecting ? t("sessions:browser.waitingForFrame") : t("sessions:browser.emptyTitle")}
                    </p>
                    <p className="mt-1 text-xs leading-[1.5] text-pretty text-muted-foreground">
                      {isConnecting ? t("sessions:browser.waitingForFrameHint") : t("sessions:browser.emptyHint")}
                    </p>
                  </div>
                </div>

                {!isConnecting && (
                  <div className="border-t border-separator/80 bg-surface-sunken/45 px-4 py-3 space-y-3">
                    {detectedUrls.length > 0 && (
                      <div>
                        <p className="mb-2 flex items-center gap-1.5 text-[10.5px] font-medium tracking-[0.04em] text-status-success uppercase">
                          <span aria-hidden="true" className="size-1.5 rounded-full bg-status-success" />
                          <span>{t("sessions:browser.detectedUrls")}</span>
                        </p>
                        <div className="grid grid-cols-1 gap-1.5">
                          {detectedUrls.map(detectedUrl => (
                            <button
                              key={detectedUrl}
                              type="button"
                              onClick={() => navigateTo(detectedUrl)}
                              className="group flex h-8 items-center justify-between gap-2 rounded-lg border border-status-success-border/70 bg-background px-2.5 font-mono text-[11px] font-medium text-foreground shadow-2xs transition-colors hover:border-status-success-border hover:bg-status-success-bg/40 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none dark:bg-card"
                            >
                              <span className="truncate">{detectedUrl}</span>
                              <ArrowUpRight className="size-3 shrink-0 text-status-success opacity-70 transition-all group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:opacity-100" aria-hidden="true" />
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    <div>
                      <p className="mb-2 text-[10.5px] font-medium tracking-[0.04em] text-muted-foreground uppercase">
                        {t("sessions:browser.quickUrls")}
                      </p>
                      <div className="grid grid-cols-2 gap-1.5">
                        {QUICK_URLS.filter(url => !detectedUrls.includes(url)).map(quickUrl => (
                          <button
                            key={quickUrl}
                            type="button"
                            onClick={() => navigateTo(quickUrl)}
                            className="group flex h-8 items-center justify-between gap-1.5 rounded-lg border border-border/80 bg-background px-2.5 font-mono text-[11px] text-foreground/85 shadow-2xs transition-colors hover:border-input hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none dark:bg-card"
                          >
                            <span className="truncate">{quickUrl}</span>
                            <ArrowUpRight className="size-3 shrink-0 text-muted-foreground opacity-45 transition-all group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:opacity-100" aria-hidden="true" />
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {recentSteps.length > 0 && (
                <div className="rounded-xl border border-border/60 bg-background/60 px-3 py-2">
                  <p className="mb-1.5 text-[10px] font-medium tracking-[0.08em] text-muted-foreground/80 uppercase">
                    {t("sessions:browser.recentActions")}
                  </p>
                  <ul className="space-y-1">
                    {recentSteps.map(step => (
                      <li key={step.id} className="flex items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className={cn(
                            "size-1 shrink-0 rounded-full",
                            step.status === "running" || step.status === "queued"
                              ? "bg-status-warning motion-safe:animate-pulse"
                              : step.status === "failed" || step.status === "error"
                                ? "bg-status-danger"
                                : "bg-status-success/80",
                          )}
                        />
                        <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground" title={step.command}>
                          {step.command}
                        </code>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {/* Bottom-center batch comment pill when 1+ pins exist and popover is collapsed */}
          {pins.length > 0 && !activePin && (
            <div className="absolute bottom-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border/80 bg-background/95 ps-3 pe-1.5 py-1 text-xs shadow-md backdrop-blur-md">
              <span className="font-medium tabular-nums text-foreground">
                {t("sessions:browser.commentCount", { count: pins.length })}
              </span>
              <button
                type="button"
                onClick={() => {
                  setPins([]);
                  setActivePinId(null);
                }}
                className="rounded-full px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                {t("sessions:browser.commentClear")}
              </button>
              <button
                type="button"
                onClick={() => void handleSendPinsToChat(pins)}
                className="inline-flex items-center gap-1 rounded-full bg-foreground px-2.5 py-1 text-[11px] font-medium text-background transition-opacity hover:opacity-90"
              >
                <span>{t("sessions:browser.commentSendAll")}</span>
                <ArrowUp className="size-3" aria-hidden="true" />
              </button>
            </div>
          )}

        </div>

        {/* Collapsible Codex-style DevTools Console & Errors drawer */}
        {consoleOpen && (
          <section
            aria-label={t("sessions:browser.consoleTitle")}
            className="flex h-44 shrink-0 flex-col border-t border-separator bg-background"
          >
            <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-separator/70 px-2.5">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setConsoleFilter("all")}
                  className={cn(
                    "rounded-md px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground",
                    consoleFilter === "all" && "bg-muted text-foreground",
                  )}
                >
                  {t("sessions:browser.consoleAll", { count: consoleEntries.length })}
                </button>
                <button
                  type="button"
                  onClick={() => setConsoleFilter("errors")}
                  className={cn(
                    "rounded-md px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground",
                    consoleFilter === "errors" && "bg-status-danger-bg/70 text-status-danger",
                  )}
                >
                  {t("sessions:browser.consoleErrors", { count: errorEntries.length })}
                </button>
              </div>

              <div className="flex items-center gap-1">
                {errorEntries.length > 0 && (
                  <button
                    type="button"
                    onClick={handleSendConsoleErrorsToChat}
                    className="rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
                  >
                    {t("sessions:browser.consoleSendErrors")}
                  </button>
                )}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("sessions:browser.consoleRefresh")}
                      onClick={() => void refreshConsole()}
                      className="size-6 text-muted-foreground hover:text-foreground"
                    >
                      <RefreshCw className={cn("size-3", consoleLoading && "motion-safe:animate-spin")} aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{t("sessions:browser.consoleRefresh")}</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("sessions:browser.consoleClear")}
                      onClick={() => void clearConsole()}
                      className="size-6 text-muted-foreground hover:text-foreground"
                    >
                      <Trash2 className="size-3" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{t("sessions:browser.consoleClear")}</TooltipContent>
                </Tooltip>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("common:close")}
                  onClick={() => setConsoleOpen(false)}
                  className="size-6 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" aria-hidden="true" />
                </Button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 py-1.5 font-mono text-[11px]">
              {visibleConsoleEntries.length === 0 ? (
                <p className="py-6 text-center font-sans text-xs text-muted-foreground">
                  {t("sessions:browser.consoleEmpty")}
                </p>
              ) : (
                <ul className="space-y-1">
                  {visibleConsoleEntries.map((entry, index) => (
                    <li
                      key={`${entry.level}-${index}`}
                      className={cn(
                        "rounded px-1.5 py-0.5 leading-snug break-all",
                        entry.level === "error" && "bg-status-danger-bg/50 text-status-danger",
                        entry.level === "warn" && "bg-status-warning-bg/50 text-status-warning",
                        entry.level !== "error" && entry.level !== "warn" && "text-muted-foreground",
                      )}
                    >
                      <span className="me-1.5 uppercase opacity-70">{entry.level}</span>
                      <span>{entry.text}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        )}
      </div>
    </aside>
  );
}
