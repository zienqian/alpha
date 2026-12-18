import { useCallback, useEffect, useState } from "react";
import type { Session, SessionFolder } from "./types";

export type SidebarOrganizeMode = "projects" | "merged";
export type SidebarSortMode = "updated" | "manual";

export interface SidebarSortPreferences {
  organize: SidebarOrganizeMode;
  sort: SidebarSortMode;
  projectOrder: string[];
  sessionOrderByProject: Record<string, string[]>;
  mergedSessionOrder: string[];
}

export interface FlattenedSessionItem {
  session: Session;
  folder: SessionFolder;
}

export const SIDEBAR_SORT_STORAGE_KEY = "alphacode.sidebar.sort.v2";

export const DEFAULT_SIDEBAR_SORT: SidebarSortPreferences = {
  organize: "projects",
  sort: "updated",
  projectOrder: [],
  sessionOrderByProject: {},
  mergedSessionOrder: [],
};

export function isSidebarOrganizeMode(value: unknown): value is SidebarOrganizeMode {
  return value === "projects" || value === "merged";
}

export function isSidebarSortMode(value: unknown): value is SidebarSortMode {
  return value === "updated" || value === "manual";
}

function sanitizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function sanitizeIdListMap(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(value as Record<string, unknown>)) {
    if (!key) continue;
    const sanitized = sanitizeIdList(list);
    if (sanitized.length > 0) result[key] = sanitized;
  }
  return result;
}

export function parseSidebarSortPreferences(raw: string | null): SidebarSortPreferences {
  if (!raw) return DEFAULT_SIDEBAR_SORT;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return DEFAULT_SIDEBAR_SORT;
    const record = parsed as Record<string, unknown>;
    return {
      organize: isSidebarOrganizeMode(record.organize) ? record.organize : DEFAULT_SIDEBAR_SORT.organize,
      sort: isSidebarSortMode(record.sort) ? record.sort : DEFAULT_SIDEBAR_SORT.sort,
      projectOrder: sanitizeIdList(record.projectOrder),
      sessionOrderByProject: sanitizeIdListMap(record.sessionOrderByProject),
      mergedSessionOrder: sanitizeIdList(record.mergedSessionOrder),
    };
  } catch {
    return DEFAULT_SIDEBAR_SORT;
  }
}

export function loadSidebarSortPreferences(): SidebarSortPreferences {
  try {
    return parseSidebarSortPreferences(window.localStorage.getItem(SIDEBAR_SORT_STORAGE_KEY));
  } catch {
    return DEFAULT_SIDEBAR_SORT;
  }
}

export function saveSidebarSortPreferences(preferences: SidebarSortPreferences): void {
  try {
    window.localStorage.setItem(SIDEBAR_SORT_STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    // Keep in-memory preferences working if storage is unavailable.
  }
}

function compareText(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" });
}

function timestampValue(value?: string): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function compareTimestampsDesc(left?: string, right?: string): number {
  const leftMs = timestampValue(left);
  const rightMs = timestampValue(right);
  if (leftMs !== rightMs) return rightMs - leftMs;
  if (left === right) return 0;
  return (right ?? "").localeCompare(left ?? "");
}

function sessionUpdatedTimestamp(session: Session): string | undefined {
  return session.updatedAt ?? session.createdAt;
}

function compareSessionsByUpdated(left: Session, right: Session): number {
  return compareTimestampsDesc(sessionUpdatedTimestamp(left), sessionUpdatedTimestamp(right))
    || compareText(left.title, right.title)
    || left.id.localeCompare(right.id);
}

function latestFolderUpdated(folder: SessionFolder): string | undefined {
  let latest: string | undefined;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const session of folder.sessions) {
    const candidate = sessionUpdatedTimestamp(session);
    if (!candidate) continue;
    const ms = timestampValue(candidate);
    if (latest === undefined || ms > latestMs || (ms === latestMs && candidate > latest)) {
      latest = candidate;
      latestMs = ms;
    }
  }
  return latest;
}

function compareFoldersByUpdated(left: SessionFolder, right: SessionFolder): number {
  return compareTimestampsDesc(latestFolderUpdated(left), latestFolderUpdated(right))
    || compareText(left.name, right.name)
    || left.id.localeCompare(right.id);
}

