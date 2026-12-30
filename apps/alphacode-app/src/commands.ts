/**
 * Allowlisted host-to-renderer desktop menu commands.
 * Kept free of Node built-ins so sandboxed preload bundles stay self-contained.
 */
export const DESKTOP_COMMANDS = [
  "new-chat",
  "new-worktree-chat",
  "open-project",
  "command-palette",
  "toggle-sidebar",
  "toggle-diff",
  "open-settings",
  "open-skills",
  "open-alfi",
  "open-schedules",
  "keyboard-shortcuts",
  "check-for-updates",
] as const;

export type DesktopCommand = (typeof DESKTOP_COMMANDS)[number];

const commandSet = new Set<string>(DESKTOP_COMMANDS);

export function isDesktopCommand(value: unknown): value is DesktopCommand {
  return typeof value === "string" && commandSet.has(value);
}

/**
 * Allowlisted host-to-widget lifecycle events for the floating Desktop Mode overlay.
 */
export const DESKTOP_WIDGET_EVENTS = [
  "activate",
  "deactivate",
  "toggle",
] as const;

export type DesktopWidgetEvent = (typeof DESKTOP_WIDGET_EVENTS)[number];

const widgetEventSet = new Set<string>(DESKTOP_WIDGET_EVENTS);

export function isDesktopWidgetEvent(value: unknown): value is DesktopWidgetEvent {
  return typeof value === "string" && widgetEventSet.has(value);
}
