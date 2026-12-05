import type { CodingAction, CodingDecision } from "@alpha/coding-agent";
import type { InteractionMode, PermissionMode } from "../chat/contracts";

// Complete commands only: never approve a prefix that could hide another command,
// shell expansion, redirection, a script, or arbitrary arguments. Unknowns ask.
const routineCommands = [
  /^(?:pwd|Get-Location)$/,
  /^(?:bun|node|git|rg) --version$/,
  /^git status(?: --short| --porcelain(?:=v1|=v2)?)?(?: --branch)?$/,
  /^git diff --no-ext-diff --no-textconv(?: --stat| --name-only| --name-status)?$/,
  /^git log --no-ext-diff --no-textconv --oneline(?: -[1-9][0-9]?)?$/,
];

function isSafeRoutineCommand(command: string): boolean {
  // No newline/escape normalization: the shell must see the exact inspected input.
  const hasControl = Array.from(command).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
  return !hasControl && routineCommands.some(pattern => pattern.test(command.trim()));
}

export function permissionDecision(
  mode: PermissionMode,
  action: CodingAction,
  interactionMode: InteractionMode = "default",
): CodingDecision {
  if (interactionMode === "plan") {
    if (action.kind === "read") return "allow";
    if (action.kind === "command" && action.preview.type === "command" && isSafeRoutineCommand(action.preview.command)) {
      return "allow";
    }
    return "deny";
  }
  if (mode === "full") return "allow";
  if (action.kind === "custom") return "deny";
  if (action.kind !== "command") return "allow";
  if (mode === "auto" && action.preview.type === "command" && isSafeRoutineCommand(action.preview.command)) {
    return "allow";
  }
  return "ask";
}
