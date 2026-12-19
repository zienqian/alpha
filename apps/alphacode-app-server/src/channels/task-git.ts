import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cleanupTaskWorktree, runGit } from "../personal/worktree";
import { createGhBridge, type GhBridge } from "../teams/gh-bridge";

export interface TaskWorktreeInitResult {
  readonly ok: boolean;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly baseCommit?: string;
  readonly error?: string;
}

export interface TaskPrCreateResult {
  readonly ok: boolean;
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly state?: "open" | "merged" | "closed";
  readonly localOnly?: boolean;
  readonly message: string;
}

export interface TaskPrSyncResult {
  readonly ok: boolean;
  readonly state?: "open" | "merged" | "closed";
  readonly mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  readonly cleanedWorktree?: boolean;
  readonly message: string;
}

async function inspectGitRepo(workspaceRoot: string) {
  const top = await runGit(workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0 || !top.stdout.trim()) return undefined;
  const repoRoot = await realpath(top.stdout.trim()).catch(() => top.stdout.trim());
  const head = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (head.exitCode !== 0 || !head.stdout.trim()) return undefined;
  return { repoRoot, headCommit: head.stdout.trim() };
}

export async function initTaskWorktree(input: {
  readonly workspaceRoot: string;
  readonly worktreeBaseDir: string;
  readonly taskKey: string;
}): Promise<TaskWorktreeInitResult> {
  const repo = await inspectGitRepo(input.workspaceRoot);
  if (!repo) {
    return { ok: false, error: "NOT_A_GIT_REPO: 当前工作区不是有效的 Git 仓库，无需创建 Worktree。" };
  }
  const slug = input.taskKey.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  const worktreeBranch = `alphacode/task/${slug}`;
  const worktreePath = join(input.worktreeBaseDir, slug);
  await mkdir(dirname(worktreePath), { recursive: true });

  // Reuse existing branch or create fresh branch off HEAD
  const branchExists = await runGit(repo.repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${worktreeBranch}`]);
  const args = branchExists.exitCode === 0
    ? ["worktree", "add", worktreePath, worktreeBranch]
    : ["worktree", "add", "-b", worktreeBranch, worktreePath, repo.headCommit];

  const created = await runGit(repo.repoRoot, args);
  if (created.exitCode !== 0) {
    return { ok: false, error: `WORKTREE_ADD_FAILED: ${created.stderr.trim() || created.stdout.trim()}` };
  }

  return {
    ok: true,
    worktreePath,
    worktreeBranch,
    baseCommit: repo.headCommit,
  };
}

export async function commitAndCreateTaskPr(input: {
  readonly worktreePath: string;
  readonly branch: string;
  readonly taskKey: string;
  readonly title: string;
  readonly body: string;
  readonly ghBridge?: GhBridge;
}): Promise<TaskPrCreateResult> {
  const status = await runGit(input.worktreePath, ["status", "--porcelain"]);
  if (status.exitCode === 0 && status.stdout.trim()) {
    await runGit(input.worktreePath, ["add", "-A"]);
    const committed = await runGit(input.worktreePath, ["commit", "-m", `feat(${input.taskKey}): ${input.title}`]);
    if (committed.exitCode !== 0) {
      return { ok: false, message: `本地提交失败：${committed.stderr.trim() || committed.stdout.trim()}` };
    }
  }

  const gh = input.ghBridge ?? createGhBridge();
  const available = await gh.isAvailable(input.worktreePath).catch(() => false);
  if (!available) {
    return {
      ok: true,
      localOnly: true,
      message: `已在本地隔离分支 ${input.branch} 完成提交（未检测到可用 gh 登录或 GitHub 远端，保留本地分支供人工合并）。`,
    };
  }

  const created = await gh.pushAndCreatePr({
    cwd: input.worktreePath,
    branch: input.branch,
    title: `[${input.taskKey}] ${input.title}`,
    body: input.body,
    labels: ["alphacode-task"],
  });
  if (!created) {
    return { ok: false, message: `推送分支 ${input.branch} 或创建 GitHub PR 失败，请检查远端权限。` };
  }
  return {
    ok: true,
    prNumber: created.number,
    prUrl: created.url,
    state: "open",
    message: `已创建 PR #${created.number}（${created.url}）。`,
  };
}

export async function syncTaskPrStatus(input: {
  readonly workspaceRoot: string;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly prNumber: number;
  readonly ghBridge?: GhBridge;
}): Promise<TaskPrSyncResult> {
  const gh = input.ghBridge ?? createGhBridge();
  const inspectCwd = input.worktreePath ?? input.workspaceRoot;
  const info = await gh.inspectPr(inspectCwd, input.prNumber);
  if (!info) {
    return { ok: false, message: `无法查询 PR #${input.prNumber} 状态。` };
  }
  const state = info.state === "MERGED" ? "merged" : info.state === "CLOSED" ? "closed" : "open";
  let cleanedWorktree = false;
  if ((state === "merged" || state === "closed") && input.worktreePath && input.worktreeBranch) {
    await cleanupTaskWorktree({
      workspaceRoot: input.workspaceRoot,
      worktreePath: input.worktreePath,
      worktreeBranch: input.worktreeBranch,
    }).catch(() => undefined);
    cleanedWorktree = true;
  }
  return {
    ok: true,
    state,
    mergeable: info.mergeable,
    cleanedWorktree,
    message: state === "merged"
      ? `PR #${input.prNumber} 已合并${cleanedWorktree ? "，本地 Worktree 已自动清理" : ""}。`
      : state === "closed"
        ? `PR #${input.prNumber} 已关闭${cleanedWorktree ? "，本地 Worktree 已清理" : ""}。`
        : `PR #${input.prNumber} 当前仍为 Open（mergeable=${info.mergeable}）。`,
  };
}
