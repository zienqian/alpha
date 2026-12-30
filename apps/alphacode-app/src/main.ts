import { app, BrowserWindow, dialog, globalShortcut, Menu, nativeImage, nativeTheme, net, Notification, powerMonitor, protocol, screen, session, shell, Tray, type MenuItemConstructorOptions } from "electron";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerNotificationIdentity } from "./notification-identity";
import { readFile } from "node:fs/promises";
import { homedir, release } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createBackend, type BackendStatus } from "./backend";
import { withBundledCommands } from "./cli-command";
import type { DesktopCommand, DesktopWidgetEvent } from "./commands";
import { installCliCommand, syncInstalledCliBridge } from "./install-cli";
import { promptAndMoveToApplications } from "./mac-applications";
import { buildApplicationMenuTemplate } from "./menu";
import { applicationContentSecurityPolicy, applicationURL, assetPath, clampDesktopWidgetPosition, createRendererCrashGuard, databaseArgument, desktopModeGlobalShortcut, developmentURL, documentPath, externalURL, isAllowedRendererPermission, isAllowedSubframeURL, isApplicationURL, isRendererURL, resolveDesktopWidgetBounds, shouldShowNotification, supportsNativeGlass, userDataDirectoryName } from "./policy";
import { createAppUpdater, DEFAULT_FOCUS_CHECK_INTERVAL_MS, parseStableVersion, type AppUpdater } from "./updater";
import { createElectronUpdateFetch } from "./updater-net";

const applicationName = "AlphaCode";
const applicationIcon = join(app.getAppPath(), "assets", process.platform === "win32" ? "icon.ico" : "icon.png");
const rendererURL = developmentURL(process.env.VITE_DEV_SERVER_URL, app.isPackaged);
const trustedRenderer = (url: string) => isRendererURL(url, rendererURL);
app.setName(applicationName);
// Allow Desktop Mode's overlay window to start voice capture & TTS immediately upon opening
// (including via main-window toggle or global shortcut without a prior click inside the overlay).
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
const userData = join(app.getPath("appData"), userDataDirectoryName(rendererURL));
mkdirSync(userData, { recursive: true });
app.setPath("userData", userData);
if (process.platform === "win32") app.setAppUserModelId("com.alpha.alphacodeapp");
protocol.registerSchemesAsPrivileged([{ scheme: "alphacode-app", privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
} }]);

let window: BrowserWindow | undefined;
let widgetWindow: BrowserWindow | undefined;
let widgetOpening: Promise<BrowserWindow> | undefined;
let tray: Tray | undefined;
let desktopModeActive = false;
let isQuitting = false;
let widgetDragOrigin: { cursorX: number; cursorY: number; winX: number; winY: number } | undefined;
let opening: Promise<void> | undefined;
let backend: ReturnType<typeof createBackend> | undefined;
let backendStatus: BackendStatus = rendererURL ? { state: "ready" } : { state: "starting" };
let backendConnecting: Promise<void> | undefined;
let updater: AppUpdater | undefined;
let savedTheme: "light" | "dark" | "system" | undefined;
const chinese = () => app.getLocale().startsWith("zh");
const label = (zh: string, en: string) => chinese() ? zh : en;
const focus = () => { if (window?.isMinimized()) window.restore(); window?.show(); window?.focus(); };

function resolveCurrentAppVersion(): string {
  if (app.isPackaged) return app.getVersion();
  try {
    const manifest = JSON.parse(readFileSync(join(app.getAppPath(), "package.json"), "utf8")) as { version?: unknown };
    if (typeof manifest.version === "string" && parseStableVersion(manifest.version)) {
      return manifest.version;
    }
  } catch { /* Fall back to Electron's app version when local manifest is unavailable. */ }
  return app.getVersion();
}

function handleCheckForUpdates() {
  sendDesktopCommand("check-for-updates");
  void updater?.checkForUpdates({ manual: true });
}

function sendWidgetEvent(event: DesktopWidgetEvent) {
  if (widgetWindow && !widgetWindow.isDestroyed()) {
    widgetWindow.webContents.send("desktop-widget:event", event);
  }
}

function notifyMainDesktopMode(active: boolean) {
  if (window && !window.isDestroyed()) {
    window.webContents.send("desktop-mode:change", active);
  }
}

function persistWidgetPosition(target: BrowserWindow) {
  if (target.isDestroyed()) return;
  const [x = 0, y = 0] = target.getPosition();
  const stateFile = join(app.getPath("userData"), "desktop-widget.json");
  try {
    mkdirSync(app.getPath("userData"), { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ x, y }));
  } catch { /* Position persistence is best-effort. */ }
}

function updateTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const menu = Menu.buildFromTemplate([
    {
      label: label("展开 / 收起悬浮光球", "Toggle Floating Orb"),
      click: () => {
        if (desktopModeActive) sendWidgetEvent("toggle");
        else void enterDesktopMode();
      },
    },
    {
      label: label("返回 AlphaCode 主窗口", "Return to AlphaCode"),
      click: () => { void exitDesktopMode(); },
    },
    { type: "separator" },
    {
      label: label("退出 AlphaCode", "Quit AlphaCode"),
      click: () => { app.quit(); },
    },
  ]);
  tray.setContextMenu(menu);
}

function ensureTray() {
  if (tray && !tray.isDestroyed()) {
    updateTrayMenu();
    return;
  }
  try {
    const rawIcon = nativeImage.createFromPath(applicationIcon);
    const trayIcon = process.platform === "darwin" ? rawIcon.resize({ width: 18, height: 18 }) : rawIcon;
    tray = new Tray(trayIcon);
    tray.setToolTip(applicationName);
    tray.on("click", () => {
      if (desktopModeActive) sendWidgetEvent("toggle");
      else focus();
    });
    tray.on("double-click", () => { void exitDesktopMode(); });
    updateTrayMenu();
  } catch (error) {
    console.warn("[alphacode-app] Could not create system tray icon:", error);
  }
}

function destroyTray() {
  if (tray && !tray.isDestroyed()) {
    tray.destroy();
  }
  tray = undefined;
}

async function createDesktopWidgetWindow(): Promise<BrowserWindow> {
  if (widgetWindow && !widgetWindow.isDestroyed()) return widgetWindow;
  if (widgetOpening) return widgetOpening;

  widgetOpening = (async () => {
    const stateFile = join(app.getPath("userData"), "desktop-widget.json");
    let saved: { x?: unknown; y?: unknown } = {};
    try { saved = JSON.parse(await readFile(stateFile, "utf8")) ?? {}; } catch { /* Default top-center placement. */ }

    const primary = screen.getPrimaryDisplay().workArea;
    const allWorkAreas = screen.getAllDisplays().map(display => display.workArea);
    const bounds = resolveDesktopWidgetBounds(primary, allWorkAreas, saved);

    const created = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: true,
      show: false,
      title: `${applicationName} Desktop`,
      icon: applicationIcon,
      ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
      webPreferences: {
        preload: join(__dirname, "preload.cjs"),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        spellcheck: true,
      },
    });

    created.setAlwaysOnTop(true, "screen-saver");
    created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    created.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
      if (errorCode !== -3) {
        console.error(`[alphacode-app] Desktop widget failed to load (${errorCode}): ${errorDescription} [${validatedURL}]`);
      }
    });
    created.webContents.on("render-process-gone", (_event, details) => {
      console.error(`[alphacode-app] Desktop widget renderer exited: ${details.reason} (exitCode=${details.exitCode})`);
    });

    widgetWindow = created;

    const verifyWidgetSender = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) =>
      event.senderFrame === created.webContents.mainFrame && trustedRenderer(event.senderFrame.url);

    created.webContents.ipc.handle("desktop-mode:exit", async event => {
      if (!verifyWidgetSender(event)) throw new Error("UNTRUSTED_RENDERER");
      return exitDesktopMode();
    });

    created.webContents.ipc.on("desktop-widget:set-interactive", (event, interactive: unknown) => {
      if (!verifyWidgetSender(event) || typeof interactive !== "boolean" || created.isDestroyed()) return;
      if (interactive) created.setIgnoreMouseEvents(false);
      else created.setIgnoreMouseEvents(true, { forward: true });
    });

    created.webContents.ipc.on("desktop-widget:set-focusable", (event, focusable: unknown) => {
      if (!verifyWidgetSender(event) || typeof focusable !== "boolean" || created.isDestroyed()) return;
      try {
        if (focusable) {
          created.setFocusable(true);
          if (created.isVisible()) created.focus();
        } else {
          if (created.isFocused()) created.blur();
          created.setFocusable(false);
        }
      } catch { /* Focus toggling is best-effort across window managers. */ }
    });

    created.webContents.ipc.on("desktop-widget:drag-start", event => {
      if (!verifyWidgetSender(event) || created.isDestroyed()) return;
      const cursor = screen.getCursorScreenPoint();
      const [winX = 0, winY = 0] = created.getPosition();
      widgetDragOrigin = { cursorX: cursor.x, cursorY: cursor.y, winX, winY };
      created.setIgnoreMouseEvents(false);
    });

    created.webContents.ipc.on("desktop-widget:drag-move", event => {
      if (!verifyWidgetSender(event) || !widgetDragOrigin || created.isDestroyed()) return;
      const cursor = screen.getCursorScreenPoint();
      const rawX = widgetDragOrigin.winX + (cursor.x - widgetDragOrigin.cursorX);
      const rawY = widgetDragOrigin.winY + (cursor.y - widgetDragOrigin.cursorY);
      const display = screen.getDisplayNearestPoint(cursor);
      const clamped = clampDesktopWidgetPosition(rawX, rawY, display.workArea);
      created.setPosition(clamped.x, clamped.y, false);
    });

    created.webContents.ipc.on("desktop-widget:drag-end", event => {
      if (!verifyWidgetSender(event) || created.isDestroyed()) return;
      widgetDragOrigin = undefined;
      persistWidgetPosition(created);
    });

    created.webContents.setWindowOpenHandler(({ url }) => {
      const safe = externalURL(url);
      if (safe) void shell.openExternal(safe).catch(() => undefined);
      return { action: "deny" };
    });
    created.webContents.on("will-navigate", (event, url) => {
      if (!trustedRenderer(url)) event.preventDefault();
    });
    created.webContents.on("will-redirect", (event, url) => {
      if (!trustedRenderer(url)) event.preventDefault();
    });
    created.webContents.on("will-attach-webview", event => event.preventDefault());

    created.on("close", event => {
      persistWidgetPosition(created);
      if (!isQuitting) {
        event.preventDefault();
        void exitDesktopMode();
      }
    });
    created.on("closed", () => {
      if (widgetWindow === created) widgetWindow = undefined;
      widgetDragOrigin = undefined;
    });

    const widgetURL = new URL("desktop-widget", rendererURL ?? applicationURL).href;
    await created.loadURL(widgetURL);
    return created;
  })().finally(() => { widgetOpening = undefined; });

  return widgetOpening;
}

