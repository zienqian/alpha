import { useTranslation } from "@/i18n/react";
import { useEffect, useMemo, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { actionErrorMessage, createProject, createSession, deleteProject, forkSession as forkSessionApi, getSessionCheckpoints as getSessionCheckpointsApi, rewindSession as rewindSessionApi, SessionApiError, uploadSessionFiles, type ChatAttachment, type ForkSessionOptions, type InteractionMode, type PermissionMode, type PermissionModeSource, type ProjectInfo, type ReasoningEffort, type RewindSessionOptions, type RewindSessionResult, type SessionCheckpointsSummary, type SessionInfo, type SessionView } from "@/features/sessions/api";
import { getProviderCatalog, providerCatalogQueryKey } from "@/features/settings/providers-api";
import { useSessionActions } from "@/features/sessions/use-session-actions";
import { useProjectsQuery, useSessionQuery, useSessionsQuery } from "@/features/sessions/queries";
import { groupSessions, sessionFromView, type Session } from "@/features/sessions/types";
import { preserveReloadDrafts } from "./reload-drafts";
import { localSessionIdForScope } from "./draft-storage";
import { createLocalSession, emptyDraft, useSharedWorkspace, useWorkspaceDrafts } from "./workspace-state";
import { useSessionGateway } from "./application/session-gateway-provider";
import { sessionKeys } from "./application/session-cache";
import { hasAdvanced } from "./domain/request";
import {
  formatAttachmentRefsForDisplay,
  orderAttachmentsByText,
  rewriteAttachmentRefIds,
} from "@/lib/attachment-refs";
import { useLocation, useNavigate } from "react-router";

export const maxAttachmentBytes = 20 * 1024 * 1024;
export const maxAttachmentCount = 10;

export interface DraftAttachment {
  id: string;
  file: File;
  status?: "idle" | "uploading" | "done" | "error";
  uploaded?: ChatAttachment;
  error?: string;
}

export interface SessionDraft {
  text: string;
  attachments: DraftAttachment[];
  permissionMode?: PermissionMode;
  interactionMode?: InteractionMode;
  modelId?: string;
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
  // Stable for this local draft, including an unknown creation outcome.
  creationRequestId?: string;
  // Retained on the remote draft until every first-message setting is saved.
  initialSetup?: { title?: string };
}

const defaultDraftFolderId = "local-default-workspace";

export function useSessionWorkspace(paneId?: string) {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const currentLocation = useRef(location);
  currentLocation.current = location;
  const displaySession = (session: Session): Session => ({ ...session,
    title: session.title.trim() || t("sessions:new"),
    description: t(session.local ? "sessions:draftDescription" : "sessions:savedDescription"),
  });
  const client = useQueryClient();
  const gateway = useSessionGateway();
  const index = useSessionsQuery(Boolean(paneId));
  const projects = useProjectsQuery(Boolean(paneId));
  const providerCatalog = useQuery({
    queryKey: providerCatalogQueryKey,
    queryFn: ({ signal }) => getProviderCatalog(signal),
    retry: false,
    staleTime: 60_000,
  });
  const loadedDefaultPermissionMode = providerCatalog.data?.defaultPermissionMode;
  const loadedDefaultReasoningEffort = providerCatalog.data?.defaultReasoningEffort;
  const globalDefaultPermissionMode: PermissionMode = loadedDefaultPermissionMode ?? "ask";
  const globalDefaultReasoningEffort: ReasoningEffort = loadedDefaultReasoningEffort ?? "off";
  const shared = useSharedWorkspace();
  const { localSessions, setLocalSessions, setSelectedSessionId, selection, creating, creatingIds, setCreatingIds,
    creationErrors, setCreationErrors, creationErrorCodes, setCreationErrorCodes, uploading, uploadingIds, setUploadingIds, uploadErrors, setUploadErrors,
    deletedIds, setDeletedIds, removedProjects, setRemovedProjects, openedProjects, setOpenedProjects,
    projectDialogOpen, setProjectDialogOpen, diffSheetOpen, setDiffSheetOpen, diffSelectedPath, setDiffSelectedPath, browserSheetOpen, setBrowserSheetOpen, backgroundTasksSheetOpen, setBackgroundTasksSheetOpen, selectedBackgroundTaskId, setSelectedBackgroundTaskId, dismissBrowserAutoOpen, isBrowserAutoOpenDismissed, exportSessionId, setExportSessionId, replacements, setReplacements, focusTarget, setFocusTarget } = shared;
  const selectedSessionId = paneId ?? shared.selectedSessionId;
  const isLocal = localSessions.some((session) => session.id === selectedSessionId);
  const history = useSessionQuery(isLocal || deletedIds.has(selectedSessionId) ? undefined : selectedSessionId);
  const { drafts, setDrafts } = useWorkspaceDrafts(paneId);
  const hasDraft = (id: string) => Boolean(drafts[id]?.text.trim() || drafts[id]?.attachments.length);
  const projectId = history.data?.session.projectId;
  const workspaceRoot = history.data?.session.worktree?.repoRoot ?? history.data?.session.workspaceRoot;
  const defaultContext = history.data?.session.defaultContext;
  useEffect(() => {
    if (projectId && workspaceRoot && !removedProjects[projectId]) setOpenedProjects(previous => previous.some(project => project.projectId === projectId && project.workspaceRoot === workspaceRoot && project.defaultContext === defaultContext)
      ? previous : [...previous.filter(project => project.projectId !== projectId), { projectId, workspaceRoot, defaultContext }]);
  }, [projectId, workspaceRoot, defaultContext, removedProjects, setOpenedProjects]);
  // A direct /web link can load its history even if the index request fails.
  // Keep its project usable without inventing a session row before the first send.
  const infos = (index.data ?? []).filter(info => !deletedIds.has(info.id));
  const views = history.data && !deletedIds.has(history.data.session.id) ? [history.data] : [];
  const emptyRemoteIds = new Set(views.filter(view => !view.state.messages.length && !infos.some(info => info.id === view.session.id))
    .map(view => view.session.id));
  const sourceFolders = groupSessions([
    ...infos.filter(info => !views.some(view => view.session.id === info.id)),
    ...views.map(view => view.session),
  ], [...openedProjects, ...(projects.data ?? [])]).filter(folder => !removedProjects[folder.id]);
  const actions = useSessionActions(history.data, selectedSessionId);
  const optimisticPending = !isLocal && actions.pending
    && (actions.pending.status === "sending" || actions.pending.status === "accepted")
    && !hasAdvanced(history.data, actions.pending)
    ? actions.pending
    : undefined;
  const optimisticTurn = optimisticPending && !optimisticPending.queued ? optimisticPending : undefined;
  const optimisticQueued = optimisticPending?.queued ? optimisticPending : undefined;
  const isWelcome = isLocal || (emptyRemoteIds.has(selectedSessionId) && !optimisticTurn && !history.isError && history.connection !== "error");
  const focusRequest = focusTarget.sessionId === selectedSessionId ? focusTarget.count : 0;
  function requestFocus(id: string | undefined) {
    if (!id) return;
    setFocusTarget(previous => ({ sessionId: id, count: previous.count + 1 }));
  }
  const defaultServerFolderId = sourceFolders.find(folder => folder.isDefaultWorkspace)?.id;
  const defaultFolderId = defaultServerFolderId ?? defaultDraftFolderId;
  const normalizeDraftFolderId = (folderId?: string) => (
    !folderId || folderId === defaultDraftFolderId || folderId === defaultServerFolderId ? undefined : folderId
  );
  const folders = sourceFolders.map((folder) => ({
    ...folder,
    name: folder.isDefaultWorkspace ? t("workspace:defaultWorkspace") : folder.name,
    sessions: folder.sessions
      .filter(session => !emptyRemoteIds.has(session.id))
      .map(session => displaySession(creatingIds[session.id] && (session.local || drafts[session.id]?.initialSetup) ? { ...session, titleStatus: "pending" } : session)),
  }));
  const localSession = localSessions.find(session => session.id === selectedSessionId);
  const selectedFolderId = isLocal ? normalizeDraftFolderId(localSession?.folderId) ?? defaultFolderId : history.data?.session.projectId;
  const selectedFolder = folders.find(folder => folder.id === selectedFolderId)
    ?? folders.find(folder => folder.sessions.some(session => session.id === selectedSessionId));
  const loadedSession = useMemo(() => {
    if (!history.data) return undefined;
    const base = sessionFromView(history.data);
    if (!optimisticTurn) return base;
    return {
      ...base,
      messages: [
        ...base.messages,
        {
          id: `optimistic:${optimisticTurn.requestId}`,
          role: "user" as const,
          content: optimisticTurn.input,
          ...(optimisticTurn.attachments?.length ? { attachments: optimisticTurn.attachments } : {}),
        },
      ],
    };
  }, [history.data, optimisticTurn]);
  const selectedSession = isWelcome ? displaySession(localSession ?? createLocalSession(selectedSessionId, selectedFolder?.id))
    : loadedSession ?? selectedFolder?.sessions.find((session) => session.id === selectedSessionId);
  const queuedRequests = useMemo(() => {
    const base = history.data?.state.queuedRequests ?? [];
    if (!optimisticQueued || base.some(item => item.requestId === optimisticQueued.requestId)) {
      return history.data?.state.queuedRequests;
    }
    return [
      ...base,
      {
        requestId: optimisticQueued.requestId,
        input: optimisticQueued.input,
        ...(optimisticQueued.attachments?.length ? { attachments: optimisticQueued.attachments } : {}),
      },
    ];
  }, [history.data?.state.queuedRequests, optimisticQueued]);
  const draft = drafts[selectedSessionId] ?? emptyDraft;

  const previousLocation = useRef(location);
  useEffect(() => {
    if (paneId) return;
    if (previousLocation.current === location) return;
    previousLocation.current = location;
    const localId = location.state?.localSessionId;
    let id = location.pathname === "/"
      ? new URLSearchParams(location.search).get("session") || (localSessions.some(session => session.id === localId) ? localId : "local-initial")
      : location.state?.sessionId;
    if (!id) return;
    if (location.state?.sessionLocal && !localSessions.some(session => session.id === id)) id = "local-initial";
    if (deletedIds.has(id)) {
      id = "local-initial";
      void navigate(location.pathname, { replace: true, state: { localSessionId: id, sessionId: id, sessionLocal: true } });
    }
    if (id === "local-initial" && !localSessions.some(session => session.id === id)) {
      setLocalSessions(previous => [createLocalSession(id), ...previous]);
    }
    if (localSessions.some(session => session.id === id)) setReplacements(previous => {
      if (!previous[id]) return previous;
      const next = { ...previous }; delete next[id]; return next;
    });
    selection.current = id;
    setSelectedSessionId(id);
  }, [location, localSessions, deletedIds, navigate, paneId, selection, setSelectedSessionId, setLocalSessions, setReplacements]);

  function selectSession(id: string, local = localSessions.some((session) => session.id === id), reveal = true, replace = false) {
    const current = currentLocation.current;
    if (!reveal && current.pathname !== "/") {
      // A pending session creation must not pull the user out of settings.
      void navigate(current.pathname, { replace: true, state: { ...current.state, sessionId: id, sessionLocal: local } });
    } else if (id !== selection.current || current.pathname !== "/") {
      void navigate({ pathname: "/", search: local ? "" : `?${new URLSearchParams({ session: id })}` },
        { replace, state: { localSessionId: local ? id : undefined } });
    }
    selection.current = id;
    setSelectedSessionId(id);
  }

  function updateDraft(patch: Partial<SessionDraft>, targetSessionId?: string) {
    const id = targetSessionId ?? selectedSessionId;
    if (patch.attachments !== undefined) {
      setUploadErrors(previous => previous[id] ? { ...previous, [id]: undefined } : previous);
    }
    setDrafts((previous) => ({ ...previous, [id]: { ...(previous[id] ?? emptyDraft), ...patch } }));
  }

  function addFiles(incoming: readonly File[]): DraftAttachment[] {
    if (!incoming.length) return [];
    const id = selectedSessionId;
    const added: DraftAttachment[] = [];
    let rejectedError: string | undefined;
    setDrafts(previous => {
      const current = previous[id] ?? emptyDraft;
      const next = [...current.attachments];
      for (const file of incoming) {
        if (next.length >= maxAttachmentCount) {
          rejectedError ??= t("sessions:tooManyAttachments", { limit: maxAttachmentCount });
          break;
        }
        if (file.size > maxAttachmentBytes) {
          rejectedError ??= t("sessions:attachmentTooLarge", { name: file.name });
          continue;
        }
        const entry: DraftAttachment = { id: crypto.randomUUID(), file, status: "idle" };
        next.push(entry);
        added.push(entry);
      }
      if (next.length === current.attachments.length) return previous;
      return { ...previous, [id]: { ...current, attachments: next } };
    });
    setUploadErrors(previous => ({ ...previous, [id]: rejectedError }));
    return added;
  }

  function findReusableLocalSession(folderId?: string, excludeId?: string) {
    const matching = localSessions.filter(
      session => session.id !== excludeId
        && normalizeDraftFolderId(session.folderId) === folderId
        && !creating.current.has(session.id),
    );
    return matching.find(session => hasDraft(session.id) || Boolean(session.title)) ?? matching[0];
  }

  function nextLocalSessionId(folderId?: string, existing: readonly { id: string }[] = localSessions) {
    const preferred = localSessionIdForScope(folderId ?? "");
    return existing.some(session => session.id === preferred) ? `local-${crypto.randomUUID()}` : preferred;
  }

  function newSession(requestedFolderId?: string) {
    const folderId = normalizeDraftFolderId(requestedFolderId);
    if (folderId && !sourceFolders.some((folder) => folder.id === folderId)) return;
    const reusable = findReusableLocalSession(folderId);
    let id = reusable?.id;
    if (reusable) {
      // A reused draft starts or resumes its local workspace; its previous server
      // binding must not remap this panel when another conversation receives focus.
      setReplacements(previous => {
        if (!previous[reusable.id]) return previous;
        const next = { ...previous }; delete next[reusable.id]; return next;
      });
      if (reusable.folderId !== folderId) {
        setLocalSessions(previous => previous.map(session => session.id === reusable.id ? { ...session, folderId } : session));
      }
      selectSession(reusable.id, true);
    } else {
      const session = createLocalSession(nextLocalSessionId(folderId), folderId);
      id = session.id;
      setLocalSessions((previous) => [session, ...previous]);
      selectSession(session.id, true);
    }
    requestFocus(id);
    return id;
  }

  function selectProject(requestedFolderId?: string) {
    const folderId = normalizeDraftFolderId(requestedFolderId);
    if (creating.current.has(selectedSessionId) || (folderId && !sourceFolders.some(folder => folder.id === folderId))) return;
    // Only unsent local drafts may move; archived/running sessions keep their cwd.
    if (isLocal) {
      if (normalizeDraftFolderId(localSession?.folderId) === folderId) {
        if (localSession && localSession.folderId !== folderId) {
          setLocalSessions(previous => previous.map(session => session.id === selectedSessionId ? { ...session, folderId } : session));
        }
        selectSession(selectedSessionId, true);
        requestFocus(selectedSessionId);
        return;
      }
      const currentHasContent = hasDraft(selectedSessionId) || Boolean(localSession?.title);
      const existingTarget = !currentHasContent ? findReusableLocalSession(folderId, selectedSessionId) : undefined;
      if (existingTarget) {
        setReplacements(previous => {
          if (!previous[existingTarget.id]) return previous;
          const next = { ...previous }; delete next[existingTarget.id]; return next;
        });
        selectSession(existingTarget.id, true);
        requestFocus(existingTarget.id);
        return;
      }
      setLocalSessions(previous => {
        const moved = previous.find(session => session.id === selectedSessionId);
        if (!moved) return previous;
        return [{ ...moved, folderId }, ...previous.filter(session => session.id !== selectedSessionId)];
      });
      setCreationErrors(previous => ({ ...previous, [selectedSessionId]: undefined }));
      setCreationErrorCodes(previous => ({ ...previous, [selectedSessionId]: undefined }));
      selectSession(selectedSessionId, true);
      requestFocus(selectedSessionId);
    } else newSession(folderId);
  }

  function restoreProject(id: string) {
    const removed = new Set(removedProjects[id] ?? []);
    setDeletedIds(previous => new Set([...previous].filter(sessionId => !removed.has(sessionId))));
    setRemovedProjects(previous => { const next = { ...previous }; delete next[id]; return next; });
  }

  async function removeProject(id: string) {
    const folder = folders.find(item => item.id === id);
    if (!folder) return;
    const cached = client.getQueriesData<SessionView>({ queryKey: ["session"] }).flatMap(([, view]) => view?.session.projectId === id ? [view.session.id] : []);
    const ids = new Set([
      ...folder.sessions.map(session => session.id), ...cached,
      ...localSessions.filter(session => session.folderId === id || (folder.isDefaultWorkspace && !session.folderId)).map(session => session.id),
    ]);
    if ([...ids].some(sessionId => creating.current.has(sessionId))) throw new SessionApiError(409, "PROJECT_BUSY");
    if (id !== defaultDraftFolderId) await deleteProject(id);
    await Promise.all([
      client.cancelQueries({ queryKey: ["projects"] }), client.cancelQueries({ queryKey: sessionKeys.list }),
      client.cancelQueries({ queryKey: ["session-search"] }),
      ...[...ids].map(sessionId => client.cancelQueries({ queryKey: sessionKeys.detail(sessionId) })),
    ]);
    setRemovedProjects(previous => ({ ...previous, [id]: [...ids] }));
    setDeletedIds(previous => new Set([...previous, ...ids]));
    setOpenedProjects(previous => previous.filter(project => project.projectId !== id));
    const survivingLocals = localSessions.filter(session => !ids.has(session.id));
    setLocalSessions(previous => previous.filter(session => !ids.has(session.id)));
    setDrafts(previous => Object.fromEntries(Object.entries(previous).filter(([sessionId]) => !ids.has(sessionId))));
    setReplacements(previous => Object.fromEntries(Object.entries(previous).filter(([from, to]) => !ids.has(from) && !ids.has(to))));
    if (ids.has(selection.current)) {
      const reusable = survivingLocals.find(
        session => normalizeDraftFolderId(session.folderId) === undefined && !creating.current.has(session.id),
      );
      if (reusable) {
        selectSession(reusable.id, true, true, true);
        requestFocus(reusable.id);
      } else {
        const next = createLocalSession(nextLocalSessionId(undefined, survivingLocals));
        setLocalSessions(previous => [next, ...previous]);
        selectSession(next.id, true, true, true);
        requestFocus(next.id);
      }
    }
    client.setQueryData<ProjectInfo[]>(["projects"], previous => previous?.filter(project => project.projectId !== id));
    client.setQueryData<SessionInfo[]>(sessionKeys.list, previous => previous?.filter(session => session.projectId !== id));
    for (const sessionId of ids) client.removeQueries({ queryKey: sessionKeys.detail(sessionId) });
    client.removeQueries({ queryKey: ["session-search"] });
    void client.invalidateQueries({ queryKey: ["projects"] });
    void client.invalidateQueries({ queryKey: sessionKeys.list });
  }

  async function addProject(name: string, path: string) {
    const project = await createProject(name, path, isLocal ? normalizeDraftFolderId(localSession?.folderId) : selectedFolder?.id);
    restoreProject(project.projectId);
    client.setQueryData<ProjectInfo[]>(["projects"], previous => [...(previous ?? []).filter(item => item.projectId !== project.projectId), project]);
    setOpenedProjects(previous => [...previous.filter(item => item.projectId !== project.projectId), project]);
    if (isLocal && !creating.current.has(selectedSessionId)) {
      setLocalSessions(previous => {
        const moved = previous.find(session => session.id === selectedSessionId);
        if (!moved) return previous;
        return [{ ...moved, folderId: project.projectId }, ...previous.filter(session => session.id !== selectedSessionId)];
      });
      selectSession(selectedSessionId, true);
      requestFocus(selectedSessionId);
    } else {
      const reusable = findReusableLocalSession(project.projectId);
      if (reusable) {
        selectSession(reusable.id, true);
        requestFocus(reusable.id);
      } else {
        const session = createLocalSession(nextLocalSessionId(project.projectId), project.projectId);
        setLocalSessions(previous => [session, ...previous]);
        selectSession(session.id, true);
        requestFocus(session.id);
      }
    }
    void client.invalidateQueries({ queryKey: ["projects"] });
    void client.invalidateQueries({ queryKey: sessionKeys.list });
  }

  async function renameSession(id: string, title: string) {
    if (creating.current.has(id)) return;
    if (localSessions.some(session => session.id === id)) {
      setLocalSessions(previous => previous.map(session => session.id === id ? { ...session, title } : session));
      return;
    }
    await saveSessionTitle(id, title);
  }

  async function saveSessionTitle(id: string, title: string) {
    const result = await gateway.rename(id, title);
    setDrafts(previous => {
      const current = previous[id];
      return current?.initialSetup ? { ...previous, [id]: { ...current, initialSetup: {} } } : previous;
    });
    await client.cancelQueries({ queryKey: sessionKeys.list });
    client.setQueryData<SessionInfo[]>(sessionKeys.list, previous => previous?.map(info => info.id === id ? result.session : info));
    // Refetch detail snapshots to preserve their server sequence ordering.
    await Promise.all([
      client.invalidateQueries({ queryKey: sessionKeys.detail(id) }),
      client.invalidateQueries({ queryKey: sessionKeys.list }),
      client.invalidateQueries({ queryKey: ["session-search"] }),
    ]);
  }

  async function deleteSession(id: string) {
    if (creating.current.has(id)) return;
    const folder = folders.find(folder => folder.sessions.some(session => session.id === id));
    if (!localSessions.some(session => session.id === id)) await gateway.delete(id);
    await client.cancelQueries({ queryKey: sessionKeys.detail(id) });
    await client.cancelQueries({ queryKey: sessionKeys.list });
    setDeletedIds(previous => new Set(previous).add(id));
    setDrafts(previous => { const next = { ...previous }; delete next[id]; return next; });
    setLocalSessions(previous => previous.filter(session => session.id !== id));
    if (folder && folder.id !== defaultDraftFolderId) setOpenedProjects(previous => previous.some(project => project.projectId === folder.id) ? previous
      : [...previous, { projectId: folder.id, workspaceRoot: folder.path, defaultContext: folder.defaultContext }]);
    if (selection.current === id) {
      const targetFolderId = normalizeDraftFolderId(folder?.id);
      const reusable = findReusableLocalSession(targetFolderId, id);
      if (reusable) {
        selectSession(reusable.id, true);
        requestFocus(reusable.id);
      } else {
        const next = createLocalSession(nextLocalSessionId(targetFolderId), targetFolderId);
        setLocalSessions(previous => [next, ...previous]);
        selectSession(next.id, true);
        requestFocus(next.id);
      }
    }
    client.setQueryData<SessionInfo[]>(sessionKeys.list, previous => previous?.filter(info => info.id !== id));
    client.removeQueries({ queryKey: sessionKeys.detail(id) });
    void client.invalidateQueries({ queryKey: sessionKeys.list });
    void client.invalidateQueries({ queryKey: ["session-search"] });
  }

  const connected = history.connection === "connected";
  const busy = Boolean(history.data?.state.busy) || Boolean(optimisticTurn);
  const pendingAutoPermissionRef = useRef<string | null>(null);
  const usesDraftSettings = isLocal || Boolean(draft.initialSetup);
  const pendingSettings = history.data?.state.pendingSettings;
  const permissionMode = usesDraftSettings
    ? (draft.permissionMode ?? globalDefaultPermissionMode)
    : (pendingSettings?.permissionMode ?? history.data?.state.permissionMode);
  const permissionModeSource: PermissionModeSource = usesDraftSettings
    ? (draft.permissionMode ? "local" : "global")
    : (history.data?.state.permissionModeSource ?? "global");
  const interactionMode: InteractionMode = usesDraftSettings
    ? draft.interactionMode ?? "default"
    : (pendingSettings?.interactionMode ?? history.data?.state.interactionMode ?? "default");
  const modelId = usesDraftSettings
    ? draft.modelId
    : (pendingSettings?.modelId ?? history.data?.modelId);
  const providerId = usesDraftSettings
    ? draft.providerId
    : (pendingSettings?.modelId !== undefined
      ? (pendingSettings.providerId?.trim() || undefined)
      : history.data?.state.providerId);
  const reasoningEffort = usesDraftSettings
    ? (draft.reasoningEffort ?? globalDefaultReasoningEffort)
    : (pendingSettings?.reasoningEffort ?? history.data?.state.reasoningEffort ?? "off");
  const modelPending = !usesDraftSettings && Boolean(pendingSettings?.modelId !== undefined || pendingSettings?.reasoningEffort !== undefined);
  const permissionPending = !usesDraftSettings && Boolean(pendingSettings?.permissionMode !== undefined);
  const interactionModePending = !usesDraftSettings && Boolean(pendingSettings?.interactionMode !== undefined);
  const canChangeSettings = !creatingIds[selectedSessionId] && !actions.pending && !actions.controlling
    && (isLocal || (connected && Boolean(history.data?.state.canSend || busy)
      && !history.data?.state.closing && !history.data?.state.settingsSaving));
  const canChangePermission = canChangeSettings && (isLocal || !history.data?.state.approval);
  const canMutateHistory = !creatingIds[selectedSessionId] && !actions.pending && !actions.controlling
    && (isLocal || (connected && Boolean(history.data?.state.canSend)
      && !busy && !history.data?.state.queuedRequests?.length && !history.data?.state.closing && !history.data?.state.settingsSaving && !history.data?.state.approval));
  function changePermission(mode: PermissionMode) {
    if (!canChangePermission) return;
    if (usesDraftSettings) updateDraft({ permissionMode: mode });
    else void actions.setPermissionMode(selectedSessionId, mode);
  }
  function resetPermissionToGlobal() {
    if (!canChangePermission) return;
    if (usesDraftSettings) updateDraft({ permissionMode: undefined });
    else void actions.setPermissionMode(selectedSessionId, "global");
  }
  function changeInteractionMode(mode: InteractionMode) {
    if (!canChangeSettings) return;
    if (usesDraftSettings) updateDraft({ interactionMode: mode });
    else void actions.setInteractionMode(selectedSessionId, mode);
  }
  function togglePlanMode() {
    changeInteractionMode(interactionMode === "plan" ? "default" : "plan");
  }
  const configuredDefaultModel = providerCatalog.data?.defaultModelId?.trim() || undefined;
  const previousConfiguredDefaultModel = useRef<string | undefined>(configuredDefaultModel);
  useEffect(() => {
    const previous = previousConfiguredDefaultModel.current;
    previousConfiguredDefaultModel.current = configuredDefaultModel;
    if (!configuredDefaultModel || configuredDefaultModel === previous) return;
    setCreationErrorCodes(currentCodes => {
      const clearedIds = Object.entries(currentCodes)
        .filter(([, code]) => code === "MODEL_REQUIRED")
        .map(([sessionId]) => sessionId);
      if (!clearedIds.length) return currentCodes;
      setCreationErrors(previousErrors => {
        const next = { ...previousErrors };
        for (const id of clearedIds) next[id] = undefined;
        return next;
      });
      const nextCodes = { ...currentCodes };
      for (const id of clearedIds) nextCodes[id] = undefined;
      return nextCodes;
    });
  }, [configuredDefaultModel, setCreationErrors, setCreationErrorCodes]);

  function changeModel(nextModelId: string, nextProviderId?: string, presetEffort?: ReasoningEffort) {
    if (!canChangeSettings) return;
    const cleaned = nextModelId.trim();
    if (!cleaned) return;
    if (usesDraftSettings) {
      if (creationErrorCodes[selectedSessionId] === "MODEL_REQUIRED") {
        setCreationErrors(previous => ({ ...previous, [selectedSessionId]: undefined }));
        setCreationErrorCodes(previous => ({ ...previous, [selectedSessionId]: undefined }));
      }
      updateDraft({
        modelId: cleaned,
        providerId: nextProviderId === undefined ? draft.providerId : (nextProviderId.trim() || undefined),
        ...(presetEffort ? { reasoningEffort: presetEffort } : {}),
      });
    } else {
      void actions.setModel(selectedSessionId, cleaned, nextProviderId).then(ok => {
        if (ok && presetEffort) void actions.setReasoningEffort(selectedSessionId, presetEffort);
      });
    }
  }
  function changeReasoningEffort(effort: ReasoningEffort) {
    if (!canChangeSettings) return;
    if (usesDraftSettings) updateDraft({ reasoningEffort: effort });
    else void actions.setReasoningEffort(selectedSessionId, effort);
  }
  function approveWithAuto() {
    if (!isLocal && permissionMode === "ask") {
      pendingAutoPermissionRef.current = selectedSessionId;
    }
    actions.approve(true);
  }
  useEffect(() => {
    if (pendingAutoPermissionRef.current !== selectedSessionId) return;
    if (isLocal || !connected || actions.controlling || actions.pending || (!history.data?.state.canSend && !busy)
      || history.data?.state.closing || history.data?.state.settingsSaving || history.data?.state.approval) return;
    pendingAutoPermissionRef.current = null;
    if (permissionMode === "ask") {
      void actions.setPermissionMode(selectedSessionId, "auto");
    }
  }, [selectedSessionId, isLocal, busy, connected, actions, history.data?.state.canSend, history.data?.state.closing, history.data?.state.settingsSaving, history.data?.state.approval, permissionMode]);

  async function newWorktreeSession(folderId?: string, name?: string) {
    const targetFolder = folders.find(folder => folder.id === folderId) ?? selectedFolder;
    const targetProjectId = targetFolder?.path ? targetFolder.id : undefined;
    const scope = JSON.stringify([targetProjectId ?? null, name ?? null]);
    const requestId = shared.worktreeCreations.current.get(scope) ?? crypto.randomUUID();
    shared.worktreeCreations.current.set(scope, requestId);
    const created = await createSession(targetProjectId, { worktree: name ? { name } : true, requestId });
    if (shared.worktreeCreations.current.get(scope) === requestId) shared.worktreeCreations.current.delete(scope);
    restoreProject(created.session.projectId);
    const id = created.session.id;
    client.setQueryData(sessionKeys.detail(id), created);
    client.setQueryData<SessionInfo[]>(sessionKeys.list, previous => [
      created.session,
      ...(previous ?? []).filter(info => info.id !== id),
    ]);
    void client.invalidateQueries({ queryKey: sessionKeys.list });
    void client.invalidateQueries({ queryKey: ["projects"] });
    selectSession(id, false);
    requestFocus(id);
    return created;
  }

  async function forkSession(targetSessionId: string, options?: ForkSessionOptions) {
    if (creating.current.has(targetSessionId) || localSessions.some(session => session.id === targetSessionId)) return;
    const forker = gateway.fork ?? forkSessionApi;
    const forked = await forker(targetSessionId, options);
    client.setQueryData(sessionKeys.detail(forked.session.id), forked);
    client.setQueryData<SessionInfo[]>(sessionKeys.list, previous => [
      forked.session,
      ...(previous ?? []).filter(info => info.id !== forked.session.id),
    ]);
    void client.invalidateQueries({ queryKey: sessionKeys.list });
    selectSession(forked.session.id, false);
    requestFocus(forked.session.id);
  }

  async function loadSessionCheckpoints(
    targetSessionId: string,
    options?: { readonly beforeUserMessageId?: string; readonly turnIndex?: number },
    signal?: AbortSignal,
  ): Promise<SessionCheckpointsSummary | undefined> {
    if (creating.current.has(targetSessionId) || localSessions.some(session => session.id === targetSessionId)) return undefined;
    const loader = gateway.checkpoints ?? getSessionCheckpointsApi;
    return loader(targetSessionId, options, signal);
  }

  async function rewindSession(targetSessionId: string, options: RewindSessionOptions): Promise<RewindSessionResult | undefined> {
    if (creating.current.has(targetSessionId) || localSessions.some(session => session.id === targetSessionId)) return undefined;
    const rewinder = gateway.rewind ?? rewindSessionApi;
    const result = await rewinder(targetSessionId, options);
    client.setQueryData(sessionKeys.detail(targetSessionId), result.view);
    void client.invalidateQueries({ queryKey: sessionKeys.list });
    if (result.fileRestore || options.mode === "code" || options.mode === "both") {
      void client.invalidateQueries({ queryKey: ["workspace-git"] });
    }
    if (result.rewoundPrompt) {
      const cleanedPrompt = formatAttachmentRefsForDisplay(result.rewoundPrompt);
      setDrafts(previous => ({
        ...previous,
        [targetSessionId]: { ...(previous[targetSessionId] ?? emptyDraft), text: cleanedPrompt },
      }));
    }
    requestFocus(targetSessionId);
    return result;
  }
  const hasDraftContent = Boolean(draft.text.trim() || draft.attachments.length > 0);
  const canSend = !deletedIds.has(selectedSessionId) && hasDraftContent && !uploadingIds[selectedSessionId] && !actions.pending
    && !actions.controlling && !creatingIds[selectedSessionId] && (isLocal ? !localSession?.folderId || Boolean(selectedFolder) : connected
      && Boolean(history.data?.state.canQueue || (!busy && history.data?.state.canSend))
      && !history.data?.state.closing && !history.data?.state.settingsSaving);

  async function uploadDraftAttachments(
    sessionId: string,
    attachments: readonly DraftAttachment[],
  ): Promise<{ attachmentIds: string[]; attachments: ChatAttachment[]; idMap: Map<string, string> } | undefined> {
    if (attachments.length === 0) return { attachmentIds: [], attachments: [], idMap: new Map() };
    const buildResult = (uploadedByDraftId?: ReadonlyMap<string, ChatAttachment>) => {
      const idMap = new Map<string, string>();
      const attachmentIds: string[] = [];
      const uploadedAttachments: ChatAttachment[] = [];
      for (const item of attachments) {
        const saved = item.uploaded ?? uploadedByDraftId?.get(item.id);
        if (!saved) continue;
        attachmentIds.push(saved.id);
        uploadedAttachments.push(saved);
        if (saved.id !== item.id) idMap.set(item.id, saved.id);
      }
      return { attachmentIds, attachments: uploadedAttachments, idMap };
    };
    const pending = attachments.filter(item => !item.uploaded);
    if (pending.length === 0) {
      return buildResult();
    }
    if (uploading.current.has(sessionId)) return undefined;
    const pendingIds = new Set(pending.map(item => item.id));
    uploading.current.add(sessionId);
    setUploadingIds(previous => ({ ...previous, [sessionId]: true }));
    setUploadErrors(previous => ({ ...previous, [sessionId]: undefined }));
    setDrafts(previous => {
      const current = previous[sessionId];
      if (!current) return previous;
      return {
        ...previous,
        [sessionId]: {
          ...current,
          attachments: current.attachments.map(item => pendingIds.has(item.id)
            ? { ...item, status: "uploading", error: undefined } : item),
        },
      };
    });
    try {
      const uploader = gateway.upload ?? uploadSessionFiles;
      const uploaded = await uploader(sessionId, pending.map(item => item.file));
      if (uploaded.length !== pending.length) throw new SessionApiError(500, "UPLOAD_FAILED");
      const uploadedByDraftId = new Map<string, ChatAttachment>();
      pending.forEach((item, index) => {
        const result = uploaded[index];
        if (result) uploadedByDraftId.set(item.id, result);
      });
      setDrafts(previous => {
        const current = previous[sessionId];
        if (!current) return previous;
        return {
          ...previous,
          [sessionId]: {
            ...current,
            attachments: current.attachments.map(item => {
              const saved = uploadedByDraftId.get(item.id);
              return saved ? { ...item, status: "done", uploaded: saved, error: undefined } : item;
            }),
          },
        };
      });
      return buildResult(uploadedByDraftId);
    } catch (cause) {
      const message = actionErrorMessage(t, cause);
      setUploadErrors(previous => ({ ...previous, [sessionId]: message }));
      setDrafts(previous => {
        const current = previous[sessionId];
        if (!current) return previous;
        return {
          ...previous,
          [sessionId]: {
            ...current,
            attachments: current.attachments.map(item => pendingIds.has(item.id)
              ? { ...item, status: "error", error: message } : item),
          },
        };
      });
      return undefined;
    } finally {
      uploading.current.delete(sessionId);
      setUploadingIds(previous => ({ ...previous, [sessionId]: false }));
    }
  }

  async function send(overrideInput?: string) {
    const input = overrideInput ?? draft.text;
    const attachments = overrideInput !== undefined ? [] : orderAttachmentsByText(draft.attachments, input);
    const canSubmit = overrideInput !== undefined
      ? Boolean(input.trim()) && !deletedIds.has(selectedSessionId) && !uploadingIds[selectedSessionId] && !actions.pending
        && !actions.controlling && !creatingIds[selectedSessionId] && (isLocal ? !localSession?.folderId || Boolean(selectedFolder) : connected
          && Boolean(history.data?.state.canQueue || (!busy && history.data?.state.canSend))
          && !history.data?.state.closing && !history.data?.state.settingsSaving)
      : canSend;
    if (!canSubmit || creating.current.has(selectedSessionId) || uploading.current.has(selectedSessionId)) return;
    // Hold preparation locks across session creation, initial settings, and file uploads,
    // then release before optimistic admission so normal sends do not spin the button.
    const needsPrepLock = isLocal || Boolean(draft.initialSetup) || attachments.length > 0;
    const lockedIds: string[] = [];
    const lock = (targetId: string) => {
      if (creating.current.has(targetId)) return;
      lockedIds.push(targetId);
      creating.current.add(targetId);
      setCreatingIds(previous => ({ ...previous, [targetId]: true }));
      setCreationErrors(previous => ({ ...previous, [targetId]: undefined }));
      setCreationErrorCodes(previous => ({ ...previous, [targetId]: undefined }));
      setUploadErrors(previous => ({ ...previous, [targetId]: undefined }));
    };
    const unlockAll = () => {
      if (!lockedIds.length) return;
      const releasing = lockedIds.splice(0, lockedIds.length);
      for (const lockedId of releasing) creating.current.delete(lockedId);
      setCreatingIds(previous => ({ ...previous, ...Object.fromEntries(releasing.map(lockedId => [lockedId, false])) }));
    };
    if (needsPrepLock) {
      lock(selectedSessionId);
    } else {
      setCreationErrors(previous => previous[selectedSessionId] ? { ...previous, [selectedSessionId]: undefined } : previous);
      setCreationErrorCodes(previous => previous[selectedSessionId] ? { ...previous, [selectedSessionId]: undefined } : previous);
      setUploadErrors(previous => previous[selectedSessionId] ? { ...previous, [selectedSessionId]: undefined } : previous);
    }
    let id = selectedSessionId;
    let preparedDraft = draft;
    let createdView: SessionView | undefined;
    try {
      if (isLocal) {
        const localId = id;
        const targetFolderId = normalizeDraftFolderId(localSession?.folderId);
        const requestId = draft.creationRequestId ?? crypto.randomUUID();
        const targetTitle = localSession?.title?.trim() || undefined;
        const targetInteractionMode = draft.interactionMode ?? "default";
        const targetReasoningEffort = draft.reasoningEffort ?? loadedDefaultReasoningEffort;
        setDrafts(previous => ({ ...previous, [localId]: { ...(previous[localId] ?? draft), creationRequestId: requestId } }));
        const created = await createSession(targetFolderId, {
          requestId,
          ...(draft.modelId ? { modelId: draft.modelId, ...(draft.providerId ? { providerId: draft.providerId } : {}) } : {}),
          ...(draft.permissionMode ? { permissionMode: draft.permissionMode } : {}),
          ...(targetInteractionMode ? { interactionMode: targetInteractionMode } : {}),
          ...(targetReasoningEffort ? { reasoningEffort: targetReasoningEffort } : {}),
          ...(targetTitle ? { title: targetTitle } : {}),
        });
        createdView = created;
        id = created.session.id;
        lock(id);
        restoreProject(created.session.projectId);
        client.setQueryData(sessionKeys.detail(id), created);
        client.setQueryData<SessionInfo[]>(sessionKeys.list, previous => [created.session, ...(previous ?? []).filter(info => info.id !== id)]);
        if (!targetFolderId) client.setQueryData<ProjectInfo[]>(["projects"], previous => [
          ...(previous ?? []).map(project => ({ ...project, isDefaultWorkspace: false })).filter(project => project.projectId !== created.session.projectId),
          { projectId: created.session.projectId, workspaceRoot: created.session.workspaceRoot, defaultContext: created.session.defaultContext, isDefaultWorkspace: true },
        ]);
        void client.invalidateQueries({ queryKey: ["projects"] });
        preparedDraft = { ...draft, initialSetup: { title: localSession?.title || undefined } };
        setDrafts(previous => ({ ...previous, [id]: { ...(previous[localId] ?? draft), initialSetup: preparedDraft.initialSetup }, [localId]: emptyDraft }));
        setReplacements(previous => ({ ...previous, [localId]: id }));
        setLocalSessions(previous => previous.map(session => session.id === localId ? { ...session, title: "" } : session));
        if (selection.current === localId) selectSession(id, false, false);
      }
      if (preparedDraft.initialSetup) {
        const expectedTitle = preparedDraft.initialSetup.title?.trim();
        const currentTitle = createdView?.session.title ?? history.data?.session.title;
        if (preparedDraft.initialSetup.title && currentTitle !== expectedTitle) {
          await saveSessionTitle(id, preparedDraft.initialSetup.title);
        }
        // Retry preparation on this same remote session. A partial failure must
        // never turn the next click into a send with server defaults.
        const currentRemotePermissionMode = createdView?.state.permissionMode ?? history.data?.state.permissionMode;
        const targetPermissionMode = preparedDraft.permissionMode
          ?? (loadedDefaultPermissionMode && currentRemotePermissionMode !== loadedDefaultPermissionMode
            ? loadedDefaultPermissionMode
            : undefined);
        if (targetPermissionMode && !await actions.setPermissionMode(id, targetPermissionMode)) return;
        if (!await actions.setInteractionMode(id, preparedDraft.interactionMode ?? "default")) return;
        if (preparedDraft.modelId && !await actions.setModel(id, preparedDraft.modelId, preparedDraft.providerId ?? "")) return;
        const targetReasoningEffort = preparedDraft.reasoningEffort ?? loadedDefaultReasoningEffort;
        if (targetReasoningEffort && !await actions.setReasoningEffort(id, targetReasoningEffort)) return;
        setDrafts(previous => {
          const current = previous[id];
          return current ? { ...previous, [id]: { ...current, initialSetup: undefined } } : previous;
        });
      }
      const uploadResult = await uploadDraftAttachments(id, attachments);
      if (!uploadResult) return;
      const resolvedInput = uploadResult.idMap.size > 0
        ? rewriteAttachmentRefIds(input, uploadResult.idMap)
        : input;
      unlockAll();

      const shouldClearDraftOptimistically = overrideInput === undefined;
      const storedDraft = shared.draftStore.get()[id];
      const rollbackDraft = shouldClearDraftOptimistically && storedDraft
        ? { text: storedDraft.text, attachments: storedDraft.attachments }
        : undefined;
      if (shouldClearDraftOptimistically) {
        const sentIdSet = uploadResult.attachmentIds.length ? new Set(uploadResult.attachmentIds) : undefined;
        const sentDraftIdSet = attachments.length ? new Set(attachments.map(item => item.id)) : undefined;
        setDrafts(previous => {
          const current = previous[id];
          if (!current) return previous;
          const remainingAttachments = sentIdSet || sentDraftIdSet
            ? current.attachments.filter(item => !(
              (sentDraftIdSet && sentDraftIdSet.has(item.id))
              || (sentIdSet && item.uploaded && sentIdSet.has(item.uploaded.id))
            ))
            : current.attachments;
          if (!current.text && remainingAttachments.length === current.attachments.length) return previous;
          return {
            ...previous,
            [id]: {
              ...current,
              text: "",
              attachments: remainingAttachments,
            },
          };
        });
      }
      const accepted = await actions.send(
        id,
        resolvedInput,
        uploadResult.attachmentIds.length ? uploadResult.attachmentIds : undefined,
        uploadResult.attachments.length ? uploadResult.attachments : undefined,
      );
      if (!accepted && rollbackDraft) {
        setDrafts(previous => {
          const current = previous[id] ?? emptyDraft;
          if (current.text.trim() || current.attachments.length > 0) return previous;
          return {
            ...previous,
            [id]: {
              ...current,
              text: rollbackDraft.text,
              attachments: rollbackDraft.attachments,
            },
          };
        });
      }
    } catch (cause) {
      setCreationErrors(previous => ({ ...previous, [id]: id === selectedSessionId && isLocal && !(cause instanceof SessionApiError) ? t("errors:create") : actionErrorMessage(t, cause) }));
      setCreationErrorCodes(previous => ({ ...previous, [id]: cause instanceof SessionApiError ? cause.code : undefined }));
      void client.invalidateQueries({ queryKey: sessionKeys.list });
    } finally {
      unlockAll();
    }
  }

  useEffect(() => {
    if (paneId || !import.meta.hot || import.meta.env.MODE === "test") return;
    // Fast Refresh keeps React state. For Vite's full-reload fallback, preserve
    // text drafts only when no unresolved action would be lost or replayed.
    const preserve = () => {
      if (actions.canRefresh && !Object.values(creatingIds).some(Boolean)) {
        preserveReloadDrafts({ selectedSessionId, localSessions: localSessions.map(({ id, folderId, title }) => ({ id, folderId, title })), drafts });
      }
    };
    import.meta.hot.on("vite:beforeFullReload", preserve);
    return () => import.meta.hot?.off("vite:beforeFullReload", preserve);
  }, [selectedSessionId, localSessions, drafts, creatingIds, actions.canRefresh, paneId]);

  return { folders, selectedFolder, selectedSession, selectedSessionId, selectSession, draft, updateDraft, addFiles, replacements, deletedIds,
    projects, selectProject, addProject, removeProject, projectDialogOpen, setProjectDialogOpen, diffSheetOpen, setDiffSheetOpen, diffSelectedPath, setDiffSelectedPath, browserSheetOpen, setBrowserSheetOpen, backgroundTasksSheetOpen, setBackgroundTasksSheetOpen, selectedBackgroundTaskId, setSelectedBackgroundTaskId, dismissBrowserAutoOpen, isBrowserAutoOpenDismissed, exportSessionId, setExportSessionId,
    newSession, newWorktreeSession, renameSession, deleteSession, creatingIds, focusRequest, focusComposer: () => requestFocus(selectedSessionId), isLocal, isWelcome, index, history, canSend, send, busy, connected, actions, queuedRequests, optimisticQueued: Boolean(optimisticQueued),
    permissionMode, permissionModeSource, globalDefaultPermissionMode, canChangeSettings, canChangePermission, canMutateHistory, changePermission, resetPermissionToGlobal,
    interactionMode, changeInteractionMode, togglePlanMode,
    modelId, providerId, reasoningEffort, changeModel, changeReasoningEffort,
    modelPending, permissionPending, interactionModePending,
    forkSession, loadSessionCheckpoints, rewindSession, approveWithAuto,
    uploading: Boolean(uploadingIds[selectedSessionId]),
    submitting: Boolean(creatingIds[selectedSessionId] || uploadingIds[selectedSessionId]),
    actionError: uploadErrors[selectedSessionId] ?? actions.error ?? creationErrors[selectedSessionId],
    actionErrorCode: !uploadErrors[selectedSessionId] && !actions.error ? creationErrorCodes[selectedSessionId] : undefined };
}

export type SessionWorkspace = ReturnType<typeof useSessionWorkspace>;
