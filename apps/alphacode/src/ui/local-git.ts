export interface DiffLine {
  readonly text: string;
  readonly kind: "header" | "hunk" | "add" | "remove" | "context";
}

export interface GitDiffSnapshot {
  readonly isGitRepo: boolean;
  readonly clean: boolean;
  readonly totalChangedFiles: number;
  readonly statusLines: readonly string[];
  readonly diffLines: readonly DiffLine[];
  readonly truncated: boolean;
}

async function runGit(args: string[], cwd: string): Promise<{ code: number; stdout: string }> {
  try {
    const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore" });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { code, stdout };
  } catch {
    return { code: 127, stdout: "" };
  }
}

function classifyDiffLine(line: string): DiffLine {
  if (line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
    return { text: line, kind: "header" };
  }
  if (line.startsWith("@@")) return { text: line, kind: "hunk" };
  if (line.startsWith("+")) return { text: line, kind: "add" };
  if (line.startsWith("-")) return { text: line, kind: "remove" };
  return { text: line, kind: "context" };
}

export async function readGitDiffSnapshot(workspaceRoot: string, maxLines = 50): Promise<GitDiffSnapshot> {
  const probe = await runGit(["rev-parse", "--is-inside-work-tree"], workspaceRoot);
  if (probe.code !== 0 || probe.stdout.trim() !== "true") {
    return { isGitRepo: false, clean: true, totalChangedFiles: 0, statusLines: [], diffLines: [], truncated: false };
  }
  const [statusRes, unstagedRes, stagedRes] = await Promise.all([
    runGit(["status", "--short"], workspaceRoot),
    runGit(["diff", "--no-color"], workspaceRoot),
    runGit(["diff", "--cached", "--no-color"], workspaceRoot),
  ]);
  const allStatusLines = statusRes.stdout.split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean);
  const rawDiff = [stagedRes.stdout.trimEnd(), unstagedRes.stdout.trimEnd()].filter(Boolean).join("\n");
  const allDiffLines = rawDiff ? rawDiff.split(/\r?\n/) : [];
  const truncated = allDiffLines.length > maxLines;
  const diffLines = allDiffLines.slice(0, maxLines).map(classifyDiffLine);
  return {
    isGitRepo: true,
    clean: allStatusLines.length === 0 && diffLines.length === 0,
    totalChangedFiles: allStatusLines.length,
    statusLines: allStatusLines.slice(0, 20),
    diffLines,
    truncated,
  };
}
