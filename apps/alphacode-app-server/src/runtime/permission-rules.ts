import { readFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import type { CodingAction, CodingDecision } from "@alpha/coding-agent";
import type { AppConfig } from "../config";
import { defaultPermissionsSettings, defaultSkillsSettings, type PermissionsSettings } from "../global-config";
import { isProjectTrusted } from "./skills";
import { displayText } from "./tool-records";

export type PermissionRuleBucket = "allow" | "ask" | "deny";
export type PermissionRuleSource = "user" | "project" | "session";

export interface ParsedPermissionRule {
  readonly raw: string;
  readonly canonical: string;
  readonly tool: string;
  readonly specifier?: string;
}

export interface PermissionRuleDiagnostic {
  readonly severity: "warning" | "error";
  readonly code: string;
  readonly path: string;
  readonly detail?: string;
}

export interface LoadedPermissionRules {
  readonly user: PermissionsSettings;
  readonly project: PermissionsSettings;
  readonly projectPath?: string;
  readonly projectExists: boolean;
  readonly projectTrusted: boolean;
  readonly diagnostics: readonly PermissionRuleDiagnostic[];
}

export interface PermissionRuleSet {
  readonly allow?: readonly string[];
  readonly ask?: readonly string[];
  readonly deny?: readonly string[];
}

export interface ScopedPermissionRules {
  readonly user?: PermissionRuleSet;
  readonly project?: PermissionRuleSet;
  readonly session?: PermissionRuleSet;
}

export interface PermissionEvaluation {
  readonly decision: CodingDecision;
  readonly source: "deny" | "ask" | "allow" | "plan" | "mode";
  readonly matchedRule?: string;
  readonly ruleOrigin?: PermissionRuleSource;
  readonly reason?: string;
}

export interface PermissionActivityEntry {
  readonly tool: string;
  readonly target: string;
  readonly decision: CodingDecision;
  readonly source: PermissionEvaluation["source"];
  readonly rule?: string;
  readonly origin?: PermissionRuleSource;
}

export interface PermissionSessionStats {
  allowedByRule: number;
  askedByRule: number;
  deniedByRule: number;
  recent: PermissionActivityEntry[];
}

export function createPermissionSessionStats(): PermissionSessionStats {
  return { allowedByRule: 0, askedByRule: 0, deniedByRule: 0, recent: [] };
}

export function recordPermissionEvaluation(
  stats: PermissionSessionStats,
  action: Pick<CodingAction, "call" | "preview">,
  evaluation: PermissionEvaluation,
): void {
  if (evaluation.source === "allow") stats.allowedByRule++;
  else if (evaluation.source === "ask") stats.askedByRule++;
  else if (evaluation.source === "deny") stats.deniedByRule++;
  else return;

  const target = action.preview.type === "command"
    ? displayText(action.preview.command, 120)
    : action.preview.type === "path" || action.preview.type === "diff"
      ? displayText(action.preview.path, 120)
      : displayText(action.call.name, 64);

  stats.recent.push({
    tool: displayText(action.call.name, 64),
    target,
    decision: evaluation.decision,
    source: evaluation.source,
    rule: evaluation.matchedRule,
    origin: evaluation.ruleOrigin,
  });
  if (stats.recent.length > 10) stats.recent.shift();
}

const MAX_RULE_LENGTH = 512;
const MAX_PROJECT_RULES_BYTES = 64 * 1024;
const MAX_RULES_PER_BUCKET = 256;

const TOOL_ALIASES: Readonly<Record<string, string>> = {
  bash: "run_command",
  shell: "run_command",
  command: "run_command",
  run_command: "run_command",
  monitor: "monitor",
  edit: "edit_file",
  edit_file: "edit_file",
  create: "create_file",
  create_file: "create_file",
  write: "write",
  read: "read_file",
  read_file: "read_file",
  search: "search",
  search_files: "search",
  list: "list_files",
  list_files: "list_files",
  readskill: "readSkill",
  read_skill: "readSkill",
  read_context: "read_context",
  task_output: "task_output",
  taskoutput: "task_output",
  bash_output: "task_output",
  task_stop: "task_stop",
  taskstop: "task_stop",
  kill_shell: "task_stop",
};

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function normalizePermissionToolName(name: string): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  if (trimmed === "*") return "*";
  const alias = TOOL_ALIASES[trimmed.toLowerCase()];
  if (alias) return alias;
  if (/^[A-Za-z_][A-Za-z0-9_.*-]*$/.test(trimmed)) return trimmed;
  return undefined;
}

