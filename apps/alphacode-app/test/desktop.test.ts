import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createBackend, forwardRequest, parseDescriptor, resolveFastPathDescriptor, tryDiscoverBackend } from "../src/backend";
import { buildApplicationMenuTemplate } from "../src/menu";
import { applicationContentSecurityPolicy, assetPath, clampDesktopWidgetPosition, createRendererCrashGuard, databaseArgument, DESKTOP_COMMANDS, DESKTOP_WIDGET_EVENTS, DESKTOP_WIDGET_HEIGHT, DESKTOP_WIDGET_WIDTH, desktopModeGlobalShortcut, developmentURL, documentPath, externalURL, isAllowedRendererPermission, isAllowedSubframeURL, isApplicationURL, isDesktopCommand, isDesktopWidgetEvent, isRendererURL, resolveDesktopWidgetBounds, shouldShowNotification, supportsNativeGlass, userDataDirectoryName, type DesktopCommand } from "../src/policy";

test('document links map from the trusted desktop origin to a browser route without exposing credentials', () => {
  const path = '/api/sessions/s/files?path=C%3A%2Fdoc.html&mode=open&replyId=reply#section';
  expect(documentPath('alphacode-app://app' + path)).toBe(path);
  expect(documentPath('http://127.0.0.1:5173' + path, 'http://127.0.0.1:5173/')).toBe(path);
  expect(documentPath('alphacode-app://app/api/sessions/s/artifacts?reference=context%3A%2F%2Ftest&mode=open')).toContain('/artifacts?');
  expect(documentPath('alphacode-app://app/api/sessions/s/uploads/12345678-1234-1234-1234-1234567890ab?mode=open')).toContain('/uploads/');
  expect(documentPath('alphacode-app://app/api/sessions/s/uploads/12345678-1234-1234-1234-1234567890ab?mode=download')).toContain('mode=download');
  for (const value of ['https://evil.test' + path, 'alphacode-app://other' + path,
    'alphacode-app://app/api/info?mode=open', 'alphacode-app://app/api/sessions/s/files?mode=info',
    'alphacode-app://app/api/sessions/s/files?mode=preview', 'file:///C:/doc.html']) {
    expect(documentPath(value)).toBeUndefined();
  }
  expect(documentPath('http://127.0.0.1:5174' + path, 'http://127.0.0.1:5173/')).toBeUndefined();
});

test("development navigation is limited to the selected loopback origin and disabled in packages", () => {
  const url = "http://127.0.0.1:5173/";
  expect(developmentURL(url, false)).toBe(url);
  expect(developmentURL(url, true)).toBeUndefined();
  expect(developmentURL(undefined, false)).toBeUndefined();
  expect(isRendererURL(`${url}?session=test`, url)).toBe(true);
  expect(isRendererURL("alphacode-app://app/", undefined)).toBe(true);
  for (const other of ["http://127.0.0.1:5174/", "https://evil.test/", "http://user@127.0.0.1:5173/", "alphacode-app://app/"]) {
    expect(isRendererURL(other, url)).toBe(false);
  }
  for (const invalid of ["https://evil.test/", "http://localhost:5173/", "http://127.0.0.1/", `${url}?token=secret`]) {
    expect(() => developmentURL(invalid, false)).toThrow("INVALID_DEVELOPMENT_URL");
  }
  expect(userDataDirectoryName(undefined)).toBe("alphacode-app");
  expect(userDataDirectoryName("http://127.0.0.1:15173/")).toBe("alphacode-app-dev-15173");
  expect(userDataDirectoryName("http://127.0.0.1:15174/")).toBe("alphacode-app-dev-15174");
});

test("only the application's scheme and host can reach the desktop bridge", () => {
  expect(isApplicationURL("alphacode-app://app/?session=hello")).toBe(true);
  for (const url of ["https://app/", "alphacode-app://evil/", "alphacode-app://app.evil/", "alphacode-app://user@app/", "alphacode-app://app:123/", "file:///tmp/index.html"]) {
    expect(isApplicationURL(url)).toBe(false);
  }
  for (const url of ["file:///C:/Windows/notepad.exe", "javascript:alert(1)", "ms-settings:privacy", "https://user:password@example.com"]) expect(externalURL(url)).toBeUndefined();
  expect(externalURL("https://example.com/docs")).toBe("https://example.com/docs");
});

