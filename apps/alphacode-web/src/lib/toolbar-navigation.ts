import type { FocusEvent, KeyboardEvent } from "react";

const FOCUSABLE_BUTTON_SELECTOR = 'button:not(:disabled), [role="button"]:not([aria-disabled="true"])';

function isElementVisible(element: HTMLElement): boolean {
  if (element.hidden || element.closest("[hidden]")) return false;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

export function getToolbarControls(toolbar: HTMLElement): HTMLElement[] {
  return Array.from(toolbar.querySelectorAll<HTMLElement>(FOCUSABLE_BUTTON_SELECTOR)).filter(isElementVisible);
}

/**
 * Keeps roving tabindex synchronized inside a WAI-ARIA APG horizontal toolbar:
 * one Tab stop for the entire group, with ArrowLeft/ArrowRight/Home/End moving focus.
 */
export function syncToolbarTabStops(toolbar: HTMLElement, activeElement?: HTMLElement | null): void {
  const controls = getToolbarControls(toolbar);
  if (controls.length === 0) return;
  const target = (activeElement && controls.includes(activeElement) ? activeElement : undefined)
    ?? controls.find(control => control.tabIndex === 0)
    ?? controls[0];
  for (const control of controls) {
    control.tabIndex = control === target ? 0 : -1;
  }
}

export function handleToolbarFocusCapture(event: FocusEvent<HTMLElement>): void {
  const toolbar = event.currentTarget;
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (!target || !toolbar.contains(target)) return;
  const control = target.closest<HTMLElement>(FOCUSABLE_BUTTON_SELECTOR);
  if (control && toolbar.contains(control)) {
    syncToolbarTabStops(toolbar, control);
  }
}

export function handleToolbarKeyDown(event: KeyboardEvent<HTMLElement>): void {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") {
    return;
  }

  const toolbar = event.currentTarget;
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (!target || !toolbar.contains(target)) return;
  const current = target.closest<HTMLElement>(FOCUSABLE_BUTTON_SELECTOR);
  if (!current || !toolbar.contains(current)) return;

  const controls = getToolbarControls(toolbar);
  if (controls.length <= 1) return;
  const currentIndex = controls.indexOf(current);
  if (currentIndex < 0) return;

  const isRtl = typeof window !== "undefined" && typeof window.getComputedStyle === "function"
    ? window.getComputedStyle(toolbar).direction === "rtl"
    : false;
  const forwardKey = isRtl ? "ArrowLeft" : "ArrowRight";
  const backwardKey = isRtl ? "ArrowRight" : "ArrowLeft";

  let nextIndex = currentIndex;
  if (event.key === forwardKey) {
    nextIndex = (currentIndex + 1) % controls.length;
  } else if (event.key === backwardKey) {
    nextIndex = (currentIndex - 1 + controls.length) % controls.length;
  } else if (event.key === "Home") {
    nextIndex = 0;
  } else if (event.key === "End") {
    nextIndex = controls.length - 1;
  }

  if (nextIndex === currentIndex) return;
  event.preventDefault();
  const nextControl = controls[nextIndex];
  if (!nextControl) return;
  syncToolbarTabStops(toolbar, nextControl);
  nextControl.focus();
}
