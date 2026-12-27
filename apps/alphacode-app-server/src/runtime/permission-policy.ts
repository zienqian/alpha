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
  /^(?:bun|node|git|rg|agent-browser) --version$/,
  /^git status(?: --short| --porcelain(?:=v1|=v2)?)?(?: --branch)?$/,
  /^git diff --no-ext-diff --no-textconv(?: --stat| --name-only| --name-status)?$/,
  /^git log --no-ext-diff --no-textconv --oneline(?: -[1-9][0-9]?)?$/,
  /^agent-browser skills get [a-z0-9-]+$/,
  /^agent-browser(?: --session [A-Za-z0-9._-]+)? (?:snapshot(?: (?:-i|-c|-d [1-9][0-9]?)){0,3}|get (?:url|title|(?:text|value) @e[0-9]+)|is (?:visible|enabled|checked) @e[0-9]+|console|errors|tab list|session list)$/,
];

function isSafeRoutineCommand(command: string): boolean {
  // No newline/escape normalization: the shell must see the exact inspected input.
  const hasControl = Array.from(command).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
  return !hasControl && routineCommands.some(pattern => pattern.test(command.trim()));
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
