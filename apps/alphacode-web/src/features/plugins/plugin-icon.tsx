import { Blocks, BookOpen, Bug, GitBranch, Layers, Plug, Terminal } from "lucide-react";
import { cn } from "@/lib/utils";
import type { PluginIconKey } from "./api";

export function PluginBrandIcon({
  iconKey,
  brandColor,
  size = "md",
  className,
}: {
  iconKey?: PluginIconKey;
  brandColor?: string;
  size?: "xs" | "sm" | "md" | "lg";
  className?: string;
}) {
  const boxSize = size === "xs"
    ? "size-5 rounded-md"
    : size === "sm"
      ? "size-7 rounded-lg"
      : size === "lg"
        ? "size-13 rounded-2xl"
        : "size-10 rounded-xl";
  const glyphSize = size === "xs"
    ? "size-3"
    : size === "sm"
      ? "size-3.5"
      : size === "lg"
        ? "size-6"
        : "size-5";

  if (iconKey === "figma") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center border border-border/80 bg-background shadow-xs dark:bg-card",
          boxSize,
          className,
        )}
      >
        <svg viewBox="0 0 38 57" className={glyphSize} fill="none">
          <path d="M19 28.5A9.5 9.5 0 1 1 28.5 19 9.5 9.5 0 0 1 19 28.5Z" fill="#1ABCFE" />
          <path d="M9.5 47.5A9.5 9.5 0 0 1 19 38v9.5a9.5 9.5 0 0 1-9.5 0Z" fill="#0ACF83" />
          <path d="M19 0v19h9.5a9.5 9.5 0 1 0 0-19H19Z" fill="#FF7262" />
          <path d="M0 9.5A9.5 9.5 0 0 0 9.5 19H19V0H9.5A9.5 9.5 0 0 0 0 9.5Z" fill="#F24E1E" />
          <path d="M0 28.5A9.5 9.5 0 0 0 9.5 38H19V19H9.5A9.5 9.5 0 0 0 0 28.5Z" fill="#A259FF" />
        </svg>
      </span>
    );
  }

  if (iconKey === "linear") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center border border-border/80 bg-[#5E6AD2]/10 text-[#5E6AD2] shadow-xs",
          boxSize,
          className,
        )}
      >
        <Layers className={glyphSize} />
      </span>
    );
  }

  if (iconKey === "github") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center border border-border/80 bg-foreground/8 text-foreground shadow-xs",
          boxSize,
          className,
        )}
      >
        <GitBranch className={glyphSize} />
      </span>
    );
  }

  if (iconKey === "notion") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center border border-border/80 bg-background text-foreground shadow-xs dark:bg-card",
          boxSize,
          className,
        )}
      >
        <BookOpen className={glyphSize} />
      </span>
    );
  }

  if (iconKey === "playwright") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center border border-border/80 bg-[#2EAD33]/12 text-[#2EAD33] shadow-xs",
          boxSize,
          className,
        )}
      >
        <Terminal className={glyphSize} />
      </span>
    );
  }

  if (iconKey === "context7") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center border border-border/80 bg-[#10B981]/12 text-[#10B981] shadow-xs",
          boxSize,
          className,
        )}
      >
        <Plug className={glyphSize} />
      </span>
    );
  }

  if (iconKey === "sentry") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center border border-border/80 bg-[#7553FF]/12 text-[#7553FF] shadow-xs",
          boxSize,
          className,
        )}
      >
        <Bug className={glyphSize} />
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center border border-border/80 bg-muted/60 text-foreground shadow-xs",
        boxSize,
        className,
      )}
      style={brandColor ? { color: brandColor } : undefined}
    >
      <Blocks className={glyphSize} />
    </span>
  );
}
