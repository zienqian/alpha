import { defaultUrlTransform } from "react-markdown";
import { isAttachmentRefUrl } from "./attachment-refs";

export function isLocalFileLink(value: string) {
  if (!value || /^[#?]/.test(value) || /^[\\/]{2}/.test(value) || [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return false;
  return /^[a-z]:[\\/]/i.test(value) || /^file:/i.test(value) || !/^[a-z][a-z\d+.-]*:/i.test(value);
}

export function markdownURL(value: string, key: string) {
  if (key === "src" && isAttachmentRefUrl(value)) return value;
  return key === "href" && (isLocalFileLink(value) || isArtifactLink(value)) ? value : defaultUrlTransform(value);
}

export function isArtifactLink(value: string) {
  return value.length <= 4096 && /^context:\/\/[a-f0-9]{64}\/artifact\/[^/?#\s]+\?sha256=[a-f0-9]{64}(?:#[^\s]*)?$/.test(value);
}

const COMPACT_URL_MIN_LENGTH = 56;
const COMPACT_URL_MIN_ENCODED_LENGTH = 42;
const COMPACT_URL_MIN_QUERY_LENGTH = 20;

function normalizeBareUrl(value: string): string {
  const trimmed = value.trim();
  return trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function formatCompactExternalUrl(href: string, label: string): string | null {
  if (!/^https?:\/\//i.test(href)) return null;
  if (normalizeBareUrl(label) !== normalizeBareUrl(href)) return null;

  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    return null;
  }

  const hasPercentEncoding = /%[0-9a-f]{2}/i.test(parsed.pathname + parsed.search);
  const shouldCompact =
    href.length > COMPACT_URL_MIN_LENGTH ||
    parsed.search.length > COMPACT_URL_MIN_QUERY_LENGTH ||
    (hasPercentEncoding && href.length > COMPACT_URL_MIN_ENCODED_LENGTH);

  if (!shouldCompact) return null;

  const host = parsed.host.replace(/^www\./i, "");
  const segments = parsed.pathname.split("/").filter(Boolean).map(safeDecode);
  const decodedQuery = parsed.search ? safeDecode(parsed.search.slice(1)) : "";

  if (segments.length === 0) {
    return decodedQuery ? `${host}/?${decodedQuery}` : host;
  }
  if (segments.length === 1) {
    return decodedQuery ? `${host}/${segments[0]}?${decodedQuery}` : `${host}/${segments[0]}`;
  }
  if (segments.length === 2) {
    return `${host}/${segments[0]}/${segments[1]}`;
  }
  return `${host}/${segments[0]}/…/${segments[segments.length - 1]}`;
}

export function sessionDocumentURL(sessionId: string, path: string, mode: "info" | "open" | "download" = "open", replyId?: string) {
  const artifact = isArtifactLink(path);
  const query = new URLSearchParams(artifact ? { reference: path.split('#')[0] ?? path, mode } : { path, mode });
  if (!artifact && replyId) query.set('replyId', replyId);
  return `/api/sessions/${encodeURIComponent(sessionId)}/${artifact ? 'artifacts' : 'files'}?${query}${mode === 'open' && path.includes('#') ? path.slice(path.indexOf('#')) : ''}`;
}

export function sessionHtmlPreviewURL(sessionId: string, artifactRef: string, theme: "light" | "dark", frameId: string) {
  const query = new URLSearchParams({
    reference: artifactRef.split('#')[0] ?? artifactRef,
    mode: "embed",
    theme,
    frameId,
  });
  return `/api/sessions/${encodeURIComponent(sessionId)}/artifacts?${query}`;
}
