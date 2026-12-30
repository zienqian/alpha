import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  PointerSensor,
  closestCenter,
  pointerWithin,
  type CollisionDetection,
  type DropAnimationFunction,
} from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import { cn } from "@/lib/utils";
import type { ChannelTaskRecord } from "../api";

/**
 * Multica-grade PointerSensor: ignores presses inside portaled popups/menus
 * whose synthetic events bubble through React's tree to the card root.
 */
export class IssueCardPointerSensor extends PointerSensor {
  static override activators: typeof PointerSensor.activators = [
    {
      eventName: "onPointerDown",
      handler: (event, options) => {
        if (!event.currentTarget.contains(event.target as Node)) return false;
        const target = event.target as HTMLElement | null;
        if (target?.closest("[data-no-board-pan]")) return false;
        const base = PointerSensor.activators[0];
        return base ? base.handler(event, options) : false;
      },
    },
  ];
}

export function makeKanbanCollision(groupIds: ReadonlySet<string>): CollisionDetection {
  return args => {
    const pointer = pointerWithin(args);
    if (pointer.length > 0) {
      const items = pointer.filter(c => !groupIds.has(String(c.id)));
      if (items.length > 0) return items;
      return pointer;
    }
    return closestCenter(args);
  };
}

export const ISSUE_DROP_DURATION_MS = 170;
export const UI_EASE_OUT_CSS = "cubic-bezier(0.23, 1, 0.32, 1)";

export const ISSUE_DRAG_OVERLAY_CLASS = cn(
  "rotate-1 scale-[1.01] cursor-grabbing opacity-95 shadow-(--shadow-overlay) motion-reduce:rotate-0 motion-reduce:scale-100",
);

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Multica 170ms WAAPI drop animation: glides the lifted DragOverlay cleanly into
 * its target slot while straightening tilt & scale back to rest, hiding the
 * underlying slot with `visibility: hidden` until landing to avoid double-flash.
 */
export function createIssueDropAnimation(
  shouldSkipRef: RefObject<boolean>,
): DropAnimationFunction {
  return ({ active, dragOverlay, transform }) => {
    if (shouldSkipRef.current || prefersReducedMotion()) return;

    const overlayNode = dragOverlay.node;
    if (typeof overlayNode.animate !== "function") return;

    const delta = {
      x: dragOverlay.rect.left - active.rect.left,
      y: dragOverlay.rect.top - active.rect.top,
    };
    const finalTransform = {
      x: transform.x - delta.x,
      y: transform.y - delta.y,
      scaleX:
        transform.scaleX !== 1
          ? (active.rect.width * transform.scaleX) / dragOverlay.rect.width
          : 1,
      scaleY:
        transform.scaleY !== 1
          ? (active.rect.height * transform.scaleY) / dragOverlay.rect.height
          : 1,
    };

    const previousVisibility = active.node.style.visibility;
    active.node.style.visibility = "hidden";

    const innerCard = overlayNode.firstElementChild as HTMLElement | null;
    const timing: KeyframeAnimationOptions = {
      duration: ISSUE_DROP_DURATION_MS,
      easing: UI_EASE_OUT_CSS,
      fill: "forwards",
    };

    const outerAnim = overlayNode.animate(
      [
        { transform: CSS.Transform.toString(transform) ?? "none" },
        { transform: CSS.Transform.toString(finalTransform) ?? "none" },
      ],
      timing,
    );

    const innerStyle = innerCard ? getComputedStyle(innerCard) : null;
    const fromRotate =
      innerStyle?.rotate && innerStyle.rotate !== "none" ? innerStyle.rotate : "0deg";
    const fromScale =
      innerStyle?.scale && innerStyle.scale !== "none" ? innerStyle.scale : "1";

    const innerAnim =
      innerCard && innerStyle && typeof innerCard.animate === "function"
        ? innerCard.animate(
            [
              {
                rotate: fromRotate,
                scale: fromScale,
                opacity: innerStyle.opacity,
                boxShadow: innerStyle.boxShadow,
              },
              {
                rotate: "0deg",
                scale: "1",
                opacity: "1",
                boxShadow: "none",
              },
            ],
            timing,
          )
        : null;

    let cleaned = false;
    const cleanup = (cancelled: boolean) => {
      if (cleaned) return;
      cleaned = true;
      active.node.style.visibility = previousVisibility;
      if (cancelled) innerAnim?.cancel();
    };

    return new Promise<void>(resolve => {
      const finish = (cancelled: boolean) => {
        cleanup(cancelled);
        resolve();
      };
      outerAnim.onfinish = () => finish(false);
      outerAnim.oncancel = () => finish(true);
    });
  };
}

function columnsEqual(a: Record<string, string[]>, b: Record<string, string[]>): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const av = a[key];
    const bv = b[key];
    if (av === bv) continue;
    if (!av || !bv || av.length !== bv.length) return false;
    for (let i = 0; i < av.length; i++) {
      if (av[i] !== bv[i]) return false;
    }
  }
  return true;
}

/**
 * Multica drag/settle state machine: freezes local column ordering while dragging
 * or awaiting server settlement so optimistic drops never snap back then re-jump.
 */
