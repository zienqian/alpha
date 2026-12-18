import { randomBytes } from "node:crypto";

export const HTML_PREVIEW_MAX_BYTES = 512 * 1024;
export const HTML_PREVIEW_MIN_HEIGHT = 80;
export const HTML_PREVIEW_MAX_HEIGHT = 2000;
export const HTML_PREVIEW_MAX_AUTO_HEIGHT = 20000;
export const HTML_PREVIEW_DEFAULT_HEIGHT = 360;

/**
 * Isolated CSP for embedded inline HTML previews.
 * - `sandbox allow-scripts` (without `allow-same-origin`) puts the preview in an opaque `null` origin.
 * - `connect-src 'none'` blocks network exfiltration.
 * - `script-src 'unsafe-inline'` allows self-contained interactive demos without loosening the host app CSP.
 * - `frame-ancestors 'self'` restricts embedding exclusively to the trusted AlphaCode renderer.
 */
export const HTML_PREVIEW_EMBED_CSP = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob: https: http:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");

export type PreviewThemeMode = "light" | "dark";

export function sanitizeFrameId(raw?: string | null): string {
  if (!raw) return "preview";
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  return cleaned || "preview";
}

export function clampPreviewHeight(value: unknown, fallback = HTML_PREVIEW_DEFAULT_HEIGHT): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(HTML_PREVIEW_MIN_HEIGHT, Math.min(HTML_PREVIEW_MAX_HEIGHT, Math.round(value)));
}

const DEFAULT_LIGHT_TOKENS = `
  --background: oklch(1 0 0);
  --foreground: oklch(0.145 0 0);
  --card: oklch(1 0 0);
  --card-foreground: oklch(0.145 0 0);
  --popover: oklch(1 0 0);
  --popover-foreground: oklch(0.145 0 0);
  --surface-sunken: oklch(0.985 0 0);
  --surface-raised: oklch(1 0 0);
  --primary: oklch(0.205 0 0);
  --primary-foreground: oklch(0.985 0 0);
  --secondary: oklch(0.98 0 0);
  --secondary-foreground: oklch(0.205 0 0);
  --muted: oklch(0.974 0 0);
  --muted-foreground: oklch(0.5 0 0);
  --accent: oklch(0.96 0 0);
  --accent-foreground: oklch(0.145 0 0);
  --accent-surface: oklch(0.96 0 0);
  --destructive: oklch(0.53 0.195 24);
  --destructive-foreground: oklch(1 0 0);
  --destructive-surface: oklch(0.968 0.014 24);
  --warning: oklch(0.465 0.098 62);
  --warning-foreground: oklch(0.985 0 0);
  --warning-surface: oklch(0.972 0.018 75);
  --success: oklch(0.455 0.112 154);
  --success-foreground: oklch(0.985 0 0);
  --success-surface: oklch(0.966 0.018 154);
  --info: oklch(0.47 0.13 245);
  --info-foreground: oklch(0.985 0 0);
  --info-surface: oklch(0.965 0.018 245);
  --border: oklch(0.915 0 0);
  --input: oklch(0.895 0 0);
  --ring: oklch(0.68 0 0);
  --code-background: oklch(0.974 0 0);
  --status-danger: oklch(0.475 0.185 24);
  --status-danger-bg: oklch(0.968 0.014 24);
  --status-danger-border: oklch(0.865 0.062 24);
  --status-warning: oklch(0.465 0.098 62);
  --status-warning-bg: oklch(0.972 0.018 75);
  --status-warning-border: oklch(0.875 0.065 72);
  --status-success: oklch(0.455 0.112 154);
  --status-success-bg: oklch(0.966 0.018 154);
  --status-success-border: oklch(0.855 0.064 154);
  --chart-1: oklch(0.48 0.14 252);
  --chart-2: oklch(0.55 0.14 162);
  --chart-3: oklch(0.64 0.15 70);
  --chart-4: oklch(0.56 0.17 305);
  --chart-5: oklch(0.58 0.17 24);
  --chart-6: oklch(0.54 0.12 200);
  --radius: 0.625rem;
  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-mono: ui-monospace, "SFMono-Regular", "Cascadia Mono", "Cascadia Code", Menlo, Monaco, Consolas, monospace;
`;