export function parsePermissionRule(raw: string): ParsedPermissionRule | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_RULE_LENGTH || hasControlChars(trimmed)) return undefined;

  const openIndex = trimmed.indexOf("(");
  if (openIndex === -1) {
    if (trimmed.includes(")")) return undefined;
    const tool = normalizePermissionToolName(trimmed);
    if (!tool) return undefined;
    return { raw, canonical: tool, tool };
  }

  if (!trimmed.endsWith(")")) return undefined;
  const toolPart = trimmed.slice(0, openIndex).trim();
  const specifier = trimmed.slice(openIndex + 1, -1).trim();
  const tool = normalizePermissionToolName(toolPart);
  if (!tool || !specifier) return undefined;
  return { raw, canonical: `${tool}(${specifier})`, tool, specifier };
}

export function isValidPermissionRule(raw: unknown): raw is string {
  return typeof raw === "string" && parsePermissionRule(raw) !== undefined;
}

export function formatRulePatternForDisplay(rule: string): string {
  const parsed = parsePermissionRule(rule);
  if (!parsed) return displayText(rule, 80);
  return displayText(parsed.specifier ?? parsed.tool, 80);
}

/**
 * Checks whether a shell command is a single simple command with no control characters,
 * command chaining, pipelines, redirections, backgrounding, or subshell expansion.
 * Used strictly before allowing wildcard/prefix `run_command(...)` allow rules so a
 * prefix approval can never authorize chained or injected commands.
 */
export function isSimpleShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || hasControlChars(command)) return false;

  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i] ?? "";
    const next = trimmed[i + 1];

    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "`" || (ch === "$" && (next === "(" || next === "{"))) return false;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\") {
      if (next === undefined) return false;
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === ">" || ch === "<" || ch === "`" || ch === "(" || ch === ")") {
      return false;
    }
    if (ch === "$" && (next === "(" || next === "{")) return false;
  }

  return quote === null;
}

/**
 * Splits a shell command on unquoted command separators (`&&`, `||`, `;`, `|`, `&`, newlines)
 * so deny/ask rules cannot be bypassed by chaining commands (e.g. `echo hi && rm -rf /`).
 */
export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let quote: "'" | '"' | null = null;
  let start = 0;

  const pushSegment = (end: number) => {
    const segment = command.slice(start, end).trim();
    if (segment) segments.push(segment);
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? "";
    const next = command[i + 1];

    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";") {
      pushSegment(i);
      start = i + 1;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      pushSegment(i);
      i++;
      start = i + 1;
      continue;
    }
    if (ch === "|" || ch === "&") {
      pushSegment(i);
      start = i + 1;
    }
  }

  pushSegment(command.length);
  return segments;
}

