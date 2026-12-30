import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ChevronUp, Hand, LoaderCircle, ShieldAlert, ShieldCheck } from "lucide-react";
import { AnimatedIconSwap } from "@/components/ui/animated-tool-icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { PermissionMode, PermissionModeSource } from "@/features/sessions/api";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";

const options = [
  { value: "ask", Icon: Hand },
  { value: "auto", Icon: ShieldCheck },
  { value: "full", Icon: ShieldAlert },
] as const;

export function SessionPermissions({ mode, source = "global", globalMode, onChange, onResetToGlobal, disabled, saving, busy, pending = false }: {
  mode?: PermissionMode;
  source?: PermissionModeSource;
  globalMode?: PermissionMode;
  onChange: (mode: PermissionMode) => void;
  onResetToGlobal?: () => void;
  disabled: boolean;
  saving: boolean;
  busy: boolean;
  pending?: boolean;
}) {
  const { t } = useTranslation();
  const [openEpoch, setOpenEpoch] = useState<number | null>(null);
  const disabledTrackerRef = useRef({ disabled, epoch: 0 });
  if (disabledTrackerRef.current.disabled !== disabled) {
    disabledTrackerRef.current = {
      disabled,
      epoch: disabledTrackerRef.current.epoch + (disabled ? 1 : 0),
    };
  }
  const currentEpoch = disabledTrackerRef.current.epoch;
  const open = !disabled && openEpoch === currentEpoch;
  const [hoveredMode, setHoveredMode] = useState<PermissionMode | undefined>(undefined);
  const activeHoveredMode = open ? hoveredMode : undefined;
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const titleId = useId();
  const label = mode ? t(`settings:permissions.${mode}.short`) : t("settings:permissions.label");
  const Icon = options.find(option => option.value === mode)?.Icon ?? ShieldCheck;
  const title = saving
    ? t("settings:permissions.saving")
    : disabled
      ? (busy ? t("settings:permissions.busy") : t("settings:permissions.unavailable"))
      : pending
        ? t("settings:permissions.pendingNextTurn", { mode: label })
        : busy
          ? t("settings:permissions.changeNextTurn", { mode: label })
          : t("settings:permissions.change", { mode: label });
  const previewMode: PermissionMode = activeHoveredMode ?? mode ?? "ask";

  useEffect(() => {
    if (!open) return;
    const activeIndex = Math.max(0, options.findIndex(option => option.value === (mode ?? "ask")));
    optionRefs.current[activeIndex]?.focus();

    const handlePointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpenEpoch(null);
        setHoveredMode(undefined);
      }
    };
    const handleDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpenEpoch(null);
      setHoveredMode(undefined);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleDocumentKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleDocumentKeyDown, true);
    };
  }, [open, mode]);

  function closePanel(restoreFocus = false) {
    setOpenEpoch(null);
    setHoveredMode(undefined);
    if (restoreFocus) triggerRef.current?.focus();
  }

  function handleRadioKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (disabled) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePanel(true);
      return;
    }
    const currentIndex = Math.max(0, options.findIndex(option => option.value === (activeHoveredMode ?? mode ?? "ask")));
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (currentIndex + 1) % options.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (currentIndex - 1 + options.length) % options.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = options.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const target = options[nextIndex];
    if (!target) return;
    setHoveredMode(target.value);
    optionRefs.current[nextIndex]?.focus();
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={title}
        aria-busy={saving}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (disabled) return;
          setOpenEpoch(previous => {
            const next = previous === currentEpoch ? null : currentEpoch;
            if (next === null) setHoveredMode(undefined);
            return next;
          });
        }}
        className={cn(
          "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50",
          mode === "full"
            ? "border border-status-warning-border/75 bg-status-warning-bg/70 text-status-warning hover:bg-status-warning-bg"
            : "bg-muted/80 text-foreground hover:bg-muted",
        )}
      >
        <AnimatedIconSwap
          activeKey={saving ? "saving" : "mode"}
          items={[
            { key: "saving", node: <LoaderCircle className="size-3.5 motion-safe:animate-spin" /> },
            { key: "mode", node: <Icon className={cn("size-3.5", mode === "full" && "text-status-warning")} /> },
          ]}
        />
        <span>{saving ? t("settings:permissions.saving") : label}</span>
        {!saving && pending && (
          <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
        )}
        <ChevronUp
          className={cn("size-3 shrink-0 opacity-60 transition-transform duration-150", open && "rotate-180")}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          role="dialog"
          aria-labelledby={titleId}
          className="absolute end-0 bottom-full z-20 mb-2 w-64 max-w-[calc(100vw-40px)] rounded-xl border border-border/80 bg-popover p-3 text-popover-foreground shadow-(--shadow-overlay) animate-in fade-in-0 zoom-in-97 slide-in-from-bottom-1.5 duration-150"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <p id={titleId} className="text-xs font-medium text-muted-foreground">
              {t("settings:permissions.shortTitle")}
            </p>
            <span className="truncate text-[11px] text-muted-foreground/80">
              {t(source === "local" ? "settings:permissions.sessionOverride" : "settings:permissions.followingGlobal")}
            </span>
          </div>
          <div
            role="radiogroup"
            aria-label={t("settings:permissions.label")}
            onKeyDown={handleRadioKeyDown}
            className="grid grid-cols-3 gap-0.5 rounded-lg bg-muted/80 p-0.5"
          >
            {options.map(({ value, Icon: OptionIcon }, index) => {
              const selected = value === mode;
              const isFull = value === "full";
              return (
                <Tooltip key={value}>
                  <TooltipTrigger asChild>
                    <button
                      ref={el => { optionRefs.current[index] = el; }}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={t(`settings:permissions.${value}.name`)}
                      tabIndex={selected || (!mode && index === 0) ? 0 : -1}
                      disabled={disabled}
                      onMouseEnter={() => setHoveredMode(value)}
                      onMouseLeave={() => setHoveredMode(undefined)}
                      onFocus={() => setHoveredMode(value)}
                      onBlur={() => setHoveredMode(undefined)}
                      onClick={() => {
                        if (!disabled) {
                          onChange(value);
                          closePanel(true);
                        }
                      }}
                      className={cn(
                        "flex h-8 items-center justify-center rounded-[7px] transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-45",
                        selected
                          ? isFull
                            ? "bg-status-warning-bg text-status-warning shadow-2xs ring-1 ring-status-warning-border/60"
                            : "bg-background text-foreground shadow-2xs ring-1 ring-border/60"
                          : isFull
                            ? "text-muted-foreground hover:bg-status-warning-bg/50 hover:text-status-warning"
                            : "text-muted-foreground hover:bg-background/60 hover:text-foreground",
                      )}
                    >
                      <OptionIcon className="size-4" aria-hidden="true" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{t(`settings:permissions.${value}.name`)}</TooltipContent>
                </Tooltip>
              );
            })}
          </div>
          <div className="mt-2.5 min-h-[3.25rem]">
            <p className={cn(
              "text-[13px] leading-[1.35] font-medium",
              previewMode === "full" ? "text-status-warning" : "text-foreground",
            )}>
              {t(`settings:permissions.${previewMode}.name`)}
            </p>
            <p className="mt-0.5 text-xs leading-[1.45] text-muted-foreground">
              {t(`settings:permissions.${previewMode}.description`)}
            </p>
          </div>
          {source === "local" && onResetToGlobal && (
            <div className="mt-2 border-t border-border/60 pt-2">
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  if (!disabled) {
                    onResetToGlobal();
                    closePanel(true);
                  }
                }}
                className="w-full rounded-md px-2 py-1 text-start text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-45"
              >
                {t("settings:permissions.resetToGlobal", {
                  mode: t(`settings:permissions.${globalMode ?? "ask"}.short`),
                })}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
