import type { CodingAction, CodingDecision } from "@alpha/coding-agent";
import { SWARM_TOOL_NAMES, isReadOnlySwarmCommand, parseSwarmCliCommand } from "@alpha/swarm";
import type { InteractionMode, PermissionMode } from "../chat/contracts";
import { isReadOnlyBgCommand, parseBgCliCommand } from "../bg-cli";
import { isReadOnlyLoopCommand, parseLoopCliCommand } from "../loop-cli";
import { parsePlanCliCommand } from "../plan-cli";
import { isReadOnlyScheduleCommand, parseScheduleCliCommand } from "../schedule-cli";
import { parseChannelCliCommands } from "../channels/ch-cli";
import { parseTeamCliCommand } from "../team-cli";
import { LOOP_READ_ONLY_TOOL_NAMES, LOOP_TOOL_NAMES } from "./loop-tools";
import { UI_TOOL_NAMES } from "./ui-tool";
import {
  matchesPermissionRule,
  parsePermissionRule,
  type PermissionEvaluation,
  type PermissionRuleBucket,
  type PermissionRuleSource,
  type ScopedPermissionRules,
} from "./permission-rules";

// Complete commands only: never approve a prefix that could hide another command,
// shell expansion, redirection, a script, or arbitrary arguments. Unknowns ask.
const routineCommands = [
  /^(?:pwd|Get-Location)$/,
  /^(?:bun|node|git|rg|agent-browser|agent-desktop) --version$/,
  /^git status(?: --short| --porcelain(?:=v1|=v2)?)?(?: --branch)?$/,
  /^git diff --no-ext-diff --no-textconv(?: --stat| --name-only| --name-status)?$/,
  /^git log --no-ext-diff --no-textconv --oneline(?: -[1-9][0-9]?)?$/,
  /^agent-browser skills get [a-z0-9-]+$/,
  /^agent-browser(?: --session [A-Za-z0-9._-]+)? (?:snapshot(?: (?:-i|-c|-d [1-9][0-9]?)){0,3}|get (?:url|title|(?:text|value) @e[0-9]+)|is (?:visible|enabled|checked) @e[0-9]+|console|errors|tab list|session list)$/,
];

