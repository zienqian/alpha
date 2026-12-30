import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, posix, win32 } from "node:path";
import { isRedLineCommand } from "./orchestrator";

export interface DesktopWindowInfo {
  readonly id: string;
  readonly appName: string;
  readonly title: string;
  readonly pid?: number;
  readonly isFocused: boolean;
  readonly minimized: boolean;
  readonly visible: boolean;
  readonly accessible?: boolean;
}

export interface InstalledAppEntry {
  readonly name: string;
  readonly appId?: string;
  readonly path?: string;
}

export interface DesktopBatchStep {
  readonly command: string;
  readonly args?: Readonly<Record<string, unknown>>;
}

export interface DesktopObserveOptions {
  readonly app?: string;
  readonly windowId?: string;
  readonly mode?: "windows" | "snapshot" | "skeleton" | "find" | "surfaces" | "screenshot";
  readonly root?: string;
  readonly role?: string;
  readonly name?: string;
  readonly text?: string;
  readonly interactiveOnly?: boolean;
  readonly maxDepth?: number;
  readonly surface?: string;
  /** Display index (0 = primary) when mode is "screenshot" and capturing the whole screen. */
  readonly screen?: number;
}

export interface DesktopOpenOptions {
  readonly target: string;
  readonly observe?: boolean;
  readonly findText?: string;
}

export interface DesktopActOptions {
  readonly steps: readonly DesktopBatchStep[];
  readonly stopOnError?: boolean;
  readonly headed?: boolean;
  readonly confirmedDestructive?: boolean;
  readonly observeAfter?: {
    readonly app?: string;
    readonly windowId?: string;
  };
}

export type DesktopMediaAction =
  | "play-pause"
  | "next"
  | "prev"
  | "stop"
  | "mute"
  | "volume-up"
  | "volume-down";

export interface DesktopMediaOptions {
  readonly action: DesktopMediaAction;
  /** Optional music/video app to ensure is running before sending the media key (e.g. "网易云音乐"). */
  readonly app?: string;
  /** Repeat count for volume-up / volume-down (default 3, max 15). */
  readonly steps?: number;
}

export interface DesktopCommandResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly data?: unknown;
  readonly rawError?: unknown;
}

export interface DesktopDriver {
  /** Non-blocking background warmup (binary path + installed apps cache). */
  warmup(): void;
  /** Lists visible desktop windows directly via native agent-desktop binary. */
  listWindows(signal?: AbortSignal): Promise<readonly DesktopWindowInfo[]>;
  /** Opens/focuses an app, URL, or file in one atomic host-orchestrated call. */
  openTarget(options: DesktopOpenOptions, signal?: AbortSignal): Promise<DesktopCommandResult>;
  /** Inspects windows, accessibility snapshots, searches controls, or captures on-demand screenshot. */
  inspect(options: DesktopObserveOptions, signal?: AbortSignal): Promise<DesktopCommandResult>;
  /** Runs one or more agent-desktop actions sequentially in a single native batch call. */
  act(options: DesktopActOptions, signal?: AbortSignal): Promise<DesktopCommandResult>;
  /** Controls system media playback or volume directly via OS native APIs (< 5 ms, zero UI scraping). */
  controlMedia(options: DesktopMediaOptions, signal?: AbortSignal): Promise<DesktopCommandResult>;
  /** Lightweight shell fallback guarded by red-line checks. */
  runShell(command: string, options?: { readonly cwd?: string; readonly timeoutMs?: number; readonly signal?: AbortSignal }): Promise<DesktopCommandResult>;
}

const APP_INDEX_TTL_MS = 5 * 60 * 1000;
const DEFAULT_NATIVE_TIMEOUT_MS = 15_000;
const DEFAULT_SHELL_TIMEOUT_MS = 25_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_COMPACT_SNAPSHOT_LINES = 200;
const SCREENSHOT_TEMP_DIR = join(tmpdir(), "alphacode-desktop-shots");
const SCREENSHOT_GC_AGE_MS = 10 * 60 * 1000;
const UNWANTED_APP_RE = /(?:uninstall|卸载|remover|updater|更新程序|crash\s*reporter|helper|diagnostic|修复|安装程序)/i;

const APP_ALIAS_GROUPS: readonly (readonly string[])[] = [
  ["微信", "wechat", "weixin"],
  ["企业微信", "wecom", "wxwork"],
  ["抖音", "douyin"],
  ["飞书", "feishu", "lark"],
  ["钉钉", "dingtalk"],
  ["网易云音乐", "网易云", "cloudmusic", "netease cloud music"],
  ["qq音乐", "qqmusic"],
  ["qq", "tencent qq"],
  ["tim"],
  ["chrome", "谷歌浏览器", "谷歌", "google chrome"],
  ["edge", "microsoft edge", "微软浏览器"],
  ["firefox", "火狐", "火狐浏览器", "mozilla firefox"],
  ["浏览器", "chrome", "microsoft edge", "edge", "firefox", "safari", "arc", "brave"],
  ["设置", "系统设置", "settings", "system settings", "windows settings"],
  ["记事本", "notepad"],
  ["计算器", "calculator", "calc"],
  ["终端", "命令行", "terminal", "windows terminal", "wt", "powershell", "iterm"],
  ["资源管理器", "文件资源管理器", "文件管理器", "file explorer", "explorer", "finder"],
  ["剪映", "剪映专业版", "jianying", "jianyingpro", "capcut"],
  ["哔哩哔哩", "b站", "bilibili"],
  ["小红书", "xiaohongshu", "rednote"],
  ["vscode", "vs code", "visual studio code"],
  ["画图", "mspaint", "paint"],
  ["任务管理器", "task manager", "taskmgr"],
  ["控制面板", "control panel"],
  ["音乐", "music", "spotify", "apple music", "网易云音乐", "qq音乐"],
  ["邮件", "mail", "outlook"],
  ["日历", "calendar"],
  ["备忘录", "便签", "notes", "sticky notes"],
  ["相机", "camera"],
  ["截图", "截图工具", "snipping tool"],
  ["obs", "obs studio"],
  ["steam"],
  ["discord"],
  ["telegram", "电报"],
  ["notion"],
  ["obsidian"],
  ["word", "microsoft word"],
  ["excel", "microsoft excel"],
  ["powerpoint", "ppt", "microsoft powerpoint"],
  ["wps", "wps office"],
];

const WINDOWS_SYSTEM_SHORTCUTS: Readonly<Record<string, string>> = {
  "设置": "ms-settings:",
  "系统设置": "ms-settings:",
  "settings": "ms-settings:",
  "windows settings": "ms-settings:",
  "计算器": "calc.exe",
  "calculator": "calc.exe",
  "calc": "calc.exe",
  "记事本": "notepad.exe",
  "notepad": "notepad.exe",
  "画图": "mspaint.exe",
  "paint": "mspaint.exe",
  "mspaint": "mspaint.exe",
  "任务管理器": "taskmgr.exe",
  "task manager": "taskmgr.exe",
  "控制面板": "control.exe",
  "control panel": "control.exe",
  "资源管理器": "explorer.exe",
  "文件资源管理器": "explorer.exe",
  "文件管理器": "explorer.exe",
  "file explorer": "explorer.exe",
  "explorer": "explorer.exe",
};

