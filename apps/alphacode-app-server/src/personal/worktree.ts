import { access, mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PersonalIsolationMode, PersonalTaskKind } from "./contracts";

const shortIdPattern = /^[a-z0-9_-]{4,24}$/;
const merges = new Map<string, Promise<unknown>>();

export interface MergeCheckpoint {
  readonly phase: "prepared" | "merged" | "cleaned";
  readonly repoRoot: string;
  readonly targetRef: string;
  readonly targetHead: string;
  readonly sourceHead: string;
}

interface MergeInput {
  workspaceRoot: string;
  worktreePath: string;
  worktreeBranch: string;
  commitMessage: string;
  /** Must durably persist before returning; exceptions stop further mutations. */
  checkpoint?: (checkpoint: MergeCheckpoint) => void;
}

export interface GitResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface WorkspaceAllocation {
  readonly isolationMode: PersonalIsolationMode;
  readonly executionCwd: string;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly baseCommit?: string;
}

export async function runGit(cwd: string, args: readonly string[]): Promise<GitResult> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function inspectGitRepo(workspaceRoot: string) {
  const top = await runGit(workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0 || !top.stdout.trim()) return undefined;
  const repoRoot = await realpath(top.stdout.trim()).catch(() => top.stdout.trim());
  const head = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (head.exitCode !== 0 || !head.stdout.trim()) return undefined;
  return { repoRoot, headCommit: head.stdout.trim() };
}

export async function allocateTaskWorkspace(input: {
  /** Legacy optional label retained for backward compatibility; isolation is determined solely by workspace type. */
  kind?: PersonalTaskKind;
  workspaceRoot: string;
  projectId?: string;
  shortId: string;
  worktreeBaseDir: string;
}): Promise<WorkspaceAllocation> {
  if (!shortIdPattern.test(input.shortId)) {
    throw Object.assign(new Error("INVALID_TASK_ID"), { code: "INVALID_TASK_ID" });
  }
  await mkdir(input.workspaceRoot, { recursive: true });
  const workspaceRoot = await realpath(input.workspaceRoot);

  const repo = await inspectGitRepo(workspaceRoot);
  if (!repo) {
    return { isolationMode: "personal_workspace", executionCwd: workspaceRoot };
  }

  const prefix = (input.projectId ?? "repo").replace(/[^a-z0-9]/gi, "").slice(0, 8) || "repo";
  const worktreePath = join(input.worktreeBaseDir, prefix, input.shortId);
  const worktreeBranch = `alphacode/alfi/${input.shortId}`;
  await mkdir(dirname(worktreePath), { recursive: true });
  const created = await runGit(repo.repoRoot, ["worktree", "add", "-b", worktreeBranch, worktreePath, repo.headCommit]);
  if (created.exitCode !== 0) {
    throw Object.assign(
      new Error(`WORKTREE_CREATE_FAILED: ${created.stderr.trim() || created.stdout.trim()}`),
      { code: "WORKTREE_CREATE_FAILED" },
    );
  }
  return {
    isolationMode: "git_worktree",
    executionCwd: await realpath(worktreePath).catch(() => worktreePath),
    worktreePath,
    worktreeBranch,
    baseCommit: repo.headCommit,
  };
}

export async function hasWorktreeChanges(worktreePath: string, baseCommit?: string): Promise<boolean> {
  const status = await runGit(worktreePath, ["status", "--porcelain"]);
  if (status.exitCode === 0 && status.stdout.trim().length > 0) return true;
  if (baseCommit) {
    const diff = await runGit(worktreePath, ["diff", "--stat", baseCommit]);
    if (diff.exitCode === 0 && diff.stdout.trim().length > 0) return true;
  }
  return false;
}

export async function listWorktreeChangedFiles(worktreePath: string, baseCommit?: string): Promise<string[]> {
  const files = new Set<string>();
  const status = await runGit(worktreePath, ["status", "--porcelain"]);
  if (status.exitCode === 0) {
    for (const rawLine of status.stdout.split(/\r?\n/)) {
      if (rawLine.length < 4) continue;
      const entry = rawLine.slice(3).trim();
      const target = entry.includes(" -> ") ? entry.split(" -> ").at(-1)?.trim() : entry;
      if (target) files.add(target.replace(/^"|"$/g, ""));
    }
  }
  if (baseCommit) {
    const diff = await runGit(worktreePath, ["diff", "--name-only", baseCommit]);
    if (diff.exitCode === 0) {
      for (const line of diff.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) files.add(trimmed);
      }
    }
  }
  return [...files].slice(0, 12);
}

export async function mergeTaskWorktree(input: MergeInput): Promise<{ ok: boolean; error?: string; cleanupError?: string }> {
  const repo = await inspectGitRepo(input.workspaceRoot);
  if (!repo) return { ok: false, error: "NOT_A_GIT_REPO" };

  // Different tasks (including projects registered from subdirectories) share
  // the target index. Keep its entire merge/abort/cleanup transaction serialized.
  const previous = merges.get(repo.repoRoot);
  const pending = (async () => {
    await previous?.catch(() => undefined);
    return mergeIntoWorkspace(repo.repoRoot, input);
  })();
  merges.set(repo.repoRoot, pending);
  try {
    return await pending;
  } finally {
    if (merges.get(repo.repoRoot) === pending) merges.delete(repo.repoRoot);
  }
}

