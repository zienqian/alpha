import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { JsonObject, Tool, ToolContext } from "@alpha/adk/core";
import type { ArtifactStore, ContextScope } from "@alpha/adk-artifact";
import type { CodingContext } from "@alpha/coding-agent";
import {
  buildHtmlPreviewDocument,
  clampPreviewHeight,
  HTML_PREVIEW_DEFAULT_HEIGHT,
  HTML_PREVIEW_MAX_BYTES,
  HTML_PREVIEW_MAX_HEIGHT,
  HTML_PREVIEW_MIN_HEIGHT,
  type PreviewThemeMode,
} from "../server/html-preview";
import { renderHtmlHeadless } from "../server/html-preview-renderer";
import { detectImageMagic, type UploadStore } from "../uploads";

export const HTML_PREVIEW_TOOL_NAMES = new Set<string>([
  "html_preview",
  "html_render",
  "render_html",
  "preview_html",
]);

const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_INLINED_IMAGES_BYTES = 4 * 1024 * 1024;

export const HTML_PREVIEW_INSTRUCTIONS = `Visuals and inline HTML preview (\`html_preview\` and \`html_render\`):
- Answer data with a trend or comparison with a chart and show any visual the user asks for here (UI mockup, splash/animation, icon options, interactive widget, diagram): pass inline HTML or a \`.html\` file path to \`html_preview\`, inspect the rendered PNG and \`contentHeight\`, then call \`html_render\`.
- A screenshot on disk or a text description doesn't show it. Never start a dev server for it.
- Design previews as focused, compact, interactive inline widgets (typically 240–600px tall so the user sees the whole interactive control in one viewport): use clickable option cards, segmented controls, tabs, or toggles wired to a live 1:1 preview rather than stacking long multi-section static webpages, \`<h1>\` banners, walls of prose, or repeated code blocks.
- Do not announce or restate the page in your text reply — let the rendered widget speak for itself and keep accompanying text concise.`;

