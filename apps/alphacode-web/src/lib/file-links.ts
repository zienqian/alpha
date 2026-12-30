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

export type ExternalLinkIconKind =
  | "figma"
  | "github"
  | "linear"
  | "notion"
  | "google"
  | "slack"
  | "feishu"
  | "atlassian"
  | "youtube"
  | "x"
  | "vercel"
  | "openai"
  | "web";

const LINK_BRAND_DOMAINS: ReadonlyArray<readonly [ExternalLinkIconKind, readonly string[]]> = [
  ["figma", ["figma.com"]],
  ["github", ["github.com", "githubusercontent.com", "github.io"]],
  ["linear", ["linear.app"]],
  ["notion", ["notion.so", "notion.site"]],
  ["youtube", ["youtube.com", "youtu.be"]],
  ["google", ["google.com", "googleapis.com"]],
  ["slack", ["slack.com"]],
  ["feishu", ["feishu.cn", "larksuite.com", "larkoffice.com"]],
  ["atlassian", ["atlassian.net", "atlassian.com", "jira.com"]],
  ["x", ["x.com", "twitter.com"]],
  ["vercel", ["vercel.com", "vercel.app"]],
  ["openai", ["openai.com", "chatgpt.com"]],
];

function normalizeBareUrl(value: string): string {
  const trimmed = value.trim();
  return trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
}

export function isBareExternalUrl(href: string, label: string): boolean {
  if (!/^https?:\/\//i.test(href)) return false;
  return normalizeBareUrl(label) === normalizeBareUrl(href);
}

export function resolveExternalLinkIcon(href: string): ExternalLinkIconKind | null {
  if (!/^https?:\/\//i.test(href)) return null;
  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return null;
  for (const [brand, domains] of LINK_BRAND_DOMAINS) {
    if (domains.some(domain => host === domain || host.endsWith(`.${domain}`))) {
      return brand;
    }
  }
  return "web";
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
