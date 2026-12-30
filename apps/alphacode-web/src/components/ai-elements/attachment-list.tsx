import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  File as FileIcon,
  FileArchive,
  FileCode,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  LoaderCircle,
  X,
} from "lucide-react";
import { useTranslation } from "@/i18n/react";
import type { Translate } from "@/i18n/instance";
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from "@/components/ui/attachment";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { ChatAttachment } from "@/features/sessions/api";
import type { DraftAttachment } from "@/features/sessions/use-session-workspace";
import { attachmentModeUrl, isRasterImage } from "@/lib/attachment-refs";
import { copyImageAttachmentToClipboard } from "@/lib/message-clipboard";
import { cn } from "@/lib/utils";

export { attachmentModeUrl, isRasterImage };

const codeExtensions = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|bash|zsh|ps1|sql|html?|css|scss|less|vue|svelte|json|jsonl|ya?ml|toml|xml|graphql)$/i;
const sheetExtensions = /\.(?:csv|tsv|xlsx?|ods)$/i;
const archiveExtensions = /\.(?:zip|tar|gz|tgz|bz2|xz|7z|rar)$/i;
const textExtensions = /\.(?:txt|md|markdown|log|pdf|docx?|rtf|ini|conf|env)$/i;

export function formatAttachmentSize(t: Translate, bytes: number): string {
  if (bytes < 1024) return t("sessions:fileSizeBytes", { size: bytes });
  if (bytes < 1024 * 1024) {
    const kb = bytes < 10 * 1024 ? (bytes / 1024).toFixed(1) : String(Math.round(bytes / 1024));
    return t("sessions:fileSizeKb", { size: kb });
  }
  return t("sessions:fileSizeMb", { size: (bytes / (1024 * 1024)).toFixed(1) });
}

export function AttachmentTypeIcon({ mediaType, name }: { mediaType?: string; name: string }) {
  if (isRasterImage(mediaType, name)) return <ImageIcon aria-hidden="true" />;
  if (sheetExtensions.test(name) || mediaType === "text/csv") return <FileSpreadsheet aria-hidden="true" />;
  if (archiveExtensions.test(name) || mediaType === "application/zip" || mediaType === "application/gzip") {
    return <FileArchive aria-hidden="true" />;
  }
  if (codeExtensions.test(name) || mediaType === "application/json" || mediaType === "text/javascript" || mediaType === "text/html") {
    return <FileCode aria-hidden="true" />;
  }
  if (textExtensions.test(name) || mediaType?.startsWith("text/") || mediaType === "application/pdf") {
    return <FileText aria-hidden="true" />;
  }
  return <FileIcon aria-hidden="true" />;
}

interface PreviewUrlRecord {
  url: string | undefined;
  count: number;
  listeners: Set<() => void>;
}

const previewUrlRecords = new WeakMap<File, PreviewUrlRecord>();

function getOrCreatePreviewUrlRecord(file: File): PreviewUrlRecord {
  let record = previewUrlRecords.get(file);
  if (!record) {
    record = { url: undefined, count: 0, listeners: new Set() };
    previewUrlRecords.set(file, record);
  }
  return record;
}

export function useObjectPreviewUrl(file: File | undefined, enabled: boolean): string | undefined {
  const activeFile = enabled && file && typeof URL.createObjectURL === "function" ? file : undefined;

  const subscribe = useCallback((listener: () => void) => {
    if (!activeFile || typeof URL.createObjectURL !== "function") return () => undefined;
    const record = getOrCreatePreviewUrlRecord(activeFile);
    record.count += 1;
    record.listeners.add(listener);
    if (!record.url) {
      record.url = URL.createObjectURL(activeFile);
      for (const notify of record.listeners) notify();
    }
    return () => {
      record.listeners.delete(listener);
      record.count -= 1;
      if (record.count <= 0) {
        const toRevoke = record.url;
        record.url = undefined;
        if (toRevoke && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(toRevoke);
        }
      }
    };
  }, [activeFile]);

  const getSnapshot = useCallback(
    () => (activeFile ? previewUrlRecords.get(activeFile)?.url : undefined),
    [activeFile],
  );

  return useSyncExternalStore(subscribe, getSnapshot, () => undefined);
}

