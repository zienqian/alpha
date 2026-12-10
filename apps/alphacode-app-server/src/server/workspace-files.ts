import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";

export type WorkspaceFileGitStatus = "modified" | "added" | "renamed" | "untracked";

export interface WorkspaceFileEntry {
  path: string;
  gitStatus?: WorkspaceFileGitStatus;
  staged?: boolean;
  matchIndices?: readonly number[];
}

export interface WorkspaceFileSearchResult {
  files: WorkspaceFileEntry[];
  totalIndexed: number;
  truncated: boolean;
  isGitRepo: boolean;
}

export interface SearchWorkspaceFilesOptions {
  readonly query?: string;
  readonly limit?: number;
  readonly refresh?: boolean;
}

interface GitFileInfo {
  readonly status: WorkspaceFileGitStatus;
  readonly staged: boolean;
}

interface CachedWorkspaceIndex {
  readonly files: readonly string[];
  readonly truncated: boolean;
  readonly isGitRepo: boolean;
  readonly gitStatuses: ReadonlyMap<string, GitFileInfo>;
  readonly cachedAt: number;
}

const IGNORED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  ".nx",
  ".cache",
  ".next",
  ".turbo",
  "coverage",
  "build",
  ".venv",
  "__pycache__",
  "target",
]);

const MAX_INDEXED_FILES = 15_000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const INDEX_TTL_MS = 5_000;
const MAX_CACHE_ENTRIES = 16;
const SUBPROCESS_TIMEOUT_MS = 3_000;

const indexCache = new Map<string, CachedWorkspaceIndex>();

export function clearWorkspaceFileCache(workspaceRoot?: string): void {
  if (workspaceRoot) indexCache.delete(workspaceRoot);
  else indexCache.clear();
}

function normalizeRelativePath(raw: string): string | undefined {
  const normalized = raw.replaceAll("\\", "/").replace(/^\.\//, "").trim();
  if (!normalized || normalized.startsWith("/") || normalized.includes("\0")) return undefined;
  const parts = normalized.split("/");
  if (parts.some(part => part === "..")) return undefined;
  return normalized;
}

async function runQuickCommand(cmd: readonly string[], cwd: string): Promise<{ code: number; stdout: string } | undefined> {
  try {
    const proc = Bun.spawn([...cmd], { cwd, stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* ignore */ }
    }, SUBPROCESS_TIMEOUT_MS);
    try {
      const [stdout, code] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ]);
      return { code, stdout };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return undefined;
  }
}

async function listViaRipgrep(workspaceRoot: string, maxFiles: number): Promise<{ files: string[]; truncated: boolean } | undefined> {
  const res = await runQuickCommand(
    ["rg", "--files", "--hidden", "--glob", "!.git", "--glob", "!node_modules"],
    workspaceRoot,
  );
  if (!res || (res.code !== 0 && res.code !== 1)) return undefined;
  const files: string[] = [];
  let truncated = false;
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const cleaned = normalizeRelativePath(rawLine);
    if (!cleaned) continue;
    if (files.length >= maxFiles) {
      truncated = true;
      break;
    }
    files.push(cleaned);
  }
  return { files, truncated };
}

async function listViaWalk(workspaceRoot: string, maxFiles: number): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  let truncated = false;
  const queue: string[] = [workspaceRoot];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) break;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) queue.push(fullPath);
      } else if (entry.isFile()) {
        if (files.length >= maxFiles) {
          truncated = true;
          return { files, truncated };
        }
        const cleaned = normalizeRelativePath(relative(workspaceRoot, fullPath));
        if (cleaned) files.push(cleaned);
      }
    }
  }
  return { files, truncated };
}

export function parseGitPorcelainZ(stdout: string): {
  statuses: Map<string, GitFileInfo>;
  deleted: Set<string>;
} {
  const statuses = new Map<string, GitFileInfo>();
  const deleted = new Set<string>();
  const records = stdout.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record || record.length < 4) continue;
    const x = record[0] ?? " ";
    const y = record[1] ?? " ";
    const rawPath = record.slice(3);
    // In porcelain -z format, renames/copies put destination first, followed by source as next NUL record.
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i += 1;
    }
    const path = normalizeRelativePath(rawPath);
    if (!path) continue;
    if (x === "D" || y === "D") {
      deleted.add(path);
      continue;
    }
    if (x === "?" && y === "?") {
      statuses.set(path, { status: "untracked", staged: false });
      continue;
    }
    const staged = x !== " " && x !== "?";
    let status: WorkspaceFileGitStatus = "modified";
    if (x === "R" || y === "R") status = "renamed";
    else if (x === "A" || y === "A") status = "added";
    statuses.set(path, { status, staged });
  }
  return { statuses, deleted };
}