const DEFAULT_DARK_TOKENS = `
  --background: oklch(0.145 0 0);
  --foreground: oklch(0.978 0 0);
  --card: oklch(0.175 0 0);
  --card-foreground: oklch(0.978 0 0);
  --popover: oklch(0.205 0 0);
  --popover-foreground: oklch(0.978 0 0);
  --surface-sunken: oklch(0.145 0 0);
  --surface-raised: oklch(0.205 0 0);
  --primary: oklch(0.938 0 0);
  --primary-foreground: oklch(0.175 0 0);
  --secondary: oklch(0.242 0 0);
  --secondary-foreground: oklch(0.962 0 0);
  --muted: oklch(0.242 0 0);
  --muted-foreground: oklch(0.68 0 0);
  --accent: oklch(0.268 0 0);
  --accent-foreground: oklch(0.978 0 0);
  --accent-surface: oklch(0.268 0 0);
  --destructive: oklch(0.79 0.112 24);
  --destructive-foreground: oklch(0.145 0 0);
  --destructive-surface: oklch(0.245 0.045 24);
  --warning: oklch(0.815 0.115 74);
  --warning-foreground: oklch(0.145 0 0);
  --warning-surface: oklch(0.245 0.035 68);
  --success: oklch(0.8 0.115 154);
  --success-foreground: oklch(0.145 0 0);
  --success-surface: oklch(0.245 0.038 154);
  --info: oklch(0.76 0.11 245);
  --info-foreground: oklch(0.145 0 0);
  --info-surface: oklch(0.24 0.04 245);
  --border: oklch(0.268 0 0);
  --input: oklch(0.31 0 0);
  --ring: oklch(0.5 0 0);
  --code-background: oklch(0.205 0 0);
  --status-danger: oklch(0.79 0.112 24);
  --status-danger-bg: oklch(0.245 0.045 24);
  --status-danger-border: oklch(0.39 0.1 24);
  --status-warning: oklch(0.815 0.115 74);
  --status-warning-bg: oklch(0.245 0.035 68);
  --status-warning-border: oklch(0.405 0.08 68);
  --status-success: oklch(0.8 0.115 154);
  --status-success-bg: oklch(0.245 0.038 154);
  --status-success-border: oklch(0.395 0.08 154);
  --chart-1: oklch(0.68 0.15 252);
  --chart-2: oklch(0.72 0.14 162);
  --chart-3: oklch(0.76 0.15 70);
  --chart-4: oklch(0.72 0.16 305);
  --chart-5: oklch(0.72 0.16 24);
  --chart-6: oklch(0.7 0.12 200);
  --radius: 0.625rem;
  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-mono: ui-monospace, "SFMono-Regular", "Cascadia Mono", "Cascadia Code", Menlo, Monaco, Consolas, monospace;
`;

function buildBaseStyleTag(theme: PreviewThemeMode): string {
  return `<style id="alphacode-preview-base">
:root, :root.light {
  color-scheme: light;
${DEFAULT_LIGHT_TOKENS}
}
:root.dark {
  color-scheme: dark;
${DEFAULT_DARK_TOKENS}
}
*, *::before, *::after {
  box-sizing: border-box;
}
html {
  margin: 0;
  padding: 8px;
  background: transparent !important;
  color: var(--foreground);
  font-family: var(--font-sans);
  height: auto !important;
  min-height: 0 !important;
  -webkit-font-smoothing: antialiased;
}
body {
  margin: 0;
  padding: 0;
  background: transparent !important;
  color: var(--foreground);
  font-family: var(--font-sans);
  height: auto !important;
  min-height: 0 !important;
  overflow-x: auto;
}
</style><style id="alphacode-preview-theme-overrides"></style><meta name="color-scheme" content="${theme}">`;
}

