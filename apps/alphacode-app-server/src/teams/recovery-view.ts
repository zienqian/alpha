import type { TeamChannelRecovery, TeamRoomRecord } from "./contracts";
import type { TeamsStore } from "./store";

export function channelRecovery(store: TeamsStore, room: TeamRoomRecord): TeamChannelRecovery | undefined {
  const merge = store.listMergeJournals().find(entry => entry.roomId === room.id)?.checkpoint;
  const closure = store.listClosureJournals().find(entry => entry.roomId === room.id);
  const operation = merge ? { action: "merge" as const, phase: merge.phase } : closure;
  if (!operation) return undefined;
  return {
    action: operation.action,
    phase: operation.phase,
    workspaceRoot: merge?.repoRoot ?? room.workspaceRoot,
    worktreePath: room.worktreePath,
    worktreeBranch: room.worktreeBranch,
    ...(merge ? { targetRef: merge.targetRef, targetHead: merge.targetHead, sourceHead: merge.sourceHead } : {}),
  };
}

/** Recovery entries stay discoverable even when archived or older than the recent-room window. */
export function listRecoveryChannels(store: TeamsStore): { rooms: TeamRoomRecord[]; pending: Set<string> } {
  const pending = new Set([...store.listMergeJournals(), ...store.listClosureJournals()].map(entry => entry.roomId));
  const rooms = new Map(store.listRooms({ kind: "channel", limit: 100 }).map(room => [room.id, room]));
  for (const id of pending) {
    if (rooms.has(id)) continue;
    const room = store.getRoom(id);
    if (room?.kind === "channel") rooms.set(id, room);
  }
  return { rooms: [...rooms.values()], pending };
}