async function enterDesktopMode(): Promise<boolean> {
  const widget = await createDesktopWidgetWindow();
  desktopModeActive = true;
  ensureTray();
  notifyMainDesktopMode(true);
  if (!widget.isDestroyed()) {
    // Show and raise the floating widget BEFORE hiding the main window so Windows
    // keeps the overlay above other apps instead of deactivating the process first.
    widget.setIgnoreMouseEvents(false);
    try { widget.setFocusable(true); } catch { /* Best-effort. */ }
    widget.setAlwaysOnTop(true, "screen-saver");
    widget.show();
    widget.moveTop();
    widget.focus();
    sendWidgetEvent("activate");
  }
  if (window && !window.isDestroyed() && window.isVisible()) {
    window.hide();
  }
  if (!widget.isDestroyed()) {
    widget.setAlwaysOnTop(true, "screen-saver");
    widget.moveTop();
  }
  return true;
}

async function exitDesktopMode(): Promise<boolean> {
  desktopModeActive = false;
  widgetDragOrigin = undefined;
  if (widgetWindow && !widgetWindow.isDestroyed()) {
    sendWidgetEvent("deactivate");
    persistWidgetPosition(widgetWindow);
    widgetWindow.hide();
  }
  destroyTray();
  if (window && !window.isDestroyed()) {
    focus();
    notifyMainDesktopMode(false);
  } else if (!isQuitting && !opening) {
    opening = createWindow().finally(() => { opening = undefined; });
    await opening;
  }
  return false;
}

function setBackendStatus(next: BackendStatus) {
  backendStatus = next;
  if (window && !window.isDestroyed()) {
    window.webContents.send("backend:status", next);
  }
}

function ensureBackend(): Promise<void> {
  if (rendererURL || !backend) {
    setBackendStatus({ state: "ready" });
    return Promise.resolve();
  }
  if (backendStatus.state === "ready") return Promise.resolve();
  return backendConnecting ??= (async () => {
    setBackendStatus({ state: "starting" });
    try {
      await backend.connect();
      setBackendStatus({ state: "ready" });
    } catch (error) {
      const code = error instanceof Error ? error.message : "SERVER_START_FAILED";
      setBackendStatus({ state: "error", code });
      if (window && !window.isDestroyed() && !window.isVisible()) window.show();
    } finally {
      backendConnecting = undefined;
    }
  })();
}

