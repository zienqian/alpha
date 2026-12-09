import { describe, expect, test } from "bun:test";
import {
  buildDevHtml,
  buildFallbackHtml,
  buildProductionHtml,
  resolveSidebarTarget,
  supportsSecondarySidebar,
  VIEW_CONTAINERS,
} from "../src/extension/webview-html";

describe("supportsSecondarySidebar", () => {
  test("enables secondary sidebar on VS Code >= 1.106", () => {
    expect(supportsSecondarySidebar("1.106.0", "Visual Studio Code")).toBe(true);
    expect(supportsSecondarySidebar("1.108.2-insider", "Visual Studio Code - Insiders")).toBe(true);
    expect(supportsSecondarySidebar("2.0.0", "Visual Studio Code")).toBe(true);
  });

  test("falls back to activity bar on older VS Code or Cursor", () => {
    expect(supportsSecondarySidebar("1.105.9", "Visual Studio Code")).toBe(false);
    expect(supportsSecondarySidebar("1.96.2", "Visual Studio Code")).toBe(false);
    expect(supportsSecondarySidebar("1.107.0", "Cursor")).toBe(false);
  });

  test("resolves the expected container and view ID", () => {
    expect(resolveSidebarTarget("1.107.0", "Visual Studio Code")).toEqual(VIEW_CONTAINERS.secondary);
    expect(resolveSidebarTarget("1.100.0", "Visual Studio Code")).toEqual(VIEW_CONTAINERS.primary);
  });
});

describe("webview HTML builders", () => {
  test("injects base href and strict CSP into production template", () => {
    const template = `<!doctype html><html><head><!-- ALPHACODE_BASE_TAG --><!-- ALPHACODE_CSP_TAG --></head><body><div id="root"></div></body></html>`;
    const html = buildProductionHtml(
      template,
      "https://file+.vscode-resource.vscode-cdn.net/ext/dist/webview",
      "https://*.vscode-cdn.net",
    );
    expect(html).toContain(`<base href="https://file+.vscode-resource.vscode-cdn.net/ext/dist/webview/" />`);
    expect(html).toContain(`default-src 'none'`);
    expect(html).toContain(`script-src https://*.vscode-cdn.net`);
  });

  test("builds dev HTML targeting local Vite origin and websocket", () => {
    const html = buildDevHtml("http://127.0.0.1:5178", "https://*.vscode-cdn.net");
    expect(html).toContain("http://127.0.0.1:5178/src/main.tsx");
    expect(html).toContain("ws://127.0.0.1:5178");
  });

  test("escapes HTML special characters in fallback page", () => {
    const html = buildFallbackHtml("<AlphaCode>", 'Failed "now" & retrying');
    expect(html).toContain("&lt;AlphaCode&gt;");
    expect(html).toContain("Failed &quot;now&quot; &amp; retrying");
  });
});