/** Deterministic linear-time wildcard matcher supporting `*` (any chars) and `?` (single char). */
function matchWildcard(pattern: string, text: string, caseInsensitive = false): boolean {
  const p = caseInsensitive ? pattern.toLowerCase() : pattern;
  const s = caseInsensitive ? text.toLowerCase() : text;
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < s.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
      pi++;
      si++;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi++;
      matchIdx = si;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      si = ++matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

/** Deterministic glob matcher supporting `**` (cross-segment), `*` (within segment), and `?`. */
function matchPathGlob(pattern: string, candidate: string, caseInsensitive = false): boolean {
  const normPat = (caseInsensitive ? pattern.toLowerCase() : pattern).replace(/\\/g, "/").replace(/^\.\//, "");
  const normVal = (caseInsensitive ? candidate.toLowerCase() : candidate).replace(/\\/g, "/").replace(/^\.\//, "");

  const patSegs = normPat.split("/");
  const valSegs = normVal.split("/");
  const memo = new Map<number, boolean>();
  const stride = valSegs.length + 1;

  const match = (pi: number, vi: number): boolean => {
    const key = pi * stride + vi;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let result = false;
    if (pi === patSegs.length) {
      result = vi === valSegs.length;
    } else if (patSegs[pi] === "**") {
      result = match(pi + 1, vi) || (vi < valSegs.length && match(pi, vi + 1));
    } else if (vi < valSegs.length) {
      result = matchWildcard(patSegs[pi] ?? "", valSegs[vi] ?? "", false) && match(pi + 1, vi + 1);
    }

    memo.set(key, result);
    return result;
  };

  return match(0, 0);
}

function matchesCommandText(specifier: string, candidate: string): boolean {
  if (specifier === "*") return true;
  if (specifier.endsWith(" *") || specifier.endsWith(":*")) {
    const prefix = specifier.slice(0, -2).trim();
    if (!prefix) return true;
    return candidate === prefix || candidate.startsWith(`${prefix} `);
  }
  if (specifier.includes("*") || specifier.includes("?")) {
    return matchWildcard(specifier, candidate);
  }
  return candidate === specifier;
}

function matchesCommandSpecifier(specifier: string, command: string, bucket: PermissionRuleBucket): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;

  if (bucket === "allow") {
    if (hasControlChars(command)) return false;
    if (specifier === "*") return true;
    const hasWildcard = specifier.includes("*") || specifier.includes("?");
    if (hasWildcard && !isSimpleShellCommand(trimmed)) return false;
    return matchesCommandText(specifier, trimmed);
  }

  // Deny & ask rules inspect both the full command and every split segment so
  // chaining (`echo ok && rm -rf /`) can never bypass a safety rule.
  if (matchesCommandText(specifier, trimmed)) return true;
  const segments = splitShellSegments(command);
  return segments.some(segment => matchesCommandText(specifier, segment));
}

function normalizeActionPath(actionPath: string, cwd: string): { relativePath: string; basename: string } {
  const resolved = resolve(cwd, actionPath);
  const rel = relative(cwd, resolved).replace(/\\/g, "/");
  const normalizedRel = rel.startsWith("./") ? rel.slice(2) : rel;
  return {
    relativePath: normalizedRel || ".",
    basename: basename(resolved),
  };
}

function matchesPathSpecifier(specifier: string, actionPath: string, cwd: string): boolean {
  const caseInsensitive = process.platform === "win32";
  const normSpec = specifier.replace(/\\/g, "/").replace(/^\.\//, "");
  const { relativePath, basename: base } = normalizeActionPath(actionPath, cwd);

  if (normSpec === "*" || normSpec === "**") return true;
  if (matchPathGlob(normSpec, relativePath, caseInsensitive)) return true;
  // Patterns without a slash (e.g. `.env*`, `*.pem`) match files at any depth by basename.
  if (!normSpec.includes("/") && matchWildcard(normSpec, base, caseInsensitive)) return true;
  return false;
}

function toolMatchesRule(ruleTool: string, action: CodingAction): boolean {
  if (ruleTool === "*") return true;
  if (ruleTool === "write") {
    return action.kind === "edit" || action.kind === "create"
      || action.call.name === "edit_file" || action.call.name === "create_file";
  }
  if (ruleTool === "run_command" && action.kind === "command") {
    return true;
  }
  if (ruleTool.includes("*") || ruleTool.includes("?")) {
    return matchWildcard(ruleTool, action.call.name);
  }
  return ruleTool === action.call.name;
}

export function matchesPermissionRule(
  rule: ParsedPermissionRule,
  action: CodingAction,
  bucket: PermissionRuleBucket,
): boolean {
  if (!toolMatchesRule(rule.tool, action)) return false;
  if (!rule.specifier) return true;

  if (action.preview.type === "command" || action.call.name === "run_command") {
    const command = action.preview.type === "command"
      ? action.preview.command
      : typeof action.call.arguments.command === "string"
        ? action.call.arguments.command
        : "";
    return matchesCommandSpecifier(rule.specifier, command, bucket);
  }

  if (action.preview.type === "path" || action.preview.type === "diff") {
    return matchesPathSpecifier(rule.specifier, action.preview.path, action.cwd);
  }

  const argPath = typeof action.call.arguments.path === "string" ? action.call.arguments.path : undefined;
  if (argPath) return matchesPathSpecifier(rule.specifier, argPath, action.cwd);

  if (action.call.name === "readSkill" && typeof action.call.arguments.name === "string") {
    return matchWildcard(rule.specifier, action.call.arguments.name);
  }

  return false;
}

const UNSAFE_PREFIX_BINARIES = new Set([
  "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh",
  "pwsh", "powershell", "powershell.exe", "cmd", "cmd.exe",
  "eval", "exec", "sudo", "su", "doas", "env", "xargs",
  "rm", "rmdir", "del", "erase", "chmod", "chown", "chgrp",
  "curl", "wget", "dd", "mkfs", "fdisk", "diskpart", "format",
  "kill", "pkill", "killall", "taskkill", "shutdown", "reboot",
  "node", "python", "python3", "py", "ruby", "perl", "php", "lua", "deno",
]);

const SINGLE_TOKEN_SAFE_BINARIES = new Set([
  "vitest", "jest", "mocha", "pytest", "eslint", "prettier", "biome", "oxlint",
  "tsc", "tsgo", "mypy", "pyright", "ruff", "flake8", "black", "gofmt", "rustfmt",
  "make", "just", "rg", "grep", "find", "fd", "ls", "dir", "tree",
  "cat", "head", "tail", "wc", "sort", "uniq", "diff", "stat", "file", "which", "where", "pwd", "echo",
]);

const SUBCOMMAND_BINARIES: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set(["push", "reset", "clean", "rebase", "filter-branch", "filter-repo", "config", "remote", "gc", "prune", "credential", "submodule"]),
  bun: new Set(["publish", "unpublish", "x", "create", "eval", "upgrade"]),
  npm: new Set(["publish", "unpublish", "exec", "login", "logout", "token", "access", "owner", "org", "team", "config", "set-script"]),
  pnpm: new Set(["publish", "dlx", "exec", "config", "deploy"]),
  yarn: new Set(["publish", "dlx", "exec", "config", "npm"]),
  cargo: new Set(["publish", "yank", "login", "logout", "owner"]),
  go: new Set(["install"]),
  docker: new Set(["rm", "rmi", "system", "volume", "exec", "run", "push", "login", "logout", "prune"]),
  kubectl: new Set(["delete", "apply", "exec", "patch", "replace", "edit", "drain", "cordon", "taint", "cp", "port-forward"]),
  gh: new Set(["auth", "api", "secret", "variable", "repo", "ssh-key", "gpg-key"]),
  uv: new Set(["publish", "self"]),
  dotnet: new Set(["nuget"]),
  pip: new Set(["uninstall"]),
  pip3: new Set(["uninstall"]),
  nx: new Set(["release"]),
  "agent-browser": new Set(["eval", "connect", "install", "upgrade"]),
  "agent-desktop": new Set(["launch", "close-app", "permissions", "cursor-overlay"]),
};

const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._/@-]*$/;

/**
 * Derives a safe session-approval rule string (e.g. `run_command(bun test *)`) from a pending
 * shell command, returning `undefined` when the command is compound, contains shell metacharacters,
 * or invokes an arbitrary shell/destructive binary that should not be prefix-approved.
 */
export function suggestCommandApprovalRule(command: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed || !isSimpleShellCommand(trimmed)) return undefined;

  const tokens = trimmed.split(/\s+/);
  const rawBin = tokens[0];
  if (!rawBin || !SAFE_TOKEN_PATTERN.test(rawBin) || rawBin.includes("/") || rawBin.includes("\\")) {
    return undefined;
  }
  const bin = rawBin.toLowerCase();
  if (UNSAFE_PREFIX_BINARIES.has(bin)) return undefined;

  if (SINGLE_TOKEN_SAFE_BINARIES.has(bin)) {
    return `run_command(${rawBin} *)`;
  }

  const blockedSubs = SUBCOMMAND_BINARIES[bin];
  if (!blockedSubs) return undefined;

  // Handle `bun --bun run <script> ...` cleanly.
  if (bin === "bun" && tokens[1] === "--bun") {
    const sub = tokens[2];
    if (!sub || !SAFE_TOKEN_PATTERN.test(sub) || sub.startsWith("-") || blockedSubs.has(sub.toLowerCase())) {
      return undefined;
    }
    if (sub === "run") {
      const script = tokens[3];
      if (!script || !SAFE_TOKEN_PATTERN.test(script) || script.startsWith("-")) return undefined;
      return `run_command(${rawBin} --bun run ${script} *)`;
    }
    return `run_command(${rawBin} --bun ${sub} *)`;
  }

  const sub = tokens[1];
  if (!sub || !SAFE_TOKEN_PATTERN.test(sub) || sub.startsWith("-") || blockedSubs.has(sub.toLowerCase())) {
    return undefined;
  }

  // Scope `<pkg-manager> run <script> *` to the specific script instead of all scripts.
  if ((bin === "bun" || bin === "npm" || bin === "pnpm" || bin === "yarn") && sub === "run") {
    const script = tokens[2];
    if (!script || !SAFE_TOKEN_PATTERN.test(script) || script.startsWith("-")) return undefined;
    return `run_command(${rawBin} run ${script} *)`;
  }

  return `run_command(${rawBin} ${sub} *)`;
}