function isWithinDirectory(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function sanitizeTitle(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  // eslint-disable-next-line no-control-regex -- Strip control chars from preview titles.
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return (cleaned || fallback).slice(0, 200);
}

function imageMimeForExtension(filePath: string, bytes: Uint8Array): string | undefined {
  const detected = detectImageMagic(bytes);
  if (detected) return detected;
  if (extname(filePath).toLowerCase() === ".svg") {
    const sample = Buffer.from(bytes.subarray(0, 512)).toString("utf8").trimStart();
    if (sample.includes("<svg")) return "image/svg+xml";
  }
  return undefined;
}

/**
 * Inlines local workspace images referenced via `<img src="...">` into `data:` URIs
 * so sandboxed previews work offline and stay immutable across file edits.
 */
export async function inlineLocalHtmlImages(
  html: string,
  baseDir: string,
  workspaceRoot: string,
): Promise<{ readonly html: string; readonly inlinedCount: number; readonly warnings: readonly string[] }> {
  const pattern = /(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi;
  const matches = Array.from(html.matchAll(pattern));
  if (matches.length === 0) return { html, inlinedCount: 0, warnings: [] };

  let result = "";
  let lastIndex = 0;
  let inlinedCount = 0;
  let totalInlinedBytes = 0;
  const warnings: string[] = [];

  for (const match of matches) {
    const index = match.index ?? 0;
    const [full, prefix, quote, rawSrc] = match;
    result += html.slice(lastIndex, index);
    lastIndex = index + full.length;

    const src = rawSrc?.trim() ?? "";
    if (!src || /^(?:data:|blob:|https?:|\/\/|#)/i.test(src)) {
      result += full;
      continue;
    }

    let localPath: string;
    if (/^file:\/\//i.test(src)) {
      try {
        localPath = decodeURIComponent(new URL(src).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
      } catch {
        result += full;
        continue;
      }
    } else {
      const cleanSrc = src.split(/[?#]/)[0] ?? src;
      localPath = isAbsolute(cleanSrc) ? resolve(cleanSrc) : resolve(baseDir, cleanSrc);
    }

    if (!isWithinDirectory(workspaceRoot, localPath)) {
      warnings.push(`Skipped local image outside workspace: ${src}`);
      result += full;
      continue;
    }

    try {
      const info = await stat(localPath);
      if (!info.isFile()) {
        result += full;
        continue;
      }
      if (info.size > MAX_INLINE_IMAGE_BYTES || totalInlinedBytes + info.size > MAX_TOTAL_INLINED_IMAGES_BYTES) {
        warnings.push(`Skipped oversized local image (>2MB or total >4MB): ${src}`);
        result += full;
        continue;
      }
      const bytes = new Uint8Array(await readFile(localPath));
      const mime = imageMimeForExtension(localPath, bytes);
      if (!mime) {
        result += full;
        continue;
      }
      totalInlinedBytes += bytes.byteLength;
      inlinedCount++;
      const dataUrl = `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
      result += `${prefix}${quote}${dataUrl}${quote}`;
    } catch {
      warnings.push(`Could not read local image: ${src}`);
      result += full;
    }
  }

  result += html.slice(lastIndex);
  return { html: result, inlinedCount, warnings };
}

async function resolveHtmlInput(
  args: JsonObject,
  workspaceRoot: string,
): Promise<
  | { readonly ok: true; readonly html: string; readonly sourcePath?: string; readonly baseDir: string }
  | { readonly ok: false; readonly code: string; readonly detail: { readonly reason: string } }
> {
  const inlineHtml = typeof args.html === "string" ? args.html : undefined;
  const rawPath = typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined;

  if (!inlineHtml && !rawPath) {
    return { ok: false, code: "HTML_INPUT_REQUIRED", detail: { reason: "Provide either inline `html` or a workspace `.html` `path`." } };
  }

  let html: string;
  let sourcePath: string | undefined;
  let baseDir = workspaceRoot;

  if (inlineHtml !== undefined) {
    if (!inlineHtml.trim()) {
      return { ok: false, code: "HTML_EMPTY", detail: { reason: "Inline `html` must not be empty." } };
    }
    html = inlineHtml;
  } else if (rawPath) {
    const resolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspaceRoot, rawPath);
    if (!isWithinDirectory(workspaceRoot, resolved)) {
      return { ok: false, code: "PATH_OUTSIDE_WORKSPACE", detail: { reason: "HTML preview path must stay within the active workspace." } };
    }
    const ext = extname(resolved).toLowerCase();
    if (ext !== ".html" && ext !== ".htm") {
      return { ok: false, code: "INVALID_HTML_FILE", detail: { reason: "Only .html and .htm files can be previewed." } };
    }
    try {
      const info = await stat(resolved);
      if (!info.isFile()) {
        return { ok: false, code: "FILE_NOT_FOUND", detail: { reason: `File not found: ${rawPath}` } };
      }
      if (info.size > HTML_PREVIEW_MAX_BYTES) {
        return { ok: false, code: "HTML_TOO_LARGE", detail: { reason: `HTML file exceeds the ${Math.round(HTML_PREVIEW_MAX_BYTES / 1024)} KB limit.` } };
      }
      html = await readFile(resolved, "utf8");
      sourcePath = relative(workspaceRoot, resolved).replace(/\\/g, "/") || resolved;
      baseDir = dirname(resolved);
    } catch {
      return { ok: false, code: "FILE_NOT_FOUND", detail: { reason: `Could not read HTML file: ${rawPath}` } };
    }
  } else {
    return { ok: false, code: "HTML_INPUT_REQUIRED", detail: { reason: "Provide either inline `html` or a workspace `.html` `path`." } };
  }

  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > HTML_PREVIEW_MAX_BYTES) {
    return {
      ok: false,
      code: "HTML_TOO_LARGE",
      detail: { reason: `HTML content (${Math.round(bytes / 1024)} KB) exceeds the ${Math.round(HTML_PREVIEW_MAX_BYTES / 1024)} KB limit.` },
    };
  }

  return { ok: true, html, sourcePath, baseDir };
}

function collectStaticDiagnostics(html: string): string[] {
  const warnings: string[] = [];
  if (/<script\b[^>]*\bsrc\s*=/i.test(html)) {
    warnings.push("External <script src=...> is blocked by sandbox CSP; inline all scripts.");
  }
  if (/<link\b[^>]*rel\s*=\s*["']?stylesheet/i.test(html)) {
    warnings.push("External stylesheet <link> is blocked by sandbox CSP; inline styles inside <style>.");
  }
  if (/\b(?:html|body)[^{]*\{[^}]*\b(?:min-)?height\s*:\s*(?:100%|\d+(?:\.\d+)?(?:d|s|l)?vh)\b/i.test(html)) {
    warnings.push("Do not set vh units or height:100% on html or body; let content determine height.");
  } else if (/\b(?:100vh|100dvh|100svh)\b/i.test(html)) {
    warnings.push("Avoid viewport height units (100vh/100dvh) inside inline previews; let content determine height.");
  }
  return warnings;
}

async function runAgentBrowserCommand(
  args: readonly string[],
  timeoutMs = 12_000,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const proc = Bun.spawn(["agent-browser", ...args], {
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* Already exited. */ }
    }, timeoutMs);
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : "agent-browser unavailable",
    };
  }
}

async function savePreviewScreenshot(
  pngBytes: Uint8Array,
  uploads?: UploadStore,
  uploadScope?: string,
): Promise<Record<string, unknown> | undefined> {
  if (!uploads || !uploadScope || pngBytes.byteLength === 0) return undefined;
  try {
    const mediaType = detectImageMagic(pngBytes);
    if (!mediaType) return undefined;
    const saved = await uploads.save(uploadScope, {
      name: `html-preview-${Date.now()}.png`,
      mediaType,
      bytes: pngBytes,
    });
    return {
      kind: "alpha.tool-image",
      source: "upload",
      uploadId: saved.id,
      path: saved.path,
      mediaType: saved.mediaType,
      size: saved.size,
      sha256: saved.sha256 || createHash("sha256").update(pngBytes).digest("hex"),
    };
  } catch {
    return undefined;
  }
}

async function runHeadlessPreviewCheck(options: {
  readonly wrappedHtml: string;
  readonly width: number;
  readonly appearance: PreviewThemeMode;
  readonly uploads?: UploadStore;
  readonly uploadScope?: string;
}): Promise<{
  readonly headlessAvailable: boolean;
  readonly contentHeight?: number;
  readonly consoleOutput?: string;
  readonly errors?: string;
  readonly image?: Record<string, unknown>;
}> {
  // Primary path: native headless Chromium/Edge over CDP (zero external CLI dependency).
  const cdpResult = await renderHtmlHeadless({
    wrappedHtml: options.wrappedHtml,
    width: options.width,
    appearance: options.appearance,
  });
  if (cdpResult.available) {
    const image = cdpResult.pngBytes
      ? await savePreviewScreenshot(cdpResult.pngBytes, options.uploads, options.uploadScope)
      : undefined;
    return {
      headlessAvailable: true,
      ...(cdpResult.contentHeight !== undefined ? { contentHeight: cdpResult.contentHeight } : {}),
      ...(cdpResult.consoleOutput ? { consoleOutput: cdpResult.consoleOutput } : {}),
      ...(cdpResult.errors ? { errors: cdpResult.errors } : {}),
      ...(image ? { image } : {}),
    };
  }

  // Fallback path: agent-browser CLI if installed.
  const tempDir = await mkdtemp(join(tmpdir(), "alphacode-html-preview-"));
  const htmlPath = join(tempDir, "preview.html");
  const screenshotPath = join(tempDir, "preview.png");
  const browserSession = `alphacode-prev-${randomUUID().slice(0, 8)}`;

  try {
    await writeFile(htmlPath, options.wrappedHtml, "utf8");
    const fileUrl = new URL(`file:///${htmlPath.replace(/\\/g, "/").replace(/^\/+/, "")}`).href;

    const openRes = await runAgentBrowserCommand(["--session", browserSession, "open", fileUrl], 12_000);
    if (openRes.exitCode !== 0) {
      return { headlessAvailable: false };
    }

    await runAgentBrowserCommand(["--session", browserSession, "set", "viewport", String(options.width), "900"], 6_000);
    await runAgentBrowserCommand(["--session", browserSession, "wait", "250"], 4_000);

    const evalRes = await runAgentBrowserCommand(
      [
        "--session",
        browserSession,
        "eval",
        "(() => { const r = getComputedStyle(document.documentElement); const pad = (parseFloat(r.paddingTop)||0) + (parseFloat(r.paddingBottom)||0); return Math.ceil(Math.max(document.body.getBoundingClientRect().height, document.body.scrollHeight) + pad); })()",
      ],
      6_000,
    );
    const parsedHeight = Number.parseInt(evalRes.stdout.replace(/[^\d]/g, ""), 10);
    const contentHeight = Number.isFinite(parsedHeight) && parsedHeight > 0
      ? Math.max(HTML_PREVIEW_MIN_HEIGHT, parsedHeight)
      : undefined;

    if (contentHeight) {
      await runAgentBrowserCommand(["--session", browserSession, "set", "viewport", String(options.width), String(Math.min(contentHeight, 1600))], 6_000);
    }

    const [consoleRes, errorsRes, shotRes] = await Promise.all([
      runAgentBrowserCommand(["--session", browserSession, "console"], 5_000),
      runAgentBrowserCommand(["--session", browserSession, "errors"], 5_000),
      runAgentBrowserCommand(["--session", browserSession, "screenshot", screenshotPath], 8_000),
    ]);

    let image: Record<string, unknown> | undefined;
    if (shotRes.exitCode === 0) {
      try {
        const pngBytes = new Uint8Array(await readFile(screenshotPath));
        image = await savePreviewScreenshot(pngBytes, options.uploads, options.uploadScope);
      } catch {
        // Screenshot attachment is best-effort.
      }
    }

    const consoleOutput = consoleRes.stdout.trim() || undefined;
    const errors = errorsRes.stdout.trim() || undefined;
    return {
      headlessAvailable: true,
      ...(contentHeight !== undefined ? { contentHeight } : {}),
      ...(consoleOutput ? { consoleOutput: consoleOutput.slice(0, 4000) } : {}),
      ...(errors ? { errors: errors.slice(0, 4000) } : {}),
      ...(image ? { image } : {}),
    };
  } finally {
    await runAgentBrowserCommand(["--session", browserSession, "close"], 4_000).catch(() => undefined);
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }
}

export interface HtmlPreviewToolsOptions {
  readonly cwd: string;
  readonly artifactStore: ArtifactStore;
  readonly scope: ContextScope;
  readonly uploads?: UploadStore;
  readonly uploadScope?: string;
}

export function createHtmlPreviewTools(
  options: HtmlPreviewToolsOptions,
): readonly Tool<CodingContext<undefined>>[] {
  const htmlPreviewTool: Tool<CodingContext<undefined>> = {
    info: {
      name: "html_preview",
      description:
        "Check HTML before html_render. Returns PNG, contentHeight, and console output. Self-contained: inline <style> and <script>. Local images as absolute or workspace paths are inlined. Remote URLs load as-is. Theme and layout rules are in html_render.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
            description: "Absolute or workspace-relative .html file path.",
          },
          html: {
            type: "string",
            minLength: 1,
            maxLength: HTML_PREVIEW_MAX_BYTES,
            description: "Inline HTML.",
          },
          width: {
            type: "integer",
            minimum: 240,
            maximum: 1600,
            description: "CSS pixels, 240 to 1600. Default 728. Use about 390 for phones.",
          },
          appearance: {
            type: "string",
            enum: ["dark", "light"],
            description: "Override viewer mode.",
          },
        },
        additionalProperties: false,
      },
    },
    prepare(raw) {
      const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
      return {
        arguments: args,
        async execute() {
          const resolved = await resolveHtmlInput(args, options.cwd);
          if (!resolved.ok) {
            return JSON.stringify(resolved);
          }

          const width = typeof args.width === "number" && Number.isFinite(args.width)
            ? Math.max(240, Math.min(1600, Math.round(args.width)))
            : 728;
          const appearance: PreviewThemeMode = args.appearance === "dark" ? "dark" : "light";
          const inlined = await inlineLocalHtmlImages(resolved.html, resolved.baseDir, options.cwd);
          const warnings = [...collectStaticDiagnostics(inlined.html), ...inlined.warnings];
          const wrappedHtml = buildHtmlPreviewDocument(inlined.html, { theme: appearance, frameId: "preflight" });

          const headless = await runHeadlessPreviewCheck({
            wrappedHtml,
            width,
            appearance,
            uploads: options.uploads,
            uploadScope: options.uploadScope,
          });

          const measuredHeight = headless.contentHeight ?? HTML_PREVIEW_DEFAULT_HEIGHT;
          return JSON.stringify({
            ok: true,
            data: {
              bytes: Buffer.byteLength(inlined.html, "utf8"),
              width,
              appearance,
              headlessAvailable: headless.headlessAvailable,
              contentHeight: measuredHeight,
              ...(resolved.sourcePath ? { sourcePath: resolved.sourcePath } : {}),
              ...(inlined.inlinedCount > 0 ? { inlinedImages: inlined.inlinedCount } : {}),
              ...(headless.consoleOutput ? { consoleOutput: headless.consoleOutput } : {}),
              ...(headless.errors ? { errors: headless.errors } : {}),
              ...(warnings.length > 0 ? { warnings } : {}),
              ...(headless.image ? { image: headless.image } : {}),
            },
          });
        },
      };
    },
  };

  const htmlRenderTool: Tool<CodingContext<undefined>> = {
    info: {
      name: "html_render",
      description:
        "Show a finished HTML page (chart, diagram, mockup) inline in this thread, above your final reply. Do not announce or restate the page. Frame fits height to 20000px. On mobile, content past the given height scrolls. Frame width is reply width (728px desktop, about 360px phones), on the thread background. Leave html, body, and the outer element with no background color, no outer card, border, banner title, or side padding. This wins over any rule that sets a page background. AlphaCode adds an overridable 8px html gutter for selection rings and shadows. Use fluid widths within it. A box that needs its own background gets 16px padding and var(--radius) corners. Give charts fixed pixel heights. Let content set the height. Do not use vh units or height:100% on html or body. Both are rejected or loop. Use theme CSS variables on :root, not fixed colors: --background, --foreground, --muted, --card, --popover, --secondary, --border, --ring, --primary, --accent, --destructive, --warning, --success, --info, --code-background (most have a matching -foreground; accent, destructive, and warning also have -surface), --chart-1 to --chart-6, --radius, --font-sans, --font-mono. The base sheet sets background, text, and font.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
            description: "Absolute or workspace-relative .html file path.",
          },
          html: {
            type: "string",
            minLength: 1,
            maxLength: HTML_PREVIEW_MAX_BYTES,
            description: "Inline HTML.",
          },
          title: {
            type: "string",
            minLength: 1,
            maxLength: 200,
          },
          height: {
            type: "integer",
            minimum: HTML_PREVIEW_MIN_HEIGHT,
            maximum: HTML_PREVIEW_MAX_HEIGHT,
            description: "Frame height in CSS pixels, 80 to 2000. Use the contentHeight from html_preview.",
          },
        },
        required: ["title", "height"],
        additionalProperties: false,
      },
    },
    prepare(raw) {
      const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
      return {
        arguments: args,
        async execute(ctx: ToolContext<CodingContext<undefined>>) {
          const resolved = await resolveHtmlInput(args, options.cwd);
          if (!resolved.ok) {
            return JSON.stringify(resolved);
          }

          const title = sanitizeTitle(args.title, resolved.sourcePath ? resolved.sourcePath.split("/").at(-1) ?? "HTML Preview" : "HTML Preview");
          const height = clampPreviewHeight(
            typeof args.height === "number" ? args.height : undefined,
            HTML_PREVIEW_DEFAULT_HEIGHT,
          );

          const inlined = await inlineLocalHtmlImages(resolved.html, resolved.baseDir, options.cwd);
          const warnings = [...collectStaticDiagnostics(inlined.html), ...inlined.warnings];

          const artifact = await options.artifactStore.put(options.scope, {
            content: inlined.html,
            mediaType: "text/html; charset=utf-8",
            source: {
              runId: ctx.runId,
              assistantId: ctx.assistantId,
              callId: ctx.callId,
              channel: "preview",
              title,
              ...(resolved.sourcePath ? { path: resolved.sourcePath } : {}),
            },
          });

          return JSON.stringify({
            ok: true,
            data: {
              artifactRef: artifact.reference,
              title,
              height,
              bytes: artifact.bytes,
              ...(resolved.sourcePath ? { sourcePath: resolved.sourcePath } : {}),
              ...(inlined.inlinedCount > 0 ? { inlinedImages: inlined.inlinedCount } : {}),
              ...(warnings.length > 0 ? { warnings } : {}),
            },
          });
        },
      };
    },
  };

  return [htmlPreviewTool, htmlRenderTool];
}
