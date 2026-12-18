import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { ToolSubagentSummary } from "@/features/sessions/api";
import { MorphingSpinner } from "@/components/ui/morphing-spinner";

export type ToolIconKey =
  | "browser"
  | "mcp"
  | "search"
  | "read_file"
  | "edit_file"
  | "create_file"
  | "list_files"
  | "run_command"
  | "compass"
  | "bot"
  | "readSkill"
  | "memory"
  | "plan"
  | "preview"
  | "schedule"
  | "team"
  | "wrench";

export type TraceSummaryIconVariant = "completed" | "steps" | "approval" | "error";

export type ReplyPhaseIconVariant =
  | "thinking"
  | "generatingFile"
  | "generatingTool"
  | "replying"
  | "waiting"
  | "paused";

export function isBrowserCommand(tool?: { readonly name?: string; readonly command?: string }): boolean {
  return tool?.name === "run_command" && /^\s*agent-browser(?:\s|$)/i.test(tool.command ?? "");
}

function isScheduleCommand(tool?: { readonly name?: string; readonly command?: string }): boolean {
  return tool?.name === "run_command" && /^\s*alphacode\s+schedule(?:\s|$)/.test(tool.command ?? "");
}

function isMemoryCommand(tool?: { readonly name?: string; readonly command?: string }): boolean {
  return tool?.name === "run_command" && /^\s*alphacode\s+memory(?:\s|$)/.test(tool.command ?? "");
}

function isPlanCommand(tool?: { readonly name?: string; readonly command?: string }): boolean {
  return tool?.name === "run_command" && /^\s*alphacode\s+plan(?:\s|$)/.test(tool.command ?? "");
}

function isTeamCommand(tool?: { readonly name?: string; readonly command?: string }): boolean {
  return tool?.name === "run_command" && /^\s*alphacode\s+team(?:\s|$)/.test(tool.command ?? "");
}

export function resolveToolIconKey(
  name?: string,
  subagent?: ToolSubagentSummary,
  command?: string,
): ToolIconKey {
  if (name === "delegate_task" || subagent) {
    return subagent?.profile === "general" ? "bot" : "compass";
  }
  if (isBrowserCommand({ name, command })) return "browser";
  if (isScheduleCommand({ name, command })) return "schedule";
  if (isMemoryCommand({ name, command })) return "memory";
  if (isPlanCommand({ name, command })) return "plan";
  if (isTeamCommand({ name, command })) return "team";
  if (name?.startsWith("mcp__")) {
    return /browser|playwright|puppeteer|chrome/i.test(name) ? "browser" : "mcp";
  }
  switch (name) {
    case "read_file":
    case "read_context": return "read_file";
    case "create_file": return "create_file";
    case "edit_file": return "edit_file";
    case "list_files": return "list_files";
    case "search": return "search";
    case "readSkill": return "readSkill";
    case "update_plan": return "plan";
    case "render_html":
    case "preview_html": return "preview";
    case "run_command":
    case "task_output":
    case "task_stop": return "run_command";
    default: return "wrench";
  }
}

function IconSvg({
  className,
  children,
  ...props
}: ComponentProps<"svg">) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("animated-tool-svg size-icon shrink-0 overflow-visible", className)}
      {...props}
    >
      {children}
    </svg>
  );
}