const REF_COMMANDS = new Set([
  "click",
  "double-click",
  "triple-click",
  "right-click",
  "set-value",
  "type",
  "clear",
  "focus",
  "select",
  "toggle",
  "check",
  "uncheck",
  "expand",
  "collapse",
  "scroll",
  "scroll-to",
  "get",
  "is",
  "hover",
]);

const ALLOWED_BATCH_COMMANDS = new Set([
  ...REF_COMMANDS,
  "press",
  "focus-window",
  "minimize",
  "maximize",
  "restore",
  "resize-window",
  "move-window",
  "close-app",
  "wait",
  "snapshot",
  "find",
  "list-windows",
  "list-surfaces",
  "list-apps",
  "clipboard-get",
  "clipboard-set",
  "clipboard-clear",
  "mouse-click",
  "mouse-move",
  "mouse-wheel",
  "drag",
  "launch",
]);

/**
 * Commands that structurally require `--headed` on Windows/OS (and would always
 * return `POLICY_DENIED` headless, wasting an entire LLM retry round-trip).
 */
const HEADED_REQUIRED_COMMANDS = new Set([
  "focus-window",
  "restore",
  "double-click",
  "triple-click",
  "right-click",
  "hover",
  "drag",
  "mouse-move",
  "mouse-wheel",
  "scroll-to",
  "focus",
]);

const KEY_ALIASES: Readonly<Record<string, string>> = {
  ref: "ref_id",
  refId: "ref_id",
  windowId: "window_id",
  interactiveOnly: "interactive_only",
  maxDepth: "max_depth",
  timeoutMs: "timeout_ms",
  intervalMs: "interval_ms",
  includeBounds: "include_bounds",
  forceElectronA11y: "force_electron_a11y",
  windowXy: "window_xy",
  menuClosed: "menu_closed",
  noAttach: "no_attach",
};

const DEFAULT_SNAPSHOT_TIMEOUT_MS = 1200;

const ACTIONABLE_ROLES = new Set([
  "button",
  "textfield",
  "textarea",
  "searchbox",
  "edit",
  "link",
  "hyperlink",
  "menuitem",
  "checkbox",
  "radio",
  "combobox",
  "tab",
  "listitem",
  "slider",
  "switch",
  "spinbutton",
  "option",
  "treeitem",
]);

const WINDOWS_MEDIA_VK: Readonly<Record<DesktopMediaAction, number>> = {
  "play-pause": 0xb3, // VK_MEDIA_PLAY_PAUSE
  "next": 0xb0,       // VK_MEDIA_NEXT_TRACK
  "prev": 0xb1,       // VK_MEDIA_PREV_TRACK
  "stop": 0xb2,       // VK_MEDIA_STOP
  "mute": 0xad,       // VK_VOLUME_MUTE
  "volume-down": 0xae,// VK_VOLUME_DOWN
  "volume-up": 0xaf,  // VK_VOLUME_UP
};

let cachedWinKeybdEvent: ((vk: number, scan: number, flags: number, extra: number) => void) | null | undefined;

async function sendWindowsMediaKey(action: DesktopMediaAction, repeat: number): Promise<boolean> {
  const vk = WINDOWS_MEDIA_VK[action];
  if (cachedWinKeybdEvent === undefined) {
    try {
      const ffi = await import("bun:ffi");
      const lib = ffi.dlopen("user32.dll", {
        keybd_event: {
          args: [ffi.FFIType.u8, ffi.FFIType.u8, ffi.FFIType.u32, ffi.FFIType.ptr],
          returns: ffi.FFIType.void,
        },
      });
      cachedWinKeybdEvent = (v, s, f, e) => lib.symbols.keybd_event(v, s, f, e as unknown as null);
    } catch {
      cachedWinKeybdEvent = null;
    }
  }
  if (!cachedWinKeybdEvent) return false;
  const count = Math.max(1, Math.min(15, repeat));
  for (let i = 0; i < count; i++) {
    cachedWinKeybdEvent(vk, 0, 0, 0);
    cachedWinKeybdEvent(vk, 0, 2, 0); // KEYEVENTF_KEYUP
  }
  return true;
}

const SIGNIFICANT_STATES = new Set([
  "focused",
  "checked",
  "selected",
  "expanded",
  "disabled",
  "offscreen",
  "readonly",
  "required",
]);

export interface ResolvedNativeBinary {
  readonly executable: string;
  readonly prefixArgs: readonly string[];
  readonly isDirectNative: boolean;
}

/**
 * Unwraps npm/fnm `.ps1` / `.cmd` / JS launcher shims to the compiled native
 * Rust `agent-desktop` binary when present, eliminating ~550 ms of PowerShell/Node
 * startup overhead on every desktop operation.
 */
export function resolveNativeAgentDesktopPath(options: {
  readonly whichPath: string | null | undefined;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly fileExists?: (path: string) => boolean;
}): ResolvedNativeBinary | null {
  const whichPath = options.whichPath?.trim();
  if (!whichPath) return null;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const check = options.fileExists ?? existsSync;

  const pathApi = platform === "win32" ? win32 : posix;
  const baseDir = pathApi.dirname(whichPath);
  const ext = pathApi.extname(whichPath).toLowerCase();

  if (platform === "win32") {
    const nativeCandidates = [
      pathApi.join(baseDir, "node_modules", "agent-desktop", "bin", `agent-desktop-win32-${arch}.exe`),
      pathApi.join(baseDir, "node_modules", "agent-desktop", "bin", "agent-desktop-win32-x64.exe"),
      pathApi.join(baseDir, "bin", `agent-desktop-win32-${arch}.exe`),
      pathApi.join(baseDir, "bin", "agent-desktop-win32-x64.exe"),
    ];
    for (const candidate of nativeCandidates) {
      if (check(candidate)) {
        return { executable: candidate, prefixArgs: [], isDirectNative: true };
      }
    }
    if (ext === ".exe") {
      return { executable: whichPath, prefixArgs: [], isDirectNative: true };
    }
    if (ext === ".cmd" || ext === ".bat") {
      return {
        executable: process.env.ComSpec ?? "cmd.exe",
        prefixArgs: ["/d", "/s", "/c", whichPath],
        isDirectNative: false,
      };
    }
    if (ext === ".ps1") {
      const ps = Bun.which("pwsh.exe") ?? Bun.which("powershell.exe") ?? "powershell.exe";
      return {
        executable: ps,
        prefixArgs: ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", whichPath],
        isDirectNative: false,
      };
    }
    return { executable: whichPath, prefixArgs: [], isDirectNative: false };
  }

  const nativeName = `agent-desktop-${platform}-${arch}`;
  const posixCandidates = [
    pathApi.join(baseDir, "..", "lib", "node_modules", "agent-desktop", "bin", nativeName),
    pathApi.join(baseDir, "node_modules", "agent-desktop", "bin", nativeName),
    pathApi.join(baseDir, "bin", nativeName),
  ];
  for (const candidate of posixCandidates) {
    if (check(candidate)) {
      return { executable: candidate, prefixArgs: [], isDirectNative: true };
    }
  }
  return { executable: whichPath, prefixArgs: [], isDirectNative: true };
}

