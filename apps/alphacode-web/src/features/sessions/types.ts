import type { ChatAttachment, ChatMessageTrigger, HistoryMessage, ProjectInfo, SessionInfo, SessionView, SessionWorktree, ToolRecord } from "@/features/sessions/api";

export interface SessionMessage {
  sourceId?: string;
  id: string;
  role: HistoryMessage["role"];
  content: string;
  attachments?: readonly ChatAttachment[];
  trigger?: ChatMessageTrigger;
  note?: string;
  noteCode?: string;
  noteParams?: Record<string, string | number>;
  localResult?: HistoryMessage["localResult"];
  streaming?: boolean;
  tool?: ToolRecord;
  turnDurationMs?: number;
  turnCompletedAt?: number;
  completion?: HistoryMessage["completion"];
}

export interface Session {
  id: string;
  title: string;
  titleStatus?: "pending" | "ready";
  status?: string;
  awaitingWakeup?: boolean;
  hasRunningDaemon?: boolean;
  createdAt?: string;
  updatedAt?: string;
  description: string;
  messages: SessionMessage[];
  local?: boolean;
  historyLoaded?: boolean;
  worktree?: SessionWorktree;
}

export function sessionSummary(info: SessionInfo): Session {
  return {
    id: info.id,
    title: (info.title ?? "").trim(),
    titleStatus: info.titleStatus,
    status: info.status,
    ...(info.awaitingWakeup ? { awaitingWakeup: true } : {}),
    ...(info.hasRunningDaemon ? { hasRunningDaemon: true } : {}),
    ...(info.createdAt ? { createdAt: info.createdAt } : {}),
    ...(info.updatedAt ? { updatedAt: info.updatedAt } : {}),
    description: "",
    messages: [],
    ...(info.worktree ? { worktree: info.worktree } : {}),
  };
}

export function sessionFromView(view: SessionView): Session {
  return {
    ...sessionSummary(view.session), historyLoaded: true,
    messages: (view.state?.messages ?? []).map(({ text, ...message }) => ({ ...message, content: text ?? "" })),
  };
}

export function groupSessions(sessions: readonly SessionInfo[], projects: readonly ProjectInfo[] = []): SessionFolder[] {
  const folders = new Map<string, SessionFolder>();
  for (const session of [...sessions].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))) {
    let folder = folders.get(session.projectId);
    if (!folder) {
      const folderPath = session.worktree?.repoRoot ?? session.workspaceRoot ?? "";
      folder = {
        id: session.projectId,
        name: folderPath.split(/[\\/]/).filter(Boolean).at(-1) || folderPath,
        path: folderPath, sessions: [],
        defaultContext: session.defaultContext,
      };
      folders.set(folder.id, folder);
    }
    folder.sessions.push(sessionSummary(session));
  }
  for (const project of projects) {
    const existing = folders.get(project.projectId);
    if (existing) {
      if (project.name) existing.name = project.name;
      if (project.workspaceRoot) existing.path = project.workspaceRoot;
      existing.isDefaultWorkspace = project.isDefaultWorkspace;
      existing.defaultContext = project.defaultContext ?? existing.defaultContext;
    }
    const workspaceRoot = project.workspaceRoot ?? "";
    if (!folders.has(project.projectId)) folders.set(project.projectId, {
      id: project.projectId,
      name: project.name || workspaceRoot.split(/[\\/]/).filter(Boolean).at(-1) || workspaceRoot,
      path: workspaceRoot, sessions: [],
      isDefaultWorkspace: project.isDefaultWorkspace,
      defaultContext: project.defaultContext,
    });
  }
  return [...folders.values()];
}

export interface SessionFolder {
  defaultContext?: SessionInfo["defaultContext"];
  isDefaultWorkspace?: boolean;
  id: string;
  name: string;
  path: string;
  sessions: Session[];
}