/** Semantic Lucide-geometry tool icons with CSS sub-path micro-animations while active. */
export function AnimatedToolIcon({
  kind,
  active = false,
  className,
  ...props
}: Omit<ComponentProps<"svg">, "children"> & {
  kind: ToolIconKey;
  active?: boolean;
}) {
  const shared = {
    "data-slot": "animated-tool-icon",
    "data-tool-icon": kind,
    "data-active": active,
    ...props,
  };

  switch (kind) {
    case "browser":
      return (
        <IconSvg {...shared} className={cn("anim-tool-browser", className)}>
          <circle cx="12" cy="12" r="10" />
          <path className="anim-globe-meridian" d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
          <path className="anim-globe-equator" d="M2 12h20" />
        </IconSvg>
      );
    case "mcp":
      return (
        <IconSvg {...shared} className={cn("anim-tool-mcp", className)}>
          <g className="anim-mcp-plug">
            <path d="M12 22v-5" />
            <path d="M9 8V2" />
            <path d="M15 8V2" />
            <path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
          </g>
        </IconSvg>
      );
    case "search":
      return (
        <IconSvg {...shared} className={cn("anim-tool-search", className)}>
          <g className="anim-search-lens">
            <circle cx="11" cy="11" r="7.5" />
            <path d="m21 21-4.3-4.3" />
          </g>
        </IconSvg>
      );
    case "read_file":
      return (
        <IconSvg {...shared} className={cn("anim-tool-file-text", className)}>
          <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
          <path d="M14 2v4a2 2 0 0 0 2 2h4" />
          <path className="anim-scan-l1" d="M10 9H8" />
          <path className="anim-scan-l2" d="M16 13H8" />
          <path className="anim-scan-l3" d="M16 17H8" />
        </IconSvg>
      );
    case "edit_file":
      return (
        <IconSvg {...shared} className={cn("anim-tool-file-pen", className)}>
          <path d="m18 5-2.4-2.4a2 2 0 0 0-1.4-.6H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2" />
          <path className="anim-pen-nib" d="M21.378 12.626a1 1 0 0 0-3.004-3.004l-4.01 4.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z" />
          <path d="M8 18h1" />
        </IconSvg>
      );
    case "create_file":
      return (
        <IconSvg {...shared} className={cn("anim-tool-file-plus", className)}>
          <path d="M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4" />
          <path d="M14 2v4a2 2 0 0 0 2 2h4" />
          <g className="anim-file-plus">
            <path d="M3 15h6" />
            <path d="M6 12v6" />
          </g>
        </IconSvg>
      );
    case "list_files":
      return (
        <IconSvg {...shared} className={cn("anim-tool-folder", className)}>
          <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
          <path className="anim-folder-flap" d="m2 13 2.18-3.27A2 2 0 0 1 5.84 9H20a2 2 0 0 1 1.9 2.63L20 18a2 2 0 0 1-1.9 2H4" />
        </IconSvg>
      );
    case "run_command":
      return (
        <IconSvg {...shared} className={cn("anim-tool-terminal", className)}>
          <polyline className="anim-term-prompt" points="4 17 10 11 4 5" />
          <line className="anim-term-cursor" x1="12" x2="20" y1="19" y2="19" />
        </IconSvg>
      );
    case "compass":
      return (
        <IconSvg {...shared} className={cn("anim-tool-compass", className)}>
          <circle cx="12" cy="12" r="10" />
          <polygon className="anim-compass-needle" points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" />
        </IconSvg>
      );
    case "bot":
      return (
        <IconSvg {...shared} className={cn("anim-tool-bot", className)}>
          <g className="anim-bot-antenna">
            <path d="M12 8V4H8" />
          </g>
          <rect width="16" height="12" x="4" y="8" rx="2" />
          <path d="M2 14h2" />
          <path d="M20 14h2" />
          <g className="anim-bot-eyes">
            <path d="M15 13v2" />
            <path d="M9 13v2" />
          </g>
        </IconSvg>
      );
    case "readSkill":
      return (
        <IconSvg {...shared} className={cn("anim-tool-book", className)}>
          <path className="anim-book-left" d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
          <path className="anim-book-right" d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
        </IconSvg>
      );
    case "memory":
      return (
        <IconSvg {...shared} className={cn("anim-tool-brain", className)}>
          <path className="anim-brain-left" d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
          <path className="anim-brain-right" d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
          <path d="M12 5v13" />
        </IconSvg>
      );
    case "plan":
      return (
        <IconSvg {...shared} className={cn("anim-tool-todo", className)}>
          <rect x="3" y="5" width="5" height="5" rx="1" />
          <path className="anim-scan-l1" d="m3 17 2 2 4-4" />
          <path className="anim-scan-l2" d="M13 6h8" />
          <path className="anim-scan-l2" d="M13 12h8" />
          <path className="anim-scan-l3" d="M13 18h8" />
        </IconSvg>
      );
    case "preview":
      return (
        <IconSvg {...shared} className={cn("anim-tool-preview", className)}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M3 9h18" />
          <path d="M9 9v11" />
        </IconSvg>
      );
    case "schedule":
      return (
        <IconSvg {...shared} className={cn("anim-tool-clock", className)}>
          <path d="M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5" />
          <path d="M16 2v4" />
          <path d="M8 2v4" />
          <path d="M3 10h5" />
          <circle cx="16" cy="16" r="6" />
          <path className="anim-clock-hand" d="M16 14v2.2l1.6 1" />
        </IconSvg>
      );
    case "team":
      return (
        <IconSvg {...shared} className={cn("anim-tool-users", className)}>
          <g className="anim-users-main">
            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
            <circle cx="9" cy="7" r="4" />
          </g>
          <g className="anim-users-side">
            <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
            <path d="M16 3.13a4 4 0 0 1 0 7.75" />
          </g>
        </IconSvg>
      );
    case "wrench":
    default:
      return (
        <IconSvg {...shared} className={cn("anim-tool-wrench", className)}>
          <path
            className="anim-wrench-body"
            d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"
          />
        </IconSvg>
      );
  }
}