function sendDesktopCommand(command: DesktopCommand) {
  if (window && !window.isDestroyed()) {
    focus();
    window.webContents.send("desktop:command", command);
    return;
  }
  if (!opening) {
    opening = createWindow().then(() => {
      if (window && !window.isDestroyed()) {
        window.webContents.send("desktop:command", command);
      }
    }).finally(() => { opening = undefined; });
  }
}

async function handleInstallCliCommand() {
  try {
    const result = await installCliCommand({ root: join(process.resourcesPath, "runtime"), home: app.getPath("home") });
    await dialog.showMessageBox({ type: "info", title: applicationName,
      message: result.kind === "existing"
        ? label("保留已安装的 CLI", "Using your existing CLI")
        : label("终端命令已安装", "Terminal command installed"),
      detail: result.kind === "existing"
        ? label(`已有命令未被修改：\n${result.command}`, `Your existing command was left unchanged:\n${result.command}`)
        : label(`重新打开终端后运行 alphacode。\n${result.command}`, `Open a new terminal and run alphacode.\n${result.command}`),
    });
  } catch (error) {
    await dialog.showMessageBox({ type: "error", title: applicationName,
      message: label("无法安装终端命令", "Could not install the terminal command"),
      detail: error instanceof Error && error.message === "UNSUPPORTED_SHELL"
        ? label("当前 Shell 尚不支持自动配置。可手动将 ~/.alphacode/bin 加入 PATH。", "This shell does not support automatic setup. Add ~/.alphacode/bin to PATH manually.")
        : label("请检查用户目录和 Shell 配置文件的写入权限，然后重试。", "Check write access to your home directory and shell configuration, then retry."),
    });
  }
}

async function handleMoveToApplications(manual: boolean) {
  const result = await promptAndMoveToApplications({
    platform: process.platform,
    isPackaged: app.isPackaged,
    locale: app.getLocale(),
    applicationName,
    userDataDir: app.getPath("userData"),
    manual,
    isInApplicationsFolder: () => app.isInApplicationsFolder(),
    moveToApplicationsFolder: options => app.moveToApplicationsFolder(options),
    showDialog: options => window && !window.isDestroyed()
      ? dialog.showMessageBox(window, options)
      : dialog.showMessageBox(options),
    showConflictDialogSync: options => window && !window.isDestroyed()
      ? dialog.showMessageBoxSync(window, options)
      : dialog.showMessageBoxSync(options),
    onBeforeMove: () => { app.releaseSingleInstanceLock(); },
    onMoveAbort: () => { app.requestSingleInstanceLock(); },
  });
  if (result.moved) isQuitting = true;
  return result;
}