test("local assets cannot escape the Web build directory", () => {
  const root = resolve("web");
  expect(assetPath(root, "/")).toBe(resolve(root, "index.html"));
  for (const route of ["/alfi", "/alfi/", "/desktop-widget", "/desktop-widget/", "/schedules", "/schedules/", "/settings", "/settings/", "/skills", "/skills/", "/teams/channels/room-1", "/teams/channels/room-1/", "/teams/employees/emp-1"]) {
    expect(assetPath(root, route)).toBe(resolve(root, "index.html"));
    expect(isApplicationURL(`alphacode-app://app${route}`)).toBe(true);
  }
  expect(assetPath(root, "/assets/app.js")).toBe(resolve(root, "assets/app.js"));
  expect(assetPath(root, "/api/missing")).toBe(resolve(root, "api/missing"));
  for (const path of ["/../secret", "/%2e%2e/secret", "/%5c..%5csecret", "/teams/channels/%2e%2e", "/%00", "/%ZZ"]) expect(() => assetPath(root, path)).toThrow();
  expect(databaseArgument(["--database", "sessions.db"])).toBe(resolve("sessions.db"));
  expect(() => databaseArgument(["--database"])).toThrow("DATABASE_REQUIRED");
});

test("server discovery rejects remote, malformed and incompatible descriptors", () => {
  const descriptor = { origin: "http://127.0.0.1:12345", token: "x".repeat(43), instanceId: "test", protocolVersion: 2 };
  expect(parseDescriptor(descriptor)).toEqual(descriptor);
  for (const origin of ["https://127.0.0.1:12345", "http://localhost:12345", "http://evil.test:12345", "http://127.0.0.1:99999", "http://127.0.0.1:12345/path"]) {
    expect(() => parseDescriptor({ ...descriptor, origin })).toThrow();
  }
  expect(() => parseDescriptor({ ...descriptor, protocolVersion: 1 })).toThrow();
  expect(() => parseDescriptor({ ...descriptor, token: "\r\ninvalid" })).toThrow();
});

test("the bridge forwards JSON, preserves API errors, and refuses redirects", async () => {
  const server = createServer(async (request, response) => {
    expect(request.headers.authorization).toBe(`Bearer ${"x".repeat(43)}`);
    expect(request.headers.origin).toBe(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    if (request.url === "/api/redirect") { response.writeHead(302, { location: "https://example.com" }); response.end(); return; }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    response.writeHead(409, { "content-type": "application/json", "set-cookie": "secret=hidden",
      "content-security-policy": "sandbox allow-scripts; default-src 'none'", "content-disposition": "attachment; filename=doc.html", "x-content-type-options": "nosniff" });
    response.end(JSON.stringify({ code: "STALE_REQUEST", body: Buffer.concat(chunks).toString() }));
  });
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
  const descriptor = { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: "x".repeat(43), instanceId: "test", protocolVersion: 2 };
  try {
    const response = await forwardRequest(descriptor, "/api/send", "POST", new TextEncoder().encode('{"text":"你好"}'), "application/json");
    expect(response.status).toBe(409);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(response.headers.get("content-security-policy")).toBe("sandbox allow-scripts; default-src 'none'");
    expect(response.headers.get("content-disposition")).toBe("attachment; filename=doc.html");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.json()).toEqual({ code: "STALE_REQUEST", body: '{"text":"你好"}' });
    await expect(forwardRequest(descriptor, "/api/redirect", "GET")).rejects.toThrow("SERVER_REDIRECT_REJECTED");
  } finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
});

test("SSE arrives before the response ends and cancellation releases the server connection", async () => {
  const closed = Promise.withResolvers<void>();
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('data: {"connected":true}\n\n');
    response.on("close", () => closed.resolve());
  });
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
  const descriptor = { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: "x".repeat(43), instanceId: "test", protocolVersion: 2 };
  try {
    const response = await forwardRequest(descriptor, "/api/events", "GET");
    if (!response.body) throw new Error("Missing SSE response body");
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"connected":true');
    await reader.cancel();
    await Promise.race([closed.promise, Bun.sleep(2000).then(() => { throw new Error("SSE connection leaked"); })]);
  } finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
});


test("desktop renderer CSP restricts connections, scripts, and fonts to local origins", () => {
  const directives = applicationContentSecurityPolicy.split("; ");
  expect(directives.find(value => value.startsWith("connect-src"))).toBe("connect-src 'self'");
  expect(directives.find(value => value.startsWith("script-src"))).toBe("script-src 'self' 'wasm-unsafe-eval'");
  expect(directives.find(value => value.startsWith("font-src"))).toBe("font-src 'self' data:");
  expect(directives.find(value => value.startsWith("media-src"))).toBe("media-src 'self' blob:");
  expect(directives.find(value => value.startsWith("frame-src"))).toBe("frame-src 'self'");
});

