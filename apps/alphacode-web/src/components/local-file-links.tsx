import { createContext, useContext, useMemo, type ReactNode } from "react";
import { Link2 } from "lucide-react";
import { formatCompactExternalUrl, isArtifactLink, isLocalFileLink, sessionDocumentURL } from "@/lib/file-links";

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
  const compactLabel = plainLabel ? formatCompactExternalUrl(href, plainLabel) : null;
  if (compactLabel) {
    return (
      <a
        href={href}
        title={href}
        target="_blank"
        rel="noreferrer noopener"
        data-link-chip="true"
        className="inline-flex max-w-[min(100%,26rem)] items-center gap-1 rounded-md bg-link/[0.08] px-1.5 py-[0.0625rem] text-[0.8125rem] leading-[1.35] align-[-0.18em] text-link no-underline transition-colors hover:bg-link/[0.14] hover:text-link-hover dark:bg-link/[0.14] dark:hover:bg-link/[0.22]"
      >
        <Link2 className="size-3 shrink-0 opacity-75" aria-hidden="true" />
        <span className="min-w-0 truncate">{compactLabel}</span>
      </a>
    );
  }
  return (
    <a
      href={href}
      title={external ? href : undefined}
      target={external ? "_blank" : undefined}
      rel="noreferrer noopener"
    >
      {children}
    </a>
  );
}
