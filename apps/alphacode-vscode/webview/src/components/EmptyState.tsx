import { Folder } from "lucide-react";
import type { SessionInfo } from "../../../src/shared/protocol";

interface EmptyStateProps {
  readonly workspaceName?: string;
  readonly recentSessions: readonly SessionInfo[];
  readonly onSelectSession: (sessionId: string) => void;
}

function formatShortTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  return new Date(ts).toLocaleDateString();
}

export function EmptyState({ workspaceName, recentSessions, onSelectSession }: EmptyStateProps) {
  const topRecent = recentSessions.slice(0, 3);

  return (
    <div className="ac-empty">
      <div className="ac-empty-hero">
        <div className="ac-empty-mark" aria-hidden="true">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
            <path
              d="M12 2.75L20 7.37V16.63L12 21.25L4 16.63V7.37L12 2.75Z"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            <path
              d="M8.6 14.5L12 7.6L15.4 14.5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path d="M9.7 12.6H14.3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </div>

        <h2 className="ac-empty-title">Let’s build</h2>

        {workspaceName && (
          <p className="ac-empty-subtitle" title={workspaceName}>
            <Folder size={12} strokeWidth={1.6} />
            <span>{workspaceName}</span>
          </p>
        )}
      </div>

      {topRecent.length > 0 && (
        <div className="ac-empty-recent">
          <div className="ac-empty-section-label">Recent</div>
          {topRecent.map(item => (
            <button
              key={item.id}
              type="button"
              className="ac-empty-row"
              onClick={() => onSelectSession(item.id)}
            >
              <span className="ac-empty-row-title">{item.title?.trim() || "New chat"}</span>
              <span className="ac-empty-row-time">{formatShortTime(item.updatedAt)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
