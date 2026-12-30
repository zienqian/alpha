import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionFolder } from "./types";

const emptyOpenSessions: ReadonlySet<string> = new Set();

export function useSessionCompletions(
  folders: readonly SessionFolder[],
  openSessionIds: ReadonlySet<string> = emptyOpenSessions,
) {
  const previous = useRef(new Map<string, string | undefined>());
  const [completed, setCompleted] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    const statuses = new Map(folders.flatMap(folder => folder.sessions.map(session => [session.id, session.status] as const)));
    const finished = new Set<string>();
    for (const [id, status] of statuses) {
      if (previous.current.get(id) === "running" && status === "ready" && !openSessionIds.has(id)) {
        finished.add(id);
      }
    }
    previous.current = statuses;
    setCompleted(current => {
      const next = new Set(
        [...current].filter(id => statuses.has(id) && statuses.get(id) !== "running" && !openSessionIds.has(id)),
      );
      finished.forEach(id => next.add(id));
      return next.size === current.size && [...next].every(id => current.has(id)) ? current : next;
    });
  }, [folders, openSessionIds]);

  const markRead = useCallback((id: string) => {
    setCompleted(current => {
      if (!current.has(id)) return current;
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  }, []);

  const unreadCompleted = useMemo(() => {
    if (completed.size === 0 || openSessionIds.size === 0) return completed;
    let hasOpen = false;
    for (const id of openSessionIds) {
      if (completed.has(id)) {
        hasOpen = true;
        break;
      }
    }
    if (!hasOpen) return completed;
    const next = new Set(completed);
    for (const id of openSessionIds) next.delete(id);
    return next;
  }, [completed, openSessionIds]);

  return { completed: unreadCompleted, markRead };
}