function buildBridgeScriptTag(frameId: string): string {
  const safeId = sanitizeFrameId(frameId);
  return `<script id="alphacode-preview-bridge">
(function () {
  var FRAME_ID = ${JSON.stringify(safeId)};
  var MAX_HEIGHT = ${HTML_PREVIEW_MAX_AUTO_HEIGHT};
  var MIN_HEIGHT = ${HTML_PREVIEW_MIN_HEIGHT};
  var lastHeight = 0;
  var rafId = 0;
  var readySent = false;

  var pendingCopies = Object.create(null);
  var copySeq = 0;

  function post(payload) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(payload, "*");
      }
    } catch (_err) {}
  }

  function proxyClipboardWrite(text) {
    return new Promise(function (resolve, reject) {
      if (!window.parent || window.parent === window) {
        reject(new Error("Clipboard unavailable"));
        return;
      }
      var reqId = "c_" + (++copySeq);
      var timer = window.setTimeout(function () {
        delete pendingCopies[reqId];
        reject(new Error("Clipboard request timed out"));
      }, 2500);
      pendingCopies[reqId] = { resolve: resolve, reject: reject, timer: timer };
      post({ type: "alphacode:preview:copy", frameId: FRAME_ID, requestId: reqId, text: String(text == null ? "" : text).slice(0, 262144) });
    });
  }

  try {
    var nativeClipboard = navigator.clipboard;
    var nativeWrite = nativeClipboard && typeof nativeClipboard.writeText === "function"
      ? nativeClipboard.writeText.bind(nativeClipboard)
      : null;
    var wrappedWriteText = function (text) {
      if (nativeWrite) {
        return Promise.resolve().then(function () { return nativeWrite(text); }).catch(function () {
          return proxyClipboardWrite(text);
        });
      }
      return proxyClipboardWrite(text);
    };
    if (nativeClipboard) {
      try {
        Object.defineProperty(nativeClipboard, "writeText", { value: wrappedWriteText, configurable: true });
      } catch (_e1) {
        Object.defineProperty(navigator, "clipboard", {
          value: { writeText: wrappedWriteText },
          configurable: true,
        });
      }
    } else {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: wrappedWriteText },
        configurable: true,
      });
    }
  } catch (_clipErr) {}

  function measureHeight() {
    var root = document.documentElement;
    var body = document.body;
    if (!root || !body) return MIN_HEIGHT;
    var rootStyle = window.getComputedStyle(root);
    var padTop = parseFloat(rootStyle.paddingTop) || 0;
    var padBottom = parseFloat(rootStyle.paddingBottom) || 0;
    var bodyRect = body.getBoundingClientRect();
    var bodyScroll = body.scrollHeight || 0;
    var contentHeight = Math.max(bodyRect.height, bodyScroll);
    var total = Math.ceil(contentHeight + padTop + padBottom);
    if (!Number.isFinite(total)) return MIN_HEIGHT;
    return Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, total));
  }

  function flushMeasure() {
    rafId = 0;
    var next = measureHeight();
    if (!readySent) {
      readySent = true;
      lastHeight = next;
      post({ type: "alphacode:preview:ready", frameId: FRAME_ID, height: next });
      return;
    }
    if (Math.abs(next - lastHeight) >= 1) {
      lastHeight = next;
      post({ type: "alphacode:preview:resize", frameId: FRAME_ID, height: next });
    }
  }

  function scheduleMeasure() {
    if (rafId) return;
    rafId = window.requestAnimationFrame(flushMeasure);
  }

  function applyTheme(mode, tokens) {
    var root = document.documentElement;
    if (mode === "dark" || mode === "light") {
      root.classList.remove("light", "dark");
      root.classList.add(mode);
      root.style.colorScheme = mode;
    }
    if (tokens && typeof tokens === "object") {
      var lines = [];
      for (var key in tokens) {
        if (!Object.prototype.hasOwnProperty.call(tokens, key)) continue;
        var value = tokens[key];
        if (typeof key === "string" && /^--[a-z0-9-]+$/i.test(key) && typeof value === "string" && value.length > 0 && value.length <= 240 && !/[{};]/.test(value)) {
          lines.push("  " + key + ": " + value + ";");
        }
      }
      var overrideEl = document.getElementById("alphacode-preview-theme-overrides");
      if (overrideEl) {
        overrideEl.textContent = lines.length ? ":root {\\n" + lines.join("\\n") + "\\n}" : "";
      }
    }
    scheduleMeasure();
  }

  window.addEventListener("message", function (event) {
    var data = event && event.data;
    if (!data || typeof data !== "object") return;
    if (data.frameId && data.frameId !== FRAME_ID) return;
    if (data.type === "alphacode:preview:theme") {
      applyTheme(data.mode, data.tokens);
    } else if (data.type === "alphacode:preview:measure") {
      scheduleMeasure();
    } else if (data.type === "alphacode:preview:copy-result" && typeof data.requestId === "string") {
      var entry = pendingCopies[data.requestId];
      if (entry) {
        delete pendingCopies[data.requestId];
        window.clearTimeout(entry.timer);
        if (data.ok) entry.resolve();
        else entry.reject(new Error("Clipboard copy failed"));
      }
    }
  });

  window.addEventListener("error", function (event) {
    var msg = (event && event.message) ? String(event.message) : "Script error";
    post({ type: "alphacode:preview:error", frameId: FRAME_ID, message: msg.slice(0, 300) });
  });

  window.addEventListener("unhandledrejection", function (event) {
    var reason = event && event.reason;
    var msg = reason instanceof Error ? reason.message : String(reason || "Unhandled promise rejection");
    post({ type: "alphacode:preview:error", frameId: FRAME_ID, message: msg.slice(0, 300) });
  });

  if (typeof ResizeObserver === "function") {
    var observer = new ResizeObserver(scheduleMeasure);
    if (document.body) observer.observe(document.body);
    observer.observe(document.documentElement);
  }
  if (typeof MutationObserver === "function" && document.body) {
    var mo = new MutationObserver(scheduleMeasure);
    mo.observe(document.body, { subtree: true, childList: true, attributes: true });
  }
  window.addEventListener("load", scheduleMeasure);
  window.addEventListener("resize", scheduleMeasure);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(scheduleMeasure).catch(function () {});
  }
  scheduleMeasure();
})();
</script>`;
}