/**
 * Determines whether a normalized batch requires `--headed` up front so we avoid
 * predictable `POLICY_DENIED` failures and extra LLM retry round-trips.
 */
export function batchRequiresHeaded(
  entries: readonly { readonly command: string; readonly args?: Record<string, unknown> }[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  for (const entry of entries) {
    if (HEADED_REQUIRED_COMMANDS.has(entry.command)) return true;
    if (entry.command === "mouse-click" && entry.args?.xy !== undefined && entry.args?.window_xy === undefined) {
      return true;
    }
    if (platform === "win32" && entry.command === "press") {
      return true;
    }
  }
  return false;
}

function truncateText(value: string, maxLen: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

/**
 * Projects a verbose `agent-desktop snapshot` JSON tree (~20 KB on Electron/Chrome)
 * into a crisp, flat line-per-control representation (~2 KB, ~85-90% token savings)
 * while preserving every `@ref`, role, label, value, and key state.
 */
export function compactSnapshotData(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const obj = data as Record<string, unknown>;
  if (!obj.tree || typeof obj.tree !== "object") return data;

  const lines: string[] = [];
  let totalMatched = 0;
  let actionableCount = 0;

  const walk = (node: unknown) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    const item = node as Record<string, unknown>;
    const refId = typeof item.ref_id === "string" ? item.ref_id : "";
    const role = typeof item.role === "string" ? item.role : "";
    const name = typeof item.name === "string" ? truncateText(item.name, 72) : "";
    const value = typeof item.value === "string" ? truncateText(item.value, 64) : "";
    const title = typeof item.title === "string" ? truncateText(item.title, 72) : "";
    const childrenCount = typeof item.children_count === "number" ? item.children_count : undefined;
    const rawStates = Array.isArray(item.states)
      ? item.states.filter((s): s is string => typeof s === "string" && SIGNIFICANT_STATES.has(s))
      : [];

    const hasRef = Boolean(refId);
    if (hasRef && ACTIONABLE_ROLES.has(role.toLowerCase())) {
      actionableCount += 1;
    }
    const isSkeletonContainer = childrenCount !== undefined && childrenCount > 0 && !Array.isArray(item.children);
    const isMeaningfulText = !hasRef && role === "text" && Boolean(name || value);

    if (hasRef || isSkeletonContainer || isMeaningfulText) {
      totalMatched += 1;
      if (lines.length < MAX_COMPACT_SNAPSHOT_LINES) {
        const parts: string[] = [];
        if (refId) parts.push(refId);
        if (role) parts.push(role);
        const label = name || title;
        if (label) parts.push(JSON.stringify(label));
        if (value && value !== label) parts.push(`val=${JSON.stringify(value)}`);
        if (rawStates.length > 0) parts.push(`[${rawStates.join(",")}]`);
        if (isSkeletonContainer) parts.push(`(+${childrenCount} children)`);
        if (parts.length > 0) lines.push(parts.join(" "));
      }
    }

    if (Array.isArray(item.children)) {
      for (const child of item.children) {
        walk(child);
      }
    }
  };

  walk(obj.tree);

  const truncatedCount = Math.max(0, totalMatched - lines.length);
  const noActionableControls = actionableCount === 0;
  return {
    ...(typeof obj.app === "string" ? { app: obj.app } : {}),
    ...(typeof obj.window_id === "string" ? { windowId: obj.window_id } : {}),
    ...(typeof obj.snapshot_id === "string" ? { snapshotId: obj.snapshot_id } : {}),
    refCount: typeof obj.ref_count === "number" ? obj.ref_count : lines.length,
    actionableCount,
    ...(noActionableControls ? { noActionableControls: true } : {}),
    elements: lines.join("\n"),
    ...(noActionableControls
      ? { hint: "No actionable accessibility controls exposed (likely self-drawn/CEF/Canvas app). Use desktop_media for playback/volume or inspect visually via screenshot." }
      : {}),
    ...(truncatedCount > 0
      ? { truncatedCount, hint: `${truncatedCount} more controls omitted; narrow with find or root @ref.` }
      : {}),
  };
}

function normalizeToken(value: string): string {
  return value.trim().toLowerCase().replace(/\.exe$/i, "").replace(/\.app$/i, "").replace(/\s+/g, " ");
}

function expandAliases(query: string): readonly string[] {
  const norm = normalizeToken(query);
  if (!norm) return [];
  const results = new Set<string>([norm]);
  for (const group of APP_ALIAS_GROUPS) {
    const normalizedGroup = group.map(normalizeToken);
    if (normalizedGroup.some(alias => alias === norm || (norm.length >= 2 && alias.includes(norm)) || (alias.length >= 2 && norm.includes(alias)))) {
      for (const alias of normalizedGroup) {
        results.add(alias);
      }
    }
  }
  return [...results];
}

function scoreAppMatch(query: string, candidateNames: readonly string[], originalLabel: string): number {
  const qNorm = normalizeToken(query);
  if (!qNorm) return 0;
  const aliases = expandAliases(query);

  let best = 0;
  for (const rawName of candidateNames) {
    const cNorm = normalizeToken(rawName);
    if (!cNorm) continue;

    if (cNorm === qNorm) {
      best = Math.max(best, 100);
      continue;
    }
    for (const alias of aliases) {
      if (cNorm === alias) {
        best = Math.max(best, alias === qNorm ? 100 : 90);
      } else if (cNorm.startsWith(alias) || alias.startsWith(cNorm)) {
        best = Math.max(best, alias === qNorm ? 80 : 72);
      } else if (alias.length >= 2 && cNorm.includes(alias)) {
        best = Math.max(best, alias === qNorm ? 68 : 56);
      } else if (cNorm.length >= 2 && alias.includes(cNorm)) {
        best = Math.max(best, 48);
      }
    }
  }

  if (best > 0 && UNWANTED_APP_RE.test(originalLabel) && !UNWANTED_APP_RE.test(query)) {
    best = Math.max(1, best - 80);
  }
  return best;
}

export function matchOpenWindow(query: string, windows: readonly DesktopWindowInfo[]): DesktopWindowInfo | undefined {
  let best: DesktopWindowInfo | undefined;
  let bestScore = 0;
  for (const win of windows) {
    const score = scoreAppMatch(query, [win.appName, win.title], `${win.appName} ${win.title}`);
    if (score > bestScore) {
      bestScore = score;
      best = win;
    }
  }
  return bestScore >= 50 ? best : undefined;
}

export function matchInstalledApp(query: string, apps: readonly InstalledAppEntry[]): InstalledAppEntry | undefined {
  let best: InstalledAppEntry | undefined;
  let bestScore = 0;
  for (const app of apps) {
    const names = [app.name];
    if (app.path) names.push(basename(app.path, extname(app.path)));
    const score = scoreAppMatch(query, names, app.name);
    if (score > bestScore) {
      bestScore = score;
      best = app;
    }
  }
  return bestScore >= 50 ? best : undefined;
}

/**
 * Normalizes a model-provided desktop step into exact `agent-desktop batch`
 * command + argument keys, eliminating avoidable `INVALID_ARGS` retries.
 */
export function normalizeBatchStep(
  step: DesktopBatchStep,
  options?: { readonly confirmedDestructive?: boolean },
): { readonly ok: true; readonly entry: { readonly command: string; readonly args?: Record<string, unknown> } }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  const command = step.command.trim().toLowerCase().replace(/_/g, "-");
  if (!ALLOWED_BATCH_COMMANDS.has(command)) {
    return {
      ok: false,
      code: "UNSUPPORTED_DESKTOP_COMMAND",
      message: `Unsupported desktop command '${step.command}'.`,
    };
  }

  const rawArgs = step.args ?? {};
  const mapped: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    if (v === undefined) continue;
    const mappedKey = KEY_ALIASES[k] ?? k;
    mapped[mappedKey] = v;
  }

  if (REF_COMMANDS.has(command) && mapped.ref_id === undefined && typeof mapped.element === "string") {
    mapped.ref_id = mapped.element;
    delete mapped.element;
  }

  if (command === "press") {
    if (mapped.combo === undefined) {
      if (typeof mapped.keys === "string") {
        mapped.combo = mapped.keys;
        delete mapped.keys;
      } else if (typeof mapped.key === "string") {
        mapped.combo = mapped.key;
        delete mapped.key;
      }
    }
  } else if (command === "set-value") {
    if (mapped.value === undefined && typeof mapped.text === "string") {
      mapped.value = mapped.text;
      delete mapped.text;
    }
  } else if (command === "type") {
    if (mapped.text === undefined && typeof mapped.value === "string") {
      mapped.text = mapped.value;
      delete mapped.value;
    }
  } else if (command === "close-app") {
    if (mapped.force === true && !options?.confirmedDestructive) {
      return {
        ok: false,
        code: "CONFIRMATION_REQUIRED",
        message: "Force-closing an app discards unsaved work. Ask the user for confirmation first, then retry with confirmedDestructive: true.",
      };
    }
  }

  return {
    ok: true,
    entry: Object.keys(mapped).length > 0 ? { command, args: mapped } : { command },
  };
}

