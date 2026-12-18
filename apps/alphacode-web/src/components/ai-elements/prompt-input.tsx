import { useTranslation } from "@/i18n/react";
import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type MutableRefObject, type ReactNode } from "react";
import { ArrowUp, AtSign, Compass, Folder, LaptopMinimal, LoaderCircle, Paperclip, Plus, Square, Upload, X } from "lucide-react";
import { AnimatedIconSwap } from "@/components/ui/animated-tool-icon";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { InputGroup, InputGroupAddon, InputGroupButton } from "@/components/ui/input-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { DraftAttachment, SessionDraft } from "@/features/sessions/use-session-workspace";
import type { SessionFolder } from "@/features/sessions/types";
import type { ContextUsage, InteractionMode, PermissionMode, ReasoningEffort, SessionUsage } from "@/features/sessions/api";
import { SessionPermissions } from "@/features/sessions/session-permissions";
import { SessionModelPicker } from "@/features/sessions/session-model-picker";
import { ContextUsageIndicator } from "@/features/sessions/context-usage";
import { MarkdownEditor, type MarkdownEditorApi, type MarkdownEditorCursorContext } from "@/components/ai-elements/markdown-editor";
import { DraftAttachmentList, DraftImagePreviewDialog, isRasterImage } from "@/components/ai-elements/attachment-list";
import {
  buildImageOrderMap,
  extractAttachmentRefIds,
  formatAttachmentRef,
  orderAttachmentsByText,
  removeAttachmentRefFromMarkdown,
} from "@/lib/attachment-refs";
import { handleToolbarFocusCapture, handleToolbarKeyDown, syncToolbarTabStops } from "@/lib/toolbar-navigation";
import { cn } from "@/lib/utils";

function hasDraggedFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

