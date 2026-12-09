import { cn } from "@/lib/utils";
import type { TeamAvatarTone } from "./api";

const toneClasses: Record<TeamAvatarTone, string> = {
  hr: "bg-foreground text-background",
  violet: "bg-violet-500/12 text-violet-700 dark:bg-violet-400/16 dark:text-violet-300",
  sky: "bg-sky-500/12 text-sky-700 dark:bg-sky-400/16 dark:text-sky-300",
  emerald: "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/16 dark:text-emerald-300",
  amber: "bg-amber-500/12 text-amber-700 dark:bg-amber-400/16 dark:text-amber-300",
  rose: "bg-rose-500/12 text-rose-700 dark:bg-rose-400/16 dark:text-rose-300",
};

export function TeamAvatar({
  initial,
  tone,
  size = "sm",
  className,
}: {
  initial: string;
  tone: TeamAvatarTone;
  size?: "xs" | "sm" | "md";
  className?: string;
}) {
  const sizeClass = size === "md"
    ? "size-7 text-[11.5px]"
    : size === "xs"
      ? "size-5 text-[9.5px]"
      : "size-5 text-[10px]";

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold ring-1 ring-inset ring-black/6 dark:ring-white/10",
        tone === "hr" && "text-[8.5px] tracking-tight",
        sizeClass,
        toneClasses[tone],
        className,
      )}
    >
      {initial}
    </span>
  );
}
