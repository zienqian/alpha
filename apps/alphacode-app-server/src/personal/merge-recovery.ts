import { access } from "node:fs/promises";
import type { PersonalStore } from "./store";
import { runGit, type MergeCheckpoint } from "./worktree";

async function inspectPrepared(checkpoint: MergeCheckpoint): Promise<"merged" | "retry" | "uncertain"> {
  const { repoRoot, targetRef, targetHead, sourceHead } = checkpoint;
  if (!targetRef.startsWith("refs/heads/")) return "uncertain";
  const target = await runGit(repoRoot, ["rev-parse", "--verify", targetRef]);
  if (target.exitCode !== 0) return "uncertain";
  const containsSource = await runGit(repoRoot, ["merge-base", "--is-ancestor", sourceHead, target.stdout.trim()]);
  const containsBase = await runGit(repoRoot, ["merge-base", "--is-ancestor", targetHead, target.stdout.trim()]);
  if (containsSource.exitCode === 0 && containsBase.exitCode === 0) return "merged";
  // A merge interrupted inside Git may leave a conflict / index lock. Never
  // abort it during startup: another client could have adopted that operation.
  if (containsSource.exitCode !== 1 || target.stdout.trim() !== targetHead) return "uncertain";
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "index.lock"]) {
    const path = await runGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-path", marker]);
    if (path.exitCode !== 0 || await access(path.stdout.trim()).then(() => true, () => false)) return "uncertain";
  }
  return "retry";
}

/** Shared read-only reconciliation for both personal tasks and team channels. */
export async function inspectMergeCheckpoint(checkpoint: MergeCheckpoint): Promise<"merged" | "retry" | "uncertain"> {
  if (!["prepared", "merged", "cleaned"].includes(checkpoint.phase)
    || !checkpoint.repoRoot || !checkpoint.targetRef?.startsWith("refs/heads/")
    || !/^[0-9a-f]{40,64}$/.test(checkpoint.targetHead) || !/^[0-9a-f]{40,64}$/.test(checkpoint.sourceHead)) {
    throw new Error("INVALID_MERGE_JOURNAL");
  }
  return checkpoint.phase === "prepared" ? inspectPrepared(checkpoint) : "merged";
}

/** Read Git facts, repair only SQLite. Startup never merges, aborts or deletes. */
export async function recoverPersonalMerges(store: PersonalStore, onlyTaskId?: string): Promise<void> {
  for (const { taskId, checkpoint } of store.listMergeJournals()) {
    if (onlyTaskId !== undefined && taskId !== onlyTaskId) continue;
    const task = store.getTask(taskId);
    if (!task) continue;
    try {
      const outcome = await inspectMergeCheckpoint(checkpoint);
      if (outcome === "merged") {
        store.settleMergeJournal(taskId, {
          status: "completed", pendingConfirm: null,
          ...(checkpoint.phase === "cleaned" ? { worktreePath: null, worktreeBranch: null } : {}),
          resultSummary: `${task.resultSummary ? `${task.resultSummary}\n` : ""}已恢复合并结项。${checkpoint.phase === "cleaned"
            ? "临时工作区已清理。" : "改动已合入原目标分支；临时工作区清理可能未完成，保留资源记录供检查。"}`,
        });
      } else if (outcome === "retry" && task.pendingConfirm?.kind === "merge_worktree") {
        store.settleMergeJournal(taskId, { status: "waiting_confirm", resultSummary: "上次合并在完成前中断，原目标分支未变化；请重新确认或保留分支。" });
      } else {
        store.updateTask(taskId, { status: "interrupted", resultSummary: "MERGE_RECOVERY_REQUIRED：无法确定上次合并结果，请检查原目标分支、Git 操作现场及任务工作区；未自动重放或清理。" });
      }
    } catch (error) {
      store.updateTask(taskId, { status: "interrupted", resultSummary: `MERGE_RECOVERY_REQUIRED：${error instanceof Error ? error.message : String(error)}` });
    }
  }
}