function execProcess(
  executable: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  },
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(Object.assign(new Error("DESKTOP_ABORTED"), { code: "DESKTOP_ABORTED" }));
      return;
    }
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const child = spawn(executable, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const killChild = () => {
      try { child.kill(); } catch { /* ignore */ }
    };

    const onAbort = () => {
      killChild();
      if (!settled) {
        settled = true;
        cleanup();
        reject(Object.assign(new Error("DESKTOP_ABORTED"), { code: "DESKTOP_ABORTED" }));
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, options.timeoutMs);

    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, Math.max(0, MAX_OUTPUT_BYTES - stdoutBytes));
      stdoutBytes += slice.byteLength;
      stdout += slice.toString("utf8");
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, Math.max(0, MAX_OUTPUT_BYTES - stderrBytes));
      stderrBytes += slice.byteLength;
      stderr += slice.toString("utf8");
    });

    child.once("error", err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.once("close", code => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ exitCode: code, stdout, stderr, timedOut });
    });
  });
}

function spawnDetached(executable: string, args: readonly string[]): boolean {
  try {
    const child = spawn(executable, [...args], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function parseJsonSafe(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    const lastLine = trimmed.split(/\r?\n/).reverse().find(line => line.trim().startsWith("{"));
    if (!lastLine) return undefined;
    try {
      const parsed = JSON.parse(lastLine) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  }
}

function parseWindowsList(data: unknown): DesktopWindowInfo[] {
  if (!Array.isArray(data)) return [];
  const windows: DesktopWindowInfo[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id : "";
    const appName = typeof obj.app_name === "string" ? obj.app_name : "";
    const title = typeof obj.title === "string" ? obj.title : "";
    if (!id && !appName && !title) continue;
    windows.push({
      id,
      appName,
      title,
      ...(typeof obj.pid === "number" ? { pid: obj.pid } : {}),
      isFocused: Boolean(obj.is_focused),
      minimized: Boolean(obj.minimized),
      visible: obj.visible !== false,
      ...(typeof obj.accessible === "boolean" ? { accessible: obj.accessible } : {}),
    });
  }
  return windows;
}

interface CompactBatchStepResult {
  readonly index: number;
  readonly command: string;
  readonly ok: boolean;
  readonly data?: unknown;
  readonly error?: Record<string, unknown>;
}

function extractBatchSteps(parsed: Record<string, unknown>): readonly CompactBatchStepResult[] | undefined {
  const data = parsed.data as Record<string, unknown> | undefined;
  const results = Array.isArray(data?.results) ? data.results : undefined;
  if (!results) return undefined;
  return results.map((entry: unknown, idx) => {
    const item = entry as Record<string, unknown>;
    const command = typeof item.command === "string" ? item.command : "";
    const index = typeof item.index === "number" ? item.index : idx;
    if (item.ok === false) {
      return {
        index,
        command,
        ok: false,
        error: item.error as Record<string, unknown> | undefined,
      };
    }
    return {
      index,
      command,
      ok: true,
      data: command === "snapshot" ? compactSnapshotData(item.data) : item.data,
    };
  });
}

function compactBatchEnvelope(parsed: Record<string, unknown>): DesktopCommandResult {
  if (parsed.ok === false) {
    const err = parsed.error as Record<string, unknown> | undefined;
    return {
      ok: false,
      code: typeof err?.code === "string" ? err.code : "DESKTOP_ERROR",
      message: typeof err?.message === "string" ? err.message : "Desktop action failed",
      rawError: err,
    };
  }
  const data = parsed.data as Record<string, unknown> | undefined;
  const compactSteps = extractBatchSteps(parsed);
  if (!compactSteps) {
    return { ok: true, data: parsed.data };
  }
  const allOk = compactSteps.every(step => step.ok);
  return {
    ok: allOk,
    ...(allOk ? {} : { code: "BATCH_STEP_FAILED" }),
    data: {
      elapsedMs: typeof data?.elapsed_ms === "number" ? data.elapsed_ms : undefined,
      steps: compactSteps,
    },
  };
}

/**
 * Finds the index of a failed step that was safely refused headless with
 * `POLICY_DENIED` + `delivery: "not_delivered"` so the driver can retry from
 * that step with `--headed` in a single round-trip without duplicating earlier work.
 */
export function findSafePolicyDeniedRetryIndex(result: DesktopCommandResult): number {
  if (result.ok) return -1;
  const data = result.data as { steps?: readonly CompactBatchStepResult[] } | undefined;
  const steps = data?.steps;
  if (!Array.isArray(steps)) return -1;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || step.ok) continue;
    const err = step.error;
    const code = typeof err?.code === "string" ? err.code : "";
    const disp = err?.disposition as { delivery?: unknown; retry?: unknown } | undefined;
    if (code === "POLICY_DENIED" && disp?.delivery === "not_delivered") {
      return i;
    }
    return -1;
  }
  return -1;
}

function isUrlTarget(target: string): boolean {
  return /^(?:https?:|mailto:|ms-settings:|steam:|weixin:|feishu:|lark:|dingtalk:)/i.test(target.trim());
}

function resolveLocalPath(target: string): string | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const expanded = join(homedir(), trimmed.slice(2));
    return existsSync(expanded) ? expanded : undefined;
  }
  if (isAbsolute(trimmed) && existsSync(trimmed)) {
    return trimmed;
  }
  return undefined;
}