export function DraftImagePreviewDialog({
  attachment,
  onOpenChange,
}: {
  attachment?: DraftAttachment;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const isImage = Boolean(attachment && isRasterImage(attachment.file.type, attachment.file.name));
  const previewUrl = useObjectPreviewUrl(attachment?.file, isImage);
  return (
    <Dialog open={Boolean(attachment)} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
        {attachment && (
          <>
            <DialogHeader>
              <DialogTitle className="truncate pe-8">{attachment.file.name}</DialogTitle>
              <DialogDescription className="tabular-nums">
                {formatAttachmentSize(t, attachment.file.size)}
              </DialogDescription>
            </DialogHeader>
            {previewUrl && (
              <div className="flex items-center justify-center overflow-hidden rounded-xl bg-muted/40 p-2">
                <img
                  src={previewUrl}
                  alt={attachment.file.name}
                  className="max-h-[60vh] max-w-full rounded-lg object-contain outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
                />
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function DraftImageTile({
  attachment,
  orderIndex,
  hovered,
  disabled,
  onHover,
  onPreview,
  onRemove,
}: {
  attachment: DraftAttachment;
  orderIndex?: number;
  hovered: boolean;
  disabled?: boolean;
  onHover?: (id: string | null) => void;
  onPreview?: () => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const previewUrl = useObjectPreviewUrl(attachment.file, true);
  const state = attachment.status ?? "idle";
  return (
    <div
      data-slot="attachment"
      data-attachment-id={attachment.id}
      data-attachment-order={orderIndex}
      data-state={state === "idle" ? "done" : state}
      data-hovered={hovered ? "true" : undefined}
      onMouseEnter={() => onHover?.(attachment.id)}
      onMouseLeave={() => onHover?.(null)}
      className={cn(
        "group/thumb relative size-14 shrink-0 rounded-xl border border-border bg-muted/40 transition-[border-color,box-shadow] duration-150",
        hovered && "border-ring ring-2 ring-ring/45",
        state === "error" && "border-destructive/50 bg-destructive/5",
      )}
    >
      <button
        type="button"
        onClick={onPreview}
        aria-label={t("sessions:previewImage", { name: attachment.file.name })}
        title={`${attachment.file.name} · ${formatAttachmentSize(t, attachment.file.size)}`}
        className="flex size-full cursor-pointer items-center justify-center overflow-hidden rounded-[calc(var(--radius-xl)-1px)] p-0.5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {state === "uploading" ? (
          <LoaderCircle className="size-4 text-muted-foreground motion-safe:animate-spin" aria-hidden="true" />
        ) : previewUrl ? (
          <img
            src={previewUrl}
            alt={attachment.file.name}
            className="size-full rounded-[calc(var(--radius-xl)-3px)] object-contain"
          />
        ) : (
          <ImageIcon className="size-4 text-muted-foreground" aria-hidden="true" />
        )}
      </button>
      {orderIndex !== undefined && (
        <span
          data-slot="attachment-order-badge"
          className="pointer-events-none absolute top-1 start-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-black/65 px-1 font-mono text-[10px] font-semibold leading-none tabular-nums text-white shadow-xs backdrop-blur-[2px]"
        >
          {orderIndex}
        </span>
      )}
      <button
        type="button"
        disabled={disabled || state === "uploading"}
        aria-label={t("sessions:removeAttachment", { name: attachment.file.name })}
        onClick={event => {
          event.stopPropagation();
          onHover?.(null);
          onRemove();
        }}
        className="absolute -top-1.5 -end-1.5 z-10 inline-flex size-5 items-center justify-center rounded-full border border-border bg-card text-muted-foreground opacity-0 shadow-xs transition-opacity duration-150 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40 group-hover/thumb:opacity-100 group-focus-within/thumb:opacity-100 [@media(hover:none)]:opacity-100"
      >
        <X className="size-3" aria-hidden="true" />
      </button>
    </div>
  );
}

function DraftAttachmentChip({
  attachment,
  disabled,
  onRemove,
}: {
  attachment: DraftAttachment;
  disabled?: boolean;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const state = attachment.status ?? "idle";
  return (
    <Attachment
      size="sm"
      state={state === "idle" ? "done" : state}
      data-attachment-id={attachment.id}
      className="max-w-56"
    >
      <AttachmentMedia variant="icon">
        {state === "uploading" ? (
          <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" />
        ) : (
          <AttachmentTypeIcon mediaType={attachment.file.type} name={attachment.file.name} />
        )}
      </AttachmentMedia>
      <AttachmentContent className="max-w-36">
        <AttachmentTitle title={attachment.file.name}>{attachment.file.name}</AttachmentTitle>
        <AttachmentDescription className="tabular-nums">
          {state === "error"
            ? t("sessions:uploadFailed")
            : formatAttachmentSize(t, attachment.file.size)}
        </AttachmentDescription>
      </AttachmentContent>
      <AttachmentActions>
        <AttachmentAction
          disabled={disabled || state === "uploading"}
          aria-label={t("sessions:removeAttachment", { name: attachment.file.name })}
          onClick={onRemove}
        >
          <X aria-hidden="true" />
        </AttachmentAction>
      </AttachmentActions>
    </Attachment>
  );
}

export function DraftAttachmentList({
  attachments,
  imageOrderById,
  hoveredAttachmentId,
  disabled,
  onHover,
  onPreview,
  onRemove,
}: {
  attachments: readonly DraftAttachment[];
  imageOrderById?: ReadonlyMap<string, number>;
  hoveredAttachmentId?: string | null;
  disabled?: boolean;
  onHover?: (id: string | null) => void;
  onPreview?: (attachment: DraftAttachment) => void;
  onRemove: (id: string) => void;
}) {
  if (!attachments.length) return null;
  return (
    <AttachmentGroup className="items-center gap-2">
      {attachments.map(attachment => (
        isRasterImage(attachment.file.type, attachment.file.name) ? (
          <DraftImageTile
            key={attachment.id}
            attachment={attachment}
            orderIndex={imageOrderById?.get(attachment.id)}
            hovered={Boolean(hoveredAttachmentId && hoveredAttachmentId === attachment.id)}
            disabled={disabled}
            onHover={onHover}
            onPreview={onPreview ? () => onPreview(attachment) : undefined}
            onRemove={() => onRemove(attachment.id)}
          />
        ) : (
          <DraftAttachmentChip
            key={attachment.id}
            attachment={attachment}
            disabled={disabled}
            onRemove={() => onRemove(attachment.id)}
          />
        )
      ))}
    </AttachmentGroup>
  );
}

export function MessageAttachments({
  attachments,
  align = "end",
  imageOrderById,
  hoveredAttachmentId,
  onHover,
  preview: controlledPreview,
  onPreviewChange,
}: {
  attachments: readonly ChatAttachment[];
  align?: "start" | "end";
  imageOrderById?: ReadonlyMap<string, number>;
  hoveredAttachmentId?: string | null;
  onHover?: (id: string | null) => void;
  preview?: ChatAttachment;
  onPreviewChange?: (attachment: ChatAttachment | undefined) => void;
}) {
  const { t } = useTranslation();
  const [uncontrolledPreview, setUncontrolledPreview] = useState<ChatAttachment>();
  const [copiedPreviewId, setCopiedPreviewId] = useState<string>();
  const preview = onPreviewChange ? controlledPreview : uncontrolledPreview;
  const setPreview = onPreviewChange ?? setUncontrolledPreview;
  const copiedPreview = Boolean(preview?.id && copiedPreviewId === preview.id);

  useEffect(() => {
    if (!copiedPreviewId) return;
    const timer = window.setTimeout(() => setCopiedPreviewId(undefined), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedPreviewId]);

  if (!attachments.length) return null;
  const images = attachments.filter((item): item is ChatAttachment & { url: string } => Boolean(item.url) && isRasterImage(item.mediaType, item.name));
  const files = attachments.filter(item => !images.includes(item as ChatAttachment & { url: string }));

  return (
    <div className={cn("flex max-w-full flex-col gap-2", align === "end" ? "items-end" : "items-start")}>
      {images.length > 0 && (
        <div className={cn("flex max-w-full flex-wrap gap-2", align === "end" && "justify-end")}>
          {images.map(image => {
            const openUrl = attachmentModeUrl(image.url, "open");
            const orderIndex = imageOrderById?.get(image.id);
            const hovered = Boolean(hoveredAttachmentId && hoveredAttachmentId === image.id);
            return (
              <button
                key={image.id}
                type="button"
                onClick={() => {
                  setCopiedPreviewId(undefined);
                  setPreview(image);
                }}
                onMouseEnter={() => onHover?.(image.id)}
                onMouseLeave={() => onHover?.(null)}
                aria-label={t("sessions:previewImage", { name: image.name })}
                title={image.name}
                data-attachment-id={image.id}
                data-attachment-order={orderIndex}
                data-hovered={hovered ? "true" : undefined}
                className={cn(
                  "group/img relative overflow-hidden rounded-xl bg-muted/40 transition-[opacity,box-shadow] duration-150 ease-out hover:opacity-95 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  hovered && "ring-2 ring-ring/60",
                )}
              >
                <img
                  src={openUrl}
                  alt={image.name}
                  loading="lazy"
                  className="block h-auto max-h-48 w-auto max-w-64 rounded-xl object-contain outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
                />
                {orderIndex !== undefined && (
                  <span
                    data-slot="attachment-order-badge"
                    className="pointer-events-none absolute top-1.5 start-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-black/65 px-1.5 font-mono text-[11px] font-semibold leading-none tabular-nums text-white shadow-xs backdrop-blur-[2px]"
                  >
                    {orderIndex}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {files.length > 0 && (
        <AttachmentGroup className={cn("max-w-full gap-1.5", align === "end" && "justify-end")}>
          {files.map(file => {
            const openUrl = file.url ? attachmentModeUrl(file.url, "open") : undefined;
            const downloadUrl = file.url ? attachmentModeUrl(file.url, "download") : undefined;
            return (
              <Attachment key={file.id} size="sm" className="max-w-64">
                {openUrl && (
                  <AttachmentTrigger asChild>
                    <a
                      href={openUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      aria-label={t("sessions:openAttachment", { name: file.name })}
                    />
                  </AttachmentTrigger>
                )}
                <AttachmentMedia>
                  <AttachmentTypeIcon mediaType={file.mediaType} name={file.name} />
                </AttachmentMedia>
                <AttachmentContent className="max-w-40">
                  <AttachmentTitle title={file.name}>{file.name}</AttachmentTitle>
                  <AttachmentDescription className="tabular-nums">
                    {formatAttachmentSize(t, file.size)}
                  </AttachmentDescription>
                </AttachmentContent>
                {downloadUrl && (
                  <AttachmentActions>
                    <AttachmentAction asChild>
                      <a
                        href={downloadUrl}
                        download={file.name}
                        aria-label={t("sessions:downloadAttachment", { name: file.name })}
                        title={t("sessions:downloadAttachment", { name: file.name })}
                      >
                        <Download aria-hidden="true" />
                      </a>
                    </AttachmentAction>
                  </AttachmentActions>
                )}
              </Attachment>
            );
          })}
        </AttachmentGroup>
      )}

      <Dialog open={Boolean(preview)} onOpenChange={open => { if (!open) { setCopiedPreviewId(undefined); setPreview(undefined); } }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
          {preview && preview.url && (
            <>
              <DialogHeader>
                <DialogTitle className="truncate pe-8">{preview.name}</DialogTitle>
                <DialogDescription className="tabular-nums">
                  {formatAttachmentSize(t, preview.size)}
                </DialogDescription>
              </DialogHeader>
              <div className="flex items-center justify-center overflow-hidden rounded-xl bg-muted/40 p-2">
                <img
                  src={attachmentModeUrl(preview.url, "open")}
                  alt={preview.name}
                  className="max-h-[60vh] max-w-full rounded-lg object-contain outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
                />
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    try {
                      const ok = await copyImageAttachmentToClipboard(preview);
                      if (ok) setCopiedPreviewId(preview.id);
                    } catch {
                      /* Ignore clipboard denial without claiming success. */
                    }
                  }}
                >
                  {copiedPreview ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                  {copiedPreview ? t("common:copied") : t("sessions:copyImage")}
                </Button>
                <Button asChild variant="outline" size="sm">
                  <a href={attachmentModeUrl(preview.url, "open")} target="_blank" rel="noreferrer noopener">
                    <ExternalLink aria-hidden="true" />
                    {t("sessions:openAttachment", { name: preview.name })}
                  </a>
                </Button>
                <Button asChild size="sm">
                  <a href={attachmentModeUrl(preview.url, "download")} download={preview.name}>
                    <Download aria-hidden="true" />
                    {t("sessions:downloadAttachment", { name: preview.name })}
                  </a>
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
