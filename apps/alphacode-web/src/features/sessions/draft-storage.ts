import { stripAttachmentRefsForPlainText } from "@/lib/attachment-refs";
import type { InteractionMode, PermissionMode, ReasoningEffort } from "./api";
import type { SessionDraft } from "./use-session-workspace";
import type { LocalSession } from "./workspace-state";

export const persistedDraftsKey = "alphacode-session-drafts-v1";
export const defaultDraftScopeKey = "";
const localDraftPrefix = "local-draft-";
const maxPersistedEntries = 100;
const maxDraftTextLength = 100_000;

const validPermissionModes = new Set<PermissionMode>(["ask", "auto", "full"]);
const validInteractionModes = new Set<InteractionMode>(["default", "plan"]);
const validReasoningEfforts = new Set<ReasoningEffort>(["off", "minimal", "low", "medium", "high", "xhigh"]);
const creationRequestIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;

export interface PersistedDraftRecord {
  text: string;
  permissionMode?: PermissionMode;
  interactionMode?: InteractionMode;
  modelId?: string;
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
  creationRequestId?: string;
  initialSetup?: { title?: string };
  title?: string;
  updatedAt: number;
}

export interface PersistedDraftsState {
  version: 1;
  activeNewConversationScope?: string;
  sessions: Record<string, PersistedDraftRecord>;
  newConversations: Record<string, PersistedDraftRecord>;
}

export function localSessionIdForScope(scope: string): string {
  return scope === defaultDraftScopeKey ? "local-initial" : `${localDraftPrefix}${scope}`;
}

export function toSessionDraft(record: PersistedDraftRecord): SessionDraft {
  return {
    text: record.text,
    attachments: [],
    ...(record.permissionMode ? { permissionMode: record.permissionMode } : {}),
    ...(record.interactionMode ? { interactionMode: record.interactionMode } : {}),
    ...(record.modelId ? { modelId: record.modelId } : {}),
    ...(record.providerId ? { providerId: record.providerId } : {}),
    ...(record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {}),
    ...(record.creationRequestId ? { creationRequestId: record.creationRequestId } : {}),
    ...(record.initialSetup ? { initialSetup: { ...record.initialSetup } } : {}),
  };
}

function sameDraftRecordContent(a: PersistedDraftRecord | undefined, b: PersistedDraftRecord): boolean {
  if (!a) return false;
  return a.text === b.text
    && a.permissionMode === b.permissionMode
    && a.interactionMode === b.interactionMode
    && a.modelId === b.modelId
    && a.providerId === b.providerId
    && a.reasoningEffort === b.reasoningEffort
    && a.creationRequestId === b.creationRequestId
    && a.title === b.title
    && (a.initialSetup === undefined) === (b.initialSetup === undefined)
    && a.initialSetup?.title === b.initialSetup?.title;
}

function toPersistedRecord(
  draft: SessionDraft | undefined,
  title: string | undefined,
  previous: PersistedDraftRecord | undefined,
  now: number,
): PersistedDraftRecord | undefined {
  if (!draft && !title?.trim()) return undefined;
  const rawText = draft ? stripAttachmentRefsForPlainText(draft.text) : "";
  const text = rawText.length > maxDraftTextLength ? rawText.slice(0, maxDraftTextLength) : rawText;
  const normalizedTitle = title?.trim() ? title : undefined;
  if (!text.trim() && !draft?.initialSetup && !normalizedTitle) return undefined;
  const candidate: PersistedDraftRecord = {
    text,
    ...(draft?.permissionMode && validPermissionModes.has(draft.permissionMode) ? { permissionMode: draft.permissionMode } : {}),
    ...(draft?.interactionMode && validInteractionModes.has(draft.interactionMode) ? { interactionMode: draft.interactionMode } : {}),
    ...(draft?.modelId?.trim() ? { modelId: draft.modelId.trim() } : {}),
    ...(draft?.providerId?.trim() ? { providerId: draft.providerId.trim() } : {}),
    ...(draft?.reasoningEffort && validReasoningEfforts.has(draft.reasoningEffort) ? { reasoningEffort: draft.reasoningEffort } : {}),
    ...(draft?.creationRequestId && creationRequestIdPattern.test(draft.creationRequestId) ? { creationRequestId: draft.creationRequestId } : {}),
    ...(draft?.initialSetup ? { initialSetup: draft.initialSetup.title ? { title: draft.initialSetup.title } : {} } : {}),
    ...(normalizedTitle ? { title: normalizedTitle } : {}),
    updatedAt: now,
  };
  if (sameDraftRecordContent(previous, candidate) && previous) {
    return { ...candidate, updatedAt: previous.updatedAt };
  }
  return candidate;
}

