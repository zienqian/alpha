import { cn } from "@/lib/utils";
import type { ChannelAgentRecord, ChannelTaskPriority, ChannelTaskStatus } from "../api";
import { agentInitials, presenceDotClass } from "./task-config";

const CX = 7;
const CY = 7;
const OUTER_R = 5.75;
const FILL_R = 3.4;

function piePath(cx: number, cy: number, r: number, progress: number): string {
  const angle = 2 * Math.PI * progress;
  const endX = cx + r * Math.sin(angle);
  const endY = cy - r * Math.cos(angle);
  const largeArc = progress > 0.5 ? 1 : 0;
  return `M${cx},${cy} L${cx},${cy - r} A${r},${r} 0 ${largeArc},1 ${endX},${endY} Z`;
}

const STATUS_COLOR_CLASS: Record<ChannelTaskStatus, string> = {
  backlog: "text-muted-foreground",
  todo: "text-muted-foreground",
  in_progress: "text-amber-500 dark:text-amber-400",
  in_review: "text-emerald-600 dark:text-emerald-400",
  blocked: "text-status-danger",
  done: "text-sky-500 dark:text-sky-400",
  cancelled: "text-muted-foreground",
};

/**
 * Exact Multica 14×14 status glyphs across all 7 built-in statuses.
 */
export function StatusIcon({
  status,
  className = "size-3.5",
  inheritColor = false,
}: {
  readonly status: ChannelTaskStatus;
  readonly className?: string;
  readonly inheritColor?: boolean;
}) {
  return (
    <svg
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
      className={cn("shrink-0", className, !inheritColor && STATUS_COLOR_CLASS[status])}
    >
      {status === "backlog" ? (
        <g>
          {Array.from({ length: 14 }, (_, i) => {
            const angle = (i / 14) * Math.PI * 2 - Math.PI / 2;
            return (
              <circle
                key={i}
                cx={CX + OUTER_R * Math.cos(angle)}
                cy={CY + OUTER_R * Math.sin(angle)}
                r={0.62}
                fill="currentColor"
              />
            );
          })}
        </g>
      ) : (
        <>
          <circle
            cx={CX}
            cy={CY}
            r={OUTER_R}
            fill={status === "done" ? "currentColor" : "none"}
            stroke="currentColor"
            strokeWidth={1.5}
          />
          {status === "in_progress" && (
            <path d={piePath(CX, CY, FILL_R, 0.5)} fill="currentColor" />
          )}
          {status === "in_review" && (
            <path d={piePath(CX, CY, FILL_R, 0.75)} fill="currentColor" />
          )}
          {status === "blocked" && (
            <line
              x1={CX + FILL_R * Math.cos(Math.PI * 0.75)}
              y1={CY - FILL_R * Math.sin(Math.PI * 0.75)}
              x2={CX + FILL_R * Math.cos(-Math.PI * 0.25)}
              y2={CY - FILL_R * Math.sin(-Math.PI * 0.25)}
              stroke="currentColor"
              strokeWidth={1.5}
              strokeLinecap="round"
            />
          )}
          {status === "cancelled" && (
            <path
              d="M5 5 L9 9 M9 5 L5 9"
              stroke="currentColor"
              strokeWidth={1.45}
              strokeLinecap="round"
            />
          )}
          {status === "done" && (
            <path
              d="M4.2 7.25L6.05 9.1L9.9 5.25"
              stroke="var(--background, #fff)"
              strokeWidth={1.6}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
        </>
      )}
    </svg>
  );
}

const PRIORITY_BARS: Record<
  Exclude<ChannelTaskPriority, "none" | "urgent">,
  { readonly filled: number; readonly color: string }
> = {
  P1: { filled: 3, color: "text-orange-500 dark:text-orange-400" },
  P2: { filled: 2, color: "text-amber-500 dark:text-amber-400" },
  P3: { filled: 1, color: "text-sky-500 dark:text-sky-400" },
};

const BAR_HEIGHTS = [5.5, 8.5, 11.5] as const;

/**
 * Exact Multica 16×16 priority glyphs:
 * - none: quiet horizontal dash
 * - urgent: filled rounded square + exclamation mark (interrupt)
 * - P1/P2/P3: 3-bar signal frame (3/2/1 filled)
 */
export function PriorityIcon({
  priority,
  className = "size-3.5",
  inheritColor = false,
}: {
  readonly priority: ChannelTaskPriority;
  readonly className?: string;
  readonly inheritColor?: boolean;
}) {
  if (priority === "none") {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        aria-hidden="true"
        className={cn("shrink-0", className, !inheritColor && "text-muted-foreground")}
      >
        <line x1="3" y1="8" x2="13" y2="8" />
      </svg>
    );
  }

  if (priority === "urgent") {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className={cn("shrink-0", className, !inheritColor && "text-status-danger")}
      >
        <rect x="2" y="2" width="12" height="12" rx="3" fill="currentColor" />
        <line
          x1="8"
          y1="5"
          x2="8"
          y2="8.6"
          stroke="var(--background, #fff)"
          strokeWidth={1.7}
          strokeLinecap="round"
        />
        <circle cx="8" cy="11" r={0.95} fill="var(--background, #fff)" />
      </svg>
    );
  }

  const cfg = PRIORITY_BARS[priority];
  return (
    <svg
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      className={cn("shrink-0", className, !inheritColor && cfg.color)}
    >
      {BAR_HEIGHTS.map((height, index) => (
        <rect
          key={index}
          x={2 + index * 4.25}
          y={14 - height}
          width={3.25}
          height={height}
          rx={0.9}
          opacity={index < cfg.filled ? 1 : 0.28}
        />
      ))}
    </svg>
  );
}

export function AgentAvatar({
  agent,
  size = "sm",
  showPresence = true,
  className,
}: {
  readonly agent: Pick<ChannelAgentRecord, "handle" | "presence">;
  readonly size?: "xs" | "sm" | "md";
  readonly showPresence?: boolean;
  readonly className?: string;
}) {
  const sizeClass =
    size === "xs"
      ? "size-4 text-[8.5px]"
      : size === "md"
        ? "size-6 text-[10px]"
        : "size-5 text-[9.5px]";

  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center rounded-full border border-border/80 bg-muted font-mono font-semibold text-foreground select-none",
        sizeClass,
        className,
      )}
    >
      {agentInitials(agent.handle)}
      {showPresence && (
        <span
          className={cn(
            "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-card",
            presenceDotClass(agent.presence),
          )}
        />
      )}
    </span>
  );
}
