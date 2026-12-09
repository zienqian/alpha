import { mkdir, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PersonalIsolationMode, PersonalTaskKind } from "./contracts";

const shortIdPattern = /^[a-z0-9_-]{4,24}$/;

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
  kind: PersonalTaskKind;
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

  if (input.kind === "personal_doc") {
    return { isolationMode: "personal_workspace", executionCwd: workspaceRoot };
  }
  if (input.kind === "research") {
    return { isolationMode: "shared_readonly", executionCwd: workspaceRoot };
  }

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

export async function mergeTaskWorktree(input: {
  workspaceRoot: string;
  worktreePath: string;
  worktreeBranch: string;
  commitMessage: string;
}): Promise<{ ok: boolean; error?: string }> {
  const repo = await inspectGitRepo(input.workspaceRoot);
  if (!repo) return { ok: false, error: "NOT_A_GIT_REPO" };

  // Commit any unstaged changes inside the isolated worktree first.
  const status = await runGit(input.worktreePath, ["status", "--porcelain"]);
  if (status.exitCode === 0 && status.stdout.trim()) {
    await runGit(input.worktreePath, ["add", "-A"]);
    const commit = await runGit(input.worktreePath, [
      "-c", "user.name=Alfi",
      "-c", "user.email=alfi@alphacode.local",
      "commit", "-m", input.commitMessage,
    ]);
    if (commit.exitCode !== 0 && !commit.stdout.includes("nothing to commit")) {
      return { ok: false, error: commit.stderr.trim() || commit.stdout.trim() || "COMMIT_FAILED" };
    }
  }

  const merge = await runGit(repo.repoRoot, ["merge", "--no-ff", "--no-edit", input.worktreeBranch]);
  if (merge.exitCode !== 0) {
    await runGit(repo.repoRoot, ["merge", "--abort"]).catch(() => undefined);
    return { ok: false, error: merge.stderr.trim() || merge.stdout.trim() || "MERGE_CONFLICT" };
  }

  await cleanupTaskWorktree({
    workspaceRoot: repo.repoRoot,
    worktreePath: input.worktreePath,
    worktreeBranch: input.worktreeBranch,
  });
  return { ok: true };
}

export async function cleanupTaskWorktree(input: {
  workspaceRoot: string;
  worktreePath?: string;
  worktreeBranch?: string;
}): Promise<void> {
  if (!input.worktreePath && !input.worktreeBranch) return;
  const repo = await inspectGitRepo(input.workspaceRoot);
  if (repo && input.worktreePath) {
    await runGit(repo.repoRoot, ["worktree", "remove", "--force", input.worktreePath]).catch(() => undefined);
    await runGit(repo.repoRoot, ["worktree", "prune"]).catch(() => undefined);
  }
  if (input.worktreePath) {
    await rm(input.worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
  }
  if (repo && input.worktreeBranch) {
    await runGit(repo.repoRoot, ["branch", "-D", input.worktreeBranch]).catch(() => undefined);
  }
}
