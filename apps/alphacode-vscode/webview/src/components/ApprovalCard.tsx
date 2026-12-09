import { Terminal } from "lucide-react";
import type { PendingApproval } from "../../../src/shared/protocol";

interface ApprovalCardProps {
  readonly approval: PendingApproval;
  readonly busy: boolean;
  readonly onDecision: (allow: boolean) => void;
}

export function ApprovalCard({ approval, busy, onDecision }: ApprovalCardProps) {
  const isCommand = approval.preview.type === "command";

  return (
    <div className="ac-approval" role="alert">
      <div className="ac-approval-head">
        <div className="ac-approval-title">
          <Terminal size={13.5} strokeWidth={1.7} style={{ color: "var(--ac-muted)" }} />
          <span>{isCommand ? "Run command?" : `Approve ${approval.name}?`}</span>
        </div>
        {isCommand && <span className="ac-approval-shell">{approval.preview.shell}</span>}
      </div>

      {isCommand && (
        <div className="ac-approval-cmd">{approval.preview.command}</div>
      )}

      <div className="ac-approval-footer">
        <div className="ac-approval-cwd" title={isCommand ? approval.preview.cwd : undefined}>
          {isCommand ? approval.preview.cwd.split(/[\\/]/).filter(Boolean).slice(-2).join("/") : approval.name}
        </div>
        <div className="ac-approval-actions">
          <button
            type="button"
            className="ac-btn-ghost"
            disabled={busy}
            onClick={() => onDecision(false)}
          >
            Deny
          </button>
          <button
            type="button"
            className="ac-btn-primary"
            disabled={busy}
            onClick={() => onDecision(true)}
          >
            Approve
          </button>
        </div>
      </div>
    </div>
  );
}
