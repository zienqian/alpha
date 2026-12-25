import { useTranslation } from "@/i18n/react";
import ReactMarkdown, { type Components } from "react-markdown";
import { createContext, isValidElement, useContext, useMemo, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { Code2, Eye, Image as ImageIcon } from "lucide-react";
import remarkGfm from "remark-gfm";
import { CopyButton } from "@/components/copy-button";
import { InlineHtmlPreview } from "@/components/inline-html-preview";
import { IntelligentUiBlock } from "@/components/intelligent-ui/intelligent-ui-block";
import { splitMarkdownAndUiBlocks } from "@/components/intelligent-ui/split-iui-blocks";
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
  readonly imageOrderById?: ReadonlyMap<string, number>;
  readonly hoveredAttachmentId: string | null;
  readonly onHoverAttachment?: (id: string | null) => void;
  readonly onPreviewImage?: (attachment: ChatAttachment) => void;
}

const emptyMessageAttachmentContext: MessageAttachmentContextValue = {
  attachmentsById: new Map(),
  hoveredAttachmentId: null,
};

export const MessageAttachmentContext = createContext<MessageAttachmentContextValue>(emptyMessageAttachmentContext);

interface MarkdownProps {
  children: string;
  className?: string;
  streaming?: boolean;
  enableIntelligentUi?: boolean;
}

function InlineAttachmentPill({ attachmentId, fallbackName }: { attachmentId: string; fallbackName?: string }) {
  const { t } = useTranslation();
  const ctx = useContext(MessageAttachmentContext);
  const attachment = ctx.attachmentsById.get(attachmentId);
  const orderIndex = ctx.imageOrderById?.get(attachmentId);
  const name = attachment?.name || fallbackName?.trim() || "image";
  const isImage = Boolean(attachment?.url && isRasterImage(attachment.mediaType, attachment.name));
  const thumbUrl = isImage && attachment?.url ? attachmentModeUrl(attachment.url, "open") : undefined;
  const sizeLabel = attachment ? formatAttachmentSize(t, attachment.size) : undefined;
  const hovered = Boolean(ctx.hoveredAttachmentId && ctx.hoveredAttachmentId === attachmentId);

  const content = (
    <>
      {orderIndex !== undefined && (
        <span
          data-slot="attachment-order-badge"
          className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-foreground/10 px-1 font-mono text-[10px] font-semibold leading-none tabular-nums text-foreground/80"
        >
          {orderIndex}
        </span>
      )}
      <span className="flex size-4 shrink-0 items-center justify-center overflow-hidden rounded-[4px] bg-muted/60 text-muted-foreground outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10">
        {thumbUrl ? (
          <img
            src={thumbUrl}
            alt=""
            loading="lazy"
            data-inline-thumb="true"
            className="size-full object-contain"
          />
        ) : (
          <ImageIcon className="size-3" aria-hidden="true" />
        )}
      </span>
      <span className="min-w-0 max-w-48 truncate font-medium leading-[1.35] text-foreground">{name}</span>
      {sizeLabel && (
        <span className="shrink-0 text-[11px] leading-[1.35] tabular-nums text-muted-foreground">{sizeLabel}</span>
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
        data-hovered={hovered ? "true" : undefined}
        onClick={() => ctx.onPreviewImage?.(attachment)}
        onMouseEnter={() => ctx.onHoverAttachment?.(attachmentId)}
        onMouseLeave={() => ctx.onHoverAttachment?.(null)}
        aria-label={t("sessions:previewImage", { name })}
        title={name}
        className={cn(
          "mx-0.5 inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md bg-background/75 px-1.5 py-0.5 text-[0.8125rem] leading-[1.35] align-[-0.22em] transition-colors hover:bg-background focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none dark:bg-card/80 dark:hover:bg-card",
          hovered && "bg-background ring-1 ring-ring/50 dark:bg-card",
        )}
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
      className="mx-0.5 inline-flex max-w-full items-center gap-1.5 rounded-md bg-background/75 px-1.5 py-0.5 text-[0.8125rem] leading-[1.35] align-[-0.22em] dark:bg-card/80"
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

export function Markdown({ children, className, streaming = false, enableIntelligentUi = false }: MarkdownProps) {
  const segments = useMemo(
    () => (enableIntelligentUi ? splitMarkdownAndUiBlocks(children) : [{ type: "markdown" as const, content: children }]),
    [children, enableIntelligentUi],
  );

  if (segments.length === 1 && segments[0]?.type === "markdown") {
    return (
      <div className={cn("markdown min-w-0 text-[0.875rem] leading-[1.58]", className)}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          skipHtml
          urlTransform={markdownURL}
          components={markdownComponents}
        >
          {segments[0].content}
        </ReactMarkdown>
      </div>
    );
  }

  return (
    <div className={cn("markdown min-w-0 text-[0.875rem] leading-[1.58]", className)}>
      {segments.map((segment, index) => (
        segment.type === "iui" ? (
          <IntelligentUiBlock
            key={`iui-${segment.blockIndex}`}
            content={segment.content}
            streaming={streaming || !segment.closed}
            blockIndex={segment.blockIndex}
          />
        ) : (
          <ReactMarkdown
            key={`md-${index}`}
            remarkPlugins={[remarkGfm]}
            skipHtml
            urlTransform={markdownURL}
            components={markdownComponents}
          >
            {segment.content}
          </ReactMarkdown>
        )
      ))}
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
