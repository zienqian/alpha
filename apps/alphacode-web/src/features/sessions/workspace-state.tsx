import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type PropsWithChildren } from "react";
import { useLocation } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { SessionInfo, SessionView } from "./api";
import type { Session } from "./types";
import type { SessionDraft } from "./use-session-workspace";
import { clearReloadDrafts, readReloadDrafts } from "./reload-drafts";
import {
  buildPersistedDraftsState,
  defaultDraftScopeKey,
  localSessionIdForScope,
  readPersistedDrafts,
  serializePersistedDrafts,
  toSessionDraft,
  writePersistedDrafts,
  type PersistedDraftsState,
} from "./draft-storage";
import { SessionCommands } from "./application/session-commands";
import { cacheSession, sessionKeys } from "./application/session-cache";
import { useSessionGateway } from "./application/session-gateway-provider";
import { resolveDraftAttachmentRefs } from "@/lib/attachment-refs";

export type LocalSession = Session & { folderId?: string };
export const emptyDraft: SessionDraft = { text: "", attachments: [] };
export function createLocalSession(id: string, folderId?: string): LocalSession {
  const now = new Date().toISOString();
  return { id, folderId, title: "", description: "", messages: [], local: true, createdAt: now, updatedAt: now };
}

class DraftStore {
  private listeners = new Set<() => void>();
  constructor(private drafts: Record<string, SessionDraft>) {}
  get = () => this.drafts;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  set = (update: (previous: Record<string, SessionDraft>) => Record<string, SessionDraft>) => {
    const next = update(this.drafts);
    if (next === this.drafts) return;
    this.drafts = next;
    this.listeners.forEach(listener => listener());
  };
}

function createInitialWorkspaceSeed(location: ReturnType<typeof useLocation>) {
  const reload = readReloadDrafts();
  const persisted = readPersistedDrafts();
  const drafts: Record<string, SessionDraft> = {};
  const localSessions: LocalSession[] = [];

  if (persisted) {
    for (const [sessionId, record] of Object.entries(persisted.sessions)) {
      drafts[sessionId] = toSessionDraft(record);
    }
  }

  if (reload) {
    const reloadScopes = new Set<string>();
    for (const item of reload.localSessions) {
      const local = { ...createLocalSession(item.id, item.folderId), title: item.title ?? "" };
      localSessions.push(local);
      reloadScopes.add(item.folderId ?? defaultDraftScopeKey);
    }
    if (persisted) {
      for (const [scope, record] of Object.entries(persisted.newConversations)) {
        if (reloadScopes.has(scope)) continue;
        const id = localSessionIdForScope(scope);
        if (localSessions.some(item => item.id === id)) continue;
        localSessions.push({
          ...createLocalSession(id, scope === defaultDraftScopeKey ? undefined : scope),
          title: record.title ?? "",
        });
        drafts[id] = toSessionDraft(record);
      }
    }
    for (const [id, draft] of Object.entries(reload.drafts)) {
      drafts[id] = draft;
    }
  } else {
    const defaultRecord = persisted?.newConversations[defaultDraftScopeKey];
    localSessions.push({
      ...createLocalSession("local-initial"),
      title: defaultRecord?.title ?? "",
    });
    if (defaultRecord) drafts["local-initial"] = toSessionDraft(defaultRecord);
    if (persisted) {
      for (const [scope, record] of Object.entries(persisted.newConversations)) {
        if (scope === defaultDraftScopeKey) continue;
        const id = localSessionIdForScope(scope);
        localSessions.push({
          ...createLocalSession(id, scope),
          title: record.title ?? "",
        });
        drafts[id] = toSessionDraft(record);
      }
    }
  }

  const persistedSelectedLocalId = persisted?.activeNewConversationScope
    ? localSessionIdForScope(persisted.activeNewConversationScope)
    : undefined;
  const selectedSessionId = new URLSearchParams(location.search).get("session")
    || ((!location.state?.sessionLocal || localSessions.some(item => item.id === location.state?.sessionId)) ? location.state?.sessionId : undefined)
    || reload?.selectedSessionId
    || (persistedSelectedLocalId && localSessions.some(item => item.id === persistedSelectedLocalId) ? persistedSelectedLocalId : undefined)
    || "local-initial";

  return { persisted, drafts, localSessions, selectedSessionId };
}

