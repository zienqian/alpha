import { contextBridge, ipcRenderer } from "electron";
import type { BackendStatus } from "./backend";
import { isDesktopCommand, type DesktopCommand } from "./commands";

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
  quit: () => {
    ipcRenderer.send("app:quit");
  },
});
