export type WorkspaceFileGitStatus = "modified" | "added" | "renamed" | "untracked";

export interface WorkspaceFileEntry {
  path: string;
  gitStatus?: WorkspaceFileGitStatus;
  staged?: boolean;
  matchIndices?: readonly number[];
}

export interface WorkspaceFileSearchResponse {
  files: WorkspaceFileEntry[];
  totalIndexed: number;
  truncated: boolean;
  isGitRepo: boolean;
}

export type WorkspaceFileScope =
  | { kind: "session"; id: string }
  | { kind: "project"; id: string };

function workspaceFilesSearchPath(scope: WorkspaceFileScope): string {
  return scope.kind === "session"
    ? `/api/sessions/${encodeURIComponent(scope.id)}/files/search`
    : `/api/projects/${encodeURIComponent(scope.id)}/files/search`;
}

export async function searchWorkspaceFiles(
  scope: WorkspaceFileScope,
  options: {
    readonly query: string;
    readonly limit?: number;
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<WorkspaceFileSearchResponse> {
  const params = new URLSearchParams();
  if (options.query) params.set("q", options.query);
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  if (options.refresh) params.set("refresh", "1");
  const qs = params.toString();
  const url = `${workspaceFilesSearchPath(scope)}${qs ? `?${qs}` : ""}`;
  const response = await fetch(url, {
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: options.signal,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { code?: string };
    throw new Error(body.code ?? `HTTP_${response.status}`);
  }
  return response.json() as Promise<WorkspaceFileSearchResponse>;
}