test("desktop subframe navigation allows sandboxed HTML preview routes only", () => {
  expect(isAllowedSubframeURL("about:blank")).toBe(true);
  expect(isAllowedSubframeURL("alphacode-app://app/api/sessions/s1/artifacts?reference=ref&mode=embed")).toBe(true);
  expect(isAllowedSubframeURL("alphacode-app://app/api/html-preview/AbCdEfGh1234")).toBe(true);
  expect(isAllowedSubframeURL("http://127.0.0.1:5173/api/html-preview/AbCdEfGh1234", "http://127.0.0.1:5173/")).toBe(true);
  for (const blocked of [
    "alphacode-app://app/api/sessions/s1/artifacts?reference=ref&mode=open",
    "alphacode-app://app/api/sessions/s1/files?path=a.html&mode=embed",
    "alphacode-app://app/",
    "https://example.com/",
    "file:///tmp/a.html",
  ]) {
    expect(isAllowedSubframeURL(blocked)).toBe(false);
  }
});

test("desktop permissions allow clipboard writes and audio-only microphone access only", () => {
  expect(isAllowedRendererPermission("clipboard-sanitized-write")).toBe(true);
  expect(isAllowedRendererPermission("media", ["audio"])).toBe(true);
  expect(isAllowedRendererPermission("media")).toBe(true);
  expect(isAllowedRendererPermission("media", ["video"])).toBe(false);
  expect(isAllowedRendererPermission("media", ["audio", "video"])).toBe(false);
  expect(isAllowedRendererPermission("geolocation")).toBe(false);
});

test("native glass support enables macOS vibrancy and Windows 11 22H2+ Acrylic only", () => {
  expect(supportsNativeGlass("darwin", "24.0.0")).toBe(true);
  expect(supportsNativeGlass("win32", "10.0.22621")).toBe(true);
  expect(supportsNativeGlass("win32", "10.0.26200")).toBe(true);
  expect(supportsNativeGlass("win32", "10.0.19045")).toBe(false);
  expect(supportsNativeGlass("linux", "6.8.0")).toBe(false);
});

test("desktop notifications are suppressed while the user is focused in the window", () => {
  const win = (overrides: Partial<{ destroyed: boolean; focused: boolean; visible: boolean; minimized: boolean }> = {}) => ({
    isDestroyed: () => overrides.destroyed ?? false,
    isFocused: () => overrides.focused ?? false,
    isVisible: () => overrides.visible ?? true,
    isMinimized: () => overrides.minimized ?? false,
  });
  expect(shouldShowNotification(win({ focused: true, visible: true, minimized: false }), true)).toBe(false);
  expect(shouldShowNotification(win({ focused: false, visible: true, minimized: false }), true)).toBe(true);
  expect(shouldShowNotification(win({ focused: false, visible: false, minimized: false }), true)).toBe(true);
  expect(shouldShowNotification(win({ focused: true, visible: true, minimized: true }), true)).toBe(true);
  expect(shouldShowNotification(win({ destroyed: true, focused: false }), true)).toBe(false);
  expect(shouldShowNotification(win({ focused: false }), false)).toBe(false);
});

test("desktop command allowlist validates only known commands", () => {
  for (const command of DESKTOP_COMMANDS) {
    expect(isDesktopCommand(command)).toBe(true);
  }
  for (const invalid of ["", "eval", "exec", "open-devtools", null, undefined, 42, {}]) {
    expect(isDesktopCommand(invalid)).toBe(false);
  }
  for (const event of DESKTOP_WIDGET_EVENTS) {
    expect(isDesktopWidgetEvent(event)).toBe(true);
  }
  for (const invalid of ["", "eval", "close", null, undefined, 1]) {
    expect(isDesktopWidgetEvent(invalid)).toBe(false);
  }
});