const AGENT_DESKTOP_SHELL_META = /[;&|`$><()\\*?!#{}~]/;
const AGENT_DESKTOP_SAFE_ID = /^[A-Za-z0-9._:-]+$/;
const AGENT_DESKTOP_SAFE_REF = /^@[A-Za-z0-9_-]+:e[0-9]+$/;
const AGENT_DESKTOP_SAFE_INT = /^[0-9]+$/;
const AGENT_DESKTOP_SAFE_TEXT = /^[\p{L}\p{N} ._:@/+-]{1,120}$/u;
const AGENT_DESKTOP_SURFACES = new Set([
  "window", "focused", "menu", "menubar", "sheet", "popover", "alert",
  "desktop", "taskbar", "system-tray", "quick-settings", "notification-center",
  "toolbar", "dock", "spotlight", "menu-bar-extras", "system-tray-overflow",
  "start-menu", "action-center",
]);
const AGENT_DESKTOP_GET_PROPS = new Set(["text", "value", "title", "bounds", "role", "states"]);
const AGENT_DESKTOP_IS_PROPS = new Set(["visible", "enabled", "checked", "focused", "expanded", "selected"]);

function tokenizeSafeCommand(command: string): string[] | undefined {
  if (AGENT_DESKTOP_SHELL_META.test(command)) return undefined;
  const tokens: string[] = [];
  let i = 0;
  const len = command.length;
  while (i < len) {
    while (i < len && command[i] === " ") i++;
    if (i >= len) break;
    const ch = command[i];
    if (ch === "'" || ch === "\"") {
      const close = command.indexOf(ch, i + 1);
      if (close === -1) return undefined;
      tokens.push(command.slice(i + 1, close));
      i = close + 1;
      if (i < len && command[i] !== " ") return undefined;
    } else {
      const start = i;
      while (i < len && command[i] !== " ") {
        if (command[i] === "'" || command[i] === "\"") return undefined;
        i++;
      }
      tokens.push(command.slice(start, i));
    }
  }
  return tokens;
}

/**
 * Strictly matches single, read-only `agent-desktop` inspection invocations
 * (no file writes like `--screenshot`/`--trace`, no `--headed` physical input,
 * and no shell metacharacters).
 */
function isSafeReadOnlyAgentDesktopCommand(command: string): boolean {
  const tokens = tokenizeSafeCommand(command);
  if (!tokens || tokens.length < 2 || tokens[0] !== "agent-desktop") return false;

  // Strip optional global read-only scope flags before the subcommand.
  let idx = 1;
  while (idx < tokens.length && (tokens[idx] === "--session" || tokens[idx] === "--agent-id")) {
    const val = tokens[idx + 1];
    if (!val || !AGENT_DESKTOP_SAFE_ID.test(val)) return false;
    idx += 2;
  }
  const sub = tokens[idx];
  if (!sub) return false;
  const rest = tokens.slice(idx + 1);

  if (sub === "version" || sub === "status") {
    return rest.length === 0;
  }
  if (sub === "skills") {
    return rest.length === 2 && rest[0] === "get" && /^[a-z0-9-]+$/.test(rest[1] ?? "");
  }

  const consumeSharedScope = (flag: string, nextVal: string | undefined): number => {
    if ((flag === "--session" || flag === "--agent-id") && nextVal && AGENT_DESKTOP_SAFE_ID.test(nextVal)) return 2;
    if (flag === "--timeout-ms" && nextVal && AGENT_DESKTOP_SAFE_INT.test(nextVal)) return 2;
    return 0;
  };

  if (sub === "list-windows" || sub === "list-apps" || sub === "list-displays" || sub === "list-surfaces" || sub === "list-notifications") {
    for (let i = 0; i < rest.length;) {
      const flag = rest[i];
      if (!flag) return false;
      const val = rest[i + 1];
      const shared = consumeSharedScope(flag, val);
      if (shared) { i += shared; continue; }
      if (flag === "--app" && val && AGENT_DESKTOP_SAFE_TEXT.test(val)) { i += 2; continue; }
      if (flag === "--window-id" && val && AGENT_DESKTOP_SAFE_ID.test(val)) { i += 2; continue; }
      return false;
    }
    return true;
  }

  if (sub === "snapshot") {
    for (let i = 0; i < rest.length;) {
      const flag = rest[i];
      if (!flag) return false;
      const val = rest[i + 1];
      const shared = consumeSharedScope(flag, val);
      if (shared) { i += shared; continue; }
      if (flag === "-i" || flag === "--interactive-only" || flag === "--compact" || flag === "--skeleton" || flag === "--include-bounds" || flag === "--force-electron-a11y") {
        i += 1; continue;
      }
      if (flag === "--app" && val && AGENT_DESKTOP_SAFE_TEXT.test(val)) { i += 2; continue; }
      if (flag === "--window-id" && val && AGENT_DESKTOP_SAFE_ID.test(val)) { i += 2; continue; }
      if (flag === "--max-depth" && val && AGENT_DESKTOP_SAFE_INT.test(val)) { i += 2; continue; }
      if (flag === "--surface" && val && AGENT_DESKTOP_SURFACES.has(val)) { i += 2; continue; }
      if (flag === "--root" && val && AGENT_DESKTOP_SAFE_REF.test(val)) { i += 2; continue; }
      return false;
    }
    return true;
  }

  if (sub === "find") {
    for (let i = 0; i < rest.length;) {
      const flag = rest[i];
      if (!flag) return false;
      const val = rest[i + 1];
      const shared = consumeSharedScope(flag, val);
      if (shared) { i += shared; continue; }
      if (flag === "--exact" || flag === "--count" || flag === "--first" || flag === "--last") {
        i += 1; continue;
      }
      if ((flag === "--app" || flag === "--role" || flag === "--name" || flag === "--value" || flag === "--text" || flag === "--description" || flag === "--native-id") && val && AGENT_DESKTOP_SAFE_TEXT.test(val)) {
        i += 2; continue;
      }
      if (flag === "--window-id" && val && AGENT_DESKTOP_SAFE_ID.test(val)) { i += 2; continue; }
      if (flag === "--surface" && val && AGENT_DESKTOP_SURFACES.has(val)) { i += 2; continue; }
      if (flag === "--root" && val && AGENT_DESKTOP_SAFE_REF.test(val)) { i += 2; continue; }
      if (flag === "--state" && val && /^[a-z]+(?:=(?:true|false))?$/.test(val)) { i += 2; continue; }
      if ((flag === "--nth" || flag === "--limit") && val && AGENT_DESKTOP_SAFE_INT.test(val)) { i += 2; continue; }
      return false;
    }
    return true;
  }

  if (sub === "get" || sub === "is") {
    const allowedProps = sub === "get" ? AGENT_DESKTOP_GET_PROPS : AGENT_DESKTOP_IS_PROPS;
    let sawRef = false;
    for (let i = 0; i < rest.length;) {
      const tok = rest[i];
      if (!tok) return false;
      const val = rest[i + 1];
      const shared = consumeSharedScope(tok, val);
      if (shared) { i += shared; continue; }
      if (tok === "--property" && val && allowedProps.has(val)) { i += 2; continue; }
      if (!sawRef && AGENT_DESKTOP_SAFE_REF.test(tok)) { sawRef = true; i += 1; continue; }
      return false;
    }
    return sawRef;
  }

  return false;
}

function isSafeRoutineCommand(command: string): boolean {
  // No newline/escape normalization: the shell must see the exact inspected input.
  const hasControl = Array.from(command).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
  if (hasControl) return false;
  const trimmed = command.trim();
  return routineCommands.some(pattern => pattern.test(trimmed)) || isSafeReadOnlyAgentDesktopCommand(trimmed);
}

const RULE_ORIGIN_ORDER: readonly PermissionRuleSource[] = ["session", "project", "user"];

function findMatchingRule(
  rules: ScopedPermissionRules | undefined,
  bucket: PermissionRuleBucket,
  action: CodingAction,
): { rule: string; origin: PermissionRuleSource } | undefined {
  if (!rules) return undefined;
  for (const origin of RULE_ORIGIN_ORDER) {
    const entries = rules[origin]?.[bucket];
    if (!entries?.length) continue;
    for (const raw of entries) {
      const parsed = parsePermissionRule(raw);
      if (!parsed) continue;
      if (matchesPermissionRule(parsed, action, bucket)) {
        return { rule: parsed.canonical, origin };
      }
    }
  }
  return undefined;
}

/**
 * Evaluates a coding action against explicit permission rules and runtime modes.
 *
 * Precedence:
 * 1. Explicit `deny` rules (always block, even in `full` or `plan` mode)
 * 2. `plan` interaction mode (read-only tools and safe routine commands only)
 * 3. Explicit `ask` rules (force interactive confirmation, even in `auto` / `full`)
 * 4. Explicit `allow` rules (session / trusted project / user allowlists)
 * 5. Coarse `permissionMode` fallback (`full` / `auto` / `ask`)
 */
export function evaluatePermissionPolicy(
  mode: PermissionMode,
  action: CodingAction,
  interactionMode: InteractionMode = "default",
  rules?: ScopedPermissionRules,
): PermissionEvaluation {
  const denied = findMatchingRule(rules, "deny", action);
  if (denied) {
    return {
      decision: "deny",
      source: "deny",
      matchedRule: denied.rule,
      ruleOrigin: denied.origin,
      reason: `Blocked by ${denied.origin} deny rule "${denied.rule}".`,
    };
  }

  if (interactionMode === "plan") {
    if (action.kind === "read" || action.kind === "search") return { decision: "allow", source: "plan" };
    if (action.kind === "custom" && action.call.name === "agent") {
      const agentType = (action.call.arguments as { readonly type?: unknown })?.type;
      if (agentType === "explore" || agentType === "plan") {
        return { decision: "allow", source: "plan" };
      }
      return { decision: "deny", source: "plan", reason: "Plan mode only allows read-only explore/plan agents." };
    }
    if (action.kind === "custom" && (UI_TOOL_NAMES.has(action.call.name) || LOOP_READ_ONLY_TOOL_NAMES.has(action.call.name))) {
      return { decision: "allow", source: "plan" };
    }
    if (action.kind === "custom" && (action.call.name.startsWith("mcp__") || action.call.name.startsWith("plugin__")) && action.call.effect === "read") {
      return { decision: "allow", source: "plan" };
    }
    if (action.kind === "command" && action.preview.type === "command"
      && (isSafeRoutineCommand(action.preview.command)
        || isReadOnlyScheduleCommand(action.preview.command)
        || isReadOnlyBgCommand(action.preview.command)
        || isReadOnlyLoopCommand(action.preview.command)
        || isReadOnlySwarmCommand(action.preview.command)
        || Boolean(parsePlanCliCommand(action.preview.command)))) {
      return { decision: "allow", source: "plan" };
    }
    return { decision: "deny", source: "plan", reason: "Plan mode is read-only." };
  }

  const asked = findMatchingRule(rules, "ask", action);
  if (asked) {
    return {
      decision: "ask",
      source: "ask",
      matchedRule: asked.rule,
      ruleOrigin: asked.origin,
      reason: `Requires confirmation per ${asked.origin} ask rule "${asked.rule}".`,
    };
  }

  const allowed = findMatchingRule(rules, "allow", action);
  if (allowed) {
    return {
      decision: "allow",
      source: "allow",
      matchedRule: allowed.rule,
      ruleOrigin: allowed.origin,
    };
  }

  if (mode === "full") return { decision: "allow", source: "mode" };
  if (action.kind === "custom") {
    if (UI_TOOL_NAMES.has(action.call.name) || LOOP_TOOL_NAMES.has(action.call.name) || SWARM_TOOL_NAMES.has(action.call.name)) {
      return { decision: "allow", source: "mode" };
    }
    if (action.call.name.startsWith("mcp__") || action.call.name.startsWith("plugin__")) {
      if (mode === "auto" && action.call.effect === "read") {
        return { decision: "allow", source: "mode" };
      }
      return { decision: "ask", source: "mode" };
    }
    return { decision: "deny", source: "mode" };
  }
  if (action.kind !== "command") return { decision: "allow", source: "mode" };
  if (action.preview.type === "command"
    && (parseScheduleCliCommand(action.preview.command)
      || parsePlanCliCommand(action.preview.command)
      || parseBgCliCommand(action.preview.command)
      || parseLoopCliCommand(action.preview.command)
      || Boolean(parseSwarmCliCommand(action.preview.command))
      || parseTeamCliCommand(action.preview.command)
      || Boolean(parseChannelCliCommands(action.preview.command)))) {
    return { decision: "allow", source: "mode" };
  }
  if (mode === "auto" && action.preview.type === "command" && isSafeRoutineCommand(action.preview.command)) {
    return { decision: "allow", source: "mode" };
  }
  return { decision: "ask", source: "mode" };
}

export function permissionDecision(
  mode: PermissionMode,
  action: CodingAction,
  interactionMode: InteractionMode = "default",
  rules?: ScopedPermissionRules,
): CodingDecision {
  return evaluatePermissionPolicy(mode, action, interactionMode, rules).decision;
}
