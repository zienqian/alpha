import { useEffect } from "react";
import type { ThemeMode } from "@/components/theme-provider";

export type DesktopCommand =
  | "new-chat"
  | "new-worktree-chat"
  | "open-project"
  | "command-palette"
  | "toggle-sidebar"
  | "toggle-diff"
  | "open-settings"
  | "open-skills"
  | "open-alfi"
  | "open-schedules"
  | "keyboard-shortcuts"
  | "check-for-updates";

export type DesktopBackendStatus =
  | { state: "starting" }
  | { state: "ready" }
  | { state: "error"; code?: string };

export type DesktopWidgetEvent = "activate" | "deactivate" | "toggle";

export type DesktopAppUpdateStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "downloaded"
  | "error";

export type DesktopAppUpdateErrorCode =
  | "NETWORK_ERROR"
  | "RATE_LIMITED"
  | "INVALID_RELEASE"
  | "NO_ASSET"
  | "DOWNLOAD_FAILED"
  | "CHECKSUM_MISMATCH"
  | "CANCELLED";

export interface DesktopAppUpdateState {
  readonly status: DesktopAppUpdateStatus;
  readonly currentVersion: string;
  readonly autoCheck: boolean;
  readonly latestVersion?: string;
  readonly releaseName?: string;
  readonly releaseNotes?: string;
  readonly releaseUrl?: string;
  readonly publishedAt?: string;
  readonly assetName?: string;
  readonly assetSize?: number;
  readonly hasDirectDownload: boolean;
  readonly downloadedBytes?: number;
  readonly totalBytes?: number;
  readonly downloadedPath?: string;
  readonly checksumVerified?: boolean;
  readonly lastCheckedAt?: string;
  readonly skippedVersion?: string;
  readonly dismissed: boolean;
  readonly manualCheck: boolean;
  readonly errorCode?: DesktopAppUpdateErrorCode;
}

export interface DesktopUpdaterBridge {
  getState: () => Promise<DesktopAppUpdateState>;
  onStateChange: (listener: (state: DesktopAppUpdateState) => void) => () => void;
  checkForUpdates: () => Promise<DesktopAppUpdateState>;
  downloadUpdate: () => Promise<DesktopAppUpdateState>;
  cancelDownload: () => Promise<DesktopAppUpdateState>;
  openReleasePage: () => Promise<boolean>;
  revealDownload: () => Promise<boolean>;
  dismiss: () => Promise<DesktopAppUpdateState>;
  skipVersion: () => Promise<DesktopAppUpdateState>;
  setAutoCheck: (enabled: boolean) => Promise<DesktopAppUpdateState>;
}

declare global {
  interface Window {
    alphacodeDesktop?: {
      platform: string;
      translucent?: boolean;
      selectDirectory?: () => Promise<string | null>;
      notify?: (notification: { sessionId: string; title: string; kind: "completed" | "approval" | "failed" }) => void;
      onNotificationClick?: (listener: (sessionId: string) => void) => () => void;
      onCommand?: (listener: (command: DesktopCommand) => void) => () => void;
      setAppearance: (appearance: { color: string; symbolColor: string; theme?: ThemeMode }) => void;
      getBackendStatus?: () => Promise<DesktopBackendStatus>;
      onBackendStatus?: (listener: (status: DesktopBackendStatus) => void) => () => void;
      retryBackend?: () => Promise<DesktopBackendStatus>;
      enterDesktopMode?: () => Promise<boolean>;
      exitDesktopMode?: () => Promise<boolean>;
      onDesktopModeChange?: (listener: (active: boolean) => void) => () => void;
      setWidgetInteractive?: (interactive: boolean) => void;
      setWidgetFocusable?: (focusable: boolean) => void;
      startWidgetDrag?: () => void;
      moveWidgetDrag?: () => void;
      endWidgetDrag?: () => void;
      onWidgetEvent?: (listener: (event: DesktopWidgetEvent) => void) => () => void;
      quit?: () => void;
      updater?: DesktopUpdaterBridge;
    };
  }
}

// Electron's bridge intentionally accepts #rrggbb only. Canvas converts CSS
// colors (including OKLCH/color-mix) to sRGB without broadening that IPC API.
export function desktopColor(value: string): string | undefined {
  if (/^#[\da-f]{6}$/i.test(value)) return value;
  if (typeof CSS === "undefined" || !CSS.supports("color", value)) return;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return;
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  return `#${Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3).map(channel => channel.toString(16).padStart(2, "0")).join("")}`;
}

export function detectDesktopPlatform(): string | undefined {
  if (typeof window === "undefined") return undefined;
  if (window.alphacodeDesktop?.platform) return window.alphacodeDesktop.platform;
  if (typeof navigator === "undefined") return undefined;
  const ua = navigator.userAgent ?? "";
  if (!/\bElectron\//.test(ua)) return undefined;
  if (/\bMacintosh\b|\bMac OS X\b/i.test(ua)) return "darwin";
  if (/\bWindows\b/i.test(ua)) return "win32";
  if (/\bLinux\b/i.test(ua)) return "linux";
  return undefined;
}

export function syncDesktopAppearance(theme?: ThemeMode) {
  const root = document.documentElement;
  const platform = detectDesktopPlatform();
  if (platform) root.dataset.desktop = platform;
  const desktop = window.alphacodeDesktop;
  if (!desktop) return;
  if (desktop.translucent) root.dataset.translucent = "true";
  else delete root.dataset.translucent;
  const styles = getComputedStyle(root);
  const rawSurface = styles.getPropertyValue("--shell").trim() || styles.getPropertyValue("--background").trim();
  const color = desktopColor(rawSurface);
  const symbolColor = desktopColor(styles.getPropertyValue("--foreground").trim());
  if (color && symbolColor) {
    desktop.setAppearance(theme ? { color, symbolColor, theme } : { color, symbolColor });
  }
}

export function DesktopTitlebar() {
  useEffect(() => {
    if (!detectDesktopPlatform()) return;
    syncDesktopAppearance();
    // CSS hot updates do not rerun the theme provider. Refresh native window
    // controls after Vite applies styles so their foreground stays synchronized.
    const hot = import.meta.hot;
    if (!hot || typeof hot.on !== "function") return;
    const refresh = () => syncDesktopAppearance();
    hot.on("vite:afterUpdate", refresh);
    return () => {
      if (typeof hot.off === "function") hot.off("vite:afterUpdate", refresh);
    };
  }, []);

  return null;
}
