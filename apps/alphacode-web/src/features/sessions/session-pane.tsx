import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "@/i18n/react";
import { PromptInput } from "@/components/ai-elements/prompt-input";
import type { MarkdownEditorApi, MarkdownEditorCursorContext } from "@/components/ai-elements/markdown-editor";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { sessionErrorMessage, worktreeErrorMessage } from "./api";
import { SessionApproval } from "./session-approval";
import { SessionPlanBar } from "./session-plan";
import { SessionQueue } from "./session-queue";
import { SessionRetry } from "./session-retry";
import { SlashCommandPalette, useSlashCommandPalette, type SlashPaletteAction } from "./slash-command-palette";
import {
  FileMentionPalette,
  formatMentionInsertion,
  useFileMentionPalette,
  type FileMentionQueryMatch,
} from "./file-mention-palette";
import type { WorkspaceFileEntry, WorkspaceFileScope } from "./file-mention-api";
import type { SessionWorkspace } from "./use-session-workspace";
import { presentNotice } from "@/i18n/presentation";
import { cn } from "@/lib/utils";
import { ProjectPicker } from "./project-picker";
const SessionContent = lazy(() => import("./session-content").then(module => ({ default: module.SessionContent })));

function HistoryColumn({ className, ...props }: ComponentProps<"div">) {
  // Reserve the same native scrollbar gutter as the message viewport.
  return <div className="shrink-0 overflow-y-hidden scrollbar-gutter-stable">
    <div className={cn("mx-auto w-full max-w-[744px] px-3 sm:px-8", className)} {...props} />
  </div>;
}

export function HistoryLoading() {
  const { t } = useTranslation();
  return <HistoryColumn role="status" aria-label={t("sessions:loadingHistory")} className="space-y-4 py-8">
    <Skeleton className="ms-auto h-12 w-2/3 rounded-2xl" />
    <Skeleton className="mt-8 h-4 w-24 rounded-md" />
    <Skeleton className="h-4 w-full rounded-md" />
    <Skeleton className="h-4 w-4/5 rounded-md" />
  </HistoryColumn>;
}

