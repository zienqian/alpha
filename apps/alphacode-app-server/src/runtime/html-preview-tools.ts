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
import { detectImageMagic, type UploadStore } from "../uploads";

export const HTML_PREVIEW_TOOL_NAMES = new Set<string>(["render_html", "preview_html"]);

const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_INLINED_IMAGES_BYTES = 4 * 1024 * 1024;

export const HTML_PREVIEW_INSTRUCTIONS = `Inline HTML preview tools (\`preview_html\` and \`render_html\`):
- When the user asks to preview a UI mockup, splash/animation, interactive widget, diagram, or data comparison chart, render it directly inline in the conversation with \`render_html\` instead of starting a dev server or dumping raw HTML.
- You may optionally call \`preview_html\` first to verify layout height, console errors, and visual appearance before calling \`render_html\`.
- Pass either inline \`html\` (<= 512 KB) or a workspace \`.html\` \`path\`. Keep HTML self-contained: inline all \`<style>\` and \`<script>\` (external scripts/fetch are blocked by the sandbox CSP). Local images referenced in \`<img src>\` are automatically inlined as data URIs.
- Seamless host integration rules:
  1. Leave \`html\`, \`body\`, and the outermost container transparent with no extra outer card, border, banner title, or side padding — AlphaCode already supplies an 8px gutter and renders previews on the conversation background.
  2. Never use \`100vh\` or \`height: 100%\` on \`html\`, \`body\`, or root wrappers (let content determine natural height; give charts explicit pixel heights).
  3. Prefer host semantic CSS variables on \`:root\` so Light and Dark themes adapt automatically: \`--background\`, \`--foreground\`, \`--card\`, \`--card-foreground\`, \`--muted\`, \`--muted-foreground\`, \`--secondary\`, \`--accent\`, \`--primary\`, \`--primary-foreground\`, \`--border\`, \`--ring\`, \`--destructive\`, \`--warning\`, \`--success\`, \`--info\`, \`--code-background\`, \`--chart-1\`..\`--chart-6\`, \`--radius\`, \`--font-sans\`, \`--font-mono\`.
- After calling \`render_html\`, keep your accompanying text reply concise and do not repeat the HTML source.`;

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
      if (!info.isFile() || info.size <= 0 || info.size > MAX_INLINE_IMAGE_BYTES) {
        warnings.push(`Skipped local image exceeding size limit: ${src}`);
        result += full;
        continue;
      }
      if (totalInlinedBytes + info.size > MAX_TOTAL_INLINED_IMAGES_BYTES) {
        warnings.push(`Skipped local image due to total inline image budget: ${src}`);
        result += full;
        continue;
      }
      const bytes = new Uint8Array(await readFile(localPath));
      const mime = imageMimeForExtension(localPath, bytes);
      if (!mime) {
        warnings.push(`Skipped unsupported local image format: ${src}`);
        result += full;
        continue;
      }
      const dataUri = `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
      totalInlinedBytes += bytes.byteLength;
      inlinedCount += 1;
      result += `${prefix}${quote}${dataUri}${quote}`;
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

  return { ok: true, html, ...(sourcePath ? { sourcePath } : {}), baseDir };
}

function collectStaticDiagnostics(html: string): string[] {
  const warnings: string[] = [];
  if (/<script\b[^>]*\bsrc\s*=/i.test(html)) {
    warnings.push("External <script src=...> is blocked by sandbox CSP; inline all scripts.");
  }
  if (/<link\b[^>]*rel\s*=\s*["']?stylesheet/i.test(html)) {
    warnings.push("External stylesheet <link> is blocked by sandbox CSP; inline styles inside <style>.");
  }
  if (/\b(?:100vh|100dvh|100svh)\b/i.test(html)) {
    warnings.push("Viewport height units (100vh/100dvh) can conflict with inline auto-resizing; let content determine height.");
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

async function runHeadlessPreviewCheck(options: {
  readonly wrappedHtml: string;
  readonly width: number;
  readonly uploads?: UploadStore;
  readonly uploadScope?: string;
}): Promise<{
  readonly headlessAvailable: boolean;
  readonly contentHeight?: number;
  readonly consoleOutput?: string;
  readonly errors?: string;
  readonly image?: Record<string, unknown>;
}> {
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
      ? clampPreviewHeight(parsedHeight, HTML_PREVIEW_DEFAULT_HEIGHT)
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
    if (shotRes.exitCode === 0 && options.uploads && options.uploadScope) {
      try {
        const pngBytes = new Uint8Array(await readFile(screenshotPath));
        const mediaType = detectImageMagic(pngBytes);
        if (mediaType) {
          const saved = await options.uploads.save(options.uploadScope, {
            name: `html-preview-${Date.now()}.png`,
            mediaType,
            bytes: pngBytes,
          });
          image = {
            kind: "alpha.tool-image",
            source: "upload",
            uploadId: saved.id,
            path: saved.path,
            mediaType: saved.mediaType,
            size: saved.size,
            sha256: saved.sha256 || createHash("sha256").update(pngBytes).digest("hex"),
          };
        }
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
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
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
  const renderHtmlTool: Tool<CodingContext<undefined>> = {
    info: {
      name: "render_html",
      description:
        "Render a self-contained interactive HTML page (UI mockup, animation, chart, or diagram) directly inline in the conversation above your final reply. Pass either inline `html` (<= 512 KB) or a workspace `.html` `path`, plus a short `title` and optional initial `height` (80..2000px; auto-resizes to fit content).",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          html: {
            type: "string",
            minLength: 1,
            maxLength: HTML_PREVIEW_MAX_BYTES,
            description: "Self-contained inline HTML (with inline <style> and <script>).",
          },
          path: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
            description: "Workspace-relative or absolute path to a .html file.",
          },
          title: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Concise accessible title describing the preview.",
          },
          height: {
            type: "integer",
            minimum: HTML_PREVIEW_MIN_HEIGHT,
            maximum: HTML_PREVIEW_MAX_HEIGHT,
            description: "Initial frame height in CSS pixels (80-2000). The frame auto-resizes to match rendered content.",
          },
        },
        required: ["title"],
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

  const previewHtmlTool: Tool<CodingContext<undefined>> = {
    info: {
      name: "preview_html",
      description:
        "Inspect and validate an HTML mockup/chart before calling `render_html`. Checks CSP/layout rules and, when headless browser rendering is available, returns a screenshot, measured `contentHeight`, and console output.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          html: {
            type: "string",
            minLength: 1,
            maxLength: HTML_PREVIEW_MAX_BYTES,
            description: "Self-contained inline HTML to verify.",
          },
          path: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
            description: "Workspace-relative or absolute path to a .html file.",
          },
          width: {
            type: "integer",
            minimum: 240,
            maximum: 1600,
            description: "Viewport width in CSS pixels (default 728 for desktop reply width).",
          },
          appearance: {
            type: "string",
            enum: ["light", "dark"],
            description: "Theme appearance used during inspection (default light).",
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
            uploads: options.uploads,
            uploadScope: options.uploadScope,
          });

          return JSON.stringify({
            ok: true,
            data: {
              bytes: Buffer.byteLength(inlined.html, "utf8"),
              width,
              appearance,
              headlessAvailable: headless.headlessAvailable,
              contentHeight: headless.contentHeight ?? HTML_PREVIEW_DEFAULT_HEIGHT,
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

  return [previewHtmlTool, renderHtmlTool];
}