test("desktop widget bounds default to top-center, restore valid coordinates, and clamp drags inside work area", () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1040 };
  const secondary = { x: 1920, y: 0, width: 1440, height: 900 };

  expect(desktopModeGlobalShortcut("darwin")).toBe("Option+Space");
  expect(desktopModeGlobalShortcut("win32")).toBe("Alt+Shift+Space");
  expect(desktopModeGlobalShortcut("linux")).toBe("Alt+Shift+Space");

  const defaultBounds = resolveDesktopWidgetBounds(primary, [primary]);
  expect(defaultBounds).toEqual({
    x: Math.round((1920 - DESKTOP_WIDGET_WIDTH) / 2),
    y: 10,
    width: DESKTOP_WIDGET_WIDTH,
    height: DESKTOP_WIDGET_HEIGHT,
  });

  // Saved coordinate on secondary display stays preserved.
  const restored = resolveDesktopWidgetBounds(primary, [primary, secondary], { x: 2100, y: 80 });
  expect(restored.x).toBe(2100);
  expect(restored.y).toBe(80);

  // Off-screen saved coordinate falls back to top-center of primary work area.
  const fallback = resolveDesktopWidgetBounds(primary, [primary], { x: 5000, y: 2000 });
  expect(fallback).toEqual(defaultBounds);

  // Drag clamping keeps the centered orb reachable within the display work area.
  expect(clampDesktopWidgetPosition(-999, -999, primary)).toEqual({
    x: Math.round(28 - DESKTOP_WIDGET_WIDTH / 2),
    y: -8,
  });
  expect(clampDesktopWidgetPosition(9999, 9999, primary)).toEqual({
    x: Math.round(1920 - 28 - DESKTOP_WIDGET_WIDTH / 2),
    y: 1040 - 64,
  });
});

test("application menu builds platform-appropriate accelerators, localized labels, and dispatches commands", () => {
  const received: DesktopCommand[] = [];
  let installCliClicked = 0;
  let checkForUpdatesClicked = 0;

  const macMenu = buildApplicationMenuTemplate({
    platform: "darwin",
    locale: "en-US",
    isPackaged: true,
    applicationName: "AlphaCode",
    onCommand: command => received.push(command),
    onInstallCli: () => { installCliClicked += 1; },
    onCheckForUpdates: () => { checkForUpdatesClicked += 1; },
  });
  expect(macMenu.map(item => item.label)).toEqual(["AlphaCode", "File", "Edit", "View", "Window", "Tools", "Help"]);

  const appSubmenu = macMenu[0]?.submenu as Electron.MenuItemConstructorOptions[];
  const checkUpdatesMacItem = appSubmenu.find(item => item.label === "Check for Updates…");
  expect(checkUpdatesMacItem).toBeTruthy();
  checkUpdatesMacItem?.click?.({} as never, undefined, {} as never);
  expect(checkForUpdatesClicked).toBe(1);
  const settingsItem = appSubmenu.find(item => item.accelerator === "CmdOrCtrl+,");
  expect(settingsItem?.label).toBe("Settings…");
  settingsItem?.click?.({} as never, undefined, {} as never);

  const fileSubmenu = macMenu[1]?.submenu as Electron.MenuItemConstructorOptions[];
  expect(fileSubmenu.some(item => item.accelerator === "CmdOrCtrl+N")).toBe(true);
  expect(fileSubmenu.some(item => item.accelerator === "CmdOrCtrl+Shift+N")).toBe(true);
  expect(fileSubmenu.some(item => item.accelerator === "CmdOrCtrl+O")).toBe(true);
  expect(fileSubmenu.some(item => item.accelerator === "CmdOrCtrl+,")).toBe(false);

  const viewSubmenu = macMenu[3]?.submenu as Electron.MenuItemConstructorOptions[];
  const paletteItem = viewSubmenu.find(item => item.accelerator === "CmdOrCtrl+K");
  const diffItem = viewSubmenu.find(item => item.accelerator === "CmdOrCtrl+Shift+D");
  expect(paletteItem?.label).toBe("Command Palette & Search…");
  expect(diffItem?.label).toBe("Toggle Workspace Diff");
  expect(viewSubmenu.some(item => item.role === "toggleDevTools")).toBe(false);
  paletteItem?.click?.({} as never, undefined, {} as never);
  diffItem?.click?.({} as never, undefined, {} as never);

  const toolsSubmenu = macMenu[5]?.submenu as Electron.MenuItemConstructorOptions[];
  toolsSubmenu[0]?.click?.({} as never, undefined, {} as never);
  expect(installCliClicked).toBe(1);
  expect(toolsSubmenu).toHaveLength(1);

  let moveClicked = 0;
  const macMenuWithMove = buildApplicationMenuTemplate({
    platform: "darwin",
    locale: "zh-CN",
    isPackaged: true,
    applicationName: "AlphaCode",
    onCommand: command => received.push(command),
    onInstallCli: () => { installCliClicked += 1; },
    onMoveToApplications: () => { moveClicked += 1; },
  });
  const macToolsWithMove = macMenuWithMove[5]?.submenu as Electron.MenuItemConstructorOptions[];
  expect(macToolsWithMove).toHaveLength(2);
  expect(macToolsWithMove[1]?.label).toBe("移至「应用程序」文件夹…");
  macToolsWithMove[1]?.click?.({} as never, undefined, {} as never);
  expect(moveClicked).toBe(1);

  const helpSubmenu = macMenu[6]?.submenu as Electron.MenuItemConstructorOptions[];
  const shortcutsItem = helpSubmenu.find(item => item.accelerator === "CmdOrCtrl+/");
  expect(shortcutsItem?.label).toBe("Keyboard Shortcuts");
  shortcutsItem?.click?.({} as never, undefined, {} as never);
  expect(received).toEqual(["open-settings", "command-palette", "toggle-diff", "keyboard-shortcuts"]);

  const winMenu = buildApplicationMenuTemplate({
    platform: "win32",
    locale: "zh-CN",
    isPackaged: false,
    applicationName: "AlphaCode",
    onCommand: command => received.push(command),
    onCheckForUpdates: () => { checkForUpdatesClicked += 1; },
  });
  expect(winMenu.map(item => item.label)).toEqual(["文件", "编辑", "视图", "窗口", "帮助"]);
  const winHelpSubmenu = winMenu[4]?.submenu as Electron.MenuItemConstructorOptions[];
  const checkUpdatesWinItem = winHelpSubmenu.find(item => item.label === "检查更新…");
  expect(checkUpdatesWinItem).toBeTruthy();
  checkUpdatesWinItem?.click?.({} as never, undefined, {} as never);
  expect(checkForUpdatesClicked).toBe(2);
  const winFileSubmenu = winMenu[0]?.submenu as Electron.MenuItemConstructorOptions[];
  expect(winFileSubmenu.some(item => item.accelerator === "CmdOrCtrl+," && item.label === "设置…")).toBe(true);
  const winViewSubmenu = winMenu[2]?.submenu as Electron.MenuItemConstructorOptions[];
  expect(winViewSubmenu.some(item => item.role === "toggleDevTools")).toBe(true);
  expect(winViewSubmenu.some(item => item.role === "reload")).toBe(true);
  expect(winViewSubmenu.some(item => item.role === "forceReload")).toBe(true);
});

