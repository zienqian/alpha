const MIN_SECONDARY_SIDEBAR_VERSION = { major: 1, minor: 106 } as const;

export const VIEW_CONTAINERS = {
  primary: {
    containerId: "alphacodeViewContainer",
    viewId: "alphacode.sidebarView",
  },
  secondary: {
    containerId: "alphacodeSecondaryViewContainer",
    viewId: "alphacode.sidebarSecondaryView",
  },
} as const;

export const SECONDARY_SIDEBAR_UNSUPPORTED_CONTEXT = "alphacode.doesNotSupportSecondarySidebar";

export function supportsSecondarySidebar(vscodeVersion: string, appName: string): boolean {
  if (appName.toLowerCase().includes("cursor")) return false;
  const match = /^(?<major>\d+)\.(?<minor>\d+)/.exec(vscodeVersion.trim());
  if (!match?.groups) return false;
  const major = Number(match.groups.major);
  const minor = Number(match.groups.minor);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major !== MIN_SECONDARY_SIDEBAR_VERSION.major
    ? major > MIN_SECONDARY_SIDEBAR_VERSION.major
    : minor >= MIN_SECONDARY_SIDEBAR_VERSION.minor;
}

export function resolveSidebarTarget(vscodeVersion: string, appName: string) {
  return supportsSecondarySidebar(vscodeVersion, appName)
    ? VIEW_CONTAINERS.secondary
    : VIEW_CONTAINERS.primary;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function buildProductionCsp(cspSource: string): string {
  return [
    "default-src 'none'",
    `img-src ${cspSource} data: blob:`,
    `style-src ${cspSource} 'unsafe-inline'`,
    `script-src ${cspSource}`,
    `font-src ${cspSource} data:`,
    `connect-src ${cspSource}`,
  ].join("; ") + ";";
}

export function buildProductionHtml(
  templateHtml: string,
  webviewBaseUri: string,
  cspSource: string,
): string {
  const normalizedBase = webviewBaseUri.endsWith("/") ? webviewBaseUri : `${webviewBaseUri}/`;
  const baseTag = `<base href="${escapeHtmlAttr(normalizedBase)}" />`;
  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(buildProductionCsp(cspSource))}" />`;

  let html = templateHtml
    .replace("<!-- ALPHACODE_BASE_TAG -->", baseTag)
    .replace("<!-- ALPHACODE_CSP_TAG -->", cspTag);

  if (!html.includes("<base ")) {
    html = html.replace("<head>", `<head>\n    ${baseTag}`);
  }
  if (!html.includes("Content-Security-Policy")) {
    html = html.replace("<head>", `<head>\n    ${cspTag}`);
  }
  return html;
}

export function buildDevHtml(devServerUrl: string, cspSource: string): string {
  const origin = new URL(devServerUrl).origin;
  const wsOrigin = origin.replace(/^http/, "ws");
  const csp = [
    "default-src 'none'",
    `img-src ${cspSource} ${origin} data: blob:`,
    `style-src ${cspSource} ${origin} 'unsafe-inline'`,
    `script-src ${cspSource} ${origin} 'unsafe-inline' 'unsafe-eval'`,
    `font-src ${cspSource} ${origin} data:`,
    `connect-src ${cspSource} ${origin} ${wsOrigin}`,
  ].join("; ") + ";";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}" />
    <title>AlphaCode (Dev)</title>
    <script type="module">
      import RefreshRuntime from "${escapeHtmlAttr(origin)}/@react-refresh";
      RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$ = () => {};
      window.$RefreshSig$ = () => (type) => type;
      window.__vite_plugin_react_preamble_installed__ = true;
    </script>
    <script type="module" src="${escapeHtmlAttr(origin)}/@vite/client"></script>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="${escapeHtmlAttr(origin)}/src/main.tsx"></script>
  </body>
</html>`;
}

export function buildFallbackHtml(title: string, detail: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtmlAttr(title)}</title>
    <style>
      body {
        margin: 0;
        padding: 20px 16px;
        font-family: var(--vscode-font-family, system-ui, sans-serif);
        font-size: 13px;
        line-height: 1.5;
        color: var(--vscode-foreground);
        background: var(--vscode-sideBar-background);
      }
      h2 { margin: 0 0 8px; font-size: 14px; font-weight: 600; }
      p { margin: 0; color: var(--vscode-descriptionForeground); }
    </style>
  </head>
  <body>
    <h2>${escapeHtmlAttr(title)}</h2>
    <p>${escapeHtmlAttr(detail)}</p>
  </body>
</html>`;
}
