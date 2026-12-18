import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { Bookmark } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import {
  useMessageScroller,
  useMessageScrollerScrollable,
} from "@/components/ui/message-scroller";
import {
  readSessionBookmarks,
  SESSION_BOOKMARKS_STORAGE_KEY,
  toggleSessionBookmark,
  type OutlineEntry,
} from "@/features/sessions/domain/outline";
import { cn } from "@/lib/utils";

const BAR_WIDTH_CLASS: Record<OutlineEntry["tier"], string> = {
  sm: "w-2.5",
  md: "w-3.5",
  lg: "w-[18px]",
};

const HOVER_CLOSE_DELAY_MS = 110;
const CARD_EDGE_MARGIN = 12;
const DEFAULT_CARD_HEIGHT = 116;
const ACTIVE_TOP_THRESHOLD = 48;

function findMessageElement(viewport: HTMLElement, messageId: string): HTMLElement | null {
  const nodes = viewport.querySelectorAll<HTMLElement>("[data-message-id]");
  for (const node of nodes) {
    if (node.dataset.messageId === messageId) return node;
  }
  return null;
}

function computeActiveEntryId(
  viewport: HTMLElement | null,
  entries: readonly OutlineEntry[],
  scrollableEnd: boolean,
): string | null {
  if (entries.length === 0) return null;
  if (!scrollableEnd) return entries[entries.length - 1]?.id ?? null;
  if (!viewport) return entries[entries.length - 1]?.id ?? null;

  const viewportRect = viewport.getBoundingClientRect();
  if (viewportRect.height <= 0) return entries[entries.length - 1]?.id ?? null;

  const elementsById = new Map<string, HTMLElement>();
  for (const node of viewport.querySelectorAll<HTMLElement>("[data-message-id]")) {
    if (node.dataset.messageId) elementsById.set(node.dataset.messageId, node);
  }

  let matchedId: string | null = null;
  for (const entry of entries) {
    const el = elementsById.get(entry.id);
    if (!el) continue;
    const relTop = el.getBoundingClientRect().top - viewportRect.top;
    if (relTop <= ACTIVE_TOP_THRESHOLD) {
      matchedId = entry.id;
    } else {
      break;
    }
  }
  return matchedId ?? entries[0]?.id ?? null;
}

