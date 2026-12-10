import { randomUUID } from "node:crypto";
import { inspectMergeCheckpoint } from "../personal/merge-recovery";
import type { TeamsStore } from "./store";

/** Repair only the database. Never replay Git, clean a worktree or call a model. */
export async function recoverTeamMerges(store: TeamsStore, onlyRoomId?: string): Promise<void> {
  for (const { roomId, checkpoint } of store.listMergeJournals()) {
    if (onlyRoomId !== undefined && roomId !== onlyRoomId) continue;
    const room = store.getRoom(roomId);
    if (!room) continue;
    const message = (content: string) => ({ id: randomUUID(), roomId,
      authorKind: "system" as const, authorId: "system", content, createdAt: new Date().toISOString() });
    try {
      const outcome = await inspectMergeCheckpoint(checkpoint);
      if (outcome === "merged") {
        store.settleMergeJournal(roomId, { status: "merged", writeLockOwner: undefined,
          ...(checkpoint.phase === "cleaned" ? { worktreePath: undefined, worktreeBranch: undefined } : {}) },
        message(`已恢复本地合并结项，改动已合入 ${checkpoint.targetRef}。${checkpoint.phase === "cleaned"
          ? "临时工作区已清理。" : `清理可能未完成，保留工作区供检查：${room.worktreePath ?? "未知"}`}`));
      } else if (outcome === "retry") {
        store.settleMergeJournal(roomId, { status: "waiting_pr", writeLockOwner: undefined },
          message("上次本地合并在完成前中断，原目标分支未变化；已保留工作区，可以重新结项。"));
      } else {
        throw new Error("无法确定上次合并结果，请检查原目标分支和 Git 操作现场，处理后在频道中重新对账。");
      }
    } catch (error) {
      store.updateRoom(roomId, { status: "failed", writeLockOwner: undefined });
      const id = `merge-recovery:${roomId}:${checkpoint.sourceHead}:${checkpoint.phase}`;
      if (!store.getMessage(id)) store.appendMessage({ ...message(`MERGE_RECOVERY_REQUIRED：${error instanceof Error ? error.message : String(error)}\n`
        + `原仓库：${checkpoint.repoRoot}；目标：${checkpoint.targetRef}；原目标 SHA：${checkpoint.targetHead}；来源 SHA：${checkpoint.sourceHead}；阶段：${checkpoint.phase}；工作区：${room.worktreePath}`), id });
    }
  }
}
