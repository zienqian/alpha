import { useTranslation } from "@/i18n/react";
import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type MutableRefObject, type ReactNode } from "react";
import { ArrowUp, AtSign, Compass, Folder, LoaderCircle, Paperclip, Plus, Square, Upload, X } from "lucide-react";
import { AnimatedIconSwap } from "@/components/ui/animated-tool-icon";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { InputGroup, InputGroupAddon, InputGroupButton } from "@/components/ui/input-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { DraftAttachment, SessionDraft } from "@/features/sessions/use-session-workspace";
import type { SessionFolder } from "@/features/sessions/types";
import type { InteractionMode, PermissionMode, PermissionModeSource, ReasoningEffort } from "@/features/sessions/api";
import { SessionModelPicker } from "@/features/sessions/session-model-picker";
import { MarkdownEditor, type MarkdownEditorApi, type MarkdownEditorCursorContext } from "@/components/ai-elements/markdown-editor";
import { DraftAttachmentList, DraftImagePreviewDialog, isRasterImage } from "@/components/ai-elements/attachment-list";
import {
  buildImageOrderMap,
  extractAttachmentRefIds,
  formatAttachmentRef,
  hasAttachmentRefs,
  orderAttachmentsByText,
  removeAttachmentRefFromMarkdown,
  rewriteAttachmentRefIds,
} from "@/lib/attachment-refs";
import {
  lookupRememberedDraftFile,
  rememberDraftAttachmentFiles,
  resolveMissingClipboardFiles,
  type ParsedRichClipboard,
} from "@/lib/message-clipboard";
import { handleToolbarFocusCapture, handleToolbarKeyDown, syncToolbarTabStops } from "@/lib/toolbar-navigation";
import { cn } from "@/lib/utils";

function hasDraggedFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

