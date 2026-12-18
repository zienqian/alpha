import { Marked, type Tokens } from "marked";
import type { ChatAttachment } from "@/features/sessions/api";
import {
  attachmentModeUrl,
  extractAttachmentRefIds,
  formatAttachmentRef,
  formatAttachmentRefsForDisplay,
  hasAttachmentRefs,
  hasTextBeyondAttachmentRefs,
  isRasterImage,
  orderAttachmentsByText,
  parseAttachmentRefUrl,
} from "@/lib/attachment-refs";

const CLIPBOARD_MARKER_ATTR = "data-alphacode-clipboard";
const CLIPBOARD_MARKDOWN_ATTR = "data-alphacode-markdown";
const CLIPBOARD_ATTACHMENTS_ATTR = "data-alphacode-attachments";
const CLIPBOARD_ATTACHMENT_ID_ATTR = "data-alphacode-attachment-id";
const CLIPBOARD_ATTACHMENT_NAME_ATTR = "data-alphacode-attachment-name";

const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_INLINE_IMAGE_BYTES = 30 * 1024 * 1024;
const MAX_DRAFT_CACHE_ENTRIES = 32;

const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const DATA_IMAGE_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i;
const SAFE_UPLOAD_URL_RE = /^\/api\/sessions\/[^/?#]+\/uploads\/[^/?#]+$/;
const SAFE_LOCAL_API_IMAGE_RE = /^\/api\/(?:sessions\/[^/?#]+\/(?:uploads\/[^/?#]+|files|artifacts)|personal\/alfi\/files)(?:\?[^#]*)?(?:#.*)?$/;

export interface CopyMessageOptions {
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly attachments?: readonly ChatAttachment[];
}

export interface ClipboardAttachmentMeta {
  readonly id: string;
  readonly name: string;
  readonly mediaType?: string;
  readonly size?: number;
  readonly url?: string;
  readonly isImage: boolean;
}

export interface ParsedRichClipboard {
  readonly kind: "alphacode-message" | "external-html-images";
  readonly markdown: string;
  readonly inlineFilesById: ReadonlyMap<string, File>;
  readonly attachments: readonly ClipboardAttachmentMeta[];
  readonly externalImages: readonly File[];
}

const rememberedDraftFiles = new Map<string, File>();

export function rememberDraftAttachmentFiles(
  attachments: readonly { readonly id: string; readonly uploaded?: { readonly id: string }; readonly file: File }[],
): void {
  for (const item of attachments) {
    rememberFileKey(item.id, item.file);
    if (item.uploaded?.id) rememberFileKey(item.uploaded.id, item.file);
  }
}

function rememberFileKey(id: string, file: File): void {
  if (!id) return;
  if (rememberedDraftFiles.has(id)) {
    rememberedDraftFiles.delete(id);
  }
  rememberedDraftFiles.set(id, file);
  while (rememberedDraftFiles.size > MAX_DRAFT_CACHE_ENTRIES) {
    const oldest = rememberedDraftFiles.keys().next().value;
    if (oldest === undefined) break;
    rememberedDraftFiles.delete(oldest);
  }
}

export function lookupRememberedDraftFile(id: string): File | undefined {
  return rememberedDraftFiles.get(id);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function inferImageMediaType(name?: string): string {
  const lower = name?.toLowerCase() ?? "";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return "image/png";
}

function extensionForImageMime(mime: string): string {
  const normalized = mime.split(";")[0]?.trim().toLowerCase();
  if (normalized === "image/jpeg") return ".jpg";
  if (normalized === "image/webp") return ".webp";
  if (normalized === "image/gif") return ".gif";
  return ".png";
}

function ensureFilename(name: string | undefined, mime: string, fallbackBase = "image"): string {
  const cleaned = name?.replace(/[\r\n]+/g, " ").trim();
  if (cleaned) return cleaned;
  return `${fallbackBase}${extensionForImageMime(mime)}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new Error("BLOB_READ_FAILED"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("BLOB_READ_FAILED"));
    reader.readAsArrayBuffer(blob);
  });
}

async function blobToDataUrl(blob: Blob, fallbackMediaType: string): Promise<string> {
  const rawType = blob.type?.split(";")[0]?.trim().toLowerCase();
  const mime = rawType && rawType !== "application/octet-stream" ? rawType : fallbackMediaType;
  const bytes = await readBlobBytes(blob);
  const base64 = bytesToBase64(bytes);
  return `data:${mime};base64,${base64}`;
}

export function dataUrlToFile(dataUrl: string, fallbackName?: string): File | null {
  const match = DATA_IMAGE_URL_RE.exec(dataUrl.trim());
  if (!match) return null;
  const mime = match[1]?.toLowerCase() ?? "image/png";
  const base64 = (match[2] ?? "").replace(/\s+/g, "");
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new File([bytes], ensureFilename(fallbackName, mime), { type: mime });
  } catch {
    return null;
  }
}

async function blobToPngBlob(blob: Blob): Promise<Blob> {
  const normalizedType = blob.type?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalizedType === "image/png") return blob;

  if (typeof document === "undefined") {
    throw new Error("CANVAS_UNAVAILABLE");
  }

  let width: number;
  let height: number;
  let drawSource: CanvasImageSource | undefined;
  let cleanup: (() => void) | undefined;

  try {
    if (typeof createImageBitmap === "function") {
      const bitmap = await createImageBitmap(blob);
      width = bitmap.width;
      height = bitmap.height;
      drawSource = bitmap;
      cleanup = () => bitmap.close();
    } else if (typeof Image !== "undefined" && typeof URL.createObjectURL === "function") {
      const objectUrl = URL.createObjectURL(blob);
      cleanup = () => {
        if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(objectUrl);
      };
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("IMAGE_DECODE_FAILED"));
        el.src = objectUrl;
      });
      width = image.naturalWidth || image.width;
      height = image.naturalHeight || image.height;
      drawSource = image;
    } else {
      throw new Error("IMAGE_DECODE_UNAVAILABLE");
    }

    if (!width || !height || !drawSource) {
      throw new Error("EMPTY_IMAGE_DIMENSIONS");
    }

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("CANVAS_CONTEXT_UNAVAILABLE");
    ctx.drawImage(drawSource, 0, 0);

    const pngBlob = await new Promise<Blob | null>(resolve => {
      canvas.toBlob(result => resolve(result), "image/png");
    });
    if (!pngBlob) throw new Error("PNG_ENCODE_FAILED");
    return pngBlob;
  } finally {
    cleanup?.();
  }
}

interface MarkdownImageMatch {
  readonly alt: string;
  readonly url: string;
}

function extractStandardMarkdownImages(markdown: string): MarkdownImageMatch[] {
  if (!markdown || !markdown.includes("![")) return [];
  const results: MarkdownImageMatch[] = [];
  MARKDOWN_IMAGE_RE.lastIndex = 0;
  for (const match of markdown.matchAll(MARKDOWN_IMAGE_RE)) {
    const alt = match[1] ?? "";
    const url = match[2] ?? "";
    if (!url || parseAttachmentRefUrl(url)) continue;
    results.push({ alt, url });
  }
  return results;
}

function hasTextBeyondStandardMarkdownImages(markdown: string): boolean {
  MARKDOWN_IMAGE_RE.lastIndex = 0;
  return markdown.replace(MARKDOWN_IMAGE_RE, "").trim().length > 0;
}

function isSafeImageHref(url: string): boolean {
  if (DATA_IMAGE_URL_RE.test(url)) return true;
  if (SAFE_LOCAL_API_IMAGE_RE.test(url)) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function isSafeLinkHref(url: string): boolean {
  if (!url) return false;
  if (url.startsWith("#") || url.startsWith("/")) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "mailto:";
  } catch {
    return false;
  }
}

async function fetchBlob(url: string): Promise<Blob | null> {
  if (typeof fetch !== "function") return null;
  try {
    const response = await fetch(url, { credentials: "same-origin" });
    if (!response.ok) return null;
    return await response.blob();
  } catch {
    return null;
  }
}

async function fetchAttachmentBlob(attachment: {
  readonly url?: string;
  readonly mediaType?: string;
  readonly name: string;
}): Promise<Blob | null> {
  if (!attachment.url) return null;
  const blob = await fetchBlob(attachmentModeUrl(attachment.url, "open"));
  if (!blob) return null;
  if (!blob.type && attachment.mediaType) {
    const bytes = await readBlobBytes(blob);
    return new Blob([bytes], { type: attachment.mediaType });
  }
  return blob;
}

export function buildMessagePlainCopyText({ role, content, attachments }: CopyMessageOptions): string {
  const ordered = attachments?.length ? orderAttachmentsByText(attachments, content) : [];
  if (role === "user") {
    if (hasAttachmentRefs(content)) {
      return formatAttachmentRefsForDisplay(content, ordered);
    }
    if (content.trim()) return content;
    if (ordered.length > 0) return ordered.map(item => `[${item.name}]`).join(" ");
    return content;
  }
  if (content.trim()) return content;
  if (ordered.length > 0) return ordered.map(item => `[${item.name}]`).join(" ");
  return content;
}

function buildClipboardWrapperHtml(options: {
  readonly markdown: string;
  readonly attachments: readonly ClipboardAttachmentMeta[];
  readonly bodyHtml: string;
}): string {
  const attrs = [
    `${CLIPBOARD_MARKER_ATTR}="1"`,
    `${CLIPBOARD_MARKDOWN_ATTR}="${escapeHtml(options.markdown)}"`,
  ];
  if (options.attachments.length > 0) {
    attrs.push(`${CLIPBOARD_ATTACHMENTS_ATTR}="${escapeHtml(JSON.stringify(options.attachments))}"`);
  }
  return `<div ${attrs.join(" ")}>${options.bodyHtml}</div>`;
}

function renderImageTag(options: {
  readonly src: string;
  readonly alt: string;
  readonly attachmentId?: string;
  readonly attachmentName?: string;
}): string {
  const attrs = [
    `src="${escapeHtml(options.src)}"`,
    `alt="${escapeHtml(options.alt)}"`,
  ];
  if (options.attachmentId) {
    attrs.push(`${CLIPBOARD_ATTACHMENT_ID_ATTR}="${escapeHtml(options.attachmentId)}"`);
  }
  if (options.attachmentName) {
    attrs.push(`${CLIPBOARD_ATTACHMENT_NAME_ATTR}="${escapeHtml(options.attachmentName)}"`);
  }
  return `<img ${attrs.join(" ")} />`;
}

function renderMarkdownForClipboard(
  markdown: string,
  attachmentsById: ReadonlyMap<string, ChatAttachment>,
  attachmentDataUrlsById: ReadonlyMap<string, string>,
  markdownImageDataUrls: ReadonlyMap<string, string>,
): string {
  if (!markdown.trim()) return "";
  const parser = new Marked({
    gfm: true,
    breaks: true,
    tokenizer: { html: () => undefined, tag: () => undefined },
  });
  parser.use({
    renderer: {
      image(token: Tokens.Image) {
        const href = token.href ?? "";
        const alt = token.text ?? "";
        const attachmentId = parseAttachmentRefUrl(href);
        if (attachmentId) {
          const item = attachmentsById.get(attachmentId);
          const name = item?.name || alt || "image";
          const dataUrl = attachmentDataUrlsById.get(attachmentId);
          if (dataUrl) {
            return renderImageTag({ src: dataUrl, alt: name, attachmentId, attachmentName: name });
          }
          return `<span>[${escapeHtml(name)}]</span>`;
        }
        const resolved = markdownImageDataUrls.get(href);
        if (resolved) {
          return renderImageTag({ src: resolved, alt });
        }
        if (isSafeImageHref(href)) {
          return renderImageTag({ src: href, alt });
        }
        return `<span>[${escapeHtml(alt || "image")}]</span>`;
      },
      link(token: Tokens.Link) {
        const text = this.parser.parseInline(token.tokens);
        const href = token.href ?? "";
        if (!isSafeLinkHref(href)) return text;
        const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
        return `<a href="${escapeHtml(href)}"${title}>${text}</a>`;
      },
    },
  });
  return String(parser.parse(markdown)).trim();
}

function canUseRichClipboard(): boolean {
  return typeof navigator !== "undefined"
    && Boolean(navigator.clipboard)
    && typeof navigator.clipboard.write === "function"
    && typeof ClipboardItem === "function";
}

async function writeClipboardEntries(entries: Record<string, Promise<Blob>>): Promise<void> {
  // Attach inert rejection listeners so sibling entry promises never emit unhandledRejection if write aborts early.
  for (const promise of Object.values(entries)) {
    void promise.catch(() => undefined);
  }
  if (!canUseRichClipboard()) {
    throw new Error("RICH_CLIPBOARD_UNAVAILABLE");
  }
  try {
    const item = new ClipboardItem(entries);
    await navigator.clipboard.write([item]);
    return;
  } catch (error) {
    // Some engines reject Promise values in ClipboardItem constructor; resolve blobs and retry once.
    if (!(error instanceof TypeError)) {
      throw error;
    }
  }

  const resolvedEntries: Record<string, Blob> = {};
  for (const [mime, blobPromise] of Object.entries(entries)) {
    resolvedEntries[mime] = await blobPromise;
  }
  const item = new ClipboardItem(resolvedEntries);
  await navigator.clipboard.write([item]);
}

async function writePlainTextFallback(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") {
    return false;
  }
  await navigator.clipboard.writeText(text);
  return true;
}

interface ResolvedRichPayload {
  readonly plainText: string;
  readonly html: string;
}

async function resolveRichMessagePayload(
  options: CopyMessageOptions,
  ordered: readonly ChatAttachment[],
  standardMarkdownImages: readonly MarkdownImageMatch[],
): Promise<ResolvedRichPayload> {
  const plainText = buildMessagePlainCopyText(options);
  const attachmentsById = new Map<string, ChatAttachment>();
  const attachmentDataUrlsById = new Map<string, string>();
  const metaList: ClipboardAttachmentMeta[] = [];

  let totalInlineBytes = 0;
  await Promise.all(ordered.map(async item => {
    attachmentsById.set(item.id, item);
    const isImage = Boolean(item.url) && isRasterImage(item.mediaType, item.name);
    metaList.push({
      id: item.id,
      name: item.name,
      ...(item.mediaType ? { mediaType: item.mediaType } : {}),
      size: item.size,
      ...(item.url ? { url: item.url } : {}),
      isImage,
    });
    if (!isImage || !item.url) return;
    if (item.size > MAX_INLINE_IMAGE_BYTES || totalInlineBytes + item.size > MAX_TOTAL_INLINE_IMAGE_BYTES) return;
    const blob = await fetchAttachmentBlob(item);
    if (!blob || blob.size > MAX_INLINE_IMAGE_BYTES || totalInlineBytes + blob.size > MAX_TOTAL_INLINE_IMAGE_BYTES) return;
    totalInlineBytes += blob.size;
    const dataUrl = await blobToDataUrl(blob, item.mediaType || inferImageMediaType(item.name));
    attachmentDataUrlsById.set(item.id, dataUrl);
  }));

  // Keep metaList in original ordered sequence regardless of async fetch completion order.
  const metaById = new Map(metaList.map(meta => [meta.id, meta]));
  const orderedMeta = ordered
    .map(item => metaById.get(item.id))
    .filter((item): item is ClipboardAttachmentMeta => Boolean(item));

  const markdownImageDataUrls = new Map<string, string>();
  await Promise.all(standardMarkdownImages.map(async img => {
    if (markdownImageDataUrls.has(img.url)) return;
    if (DATA_IMAGE_URL_RE.test(img.url)) {
      markdownImageDataUrls.set(img.url, img.url);
      return;
    }
    if (!isSafeImageHref(img.url)) return;
    const blob = await fetchBlob(img.url);
    if (!blob || !blob.type.startsWith("image/")) return;
    if (blob.size > MAX_INLINE_IMAGE_BYTES || totalInlineBytes + blob.size > MAX_TOTAL_INLINE_IMAGE_BYTES) return;
    totalInlineBytes += blob.size;
    const dataUrl = await blobToDataUrl(blob, blob.type || inferImageMediaType(img.alt));
    markdownImageDataUrls.set(img.url, dataUrl);
  }));

  const referencedIds = new Set(extractAttachmentRefIds(options.content));
  const leadingParts: string[] = [];
  for (const item of ordered) {
    if (referencedIds.has(item.id)) continue;
    const dataUrl = attachmentDataUrlsById.get(item.id);
    if (dataUrl) {
      leadingParts.push(
        `<p>${renderImageTag({ src: dataUrl, alt: item.name, attachmentId: item.id, attachmentName: item.name })}</p>`,
      );
    }
  }

  const contentHtml = renderMarkdownForClipboard(
    options.content,
    attachmentsById,
    attachmentDataUrlsById,
    markdownImageDataUrls,
  );

  const trailingParts: string[] = [];
  if (!contentHtml && leadingParts.length === 0 && ordered.length > 0) {
    trailingParts.push(`<p>${ordered.map(item => `[${escapeHtml(item.name)}]`).join(" ")}</p>`);
  }

  const bodyHtml = [...leadingParts, ...(contentHtml ? [contentHtml] : []), ...trailingParts].join("\n");
  const html = buildClipboardWrapperHtml({
    markdown: options.content,
    attachments: orderedMeta,
    bodyHtml,
  });

  return { plainText, html };
}

async function resolveSingleImageAttachmentPayload(attachment: ChatAttachment): Promise<{
  readonly pngBlob: Blob;
  readonly html: string;
}> {
  const blob = await fetchAttachmentBlob(attachment);
  if (!blob) throw new Error("IMAGE_FETCH_FAILED");
  const fallbackMime = attachment.mediaType || inferImageMediaType(attachment.name);
  const dataUrl = await blobToDataUrl(blob, fallbackMime);
  const pngBlob = await blobToPngBlob(blob);
  const meta: ClipboardAttachmentMeta = {
    id: attachment.id,
    name: attachment.name,
    ...(attachment.mediaType ? { mediaType: attachment.mediaType } : {}),
    size: attachment.size,
    ...(attachment.url ? { url: attachment.url } : {}),
    isImage: true,
  };
  const bodyHtml = renderImageTag({
    src: dataUrl,
    alt: attachment.name,
    attachmentId: attachment.id,
    attachmentName: attachment.name,
  });
  const html = buildClipboardWrapperHtml({
    markdown: formatAttachmentRef(attachment.id, attachment.name),
    attachments: [meta],
    bodyHtml,
  });
  return { pngBlob, html };
}

async function resolveSingleMarkdownImagePayload(image: MarkdownImageMatch): Promise<{
  readonly pngBlob: Blob;
  readonly html: string;
}> {
  let blob: Blob | null = null;
  if (DATA_IMAGE_URL_RE.test(image.url)) {
    blob = dataUrlToFile(image.url, image.alt || "image");
  } else if (isSafeImageHref(image.url)) {
    blob = await fetchBlob(image.url);
  }
  if (!blob) throw new Error("IMAGE_FETCH_FAILED");
  const dataUrl = await blobToDataUrl(blob, blob.type || inferImageMediaType(image.alt));
  const pngBlob = await blobToPngBlob(blob);
  const html = renderImageTag({ src: dataUrl, alt: image.alt || "image" });
  return { pngBlob, html };
}

export async function copyImageAttachmentToClipboard(attachment: ChatAttachment): Promise<boolean> {
  const fallbackText = `[${attachment.name}]`;
  if (!canUseRichClipboard()) {
    return writePlainTextFallback(fallbackText);
  }
  const resolvedPromise = resolveSingleImageAttachmentPayload(attachment);
  try {
    await writeClipboardEntries({
      "image/png": resolvedPromise.then(res => res.pngBlob),
      "text/html": resolvedPromise.then(res => new Blob([res.html], { type: "text/html" })),
    });
    return true;
  } catch {
    // Avoid unhandled rejection if image/png conversion failed before html resolved.
    void resolvedPromise.catch(() => undefined);
    // Retry with HTML + plain text if PNG conversion failed (e.g. non-PNG without canvas).
    try {
      const rich = await resolveRichMessagePayload(
        { role: "user", content: "", attachments: [attachment] },
        [attachment],
        [],
      );
      await writeClipboardEntries({
        "text/plain": Promise.resolve(new Blob([rich.plainText], { type: "text/plain" })),
        "text/html": Promise.resolve(new Blob([rich.html], { type: "text/html" })),
      });
      return true;
    } catch {
      return writePlainTextFallback(fallbackText);
    }
  }
}

export async function copyMessageToClipboard(options: CopyMessageOptions): Promise<boolean> {
  const ordered = options.attachments?.length ? orderAttachmentsByText(options.attachments, options.content) : [];
  const standardMarkdownImages = extractStandardMarkdownImages(options.content);
  const plainText = buildMessagePlainCopyText(options);

  // Fast path: plain text message without attachments or markdown images.
  if (ordered.length === 0 && standardMarkdownImages.length === 0) {
    return writePlainTextFallback(plainText);
  }

  if (!canUseRichClipboard()) {
    return writePlainTextFallback(plainText);
  }

  const imageAttachments = ordered.filter(item => Boolean(item.url) && isRasterImage(item.mediaType, item.name));
  const fileAttachments = ordered.filter(item => !imageAttachments.includes(item));
  const hasMeaningfulText = options.role === "user"
    ? hasTextBeyondAttachmentRefs(options.content)
    : hasTextBeyondStandardMarkdownImages(options.content);

  // Single image attachment only: write image/png + text/html (matches native Copy Image across apps).
  const singleAttachment = !hasMeaningfulText && imageAttachments.length === 1 && fileAttachments.length === 0 && standardMarkdownImages.length === 0
    ? imageAttachments[0]
    : undefined;
  if (singleAttachment) {
    const singlePromise = resolveSingleImageAttachmentPayload(singleAttachment);
    try {
      await writeClipboardEntries({
        "image/png": singlePromise.then(res => res.pngBlob),
        "text/html": singlePromise.then(res => new Blob([res.html], { type: "text/html" })),
      });
      return true;
    } catch {
      void singlePromise.catch(() => undefined);
      // Fall through to rich text/html + text/plain below.
    }
  }

  // Single markdown image only (e.g. assistant reply containing just one image).
  const singleMarkdownImage = !hasMeaningfulText && ordered.length === 0 && standardMarkdownImages.length === 1
    ? standardMarkdownImages[0]
    : undefined;
  if (singleMarkdownImage) {
    const singlePromise = resolveSingleMarkdownImagePayload(singleMarkdownImage);
    try {
      await writeClipboardEntries({
        "image/png": singlePromise.then(res => res.pngBlob),
        "text/html": singlePromise.then(res => new Blob([res.html], { type: "text/html" })),
      });
      return true;
    } catch {
      void singlePromise.catch(() => undefined);
      // Fall through to rich text/html + text/plain below.
    }
  }

  // Mixed text + images/attachments, multiple images, or file attachments.
  const richPromise = resolveRichMessagePayload(options, ordered, standardMarkdownImages);
  try {
    await writeClipboardEntries({
      "text/plain": richPromise.then(res => new Blob([res.plainText], { type: "text/plain" })),
      "text/html": richPromise.then(res => new Blob([res.html], { type: "text/html" })),
    });
    return true;
  } catch {
    void richPromise.catch(() => undefined);
    return writePlainTextFallback(plainText);
  }
}

export function parseRichClipboardHtml(html: string): ParsedRichClipboard | null {
  if (!html || typeof DOMParser === "undefined") return null;
  if (!html.includes(CLIPBOARD_MARKER_ATTR) && !html.includes("data:image/")) return null;

  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(html, "text/html");
  } catch {
    return null;
  }

  const marker = doc.querySelector(`[${CLIPBOARD_MARKER_ATTR}="1"]`);
  if (marker) {
    const markdown = marker.getAttribute(CLIPBOARD_MARKDOWN_ATTR) ?? "";
    let attachments: ClipboardAttachmentMeta[] = [];
    const rawAttachments = marker.getAttribute(CLIPBOARD_ATTACHMENTS_ATTR);
    if (rawAttachments) {
      try {
        const parsed = JSON.parse(rawAttachments) as unknown;
        if (Array.isArray(parsed)) {
          attachments = parsed.filter((item): item is ClipboardAttachmentMeta => (
            Boolean(item)
            && typeof item === "object"
            && typeof (item as ClipboardAttachmentMeta).id === "string"
            && typeof (item as ClipboardAttachmentMeta).name === "string"
          ));
        }
      } catch {
        attachments = [];
      }
    }

    const inlineFilesById = new Map<string, File>();
    const externalImages: File[] = [];
    const imgs = Array.from(marker.querySelectorAll("img"));
    imgs.forEach((img, index) => {
      const src = img.getAttribute("src") ?? "";
      const attId = img.getAttribute(CLIPBOARD_ATTACHMENT_ID_ATTR) ?? "";
      const attName = img.getAttribute(CLIPBOARD_ATTACHMENT_NAME_ATTR) || img.getAttribute("alt") || `image-${index + 1}`;
      const file = dataUrlToFile(src, attName);
      if (!file) return;
      if (attId) {
        if (!inlineFilesById.has(attId)) inlineFilesById.set(attId, file);
      } else {
        externalImages.push(file);
      }
    });

    if (inlineFilesById.size === 0 && attachments.length === 0 && externalImages.length === 0) {
      return null;
    }

    return {
      kind: "alphacode-message",
      markdown,
      inlineFilesById,
      attachments,
      externalImages,
    };
  }

  // External rich HTML (e.g. from Notion, Feishu, Word, Notes) containing inline data:image/... tags.
  if (html.includes("data-pm-slice")) return null;
  const imgs = Array.from(doc.querySelectorAll("img"));
  const externalImages: File[] = [];
  imgs.forEach((img, index) => {
    const src = img.getAttribute("src") ?? "";
    const alt = img.getAttribute("alt") || `image-${index + 1}`;
    const file = dataUrlToFile(src, alt);
    if (file) externalImages.push(file);
  });

  if (externalImages.length === 0) return null;

  return {
    kind: "external-html-images",
    markdown: "",
    inlineFilesById: new Map(),
    attachments: [],
    externalImages,
  };
}

export async function resolveMissingClipboardFiles(
  parsed: ParsedRichClipboard,
): Promise<Map<string, File>> {
  const resolved = new Map<string, File>(parsed.inlineFilesById);
  await Promise.all(parsed.attachments.map(async meta => {
    if (resolved.has(meta.id)) return;
    if (!meta.url || !SAFE_UPLOAD_URL_RE.test(meta.url)) return;
    const blob = await fetchAttachmentBlob({ url: meta.url, mediaType: meta.mediaType, name: meta.name });
    if (!blob) return;
    const bytes = await readBlobBytes(blob);
    const mime = blob.type || meta.mediaType || "application/octet-stream";
    resolved.set(meta.id, new File([bytes], meta.name, { type: mime }));
  }));
  return resolved;
}
