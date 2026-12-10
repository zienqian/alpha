import type { TeamsStore } from "./store";

/** Deliver committed merge worklogs without re-running Git, models or notices.
 * Synchronous file writes/acknowledgements cannot interleave with room deletion
 * in this service. A pending delete must never recreate already removed files. */
export function recoverTeamWorklogs(store: TeamsStore, onlyRoomId?: string): void {
  const deleting = new Set(store.listClosureJournals().filter(entry => entry.action === "delete").map(entry => entry.roomId));
  for (const pending of store.listPendingWorklogs(onlyRoomId)) {
    const { roomId, employeeId, entry } = pending;
    if (deleting.has(roomId) || store.getRoom(roomId)?.status !== "merged") continue;
    try {
      store.appendWorklog(employeeId, entry);
      store.completeWorklog(roomId, employeeId);
    } catch (error) {
      // One broken employee directory must not starve other members/channels.
      const id = `worklog-pending:${roomId}:${employeeId}`;
      if (!store.getMessage(id)) store.appendMessage({ id, roomId, authorKind: "system", authorId: "system",
        content: `WORKLOG_RECOVERY_PENDING：成员 ${employeeId} 的履历暂未保存；合并已完成，服务将自动重试补记。请检查该成员目录的文件权限与磁盘空间。\n${String(error).slice(0, 500)}`,
        createdAt: new Date().toISOString() });
    }
  }
}
