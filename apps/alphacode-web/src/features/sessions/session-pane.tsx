import { lazy, Suspense, useCallback, useMemo, useRef, useState, type ComponentProps } from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "@/i18n/react";
import { PromptInput } from "@/components/ai-elements/prompt-input";
import type { MarkdownEditorApi, MarkdownEditorCursorContext } from "@/components/ai-elements/markdown-editor";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { ErrorBoundary } from "@/components/error-boundary";
import { SessionApiError, sessionErrorMessage, worktreeErrorMessage } from "./api";

import { SessionInlineAlert } from "./session-inline-alert";
import { SessionQueue } from "./session-queue";
import { SlashCommandPalette, useSlashCommandPalette, type SlashPaletteAction } from "./slash-command-palette";
import {
  FileMentionPalette,
  formatMentionInsertion,
  useFileMentionPalette,
  type FileMentionQueryMatch,
} from "./file-mention-palette";
import type { WorkspaceFileEntry, WorkspaceFileScope } from "./file-mention-api";
import type { SessionWorkspace } from "./use-session-workspace";

import { cn } from "@/lib/utils";
import { Folder } from "lucide-react";
import { ProjectPicker } from "./project-picker";
const WELCOME_PROJECT_SLOT = "__ALPHACODE_WELCOME_PROJECT__";
const loadSessionContent = () => import("./session-content").then(module => ({ default: module.SessionContent }));
const SessionContent = lazy(loadSessionContent);
let sessionContentPreloaded = false;
function preloadSessionContent() {
  if (sessionContentPreloaded) return;
  sessionContentPreloaded = true;
  void loadSessionContent().catch(() => {
    // Allow a retry if an eager chunk preload fails transiently.
    sessionContentPreloaded = false;
  });
}