function parsePersistedDraftRecord(value: unknown): PersistedDraftRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.text !== "string") return undefined;
  const updatedAt = typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) ? item.updatedAt : 0;
  const permissionMode = typeof item.permissionMode === "string" && validPermissionModes.has(item.permissionMode as PermissionMode)
    ? (item.permissionMode as PermissionMode)
    : undefined;
  const interactionMode = typeof item.interactionMode === "string" && validInteractionModes.has(item.interactionMode as InteractionMode)
    ? (item.interactionMode as InteractionMode)
    : undefined;
  const modelId = typeof item.modelId === "string" && item.modelId.trim() ? item.modelId.trim() : undefined;
  const providerId = typeof item.providerId === "string" && item.providerId.trim() ? item.providerId.trim() : undefined;
  const reasoningEffort = typeof item.reasoningEffort === "string" && validReasoningEfforts.has(item.reasoningEffort as ReasoningEffort)
    ? (item.reasoningEffort as ReasoningEffort)
    : undefined;
  const creationRequestId = typeof item.creationRequestId === "string" && creationRequestIdPattern.test(item.creationRequestId)
    ? item.creationRequestId
    : undefined;
  let initialSetup: { title?: string } | undefined;
  if (item.initialSetup !== undefined) {
    if (!item.initialSetup || typeof item.initialSetup !== "object" || Array.isArray(item.initialSetup)) return undefined;
    const rawTitle = (item.initialSetup as Record<string, unknown>).title;
    if (rawTitle !== undefined && typeof rawTitle !== "string") return undefined;
    initialSetup = rawTitle ? { title: rawTitle } : {};
  }
  const title = typeof item.title === "string" && item.title.trim() ? item.title : undefined;
  const text = item.text.length > maxDraftTextLength ? item.text.slice(0, maxDraftTextLength) : item.text;
  if (!text.trim() && !initialSetup && !title) return undefined;
  return {
    text,
    ...(permissionMode ? { permissionMode } : {}),
    ...(interactionMode ? { interactionMode } : {}),
    ...(modelId ? { modelId } : {}),
    ...(providerId ? { providerId } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(creationRequestId ? { creationRequestId } : {}),
    ...(initialSetup ? { initialSetup } : {}),
    ...(title ? { title } : {}),
    updatedAt,
  };
}

