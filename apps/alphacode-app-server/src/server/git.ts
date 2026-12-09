import { lstat, readFile, rm, stat } from "node:fs/promises";
import { isAbsolute, posix, resolve, sep } from "node:path";

export type GitFileStatus = "modified" | "added" | "deleted" | "renamed" | "untracked" | "copied" | "unmerged";
export type GitFileAction = "stage" | "unstage" | "discard";

export interface GitFileActionInput {
  readonly action: GitFileAction;
  readonly path: string;
}

export interface GitChangedFile {
  path: string;
  status: GitFileStatus;
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  diff: string;
  truncated?: boolean;
}

export interface WorkspaceGitSnapshot {
  isGitRepo: boolean;
  workspaceRoot: string;
  branch?: string;
  headSha?: string;
  clean: boolean;
  totalAdditions: number;
  totalDeletions: number;
  files: GitChangedFile[];
  truncated: boolean;
}

export class GitActionError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.name = "GitActionError";
    this.status = status;
    this.code = code;
  }
}

const VALID_GIT_ACTIONS = new Set<string>(["stage", "unstage", "discard"]);

const MAX_FILES = 60;
const MAX_LINES_PER_FILE = 400;
const MAX_UNTRACKED_BYTES = 48 * 1024;
const GIT_TIMEOUT_MS = 8_000;

async function runGit(args: readonly string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn(["git", "-c", "core.quotepath=false", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* ignore */ }
    }, GIT_TIMEOUT_MS);
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { code: 127, stdout: "", stderr: "" };
  }
}

function normalizeGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function parsePorcelainStatus(stdout: string) {
  const entries: Array<{ path: string; status: GitFileStatus; staged: boolean; unstaged: boolean }> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const x = rawLine[0] ?? " ";
    const y = rawLine[1] ?? " ";
    let rawPath = rawLine.slice(3);
    if ((x === "R" || x === "C" || y === "R" || y === "C") && rawPath.includes(" -> ")) {
      rawPath = rawPath.slice(rawPath.lastIndexOf(" -> ") + 4);
    }
    const path = normalizeGitPath(rawPath);
    if (!path) continue;
    if (x === "?" && y === "?") {
      entries.push({ path, status: "untracked", staged: false, unstaged: true });
      continue;
    }
    const staged = x !== " " && x !== "?";
    const unstaged = y !== " " && y !== "?";
    let status: GitFileStatus = "modified";
    if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) status = "unmerged";
    else if (x === "R" || y === "R") status = "renamed";
    else if (x === "C" || y === "C") status = "copied";
    else if (x === "A" || y === "A") status = "added";
    else if (x === "D" || y === "D") status = "deleted";
    entries.push({ path, status, staged, unstaged });
  }
  return entries;
}

function parseNumstat(stdout: string, stats: Map<string, { additions: number; deletions: number }>) {
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? 0 : Number.parseInt(parts[0] ?? "0", 10) || 0;
    const removed = parts[1] === "-" ? 0 : Number.parseInt(parts[1] ?? "0", 10) || 0;
    const path = normalizeGitPath(parts.slice(2).join("\t"));
    const prev = stats.get(path) ?? { additions: 0, deletions: 0 };
    stats.set(path, { additions: prev.additions + added, deletions: prev.deletions + removed });
  }
}

function splitUnifiedDiffByFile(stdout: string): Map<string, string> {
  const byPath = new Map<string, string>();
  if (!stdout.trim()) return byPath;
  const chunks = stdout.split(/(?=^diff --git )/m).filter(chunk => chunk.trim().length > 0);
  for (const chunk of chunks) {
    const firstLine = chunk.split(/\r?\n/, 1)[0] ?? "";
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(firstLine);
    const path = match?.[2] ? normalizeGitPath(match[2]) : undefined;
    if (!path) continue;
    const existing = byPath.get(path);
    byPath.set(path, existing ? `${existing.trimEnd()}\n${chunk.trimEnd()}` : chunk.trimEnd());
  }
  return byPath;
}

function capDiffLines(diff: string): { diff: string; truncated: boolean } {
  const lines = diff.split(/\r?\n/);
  if (lines.length <= MAX_LINES_PER_FILE) return { diff, truncated: false };
  return { diff: lines.slice(0, MAX_LINES_PER_FILE).join("\n"), truncated: true };
}

