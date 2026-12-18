import { useTranslation } from "@/i18n/react";
import ReactMarkdown, { type Components } from "react-markdown";
import { createContext, isValidElement, useContext, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { Code2, Eye, Image as ImageIcon } from "lucide-react";
import remarkGfm from "remark-gfm";
import { CopyButton } from "@/components/copy-button";
import { InlineHtmlPreview } from "@/components/inline-html-preview";
import { Button } from "@/components/ui/button";
import { CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockHeader, CodeBlockLine, CodeBlockTitle } from "@/components/ui/code-block";
import { useHighlightedCode } from "@/hooks/use-highlighted-code";
import { cn } from "@/lib/utils";
import { markdownURL } from "@/lib/file-links";
import { parseAttachmentRefUrl } from "@/lib/attachment-refs";
import { MarkdownLink } from "@/components/local-file-links";
import { attachmentModeUrl, formatAttachmentSize, isRasterImage } from "@/components/ai-elements/attachment-list";
import type { ChatAttachment } from "@/features/sessions/api";

export interface MessageAttachmentContextValue {
  readonly attachmentsById: ReadonlyMap<string, ChatAttachment>;
  readonly imageOrderById: ReadonlyMap<string, number>;
  readonly showOrderBadges: boolean;
  readonly onPreviewImage?: (attachment: ChatAttachment) => void;
}

const emptyMessageAttachmentContext: MessageAttachmentContextValue = {
  attachmentsById: new Map(),
  imageOrderById: new Map(),
  showOrderBadges: false,
};

export const MessageAttachmentContext = createContext<MessageAttachmentContextValue>(emptyMessageAttachmentContext);

interface MarkdownProps {
  children: string;
  className?: string;
}

function InlineAttachmentPill({ attachmentId, fallbackName }: { attachmentId: string; fallbackName?: string }) {
  const { t } = useTranslation();
  const ctx = useContext(MessageAttachmentContext);
  const attachment = ctx.attachmentsById.get(attachmentId);
  const orderIndex = ctx.imageOrderById.get(attachmentId);
  const name = attachment?.name || fallbackName?.trim() || "image";
  const isImage = Boolean(attachment?.url && isRasterImage(attachment.mediaType, attachment.name));
  const thumbUrl = isImage && attachment?.url ? attachmentModeUrl(attachment.url, "open") : undefined;
  const sizeLabel = attachment ? formatAttachmentSize(t, attachment.size) : undefined;
  const showOrder = ctx.showOrderBadges && orderIndex !== undefined;

  const content = (
    <>
      {showOrder && (
        <span className="inline-flex h-3.5 min-w-3.5 shrink-0 items-center justify-center rounded-[3px] bg-foreground/10 px-1 font-mono text-[10px] font-semibold tabular-nums text-foreground/80">
          #{orderIndex}
        </span>
      )}
      <span className="flex size-4 shrink-0 items-center justify-center overflow-hidden rounded-[4px] bg-background/80 text-muted-foreground">
        {thumbUrl ? (
          <img
            src={thumbUrl}
            alt=""
            loading="lazy"
            data-inline-thumb="true"
            className="size-full object-cover outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
          />
        ) : (
          <ImageIcon className="size-3" aria-hidden="true" />
        )}
      </span>
      <span className="min-w-0 max-w-36 truncate font-medium text-foreground">{name}</span>
      {sizeLabel && (
        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{sizeLabel}</span>
      )}
    </>
  );

  if (attachment && isImage && ctx.onPreviewImage) {
    return (
      <button
        type="button"
        data-slot="inline-message-attachment"
        data-attachment-ref={attachmentId}
        data-attachment-order={orderIndex}
        onClick={() => ctx.onPreviewImage?.(attachment)}
        aria-label={t("sessions:previewImage", { name })}
        title={showOrder ? `#${orderIndex} ${name}` : name}
        className="mx-0.5 inline-flex h-[1.375rem] max-w-full cursor-pointer items-center gap-1 rounded-md border border-border/75 bg-background/75 px-1.5 text-xs leading-none align-[-0.2em] transition-colors hover:bg-background focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none dark:bg-card/85 dark:hover:bg-card"
      >
        {content}
      </button>
    );
  }

  return (
    <span
      data-slot="inline-message-attachment"
      data-attachment-ref={attachmentId}
      data-attachment-order={orderIndex}
      className="mx-0.5 inline-flex h-[1.375rem] max-w-full items-center gap-1 rounded-md border border-border/75 bg-background/75 px-1.5 text-xs leading-none align-[-0.2em] dark:bg-card/85"
    >
      {content}
    </span>
  );
}

function MarkdownImage({ src, alt, ...props }: ComponentPropsWithoutRef<"img">) {
  const attachmentId = parseAttachmentRefUrl(src);
  if (attachmentId) {
    return <InlineAttachmentPill attachmentId={attachmentId} fallbackName={alt} />;
  }
  return <img src={src} alt={alt} {...props} />;
}

// Stable component identities preserve code highlighting and selection as tokens arrive.
const markdownComponents: Components = {
  a: MarkdownLink,
  img: MarkdownImage,
  table: ({ children }) => <div className="my-2.5 max-w-full overflow-x-auto rounded-lg border border-border bg-card"><table>{children}</table></div>,
  pre: ({ children }) => <MarkdownCodeBlock>{children}</MarkdownCodeBlock>,
};

export function Markdown({ children, className }: MarkdownProps) {
  return (
    <div className={cn("markdown min-w-0 text-[0.875rem] leading-[1.58]", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={markdownURL}
        components={markdownComponents}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}

function MarkdownCodeBlock({ children }: { children?: ReactNode }) {
  const { t } = useTranslation();
  const code = isValidElement<{ children?: string; className?: string }>(children) ? children.props : undefined;
  const value = typeof code?.children === "string" ? code.children.replace(/\n$/, "") : "";
  const language = /language-(\S+)/.exec(code?.className ?? "")?.[1] ?? "text";
  const normalizedLanguage = language.toLowerCase();
  const canPreviewHtml = (normalizedLanguage === "html" || normalizedLanguage === "htm") && value.trim().length > 0;
  const [previewing, setPreviewing] = useState(false);
  const lines = useHighlightedCode(value, language);
  return (
    <CodeBlock className="my-2.5 rounded-lg text-[0.8125rem]">
      <CodeBlockHeader className="border-b border-border/60 px-3 py-1.5">
        <CodeBlockTitle className="font-mono text-xs font-normal text-muted-foreground">{language}</CodeBlockTitle>
        <CodeBlockActions className="flex items-center gap-1">
          {canPreviewHtml && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="h-6 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
              aria-pressed={previewing}
              onClick={() => setPreviewing(prev => !prev)}
            >
              {previewing ? (
                <>
                  <Code2 className="size-3.5" aria-hidden="true" />
                  <span>{t("tools:preview.showCode")}</span>
                </>
              ) : (
                <>
                  <Eye className="size-3.5" aria-hidden="true" />
                  <span>{t("tools:preview.showPreview")}</span>
                </>
              )}
            </Button>
          )}
          <CopyButton value={value} label={t("common:copyCode")} />
        </CodeBlockActions>
      </CodeBlockHeader>
      {previewing && canPreviewHtml ? (
        <div className="bg-background p-3">
          <InlineHtmlPreview rawHtml={value} title={t("tools:preview.codeBlockTitle")} initialHeight={280} />
        </div>
      ) : (
        <CodeBlockContent className="max-h-96 px-3 py-2.5 leading-[1.5]">
          {lines.map((line, index) => <CodeBlockLine key={index}>{line}</CodeBlockLine>)}
        </CodeBlockContent>
      )}
    </CodeBlock>
  );
}
