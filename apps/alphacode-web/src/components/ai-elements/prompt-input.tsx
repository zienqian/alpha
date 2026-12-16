import { useTranslation } from "@/i18n/react";
import { useId, useRef, useState, type ChangeEvent, type DragEvent, type MutableRefObject, type ReactNode } from "react";
import { ArrowUp, AtSign, Compass, Folder, LaptopMinimal, LoaderCircle, Paperclip, Square, Upload, X } from "lucide-react";
import { AnimatedIconSwap } from "@/components/ui/animated-tool-icon";
import { InputGroup, InputGroupAddon, InputGroupButton } from "@/components/ui/input-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { SessionDraft } from "@/features/sessions/use-session-workspace";
import type { SessionFolder } from "@/features/sessions/types";
import type { ContextUsage, InteractionMode, PermissionMode, ReasoningEffort, SessionUsage } from "@/features/sessions/api";
import { SessionPermissions } from "@/features/sessions/session-permissions";
import { SessionModelPicker } from "@/features/sessions/session-model-picker";
import { ContextUsageIndicator } from "@/features/sessions/context-usage";
import { MarkdownEditor, type MarkdownEditorApi, type MarkdownEditorCursorContext } from "@/components/ai-elements/markdown-editor";
import { DraftAttachmentList } from "@/components/ai-elements/attachment-list";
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
  onAddFiles?: (files: File[]) => void;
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
  const dragDepth = useRef(0);
  const [dragActive, setDragActive] = useState(false);
  const hasDraftContent = Boolean(draft.text.trim() || draft.attachments.length > 0);
  const attachDisabled = !onAddFiles || Boolean(submitting || uploading);

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (selected.length > 0) onAddFiles?.(selected);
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
    if (dropped.length > 0) onAddFiles?.(dropped);
  }

  return (
    <div className="relative z-10 w-full">
      {(folder || projectPicker) && <div className="composer-context mb-2.5 flex min-w-0 flex-wrap items-center gap-2 px-0.5 text-xs text-muted-foreground">
        {projectPicker ?? (folder && <span className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-border bg-background px-2.5 py-1 text-foreground dark:bg-card" title={folder.path}>
          <Folder className="size-icon shrink-0 text-muted-foreground" aria-hidden="true" /><span className="truncate font-medium">{folder.name}</span>
        </span>)}
        <span className="inline-flex shrink-0 items-center gap-1.5 px-1 text-muted-foreground"><LaptopMinimal className="size-icon" aria-hidden="true" />{t("workspace:computer")}</span>
      </div>}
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
        {draft.attachments.length > 0 && (
          <InputGroupAddon align="block-start" className="flex-wrap gap-1.5 px-3 pt-3 pb-0">
            <DraftAttachmentList
              attachments={draft.attachments}
              disabled={Boolean(submitting || uploading)}
              onRemove={id => onChange({ attachments: draft.attachments.filter(attachment => attachment.id !== id) })}
            />
          </InputGroupAddon>
        )}
        <MarkdownEditor value={draft.text} onChange={text => onChange({ text })}
          onKeyDown={onEditorKeyDown}
          onCursorContextChange={onCursorContextChange}
          editorApiRef={editorApiRef}
          onTogglePlanMode={canChangePermission && onTogglePlanMode ? onTogglePlanMode : undefined}
          onPasteFiles={onAddFiles ? files => { if (!attachDisabled) onAddFiles(files); } : undefined}
          label={t("sessions:draft")} placeholder={t(busy ? "sessions:queuePlaceholder" : interactionMode === "plan" ? "sessions:plan.placeholder" : "sessions:placeholder")}
          focusRequest={focusRequest} onSend={onSend} canSend={canSend} />
        <InputGroupAddon align="block-end" className="min-w-0 flex-wrap gap-1.5 px-2.5 pt-1 pb-2.5">
          {onAddFiles && (
            <Tooltip>
              <TooltipTrigger asChild>
                <InputGroupButton
                  variant="ghost"
                  size="icon-sm"
                  className="size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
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
                  className="size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
                  disabled={Boolean(submitting || uploading)}
                  aria-label={t("sessions:mention.triggerLabel")}
                  onClick={onMentionFile}
                >
                  <AtSign className="size-icon" aria-hidden="true" />
                </InputGroupButton>
              </TooltipTrigger>
              <TooltipContent>{t("sessions:mention.triggerTooltip")}</TooltipContent>
            </Tooltip>
          )}
          <SessionPermissions mode={permissionMode} onChange={onPermissionChange} disabled={!canChangePermission}
            saving={permissionSaving} busy={busy || Boolean(submitting)} />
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
          <div className="ms-auto flex min-w-0 items-center gap-1.5">
            <span id={statusId} role="status" className="min-w-0 truncate px-1 text-xs font-normal text-muted-foreground empty:px-0">
              {uploading ? t("sessions:uploading") : submitting ? t("sessions:submitting") : status}
            </span>
            {showContextUsage && <ContextUsageIndicator usage={contextUsage} sessionUsage={sessionUsage} onCompact={onCompact} canCompact={canCompact} />}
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
    </div>
  );
}
