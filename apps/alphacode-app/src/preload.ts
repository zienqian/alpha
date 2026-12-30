import { contextBridge, ipcRenderer } from "electron";
import type { BackendStatus } from "./backend";
import { isDesktopCommand, isDesktopWidgetEvent, type DesktopCommand, type DesktopWidgetEvent } from "./commands";
import { isAppUpdateState, type AppUpdateState } from "./update-contract";

function isBackendStatus(value: unknown): value is BackendStatus {
  if (!value || typeof value !== "object" || !("state" in value)) return false;
  const state = (value as { state?: unknown }).state;
  return state === "starting" || state === "ready" || state === "error";
}

const platform = process.platform;
const translucent = process.argv.includes("--alphacode-translucent");

function applyDesktopDataset() {
  const root = document.documentElement;
  if (!root) return;
  root.dataset.desktop = platform;
  if (translucent) root.dataset.translucent = "true";
  else delete root.dataset.translucent;
  if (typeof window !== "undefined" && window.location.pathname.startsWith("/desktop-widget")) {
    root.dataset.desktopWidget = "true";
  }
}

if (typeof document !== "undefined") {
  if (document.documentElement) applyDesktopDataset();
  else window.addEventListener("DOMContentLoaded", applyDesktopDataset, { once: true });
}

ipcRenderer.on("desktop:fullscreen", (_event, fullscreen: unknown) => {
  const root = typeof document !== "undefined" ? document.documentElement : null;
  if (!root) return;
  if (fullscreen === true) root.dataset.desktopFullscreen = "true";
  else delete root.dataset.desktopFullscreen;
});

// Expose only specific native capabilities; filesystem access stays in the host.
contextBridge.exposeInMainWorld("alphacodeDesktop", {
  platform,
  translucent,
  selectDirectory: (): Promise<string | null> => ipcRenderer.invoke("project:select-directory"),
  notify: (notification: { sessionId: string; title: string; kind: "completed" | "approval" | "failed" }) => {
    ipcRenderer.send("session:notify", notification);
  },
  onNotificationClick: (listener: (sessionId: string) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, sessionId: unknown) => {
      if (typeof sessionId === "string") listener(sessionId);
    };
    ipcRenderer.on("session:notification-click", receive);
    return () => ipcRenderer.removeListener("session:notification-click", receive);
  },
  onCommand: (listener: (command: DesktopCommand) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, command: unknown) => {
      if (isDesktopCommand(command)) listener(command);
    };
    ipcRenderer.on("desktop:command", receive);
    return () => ipcRenderer.removeListener("desktop:command", receive);
  },
  setAppearance: (appearance: { color: string; symbolColor: string; theme?: "light" | "dark" | "system" }) => {
    ipcRenderer.send("window:appearance", appearance);
  },
  getBackendStatus: (): Promise<BackendStatus> => ipcRenderer.invoke("backend:status"),
  onBackendStatus: (listener: (status: BackendStatus) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, status: unknown) => {
      if (isBackendStatus(status)) listener(status);
    };
    ipcRenderer.on("backend:status", receive);
    return () => ipcRenderer.removeListener("backend:status", receive);
  },
  retryBackend: (): Promise<BackendStatus> => ipcRenderer.invoke("backend:retry"),
  enterDesktopMode: (): Promise<boolean> => ipcRenderer.invoke("desktop-mode:enter"),
  exitDesktopMode: (): Promise<boolean> => ipcRenderer.invoke("desktop-mode:exit"),
  onDesktopModeChange: (listener: (active: boolean) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, active: unknown) => {
      if (typeof active === "boolean") listener(active);
    };
    ipcRenderer.on("desktop-mode:change", receive);
    return () => ipcRenderer.removeListener("desktop-mode:change", receive);
  },
  setWidgetInteractive: (interactive: boolean) => {
    ipcRenderer.send("desktop-widget:set-interactive", interactive);
  },
  setWidgetFocusable: (focusable: boolean) => {
    ipcRenderer.send("desktop-widget:set-focusable", focusable);
  },
  startWidgetDrag: () => {
    ipcRenderer.send("desktop-widget:drag-start");
  },
  moveWidgetDrag: () => {
    ipcRenderer.send("desktop-widget:drag-move");
  },
  endWidgetDrag: () => {
    ipcRenderer.send("desktop-widget:drag-end");
  },
  onWidgetEvent: (listener: (event: DesktopWidgetEvent) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) => {
      if (isDesktopWidgetEvent(value)) listener(value);
    };
    ipcRenderer.on("desktop-widget:event", receive);
    return () => ipcRenderer.removeListener("desktop-widget:event", receive);
  },
  quit: () => {
    ipcRenderer.send("app:quit");
  },
  updater: {
    getState: (): Promise<AppUpdateState> => ipcRenderer.invoke("updater:get-state"),
    onStateChange: (listener: (state: AppUpdateState) => void) => {
      const receive = (_event: Electron.IpcRendererEvent, value: unknown) => {
        if (isAppUpdateState(value)) listener(value);
      };
      ipcRenderer.on("updater:state", receive);
      return () => ipcRenderer.removeListener("updater:state", receive);
    },
    checkForUpdates: (): Promise<AppUpdateState> => ipcRenderer.invoke("updater:check"),
    downloadUpdate: (): Promise<AppUpdateState> => ipcRenderer.invoke("updater:download"),
    cancelDownload: (): Promise<AppUpdateState> => ipcRenderer.invoke("updater:cancel-download"),
    openReleasePage: (): Promise<boolean> => ipcRenderer.invoke("updater:open-release"),
    revealDownload: (): Promise<boolean> => ipcRenderer.invoke("updater:reveal-download"),
    dismiss: (): Promise<AppUpdateState> => ipcRenderer.invoke("updater:dismiss"),
    skipVersion: (): Promise<AppUpdateState> => ipcRenderer.invoke("updater:skip-version"),
    setAutoCheck: (enabled: boolean): Promise<AppUpdateState> => ipcRenderer.invoke("updater:set-auto-check", enabled),
  },
});
