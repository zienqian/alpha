import { useCallback, useState } from "react";
import type { SessionFolder } from "./types";

const emptyOpenSessions: ReadonlySet<string> = new Set();

interface CompletionTracker {
  readonly folders: readonly SessionFolder[] | undefined;
  readonly openSessionIds: ReadonlySet<string> | undefined;
  readonly statuses: ReadonlyMap<string, string | undefined>;
  readonly completed: ReadonlySet<string>;
}

function advanceCompletions(
  previous: CompletionTracker,
  folders: readonly SessionFolder[],
  openSessionIds: ReadonlySet<string>,
): CompletionTracker {
  if (previous.folders === folders && previous.openSessionIds === openSessionIds) {
    return previous;
  }
  const statuses = new Map(
    folders.flatMap(folder => folder.sessions.map(session => [session.id, session.status] as const)),
  );
  const next = new Set<string>();
  for (const id of previous.completed) {
    if (statuses.has(id) && statuses.get(id) !== "running" && !openSessionIds.has(id)) {
      next.add(id);
    }
  }
  for (const [id, status] of statuses) {
    if (previous.statuses.get(id) === "running" && status === "ready" && !openSessionIds.has(id)) {
      next.add(id);
    }
  }
  const unchanged = next.size === previous.completed.size && [...next].every(id => previous.completed.has(id));
  return {
    folders,
    openSessionIds,
    statuses,
    completed: unchanged ? previous.completed : next,
  };
}

export function useSessionCompletions(
  folders: readonly SessionFolder[],
  openSessionIds: ReadonlySet<string> = emptyOpenSessions,
) {
  const [trackerState, setTrackerState] = useState<CompletionTracker>(() =>
    advanceCompletions(
      { folders: undefined, openSessionIds: undefined, statuses: new Map(), completed: new Set() },
      folders,
      openSessionIds,
    ),
  );
  const tracker = advanceCompletions(trackerState, folders, openSessionIds);
  if (tracker !== trackerState) {
    setTrackerState(tracker);
  }

  const markRead = useCallback((id: string) => {
    setTrackerState(previous => {
      if (!previous.completed.has(id)) return previous;
      const next = new Set(previous.completed);
      next.delete(id);
      return { ...previous, completed: next };
    });
  }, []);

  return { completed: tracker.completed, markRead };
}
