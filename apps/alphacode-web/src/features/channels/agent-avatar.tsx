import { cn } from "@/lib/utils";
import type { ChannelAgentPresence } from "./api";

interface PixelPalette {
  readonly bg: string;
  readonly face: string;
  readonly ink: string;
  readonly accent: string;
}

const PALETTES: readonly PixelPalette[] = [
  { bg: "#F4EFE6", face: "#E7C5A5", ink: "#242220", accent: "#C97B4B" },
  { bg: "#EDF3F0", face: "#CBE0D5", ink: "#1F2925", accent: "#4A8C6F" },
  { bg: "#EEF1F7", face: "#C9D6EC", ink: "#1E2430", accent: "#4E73B5" },
  { bg: "#F5EEF4", face: "#E4CCE0", ink: "#2B202A", accent: "#9B5F93" },
  { bg: "#F5F1E8", face: "#E9DBA8", ink: "#29251D", accent: "#B58D2D" },
  { bg: "#F3EFEF", face: "#E3C8C5", ink: "#2B2120", accent: "#B85C54" },
];

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/**
 * Deterministic 8×8 pixel-face SVG inspired by Raft's agent portraits,
 * tuned to AlphaCode's calm neutral palette.
 */
function PixelFaceSvg({ seed, isCindy }: { readonly seed: string; readonly isCindy?: boolean }) {
  const h = hashString(seed.toLowerCase());
  const palette = isCindy ? PALETTES[0]! : PALETTES[h % PALETTES.length]!;
  const variant = isCindy ? 0 : h % 3;

  return (
    <svg
      viewBox="0 0 8 8"
      shapeRendering="crispEdges"
      className="size-full block"
      aria-hidden="true"
    >
      <rect width="8" height="8" fill={palette.bg} />
      {/* Hair / crown */}
      {variant === 0 ? (
        <>
          <rect x="1" y="1" width="6" height="2" fill={palette.ink} />
          <rect x="1" y="2" width="1" height="3" fill={palette.ink} />
          <rect x="6" y="2" width="1" height="3" fill={palette.ink} />
          <rect x="2" y="2" width="4" height="4" fill={palette.face} />
          <rect x="2" y="1" width="2" height="1" fill={palette.accent} />
        </>
      ) : variant === 1 ? (
        <>
          <rect x="2" y="1" width="4" height="1" fill={palette.ink} />
          <rect x="1" y="2" width="6" height="4" fill={palette.face} />
          <rect x="1" y="2" width="1" height="1" fill={palette.ink} />
          <rect x="6" y="2" width="1" height="1" fill={palette.ink} />
        </>
      ) : (
        <>
          <rect x="1" y="1" width="6" height="1" fill={palette.accent} />
          <rect x="2" y="2" width="4" height="4" fill={palette.face} />
          <rect x="1" y="2" width="1" height="2" fill={palette.ink} />
          <rect x="6" y="2" width="1" height="2" fill={palette.ink} />
        </>
      )}
      {/* Eyes */}
      <rect x="2" y="3" width="1" height="1" fill={palette.ink} />
      <rect x="5" y="3" width="1" height="1" fill={palette.ink} />
      {/* Smile / expression */}
      <rect x="3" y="5" width="2" height="1" fill={palette.ink} />
      {/* Collar / shoulders */}
      <rect x="2" y="6" width="4" height="2" fill={palette.ink} />
      <rect x="3" y="6" width="2" height="1" fill={palette.accent} />
    </svg>
  );
}

export function presenceDotTone(presence: ChannelAgentPresence): string {
  if (presence === "online") return "bg-status-success";
  if (presence === "working") return "bg-status-warning";
  if (presence === "error") return "bg-status-danger";
  return "bg-muted-foreground/45";
}

export function ChannelAvatar({
  kind,
  seed,
  label,
  presence,
  size = "md",
  className,
}: {
  readonly kind: "user" | "agent" | "system";
  readonly seed: string;
  readonly label?: string;
  readonly presence?: ChannelAgentPresence;
  readonly size?: "xs" | "sm" | "md" | "lg";
  readonly className?: string;
}) {
  const boxClass = size === "xs"
    ? "size-4.5 rounded-[4px]"
    : size === "sm"
      ? "size-5.5 rounded-[6px]"
      : size === "lg"
        ? "size-10 rounded-[10px]"
        : "size-8 rounded-[8px]";

  const dotClass = size === "xs"
    ? "size-1.5 -bottom-0.5 -right-0.5 rounded-[2px]"
    : size === "sm"
      ? "size-2 -bottom-0.5 -right-0.5 rounded-[2.5px]"
      : size === "lg"
        ? "size-2.5 -bottom-0.5 -right-0.5 rounded-[3px]"
        : "size-2.5 -bottom-0.5 -right-0.5 rounded-[3px]";

  const isCindy = seed.toLowerCase() === "cindy";

  return (
    <span className={cn("relative inline-flex shrink-0 select-none", className)}>
      <span
        className={cn(
          "inline-flex items-center justify-center overflow-hidden border",
          boxClass,
          kind === "user"
            ? "border-transparent bg-primary font-medium text-primary-foreground"
            : kind === "agent"
              ? "border-border/80 bg-muted"
              : "border-separator bg-surface-sunken text-muted-foreground",
          size === "xs" ? "text-[9px]" : size === "sm" ? "text-[10px]" : "text-xs",
        )}
      >
        {kind === "agent" ? (
          <PixelFaceSvg seed={seed} isCindy={isCindy} />
        ) : (
          <span>{(label ?? seed).slice(0, 1).toUpperCase()}</span>
        )}
      </span>
      {presence && (
        <span
          aria-hidden="true"
          className={cn(
            "absolute border border-background",
            dotClass,
            presenceDotTone(presence),
          )}
        />
      )}
    </span>
  );
}