function installMenu() {
  let canMoveToApplications = false;
  if (process.platform === "darwin" && app.isPackaged) {
    try { canMoveToApplications = !app.isInApplicationsFolder(); } catch { canMoveToApplications = false; }
  }
  const menu = buildApplicationMenuTemplate({
    platform: process.platform,
    locale: app.getLocale(),
    isPackaged: app.isPackaged,
    applicationName,
    onCommand: sendDesktopCommand,
    onInstallCli: app.isPackaged ? () => { void handleInstallCliCommand(); } : undefined,
    onMoveToApplications: canMoveToApplications ? () => { void handleMoveToApplications(true); } : undefined,
    onCheckForUpdates: handleCheckForUpdates,
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
}

async function createWindow() {
  if (window && !window.isDestroyed()) { focus(); return; }
  const stateFile = join(app.getPath("userData"), "window.json");
  let saved: { x?: number; y?: number; width?: number; height?: number; maximized?: boolean; theme?: unknown } = {};
  try { saved = JSON.parse(await readFile(stateFile, "utf8")) ?? {}; } catch { /* First launch uses centered defaults. */ }
  if (saved.theme === "light" || saved.theme === "dark" || saved.theme === "system") {
    savedTheme = saved.theme;
    nativeTheme.themeSource = saved.theme;
  }
  const { x, y } = saved;
  const width = typeof saved.width === "number" && Number.isFinite(saved.width) ? Math.max(680, Math.min(saved.width, 2560)) : 1200;
  const height = typeof saved.height === "number" && Number.isFinite(saved.height) ? Math.max(520, Math.min(saved.height, 1600)) : 820;
  const position = typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y) && screen.getAllDisplays().some(({ workArea }) =>
    x + width > workArea.x + 100 && x < workArea.x + workArea.width - 100
    && y >= workArea.y && y < workArea.y + workArea.height - 100) ? { x, y } : {};
  const translucent = supportsNativeGlass(process.platform, release());
  const backgroundColor = translucent ? "#00000000" : nativeTheme.shouldUseDarkColors ? "#141414" : "#f5f5f5";
  const created = new BrowserWindow({ ...position, width, height, minWidth: 680, minHeight: 520,
    title: applicationName, icon: applicationIcon, show: false, autoHideMenuBar: true,
    backgroundColor, titleBarStyle: "hidden",
    ...(process.platform === "darwin" ? {
      vibrancy: "sidebar" as const,
      visualEffectState: "followWindow" as const,
      trafficLightPosition: { x: 14, y: 15 },
      titleBarOverlay: true,
    } : {
      ...(translucent ? { backgroundMaterial: "acrylic" as const } : {}),
      titleBarOverlay: {
        // Let the renderer's titlebar and modal backdrops show through the controls.
        color: "#00000000", symbolColor: nativeTheme.shouldUseDarkColors ? "#f5f5f5" : "#171717", height: 44,
      },
    }),
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      additionalArguments: translucent ? ["--alphacode-translucent"] : [],
      nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, spellcheck: true,
    },
  });
  window = created;
  created.webContents.ipc.handle("project:select-directory", async event => {
    if (event.senderFrame !== created.webContents.mainFrame || !trustedRenderer(event.senderFrame.url)) throw new Error("UNTRUSTED_RENDERER");
    const result = await dialog.showOpenDialog(created, {
      title: label("选择项目目录", "Select project directory"), properties: ["openDirectory"],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  created.webContents.ipc.handle("backend:status", event => {
    if (event.senderFrame !== created.webContents.mainFrame || !trustedRenderer(event.senderFrame.url)) throw new Error("UNTRUSTED_RENDERER");
    return backendStatus;
  });
  created.webContents.ipc.handle("backend:retry", async event => {
    if (event.senderFrame !== created.webContents.mainFrame || !trustedRenderer(event.senderFrame.url)) throw new Error("UNTRUSTED_RENDERER");
    await ensureBackend();
    return backendStatus;
  });
  created.webContents.ipc.handle("desktop-mode:enter", async event => {
    if (event.senderFrame !== created.webContents.mainFrame || !trustedRenderer(event.senderFrame.url)) throw new Error("UNTRUSTED_RENDERER");
    return enterDesktopMode();
  });
  created.webContents.ipc.handle("desktop-mode:exit", async event => {
    if (event.senderFrame !== created.webContents.mainFrame || !trustedRenderer(event.senderFrame.url)) throw new Error("UNTRUSTED_RENDERER");
    return exitDesktopMode();
  });
  const verifyMainSender = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => {
    if (event.senderFrame !== created.webContents.mainFrame || !trustedRenderer(event.senderFrame.url)) {
      throw new Error("UNTRUSTED_RENDERER");
    }
  };
  created.webContents.ipc.handle("updater:get-state", event => {
    verifyMainSender(event);
    return updater?.getState();
  });
  created.webContents.ipc.handle("updater:check", async event => {
    verifyMainSender(event);
    return updater?.checkForUpdates({ manual: true });
  });
  created.webContents.ipc.handle("updater:download", async event => {
    verifyMainSender(event);
    return updater?.downloadUpdate();
  });
  created.webContents.ipc.handle("updater:cancel-download", async event => {
    verifyMainSender(event);
    return updater?.cancelDownload();
  });
  created.webContents.ipc.handle("updater:open-release", async event => {
    verifyMainSender(event);
    return updater ? updater.openReleasePage() : false;
  });
  created.webContents.ipc.handle("updater:reveal-download", event => {
    verifyMainSender(event);
    return updater ? updater.revealDownload() : false;
  });
  created.webContents.ipc.handle("updater:dismiss", event => {
    verifyMainSender(event);
    return updater?.dismiss();
  });
  created.webContents.ipc.handle("updater:skip-version", event => {
    verifyMainSender(event);
    return updater?.skipVersion();
  });
  created.webContents.ipc.handle("updater:set-auto-check", (event, enabled: unknown) => {
    verifyMainSender(event);
    if (typeof enabled !== "boolean") return updater?.getState();
    return updater?.setAutoCheck(enabled);
  });
  created.webContents.ipc.on("app:quit", event => {
    if (event.senderFrame !== created.webContents.mainFrame || !trustedRenderer(event.senderFrame.url)) return;
    app.quit();
  });
  created.webContents.ipc.on("window:appearance", (event, appearance: unknown) => {
    if (event.senderFrame !== created.webContents.mainFrame || !trustedRenderer(event.senderFrame.url)) return;
    if (!appearance || typeof appearance !== "object" || !("color" in appearance) || !("symbolColor" in appearance)) return;
    const { color, symbolColor, theme } = appearance as { color: unknown; symbolColor: unknown; theme?: unknown };
    if (typeof color !== "string" || typeof symbolColor !== "string" || !/^#[\da-f]{6}$/i.test(color) || !/^#[\da-f]{6}$/i.test(symbolColor)) return;
    if (theme === "light" || theme === "dark" || theme === "system") {
      savedTheme = theme;
      nativeTheme.themeSource = theme;
    }
    if (!translucent) created.setBackgroundColor(color);
    if (process.platform !== "darwin") created.setTitleBarOverlay({ color: "#00000000", symbolColor });
  });
  const notifications = new Set<Notification>();
  created.webContents.ipc.on("session:notify", (event, value: unknown) => {
    if (event.senderFrame !== created.webContents.mainFrame || !trustedRenderer(event.senderFrame.url)) return;
    if (!value || typeof value !== "object") return;
    const { sessionId, title, kind } = value as { sessionId?: unknown; title?: unknown; kind?: unknown };
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 256 || typeof title !== "string" || title.length > 1000) return;
    if (kind !== "completed" && kind !== "approval" && kind !== "failed") return;
    if (!shouldShowNotification(created, Notification.isSupported())) return;
    try {
      const notification = new Notification({
        title: kind === "approval" ? label("需要你确认操作", "Your approval is needed")
          : kind === "failed" ? label("对话需要你处理", "Your conversation needs attention")
          : label("对话已完成", "Conversation completed"),
        body: title.trim().slice(0, 200) || applicationName,
        icon: applicationIcon,
      });
      notifications.add(notification);
      notification.on("click", () => {
        if (created.isDestroyed()) return;
        focus();
        created.webContents.send("session:notification-click", sessionId);
      });
      notification.on("close", () => notifications.delete(notification));
      notification.on("failed", () => notifications.delete(notification));
      notification.show();
    } catch { /* Notification availability must not interrupt a conversation. */ }
  });
  created.once("closed", () => { notifications.forEach(notification => notification.close()); notifications.clear(); });
  created.once("ready-to-show", () => { if (saved.maximized) created.maximize(); created.show(); });
  created.webContents.on("preload-error", (_event, preloadPath, error) => {
    console.error(`[alphacode-app] Preload script failed (${preloadPath}):`, error);
  });
  if (process.platform === "darwin") {
    const syncFullscreen = (fullscreen: boolean) => {
      if (!created.isDestroyed()) created.webContents.send("desktop:fullscreen", fullscreen);
    };
    created.on("enter-full-screen", () => syncFullscreen(true));
    created.on("leave-full-screen", () => syncFullscreen(false));
    created.webContents.on("did-finish-load", () => syncFullscreen(created.isFullScreen()));
  }
  created.on("page-title-updated", event => { event.preventDefault(); created.setTitle(applicationName); });
  created.on("close", () => {
    const state = { ...created.getNormalBounds(), maximized: created.isMaximized(), ...(savedTheme ? { theme: savedTheme } : {}) };
    try { mkdirSync(app.getPath("userData"), { recursive: true }); writeFileSync(stateFile, JSON.stringify(state)); } catch { /* Closing must not depend on preference storage. */ }
  });
  created.on("closed", () => {
    if (window === created) window = undefined;
    if (!desktopModeActive && widgetWindow && !widgetWindow.isDestroyed()) {
      isQuitting = true;
      widgetWindow.destroy();
      widgetWindow = undefined;
      isQuitting = false;
    }
  });
  const openExternal = (value: string) => {
    const path = documentPath(value, rendererURL);
    if (path && backend) {
      void backend.connect().then(descriptor => shell.openExternal(new URL(path, descriptor.origin).href)).catch(() => {
        void dialog.showMessageBox(created, { type: 'error', title: applicationName,
          message: label('无法在浏览器中打开文档，请重试。', 'Could not open the document in your browser. Please try again.') });
      });
      return;
    }
    const safe = externalURL(value); if (safe) void shell.openExternal(safe).catch(() => undefined);
  };
  created.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: "deny" }; });
  created.webContents.on("will-navigate", (event, url) => {
    if (documentPath(url, rendererURL) || !trustedRenderer(url)) { event.preventDefault(); openExternal(url); }
  });
  created.webContents.on("will-frame-navigate", event => {
    if (event.isMainFrame) return;
    if (!isAllowedSubframeURL(event.url, rendererURL)) {
      event.preventDefault();
      if (externalURL(event.url)) openExternal(event.url);
    }
  });
  created.webContents.on("will-redirect", (event, url) => { if (!trustedRenderer(url)) event.preventDefault(); });
  created.webContents.on("will-attach-webview", event => event.preventDefault());
  created.webContents.on("context-menu", (_event, params) => {
    const items: MenuItemConstructorOptions[] = params.isEditable
      ? [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }]
      : params.selectionText ? [{ role: "copy" }, { role: "selectAll" }] : [];
    if (params.mediaType === "image") items.push({ label: label("复制图片", "Copy image"), click: () => created.webContents.copyImageAt(params.x, params.y) });
    if (params.linkURL && (documentPath(params.linkURL, rendererURL) || externalURL(params.linkURL))) items.push({ label: label("在浏览器中打开链接", "Open link in browser"), click: () => openExternal(params.linkURL) });
    if (items.length) Menu.buildFromTemplate(items).popup({ window: created });
  });
  const entryURL = rendererURL ?? applicationURL;
  const checkCrash = createRendererCrashGuard();
  let handlingLoadError = false;
  const reloadWorkspace = () => {
    if (created.isDestroyed()) return;
    void created.loadURL(entryURL).catch(() => undefined);
  };
  created.webContents.on("render-process-gone", (_event, details) => {
    const decision = checkCrash(details.reason);
    if (decision === "ignore") return;
    console.error(`[alphacode-app] Renderer process gone: ${details.reason} (exitCode=${details.exitCode})`);
    if (decision === "reload") {
      reloadWorkspace();
      return;
    }
    if (created.isDestroyed()) return;
    void dialog.showMessageBox(created, {
      type: "error",
      title: applicationName,
      message: label("页面渲染进程意外退出", "The workspace renderer exited unexpectedly"),
      detail: label(
        `原因：${details.reason}。已保存的会话不会丢失，可以重新加载页面继续使用。`,
        `Reason: ${details.reason}. Your saved sessions remain intact. Reload to continue.`,
      ),
      buttons: [label("重新加载", "Reload"), label("退出", "Quit")],
      defaultId: 0,
      cancelId: 1,
    }).then(choice => {
      if (choice.response === 0) reloadWorkspace();
      else app.quit();
    }).catch(() => undefined);
  });
  created.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // ERR_ABORTED (-3) occurs during normal redirects or superseded navigations.
    if (!isMainFrame || errorCode === -3 || handlingLoadError || created.isDestroyed()) return;
    handlingLoadError = true;
    console.error(`[alphacode-app] Main frame failed to load (${errorCode}): ${errorDescription} [${validatedURL}]`);
    if (!created.isVisible()) created.show();
    void dialog.showMessageBox(created, {
      type: "error",
      title: applicationName,
      message: label("无法加载工作区页面", "Could not load the workspace"),
      detail: label(
        `页面加载失败（${errorDescription || errorCode}）。你可以重试加载工作区。`,
        `Failed to load the page (${errorDescription || errorCode}). You can retry loading the workspace.`,
      ),
      buttons: [label("重新加载", "Reload"), label("退出", "Quit")],
      defaultId: 0,
      cancelId: 1,
    }).then(choice => {
      handlingLoadError = false;
      if (choice.response === 0) reloadWorkspace();
      else app.quit();
    }).catch(() => { handlingLoadError = false; });
  });
  await created.loadURL(entryURL);
}