function applyManualOrder<T>(
  items: readonly T[],
  getId: (item: T) => string,
  order: readonly string[],
  fallbackCompare: (left: T, right: T) => number,
  unseenPlacement: "start" | "end",
): T[] {
  if (order.length === 0) return [...items].sort(fallbackCompare);
  const indexById = new Map<string, number>();
  order.forEach((id, index) => indexById.set(id, index));
  return [...items].sort((left, right) => {
    const leftIndex = indexById.get(getId(left));
    const rightIndex = indexById.get(getId(right));
    if (leftIndex !== undefined && rightIndex !== undefined) return leftIndex - rightIndex;
    if (leftIndex !== undefined) return unseenPlacement === "start" ? 1 : -1;
    if (rightIndex !== undefined) return unseenPlacement === "start" ? -1 : 1;
    return fallbackCompare(left, right);
  });
}

export function sortSessions(
  sessions: readonly Session[],
  sort: SidebarSortMode,
  manualOrder: readonly string[] = [],
): Session[] {
  if (sort === "manual") {
    return applyManualOrder(sessions, session => session.id, manualOrder, compareSessionsByUpdated, "start");
  }
  return [...sessions].sort(compareSessionsByUpdated);
}

export function sortFolders(
  folders: readonly SessionFolder[],
  preferences: Pick<SidebarSortPreferences, "sort" | "projectOrder" | "sessionOrderByProject">,
): SessionFolder[] {
  const withSortedSessions = folders.map(folder => ({
    ...folder,
    sessions: sortSessions(
      folder.sessions,
      preferences.sort,
      preferences.sessionOrderByProject[folder.id],
    ),
  }));
  if (preferences.sort === "manual") {
    return applyManualOrder(
      withSortedSessions,
      folder => folder.id,
      preferences.projectOrder,
      compareFoldersByUpdated,
      "end",
    );
  }
  return withSortedSessions.sort(compareFoldersByUpdated);
}

export function flattenSortedSessions(
  folders: readonly SessionFolder[],
  preferences: Pick<SidebarSortPreferences, "sort" | "mergedSessionOrder">,
): FlattenedSessionItem[] {
  const items: FlattenedSessionItem[] = [];
  for (const folder of folders) {
    for (const session of folder.sessions) {
      items.push({ session, folder });
    }
  }
  if (preferences.sort === "manual") {
    return applyManualOrder(
      items,
      item => item.session.id,
      preferences.mergedSessionOrder,
      (left, right) => compareSessionsByUpdated(left.session, right.session),
      "start",
    );
  }
  return items.sort((left, right) => compareSessionsByUpdated(left.session, right.session));
}

export function reorderIds(
  currentIds: readonly string[],
  sourceId: string,
  targetId: string,
  position: "before" | "after",
): string[] {
  if (sourceId === targetId) return [...currentIds];
  if (!currentIds.includes(sourceId) || !currentIds.includes(targetId)) return [...currentIds];
  const remaining = currentIds.filter(id => id !== sourceId);
  const targetIndex = remaining.indexOf(targetId);
  if (targetIndex < 0) return [...currentIds];
  const insertAt = position === "before" ? targetIndex : targetIndex + 1;
  remaining.splice(insertAt, 0, sourceId);
  return remaining;
}

export function moveIdByOffset(
  currentIds: readonly string[],
  id: string,
  delta: -1 | 1,
): string[] {
  const index = currentIds.indexOf(id);
  const nextIndex = index + delta;
  if (index < 0 || nextIndex < 0 || nextIndex >= currentIds.length) return [...currentIds];
  const next = [...currentIds];
  const [moved] = next.splice(index, 1);
  if (moved !== undefined) next.splice(nextIndex, 0, moved);
  return next;
}

export function useSidebarSortPreferences() {
  const [preferences, setPreferencesState] = useState<SidebarSortPreferences>(loadSidebarSortPreferences);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SIDEBAR_SORT_STORAGE_KEY) return;
      setPreferencesState(parseSidebarSortPreferences(event.newValue));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const updatePreferences = useCallback((
    updater: Partial<SidebarSortPreferences> | ((previous: SidebarSortPreferences) => SidebarSortPreferences),
  ) => {
    setPreferencesState(previous => {
      const next: SidebarSortPreferences = typeof updater === "function"
        ? updater(previous)
        : { ...previous, ...updater };
      saveSidebarSortPreferences(next);
      return next;
    });
  }, []);

  return [preferences, updatePreferences] as const;
}
