import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { MergeSessionWorktreeResult, SessionWorktree, SessionWorktreeStatus } from "../chat/contracts";

export type { MergeSessionWorktreeResult, SessionWorktree, SessionWorktreeStatus };

export type SessionWorktreeErrorCode =
  | "NOT_A_GIT_REPO"
  | "WORKTREE_NO_COMMITS"
  | "INVALID_WORKTREE_NAME"
  | "WORKTREE_BRANCH_EXISTS"
  | "WORKTREE_CREATE_FAILED"
  | "WORKTREE_NOT_FOUND"
  | "WORKTREE_TARGET_DIRTY"
  | "WORKTREE_COMMIT_FAILED"
  | "WORKTREE_MERGE_CONFLICT";

export class WorktreeError extends Error {
  readonly status: number;
  readonly code: SessionWorktreeErrorCode;

  constructor(status: number, code: SessionWorktreeErrorCode, message?: string) {
    super(message ?? code);
    this.name = "WorktreeError";
    this.status = status;
    this.code = code;
  }
}

interface GitResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runGit(cwd: string, args: readonly string[]): Promise<GitResult> {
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

async function inspectGitRepo(workspaceRoot: string): Promise<{
  readonly repoRoot: string;
  readonly headCommit?: string;
  readonly currentBranch?: string;
} | undefined> {
  if (!existsSync(workspaceRoot)) return undefined;
  const top = await runGit(workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0 || !top.stdout.trim()) return undefined;
  const repoRoot = await realpath(top.stdout.trim()).catch(() => top.stdout.trim());
  const head = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  const headCommit = head.exitCode === 0 && head.stdout.trim() ? head.stdout.trim() : undefined;
  const sym = await runGit(repoRoot, ["symbolic-ref", "--short", "HEAD"]);
  const currentBranch = sym.exitCode === 0 && sym.stdout.trim() ? sym.stdout.trim() : undefined;
  return { repoRoot, headCommit, currentBranch };
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,47}$/;

export function sanitizeWorktreeSlug(raw?: string): { readonly slug: string; readonly explicit: boolean } {
  if (raw === undefined || !raw.trim()) {
    return { slug: `wt-${randomUUID().slice(0, 8)}`, explicit: false };
  }
  const stripped = raw.trim().replace(/^alphacode\//i, "").replace(/\s+/g, "-").toLowerCase();
  if (
    !SLUG_PATTERN.test(stripped)
    || stripped.includes("..")
    || stripped.endsWith(".lock")
    || stripped.endsWith(".")
  ) {
    throw new WorktreeError(400, "INVALID_WORKTREE_NAME");
  }
  return { slug: stripped, explicit: true };
}

export async function createSessionWorktree(input: {
  readonly workspaceRoot: string;
  readonly worktreeBaseDir: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly name?: string;
  /** Must durably record the chosen resources before Git can create them. */
  readonly onPrepared?: (worktree: SessionWorktree) => void | Promise<void>;
}): Promise<SessionWorktree> {
  const { slug, explicit } = sanitizeWorktreeSlug(input.name);
  const resolvedRoot = await realpath(input.workspaceRoot).catch(() => input.workspaceRoot);
  const repo = await inspectGitRepo(resolvedRoot);
  if (!repo) {
    throw new WorktreeError(400, "NOT_A_GIT_REPO");
  }
  if (!repo.headCommit) {
    throw new WorktreeError(400, "WORKTREE_NO_COMMITS");
  }

  let branch = `alphacode/${slug}`;
  const branchCheck = await runGit(repo.repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (branchCheck.exitCode === 0) {
    if (explicit) {
      throw new WorktreeError(409, "WORKTREE_BRANCH_EXISTS");
    }
    branch = `alphacode/${slug}-${randomUUID().slice(0, 4)}`;
  }

  const projectPrefix = input.projectId.replace(/[^a-z0-9]/gi, "").slice(0, 12) || "project";
  const sessionSuffix = input.sessionId.replace(/[^a-z0-9]/gi, "").slice(0, 8) || randomUUID().slice(0, 8);
  const worktreePath = join(input.worktreeBaseDir, projectPrefix, `${slug}-${sessionSuffix}`);
  await mkdir(dirname(worktreePath), { recursive: true });
  const prepared: SessionWorktree = {
    path: join(await realpath(dirname(worktreePath)), basename(worktreePath)),
    branch,
    ...(repo.currentBranch ? { baseBranch: repo.currentBranch } : {}),
    baseCommit: repo.headCommit,
    repoRoot: repo.repoRoot,
    createdAt: new Date().toISOString(),
  };
  await input.onPrepared?.(prepared);

  const created = await runGit(repo.repoRoot, ["worktree", "add", "-b", branch, prepared.path, repo.headCommit]);
  if (created.exitCode !== 0) {
    throw new WorktreeError(
      500,
      "WORKTREE_CREATE_FAILED",
      created.stderr.trim() || created.stdout.trim() || "WORKTREE_CREATE_FAILED",
    );
  }

  return prepared;
}

export type WorktreeRecoveryReason = "verified" | "repository_unavailable" | "repository_mismatch"
  | "path_unavailable" | "path_mismatch" | "registration_missing" | "locked" | "detached"
  | "prunable" | "branch_mismatch" | "git_check_failed" | "checkout_mismatch"
  | "repository_metadata_mismatch" | "history_mismatch";

/** Read-only evidence. It is a point-in-time diagnosis, never authorization to skip a later check. */
export async function diagnoseSessionWorktree(
  prepared: SessionWorktree,
  workspaceRoot: string,
): Promise<WorktreeRecoveryReason> {
  const samePath = (a: string, b: string) => process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase() : a === b;
  const repo = await inspectGitRepo(workspaceRoot);
  const path = await realpath(prepared.path).catch(() => undefined);
  if (!repo) return "repository_unavailable";
  if (!samePath(repo.repoRoot, prepared.repoRoot)) return "repository_mismatch";
  if (!path) return "path_unavailable";
  if (!samePath(path, prepared.path)) return "path_mismatch";
  const listing = await runGit(repo.repoRoot, ["worktree", "list", "--porcelain", "-z"]);
  if (listing.exitCode !== 0) return "git_check_failed";
  let registered = false;
  for (const block of listing.stdout.split("\0\0")) {
    const fields = block.split("\0");
    const listedPath = fields.find(field => field.startsWith("worktree "))?.slice(9);
    if (!listedPath) continue;
    const canonical = await realpath(listedPath).catch(() => undefined);
    if (!canonical || !samePath(canonical, path)) continue;
    if (fields.some(field => /^locked( |$)/.test(field))) return "locked";
    if (fields.some(field => /^prunable( |$)/.test(field))) return "prunable";
    if (fields.includes("detached")) return "detached";
    if (fields.includes("bare")) return "checkout_mismatch";
    if (!fields.includes(`branch refs/heads/${prepared.branch}`)) return "branch_mismatch";
    registered = true;
    break;
  }
  if (!registered) return "registration_missing";
  // A stale registration or copied .git file must not attach another repository.
  const [top, common, rootCommon, branch, ancestor] = await Promise.all([
    runGit(path, ["rev-parse", "--show-toplevel"]),
    runGit(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    runGit(repo.repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    runGit(path, ["symbolic-ref", "HEAD"]),
    runGit(path, ["merge-base", "--is-ancestor", prepared.baseCommit, "HEAD"]),
  ]);
  if ([top, common, rootCommon, branch].some(result => result.exitCode !== 0)) return "git_check_failed";
  if (branch.stdout.trim() !== `refs/heads/${prepared.branch}`) return "branch_mismatch";
  if (ancestor.exitCode === 1) return "history_mismatch";
  if (ancestor.exitCode !== 0) return "git_check_failed";
  const [actualTop, actualCommon, expectedCommon] = await Promise.all(
    [top.stdout, common.stdout, rootCommon.stdout].map(value => realpath(value.trim()).catch(() => undefined)),
  );
  if (!actualTop || !samePath(actualTop, path)) return "checkout_mismatch";
  if (!actualCommon || !expectedCommon || !samePath(actualCommon, expectedCommon)) return "repository_metadata_mismatch";
  return "verified";
}

/** Read-only reconciliation: never recreates a missing or ambiguous checkout. */
export async function recoverSessionWorktree(
  prepared: SessionWorktree,
  workspaceRoot: string,
): Promise<SessionWorktree | undefined> {
  return await diagnoseSessionWorktree(prepared, workspaceRoot) === "verified" ? prepared : undefined;
}

export async function inspectSessionWorktree(worktree: SessionWorktree): Promise<SessionWorktreeStatus> {
  const repo = await inspectGitRepo(worktree.repoRoot);
  const repoBranch = repo?.currentBranch;
  const exists = existsSync(worktree.path);
  if (!exists) {
    return {
      exists: false,
      branch: worktree.branch,
      baseBranch: worktree.baseBranch,
      repoBranch,
      dirtyFiles: 0,
      aheadCount: 0,
      merged: Boolean(worktree.mergedAt),
      cleanedUp: Boolean(worktree.cleanedUpAt),
    };
  }

  const [sym, status, ahead] = await Promise.all([
    runGit(worktree.path, ["symbolic-ref", "--short", "HEAD"]),
    runGit(worktree.path, ["status", "--porcelain"]),
    runGit(worktree.path, ["rev-list", "--count", `${worktree.baseCommit}..HEAD`]),
  ]);

  const branch = sym.exitCode === 0 && sym.stdout.trim() ? sym.stdout.trim() : worktree.branch;
  const dirtyFiles = status.exitCode === 0
    ? status.stdout.split(/\r?\n/).filter(line => line.trim().length > 0).length
    : 0;
  const parsedAhead = ahead.exitCode === 0 ? Number.parseInt(ahead.stdout.trim(), 10) : 0;
  const aheadCount = Number.isSafeInteger(parsedAhead) && parsedAhead > 0 ? parsedAhead : 0;

  let merged = Boolean(worktree.mergedAt);
  if (!merged && aheadCount > 0 && repo && dirtyFiles === 0) {
    const ancestor = await runGit(repo.repoRoot, ["merge-base", "--is-ancestor", branch, "HEAD"]);
    merged = ancestor.exitCode === 0;
  }

  return {
    exists: true,
    branch,
    baseBranch: worktree.baseBranch,
    repoBranch,
    dirtyFiles,
    aheadCount,
    merged,
    cleanedUp: Boolean(worktree.cleanedUpAt),
  };
}

async function fallbackIdentArgs(cwd: string): Promise<string[]> {
  const [name, email] = await Promise.all([
    runGit(cwd, ["config", "--get", "user.name"]),
    runGit(cwd, ["config", "--get", "user.email"]),
  ]);
  const args: string[] = [];
  if (name.exitCode !== 0 || !name.stdout.trim()) args.push("-c", "user.name=AlphaCode");
  if (email.exitCode !== 0 || !email.stdout.trim()) args.push("-c", "user.email=alphacode@local");
  return args;
}

export async function mergeSessionWorktree(
  worktree: SessionWorktree,
  options: { readonly commitMessage?: string; readonly cleanup?: boolean } = {},
): Promise<MergeSessionWorktreeResult> {
  if (!existsSync(worktree.path)) {
    throw new WorktreeError(409, "WORKTREE_NOT_FOUND");
  }
  const repo = await inspectGitRepo(worktree.repoRoot);
  if (!repo) {
    throw new WorktreeError(400, "NOT_A_GIT_REPO");
  }

  // Never merge into a dirty primary checkout with tracked staged/unstaged changes.
  const targetDirty = await runGit(repo.repoRoot, ["status", "--porcelain", "--untracked-files=no"]);
  if (targetDirty.exitCode === 0 && targetDirty.stdout.trim().length > 0) {
    throw new WorktreeError(409, "WORKTREE_TARGET_DIRTY");
  }

  let autoCommitted = false;
  const wtStatus = await runGit(worktree.path, ["status", "--porcelain"]);
  if (wtStatus.exitCode === 0 && wtStatus.stdout.trim().length > 0) {
    const add = await runGit(worktree.path, ["add", "-A"]);
    if (add.exitCode !== 0) {
      throw new WorktreeError(500, "WORKTREE_COMMIT_FAILED", add.stderr.trim() || add.stdout.trim());
    }
    const message = (options.commitMessage?.trim() || `chore(worktree): apply changes from ${worktree.branch}`).slice(0, 200);
    const commit = await runGit(worktree.path, [
      "-c", "user.name=AlphaCode",
      "-c", "user.email=alphacode@local",
      "commit", "-m", message,
    ]);
    if (commit.exitCode !== 0 && !commit.stdout.includes("nothing to commit")) {
      throw new WorktreeError(500, "WORKTREE_COMMIT_FAILED", commit.stderr.trim() || commit.stdout.trim());
    }
    autoCommitted = !commit.stdout.includes("nothing to commit");
  }

  const branchSym = await runGit(worktree.path, ["symbolic-ref", "--short", "HEAD"]);
  const activeBranch = branchSym.exitCode === 0 && branchSym.stdout.trim() ? branchSym.stdout.trim() : worktree.branch;

  const unmerged = await runGit(repo.repoRoot, ["rev-list", "--count", `HEAD..${activeBranch}`]);
  const unmergedCount = unmerged.exitCode === 0 ? Number.parseInt(unmerged.stdout.trim(), 10) : 0;
  let alreadyUpToDate = false;
  let mergeCommit: string | undefined;

  if (Number.isSafeInteger(unmergedCount) && unmergedCount === 0) {
    alreadyUpToDate = true;
  } else {
    const identArgs = await fallbackIdentArgs(repo.repoRoot);
    const merge = await runGit(repo.repoRoot, [...identArgs, "merge", "--no-ff", "--no-edit", activeBranch]);
    if (merge.exitCode !== 0) {
      await runGit(repo.repoRoot, ["merge", "--abort"]).catch(() => undefined);
      throw new WorktreeError(409, "WORKTREE_MERGE_CONFLICT", merge.stderr.trim() || merge.stdout.trim());
    }
    const head = await runGit(repo.repoRoot, ["rev-parse", "--short", "HEAD"]);
    if (head.exitCode === 0 && head.stdout.trim()) mergeCommit = head.stdout.trim();
  }

  let cleanedUp = false;
  if (options.cleanup) {
    await removeSessionWorktree({ ...worktree, branch: activeBranch }, { deleteBranch: true });
    cleanedUp = true;
  }

  return {
    merged: true,
    alreadyUpToDate,
    autoCommitted,
    cleanedUp,
    targetBranch: repo.currentBranch,
    mergeCommit,
  };
}

export async function removeSessionWorktree(
  worktree: Pick<SessionWorktree, "repoRoot" | "path" | "branch">,
  options: { readonly deleteBranch?: boolean } = {},
): Promise<void> {
  const repo = await inspectGitRepo(worktree.repoRoot);
  if (repo && worktree.path) {
    await runGit(repo.repoRoot, ["worktree", "remove", "--force", worktree.path]).catch(() => undefined);
    await runGit(repo.repoRoot, ["worktree", "prune"]).catch(() => undefined);
  }
  if (worktree.path && existsSync(worktree.path)) {
    await rm(worktree.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => undefined);
  }
  if (repo && worktree.branch && options.deleteBranch !== false) {
    await runGit(repo.repoRoot, ["branch", "-D", worktree.branch]).catch(() => undefined);
  }
}

export function parseSessionWorktree(value: unknown): SessionWorktree | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const path = typeof record.path === "string" && record.path.trim() ? record.path : undefined;
  const branch = typeof record.branch === "string" && record.branch.trim() ? record.branch : undefined;
  const baseCommit = typeof record.baseCommit === "string" && record.baseCommit.trim() ? record.baseCommit : undefined;
  const repoRoot = typeof record.repoRoot === "string" && record.repoRoot.trim() ? record.repoRoot : undefined;
  const createdAt = typeof record.createdAt === "string" && record.createdAt.trim() ? record.createdAt : undefined;
  if (!path || !branch || !baseCommit || !repoRoot || !createdAt) return undefined;
  const baseBranch = typeof record.baseBranch === "string" && record.baseBranch.trim() ? record.baseBranch : undefined;
  const mergedAt = typeof record.mergedAt === "string" && record.mergedAt.trim() ? record.mergedAt : undefined;
  const cleanedUpAt = typeof record.cleanedUpAt === "string" && record.cleanedUpAt.trim() ? record.cleanedUpAt : undefined;
  return {
    path,
    branch,
    ...(baseBranch ? { baseBranch } : {}),
    baseCommit,
    repoRoot,
    createdAt,
    ...(mergedAt ? { mergedAt } : {}),
    ...(cleanedUpAt ? { cleanedUpAt } : {}),
  };
}

export function serializeSessionWorktree(worktree: SessionWorktree): Record<string, string> {
  return {
    path: worktree.path,
    branch: worktree.branch,
    ...(worktree.baseBranch ? { baseBranch: worktree.baseBranch } : {}),
    baseCommit: worktree.baseCommit,
    repoRoot: worktree.repoRoot,
    createdAt: worktree.createdAt,
    ...(worktree.mergedAt ? { mergedAt: worktree.mergedAt } : {}),
    ...(worktree.cleanedUpAt ? { cleanedUpAt: worktree.cleanedUpAt } : {}),
  };
}
