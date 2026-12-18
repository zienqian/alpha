import type { TeamRoomView } from "./api";

const MAX_CACHED_ROOMS = 24;
const READ_MAP_KEY = "alphacode:teams:readAt:v1";

const roomCache = new Map<string, TeamRoomView>();
const unreadListeners = new Set<() => void>();

/**
 * Stale-while-revalidate in-memory cache for instant 0ms channel switching
 * without showing loading flashes when moving between active rooms.
 */
export function getCachedTeamRoom(roomId: string): TeamRoomView | undefined {
  return roomCache.get(roomId);
}

export function setCachedTeamRoom(roomId: string, view: TeamRoomView): void {
  const existing = roomCache.get(roomId);
  if (
    existing
    && existing.room.id === view.room.id
    && existing.instanceId === view.instanceId
    && view.sequence < existing.sequence
  ) {
    return;
  }
  roomCache.delete(roomId);
  roomCache.set(roomId, view);
  if (roomCache.size > MAX_CACHED_ROOMS) {
    const oldest = roomCache.keys().next().value;
    if (oldest) roomCache.delete(oldest);
  }
}

export function deleteCachedTeamRoom(roomId: string): void {
  roomCache.delete(roomId);
}

export function clearTeamRoomCache(): void {
  roomCache.clear();
}

function loadReadMap(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(READ_MAP_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

function saveReadMap(map: Record<string, string>): void {
  try {
    window.localStorage.setItem(READ_MAP_KEY, JSON.stringify(map));
  } catch {
    // Storage unavailable (private mode or test env).
  }
}

export function markTeamRoomRead(roomId: string, updatedAt?: string): void {
  const map = loadReadMap();
  const stamp = updatedAt ?? new Date().toISOString();
  if (map[roomId] === stamp) return;
  map[roomId] = stamp;
  saveReadMap(map);
  for (const listener of unreadListeners) listener();
}

export function isTeamRoomUnread(roomId: string, updatedAt: string, activeRoomId?: string): boolean {
  if (activeRoomId === roomId) return false;
  const map = loadReadMap();
  const lastRead = map[roomId];
  if (!lastRead) return false;
  const updatedMs = Date.parse(updatedAt);
  const readMs = Date.parse(lastRead);
  return Number.isFinite(updatedMs) && Number.isFinite(readMs) && updatedMs > readMs;
}

export function subscribeTeamUnread(listener: () => void): () => void {
  unreadListeners.add(listener);
  return () => unreadListeners.delete(listener);
}
