export type WorkspaceShortcutAction =
  | "command-palette"
  | "new-chat"
  | "toggle-diff"
  | "open-settings"
  | "keyboard-shortcuts";

export interface KeyboardEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export function isMacPlatform(platform?: string): boolean {
  const value = platform
    ?? (typeof navigator !== "undefined" ? navigator.platform : "");
  return /Mac|iPhone|iPad|iPod/i.test(value);
}

/**
 * Formats an abstract shortcut chord (e.g. ["Mod", "Shift", "D"]) into
 * platform-appropriate keycap labels (["⌘", "⇧", "D"] vs ["Ctrl", "Shift", "D"]).
 */
export function formatShortcutKeys(keys: readonly string[], mac = isMacPlatform()): string[] {
  return keys.map(key => {
    switch (key) {
      case "Mod":
        return mac ? "⌘" : "Ctrl";
      case "Shift":
        return mac ? "⇧" : "Shift";
      case "Alt":
        return mac ? "⌥" : "Alt";
      case "Enter":
        return mac ? "↩" : "Enter";
      case "Up":
        return "↑";
      case "Down":
        return "↓";
      default:
        return key;
    }
  });
}

/**
 * Formats a compact single-badge shortcut hint used in command palette rows.
 */
export function formatCompactShortcut(keys: readonly string[], mac = isMacPlatform()): string {
  const formatted = formatShortcutKeys(keys, mac);
  return mac ? formatted.join("") : formatted.join("+");
}

/**
 * Returns true when keyboard focus is inside a text-entry or editable control
 * where unmodified shortcuts (such as "?") must not intercept user typing.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => Element | null;
  };
  const tag = element.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (element.isContentEditable) return true;
  const role = element.getAttribute?.("role")?.toLowerCase();
  if (role === "textbox" || role === "combobox" || role === "searchbox") return true;
  if (typeof element.closest === "function" && element.closest('[contenteditable="true"], [contenteditable=""], [role="textbox"]')) {
    return true;
  }
  return false;
}

export function hasOpenModalDialog(doc: Document | undefined = typeof document !== "undefined" ? document : undefined): boolean {
  if (!doc) return false;
  return Boolean(doc.querySelector('[role="dialog"], [role="alertdialog"]'));
}

/**
 * Matches global workspace keyboard shortcuts while respecting IME composition,
 * key repeats, editable inputs, and open modal dialogs.
 */
export function matchWorkspaceShortcut(
  event: KeyboardEventLike,
  options: { inEditable?: boolean; modalOpen?: boolean } = {},
): WorkspaceShortcutAction | null {
  if (event.isComposing || event.keyCode === 229 || event.repeat) return null;
  const mod = Boolean(event.ctrlKey || event.metaKey);
  const alt = Boolean(event.altKey);
  const shift = Boolean(event.shiftKey);
  const key = event.key;
  const lower = key.toLowerCase();

  if (mod && !alt && !shift) {
    if (lower === "k") return "command-palette";
    if (key === ",") return "open-settings";
    if (key === "/") return "keyboard-shortcuts";
    return null;
  }

  if (mod && shift && !alt) {
    if (lower === "d") return "toggle-diff";
    if (lower === "n") return "new-chat";
    return null;
  }

  if (!mod && !alt && key === "?" && !options.inEditable && !options.modalOpen) {
    return "keyboard-shortcuts";
  }

  return null;
}
