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
] as const;

export type DesktopCommand = (typeof DESKTOP_COMMANDS)[number];

const commandSet = new Set<string>(DESKTOP_COMMANDS);

export function isDesktopCommand(value: unknown): value is DesktopCommand {
  return typeof value === "string" && commandSet.has(value);
}
