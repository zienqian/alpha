import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, useReducedMotion } from "motion/react";
import * as m from "motion/react-m";
import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileText,
  Image as ImageIcon,
  Plug,
  Volume2,
} from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { exitTransition, swapSpring } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { AlfiAvatar } from "./alfi-avatar";
import {
  alfiDocumentURL,
  type AlfiMessage,
  type PersonalActiveTaskSummary,
} from "./api";
import { personalTaskStatusDotClass, presentPersonalTaskStatus } from "./task-session-sheet";

export interface AlfiOutputItem {
  readonly href: string;
  readonly label: string;
  readonly isImage: boolean;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|bmp|avif)$/i;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\(([^)\s]+)\)/g;
const EXTERNAL_URL_RE = /^(?:https?:|mailto:|tel:|#)/i;

function basenameOf(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/");
  return parts.at(-1) || rawPath;
}

export function extractAlfiOutputs(
  activeTasks: readonly PersonalActiveTaskSummary[],
  messages: readonly AlfiMessage[],
): AlfiOutputItem[] {
  const seen = new Set<string>();
  const items: AlfiOutputItem[] = [];

  const pushItem = (href: string, label?: string) => {
    const trimmedHref = href.trim();
    if (!trimmedHref || EXTERNAL_URL_RE.test(trimmedHref)) return;
    if (seen.has(trimmedHref)) return;
    seen.add(trimmedHref);
    const resolvedLabel = (label?.trim() || basenameOf(trimmedHref)).trim();
    items.push({
      href: trimmedHref,
      label: resolvedLabel,
      isImage: IMAGE_EXT_RE.test(trimmedHref) || IMAGE_EXT_RE.test(resolvedLabel),
    });
  };

  for (let i = activeTasks.length - 1; i >= 0; i--) {
    const task = activeTasks[i];
    if (task?.outputRef) {
      pushItem(task.outputRef);
    }
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role !== "assistant" || !message.text) continue;
    MARKDOWN_LINK_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = MARKDOWN_LINK_RE.exec(message.text)) !== null) {
      const label = match[1];
      const href = match[2];
      if (href) pushItem(href, label);
    }
  }

  return items;
}

export interface AlfiOverviewCardProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly mascotActive: boolean;
  readonly statusKind: "idle" | "thinking" | "working" | "in_call" | "attention";
  readonly statusText: string;
  readonly connectedCount: number;
  readonly activeScheduleCount: number;
  readonly voiceActive: boolean;
  readonly voiceReady: boolean;
  readonly activeTasks: readonly PersonalActiveTaskSummary[];
  readonly recentTasks?: readonly PersonalActiveTaskSummary[];
  readonly messages: readonly AlfiMessage[];
  readonly hasOpenModal: boolean;
  readonly triggerRefs: ReadonlyArray<React.RefObject<HTMLElement | null>>;
  readonly onOpenConnectors: () => void;
  readonly onOpenSchedules: () => void;
  readonly onOpenVoiceSetup: () => void;
  readonly onSelectTask?: (task: PersonalActiveTaskSummary) => void;
}