async function pruneOldTempScreenshots(): Promise<void> {
  try {
    const files = await readdir(SCREENSHOT_TEMP_DIR);
    const cutoff = Date.now() - SCREENSHOT_GC_AGE_MS;
    await Promise.all(files.map(async file => {
      if (!file.endsWith(".png")) return;
      const fullPath = join(SCREENSHOT_TEMP_DIR, file);
      const info = await stat(fullPath).catch(() => undefined);
      if (info && info.mtimeMs < cutoff) {
        await rm(fullPath, { force: true }).catch(() => undefined);
      }
    }));
  } catch {
    // Temp directory does not exist yet.
  }
}

async function discoverWindowsInstalledApps(signal?: AbortSignal): Promise<InstalledAppEntry[]> {
  const entries: InstalledAppEntry[] = [];
  const seen = new Set<string>();

  const pushEntry = (entry: InstalledAppEntry) => {
    const key = `${normalizeToken(entry.name)}|${entry.appId ?? entry.path ?? ""}`;
    if (!entry.name.trim() || seen.has(key)) return;
    seen.add(key);
    entries.push(entry);
  };

  try {
    const pwsh = Bun.which("pwsh.exe") ?? Bun.which("powershell.exe") ?? "powershell.exe";
    const script = [
      "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [Console]::OutputEncoding } catch {}",
      "Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress",
    ].join("; ");
    const out = await execProcess(pwsh, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      timeoutMs: 8000,
      signal,
    });
    if (out.exitCode === 0 && out.stdout.trim()) {
      const parsed = JSON.parse(out.stdout.trim()) as unknown;
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const obj = item as { Name?: unknown; AppID?: unknown };
        if (typeof obj.Name === "string" && typeof obj.AppID === "string") {
          pushEntry({ name: obj.Name.trim(), appId: obj.AppID.trim() });
        }
      }
    }
  } catch {
    // Fall through to shortcut directory scan.
  }

  // Fast JS scan of Desktop .lnk shortcuts for portable apps not in Start Menu.
  const desktopDir = join(homedir(), "Desktop");
  try {
    const files = await readdir(desktopDir);
    for (const file of files) {
      if (!/\.lnk$/i.test(file)) continue;
      pushEntry({
        name: file.replace(/\.lnk$/i, ""),
        path: join(desktopDir, file),
      });
    }
  } catch {
    // Ignore missing Desktop folder.
  }

  return entries;
}

async function discoverMacInstalledApps(): Promise<InstalledAppEntry[]> {
  const entries: InstalledAppEntry[] = [];
  for (const dir of ["/Applications", "/System/Applications", join(homedir(), "Applications")]) {
    try {
      const items = await readdir(dir);
      for (const item of items) {
        if (!item.endsWith(".app")) continue;
        entries.push({ name: item.replace(/\.app$/i, ""), path: join(dir, item) });
      }
    } catch {
      // Directory may not exist.
    }
  }
  return entries;
}

