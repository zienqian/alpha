import { CornerDownRight, X } from "lucide-react";
import type { QueuedRequestItem } from "../../../src/shared/protocol";

interface QueueBarProps {
  readonly items: readonly QueuedRequestItem[];
  readonly canSteer: boolean;
  readonly onSteer: (requestId: string) => void;
  readonly onRemove: (requestId: string) => void;
}

export function QueueBar({ items, canSteer, onSteer, onRemove }: QueueBarProps) {
  if (items.length === 0) return null;

  return (
    <div className="ac-queue" aria-label="Queued messages">
      {items.map(item => (
        <div key={item.requestId} className="ac-queue-item">
          <CornerDownRight size={12} style={{ color: "var(--ac-muted)", flexShrink: 0 }} />
          <span className="ac-queue-text" title={item.input}>
            {item.steering ? "Steering: " : ""}
            {item.input}
          </span>
          {canSteer && !item.steering && (
            <button
              type="button"
              className="ac-queue-btn"
              onClick={() => onSteer(item.requestId)}
            >
              Steer
            </button>
          )}
          {!item.steering && (
            <button
              type="button"
              className="ac-queue-btn"
              title="Remove queued message"
              onClick={() => onRemove(item.requestId)}
            >
              <X size={12} />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
