import type { ReactNode } from "react";
import { AlertCircle } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Compact, Codex-inspired inline alert calibrated to the chat Markdown surface:
 * neutral hairline container (`rounded-lg border-border bg-surface-sunken`),
 * single semantic danger icon, crisp foreground title/message, and muted detail.
 */
export function SessionInlineAlert({
  title,
  description,
  action,
  time,
  completedAt,
  slot,
  className,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  time?: string;
  completedAt?: number;
  slot?: string;
  className?: string;
}) {
  const hasDescription = Boolean(description?.trim());
  return (
    <div
      role="alert"
      data-slot={slot ?? "session-inline-alert"}
      className={cn(
        "group/inline-alert flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-border bg-surface-sunken px-3 py-2 text-[0.8125rem] leading-[1.45] text-foreground dark:bg-card",
        hasDescription && "items-start py-2.5",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <AlertCircle
          className="mt-[0.1875rem] size-3.5 shrink-0 text-status-danger"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-baseline justify-between gap-3">
            <p className={cn("min-w-0 wrap-break-word text-foreground", hasDescription ? "font-medium" : "font-normal")}>
              {title}
            </p>
            {time && completedAt !== undefined && (
              <time
                dateTime={new Date(completedAt).toISOString()}
                className="shrink-0 text-xs leading-[1.4] text-muted-foreground/75 tabular-nums opacity-0 transition-opacity duration-150 ease-out group-hover/inline-alert:opacity-100 group-focus-within/inline-alert:opacity-100 [@media(hover:none)]:opacity-100"
              >
                {time}
              </time>
            )}
          </div>
          {hasDescription && (
            <p className="text-[0.8125rem] leading-[1.5] text-muted-foreground wrap-break-word">
              {description}
            </p>
          )}
        </div>
      </div>
      {action && <div className="flex shrink-0 items-center">{action}</div>}
    </div>
  );
}
