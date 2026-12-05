import { useRef } from "react";
import { useKeyboard } from "@opentui/react";
import type { Chat } from "@alpha/alphacode-app-server/contracts";

export interface KeyboardActions {
  readonly commandOpen?: () => boolean;
  readonly hasDraft?: () => boolean;
  readonly onClearDraft?: () => void;
  readonly canDoubleEscape?: () => boolean;
  readonly onDoubleEscape?: () => void;
  readonly onScroll?: (delta: "pageUp" | "pageDown" | "lineUp" | "lineDown" | "top" | "bottom") => void;
  readonly onClearLocal?: () => void;
  readonly onToggleCompactTools?: () => void;
  readonly onPopQueued?: () => void;
  readonly onSteerFirstQueued?: () => void;
}

export function useChatKeyboard(chat: Chat, onExit: () => void, options: (() => boolean) | KeyboardActions = {}): void {
  const actions: KeyboardActions = typeof options === "function" ? { commandOpen: options } : options;
  const lastEscapeRef = useRef(0);
  useKeyboard(key => {
    if (key.defaultPrevented) return;
    if (key.ctrl && key.name === "c") {
      key.preventDefault();
      if (chat.state.busy) chat.cancel();
      else if (actions.onClearDraft && (actions.hasDraft?.() ?? false)) actions.onClearDraft();
      else onExit();
    } else if (key.name === "escape" && !(actions.commandOpen?.() ?? false)) {
      if (chat.state.busy) {
        key.preventDefault();
        lastEscapeRef.current = 0;
        chat.cancel();
      } else if (!chat.state.approval && actions.onDoubleEscape && (actions.canDoubleEscape?.() ?? true)) {
        const now = Date.now();
        if (now - lastEscapeRef.current <= 600) {
          key.preventDefault();
          lastEscapeRef.current = 0;
          actions.onDoubleEscape();
        } else {
          lastEscapeRef.current = now;
        }
      }
    } else if (key.name === "pageup") {
      key.preventDefault();
      actions.onScroll?.("pageUp");
    } else if (key.name === "pagedown") {
      key.preventDefault();
      actions.onScroll?.("pageDown");
    } else if (key.meta && key.name === "up") {
      key.preventDefault();
      actions.onScroll?.("lineUp");
    } else if (key.meta && key.name === "down") {
      key.preventDefault();
      actions.onScroll?.("lineDown");
    } else if (key.ctrl && key.name === "home") {
      key.preventDefault();
      actions.onScroll?.("top");
    } else if (key.ctrl && key.name === "end") {
      key.preventDefault();
      actions.onScroll?.("bottom");
    } else if (key.ctrl && key.name === "l" && !(actions.commandOpen?.() ?? false)) {
      key.preventDefault();
      actions.onClearLocal?.();
    } else if (key.ctrl && key.name === "o" && !(actions.commandOpen?.() ?? false) && !chat.state.approval) {
      key.preventDefault();
      actions.onToggleCompactTools?.();
    } else if (key.ctrl && key.name === "x" && !(actions.commandOpen?.() ?? false) && (chat.state.queuedRequests?.length ?? 0) > 0) {
      key.preventDefault();
      actions.onPopQueued?.();
    } else if (key.meta && key.name === "s" && !(actions.commandOpen?.() ?? false) && chat.state.canSteer && (chat.state.queuedRequests?.length ?? 0) > 0) {
      key.preventDefault();
      actions.onSteerFirstQueued?.();
    }
  });
}
