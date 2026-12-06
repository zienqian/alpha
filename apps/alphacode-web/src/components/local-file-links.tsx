import { createContext, useContext, useMemo, type ReactNode } from "react";
import { isLocalFileLink, isArtifactLink, sessionDocumentURL } from "@/lib/file-links";

const FileContext = createContext<{ sessionId: string; replyId?: string; resolveUrl?: (href: string) => string } | undefined>(undefined);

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
  return <a href={href} target={/^(https?:)?\/\//i.test(href) ? "_blank" : undefined} rel="noreferrer noopener">{children}</a>;
}