// https://ui.shadcn.com/docs/ai-elements/radix/prompt-input
// Server owns accepted conversation state; InputGroup + Attachment compose the prompt field.
export function PromptInput({ draft, onChange, onAddFiles, focusRequest = 0, onSend, canSend, busy, submitting, uploading, onCancel, canCancel, status,
  permissionMode, onPermissionChange, canChangePermission, permissionSaving,
  interactionMode = "default", onTogglePlanMode,
  modelId, providerId, reasoningEffort, onModelChange, onReasoningEffortChange, modelSaving = false,
  folder, projectPicker, composerOverlay, onEditorKeyDown, onCursorContextChange, editorApiRef, onMentionFile, contextUsage, sessionUsage, showContextUsage = false, onCompact, canCompact = false }: {
  projectPicker?: ReactNode;
  composerOverlay?: ReactNode;
  onEditorKeyDown?: (event: KeyboardEvent) => boolean;
  onCursorContextChange?: (context: MarkdownEditorCursorContext) => void;
  editorApiRef?: MutableRefObject<MarkdownEditorApi | null>;
  onMentionFile?: () => void;
  contextUsage?: ContextUsage;
  sessionUsage?: SessionUsage;
  showContextUsage?: boolean;
  onCompact?: () => void;
  canCompact?: boolean;
  draft: SessionDraft; onChange: (patch: Partial<SessionDraft>) => void;
  onAddFiles?: (files: File[]) => readonly DraftAttachment[] | void;
  focusRequest?: number;
  onSend: () => void; canSend: boolean; busy: boolean; submitting?: boolean; uploading?: boolean;
  onCancel: () => void; canCancel: boolean; status: string;
  permissionMode?: PermissionMode; onPermissionChange: (mode: PermissionMode) => void;
  canChangePermission: boolean; permissionSaving: boolean;
  interactionMode?: InteractionMode;
  onTogglePlanMode?: () => void;
  modelId?: string;
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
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
  const hasDraftContent = Boolean(draft.text.trim() || draft.attachments.length > 0);
  const attachDisabled = !onAddFiles || Boolean(submitting || uploading);
  const mentionDisabled = Boolean(submitting || uploading);
  const hasInsertActions = Boolean(onAddFiles || onMentionFile);
  const statusText = uploading ? t("sessions:uploading") : submitting ? t("sessions:submitting") : status;

  const orderedAttachments = useMemo(
    () => orderAttachmentsByText(draft.attachments, draft.text),
    [draft.attachments, draft.text],
  );
  const imageOrderById = useMemo(
    () => buildImageOrderMap(orderedAttachments, draft.text, item => isRasterImage(item.file.type, item.file.name)),
    [orderedAttachments, draft.text],
  );

  useEffect(() => {
    knownInlineRefIdsRef.current = new Set(extractAttachmentRefIds(draft.text));
    if (!draft.text && draft.attachments.length === 0) {
      removedAttachmentsRef.current.clear();
    }
  }, [draft.text, draft.attachments.length]);

  useEffect(() => {
    if (previewAttachment && !draft.attachments.some(item => item.id === previewAttachment.id)) {
      setPreviewAttachment(undefined);
    }
  }, [draft.attachments, previewAttachment]);

  useEffect(() => {
    if (actionsToolbarRef.current) syncToolbarTabStops(actionsToolbarRef.current);
  }, [hasInsertActions, attachDisabled, mentionDisabled, interactionMode, busy, hasDraftContent, canSend, canCancel, modelId, modelSaving, canChangePermission]);

  useEffect(() => {
    if (statusToolbarRef.current) syncToolbarTabStops(statusToolbarRef.current);
  }, [Boolean(projectPicker), permissionMode, canChangePermission, permissionSaving, showContextUsage]);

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
      }
    }

    let nextAttachments: DraftAttachment[] | undefined;
    if (removedIds.length > 0) {
      const removedSet = new Set(removedIds);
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
          <InputGroupAddon align="block-start" className="flex-wrap gap-1.5 px-3 pt-3 pb-0">
            <DraftAttachmentList
              attachments={orderedAttachments}
              imageOrderById={imageOrderById}
              disabled={Boolean(submitting || uploading)}
              onPreview={setPreviewAttachment}
              onRemove={handleRemoveAttachment}
            />
          </InputGroupAddon>
        )}
        <MarkdownEditor value={draft.text} onChange={handleEditorTextChange}
          onKeyDown={onEditorKeyDown}
          onCursorContextChange={onCursorContextChange}
          editorApiRef={activeEditorApiRef}
          onTogglePlanMode={canChangePermission && onTogglePlanMode ? onTogglePlanMode : undefined}
          onPasteFiles={onAddFiles ? files => { handleAddFiles(files); } : undefined}
          attachments={orderedAttachments}
          imageOrderById={imageOrderById}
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
                    disabled={!canChangePermission}
                    aria-pressed="true"
                    aria-label={t("sessions:plan.toggleToBuild")}
                    onClick={onTogglePlanMode}
                    className="h-7.5 shrink-0 gap-1.5 rounded-full border border-border bg-accent px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent/80"
                  >
                    <Compass className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span>{t("sessions:plan.planLabel")}</span>
                    <X className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </InputGroupButton>
                </TooltipTrigger>
                <TooltipContent>{t("sessions:plan.toggleToBuild")}</TooltipContent>
              </Tooltip>
            )}
          </div>
          <div className="ms-auto flex min-w-0 items-center justify-end gap-1.5">
            {onModelChange && onReasoningEffortChange && (
              <SessionModelPicker
                modelId={modelId}
                providerId={providerId}
                reasoningEffort={reasoningEffort}
                disabled={!canChangePermission}
                saving={modelSaving}
                busy={busy || Boolean(submitting)}
                onSelectModel={onModelChange}
                onSelectEffort={onReasoningEffortChange}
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
            <>
              {projectPicker ?? (folder && (
                <span className="inline-flex h-7 min-w-0 max-w-44 items-center gap-1.5 rounded-full border border-border/75 bg-background px-2.5 text-foreground dark:bg-card" title={folder.path}>
                  <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate font-medium">{folder.name}</span>
                </span>
              ))}
              <span className="hidden shrink-0 items-center gap-1.5 px-1 text-muted-foreground @[520px]:inline-flex">
                <LaptopMinimal className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{t("workspace:computer")}</span>
              </span>
            </>
          )}
          <SessionPermissions mode={permissionMode} onChange={onPermissionChange} disabled={!canChangePermission}
            saving={permissionSaving} busy={busy || Boolean(submitting)} />
        </div>
        <div className="ms-auto flex min-w-0 shrink-0 items-center gap-1.5">
          <span id={statusId} role="status" className="min-w-0 max-w-40 truncate px-1 text-xs font-normal text-muted-foreground empty:hidden">
            {statusText}
          </span>
          {showContextUsage && <ContextUsageIndicator usage={contextUsage} sessionUsage={sessionUsage} onCompact={onCompact} canCompact={canCompact} />}
        </div>
      </div>
      <DraftImagePreviewDialog
        attachment={previewAttachment}
        orderIndex={previewAttachment ? imageOrderById.get(previewAttachment.id) : undefined}
        onOpenChange={open => { if (!open) setPreviewAttachment(undefined); }}
      />
    </div>
  );
}
