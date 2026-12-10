import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { runGit } from "../personal/worktree";
import type { TeamRoomRecord } from "./contracts";
import type { TeamsStore } from "./store";

/** Explicit closure retries may encounter a worktree or branch already removed by
 * the previous attempt. Never substitute recursive filesystem deletion for Git. */
export async function cleanupChannelWorktree(room: TeamRoomRecord): Promise<void> {
  if (!room.worktreePath && !room.worktreeBranch) return;
  if (!room.workspaceRoot) throw new Error("WORKTREE_CLEANUP_REPO_UNAVAILABLE");
  const list = await runGit(room.workspaceRoot, ["worktree", "list", "--porcelain", "-z"]);
  if (list.exitCode !== 0) throw new Error("WORKTREE_CLEANUP_REPO_UNAVAILABLE");
  const entries = list.stdout.split("\0\0").filter(Boolean).map(block => {
    const fields = block.split("\0");
    return { path: fields.find(field => field.startsWith("worktree "))?.slice(9),
      branch: fields.find(field => field.startsWith("branch "))?.slice(7) };
  });
  const worktreePath = room.worktreePath;
  if (worktreePath) {
    // Server storage canonicalizes Windows paths to lowercase, while Git may
    // report their original casing. Preserve POSIX's case-sensitive identity.
    const pathKey = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
    const entry = entries.find(entry => entry.path && pathKey(entry.path) === pathKey(worktreePath));
    if (entry) {
      if (!room.worktreeBranch || entry.branch !== `refs/heads/${room.worktreeBranch}`) throw new Error("WORKTREE_BRANCH_CHANGED");
      const removed = await runGit(room.workspaceRoot, ["worktree", "remove", "--force", room.worktreePath]);
      if (removed.exitCode !== 0) throw new Error(`WORKTREE_REMOVE_FAILED: ${removed.stderr.trim()}`);
    } else {
      // A non-registered directory may have been recreated by the user. Keep it.
      const present = await lstat(room.worktreePath).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (present) throw new Error("WORKTREE_PATH_NOT_REGISTERED");
    }
  }
  if (room.worktreeBranch) {
    const ref = await runGit(room.workspaceRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${room.worktreeBranch}`]);
    if (ref.exitCode === 1) return;
    if (ref.exitCode !== 0) throw new Error("WORKTREE_BRANCH_STATE_UNAVAILABLE");
    const deleted = await runGit(room.workspaceRoot, ["branch", "-D", room.worktreeBranch]);
    if (deleted.exitCode !== 0) throw new Error(`WORKTREE_BRANCH_DELETE_FAILED: ${deleted.stderr.trim()}`);
  }
}

/** Startup repairs only SQLite; incomplete destructive cleanup requires another
 * explicit close/delete request. All journals are inspected, without pagination. */
export function recoverTeamClosures(store: TeamsStore, roomId?: string): void {
  for (const entry of store.listClosureJournals()) {
    if (roomId && entry.roomId !== roomId) continue;
    const room = store.getRoom(entry.roomId);
    if (!room) continue;
    if (entry.action === "delete" && entry.phase === "cleaned") {
      store.finishDeletion(room.id);
      continue;
    }
    const cleaned = entry.phase === "cleaned";
    store.settleClosureJournal(room.id, {
      status: entry.action === "closed" ? "closed"
        : room.status === "merged" || room.status === "closed" ? room.status : "failed",
      ...(entry.action === "closed" && room.ghPrNumber ? { ghPrState: "closed" as const } : {}),
      writeLockOwner: undefined,
      ...(cleaned ? { worktreePath: undefined, worktreeBranch: undefined } : {}),
    }, {
      id: `closure-recovery:${room.id}:${entry.action}:${entry.phase}`,
      roomId: room.id, authorKind: "system", authorId: "system", createdAt: new Date().toISOString(),
      content: cleaned ? "已恢复关闭结项，临时工作区已清理。"
        : `CHANNEL_CLEANUP_REQUIRED：上次${entry.action === "closed" ? "关闭" : "删除"}中断或清理失败。已停止自动执行并保留记录；检查后可再次${entry.action === "closed" ? "关闭或删除" : "删除"}以继续清理。工作区：${room.worktreePath ?? "无"}；分支：${room.worktreeBranch ?? "无"}`,
    }, cleaned);
  }
}