export function useDragSettle(initialColumns: () => Record<string, string[]>) {
  const isDraggingRef = useRef(false);
  const isSettlingRef = useRef(false);
  const recentlyMovedRef = useRef(false);
  const [settleVersion, setSettleVersion] = useState(0);

  const [columns, setColumnsState] = useState<Record<string, string[]>>(initialColumns);
  const columnsRef = useRef(columns);
  columnsRef.current = columns;

  const setColumns = useCallback<Dispatch<SetStateAction<Record<string, string[]>>>>(update => {
    setColumnsState(prev => {
      const next = typeof update === "function" ? update(prev) : update;
      return columnsEqual(prev, next) ? prev : next;
    });
  }, []);

  useEffect(() => {
    const id = requestAnimationFrame(() => {
      recentlyMovedRef.current = false;
    });
    return () => cancelAnimationFrame(id);
  }, [columns]);

  const beginSettle = useCallback(() => {
    isSettlingRef.current = true;
    return () => {
      isSettlingRef.current = false;
      setSettleVersion(v => v + 1);
    };
  }, []);

  return {
    columns,
    setColumns,
    columnsRef,
    isDraggingRef,
    isSettlingRef,
    recentlyMovedRef,
    settleVersion,
    beginSettle,
  };
}

export function findColumnId(
  columns: Record<string, string[]>,
  id: string,
  groupIds: ReadonlySet<string>,
): string | null {
  if (groupIds.has(id)) return id;
  for (const [colId, ids] of Object.entries(columns)) {
    if (ids.includes(id)) return colId;
  }
  return null;
}

export function computeMoveAnchors(
  ids: readonly string[],
  activeId: string,
): { readonly beforeId: string | null; readonly afterId: string | null } {
  const idx = ids.indexOf(activeId);
  return {
    beforeId: idx > 0 ? (ids[idx - 1] ?? null) : null,
    afterId: idx >= 0 && idx < ids.length - 1 ? (ids[idx + 1] ?? null) : null,
  };
}

export function computeOptimisticPosition(
  ids: readonly string[],
  activeId: string,
  taskMap: ReadonlyMap<string, ChannelTaskRecord>,
): number {
  const idx = ids.indexOf(activeId);
  if (idx === -1) return taskMap.get(activeId)?.position ?? 0;
  const posOf = (id: string | undefined) => (id ? (taskMap.get(id)?.position ?? 0) : 0);
  if (ids.length === 1) return posOf(activeId);
  if (idx === 0) return posOf(ids[1]) - 1000;
  if (idx === ids.length - 1) return posOf(ids[idx - 1]) + 1000;
  return (posOf(ids[idx - 1]) + posOf(ids[idx + 1])) / 2;
}

// ==================== useBoardDragPan (Multica blank-area horizontal drag pan) ====================

const PAN_ACTIVATION_DISTANCE = 5;
const INTERACTIVE_SELECTOR = [
  "[data-board-card]",
  "[data-no-board-pan]",
  "a",
  "button",
  "input",
  "textarea",
  "select",
  "option",
  "label",
  "summary",
  "[role='button']",
  "[role='link']",
  "[role='menuitem']",
  "[role='option']",
  "[role='checkbox']",
  "[role='radio']",
  "[role='tab']",
  "[role='switch']",
  "[contenteditable='true']",
].join(", ");

export function useBoardDragPan<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const pointerIdRef = useRef<number | null>(null);
  const activeRef = useRef(false);
  const startXRef = useRef(0);
  const lastXRef = useRef(0);

  const reset = useCallback(() => {
    const el = ref.current;
    if (el && pointerIdRef.current !== null) {
      try {
        el.releasePointerCapture(pointerIdRef.current);
      } catch {
        // ignore if already released
      }
    }
    pointerIdRef.current = null;
    activeRef.current = false;
    if (el) {
      el.style.removeProperty("cursor");
      el.style.removeProperty("user-select");
      el.style.removeProperty("-webkit-user-select");
    }
  }, []);

  const onPointerDown = useCallback((event: React.PointerEvent<T>) => {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    const el = ref.current;
    if (!el) return;
    const target = event.target as Element | null;
    if (target?.closest(INTERACTIVE_SELECTOR)) return;

    pointerIdRef.current = event.pointerId;
    activeRef.current = false;
    startXRef.current = event.clientX;
    lastXRef.current = event.clientX;
    el.style.userSelect = "none";
    el.style.setProperty("-webkit-user-select", "none");
    try {
      el.setPointerCapture(event.pointerId);
    } catch {
      // ignore synthetic events
    }
    event.preventDefault();
  }, []);

  const onPointerMove = useCallback(
    (event: React.PointerEvent<T>) => {
      if (pointerIdRef.current === null || event.pointerId !== pointerIdRef.current) return;
      const el = ref.current;
      if (!el) return;
      if ((event.buttons & 1) === 0) {
        reset();
        return;
      }
      if (!activeRef.current) {
        if (Math.abs(event.clientX - startXRef.current) < PAN_ACTIVATION_DISTANCE) return;
        activeRef.current = true;
        el.style.cursor = "grabbing";
      }
      const delta = event.clientX - lastXRef.current;
      lastXRef.current = event.clientX;
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
      el.scrollLeft = Math.min(Math.max(el.scrollLeft - delta, 0), maxScroll);
      event.preventDefault();
    },
    [reset],
  );

  const onPointerUp = useCallback(
    (event: React.PointerEvent<T>) => {
      if (event.pointerId !== pointerIdRef.current) return;
      reset();
    },
    [reset],
  );

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const veto = (event: Event) => {
      if (pointerIdRef.current !== null) event.preventDefault();
    };
    el.addEventListener("selectstart", veto);
    el.addEventListener("dragstart", veto);
    return () => {
      el.removeEventListener("selectstart", veto);
      el.removeEventListener("dragstart", veto);
    };
  }, []);

  useEffect(() => {
    window.addEventListener("blur", reset);
    return () => window.removeEventListener("blur", reset);
  }, [reset]);

  return {
    ref,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: onPointerUp,
    onLostPointerCapture: onPointerUp,
  };
}