export async function loadRuntimePermissionRules(
  config: Pick<AppConfig, "permissions" | "skills" | "projectRoot">,
  cwd?: string,
): Promise<LoadedPermissionRules> {
  const user: PermissionsSettings = config.permissions ?? defaultPermissionsSettings;
  const diagnostics: PermissionRuleDiagnostic[] = [];

  for (const bucket of ["allow", "ask", "deny"] as const) {
    for (const rule of user[bucket]) {
      if (!parsePermissionRule(rule)) {
        diagnostics.push({
          severity: "warning",
          code: "PERMISSION_RULE_INVALID",
          path: "config.yaml",
          detail: `Invalid user ${bucket} rule: ${displayText(rule, 120)}`,
        });
      }
    }
  }

  if (!cwd) {
    return {
      user,
      project: defaultPermissionsSettings,
      projectExists: false,
      projectTrusted: false,
      diagnostics,
    };
  }

  const projectPath = join(cwd, ".alphacode", "permissions.json");
  const trusted = await isProjectTrusted(config.skills ?? defaultSkillsSettings, config.projectRoot ?? cwd);
  let rawText: string;
  try {
    rawText = await readFile(projectPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        user,
        project: defaultPermissionsSettings,
        projectPath,
        projectExists: false,
        projectTrusted: trusted,
        diagnostics,
      };
    }
    diagnostics.push({
      severity: "warning",
      code: "PERMISSION_FILE_READ_FAILED",
      path: projectPath,
      detail: error instanceof Error ? error.message : String(error),
    });
    return {
      user,
      project: defaultPermissionsSettings,
      projectPath,
      projectExists: true,
      projectTrusted: trusted,
      diagnostics,
    };
  }

  if (!trusted) {
    diagnostics.push({
      severity: "warning",
      code: "PERMISSION_UNTRUSTED_PROJECT",
      path: projectPath,
      detail: "Project permissions file skipped because this workspace is not in skills.trustedProjects.",
    });
    return {
      user,
      project: defaultPermissionsSettings,
      projectPath,
      projectExists: true,
      projectTrusted: false,
      diagnostics,
    };
  }

  if (Buffer.byteLength(rawText, "utf8") > MAX_PROJECT_RULES_BYTES) {
    diagnostics.push({
      severity: "error",
      code: "PERMISSION_FILE_TOO_LARGE",
      path: projectPath,
      detail: `File exceeds ${MAX_PROJECT_RULES_BYTES / 1024} KiB limit.`,
    });
    return {
      user,
      project: defaultPermissionsSettings,
      projectPath,
      projectExists: true,
      projectTrusted: true,
      diagnostics,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    diagnostics.push({
      severity: "error",
      code: "PERMISSION_JSON_INVALID",
      path: projectPath,
      detail: "Invalid JSON syntax.",
    });
    return {
      user,
      project: defaultPermissionsSettings,
      projectPath,
      projectExists: true,
      projectTrusted: true,
      diagnostics,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    diagnostics.push({
      severity: "error",
      code: "PERMISSION_SCHEMA_INVALID",
      path: projectPath,
      detail: "Root must be a JSON object with optional allow, ask, and deny string arrays.",
    });
    return {
      user,
      project: defaultPermissionsSettings,
      projectPath,
      projectExists: true,
      projectTrusted: true,
      diagnostics,
    };
  }

  const record = parsed as Record<string, unknown>;
  const projectBuckets: Record<PermissionRuleBucket, string[]> = { allow: [], ask: [], deny: [] };

  for (const key of Object.keys(record)) {
    if (key !== "allow" && key !== "ask" && key !== "deny") {
      diagnostics.push({
        severity: "warning",
        code: "PERMISSION_UNKNOWN_FIELD",
        path: projectPath,
        detail: `Unknown key "${displayText(key, 64)}" ignored.`,
      });
    }
  }

  for (const bucket of ["allow", "ask", "deny"] as const) {
    const entries = record[bucket];
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) {
      diagnostics.push({
        severity: "error",
        code: "PERMISSION_SCHEMA_INVALID",
        path: projectPath,
        detail: `"${bucket}" must be an array of rule strings.`,
      });
      continue;
    }
    if (entries.length > MAX_RULES_PER_BUCKET) {
      diagnostics.push({
        severity: "warning",
        code: "PERMISSION_RULES_TRUNCATED",
        path: projectPath,
        detail: `"${bucket}" exceeds ${MAX_RULES_PER_BUCKET} entries; extra entries ignored.`,
      });
    }
    const seen = new Set<string>();
    for (const entry of entries.slice(0, MAX_RULES_PER_BUCKET)) {
      const valid = typeof entry === "string" ? parsePermissionRule(entry) : undefined;
      if (!valid) {
        diagnostics.push({
          severity: "warning",
          code: "PERMISSION_RULE_INVALID",
          path: projectPath,
          detail: `Skipped invalid ${bucket} rule: ${displayText(String(entry), 120)}`,
        });
        continue;
      }
      if (!seen.has(valid.canonical)) {
        seen.add(valid.canonical);
        projectBuckets[bucket].push(valid.canonical);
      }
    }
  }

  return {
    user,
    project: projectBuckets,
    projectPath,
    projectExists: true,
    projectTrusted: true,
    diagnostics,
  };
}