async function readUntrackedPreview(workspaceRoot: string, relPath: string): Promise<{ diff: string; additions: number; truncated: boolean }> {
  const root = resolve(workspaceRoot);
  const fullPath = resolve(root, relPath);
  if (fullPath !== root && !fullPath.startsWith(`${root}${sep}`)) {
    return { diff: "", additions: 0, truncated: false };
  }
  try {
    const info = await stat(fullPath);
    if (!info.isFile()) return { diff: "", additions: 0, truncated: false };
    if (info.size > MAX_UNTRACKED_BYTES) {
      return {
        diff: `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,0 @@\n(File too large for inline preview: ${Math.ceil(info.size / 1024)} KB)`,
        additions: 0,
        truncated: true,
      };
    }
    const bytes = await readFile(fullPath);
    if (bytes.includes(0)) {
      return {
        diff: `--- /dev/null\n+++ b/${relPath}\nBinary file (${bytes.byteLength} bytes)`,
        additions: 0,
        truncated: false,
      };
    }
    const text = bytes.toString("utf8");
    const rawLines = text ? text.replace(/\r\n/g, "\n").split("\n") : [];
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
    const total = rawLines.length;
    const limited = rawLines.slice(0, MAX_LINES_PER_FILE);
    const header = `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${total} @@`;
    const body = limited.map(line => `+${line}`).join("\n");
    return {
      diff: body ? `${header}\n${body}` : header,
      additions: total,
      truncated: total > MAX_LINES_PER_FILE,
    };
  } catch {
    return { diff: "", additions: 0, truncated: false };
  }
}

export async function readWorkspaceGitSnapshot(workspaceRoot: string): Promise<WorkspaceGitSnapshot> {
  const probe = await runGit(["rev-parse", "--is-inside-work-tree"], workspaceRoot);
  if (probe.code !== 0 || probe.stdout.trim() !== "true") {
    return {
      isGitRepo: false,
      workspaceRoot,
      clean: true,
      totalAdditions: 0,
      totalDeletions: 0,
      files: [],
      truncated: false,
    };
  }

  const [branchRes, headRes, statusRes, unstagedNumRes, stagedNumRes, unstagedDiffRes, stagedDiffRes] = await Promise.all([
    runGit(["rev-parse", "--abbrev-ref", "HEAD"], workspaceRoot),
    runGit(["rev-parse", "--short", "HEAD"], workspaceRoot),
    runGit(["status", "--porcelain=v1", "-uall"], workspaceRoot),
    runGit(["diff", "--numstat", "--no-renames"], workspaceRoot),
    runGit(["diff", "--cached", "--numstat", "--no-renames"], workspaceRoot),
    runGit(["diff", "--no-color", "--unified=3"], workspaceRoot),
    runGit(["diff", "--cached", "--no-color", "--unified=3"], workspaceRoot),
  ]);

  const headSha = headRes.code === 0 ? headRes.stdout.trim() || undefined : undefined;
  let branch = branchRes.code === 0 ? branchRes.stdout.trim() : undefined;
  if (!branch || branch === "HEAD") {
    const symbolic = await runGit(["symbolic-ref", "--short", "HEAD"], workspaceRoot);
    branch = (symbolic.code === 0 ? symbolic.stdout.trim() : undefined) || headSha || "HEAD";
  }

  const entries = parsePorcelainStatus(statusRes.stdout);
  const stats = new Map<string, { additions: number; deletions: number }>();
  parseNumstat(stagedNumRes.stdout, stats);
  parseNumstat(unstagedNumRes.stdout, stats);

  const stagedDiffs = splitUnifiedDiffByFile(stagedDiffRes.stdout);
  const unstagedDiffs = splitUnifiedDiffByFile(unstagedDiffRes.stdout);

  const truncatedList = entries.length > MAX_FILES;
  const visibleEntries = entries.slice(0, MAX_FILES);

  const files: GitChangedFile[] = await Promise.all(visibleEntries.map(async entry => {
    if (entry.status === "untracked") {
      const preview = await readUntrackedPreview(workspaceRoot, entry.path);
      return {
        path: entry.path,
        status: entry.status,
        staged: false,
        unstaged: true,
        additions: preview.additions,
        deletions: 0,
        diff: preview.diff,
        ...(preview.truncated ? { truncated: true } : {}),
      };
    }
    const count = stats.get(entry.path) ?? { additions: 0, deletions: 0 };
    const combinedDiff = [stagedDiffs.get(entry.path), unstagedDiffs.get(entry.path)].filter(Boolean).join("\n");
    const capped = capDiffLines(combinedDiff);
    return {
      path: entry.path,
      status: entry.status,
      staged: entry.staged,
      unstaged: entry.unstaged,
      additions: count.additions,
      deletions: count.deletions,
      diff: capped.diff,
      ...(capped.truncated ? { truncated: true } : {}),
    };
  }));

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const file of files) {
    totalAdditions += file.additions;
    totalDeletions += file.deletions;
  }

  return {
    isGitRepo: true,
    workspaceRoot,
    branch,
    headSha,
    clean: entries.length === 0,
    totalAdditions,
    totalDeletions,
    files,
    truncated: truncatedList || files.some(file => file.truncated),
  };
}

