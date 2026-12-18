export const ATTACHMENT_REF_SCHEME = "attachment:";

const RASTER_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const RASTER_IMAGE_EXTENSIONS = /\.(?:png|jpe?g|gif|webp)$/i;

export function isRasterImage(mediaType?: string, name?: string): boolean {
  const normalized = mediaType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (RASTER_IMAGE_TYPES.has(normalized)) return true;
  if (!normalized && name) return RASTER_IMAGE_EXTENSIONS.test(name);
  return false;
}

export function attachmentModeUrl(url: string, mode: "open" | "download"): string {
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}mode=${mode}`;
}

const ATTACHMENT_REF_URL_RE = /^attachment:([a-zA-Z0-9-]{1,64})$/;
const ATTACHMENT_REF_MARKDOWN_RE = /!\[([^\]]*)\]\(attachment:([a-zA-Z0-9-]{1,64})\)/g;

export interface AttachmentRefLike {
  readonly id: string;
  readonly uploaded?: { readonly id: string };
}

export function sanitizeAttachmentAlt(name: string): string {
  const cleaned = name.replace(/[\r\n[\]]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned || "image";
}

export function isAttachmentRefUrl(url: string | undefined): url is string {
  return typeof url === "string" && ATTACHMENT_REF_URL_RE.test(url);
}

export function parseAttachmentRefUrl(url: string | undefined): string | undefined {
  if (typeof url !== "string") return undefined;
  return ATTACHMENT_REF_URL_RE.exec(url)?.[1];
}

export function formatAttachmentRef(id: string, name: string): string {
  return `![${sanitizeAttachmentAlt(name)}](${ATTACHMENT_REF_SCHEME}${id})`;
}

export function hasAttachmentRefs(markdown: string): boolean {
  ATTACHMENT_REF_MARKDOWN_RE.lastIndex = 0;
  return ATTACHMENT_REF_MARKDOWN_RE.test(markdown);
}

export function extractAttachmentRefIds(markdown: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  ATTACHMENT_REF_MARKDOWN_RE.lastIndex = 0;
  for (const match of markdown.matchAll(ATTACHMENT_REF_MARKDOWN_RE)) {
    const id = match[2];
    if (id && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  return ordered;
}

export function hasTextBeyondAttachmentRefs(markdown: string): boolean {
  ATTACHMENT_REF_MARKDOWN_RE.lastIndex = 0;
  return markdown.replace(ATTACHMENT_REF_MARKDOWN_RE, "").trim().length > 0;
}

export function orderAttachmentsByText<T extends AttachmentRefLike>(
  attachments: readonly T[],
  markdown: string,
): T[] {
  if (attachments.length <= 1 || !markdown) return [...attachments];
  const refOrder = extractAttachmentRefIds(markdown);
  if (refOrder.length === 0) return [...attachments];

  const byId = new Map<string, T>();
  for (const item of attachments) {
    byId.set(item.id, item);
    if (item.uploaded?.id) byId.set(item.uploaded.id, item);
  }

  const ordered: T[] = [];
  const added = new Set<T>();
  for (const refId of refOrder) {
    const match = byId.get(refId);
    if (match && !added.has(match)) {
      added.add(match);
      ordered.push(match);
    }
  }
  for (const item of attachments) {
    if (!added.has(item)) {
      added.add(item);
      ordered.push(item);
    }
  }
  return ordered;
}

export function buildImageOrderMap<T extends AttachmentRefLike>(
  attachments: readonly T[],
  markdown: string,
  isImage: (item: T) => boolean,
): Map<string, number> {
  const ordered = orderAttachmentsByText(attachments, markdown);
  const map = new Map<string, number>();
  let index = 0;
  for (const item of ordered) {
    if (!isImage(item)) continue;
    index += 1;
    map.set(item.id, index);
    if (item.uploaded?.id) map.set(item.uploaded.id, index);
  }
  return map;
}

export function rewriteAttachmentRefIds(
  markdown: string,
  idMap: ReadonlyMap<string, string>,
): string {
  if (!markdown || idMap.size === 0 || !hasAttachmentRefs(markdown)) return markdown;
  ATTACHMENT_REF_MARKDOWN_RE.lastIndex = 0;
  return markdown.replace(ATTACHMENT_REF_MARKDOWN_RE, (full, alt: string, id: string) => {
    const nextId = idMap.get(id);
    return nextId ? `![${alt}](${ATTACHMENT_REF_SCHEME}${nextId})` : full;
  });
}

export function resolveDraftAttachmentRefs<T extends AttachmentRefLike>(
  markdown: string,
  attachments: readonly T[],
): string {
  if (!markdown || attachments.length === 0) return markdown;
  const idMap = new Map<string, string>();
  for (const item of attachments) {
    if (item.uploaded?.id && item.uploaded.id !== item.id) {
      idMap.set(item.id, item.uploaded.id);
    }
  }
  return rewriteAttachmentRefIds(markdown, idMap);
}

export function removeAttachmentRefFromMarkdown(markdown: string, targetId: string): string {
  if (!markdown || !targetId) return markdown;
  ATTACHMENT_REF_MARKDOWN_RE.lastIndex = 0;
  return markdown
    .replace(ATTACHMENT_REF_MARKDOWN_RE, (full, _alt: string, id: string) => (id === targetId ? "" : full))
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^[ \t]+$/gm, "")
    .trim();
}

export function formatAttachmentRefsForDisplay(
  markdown: string,
  attachments?: readonly { readonly id: string; readonly name: string; readonly mediaType?: string }[],
): string {
  if (!markdown || !hasAttachmentRefs(markdown)) return markdown;
  const byId = new Map<string, { readonly id: string; readonly name: string; readonly mediaType?: string }>();
  for (const item of attachments ?? []) {
    byId.set(item.id, item);
  }

  ATTACHMENT_REF_MARKDOWN_RE.lastIndex = 0;
  return markdown.replace(ATTACHMENT_REF_MARKDOWN_RE, (_full, alt: string, id: string) => {
    const item = byId.get(id);
    const label = item?.name || alt || "image";
    return `[${label}]`;
  });
}

export function stripAttachmentRefsForPlainText(markdown: string): string {
  if (!markdown || !hasAttachmentRefs(markdown)) return markdown;
  ATTACHMENT_REF_MARKDOWN_RE.lastIndex = 0;
  return markdown
    .replace(ATTACHMENT_REF_MARKDOWN_RE, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
