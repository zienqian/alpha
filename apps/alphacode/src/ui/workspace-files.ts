import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";

const ignoredDirectories = new Set([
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

export type WorkspaceGitFileStatus = "modified" | "added" | "renamed" | "untracked";

export interface MentionMatch {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

/** Detect an active @file mention token immediately before the cursor offset. */
export function extractMentionQuery(text: string, cursorOffset = text.length): MentionMatch | undefined {
  const end = Math.max(0, Math.min(cursorOffset, text.length));
  const before = text.slice(0, end);
  const match = /(?:^|[\s([{"'（【「])@([^\s@]*)$/.exec(before);
  if (!match) return undefined;
  const full = match[0];
  const query = match[1] ?? "";
  const atOffset = full.lastIndexOf("@");
  return { start: match.index + atOffset, end, query };
}

export function formatMentionToken(file: string): string {
  return /\s/.test(file) ? `@"${file}"` : `@${file}`;
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

async function listViaRipgrep(workspaceRoot: string, limit: number): Promise<string[] | undefined> {
  try {
    const proc = Bun.spawn(
      ["rg", "--files", "--hidden", "--glob", "!.git", "--glob", "!node_modules"],
      { cwd: workspaceRoot, stdout: "pipe", stderr: "ignore" },
    );
    const timeout = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } }, 3000);
    try {
      const output = await new Response(proc.stdout).text();
      const code = await proc.exited;
      if (code !== 0 && code !== 1) return undefined;
      const files: string[] = [];
      for (const line of output.split(/\r?\n/)) {
        const cleaned = normalizePath(line.trim());
        if (!cleaned) continue;
        files.push(cleaned);
        if (files.length >= limit) break;
      }
      return files;
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    return undefined;
  }
}

async function listViaWalk(workspaceRoot: string, limit: number): Promise<string[]> {
  const results: string[] = [];
  const queue: string[] = [workspaceRoot];
  while (queue.length > 0 && results.length < limit) {
    const current = queue.shift();
    if (!current) break;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= limit) break;
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirectories.has(entry.name)) queue.push(fullPath);
      } else if (entry.isFile()) {
        const rel = normalizePath(relative(workspaceRoot, fullPath));
        if (rel) results.push(rel);
      }
    }
  }
  return results;
}

export async function listWorkspaceGitStatuses(workspaceRoot: string): Promise<Map<string, WorkspaceGitFileStatus>> {
  const statuses = new Map<string, WorkspaceGitFileStatus>();
  try {
    const proc = Bun.spawn(
      ["git", "-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall"],
      { cwd: workspaceRoot, stdout: "pipe", stderr: "ignore" },
    );
    const timeout = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } }, 2000);
    try {
      const [output, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      if (code !== 0) return statuses;
      const records = output.split("\0");
      for (let i = 0; i < records.length; i++) {
        const record = records[i];
        if (!record || record.length < 4) continue;
        const x = record[0] ?? " ";
        const y = record[1] ?? " ";
        if (x === "R" || x === "C" || y === "R" || y === "C") i += 1;
        if (x === "D" || y === "D") continue;
        const path = normalizePath(record.slice(3).trim());
        if (!path) continue;
        if (x === "?" && y === "?") statuses.set(path, "untracked");
        else if (x === "R" || y === "R") statuses.set(path, "renamed");
        else if (x === "A" || y === "A") statuses.set(path, "added");
        else statuses.set(path, "modified");
      }
      return statuses;
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    return statuses;
  }
}

export async function listWorkspaceFiles(workspaceRoot: string, limit = 2000): Promise<string[]> {
  const rgFiles = await listViaRipgrep(workspaceRoot, limit);
  if (rgFiles) return rgFiles;
  return listViaWalk(workspaceRoot, limit);
}

function scoreFile(path: string, queryLower: string): number {
  const lower = path.toLowerCase();
  const slashIndex = lower.lastIndexOf("/");
  const base = slashIndex >= 0 ? lower.slice(slashIndex + 1) : lower;
  const depth = lower.split("/").length;

  if (base === queryLower) return 1000 - depth;
  if (base.startsWith(queryLower)) return 850 - base.length - depth;
  const baseIdx = base.indexOf(queryLower);
  if (baseIdx >= 0) return 700 - baseIdx - depth;
  const fullIdx = lower.indexOf(queryLower);
  if (fullIdx >= 0) return 550 - fullIdx - depth;

  // Subsequence fuzzy match with segment-boundary bonus.
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let i = 0; i < lower.length && qi < queryLower.length; i++) {
    if (lower[i] === queryLower[qi]) {
      qi++;
      consecutive++;
      const boundary = i === 0 || lower[i - 1] === "/" || lower[i - 1] === "-" || lower[i - 1] === "_" || lower[i - 1] === ".";
      score += 10 + consecutive * 4 + (boundary ? 15 : 0);
    } else {
      consecutive = 0;
    }
  }
  if (qi < queryLower.length) return -1;
  return 100 + score - Math.min(80, path.length);
}

function gitStatusPriority(status: WorkspaceGitFileStatus | undefined): number {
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
  maxResults = 30,
  gitStatuses?: ReadonlyMap<string, WorkspaceGitFileStatus>,
): string[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return [...files]
      .sort((a, b) => {
        const gitDiff = gitStatusPriority(gitStatuses?.get(b)) - gitStatusPriority(gitStatuses?.get(a));
        if (gitDiff !== 0) return gitDiff;
        const depthDiff = a.split("/").length - b.split("/").length;
        return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
      })
      .slice(0, maxResults);
  }
  const scored: { path: string; score: number }[] = [];
  for (const path of files) {
    const score = scoreFile(path, trimmed);
    if (score >= 0) {
      const gitBoost = gitStatuses?.has(path) ? 45 : 0;
      scored.push({ path, score: score + gitBoost });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, maxResults).map(item => item.path);
}