export const SessionOutline = memo(function SessionOutline({
  sessionId,
  entries,
  viewportRef,
}: {
  sessionId: string;
  entries: readonly OutlineEntry[];
  viewportRef: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useTranslation();
  const { scrollToEnd, scrollToMessage } = useMessageScroller();
  const scrollable = useMessageScrollerScrollable();

  const [bookmarks, setBookmarks] = useState<Set<string>>(() => readSessionBookmarks(sessionId));
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [scrolledActiveId, setScrolledActiveId] = useState<string | null>(null);
  const [cardTop, setCardTop] = useState<number>(CARD_EDGE_MARGIN);

  const navRef = useRef<HTMLElement>(null);
  const railListRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const barRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const closeTimerRef = useRef<number | null>(null);
  const lastInputWasPointerRef = useRef(false);
  const cancelJumpSettleRef = useRef<(() => void) | null>(null);
  const jumpSettlingRef = useRef(false);

  // Sync bookmarks when switching sessions or across tabs.
  useEffect(() => {
    cancelJumpSettleRef.current?.();
    cancelJumpSettleRef.current = null;
    jumpSettlingRef.current = false;
    setBookmarks(readSessionBookmarks(sessionId));
    setPreviewIndex(null);
    setPinnedId(null);
  }, [sessionId]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === SESSION_BOOKMARKS_STORAGE_KEY) {
        setBookmarks(readSessionBookmarks(sessionId));
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [sessionId]);

  // Clear pinned active indicator once the user scrolls manually (wheel, touch, scrollbar drag, or keys).
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !pinnedId) return;
    const clearImmediate = () => {
      cancelJumpSettleRef.current?.();
      cancelJumpSettleRef.current = null;
      jumpSettlingRef.current = false;
      setPinnedId(null);
    };
    const clearOnScroll = () => {
      if (!jumpSettlingRef.current) setPinnedId(null);
    };
    viewport.addEventListener("wheel", clearImmediate, { passive: true });
    viewport.addEventListener("touchmove", clearImmediate, { passive: true });
    viewport.addEventListener("pointerdown", clearImmediate, { passive: true });
    viewport.addEventListener("scroll", clearOnScroll, { passive: true });
    return () => {
      viewport.removeEventListener("wheel", clearImmediate);
      viewport.removeEventListener("touchmove", clearImmediate);
      viewport.removeEventListener("pointerdown", clearImmediate);
      viewport.removeEventListener("scroll", clearOnScroll);
    };
  }, [viewportRef, pinnedId]);

  // Clamp previewIndex if entries shrink (e.g. after rewind).
  useEffect(() => {
    if (previewIndex !== null && previewIndex >= entries.length) {
      setPreviewIndex(null);
    }
  }, [entries.length, previewIndex]);

  useEffect(() => () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    cancelJumpSettleRef.current?.();
  }, []);

  // Sync active turn directly from viewport scroll position for pixel-accurate scroll spy.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || entries.length === 0) return;
    let rafId: number | null = null;
    const sync = () => {
      rafId = null;
      const next = computeActiveEntryId(viewport, entries, scrollable.end);
      setScrolledActiveId(prev => (prev === next ? prev : next));
    };
    const schedule = () => {
      if (rafId === null) rafId = window.requestAnimationFrame(sync);
    };
    sync();
    viewport.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    return () => {
      viewport.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [viewportRef, entries, scrollable.end]);

  const activeId = useMemo(() => {
    if (entries.length === 0) return null;
    if (pinnedId && entries.some(entry => entry.id === pinnedId)) return pinnedId;
    if (!scrollable.end) return entries[entries.length - 1]?.id ?? null;
    if (scrolledActiveId && entries.some(entry => entry.id === scrolledActiveId)) return scrolledActiveId;
    return entries[entries.length - 1]?.id ?? null;
  }, [entries, pinnedId, scrollable.end, scrolledActiveId]);

  const activeIndex = useMemo(
    () => (activeId ? entries.findIndex(entry => entry.id === activeId) : -1),
    [entries, activeId],
  );

  // Keep the active bar inside the rail's own scroll viewport without scrolling outer containers.
  useEffect(() => {
    const list = railListRef.current;
    const bar = activeIndex >= 0 ? barRefs.current[activeIndex] : null;
    if (!list || !bar) return;
    const barTop = bar.offsetTop;
    const barBottom = barTop + bar.offsetHeight;
    if (barTop < list.scrollTop) {
      list.scrollTop = Math.max(0, barTop - 8);
    } else if (barBottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = barBottom - list.clientHeight + 8;
    }
  }, [activeIndex]);

  const cancelCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    cancelCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setPreviewIndex(null);
    }, HOVER_CLOSE_DELAY_MS);
  }, [cancelCloseTimer]);

  const updateCardPosition = useCallback((index: number | null) => {
    if (index === null) return;
    const nav = navRef.current;
    const bar = barRefs.current[index];
    if (!nav || !bar) return;
    const navRect = nav.getBoundingClientRect();
    const barRect = bar.getBoundingClientRect();
    if (navRect.height <= 0) {
      setCardTop(CARD_EDGE_MARGIN);
      return;
    }
    const barCenterY = barRect.top + barRect.height / 2 - navRect.top;
    const cardHeight = cardRef.current?.offsetHeight || DEFAULT_CARD_HEIGHT;
    const maxTop = Math.max(CARD_EDGE_MARGIN, navRect.height - cardHeight - CARD_EDGE_MARGIN);
    const nextTop = Math.min(maxTop, Math.max(CARD_EDGE_MARGIN, barCenterY - cardHeight / 2));
    setCardTop(Math.round(nextTop));
  }, []);

  useLayoutEffect(() => {
    updateCardPosition(previewIndex);
  }, [previewIndex, entries, updateCardPosition]);

  const handleToggleBookmark = useCallback((bookmarkKey: string) => {
    setBookmarks(toggleSessionBookmark(sessionId, bookmarkKey));
  }, [sessionId]);

  const jumpToEntry = useCallback((entry: OutlineEntry) => {
    cancelJumpSettleRef.current?.();
    cancelJumpSettleRef.current = null;
    setPinnedId(entry.id);

    const reducedMotion = typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior = reducedMotion ? "auto" : "smooth";

    const scrollTarget = (scrollBehavior: ScrollBehavior) => {
      const viewport = viewportRef.current;
      const targetEl = viewport ? findMessageElement(viewport, entry.id) : null;
      if (viewport && targetEl) {
        const viewportRect = viewport.getBoundingClientRect();
        const targetRect = targetEl.getBoundingClientRect();
        const content = viewport.querySelector<HTMLElement>('[data-slot="message-scroller-content"]');
        const spacer = viewport.querySelector<HTMLElement>("[data-message-scroller-spacer]");
        const spacerHeight = spacer && !spacer.hidden ? spacer.getBoundingClientRect().height : 0;
        const contentHeight = Math.max(0, viewport.scrollHeight - spacerHeight);
        const paddingTop = content ? Number.parseFloat(window.getComputedStyle(content).paddingTop) || 0 : 0;
        const targetTop = targetRect.top - viewportRect.top + viewport.scrollTop - paddingTop;

        if (targetTop + viewport.clientHeight > contentHeight + 1) {
          scrollToEnd({ behavior: scrollBehavior });
          return { hitEnd: true };
        }
      }
      scrollToMessage(entry.id, { align: "start", behavior: scrollBehavior, scrollMargin: 0 });
      return { hitEnd: false };
    };

    const viewport = viewportRef.current;
    const { hitEnd } = scrollTarget(behavior);
    if (!viewport) return;

    jumpSettlingRef.current = true;
    let settled = false;
    let fallbackTimer: number | null = null;
    let idleTimer: number | null = null;
    let realignTimer: number | null = null;
    let settleRaf: number | null = null;

    const cleanup = () => {
      viewport.removeEventListener("scrollend", onSettle);
      viewport.removeEventListener("scroll", onScrollActivity);
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
      if (idleTimer !== null) window.clearTimeout(idleTimer);
      if (realignTimer !== null) window.clearTimeout(realignTimer);
      if (settleRaf !== null) window.cancelAnimationFrame(settleRaf);
      fallbackTimer = null;
      idleTimer = null;
      realignTimer = null;
      settleRaf = null;
    };

    const onScrollActivity = () => {
      if (settled) return;
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (idleTimer !== null) window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(onSettle, 150);
    };

    const onSettle = () => {
      if (settled) return;
      settled = true;
      cleanup();

      // Re-align after scroll settles in case content-visibility: auto resized items above the target.
      let cancelled = false;
      cancelJumpSettleRef.current = () => {
        cancelled = true;
        cleanup();
      };

      const finishSettle = () => {
        if (cancelled) return;
        cancelJumpSettleRef.current = null;
        jumpSettlingRef.current = false;
        const remainingToBottom = Math.max(0, viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop);
        if (remainingToBottom > 8) {
          setPinnedId(null);
        }
      };

      const realign = (attempt: number, stableCount: number) => {
        if (cancelled) return;
        const targetEl = findMessageElement(viewport, entry.id);
        const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
        const atBottom = maxScroll - viewport.scrollTop <= 8;
        if (!hitEnd && targetEl && !atBottom) {
          const relTop = targetEl.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
          if (relTop < 4 || relTop > 40) {
            scrollTarget("auto");
            if (attempt < 8) {
              realignTimer = window.setTimeout(() => realign(attempt + 1, 0), 60);
              return;
            }
          } else if (stableCount < 1 && attempt < 8) {
            // Confirm one post-paint tick stays settled against deferred content-visibility resizing.
            realignTimer = window.setTimeout(() => realign(attempt + 1, stableCount + 1), 60);
            return;
          }
        }
        settleRaf = window.requestAnimationFrame(finishSettle);
      };

      realign(0, 0);
    };

    viewport.addEventListener("scroll", onScrollActivity, { passive: true });
    settleRaf = window.requestAnimationFrame(() => {
      if (settled) return;
      viewport.addEventListener("scrollend", onSettle, { once: true });
    });
    fallbackTimer = window.setTimeout(onSettle, behavior === "smooth" ? 1200 : 60);
    cancelJumpSettleRef.current = () => {
      settled = true;
      cleanup();
    };
  }, [scrollToEnd, scrollToMessage, viewportRef]);

  const handleBarKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    lastInputWasPointerRef.current = false;
    if (event.key === "Escape") {
      event.preventDefault();
      setPreviewIndex(null);
      return;
    }
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown") nextIndex = Math.min(entries.length - 1, index + 1);
    else if (event.key === "ArrowUp") nextIndex = Math.max(0, index - 1);
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = entries.length - 1;
    if (nextIndex !== null && nextIndex !== index) {
      event.preventDefault();
      barRefs.current[nextIndex]?.focus();
      setPreviewIndex(nextIndex);
    }
  }, [entries.length]);

  const handleNavBlur = useCallback((event: FocusEvent<HTMLElement>) => {
    const nextFocus = event.relatedTarget as Node | null;
    if (!nextFocus || !navRef.current?.contains(nextFocus)) {
      setPreviewIndex(null);
    }
  }, []);

  const handleNavKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && previewIndex !== null) {
      event.preventDefault();
      const targetBar = barRefs.current[previewIndex];
      setPreviewIndex(null);
      targetBar?.focus();
    }
  }, [previewIndex]);

  if (entries.length < 2) return null;
  const viewport = viewportRef.current;
  const isShortNonScrollable = entries.length < 3
    && !scrollable.start
    && !scrollable.end
    && Boolean(
      viewport
      && viewport.clientHeight > 0
      && viewport.scrollHeight >= viewport.clientHeight
      && viewport.scrollHeight <= viewport.clientHeight + 4,
    );
  if (isShortNonScrollable) return null;

  const previewEntry = previewIndex !== null ? entries[previewIndex] ?? null : null;
  const previewBookmarked = previewEntry ? bookmarks.has(previewEntry.bookmarkKey) : false;

  return (
    <nav
      ref={navRef}
      data-slot="session-outline"
      aria-label={t("sessions:outline.label")}
      onBlur={handleNavBlur}
      onKeyDown={handleNavKeyDown}
      className="pointer-events-none absolute inset-y-0 inset-s-0 z-20 hidden items-center ps-3.5 @[800px]:flex"
    >
      <div
        ref={railListRef}
        onPointerEnter={cancelCloseTimer}
        onPointerLeave={scheduleClose}
        onScroll={() => updateCardPosition(previewIndex)}
        className="pointer-events-auto flex max-h-[min(60%,420px)] flex-col overflow-y-auto overscroll-contain py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {entries.map((entry, index) => {
          const isActive = entry.id === activeId;
          const isPreviewed = index === previewIndex;
          const isBookmarked = bookmarks.has(entry.bookmarkKey);
          const highlighted = isPreviewed || (isActive && previewIndex === null);
          const restingActive = isActive && previewIndex !== null && !isPreviewed;
          const barLabel = isBookmarked
            ? t("sessions:outline.jumpToBookmarkedTurn", { index: entry.index, title: entry.title })
            : t("sessions:outline.jumpToTurn", { index: entry.index, title: entry.title });

          return (
            <button
              key={entry.id}
              ref={el => { barRefs.current[index] = el; }}
              type="button"
              data-slot="session-outline-bar"
              data-active={isActive ? "true" : "false"}
              data-previewed={isPreviewed ? "true" : "false"}
              data-bookmarked={isBookmarked ? "true" : "false"}
              aria-current={isActive ? "true" : undefined}
              aria-label={barLabel}
              onPointerDown={() => { lastInputWasPointerRef.current = true; }}
              onPointerEnter={() => {
                cancelCloseTimer();
                setPreviewIndex(index);
              }}
              onFocus={() => {
                if (!lastInputWasPointerRef.current) {
                  cancelCloseTimer();
                  setPreviewIndex(index);
                }
              }}
              onKeyDown={event => handleBarKeyDown(event, index)}
              onClick={() => jumpToEntry(entry)}
              className="group/bar flex h-3 w-8 shrink-0 cursor-pointer items-center justify-start rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "block h-[2px] rounded-full transition-[width,background-color] duration-150 ease-out",
                  highlighted
                    ? "w-6 bg-foreground"
                    : restingActive
                      ? "w-[18px] bg-foreground/55"
                      : cn(
                        BAR_WIDTH_CLASS[entry.tier],
                        isBookmarked
                          ? "bg-foreground/45 group-hover/bar:bg-foreground"
                          : "bg-foreground/20 group-hover/bar:bg-foreground/75",
                      ),
                )}
              />
              {isBookmarked && (
                <span
                  aria-hidden="true"
                  className={cn(
                    "ms-1 size-[3px] shrink-0 rounded-full transition-colors duration-150 ease-out",
                    highlighted ? "bg-foreground" : "bg-foreground/65",
                  )}
                />
              )}
            </button>
          );
        })}
      </div>

      {previewEntry && (
        <div
          data-slot="session-outline-popover"
          onPointerEnter={cancelCloseTimer}
          onPointerLeave={scheduleClose}
          style={{ top: cardTop }}
          className="pointer-events-auto absolute inset-s-[calc(0.875rem+2rem)] z-30 ps-2.5 transition-[top] duration-120 ease-out"
        >
          <div
            ref={cardRef}
            className="surface-overlay w-[300px] max-w-[calc(100cqw-64px)] origin-left rounded-2xl px-4 py-3.5 text-start rtl:origin-right motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-[0.97] motion-safe:slide-in-from-left-1 motion-safe:duration-150"
          >
            <div className="flex items-start justify-between gap-2.5">
              <button
                type="button"
                onClick={() => jumpToEntry(previewEntry)}
                className="min-w-0 flex-1 cursor-pointer rounded-xs text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <p className="truncate text-[0.875rem] leading-[1.4] font-semibold tracking-[-0.01em] text-foreground">
                  {previewEntry.title}
                </p>
              </button>
              <button
                type="button"
                aria-label={previewBookmarked ? t("sessions:outline.removeBookmark") : t("sessions:outline.addBookmark")}
                aria-pressed={previewBookmarked}
                title={previewBookmarked ? t("sessions:outline.removeBookmark") : t("sessions:outline.addBookmark")}
                onClick={event => {
                  event.stopPropagation();
                  handleToggleBookmark(previewEntry.bookmarkKey);
                }}
                className={cn(
                  "-me-1 -mt-0.5 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-150 ease-out hover:bg-accent hover:text-foreground enabled:active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring",
                  previewBookmarked && "text-foreground",
                )}
              >
                <Bookmark
                  className={cn("size-4", previewBookmarked && "fill-current")}
                  aria-hidden="true"
                />
              </button>
            </div>
            {previewEntry.preview && (
              <button
                type="button"
                tabIndex={-1}
                onClick={() => jumpToEntry(previewEntry)}
                className="mt-2 block w-full cursor-pointer text-start outline-none"
              >
                <p className="line-clamp-3 break-words text-[0.8125rem] leading-[1.55] text-muted-foreground">
                  {previewEntry.preview}
                </p>
              </button>
            )}
          </div>
        </div>
      )}
    </nav>
  );
});
