export type GitFileStatus = "modified" | "added" | "deleted" | "renamed" | "untracked" | "copied" | "unmerged";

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

export type GitScope =
  | { kind: "session"; id: string }
  | { kind: "project"; id: string };

export async function getWorkspaceGitSnapshot(scope: GitScope, signal?: AbortSignal): Promise<WorkspaceGitSnapshot> {
  const path = scope.kind === "session"
    ? `/api/sessions/${encodeURIComponent(scope.id)}/git`
    : `/api/projects/${encodeURIComponent(scope.id)}/git`;
  const response = await fetch(path, {
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { code?: string };
    throw new Error(body.code ?? `HTTP_${response.status}`);
  }
  return response.json() as Promise<WorkspaceGitSnapshot>;
}