function useWorkspaceState() {
  const location = useLocation();
  const client = useQueryClient();
  const gateway = useSessionGateway();
  const [seed] = useState(() => createInitialWorkspaceSeed(location));
  useEffect(clearReloadDrafts, []);
  const [draftStore] = useState(() => new DraftStore(seed.drafts));
  const [localSessions, setLocalSessions] = useState<LocalSession[]>(() => seed.localSessions);
  const [selectedSessionId, setSelectedSessionId] = useState<string>(() => seed.selectedSessionId);
  const persistedStateRef = useRef<PersistedDraftsState | undefined>(seed.persisted);
  const lastSerializedRef = useRef<string | null>(seed.persisted ? serializePersistedDrafts(seed.persisted) : null);
  const localSessionsRef = useRef(localSessions);
  localSessionsRef.current = localSessions;
  const selectedSessionIdRef = useRef(selectedSessionId);
  selectedSessionIdRef.current = selectedSessionId;
  const syncPersistedDraftsRef = useRef(() => {
    const nextState = buildPersistedDraftsState({
      localSessions: localSessionsRef.current,
      drafts: draftStore.get(),
      selectedSessionId: selectedSessionIdRef.current,
      previous: persistedStateRef.current,
    });
    const serialized = serializePersistedDrafts(nextState);
    if (serialized === lastSerializedRef.current) return;
    persistedStateRef.current = serialized ? nextState : undefined;
    lastSerializedRef.current = serialized;
    writePersistedDrafts(serialized);
  });
  useEffect(() => draftStore.subscribe(() => syncPersistedDraftsRef.current()), [draftStore]);
  useEffect(() => { syncPersistedDraftsRef.current(); }, [localSessions, selectedSessionId]);
  const selection = useRef(selectedSessionId);
  const creating = useRef(new Set<string>());
  const worktreeCreations = useRef(new Map<string, string>());
  const [creatingIds, setCreatingIds] = useState<Record<string, boolean>>({});
  const [creationErrors, setCreationErrors] = useState<Record<string, string | undefined>>({});
  const [creationErrorCodes, setCreationErrorCodes] = useState<Record<string, string | undefined>>({});
  const uploading = useRef(new Set<string>());
  const [uploadingIds, setUploadingIds] = useState<Record<string, boolean>>({});
  const [uploadErrors, setUploadErrors] = useState<Record<string, string | undefined>>({});
  const [deletedIds, setDeletedIds] = useState<Set<string>>(() => new Set());
  const [removedProjects, setRemovedProjects] = useState<Record<string, string[]>>({});
  const [openedProjects, setOpenedProjects] = useState<Pick<SessionInfo, "projectId" | "workspaceRoot" | "defaultContext">[]>([]);
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  const [diffSheetOpen, setDiffSheetOpen] = useState(false);
  const [diffSelectedPath, setDiffSelectedPath] = useState<string | null>(null);
  const [browserSheetOpen, setBrowserSheetOpen] = useState(false);
  const [backgroundTasksSheetOpen, setBackgroundTasksSheetOpen] = useState(false);
  const [selectedBackgroundTaskId, setSelectedBackgroundTaskId] = useState<string | null>(null);
  const dismissedBrowserSessions = useRef(new Set<string>());
  const dismissBrowserAutoOpen = (sessionId: string) => { dismissedBrowserSessions.current.add(sessionId); };
  const isBrowserAutoOpenDismissed = (sessionId: string) => dismissedBrowserSessions.current.has(sessionId);
  const [exportSessionId, setExportSessionId] = useState<string | undefined>(undefined);
  const [replacements, setReplacements] = useState<Record<string, string>>({});
  const [focusTarget, setFocusTarget] = useState<{ sessionId?: string; count: number }>({ count: 0 });
  const [visibleCanvasPanels, setVisibleCanvasPanels] = useState<ReadonlyMap<string, string>>(() => new Map());
  const setCanvasPanelSession = useCallback((panelId: string, sessionId: string | undefined) => {
    setVisibleCanvasPanels(previous => {
      if (sessionId === undefined) {
        if (!previous.has(panelId)) return previous;
        const next = new Map(previous);
        next.delete(panelId);
        return next;
      }
      if (previous.get(panelId) === sessionId) return previous;
      const next = new Map(previous);
      next.set(panelId, sessionId);
      return next;
    });
  }, []);
  const visibleSessionIds = useMemo<ReadonlySet<string>>(
    () => new Set(visibleCanvasPanels.values()),
    [visibleCanvasPanels],
  );
  const commands = useMemo(() => new SessionCommands(gateway, {
    get: id => client.getQueryData<SessionView>(sessionKeys.detail(id)),
    write: view => cacheSession(client, view),
    invalidateList: () => { void client.invalidateQueries({ queryKey: sessionKeys.list }); },
  }, (id, input, attachmentIds) => draftStore.set(previous => {
    const current = previous[id];
    if (!current) return previous;
    const textMatches = current.text === input
      || resolveDraftAttachmentRefs(current.text, current.attachments) === input;
    const sentSet = attachmentIds?.length ? new Set(attachmentIds) : undefined;
    const remainingAttachments = sentSet
      ? current.attachments.filter(item => !item.uploaded || !sentSet.has(item.uploaded.id))
      : current.attachments;
    if (!textMatches && remainingAttachments.length === current.attachments.length) return previous;
    return {
      ...previous,
      [id]: {
        ...current,
        text: textMatches ? "" : current.text,
        attachments: remainingAttachments,
      },
    };
  })), [client, gateway, draftStore]);
  return { localSessions, setLocalSessions, selectedSessionId, setSelectedSessionId, selection, creating, worktreeCreations,
    creatingIds, setCreatingIds, creationErrors, setCreationErrors, creationErrorCodes, setCreationErrorCodes, uploading, uploadingIds, setUploadingIds, uploadErrors, setUploadErrors,
    deletedIds, setDeletedIds, removedProjects, setRemovedProjects,
    openedProjects, setOpenedProjects, projectDialogOpen, setProjectDialogOpen, diffSheetOpen, setDiffSheetOpen, diffSelectedPath, setDiffSelectedPath, browserSheetOpen, setBrowserSheetOpen, backgroundTasksSheetOpen, setBackgroundTasksSheetOpen, selectedBackgroundTaskId, setSelectedBackgroundTaskId, dismissBrowserAutoOpen, isBrowserAutoOpenDismissed, exportSessionId, setExportSessionId, replacements, setReplacements,
    focusTarget, setFocusTarget, visibleSessionIds, setCanvasPanelSession, draftStore, commands };
}

const WorkspaceStateContext = createContext<ReturnType<typeof useWorkspaceState> | null>(null);
export function SessionWorkspaceProvider({ children }: PropsWithChildren) {
  const state = useWorkspaceState();
  return <WorkspaceStateContext value={state}>{children}</WorkspaceStateContext>;
}
export function useSharedWorkspace() {
  const state = useContext(WorkspaceStateContext);
  if (!state) throw new Error("WORKSPACE_STATE_REQUIRED");
  return state;
}
export function useOptionalSharedWorkspace() {
  return useContext(WorkspaceStateContext);
}
export function useWorkspaceDrafts(id?: string) {
  const { draftStore } = useSharedWorkspace();
  useSyncExternalStore(draftStore.subscribe, () => id ? draftStore.get()[id] ?? emptyDraft : draftStore.get());
  return { drafts: draftStore.get(), setDrafts: draftStore.set };
}