function HistoryColumn({ className, ...props }: ComponentProps<"div">) {
  return <div className="shrink-0 overflow-y-hidden">
    <div className={cn("mx-auto w-full max-w-[744px] px-4 sm:px-8", className)} {...props} />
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
  const [worktreeSlashErrorState, setWorktreeSlashErrorState] = useState<{
    sessionId: string;
    message?: string;
    code?: string;
  }>();
  const worktreeSlashError = worktreeSlashErrorState?.sessionId === selectedSessionId
    ? worktreeSlashErrorState.message
    : undefined;
  const worktreeSlashErrorCode = worktreeSlashErrorState?.sessionId === selectedSessionId
    ? worktreeSlashErrorState.code
    : undefined;
  const editorApiRef = useRef<MarkdownEditorApi | null>(null);
  const [cursorContextState, setCursorContextState] = useState<{
    sessionId: string;
    context: MarkdownEditorCursorContext;
  }>({ sessionId: selectedSessionId, context: { textBeforeCursor: "", inCode: false } });
  const cursorContext = cursorContextState.sessionId === selectedSessionId
    ? cursorContextState.context
    : { textBeforeCursor: "", inCode: false };
  const handleCursorContextChange = useCallback((context: MarkdownEditorCursorContext) => {
    setCursorContextState({ sessionId: selectedSessionId, context });
  }, [selectedSessionId]);
  const isWelcome = workspace.isWelcome;
  const view = workspace.history.data;
  const connectionLabel = workspace.connected ? t("sessions:connected") : workspace.history.connection === "error" ? t("sessions:connectionFailed") : workspace.history.connection === "reconnecting" ? t("sessions:reconnecting") : t("sessions:connecting");
  const navigate = useNavigate();
  const skillsProjectId = view?.session.projectId ?? (selectedFolder?.path ? selectedFolder.id : undefined);
  const canSendCommand = !workspace.actions.pending && !workspace.actions.controlling && !workspace.submitting
    && (workspace.isLocal ? true : workspace.connected && Boolean(view?.state.canQueue || (!workspace.busy && view?.state.canSend)) && !view?.state.closing && !view?.state.settingsSaving);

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
          setWorktreeSlashErrorState({
            sessionId: selectedSessionId,
            message: worktreeErrorMessage(t, error),
            code: error instanceof SessionApiError ? error.code : undefined,
          });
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
    canChangeSettings: workspace.canChangeSettings,
    canMutateHistory: workspace.canMutateHistory,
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
  const welcomeProjectReady = Boolean(selectedFolder || (!workspace.projects.isPending && !workspace.index.isPending));
  const selectedProjectName = selectedFolder?.name ?? t("workspace:defaultWorkspace");
  const [welcomeBefore = "", welcomeAfter = ""] = t("workspace:welcome", { project: WELCOME_PROJECT_SLOT }).split(WELCOME_PROJECT_SLOT);
  const activeActionErrorCode = workspace.actionError
    ? workspace.actionErrorCode
    : worktreeSlashError
      ? worktreeSlashErrorCode
      : undefined;
  const composerKey = useMemo(() => {
    for (const [localId, remoteId] of Object.entries(workspace.replacements)) {
      if (remoteId === selectedSessionId) return `composer-${localId}`;
    }
    return `composer-${selectedSessionId}`;
  }, [workspace.replacements, selectedSessionId]);
  const handleDraftChange = useCallback((patch: Parameters<typeof workspace.updateDraft>[0]) => {
    if (isWelcome && (patch.text?.trim() || patch.attachments?.length)) {
      preloadSessionContent();
    }
    workspace.updateDraft(patch);
  }, [isWelcome, workspace]);
  const handleComposerSend = useCallback(() => {
    if (isWelcome) preloadSessionContent();
    void workspace.send();
  }, [isWelcome, workspace]);
  const effectivePhase = view?.state.phase === "idle" && workspace.busy ? "thinking" : view?.state.phase;
  const composer = <>
    {(workspace.actionError || worktreeSlashError) && (
      <SessionInlineAlert
        title={workspace.actionError ?? worktreeSlashError ?? ""}
        className="mb-2"
        action={workspace.actions.pending?.status === "uncertain" ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!workspace.connected}
            onClick={workspace.actions.retry}
          >
            {t("sessions:retrySend")}
          </Button>
        ) : activeActionErrorCode === "MODEL_REQUIRED" ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void navigate("/settings")}
          >
            {t("sessions:paletteOpenSettings")}
          </Button>
        ) : undefined}
      />
    )}
    <SessionQueue key={selectedSessionId} requests={workspace.queuedRequests} disabled={!workspace.connected || workspace.actions.controlling || workspace.optimisticQueued}
      canSteer={Boolean(view?.state.canSteer)} onRemove={workspace.actions.cancelQueued} onEdit={workspace.actions.editQueued}
      onMove={workspace.actions.moveQueued} onSteer={workspace.actions.steerQueued} />
    <PromptInput key={composerKey} draft={draft} onChange={handleDraftChange} onAddFiles={workspace.addFiles} focusRequest={workspace.focusRequest}
      onEditorKeyDown={handleEditorKeyDown}
      onCursorContextChange={handleCursorContextChange}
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
      interactionMode={workspace.interactionMode} interactionModePending={workspace.interactionModePending} onTogglePlanMode={workspace.togglePlanMode}
      permissionMode={workspace.permissionMode} permissionModeSource={workspace.permissionModeSource} globalPermissionMode={workspace.globalDefaultPermissionMode} permissionPending={workspace.permissionPending} onPermissionChange={workspace.changePermission} onPermissionResetToGlobal={workspace.resetPermissionToGlobal}
      canChangeSettings={workspace.canChangeSettings} canChangePermission={workspace.canChangePermission} permissionSaving={workspace.actions.permissionSaving || Boolean(view?.state.settingsSaving)}
      modelId={workspace.modelId} providerId={workspace.providerId} reasoningEffort={workspace.reasoningEffort} modelPending={workspace.modelPending}
      onModelChange={workspace.changeModel} onReasoningEffortChange={workspace.changeReasoningEffort}
      modelSaving={workspace.actions.modelSaving || (Boolean(view?.state.settingsSaving) && !workspace.actions.permissionSaving)}
      onSend={handleComposerSend} canSend={workspace.canSend} busy={workspace.busy} submitting={workspace.submitting} uploading={workspace.uploading}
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
          <h1
            id={`${contentId}-welcome`}
            aria-label={t("workspace:welcome", { project: selectedProjectName })}
            className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[1.625rem] leading-[1.3] font-semibold tracking-[-0.025em] text-foreground"
          >
            {welcomeBefore.trim() ? <span>{welcomeBefore.trim()}</span> : null}
            {welcomeProjectReady ? (
              <ProjectPicker
                variant="inline"
                folders={workspace.folders.filter(folder => folder.path)}
                selectedId={selectedFolder?.path ? selectedFolder.id : undefined}
                onSelect={workspace.selectProject}
                onCreate={() => workspace.setProjectDialogOpen(true)}
                disabled={Boolean(workspace.submitting)}
              />
            ) : (
              <span className="inline-flex h-8 min-w-0 max-w-56 items-center gap-1.5 rounded-lg border border-border/75 bg-muted/45 px-2.5 text-[0.875em] leading-none font-semibold tracking-[-0.015em] text-muted-foreground sm:max-w-72 dark:bg-card">
                <Folder className="size-[0.85em] shrink-0" aria-hidden="true" />
                <span className="truncate">{selectedProjectName}</span>
              </span>
            )}
            {welcomeAfter.trim() ? <span>{welcomeAfter.trim()}</span> : null}
          </h1>
        </div>
        <div className="stage-enter stage-delay-1">
          {composer}
        </div>
      </div>
    </section>
  ) : (
    <>
      <div id={contentId} key={selectedSessionId} tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
        {workspace.history.isError && (
          <HistoryColumn className="pt-3">
            <SessionInlineAlert
              title={sessionErrorMessage(t, workspace.history.error, "history")}
              action={(
                <Button
                  variant="outline"
                  size="sm"
                  disabled={workspace.history.isFetching}
                  onClick={() => void workspace.history.refetch()}
                >
                  {t("sessions:retryHistory")}
                </Button>
              )}
            />
          </HistoryColumn>
        )}

        {workspace.history.isPending ? <HistoryLoading /> : selectedSession?.historyLoaded && (
          <ErrorBoundary variant="page" scope="session-content" resetKeys={[selectedSessionId]}>
            <Suspense fallback={<HistoryLoading />}><SessionContent session={selectedSession} busy={workspace.busy} phase={effectivePhase} connected={workspace.connected} modelActivity={view?.state.modelActivity} runStartedAt={view?.state.activeRunStartedAt}
              error={view?.state.error} notice={view?.state.notice}
              plan={view?.state.plan}
              approval={view?.state.approval}
              approvalDisabled={!workspace.connected || workspace.actions.controlling || !view?.approvalId}
              onAnswerApproval={workspace.actions.approve}
              onAllowAuto={workspace.permissionMode === "ask" ? workspace.approveWithAuto : undefined}
              retryDisabled={!workspace.connected || workspace.actions.controlling || !view?.requestId || view?.state.phase === "stopping"}
              onCancelRetry={workspace.actions.cancel}
              backgroundTasks={view?.state.backgroundTasks}
              loops={view?.state.loops}
              awaitingWakeup={Boolean(view?.state.awaitingWakeup)}
              wakeupDisabled={!workspace.connected || workspace.actions.controlling}
              canMutateHistory={workspace.canMutateHistory}
              onForkAtMessage={!selectedSession.local ? (messageId, turnIndex) => workspace.forkSession(selectedSession.id, { upToUserMessageId: messageId, turnCount: turnIndex + 1 }) : undefined}
              onLoadRewindPreview={!selectedSession.local ? (messageId, turnIndex, signal) => workspace.loadSessionCheckpoints(selectedSession.id, { beforeUserMessageId: messageId, turnIndex }, signal) : undefined}
              onRewindAtMessage={!selectedSession.local ? (messageId, turnIndex, mode) => workspace.rewindSession(selectedSession.id, { beforeUserMessageId: messageId, turnIndex, mode }) : undefined}
              onSendMessage={canSendCommand ? text => workspace.send(text) : undefined}
              onPrefillMessage={handleReplaceDraft} /></Suspense>
          </ErrorBoundary>
        )}
      </div>
      <HistoryColumn className="pt-2 pb-4">{composer}</HistoryColumn>
    </>
  )}
  </>;
}