export function formatPermissionsStatus(options: {
  permissionMode: string;
  permissionModeSource?: "global" | "local";
  interactionMode: string;
  loaded: LoadedPermissionRules;
  session: PermissionsSettings;
  stats?: PermissionSessionStats;
}): string {
  const { permissionMode, permissionModeSource, interactionMode, loaded, session, stats } = options;
  const modeScopeSuffix = permissionModeSource === "local"
    ? " (session override)"
    : permissionModeSource === "global"
      ? " (global)"
      : "";
  const lines: string[] = [
    "Permissions & rules",
    "",
    `- Mode: ${permissionMode}${modeScopeSuffix} · Interaction: ${interactionMode}`,
    "- Precedence: `deny > plan mode > ask > allow > permission mode`",
  ];

  const appendSection = (title: string, rules: PermissionsSettings) => {
    const total = rules.deny.length + rules.ask.length + rules.allow.length;
    lines.push("");
    lines.push(`${title} (${total}):`);
    if (total === 0) {
      lines.push("- (none)");
      return;
    }
    for (const bucket of ["deny", "ask", "allow"] as const) {
      if (rules[bucket].length === 0) continue;
      lines.push(`- ${bucket}:`);
      for (const rule of rules[bucket]) {
        lines.push(`  - \`${displayText(rule, 160)}\``);
      }
    }
  };

  appendSection("Session rules", session);
  appendSection("User rules (`~/.alphacode/config.yaml`)", loaded.user);

  if (loaded.projectPath) {
    const projectStatus = !loaded.projectExists
      ? "not found"
      : !loaded.projectTrusted
        ? "skipped (untrusted project)"
        : `${loaded.project.deny.length + loaded.project.ask.length + loaded.project.allow.length} loaded`;
    lines.push("");
    lines.push(`Project rules (\`${displayText(loaded.projectPath, 240)}\`): ${projectStatus}`);
    if (loaded.projectExists && loaded.projectTrusted) {
      for (const bucket of ["deny", "ask", "allow"] as const) {
        if (loaded.project[bucket].length === 0) continue;
        lines.push(`- ${bucket}:`);
        for (const rule of loaded.project[bucket]) {
          lines.push(`  - \`${displayText(rule, 160)}\``);
        }
      }
    }
  }

  if (stats && (stats.allowedByRule + stats.askedByRule + stats.deniedByRule) > 0) {
    lines.push("");
    lines.push(
      `Session rule hits: ${stats.allowedByRule} allowed · ${stats.askedByRule} asked · ${stats.deniedByRule} denied`,
    );
    for (const entry of stats.recent.slice(-5)) {
      const originPart = entry.origin ? `/${entry.origin}` : "";
      const rulePart = entry.rule ? ` via \`${displayText(entry.rule, 96)}\`` : "";
      lines.push(`- [${entry.decision}${originPart}] \`${entry.tool}\` ${entry.target}${rulePart}`);
    }
  }

  if (loaded.diagnostics.length > 0) {
    lines.push("");
    lines.push("Diagnostics:");
    for (const diag of loaded.diagnostics) {
      lines.push(`- ${diag.severity}: \`${diag.code}\` — \`${displayText(diag.path, 240)}\`${diag.detail ? ` (${displayText(diag.detail, 200)})` : ""}`);
    }
  }

  lines.push("");
  lines.push("Commands:");
  lines.push("- `/permission <ask|auto|full>` or `/permissions mode <ask|auto|full>`");
  lines.push("- `/permissions allow|ask|deny <rule> [--global]`");
  lines.push("- `/permissions remove <rule> [--global]` · `/permissions clear` · `/permissions test <tool> [arg]`");
  lines.push("");
  lines.push("Examples: `run_command(bun test *)`, `run_command(rm -rf *)`, `write(.env*)`, `edit_file(src/**)`");
  return lines.join("\n");
}
