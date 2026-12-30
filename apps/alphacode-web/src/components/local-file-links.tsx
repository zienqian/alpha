import { createContext, useContext, useMemo, type ReactNode } from "react";
import { isArtifactLink, isBareExternalUrl, isLocalFileLink, resolveExternalLinkIcon, sessionDocumentURL } from "@/lib/file-links";

const FileContext = createContext<{ sessionId: string; replyId?: string; resolveUrl?: (href: string) => string } | undefined>(undefined);

function extractPlainLinkText(children: ReactNode): string | null {
  if (typeof children === "string") return children;
  if (Array.isArray(children) && children.every(item => typeof item === "string")) {
    return children.join("");
  }
  return null;
}

export function LocalFileLinks({
  sessionId,
  replyId,
  resolveUrl,
  children,
}: {
  sessionId: string;
  replyId?: string;
  resolveUrl?: (href: string) => string;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ sessionId, replyId, resolveUrl }), [sessionId, replyId, resolveUrl]);
  return <FileContext.Provider value={value}>{children}</FileContext.Provider>;
}

export function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  const files = useContext(FileContext);
  if (!href) return <span>{children}</span>;
  if (isLocalFileLink(href) || isArtifactLink(href)) {
    if (!files) return <span title={href}>{children}</span>;
    const url = files.resolveUrl ? files.resolveUrl(href) : sessionDocumentURL(files.sessionId, href, "open", files.replyId);
    return <a href={url} title={href} target="_blank" rel="noreferrer noopener">{children}</a>;
  }
  const external = /^(https?:)?\/\//i.test(href);
  const plainLabel = extractPlainLinkText(children);
  const bareUrl = plainLabel ? isBareExternalUrl(href, plainLabel) : false;
  const iconKind = resolveExternalLinkIcon(href);
  const linkIcon = iconKind && (bareUrl || iconKind !== "web") ? iconKind : undefined;

  return (
    <a
      href={href}
      title={external ? href : undefined}
      target={external ? "_blank" : undefined}
      rel="noreferrer noopener"
      data-link-icon={linkIcon}
      data-bare-url={bareUrl ? "true" : undefined}
    >
      {children}
    </a>
  );
}