async function fallbackIdentArgs(cwd: string): Promise<string[]> {
  const [name, email] = await Promise.all([
    runGit(cwd, ["config", "--get", "user.name"]),
    runGit(cwd, ["config", "--get", "user.email"]),
  ]);
  const args: string[] = [];
  if (name.exitCode !== 0 || !name.stdout.trim()) args.push("-c", "user.name=Alfi");
  if (email.exitCode !== 0 || !email.stdout.trim()) args.push("-c", "user.email=alfi@alphacode.local");
  return args;
}

async function mergeIntoWorkspace(repoRoot: string, input: MergeInput): Promise<{ ok: boolean; error?: string; cleanupError?: string }> {
  // Never abort somebody else's merge/rebase, or include their staged edits in
  // our merge commit. Recheck after acquiring the per-target lock.
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"]) {
    const path = await runGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-path", marker]);
    if (path.exitCode !== 0) return { ok: false, error: "TARGET_STATE_UNAVAILABLE" };
    if (await access(path.stdout.trim()).then(() => true, () => false)) return { ok: false, error: "TARGET_OPERATION_IN_PROGRESS" };
  }
  const targetStatus = await runGit(repoRoot, ["status", "--porcelain"]);
  if (targetStatus.exitCode !== 0) return { ok: false, error: "TARGET_STATUS_FAILED" };
  if (targetStatus.stdout.trim()) return { ok: false, error: "TARGET_WORKTREE_DIRTY" };

  // Commit any unstaged changes inside the isolated worktree first.
  const status = await runGit(input.worktreePath, ["status", "--porcelain"]);
  if (status.exitCode !== 0) return { ok: false, error: "WORKTREE_STATUS_FAILED" };
  const branch = await runGit(input.worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (branch.exitCode !== 0 || branch.stdout.trim() !== input.worktreeBranch) return { ok: false, error: "WORKTREE_BRANCH_CHANGED" };
  if (status.stdout.trim()) {
    const added = await runGit(input.worktreePath, ["add", "-A"]);
    if (added.exitCode !== 0) return { ok: false, error: added.stderr.trim() || "WORKTREE_STAGE_FAILED" };
    const commit = await runGit(input.worktreePath, [
      "-c", "user.name=Alfi",
      "-c", "user.email=alfi@alphacode.local",
      "commit", "-m", input.commitMessage,
    ]);
    if (commit.exitCode !== 0) {
      return { ok: false, error: commit.stderr.trim() || commit.stdout.trim() || "COMMIT_FAILED" };
    }
  }

  const targetRef = await runGit(repoRoot, ["symbolic-ref", "--quiet", "HEAD"]);
  const targetHead = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  const sourceHead = await runGit(input.worktreePath, ["rev-parse", "--verify", "HEAD"]);
  if (targetHead.exitCode !== 0 || sourceHead.exitCode !== 0) return { ok: false, error: "MERGE_HEAD_UNAVAILABLE" };
  // Detached HEAD has no stable ref to inspect after a crash / later checkout.
  if (input.checkpoint && targetRef.exitCode !== 0) return { ok: false, error: "MERGE_TARGET_DETACHED" };
  const checkpoint: MergeCheckpoint = { phase: "prepared", repoRoot, targetRef: targetRef.stdout.trim(),
    targetHead: targetHead.stdout.trim(), sourceHead: sourceHead.stdout.trim() };
  input.checkpoint?.(checkpoint);
  const identArgs = await fallbackIdentArgs(repoRoot);
  const merge = await runGit(repoRoot, [...identArgs, "merge", "--no-ff", "--no-edit", checkpoint.sourceHead]);
  if (merge.exitCode !== 0) {
    const mergeHead = await runGit(repoRoot, ["rev-parse", "--verify", "MERGE_HEAD"]);
    if (mergeHead.exitCode === 0) {
      const abort = await runGit(repoRoot, ["merge", "--abort"]);
      if (abort.exitCode !== 0) return { ok: false, error: `MERGE_ABORT_FAILED: ${abort.stderr.trim() || abort.stdout.trim()}` };
    }
    return { ok: false, error: merge.stderr.trim() || merge.stdout.trim() || "MERGE_CONFLICT" };
  }

  input.checkpoint?.({ ...checkpoint, phase: "merged" });
  try {
    await cleanupTaskWorktree({ workspaceRoot: repoRoot, worktreePath: input.worktreePath, worktreeBranch: input.worktreeBranch });
  } catch (error) {
    // The merge is already durable. A locked directory must not turn success
    // into a retryable merge or erase the remaining resource references.
    return { ok: true, cleanupError: error instanceof Error ? error.message : String(error) };
  }
  input.checkpoint?.({ ...checkpoint, phase: "cleaned" });
  return { ok: true };
}

export async function cleanupTaskWorktree(input: {
  workspaceRoot: string;
  worktreePath?: string;
  worktreeBranch?: string;
}): Promise<void> {
  if (!input.worktreePath && !input.worktreeBranch) return;
  const repo = await inspectGitRepo(input.workspaceRoot);
  if (!repo) throw new Error("WORKTREE_CLEANUP_REPO_UNAVAILABLE");
  if (input.worktreePath) {
    const removed = await runGit(repo.repoRoot, ["worktree", "remove", "--force", input.worktreePath]);
    if (removed.exitCode !== 0) throw new Error(`WORKTREE_REMOVE_FAILED: ${removed.stderr.trim() || removed.stdout.trim()}`);
  }
  if (input.worktreeBranch) {
    const deleted = await runGit(repo.repoRoot, ["branch", "-D", input.worktreeBranch]);
    if (deleted.exitCode !== 0) throw new Error(`WORKTREE_BRANCH_DELETE_FAILED: ${deleted.stderr.trim() || deleted.stdout.trim()}`);
  }
}