async function discoverLinuxInstalledApps(): Promise<InstalledAppEntry[]> {
  const entries: InstalledAppEntry[] = [];
  for (const dir of ["/usr/share/applications", join(homedir(), ".local", "share", "applications")]) {
    try {
      const files = await readdir(dir);
      for (const file of files) {
        if (!file.endsWith(".desktop")) continue;
        const fullPath = join(dir, file);
        try {
          const text = await readFile(fullPath, "utf8");
          const nameMatch = /^Name(?:\[zh_CN\])?=(.+)$/m.exec(text) ?? /^Name=(.+)$/m.exec(text);
          const name = nameMatch?.[1]?.trim() || file.replace(/\.desktop$/i, "");
          entries.push({ name, appId: file.replace(/\.desktop$/i, ""), path: fullPath });
        } catch {
          // Skip unreadable desktop file.
        }
      }
    } catch {
      // Directory may not exist.
    }
  }
  return entries;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("DESKTOP_ABORTED"), { code: "DESKTOP_ABORTED" }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error("DESKTOP_ABORTED"), { code: "DESKTOP_ABORTED" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createNativeDesktopDriver(options: {
  readonly sessionKey: string;
  readonly cwd?: () => Promise<string>;
}): DesktopDriver {
  let cachedBinary: ResolvedNativeBinary | null | undefined;
  let cachedApps: readonly InstalledAppEntry[] | undefined;
  let cachedAppsAt = 0;
  let appsLoading: Promise<readonly InstalledAppEntry[]> | undefined;

  function getBinary(): ResolvedNativeBinary | null {
    if (cachedBinary !== undefined) return cachedBinary;
    const which = Bun.which("agent-desktop");
    cachedBinary = resolveNativeAgentDesktopPath({ whichPath: which });
    return cachedBinary;
  }

  async function runAgentDesktop(
    cliArgs: readonly string[],
    runOptions?: { readonly headed?: boolean; readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<DesktopCommandResult> {
    const bin = getBinary();
    if (!bin) {
      cachedBinary = undefined;
      const retryBin = getBinary();
      if (!retryBin) {
        return {
          ok: false,
          code: "AGENT_DESKTOP_NOT_INSTALLED",
          message: "agent-desktop CLI is not installed. Install it via desktop_shell (`npm install -g agent-desktop`) and retry.",
        };
      }
    }
    const resolved = getBinary();
    if (!resolved) {
      return {
        ok: false,
        code: "AGENT_DESKTOP_NOT_INSTALLED",
        message: "agent-desktop CLI is not installed.",
      };
    }

    const finalArgs = [
      ...resolved.prefixArgs,
      "--session",
      options.sessionKey,
      ...(runOptions?.headed ? ["--headed"] : []),
      ...cliArgs,
    ];

    try {
      const out = await execProcess(resolved.executable, finalArgs, {
        env: { ...process.env, AGENT_DESKTOP_SESSION: options.sessionKey },
        timeoutMs: runOptions?.timeoutMs ?? DEFAULT_NATIVE_TIMEOUT_MS,
        signal: runOptions?.signal,
      });
      if (out.timedOut) {
        return { ok: false, code: "DESKTOP_TIMEOUT", message: "Desktop command timed out." };
      }
      const parsed = parseJsonSafe(out.stdout) ?? parseJsonSafe(out.stderr);
      if (!parsed) {
        return out.exitCode === 0
          ? { ok: true, data: out.stdout.trim() }
          : { ok: false, code: "DESKTOP_EXIT_NONZERO", message: (out.stderr || out.stdout).trim() || `Exit code ${out.exitCode}` };
      }
      if (parsed.command === "batch") {
        return compactBatchEnvelope(parsed);
      }
      if (parsed.ok === false) {
        const err = parsed.error as Record<string, unknown> | undefined;
        return {
          ok: false,
          code: typeof err?.code === "string" ? err.code : "DESKTOP_ERROR",
          message: typeof err?.message === "string" ? err.message : "Desktop command failed",
          rawError: err,
        };
      }
      if (parsed.command === "snapshot") {
        return { ok: true, data: compactSnapshotData(parsed.data) };
      }
      return { ok: true, data: parsed.data };
    } catch (error) {
      if ((error as { code?: string })?.code === "DESKTOP_ABORTED") throw error;
      cachedBinary = undefined;
      return {
        ok: false,
        code: "DESKTOP_EXEC_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async function getInstalledApps(signal?: AbortSignal): Promise<readonly InstalledAppEntry[]> {
    const now = Date.now();
    if (cachedApps && now - cachedAppsAt < APP_INDEX_TTL_MS) {
      return cachedApps;
    }
    appsLoading ??= (async () => {
      const discovered = process.platform === "win32"
        ? await discoverWindowsInstalledApps(signal)
        : process.platform === "darwin"
          ? await discoverMacInstalledApps()
          : await discoverLinuxInstalledApps();
      cachedApps = discovered;
      cachedAppsAt = Date.now();
      return discovered;
    })().finally(() => {
      appsLoading = undefined;
    });
    return await appsLoading;
  }

  async function listWindows(signal?: AbortSignal): Promise<readonly DesktopWindowInfo[]> {
    const res = await runAgentDesktop(["list-windows"], { timeoutMs: 4000, signal });
    if (!res.ok) return [];
    return parseWindowsList(res.data);
  }

  async function captureScreenshot(opts: DesktopObserveOptions, signal?: AbortSignal): Promise<DesktopCommandResult> {
    await mkdir(SCREENSHOT_TEMP_DIR, { recursive: true });
    void pruneOldTempScreenshots();
    const shotPath = join(SCREENSHOT_TEMP_DIR, `shot-${randomUUID()}.png`);
    const args = ["screenshot"];
    if (opts.windowId) {
      args.push("--window-id", opts.windowId);
    } else if (opts.app) {
      args.push("--app", opts.app);
    } else {
      args.push("--screen", String(typeof opts.screen === "number" ? Math.max(0, Math.round(opts.screen)) : 0));
    }
    args.push(shotPath);

    const res = await runAgentDesktop(args, { timeoutMs: 10_000, signal });
    if (!res.ok) return res;

    try {
      const bytes = await readFile(shotPath);
      if (bytes.byteLength === 0) {
        return { ok: false, code: "SCREENSHOT_EMPTY", message: "Captured screenshot file was empty." };
      }
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const meta = (res.data && typeof res.data === "object" ? res.data : {}) as Record<string, unknown>;
      return {
        ok: true,
        data: {
          ...(opts.windowId ? { windowId: opts.windowId } : {}),
          ...(opts.app ? { app: opts.app } : {}),
          ...(typeof meta.width === "number" ? { width: meta.width } : {}),
          ...(typeof meta.height === "number" ? { height: meta.height } : {}),
          note: "Screenshot attached inline. For self-drawn/Canvas UI without @refs, click using desktop_act mouse-click with window_id+window_xy (or headed xy).",
          image: {
            kind: "alpha.tool-image",
            source: "path",
            path: shotPath,
            mediaType: "image/png",
            size: bytes.byteLength,
            sha256,
          },
        },
      };
    } catch (error) {
      return {
        ok: false,
        code: "SCREENSHOT_READ_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async function inspect(opts: DesktopObserveOptions, signal?: AbortSignal): Promise<DesktopCommandResult> {
    const mode = opts.mode ?? "snapshot";
    if (mode === "screenshot") {
      return await captureScreenshot(opts, signal);
    }
    if (mode === "windows") {
      const args = ["list-windows"];
      if (opts.app) args.push("--app", opts.app);
      const res = await runAgentDesktop(args, { signal });
      if (!res.ok) return res;
      return { ok: true, data: { windows: parseWindowsList(res.data) } };
    }
    if (mode === "surfaces") {
      const args = ["list-surfaces"];
      if (opts.app) args.push("--app", opts.app);
      if (opts.windowId) args.push("--window-id", opts.windowId);
      return await runAgentDesktop(args, { signal });
    }
    if (mode === "find") {
      const args = ["find"];
      if (opts.app) args.push("--app", opts.app);
      if (opts.windowId) args.push("--window-id", opts.windowId);
      if (opts.root) args.push("--root", opts.root);
      if (opts.role) args.push("--role", opts.role);
      if (opts.name) args.push("--name", opts.name);
      if (opts.text) args.push("--text", opts.text);
      return await runAgentDesktop(args, { signal });
    }
    const args = ["snapshot"];
    if (opts.interactiveOnly !== false) args.push("-i");
    args.push("--compact", "--timeout-ms", String(DEFAULT_SNAPSHOT_TIMEOUT_MS));
    if (mode === "skeleton") args.push("--skeleton");
    if (opts.app) args.push("--app", opts.app);
    if (opts.windowId) args.push("--window-id", opts.windowId);
    if (opts.root) args.push("--root", opts.root);
    if (opts.surface) args.push("--surface", opts.surface);
    if (typeof opts.maxDepth === "number" && opts.maxDepth > 0) {
      args.push("--max-depth", String(Math.min(20, Math.round(opts.maxDepth))));
    }
    const snapRes = await runAgentDesktop(args, { signal });
    // If a self-drawn/CEF window exposes 0 actionable controls, attach a visual screenshot
    // right away inside the same tool call instead of wasting another LLM round-trip.
    if (
      snapRes.ok
      && mode === "snapshot"
      && snapRes.data
      && typeof snapRes.data === "object"
      && (snapRes.data as { noActionableControls?: unknown }).noActionableControls === true
      && (opts.windowId || opts.app)
    ) {
      const shot = await captureScreenshot(opts, signal);
      if (shot.ok && shot.data && typeof shot.data === "object") {
        const shotData = shot.data as Record<string, unknown>;
        return {
          ok: true,
          data: {
            ...(snapRes.data as Record<string, unknown>),
            autoScreenshotAttached: true,
            ...(shotData.image ? { image: shotData.image } : {}),
            ...(typeof shotData.width === "number" ? { width: shotData.width } : {}),
            ...(typeof shotData.height === "number" ? { height: shotData.height } : {}),
          },
        };
      }
    }
    return snapRes;
  }

  async function controlMedia(opts: DesktopMediaOptions, signal?: AbortSignal): Promise<DesktopCommandResult> {
    const repeat = opts.action === "volume-up" || opts.action === "volume-down"
      ? Math.max(1, Math.min(15, opts.steps ?? 3))
      : 1;

    let appState: string | undefined;
    if (opts.app?.trim()) {
      const targetApp = opts.app.trim();
      const windows = await listWindows(signal);
      const existing = matchOpenWindow(targetApp, windows);
      if (!existing) {
        const opened = await openTarget({ target: targetApp, observe: false }, signal);
        if (!opened.ok) return opened;
        appState = "launched";
        // Give freshly launched players a brief moment to register media transport controls.
        await sleep(650, signal);
      } else {
        appState = "already_open";
      }
    }

    if (process.platform === "win32") {
      const ok = await sendWindowsMediaKey(opts.action, repeat);
      if (ok) {
        return {
          ok: true,
          data: {
            action: opts.action,
            method: "windows-native-media-key",
            ...(opts.app ? { app: opts.app, appState } : {}),
            ...(repeat > 1 ? { steps: repeat } : {}),
          },
        };
      }
      return { ok: false, code: "MEDIA_CONTROL_FAILED", message: "Failed to dispatch native Windows media key." };
    }

    if (process.platform === "darwin") {
      const script = opts.action === "mute"
        ? "set volume with output muted"
        : opts.action === "volume-up"
          ? `set volume output volume ((output volume of (get volume settings)) + ${repeat * 6})`
          : opts.action === "volume-down"
            ? `set volume output volume ((output volume of (get volume settings)) - ${repeat * 6})`
            : opts.action === "next"
              ? 'tell application "Music" to next track'
              : opts.action === "prev"
                ? 'tell application "Music" to previous track'
                : opts.action === "stop"
                  ? 'tell application "Music" to stop'
                  : 'tell application "Music" to playpause';
      const out = await execProcess("osascript", ["-e", script], { timeoutMs: 5000, signal });
      return out.exitCode === 0
        ? { ok: true, data: { action: opts.action, method: "macos-osascript", ...(opts.app ? { app: opts.app, appState } : {}) } }
        : { ok: false, code: "MEDIA_CONTROL_FAILED", message: out.stderr.trim() || "macOS media command failed." };
    }

    const linuxCmd = opts.action === "play-pause"
      ? ["playerctl", "play-pause"]
      : opts.action === "next"
        ? ["playerctl", "next"]
        : opts.action === "prev"
          ? ["playerctl", "previous"]
          : opts.action === "stop"
            ? ["playerctl", "stop"]
            : opts.action === "mute"
              ? ["pactl", "set-sink-mute", "@DEFAULT_SINK@", "toggle"]
              : opts.action === "volume-up"
                ? ["pactl", "set-sink-volume", "@DEFAULT_SINK@", `+${repeat * 5}%`]
                : ["pactl", "set-sink-volume", "@DEFAULT_SINK@", `-${repeat * 5}%`];
    const [exe, ...cmdArgs] = linuxCmd;
    if (!exe) return { ok: false, code: "MEDIA_CONTROL_FAILED", message: "Unsupported media action." };
    const out = await execProcess(exe, cmdArgs, { timeoutMs: 5000, signal });
    return out.exitCode === 0
      ? { ok: true, data: { action: opts.action, method: "linux-media", ...(opts.app ? { app: opts.app, appState } : {}) } }
      : { ok: false, code: "MEDIA_CONTROL_FAILED", message: out.stderr.trim() || "Linux media command failed." };
  }

  async function act(opts: DesktopActOptions, signal?: AbortSignal): Promise<DesktopCommandResult> {
    if (!opts.steps.length) {
      return { ok: false, code: "EMPTY_STEPS", message: "Provide at least one desktop step." };
    }
    const entries: Array<{ readonly command: string; readonly args?: Record<string, unknown> }> = [];
    for (const step of opts.steps) {
      const normalized = normalizeBatchStep(step, { confirmedDestructive: opts.confirmedDestructive });
      if (!normalized.ok) {
        return { ok: false, code: normalized.code, message: normalized.message };
      }
      entries.push(normalized.entry);
    }

    if (opts.observeAfter) {
      const snapArgs: Record<string, unknown> = {
        interactive_only: true,
        compact: true,
        timeout_ms: DEFAULT_SNAPSHOT_TIMEOUT_MS,
      };
      if (opts.observeAfter.windowId) snapArgs.window_id = opts.observeAfter.windowId;
      else if (opts.observeAfter.app) snapArgs.app = opts.observeAfter.app;
      entries.push({ command: "snapshot", args: snapArgs });
    }

    const useHeadedUpfront = Boolean(opts.headed) || batchRequiresHeaded(entries);
    const runBatch = async (
      batchEntries: readonly { readonly command: string; readonly args?: Record<string, unknown> }[],
      headed: boolean,
    ) => {
      const cliArgs = ["batch"];
      if (opts.stopOnError !== false) cliArgs.push("--stop-on-error");
      cliArgs.push(JSON.stringify(batchEntries));
      return await runAgentDesktop(cliArgs, { headed, timeoutMs: 30_000, signal });
    };

    const firstResult = await runBatch(entries, useHeadedUpfront);
    if (firstResult.ok || useHeadedUpfront) {
      return firstResult;
    }

    // Transparent single retry with `--headed` only when an unexecuted step hit
    // `POLICY_DENIED` with `delivery: "not_delivered"` (saves an entire LLM round-trip).
    const retryIdx = findSafePolicyDeniedRetryIndex(firstResult);
    if (retryIdx < 0) {
      return firstResult;
    }
    const remaining = entries.slice(retryIdx);
    const retryResult = await runBatch(remaining, true);
    const prevSteps = ((firstResult.data as { steps?: readonly CompactBatchStepResult[] } | undefined)?.steps ?? []).slice(0, retryIdx);
    const retrySteps = ((retryResult.data as { steps?: readonly CompactBatchStepResult[] } | undefined)?.steps ?? []).map((s, offset) => ({
      ...s,
      index: retryIdx + offset,
    }));
    return {
      ...retryResult,
      data: {
        autoHeadedRetryFromStep: retryIdx,
        steps: [...prevSteps, ...retrySteps],
      },
    };
  }

  async function openTarget(opts: DesktopOpenOptions, signal?: AbortSignal): Promise<DesktopCommandResult> {
    const target = opts.target.trim();
    if (!target) {
      return { ok: false, code: "INVALID_TARGET", message: "Target app, URL, or path is required." };
    }

    // 1. Direct URL or existing local file/folder path: instant OS handoff.
    const localPath = resolveLocalPath(target);
    if (isUrlTarget(target) || localPath) {
      const toOpen = localPath ?? target;
      const launched = process.platform === "win32"
        ? spawnDetached("explorer.exe", [toOpen])
        : process.platform === "darwin"
          ? spawnDetached("open", [toOpen])
          : spawnDetached("xdg-open", [toOpen]);
      return launched
        ? { ok: true, data: { action: localPath ? "opened_path" : "opened_url", target: toOpen } }
        : { ok: false, code: "OPEN_FAILED", message: `Failed to open '${toOpen}'.` };
    }

    // 2. Check if a matching window is already open (15 ms native call).
    const beforeWindows = await listWindows(signal);
    const existing = matchOpenWindow(target, beforeWindows);
    if (existing) {
      const steps: DesktopBatchStep[] = [];
      if (existing.minimized) {
        steps.push({ command: "restore", args: { window_id: existing.id } });
      }
      if (!existing.isFocused || existing.minimized) {
        steps.push({ command: "focus-window", args: { window_id: existing.id } });
      }
      if (opts.findText) {
        steps.push({ command: "find", args: { window_id: existing.id, text: opts.findText } });
      } else if (opts.observe) {
        steps.push({
          command: "snapshot",
          args: { window_id: existing.id, interactive_only: true, compact: true, timeout_ms: DEFAULT_SNAPSHOT_TIMEOUT_MS },
        });
      }
      const batchResult = steps.length > 0
        ? await act({ steps, headed: true, stopOnError: false }, signal)
        : { ok: true };
      return {
        ok: true,
        data: {
          action: existing.minimized ? "restored_and_focused" : "focused_existing",
          window: existing,
          ...(steps.length > 0 ? { details: batchResult.data } : {}),
        },
      };
    }

    // 3. Not open yet: resolve from cached installed apps or OS shortcuts, then launch!
    const normTarget = normalizeToken(target);
    let launched = false;
    let matchedLabel = target;
    let launchMethod = "agent-desktop";

    if (process.platform === "win32") {
      const builtinTarget = WINDOWS_SYSTEM_SHORTCUTS[normTarget];
      if (builtinTarget) {
        launched = spawnDetached("explorer.exe", [builtinTarget]);
        matchedLabel = target;
        launchMethod = "windows-builtin";
      } else {
        const installed = await getInstalledApps(signal);
        const matched = matchInstalledApp(target, installed);
        if (matched?.appId) {
          launched = spawnDetached("explorer.exe", [`shell:AppsFolder\\${matched.appId}`]);
          matchedLabel = matched.name;
          launchMethod = "windows-appsfolder";
        } else if (matched?.path) {
          launched = spawnDetached("explorer.exe", [matched.path]);
          matchedLabel = matched.name;
          launchMethod = "windows-shortcut";
        }
      }
    } else if (process.platform === "darwin") {
      const installed = await getInstalledApps(signal);
      const matched = matchInstalledApp(target, installed);
      if (matched) {
        launched = spawnDetached("open", ["-a", matched.path ?? matched.name]);
        matchedLabel = matched.name;
        launchMethod = "macos-open";
      }
    } else {
      const installed = await getInstalledApps(signal);
      const matched = matchInstalledApp(target, installed);
      if (matched?.appId) {
        launched = spawnDetached("gtk-launch", [matched.appId]);
        matchedLabel = matched.name;
        launchMethod = "linux-gtk-launch";
      }
    }

    // Final fallback: direct native `agent-desktop launch <target> --activate`.
    if (!launched) {
      const direct = await runAgentDesktop(["launch", target, "--activate"], { timeoutMs: 8000, signal });
      if (direct.ok) {
        launchMethod = "agent-desktop-launch";
      } else {
        const installed = await getInstalledApps(signal).catch(() => []);
        const suggestions = installed
          .filter(app => !UNWANTED_APP_RE.test(app.name))
          .slice(0, 12)
          .map(app => app.name);
        return {
          ok: false,
          code: direct.code ?? "APP_NOT_FOUND",
          message: `Could not find or launch '${target}'.`,
          data: suggestions.length > 0 ? { installedSample: suggestions } : undefined,
        };
      }
    }

    // 4. Poll briefly for the new window (faster when only opening, deeper when observing).
    const beforeIds = new Set(beforeWindows.map(w => w.id));
    const maxWaitMs = opts.observe || opts.findText ? 4200 : 1400;
    const deadline = Date.now() + maxWaitMs;
    let openedWindow: DesktopWindowInfo | undefined;

    while (Date.now() < deadline) {
      await sleep(180, signal);
      const current = await listWindows(signal);
      openedWindow =
        matchOpenWindow(matchedLabel, current.filter(w => !beforeIds.has(w.id)))
        ?? matchOpenWindow(target, current.filter(w => !beforeIds.has(w.id)))
        ?? matchOpenWindow(matchedLabel, current)
        ?? matchOpenWindow(target, current)
        ?? current.find(w => !beforeIds.has(w.id) && w.isFocused);
      if (openedWindow) break;
    }

    let observation: unknown;
    if (openedWindow && (opts.observe || opts.findText)) {
      const obsRes = opts.findText
        ? await inspect({ windowId: openedWindow.id, mode: "find", text: opts.findText }, signal)
        : await inspect({ windowId: openedWindow.id, mode: "snapshot", interactiveOnly: true }, signal);
      observation = obsRes.ok ? obsRes.data : { error: obsRes.message };
    }

    return {
      ok: true,
      data: {
        action: "launched",
        app: matchedLabel,
        launchMethod,
        ...(openedWindow ? { window: openedWindow } : { windowPending: true }),
        ...(observation !== undefined ? { observation } : {}),
      },
    };
  }

  async function runShell(
    command: string,
    shellOptions?: { readonly cwd?: string; readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<DesktopCommandResult> {
    const trimmed = command.trim();
    if (!trimmed) {
      return { ok: false, code: "INVALID_COMMAND", message: "Command cannot be empty." };
    }
    if (isRedLineCommand(trimmed)) {
      return {
        ok: false,
        code: "RED_LINE_DENIED",
        message: "Command blocked by desktop safety policy (destructive/irreversible).",
      };
    }

    const cwd = shellOptions?.cwd ?? (await options.cwd?.().catch(() => process.cwd())) ?? process.cwd();
    const timeoutMs = Math.min(60_000, Math.max(1000, shellOptions?.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS));

    const isWin = process.platform === "win32";
    const shellExe = isWin
      ? (Bun.which("pwsh.exe") ?? Bun.which("powershell.exe") ?? "powershell.exe")
      : (Bun.which("bash") ?? "/bin/sh");
    const shellArgs = isWin
      ? [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-OutputFormat",
          "Text",
          "-Command",
          `try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [Console]::OutputEncoding } catch {}\n${trimmed}`,
        ]
      : ["-c", trimmed];

    try {
      const out = await execProcess(shellExe, shellArgs, {
        cwd,
        env: { ...process.env, AGENT_DESKTOP_SESSION: options.sessionKey },
        timeoutMs,
        signal: shellOptions?.signal,
      });
      if (out.timedOut) {
        return { ok: false, code: "SHELL_TIMEOUT", message: "Shell command timed out." };
      }
      return {
        ok: out.exitCode === 0,
        ...(out.exitCode === 0 ? {} : { code: "SHELL_EXIT_NONZERO" }),
        data: {
          exitCode: out.exitCode,
          stdout: out.stdout.trim(),
          stderr: out.stderr.trim(),
        },
      };
    } catch (error) {
      if ((error as { code?: string })?.code === "DESKTOP_ABORTED") throw error;
      return {
        ok: false,
        code: "SHELL_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return {
    warmup() {
      getBinary();
      void getInstalledApps().catch(() => undefined);
    },
    listWindows,
    openTarget,
    inspect,
    act,
    controlMedia,
    runShell,
  };
}