export function buildPersistedDraftsState(params: {
  localSessions: readonly LocalSession[];
  drafts: Readonly<Record<string, SessionDraft>>;
  selectedSessionId: string;
  previous?: PersistedDraftsState;
  now?: number;
}): PersistedDraftsState {
  const { localSessions, drafts, selectedSessionId, previous, now = Date.now() } = params;
  const localIds = new Set(localSessions.map(session => session.id));
  const newConversations: Record<string, PersistedDraftRecord> = {};
  const orderedLocals = [
    ...localSessions.filter(session => session.id === selectedSessionId),
    ...localSessions.filter(session => session.id !== selectedSessionId),
  ];

  for (const session of orderedLocals) {
    const scope = session.folderId ?? defaultDraftScopeKey;
    if (newConversations[scope]) continue;
    const record = toPersistedRecord(drafts[session.id], session.title, previous?.newConversations[scope], now);
    if (record) newConversations[scope] = record;
  }

  const sessions: Record<string, PersistedDraftRecord> = {};
  for (const [id, draft] of Object.entries(drafts)) {
    if (localIds.has(id) || id.startsWith("local-")) continue;
    const record = toPersistedRecord(draft, undefined, previous?.sessions[id], now);
    if (record) sessions[id] = record;
  }

  const selectedLocal = localSessions.find(session => session.id === selectedSessionId);
  const selectedScope = selectedLocal ? (selectedLocal.folderId ?? defaultDraftScopeKey) : undefined;
  const activeNewConversationScope = selectedScope && selectedScope !== defaultDraftScopeKey && newConversations[selectedScope]
    ? selectedScope
    : undefined;

  const allEntries: Array<{ bucket: "sessions" | "newConversations"; key: string; updatedAt: number; protected: boolean }> = [
    ...Object.entries(sessions).map(([key, record]) => ({
      bucket: "sessions" as const,
      key,
      updatedAt: record.updatedAt,
      protected: key === selectedSessionId,
    })),
    ...Object.entries(newConversations).map(([key, record]) => ({
      bucket: "newConversations" as const,
      key,
      updatedAt: record.updatedAt,
      protected: selectedScope === key,
    })),
  ];

  if (allEntries.length > maxPersistedEntries) {
    const evictable = allEntries
      .filter(entry => !entry.protected)
      .sort((a, b) => a.updatedAt - b.updatedAt);
    let excess = allEntries.length - maxPersistedEntries;
    for (const entry of evictable) {
      if (excess <= 0) break;
      if (entry.bucket === "sessions") delete sessions[entry.key];
      else delete newConversations[entry.key];
      excess--;
    }
  }

  return {
    version: 1,
    ...(activeNewConversationScope ? { activeNewConversationScope } : {}),
    sessions,
    newConversations,
  };
}

export function readPersistedDrafts(): PersistedDraftsState | undefined {
  try {
    const raw = localStorage.getItem(persistedDraftsKey);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const candidate = parsed as Record<string, unknown>;
    if (candidate.version !== 1) return undefined;
    const sessions: Record<string, PersistedDraftRecord> = {};
    if (candidate.sessions && typeof candidate.sessions === "object" && !Array.isArray(candidate.sessions)) {
      for (const [id, entry] of Object.entries(candidate.sessions as Record<string, unknown>)) {
        if (!id || id.startsWith("local-")) continue;
        const parsedRecord = parsePersistedDraftRecord(entry);
        if (parsedRecord) sessions[id] = parsedRecord;
      }
    }
    const newConversations: Record<string, PersistedDraftRecord> = {};
    if (candidate.newConversations && typeof candidate.newConversations === "object" && !Array.isArray(candidate.newConversations)) {
      for (const [scope, entry] of Object.entries(candidate.newConversations as Record<string, unknown>)) {
        const parsedRecord = parsePersistedDraftRecord(entry);
        if (parsedRecord) newConversations[scope] = parsedRecord;
      }
    }
    const activeNewConversationScope = typeof candidate.activeNewConversationScope === "string"
      && candidate.activeNewConversationScope !== defaultDraftScopeKey
      && Boolean(newConversations[candidate.activeNewConversationScope])
      ? candidate.activeNewConversationScope
      : undefined;
    if (Object.keys(sessions).length === 0 && Object.keys(newConversations).length === 0) return undefined;
    return {
      version: 1,
      ...(activeNewConversationScope ? { activeNewConversationScope } : {}),
      sessions,
      newConversations,
    };
  } catch {
    return undefined;
  }
}

export function serializePersistedDrafts(state: PersistedDraftsState): string | null {
  if (Object.keys(state.sessions).length === 0 && Object.keys(state.newConversations).length === 0) {
    return null;
  }
  return JSON.stringify(state);
}

export function writePersistedDrafts(serialized: string | null): boolean {
  try {
    if (serialized === null) localStorage.removeItem(persistedDraftsKey);
    else localStorage.setItem(persistedDraftsKey, serialized);
    return true;
  } catch {
    return false;
  }
}

export function clearPersistedDrafts(): void {
  try {
    localStorage.removeItem(persistedDraftsKey);
  } catch {
    // Storage may be disabled.
  }
}