/** Refined summary icons for completed, stacked-steps, and failed trace states. */
export function TraceSummaryIcon({
  variant,
  className,
  ...props
}: Omit<ComponentProps<"svg">, "children"> & {
  variant: TraceSummaryIconVariant;
}) {
  if (variant === "completed") {
    return (
      <IconSvg
        data-slot="trace-summary-icon"
        data-variant="completed"
        className={cn("anim-trace-completed", className)}
        {...props}
      >
        <circle cx="12" cy="12" r="9.25" />
        <path className="anim-check-mark" d="m8.75 12.25 2.15 2.15 4.35-4.65" />
      </IconSvg>
    );
  }
  if (variant === "approval") {
    return (
      <IconSvg
        data-slot="trace-summary-icon"
        data-variant="approval"
        className={cn("anim-trace-approval text-status-warning", className)}
        {...props}
      >
        <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
        <path className="anim-approval-mark" d="M12 8v4" />
        <path className="anim-approval-mark" d="M12 16h.01" />
      </IconSvg>
    );
  }
  if (variant === "error") {
    return (
      <IconSvg
        data-slot="trace-summary-icon"
        data-variant="error"
        className={className}
        {...props}
      >
        <circle cx="12" cy="12" r="9.25" />
        <path d="M12 8v4.5" />
        <path d="M12 16h.01" />
      </IconSvg>
    );
  }
  return (
    <IconSvg
      data-slot="trace-summary-icon"
      data-variant="steps"
      className={cn("anim-trace-layers", className)}
      {...props}
    >
      <path className="anim-layer-top" d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
      <path className="anim-layer-mid" d="m22 12-8.97 4.08a2 2 0 0 1-1.66 0L2 12" />
      <path className="anim-layer-bot" d="m22 17-8.97 4.08a2 2 0 0 1-1.66 0L2 17" />
    </IconSvg>
  );
}

/** Phase-aware lively icon for ReplyProgress. */
export function ReplyPhaseIcon({
  variant,
  active = true,
  toolKind,
  className,
}: {
  variant: ReplyPhaseIconVariant;
  active?: boolean;
  toolKind?: ToolIconKey;
  className?: string;
}) {
  switch (variant) {
    case "thinking":
      return <AnimatedToolIcon kind="memory" active={active} className={className} />;
    case "generatingFile":
      return <AnimatedToolIcon kind="edit_file" active={active} className={className} />;
    case "generatingTool":
      return <AnimatedToolIcon kind={toolKind ?? "wrench"} active={active} className={className} />;
    case "replying":
      return (
        <IconSvg
          data-slot="animated-tool-icon"
          data-tool-icon="replying"
          data-active={active}
          className={cn("anim-tool-sparkle", className)}
        >
          <path className="anim-sparkle-star" d="M12 3 14.3 9.2 20.5 11.5 14.3 13.8 12 20 9.7 13.8 3.5 11.5 9.7 9.2Z" />
        </IconSvg>
      );
    case "waiting":
      return <MorphingSpinner active={active} className={cn("h-4 w-5", className)} />;
    case "paused":
    default:
      return <MorphingSpinner active={false} className={cn("h-4 w-5", className)} />;
  }
}

/** Double-tap hammering Lucide-geometry icon with impact sparks for active work states. */
export function AnimatedHammerIcon({
  active = true,
  className,
  ...props
}: Omit<ComponentProps<"svg">, "children"> & {
  active?: boolean;
}) {
  return (
    <IconSvg
      data-slot="animated-tool-icon"
      data-tool-icon="hammer"
      data-active={active}
      className={cn("anim-tool-hammer", className)}
      {...props}
    >
      <g className="anim-hammer-body">
        <path d="m15 12-9.373 9.373a1 1 0 0 1-3.001-3L12 9" />
        <path d="m18 15 4-4" />
        <path d="m21.5 11.5-1.914-1.914A2 2 0 0 1 19 8.172v-.344a2 2 0 0 0-.586-1.414l-1.657-1.657A6 6 0 0 0 12.516 3H9l1.243 1.243A6 6 0 0 1 12 8.485V10l2 2h1.172a2 2 0 0 1 1.414.586L18.5 14.5" />
      </g>
      <g className="anim-hammer-sparks" strokeWidth="2">
        <path d="M19.5 18.5 22 20" />
        <path d="M16.5 20.5 17 22.5" />
        <path d="M21 15.5 23 15" />
      </g>
    </IconSvg>
  );
}

/** Smooth scale + blur cross-fade container matching better-motion/icon-transitions.md. */
export function AnimatedIconSwap({
  activeKey,
  items,
  className,
}: {
  activeKey: string;
  items: readonly { readonly key: string; readonly node: ReactNode }[];
  className?: string;
}) {
  return (
    <span data-slot="icon-swap" className={cn("icon-swap-stack", className)} aria-hidden="true">
      {items.map((item) => (
        <span
          key={item.key}
          data-swap-key={item.key}
          data-visible={item.key === activeKey}
          className="icon-swap-layer"
        >
          {item.node}
        </span>
      ))}
    </span>
  );
}