async function readWorkspaceGitStatuses(workspaceRoot: string): Promise<{
  isGitRepo: boolean;
  statuses: Map<string, GitFileInfo>;
  deleted: Set<string>;
}> {
  const res = await runQuickCommand(
    ["git", "-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall"],
    workspaceRoot,
  );
  if (!res || res.code !== 0) {
    return { isGitRepo: false, statuses: new Map(), deleted: new Set() };
  }
  const parsed = parseGitPorcelainZ(res.stdout);
  return { isGitRepo: true, statuses: parsed.statuses, deleted: parsed.deleted };
}

async function buildWorkspaceIndex(workspaceRoot: string): Promise<CachedWorkspaceIndex> {
  const [listed, gitInfo] = await Promise.all([
    listViaRipgrep(workspaceRoot, MAX_INDEXED_FILES).then(result => result ?? listViaWalk(workspaceRoot, MAX_INDEXED_FILES)),
    readWorkspaceGitStatuses(workspaceRoot),
  ]);

  const seen = new Set<string>();
  const merged: string[] = [];
  for (const file of listed.files) {
    if (gitInfo.deleted.has(file) || seen.has(file)) continue;
    seen.add(file);
    merged.push(file);
  }
  // Ensure newly modified/untracked files reported by git are present even if truncated.
  for (const file of gitInfo.statuses.keys()) {
    if (!seen.has(file) && !gitInfo.deleted.has(file)) {
      seen.add(file);
      merged.push(file);
    }
  }

  return {
    files: merged,
    truncated: listed.truncated,
    isGitRepo: gitInfo.isGitRepo,
    gitStatuses: gitInfo.statuses,
    cachedAt: Date.now(),
  };
}

async function getWorkspaceIndex(workspaceRoot: string, refresh = false): Promise<CachedWorkspaceIndex> {
  const now = Date.now();
  const cached = !refresh ? indexCache.get(workspaceRoot) : undefined;
  if (cached && now - cached.cachedAt < INDEX_TTL_MS) {
    // Touch LRU order.
    indexCache.delete(workspaceRoot);
    indexCache.set(workspaceRoot, cached);
    return cached;
  }
  const fresh = await buildWorkspaceIndex(workspaceRoot);
  if (indexCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = indexCache.keys().next().value;
    if (oldestKey !== undefined) indexCache.delete(oldestKey);
  }
  indexCache.set(workspaceRoot, fresh);
  return fresh;
}

function isWordBoundary(path: string, index: number): boolean {
  if (index === 0) return true;
  const prev = path[index - 1] ?? "";
  if (prev === "/" || prev === "-" || prev === "_" || prev === ".") return true;
  const curr = path[index] ?? "";
  return prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z";
}

function rangeIndices(start: number, length: number): number[] {
  const indices: number[] = [];
  for (let i = 0; i < length; i++) indices.push(start + i);
  return indices;
}

export interface FileMatchScore {
  readonly score: number;
  readonly matchIndices: readonly number[];
}