function injectHtmlClass(html: string, theme: PreviewThemeMode): string {
  return html.replace(/<html(\b[^>]*)>/i, (full, attrs: string) => {
    if (/\bclass\s*=\s*["'][^"']*["']/i.test(attrs)) {
      return full.replace(/\bclass\s*=\s*(["'])([^"']*)\1/i, (_m, q: string, cls: string) => {
        const filtered = cls.split(/\s+/).filter(token => token && token !== "light" && token !== "dark");
        filtered.push(theme);
        return `class=${q}${filtered.join(" ")}${q}`;
      });
    }
    return `<html${attrs} class="${theme}">`;
  });
}

/**
 * Wraps raw user/agent HTML (either a full document or a fragment) with AlphaCode's
 * neutral theme tokens, layout guardrails, and ResizeObserver/theme postMessage bridge.
 */
export function buildHtmlPreviewDocument(
  rawHtml: string,
  options: { readonly theme?: PreviewThemeMode; readonly frameId?: string } = {},
): string {
  const theme: PreviewThemeMode = options.theme === "dark" ? "dark" : "light";
  const frameId = sanitizeFrameId(options.frameId);
  const headInjection = `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${buildBaseStyleTag(theme)}`;
  const bodyInjection = buildBridgeScriptTag(frameId);
  const trimmed = rawHtml.trim();

  if (/<html\b/i.test(trimmed)) {
    let doc = injectHtmlClass(trimmed, theme);
    if (/<head\b[^>]*>/i.test(doc)) {
      doc = doc.replace(/<head\b[^>]*>/i, match => `${match}\n${headInjection}\n`);
    } else {
      doc = doc.replace(/<html\b[^>]*>/i, match => `${match}\n<head>\n${headInjection}\n</head>`);
    }
    if (/<\/body>/i.test(doc)) {
      doc = doc.replace(/<\/body>/i, `${bodyInjection}\n</body>`);
    } else if (/<\/html>/i.test(doc)) {
      doc = doc.replace(/<\/html>/i, `${bodyInjection}\n</html>`);
    } else {
      doc = `${doc}\n${bodyInjection}`;
    }
    return doc;
  }

  return `<!doctype html>
<html lang="en" class="${theme}">
<head>
${headInjection}
</head>
<body>
${trimmed}
${bodyInjection}
</body>
</html>`;
}

export interface EphemeralHtmlPreviewStore {
  put(html: string): string;
  get(id: string): string | undefined;
}

/**
 * Bounded in-memory store for ephemeral HTML previews (e.g. Markdown ```html quick preview).
 * Entries expire automatically and are evicted LRU-style to keep memory bounded.
 */
export function createEphemeralHtmlPreviewStore(options: { maxEntries?: number; ttlMs?: number } = {}): EphemeralHtmlPreviewStore {
  const maxEntries = options.maxEntries ?? 64;
  const ttlMs = options.ttlMs ?? 30 * 60 * 1000;
  const entries = new Map<string, { html: string; expiresAt: number }>();

  function prune(now: number) {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(key);
    }
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (!oldest) break;
      entries.delete(oldest);
    }
  }

  return {
    put(html: string) {
      const now = Date.now();
      prune(now);
      const id = randomBytes(16).toString("base64url");
      entries.set(id, { html, expiresAt: now + ttlMs });
      prune(now);
      return id;
    },
    get(id: string) {
      const now = Date.now();
      const entry = entries.get(id);
      if (!entry) return undefined;
      if (entry.expiresAt <= now) {
        entries.delete(id);
        return undefined;
      }
      // Refresh LRU position on read.
      entries.delete(id);
      entries.set(id, { html: entry.html, expiresAt: now + ttlMs });
      return entry.html;
    },
  };
}