// https://ui.shadcn.com/docs/ai-elements/radix/prompt-input
// Server owns accepted conversation state; InputGroup + Attachment compose the prompt field.
export function PromptInput({ draft, onChange, onAddFiles, focusRequest = 0, onSend, canSend, busy, submitting, uploading, onCancel, canCancel, status,
  permissionMode, permissionModeSource, globalPermissionMode, permissionPending = false, onPermissionChange, onPermissionResetToGlobal, canChangeSettings, canChangePermission, permissionSaving,
  interactionMode = "default", interactionModePending = false, onTogglePlanMode,
  modelId, providerId, reasoningEffort, modelPending = false, onModelChange, onReasoningEffortChange, modelSaving = false,
  folder, projectPicker, composerOverlay, onEditorKeyDown, onCursorContextChange, editorApiRef, onMentionFile }: {
  projectPicker?: ReactNode;
  composerOverlay?: ReactNode;
  onEditorKeyDown?: (event: KeyboardEvent) => boolean;
  onCursorContextChange?: (context: MarkdownEditorCursorContext) => void;
  editorApiRef?: MutableRefObject<MarkdownEditorApi | null>;
  onMentionFile?: () => void;
  draft: SessionDraft; onChange: (patch: Partial<SessionDraft>) => void;
  onAddFiles?: (files: File[]) => readonly DraftAttachment[] | void;
  focusRequest?: number;
  onSend: () => void; canSend: boolean; busy: boolean; submitting?: boolean; uploading?: boolean;
  onCancel: () => void; canCancel: boolean; status: string;
  permissionMode?: PermissionMode; permissionModeSource?: PermissionModeSource; globalPermissionMode?: PermissionMode; permissionPending?: boolean; onPermissionChange: (mode: PermissionMode) => void; onPermissionResetToGlobal?: () => void;
  canChangeSettings?: boolean; canChangePermission: boolean; permissionSaving: boolean;
  interactionMode?: InteractionMode;
  interactionModePending?: boolean;
  onTogglePlanMode?: () => void;
  modelId?: string;
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
  modelPending?: boolean;
  onModelChange?: (modelId: string, providerId?: string, presetEffort?: ReasoningEffort) => void;
  onReasoningEffortChange?: (effort: ReasoningEffort) => void;
  modelSaving?: boolean;
  folder?: Pick<SessionFolder, "name" | "path">;
}) {
  const { t } = useTranslation();
  const statusId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const actionsToolbarRef = useRef<HTMLDivElement>(null);
  const statusToolbarRef = useRef<HTMLDivElement>(null);
  const localEditorApiRef = useRef<MarkdownEditorApi | null>(null);
  const activeEditorApiRef = editorApiRef ?? localEditorApiRef;
  const knownInlineRefIdsRef = useRef<Set<string>>(new Set(extractAttachmentRefIds(draft.text)));
  const removedAttachmentsRef = useRef<Map<string, DraftAttachment>>(new Map());
  const dragDepth = useRef(0);
  const [dragActive, setDragActive] = useState(false);
  const [previewAttachment, setPreviewAttachment] = useState<DraftAttachment>();
  const [hoveredAttachmentId, setHoveredAttachmentId] = useState<string | null>(null);
  const hasDraftContent = Boolean(draft.text.trim() || draft.attachments.length > 0);
  const settingsEnabled = canChangeSettings ?? canChangePermission;
  const attachDisabled = !onAddFiles || Boolean(submitting || uploading);
  const mentionDisabled = Boolean(submitting || uploading);
  const hasInsertActions = Boolean(onAddFiles || onMentionFile);
  const statusText = uploading ? t("sessions:uploading") : submitting ? t("sessions:submitting") : status;
  const hasStatusRail = Boolean(folder || projectPicker || statusText);

  const orderedAttachments = useMemo(
    () => orderAttachmentsByText(draft.attachments, draft.text),
    [draft.attachments, draft.text],
  );
  const imageOrderById = useMemo(() => {
    const imageCount = orderedAttachments.filter(item => isRasterImage(item.file.type, item.file.name)).length;
    if (imageCount <= 1) return undefined;
    return buildImageOrderMap(orderedAttachments, draft.text, item => isRasterImage(item.file.type, item.file.name));
  }, [orderedAttachments, draft.text]);

  useEffect(() => {
    knownInlineRefIdsRef.current = new Set(extractAttachmentRefIds(draft.text));
    if (!draft.text && draft.attachments.length === 0) {
      removedAttachmentsRef.current.clear();
    }
  }, [draft.text, draft.attachments.length]);

  useEffect(() => {
    if (draft.attachments.length > 0) {
      rememberDraftAttachmentFiles(draft.attachments);
    }
  }, [draft.attachments]);

  const activePreviewAttachment = previewAttachment
    ? draft.attachments.find(item => item.id === previewAttachment.id)
    : undefined;
  const hasProjectPicker = Boolean(projectPicker);
  const hasFolder = Boolean(folder);
  const hasStatusText = Boolean(statusText);

  useEffect(() => {
    if (actionsToolbarRef.current) syncToolbarTabStops(actionsToolbarRef.current);
  }, [hasInsertActions, attachDisabled, mentionDisabled, interactionMode, interactionModePending, busy, hasDraftContent, canSend, canCancel, modelId, modelSaving, modelPending, permissionMode, permissionSaving, permissionPending, settingsEnabled, canChangePermission]);

  useEffect(() => {
    if (statusToolbarRef.current) syncToolbarTabStops(statusToolbarRef.current);
  }, [hasProjectPicker, hasFolder, hasStatusText]);

  function handleAddFiles(files: File[]) {
    if (!onAddFiles || attachDisabled || files.length === 0) return;
    const added = onAddFiles(files);
    if (!added?.length) return;
    const addedImages = added.filter(item => isRasterImage(item.file.type, item.file.name));
    if (addedImages.length === 0) return;
    for (const image of addedImages) {
      knownInlineRefIdsRef.current.add(image.id);
    }
    const inserted = activeEditorApiRef.current?.insertAttachmentImages(
      addedImages.map(item => ({ id: item.id, name: item.file.name })),
    );
    if (!inserted) {
      const refs = addedImages.map(item => formatAttachmentRef(item.id, item.file.name)).join(" ");
      const prefix = draft.text && !/\s$/.test(draft.text) ? " " : "";
      onChange({ text: `${draft.text}${prefix}${refs} ` });
    }
  }

  function handlePasteRichContent(payload: ParsedRichClipboard, plainText: string) {
    const apply = (filesById: ReadonlyMap<string, File>) => {
      if (payload.kind === "external-html-images") {
        if (!attachDisabled && payload.externalImages.length > 0) {
          handleAddFiles([...payload.externalImages]);
        }
        if (plainText.trim()) {
          const inserted = activeEditorApiRef.current?.insertMarkdownContent(plainText);
          if (!inserted) {
            const prefix = draft.text && !/\s$/.test(draft.text) ? " " : "";
            onChange({ text: `${draft.text}${prefix}${plainText}` });
          }
        }
        return;
      }

      const entries: Array<{ oldId?: string; file: File }> = [];
      const seenOldIds = new Set<string>();
      for (const meta of payload.attachments) {
        const file = filesById.get(meta.id);
        if (file) {
          seenOldIds.add(meta.id);
          entries.push({ oldId: meta.id, file });
        }
      }
      for (const [oldId, file] of filesById) {
        if (!seenOldIds.has(oldId)) {
          entries.push({ oldId, file });
        }
      }
      for (const file of payload.externalImages) {
        entries.push({ file });
      }

      const added = !attachDisabled && entries.length > 0
        ? (onAddFiles?.(entries.map(entry => entry.file)) ?? [])
        : [];
      const idMap = new Map<string, string>();
      const consumed = new Set<number>();
      for (const entry of entries) {
        if (!entry.oldId) continue;
        const matchIndex = added.findIndex((item, idx) => !consumed.has(idx) && item.file === entry.file);
        if (matchIndex >= 0) {
          consumed.add(matchIndex);
          const matched = added[matchIndex];
          if (matched) idMap.set(entry.oldId, matched.id);
        }
      }

      const addedImages = added.filter(item => isRasterImage(item.file.type, item.file.name));
      for (const image of addedImages) {
        knownInlineRefIdsRef.current.add(image.id);
      }

      let nextMarkdown = payload.markdown;
      if (idMap.size > 0 && hasAttachmentRefs(nextMarkdown)) {
        nextMarkdown = rewriteAttachmentRefIds(nextMarkdown, idMap);
      }

      const validNewImageIds = new Set(addedImages.map(item => item.id));
      if (hasAttachmentRefs(nextMarkdown)) {
        const metaById = new Map(payload.attachments.map(item => [item.id, item]));
        nextMarkdown = nextMarkdown.replace(
          /!\[([^\]]*)\]\(attachment:([a-zA-Z0-9-]{1,64})\)/g,
          (full, alt: string, refId: string) => {
            if (validNewImageIds.has(refId)) return full;
            const label = metaById.get(refId)?.name || alt || "image";
            return `[${label}]`;
          },
        );
      }

      const referencedNewIds = new Set(extractAttachmentRefIds(nextMarkdown));
      const unreferencedImages = addedImages.filter(item => !referencedNewIds.has(item.id));

      if (!nextMarkdown.trim()) {
        if (unreferencedImages.length > 0) {
          const inserted = activeEditorApiRef.current?.insertAttachmentImages(
            unreferencedImages.map(item => ({ id: item.id, name: item.file.name })),
          );
          if (!inserted) {
            const refs = unreferencedImages.map(item => formatAttachmentRef(item.id, item.file.name)).join(" ");
            const prefix = draft.text && !/\s$/.test(draft.text) ? " " : "";
            onChange({ text: `${draft.text}${prefix}${refs} ` });
          }
        } else if (added.length === 0 && plainText.trim()) {
          const inserted = activeEditorApiRef.current?.insertMarkdownContent(plainText);
          if (!inserted) {
            const prefix = draft.text && !/\s$/.test(draft.text) ? " " : "";
            onChange({ text: `${draft.text}${prefix}${plainText}` });
          }
        }
        return;
      }

      if (unreferencedImages.length > 0) {
        const prefixRefs = unreferencedImages.map(item => formatAttachmentRef(item.id, item.file.name)).join(" ");
        nextMarkdown = `${prefixRefs} ${nextMarkdown}`;
      }

      const inserted = activeEditorApiRef.current?.insertMarkdownContent(nextMarkdown);
      if (!inserted) {
        const prefix = draft.text && !/\s$/.test(draft.text) ? " " : "";
        onChange({ text: `${draft.text}${prefix}${nextMarkdown}` });
      }
    };

    const needsRemoteFetch = !attachDisabled
      && Boolean(onAddFiles)
      && payload.attachments.some(meta => !payload.inlineFilesById.has(meta.id) && Boolean(meta.url));
    if (needsRemoteFetch) {
      void resolveMissingClipboardFiles(payload).then(apply);
    } else {
      apply(payload.inlineFilesById);
    }
  }

  function handleEditorTextChange(nextText: string) {
    const nextRefIds = new Set(extractAttachmentRefIds(nextText));
    const previousRefIds = knownInlineRefIdsRef.current;
    knownInlineRefIdsRef.current = nextRefIds;

    const removedIds = [...previousRefIds].filter(id => !nextRefIds.has(id));
    const currentIdSet = new Set<string>();
    for (const item of draft.attachments) {
      currentIdSet.add(item.id);
      if (item.uploaded?.id) currentIdSet.add(item.uploaded.id);
    }

    const restored: DraftAttachment[] = [];
    for (const id of nextRefIds) {
      if (currentIdSet.has(id)) continue;
      const cached = removedAttachmentsRef.current.get(id);
      if (cached) {
        restored.push(cached);
        removedAttachmentsRef.current.delete(id);
        continue;
      }
      if (!attachDisabled) {
        const remembered = lookupRememberedDraftFile(id);
        if (remembered) {
          restored.push({ id, file: remembered, status: "idle" });
        }
      }
    }

    let nextAttachments: DraftAttachment[] | undefined;
    if (removedIds.length > 0) {
      const removedSet = new Set(removedIds);
      if (previewAttachment && (removedSet.has(previewAttachment.id) || Boolean(previewAttachment.uploaded && removedSet.has(previewAttachment.uploaded.id)))) {
        setPreviewAttachment(undefined);
      }
      const filtered = draft.attachments.filter(item => {
        const matched = removedSet.has(item.id) || Boolean(item.uploaded && removedSet.has(item.uploaded.id));
        if (matched) {
          removedAttachmentsRef.current.set(item.id, item);
          if (item.uploaded?.id) removedAttachmentsRef.current.set(item.uploaded.id, item);
        }
        return !matched;
      });
      if (filtered.length !== draft.attachments.length) {
        nextAttachments = filtered;
      }
    }
    if (restored.length > 0) {
      const base = nextAttachments ?? draft.attachments;
      const existing = new Set(base.map(item => item.id));
      const merged = [...base];
      for (const item of restored) {
        if (!existing.has(item.id)) {
          existing.add(item.id);
          merged.push(item);
        }
      }
      nextAttachments = merged;
    }

    if (nextAttachments) {
      onChange({ text: nextText, attachments: nextAttachments });
    } else {
      onChange({ text: nextText });
    }
  }

  function handleRemoveAttachment(id: string) {
    if (previewAttachment?.id === id) setPreviewAttachment(undefined);
    const target = draft.attachments.find(item => item.id === id);
    const idsToRemove = [id, ...(target?.uploaded?.id && target.uploaded.id !== id ? [target.uploaded.id] : [])];
    for (const refId of idsToRemove) {
      knownInlineRefIdsRef.current.delete(refId);
      removedAttachmentsRef.current.delete(refId);
    }
    const nextAttachments = draft.attachments.filter(attachment => attachment.id !== id);
    onChange({ attachments: nextAttachments });

    let removedFromEditor = false;
    for (const refId of idsToRemove) {
      if (activeEditorApiRef.current?.removeAttachmentRefs(refId)) {
        removedFromEditor = true;
      }
    }
    if (!removedFromEditor) {
      let cleanedText = draft.text;
      for (const refId of idsToRemove) {
        cleanedText = removeAttachmentRefFromMarkdown(cleanedText, refId);
      }
      if (cleanedText !== draft.text) {
        onChange({ text: cleanedText });
      }
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (selected.length > 0) handleAddFiles(selected);
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    if (attachDisabled || !hasDraggedFiles(event)) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDragActive(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (attachDisabled || !hasDraggedFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (attachDisabled || !hasDraggedFiles(event)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    if (attachDisabled || !hasDraggedFiles(event)) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDragActive(false);
    const dropped = Array.from(event.dataTransfer.files ?? []);
    if (dropped.length > 0) handleAddFiles(dropped);
  }

  return (
    <div className="@container relative z-10 w-full">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        onChange={handleFileChange}
      />
      <div className="relative w-full">
        {composerOverlay}
        <InputGroup
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={cn(
          "composer composer-surface relative rounded-2xl bg-clip-padding has-[[data-slot=input-group-control]:focus-visible]:border-ring has-[[data-slot=input-group-control]:focus-visible]:ring-0",
          interactionMode === "plan" && "border-foreground/25",
          dragActive && "border-ring bg-muted/35",
        )}
        data-plan-mode={interactionMode === "plan" ? "true" : undefined}
      >
        {dragActive && (
          <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-2xl bg-background/85 backdrop-blur-[1px]">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground shadow-xs">
              <Upload className="size-3.5 text-muted-foreground" aria-hidden="true" />
              {t("sessions:dropFiles")}
            </span>
          </div>
        )}
        {orderedAttachments.length > 0 && (
          <InputGroupAddon align="block-start" className="flex-wrap gap-2 px-3 pt-3 pb-0">
            <DraftAttachmentList
              attachments={orderedAttachments}
              imageOrderById={imageOrderById}
              hoveredAttachmentId={hoveredAttachmentId}
              disabled={Boolean(submitting || uploading)}
              onHover={setHoveredAttachmentId}
              onPreview={setPreviewAttachment}
              onRemove={handleRemoveAttachment}
            />
          </InputGroupAddon>
        )}
        <MarkdownEditor value={draft.text} onChange={handleEditorTextChange}
          onKeyDown={onEditorKeyDown}
          onCursorContextChange={onCursorContextChange}
          editorApiRef={activeEditorApiRef}
          onTogglePlanMode={settingsEnabled && onTogglePlanMode ? onTogglePlanMode : undefined}
          onPasteFiles={onAddFiles ? files => { handleAddFiles(files); } : undefined}
          onPasteRichContent={handlePasteRichContent}
          attachments={orderedAttachments}
          imageOrderById={imageOrderById}
          hoveredAttachmentId={hoveredAttachmentId}
          onHoverAttachment={setHoveredAttachmentId}
          attachmentsDisabled={Boolean(submitting || uploading)}
          onPreviewAttachment={setPreviewAttachment}
          label={t("sessions:draft")} placeholder={t(busy ? "sessions:queuePlaceholder" : interactionMode === "plan" ? "sessions:plan.placeholder" : "sessions:placeholder")}
          focusRequest={focusRequest} onSend={onSend} canSend={canSend} />
        <InputGroupAddon
          ref={actionsToolbarRef}
          align="block-end"
          role="toolbar"
          aria-label={t("sessions:composer.actionsToolbar")}
          onFocusCapture={handleToolbarFocusCapture}
          onKeyDown={handleToolbarKeyDown}
          className="min-w-0 flex-nowrap items-center justify-between gap-1.5 px-2.5 pt-1 pb-2.5"
        >
          <div className="flex min-w-0 shrink-0 items-center gap-1">
            {hasInsertActions && (
              <DropdownMenu>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <DropdownMenuTrigger asChild>
                      <InputGroupButton
                        variant="ghost"
                        size="icon-sm"
                        className="size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground @[460px]:hidden"
                        disabled={attachDisabled && mentionDisabled}
                        aria-label={t("sessions:composer.insertMenu")}
                      >
                        <Plus className="size-icon" aria-hidden="true" />
                      </InputGroupButton>
                    </DropdownMenuTrigger>
                  </TooltipTrigger>
                  <TooltipContent>{t("sessions:composer.insertMenu")}</TooltipContent>
                </Tooltip>
                <DropdownMenuContent side="top" align="start" sideOffset={8} collisionPadding={12} className="w-48">
                  {onAddFiles && (
                    <DropdownMenuItem disabled={attachDisabled} onSelect={() => fileInputRef.current?.click()}>
                      <Paperclip className="size-icon shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span>{t("sessions:addAttachment")}</span>
                    </DropdownMenuItem>
                  )}
                  {onMentionFile && (
                    <DropdownMenuItem disabled={mentionDisabled} onSelect={onMentionFile}>
                      <AtSign className="size-icon shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span>{t("sessions:mention.triggerLabel")}</span>
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {onAddFiles && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <InputGroupButton
                    variant="ghost"
                    size="icon-sm"
                    className="hidden size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground @[460px]:inline-flex"
                    disabled={attachDisabled}
                    aria-label={t("sessions:addAttachment")}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Paperclip className="size-icon" aria-hidden="true" />
                  </InputGroupButton>
                </TooltipTrigger>
                <TooltipContent>{t("sessions:addAttachment")}</TooltipContent>
              </Tooltip>
            )}
            {onMentionFile && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <InputGroupButton
                    variant="ghost"
                    size="icon-sm"
                    className="hidden size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground @[460px]:inline-flex"
                    disabled={mentionDisabled}
                    aria-label={t("sessions:mention.triggerLabel")}
                    onClick={onMentionFile}
                  >
                    <AtSign className="size-icon" aria-hidden="true" />
                  </InputGroupButton>
                </TooltipTrigger>
                <TooltipContent>{t("sessions:mention.triggerTooltip")}</TooltipContent>
              </Tooltip>
            )}
            {onTogglePlanMode && interactionMode === "plan" && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <InputGroupButton
                    size="sm"
                    disabled={!settingsEnabled}
                    aria-pressed="true"
                    aria-label={t(interactionModePending || busy ? "sessions:plan.toggleToBuildNextTurn" : "sessions:plan.toggleToBuild")}
                    onClick={onTogglePlanMode}
                    className="h-7.5 shrink-0 gap-1.5 rounded-full border border-border bg-accent px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent/80"
                  >
                    <Compass className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span>{t("sessions:plan.planLabel")}</span>
                    {interactionModePending && (
                      <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
                    )}
                    <X className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </InputGroupButton>
                </TooltipTrigger>
                <TooltipContent>{t(interactionModePending || busy ? "sessions:plan.toggleToBuildNextTurn" : "sessions:plan.toggleToBuild")}</TooltipContent>
              </Tooltip>
            )}
          </div>
          <div className="ms-auto flex min-w-0 items-center justify-end gap-1.5">
            {onModelChange && onReasoningEffortChange && (
              <SessionModelPicker
                modelId={modelId}
                providerId={providerId}
                reasoningEffort={reasoningEffort}
                disabled={!settingsEnabled}
                saving={modelSaving}
                busy={busy || Boolean(submitting)}
                pending={modelPending}
                onSelectModel={onModelChange}
                onSelectEffort={onReasoningEffortChange}
                permissionMode={permissionMode}
                permissionModeSource={permissionModeSource}
                globalPermissionMode={globalPermissionMode}
                permissionDisabled={!canChangePermission}
                permissionPending={permissionPending}
                onPermissionChange={onPermissionChange}
                onPermissionResetToGlobal={onPermissionResetToGlobal}
                permissionSaving={permissionSaving}
              />
            )}
            {busy && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <InputGroupButton variant={hasDraftContent ? "ghost" : "default"} size="icon-sm" className="size-8 shrink-0 rounded-full" disabled={!canCancel} aria-label={t("sessions:stop")} onClick={onCancel}>
                    <Square className="size-3.5 fill-current" aria-hidden="true" />
                  </InputGroupButton>
                </TooltipTrigger>
                <TooltipContent>{t("sessions:stop")}</TooltipContent>
              </Tooltip>
            )}
            {(!busy || hasDraftContent) && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <InputGroupButton variant="default" size="icon-sm"
                    className="size-8 shrink-0 rounded-full disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100"
                    disabled={!canSend}
                    aria-label={t(busy ? "sessions:enqueue" : "sessions:send")} onClick={onSend}>
                    <AnimatedIconSwap
                      activeKey={submitting || uploading ? "busy" : "send"}
                      items={[
                        { key: "busy", node: <LoaderCircle className="size-icon motion-safe:animate-spin" /> },
                        { key: "send", node: <ArrowUp className="size-icon" /> },
                      ]}
                    />
                  </InputGroupButton>
                </TooltipTrigger>
                <TooltipContent>{t(busy ? "sessions:enqueue" : "sessions:send")}</TooltipContent>
              </Tooltip>
            )}
          </div>
        </InputGroupAddon>
        </InputGroup>
      </div>
      {hasStatusRail && (
        <div
          ref={statusToolbarRef}
          role="toolbar"
          aria-label={t("sessions:composer.statusToolbar")}
          onFocusCapture={handleToolbarFocusCapture}
          onKeyDown={handleToolbarKeyDown}
          className="composer-context composer-status-rail mt-1.5 flex min-h-7 min-w-0 flex-nowrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {(folder || projectPicker) && (
              projectPicker ?? (folder && (
                <span className="inline-flex h-7 min-w-0 max-w-44 items-center gap-1.5 rounded-full border border-border/75 bg-background px-2.5 text-foreground dark:bg-card" title={folder.path}>
                  <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate font-medium">{folder.name}</span>
                </span>
              ))
            )}
          </div>
          <div className="ms-auto flex min-w-0 shrink-0 items-center gap-1.5">
            <span id={statusId} role="status" className="min-w-0 max-w-40 truncate px-1 text-xs font-normal text-muted-foreground empty:hidden">
              {statusText}
            </span>
          </div>
        </div>
      )}
      <DraftImagePreviewDialog
        attachment={activePreviewAttachment}
        onOpenChange={open => { if (!open) setPreviewAttachment(undefined); }}
      />
    </div>
  );
}