export function scoreWorkspaceFileMatch(path: string, query: string): FileMatchScore | null {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, matchIndices: [] };
  const lower = path.toLowerCase();
  const slashIndex = lower.lastIndexOf("/");
  const baseStart = slashIndex >= 0 ? slashIndex + 1 : 0;
  const base = lower.slice(baseStart);
  const depth = path.split("/").length;

  if (base === q) {
    return { score: 1200 - depth * 2, matchIndices: rangeIndices(baseStart, q.length) };
  }
  if (base.startsWith(q)) {
    return { score: 1000 - base.length - depth * 2, matchIndices: rangeIndices(baseStart, q.length) };
  }
  const baseIdx = base.indexOf(q);
  if (baseIdx >= 0) {
    const absIdx = baseStart + baseIdx;
    const boundaryBonus = isWordBoundary(path, absIdx) ? 40 : 0;
    return { score: 820 + boundaryBonus - baseIdx * 2 - depth * 2, matchIndices: rangeIndices(absIdx, q.length) };
  }
  const fullIdx = lower.indexOf(q);
  if (fullIdx >= 0) {
    const boundaryBonus = isWordBoundary(path, fullIdx) ? 35 : 0;
    return { score: 660 + boundaryBonus - fullIdx - depth * 2, matchIndices: rangeIndices(fullIdx, q.length) };
  }

  // Try matching query inside basename first if query contains no slash.
  const trySubsequence = (startOffset: number): { score: number; indices: number[] } | null => {
    let qi = 0;
    let score = 0;
    let consecutive = 0;
    const indices: number[] = [];
    for (let i = startOffset; i < lower.length && qi < q.length; i++) {
      if (lower[i] === q[qi]) {
        indices.push(i);
        qi++;
        consecutive++;
        const boundary = isWordBoundary(path, i);
        score += 12 + consecutive * 5 + (boundary ? 20 : 0) + (i >= baseStart ? 8 : 0);
      } else {
        consecutive = 0;
      }
    }
    if (qi < q.length) return null;
    const span = (indices[indices.length - 1] ?? 0) - (indices[0] ?? 0) + 1;
    const compactness = Math.max(0, 40 - (span - q.length));
    return { score: 140 + score + compactness - Math.min(80, path.length), indices };
  };

  const baseSub = !q.includes("/") ? trySubsequence(baseStart) : null;
  if (baseSub) {
    return { score: baseSub.score + 60 - depth * 2, matchIndices: baseSub.indices };
  }
  const fullSub = trySubsequence(0);
  if (!fullSub) return null;
  return { score: fullSub.score - depth * 2, matchIndices: fullSub.indices };
}

function gitStatusPriority(status: WorkspaceFileGitStatus | undefined): number {
  switch (status) {
    case "modified": return 4;
    case "added": return 3;
    case "renamed": return 2;
    case "untracked": return 1;
    default: return 0;
  }
}

export function rankWorkspaceFiles(
  files: readonly string[],
  query: string,
  options: {
    readonly limit?: number;
    readonly gitStatuses?: ReadonlyMap<string, GitFileInfo>;
  } = {},
): WorkspaceFileEntry[] {
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.trunc(options.limit ?? DEFAULT_LIMIT)));
  const gitStatuses = options.gitStatuses;
  const trimmed = query.trim();

  if (!trimmed) {
    return [...files]
      .sort((a, b) => {
        const gitDiff = gitStatusPriority(gitStatuses?.get(b)?.status) - gitStatusPriority(gitStatuses?.get(a)?.status);
        if (gitDiff !== 0) return gitDiff;
        const depthDiff = a.split("/").length - b.split("/").length;
        if (depthDiff !== 0) return depthDiff;
        return a.localeCompare(b);
      })
      .slice(0, limit)
      .map(path => {
        const git = gitStatuses?.get(path);
        return git ? { path, gitStatus: git.status, staged: git.staged } : { path };
      });
  }

  const scored: Array<{ path: string; score: number; matchIndices: readonly number[]; git?: GitFileInfo }> = [];
  for (const path of files) {
    const matched = scoreWorkspaceFileMatch(path, trimmed);
    if (!matched) continue;
    const git = gitStatuses?.get(path);
    const gitBoost = git ? 45 : 0;
    scored.push({ path, score: matched.score + gitBoost, matchIndices: matched.matchIndices, git });
  }

  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map(item => ({
    path: item.path,
    ...(item.git ? { gitStatus: item.git.status, staged: item.git.staged } : {}),
    ...(item.matchIndices.length > 0 ? { matchIndices: item.matchIndices } : {}),
  }));
}

export async function searchWorkspaceFiles(
  workspaceRoot: string,
  options: SearchWorkspaceFilesOptions = {},
): Promise<WorkspaceFileSearchResult> {
  const query = (options.query ?? "").slice(0, 256);
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.trunc(options.limit ?? DEFAULT_LIMIT)));
  const index = await getWorkspaceIndex(workspaceRoot, options.refresh);
  const files = rankWorkspaceFiles(index.files, query, {
    limit,
    gitStatuses: index.gitStatuses,
  });
  return {
    files,
    totalIndexed: index.files.length,
    truncated: index.truncated,
    isGitRepo: index.isGitRepo,
  };
}