export function SessionPane({ workspace, contentId = "session-content" }: { workspace: SessionWorkspace; contentId?: string }) {
  const { t } = useTranslation();
  const { selectedFolder, selectedSession, selectedSessionId, draft } = workspace;
  const [worktreeSlashError, setWorktreeSlashError] = useState<string>();
  const editorApiRef = useRef<MarkdownEditorApi | null>(null);
  const [cursorContext, setCursorContext] = useState<MarkdownEditorCursorContext>({ textBeforeCursor: "", inCode: false });
  useEffect(() => {
    setWorktreeSlashError(undefined);
    setCursorContext({ textBeforeCursor: "", inCode: false });
  }, [selectedSessionId]);
  const isWelcome = workspace.isWelcome;
  const view = workspace.history.data;
  const connectionLabel = workspace.connected ? t("sessions:connected") : workspace.history.connection === "error" ? t("sessions:connectionFailed") : workspace.history.connection === "reconnecting" ? t("sessions:reconnecting") : t("sessions:connecting");
  const navigate = useNavigate();
  const skillsProjectId = view?.session.projectId ?? (selectedFolder?.path ? selectedFolder.id : undefined);
  const canSendCommand = !workspace.actions.pending && !workspace.actions.controlling && !workspace.submitting
    && (workspace.isLocal ? true : workspace.connected && Boolean(view?.state.canSend) && !view?.state.closing && !view?.state.settingsSaving);

  const handleSlashAction = useCallback((action: SlashPaletteAction) => {
    switch (action.kind) {
      case "plan":
        workspace.updateDraft({ text: "" });
        workspace.changeInteractionMode("plan");
        workspace.focusComposer();
        break;
      case "build":
        workspace.updateDraft({ text: "" });
        workspace.changeInteractionMode("default");
        workspace.focusComposer();
        break;
      case "diff":
        workspace.updateDraft({ text: "" });
        workspace.setDiffSheetOpen(true);
        break;
      case "review":
        workspace.updateDraft({ text: "" });
        void workspace.send(t("sessions:git.reviewPrompt"));
        break;
      case "init":
        workspace.updateDraft({ text: "" });
        void workspace.send(t("sessions:git.initPrompt"));
        break;
      case "compact":
        workspace.updateDraft({ text: "" });
        void workspace.send("/compact");
        break;
      case "memory":
        workspace.updateDraft({ text: "" });
        void workspace.send("/memory");
        break;
      case "hooks":
        workspace.updateDraft({ text: "" });
        void workspace.send("/hooks");
        break;
      case "instructions":
        workspace.updateDraft({ text: "" });
        void workspace.send("/instructions");
        break;
      case "mcp":
        workspace.updateDraft({ text: "" });
        void workspace.send("/mcp");
        break;
      case "cost":
        workspace.updateDraft({ text: "" });
        void workspace.send("/cost");
        break;
      case "permissions":
        workspace.updateDraft({ text: "" });
        void workspace.send("/permissions");
        break;
      case "new":
        workspace.updateDraft({ text: "" });
        workspace.newSession(selectedFolder?.id);
        break;
      case "worktree":
        workspace.updateDraft({ text: "" });
        void workspace.newWorktreeSession(selectedFolder?.id).catch(error => {
          workspace.updateDraft({ text: "" });
          setWorktreeSlashError(worktreeErrorMessage(t, error));
        });
        break;
      case "fork":
        if (!workspace.isLocal) {
          workspace.updateDraft({ text: "" });
          void workspace.forkSession(selectedSessionId);
        }
        break;
      case "export":
        if (!workspace.isLocal) {
          workspace.updateDraft({ text: "" });
          workspace.setExportSessionId(selectedSessionId);
        }
        break;
      case "insert":
        workspace.updateDraft({ text: action.text });
        workspace.focusComposer();
        break;
      case "navigate":
        workspace.updateDraft({ text: "" });
        void navigate(action.path);
        break;
    }
  }, [workspace, selectedFolder?.id, selectedSessionId, navigate, t]);

  const handleReplaceDraft = useCallback((text: string) => {
    workspace.updateDraft({ text });
    workspace.focusComposer();
  }, [workspace]);

  const slashPalette = useSlashCommandPalette({
    draftText: draft.text,
    projectId: skillsProjectId,
    isLocal: workspace.isLocal,
    busy: workspace.busy,
    canSendCommand,
    canChangePermission: workspace.canChangePermission,
    interactionMode: workspace.interactionMode,
    onExecute: handleSlashAction,
    onReplaceDraft: handleReplaceDraft,
  });

  const workspaceFileScope = useMemo<WorkspaceFileScope | undefined>(() => {
    if (!workspace.isLocal && selectedSessionId) {
      return { kind: "session", id: selectedSessionId };
    }
    if (selectedFolder?.path) {
      return { kind: "project", id: selectedFolder.id };
    }
    return undefined;
  }, [workspace.isLocal, selectedSessionId, selectedFolder?.id, selectedFolder?.path]);

  const effectiveTextBeforeCursor = draft.text ? cursorContext.textBeforeCursor : "";

  const handleSelectMentionFile = useCallback((entry: WorkspaceFileEntry, match: FileMentionQueryMatch) => {
    const insertion = formatMentionInsertion(entry.path);
    if (editorApiRef.current?.replaceTextBeforeCursor(match.replaceLength, insertion)) {
      return;
    }
    const nextText = draft.text.endsWith(match.token)
      ? `${draft.text.slice(0, draft.text.length - match.replaceLength)}${insertion}`
      : `${draft.text}${insertion}`;
    workspace.updateDraft({ text: nextText });
    workspace.focusComposer();
  }, [draft.text, workspace]);

  const fileMentionPalette = useFileMentionPalette({
    scope: workspaceFileScope,
    textBeforeCursor: effectiveTextBeforeCursor,
    inCode: cursorContext.inCode,
    suppressed: slashPalette.open,
    onSelectFile: handleSelectMentionFile,
  });

  const handleEditorKeyDown = useCallback((event: KeyboardEvent): boolean => (
    slashPalette.handleKeyDown(event) || fileMentionPalette.handleKeyDown(event)
  ), [slashPalette, fileMentionPalette]);

  const handleMentionFileTrigger = useCallback(() => {
    if (editorApiRef.current?.insertMentionTrigger()) return;
    const prefix = draft.text && !/[\s([{"']$/.test(draft.text) ? " @" : "@";
    workspace.updateDraft({ text: `${draft.text}${prefix}` });
    workspace.focusComposer();
  }, [draft.text, workspace]);
  const composer = <>
    {workspace.busy && view?.state.modelActivity?.retry && <SessionRetry retry={view.state.modelActivity.retry}
      disabled={!workspace.connected || workspace.actions.controlling || !view.requestId || view.state.phase === "stopping"}
      onCancel={workspace.actions.cancel} />}
    {(workspace.actionError || worktreeSlashError) && <div role="alert" className="mb-3 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-status-danger-border bg-status-danger-bg px-3.5 py-2.5 text-xs leading-[1.5] text-status-danger">
      <p className="min-w-0 flex-1">{workspace.actionError ?? worktreeSlashError}</p>
      {workspace.actions.pending?.status === "uncertain" && <Button size="sm" variant="outline" disabled={!workspace.connected} onClick={workspace.actions.retry}>{t("sessions:retrySend")}</Button>}
    </div>}
    {view?.state.approval && <SessionApproval approval={view.state.approval}
      disabled={!workspace.connected || workspace.actions.controlling || !view.approvalId} onAnswer={workspace.actions.approve}
      onAllowAuto={workspace.permissionMode === "ask" ? workspace.approveWithAuto : undefined} />}
    <SessionPlanBar key={`plan-${selectedSessionId}`} plan={view?.state.plan} busy={workspace.busy} />
    <SessionQueue key={selectedSessionId} requests={view?.state.queuedRequests} disabled={!workspace.connected || workspace.actions.controlling}
      canSteer={Boolean(view?.state.canSteer)} onRemove={workspace.actions.cancelQueued} onEdit={workspace.actions.editQueued}
      onMove={workspace.actions.moveQueued} onSteer={workspace.actions.steerQueued} />
    <PromptInput key={`composer-${selectedSessionId}`} draft={draft} onChange={workspace.updateDraft} onAddFiles={workspace.addFiles} focusRequest={workspace.focusRequest}
      folder={isWelcome ? selectedFolder : undefined}
      onEditorKeyDown={handleEditorKeyDown}
      onCursorContextChange={setCursorContext}
      editorApiRef={editorApiRef}
      onMentionFile={workspaceFileScope ? handleMentionFileTrigger : undefined}
      composerOverlay={
        <>
          <SlashCommandPalette
            open={slashPalette.open}
            items={slashPalette.items}
            activeIndex={slashPalette.activeIndex}
            loadingSkills={slashPalette.loadingSkills}
            untrustedSkillCount={slashPalette.untrustedSkillCount}
            onDismiss={slashPalette.dismiss}
            onManageSkills={() => handleSlashAction({ kind: "navigate", path: "/skills" })}
            onHover={slashPalette.setActiveIndex}
            onSelect={slashPalette.selectItem}
          />
          <FileMentionPalette
            open={fileMentionPalette.open}
            query={fileMentionPalette.query}
            files={fileMentionPalette.files}
            totalIndexed={fileMentionPalette.totalIndexed}
            loading={fileMentionPalette.loading}
            fetching={fileMentionPalette.fetching}
            error={fileMentionPalette.error}
            activeIndex={fileMentionPalette.activeIndex}
            onDismiss={fileMentionPalette.dismiss}
            onHover={fileMentionPalette.setActiveIndex}
            onSelect={fileMentionPalette.selectFile}
          />
        </>
      }
      projectPicker={isWelcome && (selectedFolder || (!workspace.projects.isPending && !workspace.index.isPending)) ? <ProjectPicker folders={workspace.folders.filter(folder => folder.path)} selectedId={selectedFolder?.path ? selectedFolder.id : undefined} onSelect={workspace.selectProject}
        onCreate={() => workspace.setProjectDialogOpen(true)} disabled={Boolean(workspace.submitting)} /> : undefined}
      showContextUsage={Boolean(view?.state.messages.length)}
      contextUsage={view?.state.contextUsage ?? (selectedSession?.local ? selectedFolder?.defaultContext : undefined)}
      sessionUsage={view?.state.sessionUsage}
      canCompact={!workspace.isLocal && !workspace.busy && canSendCommand && Boolean(view?.state.messages.length)}
      onCompact={() => void workspace.send("/compact")}
      interactionMode={workspace.interactionMode} onTogglePlanMode={workspace.togglePlanMode}
      permissionMode={workspace.permissionMode} onPermissionChange={workspace.changePermission}
      canChangePermission={workspace.canChangePermission} permissionSaving={workspace.actions.permissionSaving || Boolean(view?.state.settingsSaving)}
      modelId={workspace.modelId} providerId={workspace.providerId} reasoningEffort={workspace.reasoningEffort}
      onModelChange={workspace.changeModel} onReasoningEffortChange={workspace.changeReasoningEffort}
      modelSaving={workspace.actions.modelSaving || Boolean(view?.state.settingsSaving)}
      onSend={() => void workspace.send()} canSend={workspace.canSend} busy={workspace.busy} submitting={workspace.submitting} uploading={workspace.uploading}
      onCancel={workspace.actions.cancel} canCancel={workspace.connected && !workspace.actions.controlling && Boolean(view?.requestId) && view?.state.phase !== "stopping"}
      status={isWelcome ? "" : !workspace.connected ? connectionLabel : workspace.busy && view?.state.phase === "stopping" ? t("sessions:stopping") : ""} />
  </>;

  return <>
  {isWelcome ? (
    <section id={contentId} tabIndex={-1} aria-labelledby={`${contentId}-welcome`} className="welcome-stage min-h-0 flex-1 overflow-y-auto px-5 outline-none sm:px-8">
      <div className="task-entry mx-auto w-full max-w-[680px]">
        <div className="stage-enter mb-6 flex flex-col items-start gap-3.5">
          <span className="flex size-10 items-center justify-center rounded-xl border border-border/80 bg-background shadow-[0_1px_2px_oklch(0_0_0/0.03)] dark:bg-card" aria-hidden="true">
            <img src="/icons/alphacode-64.png" srcSet="/icons/alphacode-32.png 1x, /icons/alphacode-64.png 2x, /icons/alphacode-128.png 4x" width={26} height={26} className="size-6.5 shrink-0" alt="" aria-hidden="true" draggable={false} />
          </span>
          <h1 id={`${contentId}-welcome`} className="text-[1.625rem] leading-[1.2] font-semibold tracking-[-0.025em] text-balance text-foreground">{t("workspace:welcome")}</h1>
        </div>
        <div className="stage-enter stage-delay-1">
          {composer}
        </div>
      </div>
    </section>
  ) : (
    <>
      <div id={contentId} key={selectedSessionId} tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
        {workspace.history.isError && <HistoryColumn role="alert" className="pt-4">
          <div className="space-y-2.5 rounded-xl border border-status-danger-border bg-status-danger-bg px-4 py-3 text-xs leading-[1.5]">
            <p className="text-status-danger">{sessionErrorMessage(t, workspace.history.error, "history")}</p>
            <Button variant="outline" size="sm" disabled={workspace.history.isFetching} onClick={() => void workspace.history.refetch()}>{t("sessions:retryHistory")}</Button>
          </div>
        </HistoryColumn>}
        {workspace.history.data?.state.error && <HistoryColumn role="status" className="py-2 text-xs leading-[1.5] text-status-danger">{presentNotice(t, workspace.history.data.state.notice, workspace.history.data.state.error)}</HistoryColumn>}
        {workspace.history.isPending ? <HistoryLoading /> : selectedSession?.historyLoaded && (
          <Suspense fallback={<HistoryLoading />}><SessionContent session={selectedSession} busy={workspace.busy} phase={view?.state.phase} connected={workspace.connected} modelActivity={view?.state.modelActivity}
            canMutateHistory={workspace.canChangePermission}
            onForkAtMessage={!selectedSession.local ? (messageId, turnIndex) => workspace.forkSession(selectedSession.id, { upToUserMessageId: messageId, turnCount: turnIndex }) : undefined}
            onLoadRewindPreview={!selectedSession.local ? (messageId, turnIndex, signal) => workspace.loadSessionCheckpoints(selectedSession.id, { beforeUserMessageId: messageId, turnIndex }, signal) : undefined}
            onRewindAtMessage={!selectedSession.local ? (messageId, turnIndex, mode) => workspace.rewindSession(selectedSession.id, { beforeUserMessageId: messageId, turnIndex, mode }) : undefined} /></Suspense>
        )}
      </div>
      <HistoryColumn className="pt-2.5 pb-5">{composer}</HistoryColumn>
    </>
  )}
  </>;
}
