import { useMemo, useState } from "react";
import {
  ChevronDown,
  ExternalLink,
  GitFork,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import type {
  ProjectInfo,
  ServerConnectionStatus,
  SessionInfo,
} from "../../../src/shared/protocol";

interface TopBarProps {
  readonly surface: "sidebar" | "panel";
  readonly serverStatus: ServerConnectionStatus;
  readonly currentSession?: SessionInfo;
  readonly sessions: readonly SessionInfo[];
  readonly workspaceProject?: ProjectInfo;
  readonly canForkActive?: boolean;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onNewChat: () => void;
  readonly onForkSession: (sessionId: string) => Promise<void>;
  readonly onRenameSession: (sessionId: string, title: string) => Promise<void>;
  readonly onDeleteSession: (sessionId: string) => Promise<void>;
  readonly onOpenInEditorTab: () => void;
  readonly onReconnect: () => void;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  return new Date(ts).toLocaleDateString();
}

export function TopBar(props: TopBarProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"workspace" | "all">("workspace");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return props.sessions.filter(item => {
      if (scope === "workspace" && props.workspaceProject && item.projectId !== props.workspaceProject.projectId) {
        return false;
      }
      if (!q) return true;
      return (
        (item.title || "New chat").toLowerCase().includes(q)
        || item.workspaceRoot.toLowerCase().includes(q)
      );
    });
  }, [props.sessions, props.workspaceProject, query, scope]);

  const workspaceCount = useMemo(() => {
    if (!props.workspaceProject) return props.sessions.length;
    return props.sessions.filter(item => item.projectId === props.workspaceProject?.projectId).length;
  }, [props.sessions, props.workspaceProject]);

  const activeTitle = props.currentSession
    ? (props.currentSession.title?.trim() || "New chat")
    : "New chat";

  const commitRename = async () => {
    if (!editingId) return;
    const trimmed = editingTitle.trim();
    const id = editingId;
    setEditingId(null);
    if (!trimmed) return;
    await props.onRenameSession(id, trimmed);
  };

  return (
    <header className="ac-topbar">
      <button
        type="button"
        className="ac-thread-trigger"
        onClick={() => setOpen(prev => !prev)}
        title="Switch thread"
      >
        {props.serverStatus !== "connected" && (
          <span className={`ac-status-dot ac-status-dot--${props.serverStatus}`} />
        )}
        <span className="ac-thread-trigger-title">{activeTitle}</span>
        <ChevronDown size={13} />
      </button>

      <div className="ac-topbar-actions">
        {props.currentSession && props.canForkActive && (
          <button
            type="button"
            className="ac-icon-btn"
            title="Fork current thread"
            aria-label="Fork current thread"
            onClick={() => {
              setOpen(false);
              if (props.currentSession) void props.onForkSession(props.currentSession.id);
            }}
          >
            <GitFork size={14} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className="ac-icon-btn"
          title="New chat"
          aria-label="New chat"
          onClick={() => {
            setOpen(false);
            props.onNewChat();
          }}
        >
          <Plus size={15} aria-hidden="true" />
        </button>
        {props.surface === "sidebar" && (
          <button
            type="button"
            className="ac-icon-btn"
            title="Open in Editor Tab"
            aria-label="Open in Editor Tab"
            onClick={props.onOpenInEditorTab}
          >
            <ExternalLink size={14} />
          </button>
        )}
        {props.serverStatus !== "connected" && (
          <button
            type="button"
            className="ac-icon-btn"
            title="Reconnect local App Server"
            aria-label="Reconnect local App Server"
            onClick={props.onReconnect}
          >
            <RefreshCw size={13.5} />
          </button>
        )}
      </div>

      {open && (
        <>
          <div className="ac-popover-backdrop" onClick={() => setOpen(false)} />
          <div className="ac-popover" role="dialog" aria-label="Threads">
            <div className="ac-popover-search">
              <Search size={13} />
              <input
                type="text"
                autoFocus
                placeholder="Search threads…"
                value={query}
                onChange={e => setQuery(e.target.value)}
                onKeyDown={e => {
                  if (e.key === "Escape") setOpen(false);
                }}
              />
            </div>

            <div className="ac-popover-tabs">
              <div className="ac-segmented">
                <button
                  type="button"
                  className={scope === "workspace" ? "is-active" : ""}
                  onClick={() => setScope("workspace")}
                >
                  Workspace ({workspaceCount})
                </button>
                <button
                  type="button"
                  className={scope === "all" ? "is-active" : ""}
                  onClick={() => setScope("all")}
                >
                  All ({props.sessions.length})
                </button>
              </div>
              {query.trim() && <span>{filteredSessions.length} matches</span>}
            </div>

            <div className="ac-popover-list">
              {filteredSessions.length === 0 ? (
                <div style={{ padding: "18px 10px", textAlign: "center", fontSize: 12, color: "var(--ac-muted)" }}>
                  No threads yet
                </div>
              ) : (
                filteredSessions.map(item => {
                  const isActive = item.id === props.currentSession?.id;
                  const isEditing = editingId === item.id;
                  return (
                    <div
                      key={item.id}
                      className={`ac-session-item${isActive ? " is-active" : ""}`}
                    >
                      {isEditing ? (
                        <div className="ac-session-item-main">
                          <input
                            className="ac-rename-input"
                            aria-label="Rename thread"
                            value={editingTitle}
                            autoFocus
                            onChange={e => setEditingTitle(e.target.value)}
                            onBlur={() => void commitRename()}
                            onKeyDown={e => {
                              e.stopPropagation();
                              if (e.key === "Enter") void commitRename();
                              if (e.key === "Escape") setEditingId(null);
                            }}
                          />
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="ac-session-item-select"
                          onClick={() => {
                            setOpen(false);
                            props.onSelectSession(item.id);
                          }}
                        >
                          <span className="ac-session-item-title">
                            {item.title?.trim() || "New chat"}
                          </span>
                          <span className="ac-session-item-meta">
                            <span>{formatRelativeTime(item.updatedAt)}</span>
                            {scope === "all" && (
                              <span>· {item.workspaceRoot.split(/[\\/]/).filter(Boolean).pop()}</span>
                            )}
                          </span>
                        </button>
                      )}

                      {!isEditing && (
                        <div className="ac-session-item-actions">
                          <button
                            type="button"
                            className="ac-icon-btn"
                            title="Fork thread"
                            aria-label="Fork thread"
                            onClick={() => {
                              setOpen(false);
                              void props.onForkSession(item.id);
                            }}
                          >
                            <GitFork size={12} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="ac-icon-btn"
                            title="Rename thread"
                            aria-label="Rename thread"
                            onClick={() => {
                              setEditingId(item.id);
                              setEditingTitle(item.title?.trim() || "");
                            }}
                          >
                            <Pencil size={12} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="ac-icon-btn"
                            title="Delete thread"
                            aria-label="Delete thread"
                            onClick={() => void props.onDeleteSession(item.id)}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </>
      )}
    </header>
  );
}
