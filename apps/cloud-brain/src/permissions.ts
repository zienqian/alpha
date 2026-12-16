import type { CodingAction, CodingDecision, CodingPolicy } from '@alpha/coding-agent';
import type { BrainPermissionRules, InteractionMode, WorkspacePermissionMode } from './contracts';

const SAFE_READ_ONLY_COMMAND_PREFIXES = [
  'pwd',
  'ls',
  'dir',
  'echo ',
  'cat ',
  'head ',
  'tail ',
  'wc ',
  'which ',
  'where ',
  'git status',
  'git diff',
  'git log',
  'git branch',
  'git show',
  'git rev-parse',
  'rg ',
  'find ',
  'alphacode plan',
  'alphacode memory',
  'alphacode schedule',
];

const SHELL_CHAIN_OPERATORS = /[;&|><`$]/;

export function isSafeReadOnlyCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || SHELL_CHAIN_OPERATORS.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  return SAFE_READ_ONLY_COMMAND_PREFIXES.some(prefix => lower === prefix.trim() || lower.startsWith(prefix));
}

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function extractActionTarget(action: CodingAction): string {
  if (action.preview.type === 'command') return action.preview.command;
  if (action.preview.type === 'path' || action.preview.type === 'diff') return action.preview.path;
  if (action.preview.type === 'custom') return action.preview.description;
  return '';
}

export function matchesPermissionRule(rule: string, action: CodingAction): boolean {
  const trimmed = rule.trim();
  if (!trimmed) return false;

  const toolName = action.call.name;
  const target = extractActionTarget(action);

  const parenOpen = trimmed.indexOf('(');
  if (parenOpen > 0 && trimmed.endsWith(')')) {
    const ruleTool = trimmed.slice(0, parenOpen).trim();
    const spec = trimmed.slice(parenOpen + 1, -1).trim();
    const toolMatch =
      ruleTool === '*' ||
      ruleTool === toolName ||
      (ruleTool === 'write' && (action.kind === 'edit' || action.kind === 'create')) ||
      (ruleTool === 'read' && (action.kind === 'read' || action.kind === 'search')) ||
      wildcardToRegex(ruleTool).test(toolName);
    if (!toolMatch) return false;
    if (!spec || spec === '*') return true;
    return wildcardToRegex(spec).test(target);
  }

  if (trimmed === '*') return true;
  if (trimmed === 'write') return action.kind === 'edit' || action.kind === 'create';
  if (trimmed === 'read') return action.kind === 'read' || action.kind === 'search';
  return wildcardToRegex(trimmed).test(toolName);
}

export function suggestRuleForAction(action: CodingAction): string | undefined {
  if (action.preview.type === 'command') {
    const cmd = action.preview.command.trim();
    const parts = cmd.split(/\s+/);
    if (parts.length >= 2) {
      return `run_command(${parts[0]} ${parts[1]} *)`;
    }
    if (parts.length === 1 && parts[0]) {
      return `run_command(${parts[0]}*)`;
    }
    return 'run_command(*)';
  }
  if (action.call.name.startsWith('mcp__')) {
    return `${action.call.name}`;
  }
  if (action.kind === 'edit' || action.kind === 'create') {
    return `${action.call.name}(*)`;
  }
  return undefined;
}

export interface CloudPermissionPolicyOptions {
  readonly mode: WorkspacePermissionMode;
  readonly interactionMode: InteractionMode;
  readonly rules?: BrainPermissionRules;
  readonly sessionAllows?: Set<string>;
}

/**
 * Mirrors local AlphaCode permission precedence:
 * 1. Explicit deny rules
 * 2. Plan interaction mode (strictly read-only; allows read/search, explore subagents, safe routine commands)
 * 3. Explicit ask rules
 * 4. Session remembered allows + explicit allow rules
 * 5. Coarse permissionMode (full / auto / ask)
 */
export function createCloudPermissionPolicy(opts: CloudPermissionPolicyOptions): CodingPolicy {
  const denyRules = opts.rules?.deny ?? [];
  const askRules = opts.rules?.ask ?? [];
  const allowRules = opts.rules?.allow ?? [];
  const sessionAllows = opts.sessionAllows ?? new Set<string>();

  return {
    decide(action: CodingAction): CodingDecision {
      // 1. Deny rules always win.
      if (denyRules.some(r => matchesPermissionRule(r, action))) {
        return 'deny';
      }

      // 2. Plan mode enforces read-only execution.
      if (opts.interactionMode === 'plan') {
        if (action.kind === 'read' || action.kind === 'search') return 'allow';
        if (action.call.name === 'update_plan' || action.call.name === 'readSkill' || action.call.name === 'read_context') {
          return 'allow';
        }
        if (action.call.name === 'delegate_task') {
          const profile = (action.call.arguments as { profile?: string })?.profile;
          return profile === 'explore' ? 'allow' : 'deny';
        }
        if (action.kind === 'command' && action.preview.type === 'command' && isSafeReadOnlyCommand(action.preview.command)) {
          return 'allow';
        }
        return 'deny';
      }

      // 3. Explicit ask rules.
      if (askRules.some(r => matchesPermissionRule(r, action))) {
        return 'ask';
      }

      // 4. Session remembered rules + explicit allow rules.
      for (const r of sessionAllows) {
        if (matchesPermissionRule(r, action)) return 'allow';
      }
      if (allowRules.some(r => matchesPermissionRule(r, action))) {
        return 'allow';
      }

      // 5. Safe routine commands & read-only tools.
      if (action.kind === 'read' || action.kind === 'search') return 'allow';
      if (action.call.name === 'update_plan' || action.call.name === 'readSkill' || action.call.name === 'read_context' || action.call.name === 'delegate_task') {
        return 'allow';
      }
      if (action.kind === 'command' && action.preview.type === 'command' && isSafeReadOnlyCommand(action.preview.command)) {
        return 'allow';
      }

      // 6. Coarse workspace permissionMode.
      if (opts.mode === 'full') return 'allow';
      if (opts.mode === 'auto') {
        if (action.kind === 'edit' || action.kind === 'create') return 'allow';
        return 'ask';
      }
      // mode === 'ask'
      return 'ask';
    },
  };
}