export function AlfiOverviewCard({
  open,
  onClose,
  mascotActive,
  statusKind,
  statusText,
  connectedCount,
  activeScheduleCount,
  voiceActive,
  voiceReady,
  activeTasks,
  recentTasks,
  messages,
  hasOpenModal,
  triggerRefs,
  onOpenConnectors,
  onOpenSchedules,
  onOpenVoiceSetup,
  onSelectTask,
}: AlfiOverviewCardProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const cardRef = useRef<HTMLElement>(null);
  const [showAllActivity, setShowAllActivity] = useState(false);
  const [showAllOutputs, setShowAllOutputs] = useState(false);

  const activityTasks = recentTasks ?? activeTasks;
  const visibleActivityTasks = showAllActivity ? activityTasks : activityTasks.slice(0, 4);

  const outputs = useMemo(
    () => extractAlfiOutputs(activityTasks, messages),
    [activityTasks, messages],
  );
  const visibleOutputs = showAllOutputs ? outputs : outputs.slice(0, 3);

  useEffect(() => {
    if (!open) {
      setShowAllActivity(false);
      setShowAllOutputs(false);
    }
  }, [open]);

  useEffect(() => {
    if (!open || hasOpenModal) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (cardRef.current?.contains(target)) return;
      if (triggerRefs.some(ref => ref.current?.contains(target))) return;
      if (target instanceof Element && target.closest("[data-slot='popover-content'], [data-slot='dropdown-menu-content'], [role='dialog']")) {
        return;
      }
      onClose();
    };

    window.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [open, hasOpenModal, onClose, triggerRefs]);

  const statusDotClass =
    statusKind === "in_call" || statusKind === "idle"
      ? "bg-status-success"
      : statusKind === "attention"
        ? "bg-status-warning"
        : "bg-foreground/75 motion-safe:animate-pulse";

  const connectorsSummary = connectedCount > 0
    ? t("workspace:alfiConnectorsConnectedCount", { count: connectedCount })
    : t("workspace:alfiConnectorsNone");

  const schedulesSummary = activeScheduleCount > 0
    ? t("workspace:alfiSchedulesActiveCount", { count: activeScheduleCount })
    : t("workspace:alfiSchedulesNone");

  const voiceSummary = voiceActive
    ? t("workspace:alfiVoiceStatusActive")
    : voiceReady
      ? t("workspace:alfiVoiceStatusReady")
      : t("workspace:alfiVoiceStatusSetup");

  return (
    <AnimatePresence initial={false}>
      {open && (
        <m.aside
          ref={cardRef}
          key="alfi-overview-card"
          aria-label={t("workspace:alfiPanelTitle")}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -8, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0, transition: { duration: 0.1 } } : { opacity: 0, y: -6, scale: 0.97, transition: exitTransition }}
          transition={reducedMotion ? { duration: 0.14, ease: "easeOut" } : swapSpring}
          className="absolute top-14 end-3.5 z-20 w-[276px] max-w-[calc(100%-1.75rem)] origin-top-right sm:end-5"
        >
          <div className="relative mt-2.5 rounded-[20px] border border-border/80 bg-popover/98 text-popover-foreground shadow-(--shadow-overlay) backdrop-blur-md">
            {/* Header with peeking Alfi mascot */}
            <div className="flex items-center gap-3 px-4 pt-3.5 pb-3">
              <div className="relative -mt-6 flex size-13 shrink-0 items-center justify-center rounded-full border border-border/75 bg-card shadow-[0_4px_14px_-4px_oklch(0_0_0/0.14)] dark:shadow-[0_4px_16px_-4px_oklch(0_0_0/0.5)]">
                <AlfiAvatar active={mascotActive} className="h-[34px] w-[38px]" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[15px] leading-tight font-semibold tracking-[-0.015em] text-foreground">
                  {t("workspace:alfi")}
                </div>
                <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span className={cn("size-1.5 shrink-0 rounded-full", statusDotClass)} aria-hidden="true" />
                  <span className="truncate">{statusText}</span>
                </div>
              </div>
            </div>

            <div className="max-h-[min(64vh,440px)] overflow-y-auto overscroll-contain px-2.5 pb-3 [scrollbar-width:thin]">
              {/* Configuration rows */}
              <div className="space-y-0.5">
                <button
                  type="button"
                  onClick={onOpenConnectors}
                  className="group flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-start transition-colors duration-150 hover:bg-muted/80 focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-ring active:scale-[0.99]"
                >
                  <Plug className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                    {t("workspace:alfiConnectors")}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
                    {connectedCount > 0 && (
                      <span className="size-1.5 rounded-full bg-status-success" aria-hidden="true" />
                    )}
                    <span>{connectorsSummary}</span>
                    <ChevronRight className="size-3.5 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                  </span>
                </button>

                <button
                  type="button"
                  onClick={onOpenSchedules}
                  className="group flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-start transition-colors duration-150 hover:bg-muted/80 focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-ring active:scale-[0.99]"
                >
                  <CalendarClock className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                    {t("workspace:alfiSchedules")}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
                    {activeScheduleCount > 0 && (
                      <span className="size-1.5 rounded-full bg-foreground/65" aria-hidden="true" />
                    )}
                    <span>{schedulesSummary}</span>
                    <ChevronRight className="size-3.5 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                  </span>
                </button>

                <button
                  type="button"
                  onClick={onOpenVoiceSetup}
                  className="group flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-start transition-colors duration-150 hover:bg-muted/80 focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-ring active:scale-[0.99]"
                >
                  <Volume2 className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                    {t("workspace:alfiVoiceSettings")}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
                    {voiceActive && (
                      <span className="size-1.5 rounded-full bg-status-success motion-safe:animate-pulse" aria-hidden="true" />
                    )}
                    <span>{voiceSummary}</span>
                    <ChevronRight className="size-3.5 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                  </span>
                </button>
              </div>

              {/* Recent activity */}
              <div className="mt-3.5 px-2.5">
                <div className="text-[11.5px] font-medium text-muted-foreground">
                  {t("workspace:alfiRecentActivity")}
                </div>
                {activityTasks.length > 0 ? (
                  <>
                    <ul className="mt-1.5 space-y-0.5">
                      {visibleActivityTasks.map(task => (
                        <li key={task.id}>
                          <button
                            type="button"
                            onClick={() => onSelectTask?.(task)}
                            aria-label={t("workspace:alfiTaskOpenSession", { title: task.title })}
                            title={task.title}
                            className="group flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 -mx-1.5 text-start text-xs text-foreground/90 transition-colors hover:bg-muted/80 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-ring active:scale-[0.99]"
                          >
                            <span
                              aria-hidden="true"
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                personalTaskStatusDotClass(task.status),
                              )}
                            />
                            <span className="min-w-0 flex-1 truncate">
                              {task.title}
                            </span>
                            <span className="shrink-0 text-[11px] text-muted-foreground">
                              {presentPersonalTaskStatus(t, task.status)}
                            </span>
                            <ChevronRight
                              className="size-3.5 shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5"
                              aria-hidden="true"
                            />
                          </button>
                        </li>
                      ))}
                    </ul>
                    {activityTasks.length > 4 && (
                      <button
                        type="button"
                        onClick={() => setShowAllActivity(prev => !prev)}
                        className="mt-1 inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                      >
                        {showAllActivity
                          ? <ChevronUp className="size-3.5" aria-hidden="true" />
                          : <ChevronDown className="size-3.5" aria-hidden="true" />}
                        <span>{showAllActivity ? t("workspace:alfiShowLess") : t("workspace:alfiShowMore")}</span>
                      </button>
                    )}
                  </>
                ) : (
                  <p className="mt-1.5 text-xs text-muted-foreground/75">
                    {t("workspace:alfiNoRecentActivity")}
                  </p>
                )}
              </div>

              {/* Outputs (when local files exist) */}
              {outputs.length > 0 && (
                <div className="mt-3.5 px-2.5">
                  <div className="text-[11.5px] font-medium text-muted-foreground">
                    {t("workspace:alfiOutputs")}
                  </div>
                  <ul className="mt-1.5 space-y-0.5">
                    {visibleOutputs.map(item => (
                      <li key={item.href}>
                        <a
                          href={alfiDocumentURL(item.href)}
                          target="_blank"
                          rel="noreferrer"
                          className="flex items-center gap-2 rounded-lg px-1.5 py-1.5 -mx-1.5 text-xs text-foreground/90 transition-colors hover:bg-muted/80 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-ring"
                        >
                          {item.isImage
                            ? <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                            : <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                          <span className="min-w-0 flex-1 truncate">{item.label}</span>
                        </a>
                      </li>
                    ))}
                  </ul>
                  {outputs.length > 3 && (
                    <button
                      type="button"
                      onClick={() => setShowAllOutputs(prev => !prev)}
                      className="mt-1 inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                    >
                      {showAllOutputs
                        ? <ChevronUp className="size-3.5" aria-hidden="true" />
                        : <ChevronDown className="size-3.5" aria-hidden="true" />}
                      <span>{showAllOutputs ? t("workspace:alfiShowLess") : t("workspace:alfiShowMore")}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </m.aside>
      )}
    </AnimatePresence>
  );
}
