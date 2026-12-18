import { useTranslation } from "@/i18n/react";
import { memo, useMemo, useState, type ReactNode } from "react";
import { CopyButton } from "@/components/copy-button";
import { Markdown, MessageAttachmentContext, type MessageAttachmentContextValue } from "@/components/markdown";
import { isRasterImage, MessageAttachments } from "@/components/ai-elements/attachment-list";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Message, MessageContent, MessageFooter } from "@/components/ui/message";
import type { ChatAttachment } from "@/features/sessions/api";
import {
  buildImageOrderMap,
  formatAttachmentRefsForDisplay,
  hasAttachmentRefs,
  hasTextBeyondAttachmentRefs,
  orderAttachmentsByText,
} from "@/lib/attachment-refs";

// https://ui.shadcn.com/docs/ai-elements/radix/message
export const ChatMessage = memo(function ChatMessage({ role, content, attachments, streaming = false, showCopy = true, actions }: {
  role: "user" | "assistant";
  content: string;
  attachments?: readonly ChatAttachment[];
  streaming?: boolean;
  showCopy?: boolean;
  actions?: ReactNode;
}) {
  const { t } = useTranslation();
  const [previewAttachment, setPreviewAttachment] = useState<ChatAttachment>();
  const isUser = role === "user";

  const orderedAttachments = useMemo(
    () => (attachments?.length ? orderAttachmentsByText(attachments, content) : []),
    [attachments, content],
  );
  const imageOrderById = useMemo(
    () => buildImageOrderMap(orderedAttachments, content, item => isRasterImage(item.mediaType, item.name)),
    [orderedAttachments, content],
  );
  const imageCount = imageOrderById.size;
  const attachmentContext = useMemo<MessageAttachmentContextValue>(() => {
    const attachmentsById = new Map<string, ChatAttachment>();
    for (const item of orderedAttachments) {
      attachmentsById.set(item.id, item);
    }
    return {
      attachmentsById,
      imageOrderById,
      showOrderBadges: imageCount > 1,
      onPreviewImage: setPreviewAttachment,
    };
  }, [orderedAttachments, imageOrderById, imageCount]);

  const hasContent = Boolean(content.trim());
  const hasAttachments = orderedAttachments.length > 0;
  if (!hasContent && !hasAttachments) return null;

  const isInlineRefsOnly = isUser && hasAttachments && hasAttachmentRefs(content) && !hasTextBeyondAttachmentRefs(content);
  const showTextBubble = hasContent && !isInlineRefsOnly;
  const copyValue = isUser && hasAttachmentRefs(content)
    ? formatAttachmentRefsForDisplay(content, orderedAttachments, item => isRasterImage(item.mediaType, item.name))
    : content;

  return (
    <Message align={isUser ? "end" : "start"} className="group/message">
      <MessageContent className="gap-0.5">
        {hasAttachments && (
          <MessageAttachments
            attachments={orderedAttachments}
            align={isUser ? "end" : "start"}
            imageOrderById={imageOrderById}
            showImageOrderBadges={imageCount > 1}
            preview={previewAttachment}
            onPreviewChange={setPreviewAttachment}
          />
        )}
        {showTextBubble && (isUser ? (
          <Bubble align="end" variant="muted" className="min-w-0 max-w-[90%] sm:max-w-[82%]">
            <BubbleContent className="rounded-2xl px-3.5 py-2 text-foreground">
              <MessageAttachmentContext value={attachmentContext}>
                <Markdown className="text-[0.875rem] leading-[1.5]">{content}</Markdown>
              </MessageAttachmentContext>
            </BubbleContent>
          </Bubble>
        ) : <Markdown>{content}</Markdown>)}
        {(showTextBubble || actions) && showCopy && !streaming && <MessageFooter className="pointer-events-none gap-0.5 px-0 opacity-0 transition-opacity duration-150 ease-out group-hover/message:pointer-events-auto group-hover/message:opacity-100 group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
          {showTextBubble && <CopyButton value={copyValue} label={isUser ? t("common:copyUser") : t("common:copyReply")} />}
          {actions}
        </MessageFooter>}
      </MessageContent>
    </Message>
  );
});