function validateRelativeGitPath(workspaceRoot: string, rawPath: unknown): { relPath: string; fullPath: string } {
  if (typeof rawPath !== "string") {
    throw new GitActionError(400, "INVALID_PATH");
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 2048 || /[\0\r\n]/.test(trimmed)) {
    throw new GitActionError(400, "INVALID_PATH");
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-zA-Z]:/.test(trimmed) || isAbsolute(trimmed)) {
    throw new GitActionError(400, "INVALID_PATH");
  }
  const normalized = posix.normalize(trimmed.replace(/\\/g, "/"));
  if (
    !normalized
    || normalized === "."
    || normalized === ".."
    || normalized.startsWith("../")
    || normalized === ".git"
    || normalized.startsWith(".git/")
  ) {
    throw new GitActionError(400, "INVALID_PATH");
  }
  const root = resolve(workspaceRoot);
  const fullPath = resolve(root, normalized);
  if (!fullPath.startsWith(`${root}${sep}`)) {
    throw new GitActionError(400, "INVALID_PATH");
  }
  return { relPath: normalized, fullPath };
}

export async function applyWorkspaceGitFileAction(
  workspaceRoot: string,
  input: { readonly action: unknown; readonly path: unknown },
): Promise<WorkspaceGitSnapshot> {
  if (typeof input.action !== "string" || !VALID_GIT_ACTIONS.has(input.action)) {
    throw new GitActionError(400, "INVALID_GIT_ACTION");
  }
  const action = input.action as GitFileAction;
  const { relPath, fullPath } = validateRelativeGitPath(workspaceRoot, input.path);

  const probe = await runGit(["rev-parse", "--is-inside-work-tree"], workspaceRoot);
  if (probe.code !== 0 || probe.stdout.trim() !== "true") {
    throw new GitActionError(400, "NOT_A_GIT_REPO");
  }

  if (action === "stage") {
    const res = await runGit(["add", "--all", "--", relPath], workspaceRoot);
    if (res.code !== 0) {
      throw new GitActionError(422, "GIT_ACTION_FAILED", res.stderr.trim() || "Failed to stage file");
    }
    return readWorkspaceGitSnapshot(workspaceRoot);
  }

  if (action === "unstage") {
    const hasHead = (await runGit(["rev-parse", "--verify", "HEAD"], workspaceRoot)).code === 0;
    const res = hasHead
      ? await runGit(["reset", "HEAD", "--", relPath], workspaceRoot)
      : await runGit(["rm", "--cached", "--quiet", "--", relPath], workspaceRoot);
    if (res.code !== 0) {
      throw new GitActionError(422, "GIT_ACTION_FAILED", res.stderr.trim() || "Failed to unstage file");
    }
    return readWorkspaceGitSnapshot(workspaceRoot);
  }

  // discard: revert tracked files (staged or unstaged) back to HEAD, or remove untracked / staged-new files safely.
  const statusRes = await runGit(["status", "--porcelain=v1", "-uall", "--", relPath], workspaceRoot);
  const entries = parsePorcelainStatus(statusRes.stdout);
  const matching = entries.find(entry => entry.path === relPath);

  if (!matching) {
    return readWorkspaceGitSnapshot(workspaceRoot);
  }

  if (matching.status === "untracked") {
    try {
      const info = await lstat(fullPath);
      if (info.isDirectory()) {
        throw new GitActionError(400, "INVALID_PATH", "Refusing to discard a directory");
      }
      await rm(fullPath, { force: true });
    } catch (error) {
      if (error instanceof GitActionError) throw error;
      throw new GitActionError(422, "GIT_ACTION_FAILED", "Failed to remove untracked file");
    }
    return readWorkspaceGitSnapshot(workspaceRoot);
  }

  const inHead = (await runGit(["cat-file", "-e", `HEAD:${relPath}`], workspaceRoot)).code === 0;
  if (inHead) {
    if (matching.staged) {
      const resetRes = await runGit(["reset", "HEAD", "--", relPath], workspaceRoot);
      if (resetRes.code !== 0) {
        throw new GitActionError(422, "GIT_ACTION_FAILED", resetRes.stderr.trim() || "Failed to reset staged file");
      }
    }
    const checkoutRes = await runGit(["checkout", "--", relPath], workspaceRoot);
    if (checkoutRes.code !== 0) {
      throw new GitActionError(422, "GIT_ACTION_FAILED", checkoutRes.stderr.trim() || "Failed to restore file");
    }
    return readWorkspaceGitSnapshot(workspaceRoot);
  }

  // Staged brand-new file that does not exist in HEAD yet.
  const rmRes = await runGit(["rm", "-f", "--", relPath], workspaceRoot);
  if (rmRes.code !== 0) {
    throw new GitActionError(422, "GIT_ACTION_FAILED", rmRes.stderr.trim() || "Failed to discard staged new file");
  }
  return readWorkspaceGitSnapshot(workspaceRoot);
}