test("renderer crash guard ignores clean exits, auto-reloads briefly, and prompts on crash loops", () => {
  const guard = createRendererCrashGuard(2, 30_000);
  expect(guard("clean-exit", 1_000)).toBe("ignore");
  expect(guard("crashed", 1_000)).toBe("reload");
  expect(guard("oom", 5_000)).toBe("reload");
  expect(guard("crashed", 10_000)).toBe("prompt");
  // Once earlier crashes fall outside the sliding window, auto-reload is allowed again.
  expect(guard("crashed", 40_001)).toBe("reload");
});

test("warm-start backend discovery reuses a live local daemon without spawning Bun", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "alphacode-fastpath-test-"));
  const dbPath = join(root, "sessions.db");
  const normalizedDb = process.platform === "win32" ? dbPath.toLowerCase() : dbPath;
  const serverDir = join(dirname(normalizedDb), `.${basename(normalizedDb)}.server`);
  const token = "f".repeat(43);
  const instanceId = "warm-start-instance";
  const server = createServer((request, response) => {
    if (request.url === "/api/info" && request.headers.authorization === `Bearer ${token}`) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ instanceId, protocolVersion: 2 }));
      return;
    }
    response.writeHead(401).end();
  });
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
  const port = (server.address() as { port: number }).port;
  try {
    await mkdir(serverDir, { recursive: true });
    await writeFile(join(serverDir, "server.json"), JSON.stringify({
      protocolVersion: 2,
      instanceId,
      pid: process.pid,
      origin: `http://127.0.0.1:${port}`,
      token,
      databasePath: normalizedDb,
    }));

    const discovered = await tryDiscoverBackend(dbPath);
    expect(discovered?.instanceId).toBe(instanceId);

    // Even with a missing Bun binary, connect() succeeds immediately via warm-start fast path.
    const backend = createBackend({ root, bun: join(root, "missing-bun"), database: dbPath });
    expect((await backend.connect()).instanceId).toBe(instanceId);

    // Custom databasePath in config.yaml defers to CLI resolution instead of guessing.
    const customHome = join(root, "custom-home");
    await mkdir(customHome, { recursive: true });
    await writeFile(join(customHome, "config.yaml"), "defaults:\n  databasePath: ./custom.db\n");
    expect(await resolveFastPathDescriptor(undefined, { ALPHACODE_HOME: customHome }, root)).toBeUndefined();
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
});