async function start() {
  if (process.platform === "darwin" && app.isPackaged) {
    const moveResult = await handleMoveToApplications(false);
    if (moveResult.moved) return;
  }
  if (process.platform === "win32") {
    try {
      // The Windows shell cannot read icons inside app.asar.
      const icon = join(userData, "notification.ico");
      copyFileSync(applicationIcon, icon);
      registerNotificationIdentity({ id: "com.alpha.alphacodeapp", name: applicationName, icon });
    } catch (error) { console.warn("Could not register the Windows notification identity", error); }
  }
  const root = app.isPackaged ? join(process.resourcesPath, "runtime") : resolve(process.env.ALPHACODE_APP_REPOSITORY || join(app.getAppPath(), "../.."));
  const binary = process.platform === "win32" ? "bun.exe" : "bun";
  const bun = app.isPackaged ? join(root, "bin", binary) : process.env.ALPHACODE_APP_BUN || (existsSync(join(homedir(), ".bun/bin", binary)) ? join(homedir(), ".bun/bin", binary) : binary);
  if (app.isPackaged) {
    Object.assign(process.env, withBundledCommands(root, process.env));
    void syncInstalledCliBridge({ root, home: app.getPath("home") }).catch(() => undefined);
  }
  const connection = createBackend({ root, bun, database: databaseArgument(process.argv) });
  backend = connection;
  const web = join(root, "apps/alphacode-web/dist");
  protocol.handle("alphacode-app", async request => {
    if (!isApplicationURL(request.url)) return new Response("Forbidden", { status: 403 });
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      if (backendStatus.state === "error") {
        return Response.json({ code: backendStatus.code ?? "SERVER_UNAVAILABLE" }, { status: 503 });
      }
      return connection.forward(request);
    }
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    try {
      const response = await net.fetch(pathToFileURL(assetPath(web, url.pathname)).toString());
      const headers = new Headers(response.headers);
      headers.set("Content-Security-Policy", applicationContentSecurityPolicy);
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Referrer-Policy", "no-referrer");
      return new Response(response.body, { status: response.status, headers });
    } catch { return new Response("Not found", { status: 404 }); }
  });
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const mediaTypes = "mediaTypes" in details && Array.isArray(details.mediaTypes) ? details.mediaTypes : undefined;
    callback(trustedRenderer(contents.getURL()) && isAllowedRendererPermission(permission, mediaTypes));
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) => {
    const mediaType = details && "mediaType" in details && typeof details.mediaType === "string" ? [details.mediaType] : undefined;
    return Boolean(contents && trustedRenderer(contents.getURL()) && isAllowedRendererPermission(permission, mediaType));
  });
  installMenu();
  if (process.platform === "darwin") app.dock?.setIcon(applicationIcon);
  try {
    globalShortcut.register(desktopModeGlobalShortcut(process.platform), () => {
      if (desktopModeActive) sendWidgetEvent("toggle");
      else void enterDesktopMode();
    });
  } catch (error) {
    console.warn("[alphacode-app] Could not register Desktop Mode global shortcut:", error);
  }
  const autoUpdateEnabled = app.isPackaged || process.env.ALPHACODE_UPDATE_CHECK === "1" || Boolean(process.env.ALPHACODE_UPDATE_URL);
  updater = createAppUpdater({
    currentVersion: resolveCurrentAppVersion(),
    userDataDir: app.getPath("userData"),
    downloadsDir: app.getPath("downloads"),
    endpoint: process.env.ALPHACODE_UPDATE_URL,
    fetch: createElectronUpdateFetch(net),
    openExternal: url => shell.openExternal(url),
    showItemInFolder: filePath => shell.showItemInFolder(filePath),
    onDiagnostic: message => { console.warn(`[alphacode-app] ${message}`); },
  });
  updater.subscribe(nextState => {
    if (window && !window.isDestroyed()) {
      window.webContents.send("updater:state", nextState);
    }
  });
  // Window-first startup: kick off local daemon discovery/boot in parallel
  // while the window paints its lightweight splash frame immediately.
  if (!rendererURL) void ensureBackend();
  await createWindow();
  if (autoUpdateEnabled) {
    updater.startAutoCheck();
    const checkOnActivity = () => {
      void updater?.checkForUpdates({ manual: false, minIntervalMs: DEFAULT_FOCUS_CHECK_INTERVAL_MS });
    };
    app.on("browser-window-focus", (_event, focusedWindow) => {
      if (focusedWindow === window) checkOnActivity();
    });
    powerMonitor.on("resume", checkOnActivity);
  }
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("before-quit", () => {
    isQuitting = true;
    updater?.dispose();
    destroyTray();
    if (widgetWindow && !widgetWindow.isDestroyed()) {
      widgetWindow.destroy();
      widgetWindow = undefined;
    }
  });
  app.on("will-quit", () => {
    globalShortcut.unregisterAll();
  });
  app.on("second-instance", () => {
    if (desktopModeActive) void exitDesktopMode();
    else focus();
  });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
  app.on("activate", () => {
    if (isQuitting) return;
    if (desktopModeActive) void exitDesktopMode();
    else if (window) focus();
    else if (!opening) {
      if (!rendererURL && backendStatus.state === "error") void ensureBackend();
      opening = createWindow().finally(() => { opening = undefined; });
    }
  });
  app.whenReady().then(() => { opening = start().finally(() => { opening = undefined; }); return opening; }).catch(() => {
    dialog.showErrorBox(applicationName, label("应用启动失败，请重新启动。", "The application could not start. Please relaunch.")); app.quit();
  });
}
