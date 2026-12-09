import { highlightToLines, languageForPath } from "@/features/traces/vendor/diff-highlight";
import type { GitChangedFile, GitFileStatus } from "./git-api";

export type DiffLineKind = "hunk" | "add" | "del" | "context" | "meta";

export interface ParsedDiffLine {
  readonly kind: DiffLineKind;
  readonly raw: string;
  readonly prefix: "+" | "-" | " " | "";
  readonly code: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly highlightedHtml?: string;
}

export type GitFilterTab = "all" | "staged" | "unstaged";

const GIT_HEADER_LINE_RE = /^(?:diff --git |index |--- |\+\+\+ |(?:new|deleted|old) (?:file )?mode |similarity index |(?:rename|copy) (?:from|to) )/;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Parse a unified diff (including combined staged + unstaged sections for the same file)
 * into structured rows with accurate old/new line numbers and optional lowlight syntax highlighting.
 */
export function parseUnifiedDiff(diff: string, filePath?: string): ParsedDiffLine[] {
  if (!diff) return [];
  const rawLines = diff.split(/\r?\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const parsed: Array<{
    kind: DiffLineKind;
    raw: string;
    prefix: "+" | "-" | " " | "";
    code: string;
    oldLine: number | null;
    newLine: number | null;
  }> = [];

  let oldCursor: number | null = null;
  let newCursor: number | null = null;
  let inHeader = true;

  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      inHeader = true;
      continue;
    }
    if (inHeader) {
      if (GIT_HEADER_LINE_RE.test(line)) continue;
      inHeader = false;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      oldCursor = Number.parseInt(hunkMatch[1] ?? "0", 10);
      newCursor = Number.parseInt(hunkMatch[2] ?? "0", 10);
      parsed.push({
        kind: "hunk",
        raw: line,
        prefix: "",
        code: line,
        oldLine: null,
        newLine: null,
      });
      continue;
    }

    if (line.startsWith("+") && !line.startsWith("+++ ")) {
      const currentNew = newCursor;
      if (newCursor !== null) newCursor += 1;
      parsed.push({
        kind: "add",
        raw: line,
        prefix: "+",
        code: line.slice(1),
        oldLine: null,
        newLine: currentNew,
      });
      continue;
    }

    if (line.startsWith("-") && !line.startsWith("--- ")) {
      const currentOld = oldCursor;
      if (oldCursor !== null) oldCursor += 1;
      parsed.push({
        kind: "del",
        raw: line,
        prefix: "-",
        code: line.slice(1),
        oldLine: currentOld,
        newLine: null,
      });
      continue;
    }

    if (line.startsWith("\\ ")) {
      parsed.push({
        kind: "meta",
        raw: line,
        prefix: "",
        code: line,
        oldLine: null,
        newLine: null,
      });
      continue;
    }

    if (line.startsWith(" ")) {
      const currentOld = oldCursor;
      const currentNew = newCursor;
      if (oldCursor !== null) oldCursor += 1;
      if (newCursor !== null) newCursor += 1;
      parsed.push({
        kind: "context",
        raw: line,
        prefix: " ",
        code: line.slice(1),
        oldLine: currentOld,
        newLine: currentNew,
      });
      continue;
    }

    // Fallback for binary/truncation notices or plain metadata lines outside a hunk.
    parsed.push({
      kind: "meta",
      raw: line,
      prefix: "",
      code: line,
      oldLine: null,
      newLine: null,
    });
  }

  const language = filePath ? languageForPath(filePath) : undefined;
  if (!language) return parsed;

  // Highlight old-side (context + del) and new-side (context + add) blocks separately
  // so multi-line strings/comments stay syntactically accurate across diff rows.
  const oldIndices: number[] = [];
  const oldCode: string[] = [];
  const newIndices: number[] = [];
  const newCode: string[] = [];

  for (let index = 0; index < parsed.length; index += 1) {
    const row = parsed[index];
    if (!row) continue;
    if (row.kind === "del") {
      oldIndices.push(index);
      oldCode.push(row.code);
    } else if (row.kind === "add") {
      newIndices.push(index);
      newCode.push(row.code);
    } else if (row.kind === "context") {
      oldIndices.push(index);
      oldCode.push(row.code);
      newIndices.push(index);
      newCode.push(row.code);
    }
  }

  const oldHighlighted = oldCode.length > 0 ? highlightToLines(oldCode.join("\n"), language) : null;
  const newHighlighted = newCode.length > 0 ? highlightToLines(newCode.join("\n"), language) : null;

  const htmlByIndex = new Map<number, string>();
  if (oldHighlighted) {
    for (let i = 0; i < oldIndices.length; i += 1) {
      const idx = oldIndices[i];
      const html = oldHighlighted[i];
      if (idx !== undefined && html !== undefined && parsed[idx]?.kind === "del") {
        htmlByIndex.set(idx, html);
      }
    }
  }
  if (newHighlighted) {
    for (let i = 0; i < newIndices.length; i += 1) {
      const idx = newIndices[i];
      const html = newHighlighted[i];
      if (idx !== undefined && html !== undefined) {
        htmlByIndex.set(idx, html);
      }
    }
  }

  return parsed.map((row, index) => {
    const highlightedHtml = htmlByIndex.get(index);
    return highlightedHtml !== undefined ? { ...row, highlightedHtml } : row;
  });
}

export function statusBadgeLetter(status: GitFileStatus): string {
  switch (status) {
    case "added": return "A";
    case "deleted": return "D";
    case "renamed": return "R";
    case "copied": return "C";
    case "untracked": return "U";
    case "unmerged": return "!";
    default: return "M";
  }
}

export function filterChangedFiles(
  files: readonly GitChangedFile[],
  tab: GitFilterTab,
  query: string,
): GitChangedFile[] {
  const normalizedQuery = query.trim().toLowerCase();
  return files.filter(file => {
    if (tab === "staged" && !file.staged) return false;
    if (tab === "unstaged" && !file.unstaged) return false;
    if (normalizedQuery && !file.path.toLowerCase().includes(normalizedQuery)) return false;
    return true;
  });
}

export function countGitFileBuckets(files: readonly GitChangedFile[]): {
  all: number;
  staged: number;
  unstaged: number;
} {
  let staged = 0;
  let unstaged = 0;
  for (const file of files) {
    if (file.staged) staged += 1;
    if (file.unstaged) unstaged += 1;
  }
  return { all: files.length, staged, unstaged };
}
