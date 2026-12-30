import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PermissionMode, ReasoningEffort } from "@alpha/alphacode-app-server/contracts";
import { ConfigurationError } from "@alpha/alphacode-app-server/errors";
import { isLanguagePreference, type LanguagePreference } from "./i18n/locale";

export type CliCommand = "chat" | "resume" | "exec" | "review" | "doctor";
export type ExecOutputFormat = "text" | "json" | "stream-json";

/**
 * In-session built-in CLI namespaces that only run inside an agent runtime's
 * command interceptor, never as standalone terminal commands. Rejecting them
 * prevents accidental recursive TUI sessions if an agent's command leaks to the OS shell.
 */
export const RESERVED_SESSION_SUBCOMMANDS = new Set(["bg", "loop", "plan", "ch", "team", "swarm"]);

export interface ParsedCliArgs {
  readonly command: CliCommand;
  readonly help: boolean;
  readonly version: boolean;
  readonly language?: LanguagePreference;
  readonly cd?: string;
  readonly model?: string;
  readonly profile?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly plan: boolean;
  readonly permission?: PermissionMode;
  readonly baseURL?: string;
  readonly sessionId?: string;
  readonly worktree?: true | string;
  readonly json: boolean;
  readonly outputFormat: ExecOutputFormat;
  readonly timeoutMs?: number;
  readonly maxTurns?: number;
  readonly maxBudgetUsd?: number;
  readonly quiet: boolean;
  readonly continueSession: boolean;
  readonly outputLastMessage?: string;
  readonly reviewBase?: string;
  readonly reviewCommit?: string;
  readonly reviewStaged: boolean;
  readonly attachments: readonly string[];
  readonly ephemeralPlugins: readonly string[];
  readonly positional: readonly string[];
  readonly resume: {
    readonly last: boolean;
    readonly all: boolean;
    readonly sessionId?: string;
  };
}

function expandHome(path: string): string {
  return path === "~" ? homedir() : /^~[/\\]/.test(path) ? join(homedir(), path.slice(2)) : path;
}

export function isWorkspacePathArg(value: string, cwd = process.cwd()): boolean {
  if (!value || /\s/.test(value)) return false;
  if (
    value === "~"
    || value === "."
    || value === ".."
    || /^(?:~|\.\.?)[/\\]/.test(value)
    || /^[/\\]/.test(value)
    || /^[A-Za-z]:[/\\]/.test(value)
  ) {
    return true;
  }
  try {
    const resolved = resolve(cwd, expandHome(value));
    return existsSync(resolved) && statSync(resolved).isDirectory();
  } catch {
    return false;
  }
}

function requireValue(option: string, value: string | undefined): string {
  if (value === undefined || !value.trim()) {
    throw new ConfigurationError(`Option ${option} requires a value.`, {
      code: "MISSING_OPTION_VALUE",
      params: { option },
    });
  }
  return value.trim();
}

function validatePermission(value: string): PermissionMode {
  if (value !== "ask" && value !== "auto" && value !== "full") {
    throw new ConfigurationError("Permission mode must be ask, auto, or full.", {
      code: "INVALID_PERMISSION",
    });
  }
  return value;
}

function validateReasoningEffort(value: string): ReasoningEffort {
  const normalized = value.toLowerCase();
  if (normalized !== "off" && normalized !== "minimal" && normalized !== "low"
    && normalized !== "medium" && normalized !== "high" && normalized !== "xhigh") {
    throw new ConfigurationError("Reasoning effort must be off, minimal, low, medium, high, or xhigh.", {
      code: "INVALID_REASONING_EFFORT",
    });
  }
  return normalized;
}

function validateBaseUrl(value: string): string {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("protocol");
    }
    return value;
  } catch {
    throw new ConfigurationError("--base-url must be a valid http:// or https:// URL.", {
      code: "INVALID_BASE_URL",
    });
  }
}

export function parseDurationMs(value: string): number {
  const trimmed = value.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(trimmed);
  if (!match?.[1]) {
    throw new ConfigurationError("--timeout must be a positive duration such as 30s, 5m, 1500ms, or 90.", {
      code: "INVALID_TIMEOUT",
    });
  }
  const amount = Number(match[1]);
  const unit = match[2] ?? "s";
  const factor = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
  const ms = Math.round(amount * factor);
  if (!Number.isFinite(ms) || ms <= 0 || ms > 86_400_000) {
    throw new ConfigurationError("--timeout must be between 1ms and 24h.", {
      code: "INVALID_TIMEOUT",
    });
  }
  return ms;
}

export function parseMaxTurns(value: string): number {
  const trimmed = value.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new ConfigurationError("--max-turns must be an integer between 1 and 1000.", {
      code: "INVALID_MAX_TURNS",
    });
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1000) {
    throw new ConfigurationError("--max-turns must be an integer between 1 and 1000.", {
      code: "INVALID_MAX_TURNS",
    });
  }
  return parsed;
}

export function parseMaxBudgetUsd(value: string): number {
  const trimmed = value.trim().replace(/^\$/, "");
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    throw new ConfigurationError("--max-budget-usd must be a positive USD amount between 0.0001 and 10000.", {
      code: "INVALID_MAX_BUDGET",
    });
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0.0001 || parsed > 10_000) {
    throw new ConfigurationError("--max-budget-usd must be a positive USD amount between 0.0001 and 10000.", {
      code: "INVALID_MAX_BUDGET",
    });
  }
  return parsed;
}

function validateOutputFormat(value: string, command: CliCommand): ExecOutputFormat {
  const normalized = value.trim().toLowerCase();
  if (command === "doctor") {
    if (normalized === "text" || normalized === "json") return normalized;
    throw new ConfigurationError("--output-format for doctor must be text or json.", {
      code: "INVALID_OUTPUT_FORMAT",
    });
  }
  if (normalized === "text" || normalized === "json" || normalized === "stream-json") {
    return normalized;
  }
  throw new ConfigurationError("--output-format must be text, json, or stream-json.", {
    code: "INVALID_OUTPUT_FORMAT",
  });
}

export function parseCliArgs(args: readonly string[]): ParsedCliArgs {
  let command: CliCommand = "chat";
  let help = false;
  let version = false;
  let language: LanguagePreference | undefined;
  let cd: string | undefined;
  let model: string | undefined;
  let profile: string | undefined;
  let reasoningEffort: ReasoningEffort | undefined;
  let plan = false;
  let permission: PermissionMode | undefined;
  let baseURL: string | undefined;
  let sessionId: string | undefined;
  let worktree: true | string | undefined;
  let explicitJson = false;
  let explicitOutputFormat: ExecOutputFormat | undefined;
  let timeoutMs: number | undefined;
  let maxTurns: number | undefined;
  let maxBudgetUsd: number | undefined;
  let quiet = false;
  let continueSession = false;
  let outputLastMessage: string | undefined;
  let reviewBase: string | undefined;
  let reviewCommit: string | undefined;
  let reviewStaged = false;
  const attachments: string[] = [];
  const ephemeralPlugins: string[] = [];
  let resumeLast = false;
  let resumeAll = false;
  let afterDoubleDash = false;
  let sawSubcommandOrPositional = false;
  const positional: string[] = [];

  const setPermission = (mode: PermissionMode) => {
    if (permission !== undefined) {
      throw new ConfigurationError("Specify only one permission flag (--permission, --full-auto, or --yolo).", {
        code: "CLI_USAGE",
      });
    }
    permission = mode;
  };

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (afterDoubleDash) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "--watch") continue;
    if (arg === "-h" || arg === "--help") { help = true; continue; }
    if (arg === "-v" || arg === "--version") { version = true; continue; }
    if (arg === "--full-auto") { setPermission("auto"); continue; }
    if (arg === "--yolo" || arg === "--dangerously-bypass-approvals-and-sandbox") { setPermission("full"); continue; }
    if (arg === "--plan") { plan = true; continue; }
    if (arg === "-w" || arg === "--worktree") {
      worktree = true;
      continue;
    }
    if (arg.startsWith("--worktree=") || arg.startsWith("-w=")) {
      const raw = arg.startsWith("--worktree=") ? arg.slice(11) : arg.slice(3);
      worktree = requireValue(arg.startsWith("--worktree") ? "--worktree" : "-w", raw);
      continue;
    }

    if (arg === "--profile" || arg.startsWith("--profile=")) {
      const raw = arg.startsWith("--profile=") ? arg.slice(10) : args[++index];
      profile = requireValue("--profile", raw);
      continue;
    }
    if (arg === "--effort" || arg.startsWith("--effort=") || arg === "--reasoning-effort" || arg.startsWith("--reasoning-effort=")) {
      const raw = arg.startsWith("--effort=") ? arg.slice(9)
        : arg.startsWith("--reasoning-effort=") ? arg.slice(19)
          : args[++index];
      const flag = arg.startsWith("--reasoning-effort") ? "--reasoning-effort" : "--effort";
      reasoningEffort = validateReasoningEffort(requireValue(flag, raw));
      continue;
    }

    if (arg === "--lang" || arg.startsWith("--lang=")) {
      const value = arg === "--lang" ? args[++index] : arg.slice(7);
      if (language !== undefined || !isLanguagePreference(value)) {
        throw new ConfigurationError("--lang must be system, en, or zh-CN.", {
          code: "INVALID_LANGUAGE",
          params: { source: "--lang" },
        });
      }
      language = value;
      continue;
    }
    if (arg === "-C" || arg === "--cd" || arg.startsWith("--cd=")) {
      const raw = arg.startsWith("--cd=") ? arg.slice(5) : args[++index];
      cd = requireValue(arg.startsWith("--cd") ? "--cd" : "-C", raw);
      continue;
    }
    if (arg === "-m" || arg === "--model" || arg.startsWith("--model=")) {
      const raw = arg.startsWith("--model=") ? arg.slice(8) : args[++index];
      model = requireValue(arg.startsWith("--model") ? "--model" : "-m", raw);
      continue;
    }
    if (arg === "-p" || arg === "--permission" || arg.startsWith("--permission=")) {
      const raw = arg.startsWith("--permission=") ? arg.slice(13) : args[++index];
      setPermission(validatePermission(requireValue(arg.startsWith("--permission") ? "--permission" : "-p", raw)));
      continue;
    }
    if (arg === "--base-url" || arg.startsWith("--base-url=")) {
      const raw = arg.startsWith("--base-url=") ? arg.slice(11) : args[++index];
      baseURL = validateBaseUrl(requireValue("--base-url", raw));
      continue;
    }
    if (arg === "--session" || arg.startsWith("--session=")) {
      const raw = arg.startsWith("--session=") ? arg.slice(10) : args[++index];
      sessionId = requireValue("--session", raw);
      continue;
    }
    if (arg === "-i" || arg === "--image" || arg.startsWith("--image=") || arg === "--attach" || arg.startsWith("--attach=")) {
      const raw = arg.startsWith("--image=") ? arg.slice(8)
        : arg.startsWith("--attach=") ? arg.slice(9)
          : args[++index];
      const flag = arg.startsWith("--attach") ? "--attach" : arg.startsWith("--image") ? "--image" : "-i";
      attachments.push(requireValue(flag, raw));
      continue;
    }
    if (arg === "--plugin" || arg.startsWith("--plugin=")) {
      const raw = arg.startsWith("--plugin=") ? arg.slice(9) : args[++index];
      ephemeralPlugins.push(requireValue("--plugin", raw));
      continue;
    }
    if (arg === "--max-turns" || arg.startsWith("--max-turns=")) {
      const raw = arg.startsWith("--max-turns=") ? arg.slice(12) : args[++index];
      maxTurns = parseMaxTurns(requireValue("--max-turns", raw));
      continue;
    }
    if (arg === "--max-budget-usd" || arg.startsWith("--max-budget-usd=")) {
      const raw = arg.startsWith("--max-budget-usd=") ? arg.slice(17) : args[++index];
      maxBudgetUsd = parseMaxBudgetUsd(requireValue("--max-budget-usd", raw));
      continue;
    }
    if ((command === "exec" || command === "review" || command === "doctor") && arg === "--json") {
      explicitJson = true;
      continue;
    }
    if ((command === "exec" || command === "review" || command === "doctor") && (arg === "--output-format" || arg.startsWith("--output-format="))) {
      const raw = arg.startsWith("--output-format=") ? arg.slice(16) : args[++index];
      explicitOutputFormat = validateOutputFormat(requireValue("--output-format", raw), command);
      continue;
    }
    if ((command === "exec" || command === "review") && (arg === "--timeout" || arg.startsWith("--timeout="))) {
      const raw = arg.startsWith("--timeout=") ? arg.slice(10) : args[++index];
      timeoutMs = parseDurationMs(requireValue("--timeout", raw));
      continue;
    }
    if ((command === "exec" || command === "review") && (arg === "-q" || arg === "--quiet")) {
      quiet = true;
      continue;
    }
    if ((command === "exec" || command === "review") && (arg === "-c" || arg === "--continue")) {
      continueSession = true;
      continue;
    }
    if ((command === "exec" || command === "review") && (arg === "-o" || arg === "--output-last-message" || arg.startsWith("--output-last-message="))) {
      const raw = arg.startsWith("--output-last-message=") ? arg.slice(22) : args[++index];
      outputLastMessage = requireValue(arg.startsWith("--output-last-message") ? "--output-last-message" : "-o", raw);
      continue;
    }
    if (command === "review" && (arg === "--base" || arg.startsWith("--base="))) {
      const raw = arg.startsWith("--base=") ? arg.slice(7) : args[++index];
      reviewBase = requireValue("--base", raw);
      continue;
    }
    if (command === "review" && (arg === "--commit" || arg.startsWith("--commit="))) {
      const raw = arg.startsWith("--commit=") ? arg.slice(9) : args[++index];
      reviewCommit = requireValue("--commit", raw);
      continue;
    }
    if (command === "review" && arg === "--staged") {
      reviewStaged = true;
      continue;
    }
    if (command === "resume" && arg === "--last") {
      resumeLast = true;
      continue;
    }
    if (command === "resume" && arg === "--all") {
      resumeAll = true;
      continue;
    }
    if (command === "exec" && arg === "-") {
      sawSubcommandOrPositional = true;
      positional.push(arg);
      continue;
    }

    if (arg.startsWith("-")) {
      throw new ConfigurationError(`Unknown option: ${arg}`, {
        code: "UNKNOWN_OPTION",
        params: { option: arg },
      });
    }

    if (!sawSubcommandOrPositional) {
      if (arg === "resume") { command = "resume"; sawSubcommandOrPositional = true; continue; }
      if (arg === "exec" || arg === "e") { command = "exec"; sawSubcommandOrPositional = true; continue; }
      if (arg === "review") { command = "review"; sawSubcommandOrPositional = true; continue; }
      if (arg === "doctor") { command = "doctor"; sawSubcommandOrPositional = true; continue; }
      if (RESERVED_SESSION_SUBCOMMANDS.has(arg.toLowerCase())) {
        throw new ConfigurationError(
          `"alphacode ${arg}" is an in-session built-in command and cannot be run from an external shell. Invoke it standalone inside an AlphaCode session without shell operators.`,
          { code: "SESSION_ONLY_SUBCOMMAND", params: { subcommand: arg } },
        );
      }
    }

    sawSubcommandOrPositional = true;
    positional.push(arg);
  }

  if (continueSession && sessionId) {
    throw new ConfigurationError("Specify either --continue or --session, not both.", {
      code: "EXEC_CONTINUE_CONFLICT",
    });
  }
  if (worktree !== undefined && (sessionId || continueSession || command === "resume" || command === "doctor")) {
    throw new ConfigurationError("--worktree starts a new isolated session and cannot be combined with --session, --continue, resume, or doctor.", {
      code: "WORKTREE_CONFLICT",
    });
  }
  if (command === "review") {
    const targetCount = Number(Boolean(reviewBase)) + Number(Boolean(reviewCommit)) + Number(reviewStaged);
    if (targetCount > 1) {
      throw new ConfigurationError("Specify at most one review target flag (--base, --commit, or --staged).", {
        code: "REVIEW_TARGET_CONFLICT",
      });
    }
  }
  if (explicitJson && explicitOutputFormat) {
    const expected = command === "doctor" ? "json" : "stream-json";
    if (explicitOutputFormat !== expected) {
      throw new ConfigurationError("Do not combine --json with a conflicting --output-format value.", {
        code: "INVALID_OUTPUT_FORMAT",
      });
    }
  }
  const outputFormat: ExecOutputFormat = explicitOutputFormat
    ?? (explicitJson ? (command === "doctor" ? "json" : "stream-json") : "text");
  const json = explicitJson || outputFormat === "stream-json" || (command === "doctor" && outputFormat === "json");

  let resumeSessionId: string | undefined;
  let remainingPositional = positional;
  if (command === "resume" && !resumeLast && positional.length > 0) {
    resumeSessionId = positional[0];
    remainingPositional = positional.slice(1);
  }

  return {
    command,
    help,
    version,
    language,
    cd,
    model,
    profile,
    reasoningEffort,
    plan,
    permission,
    baseURL,
    sessionId,
    worktree,
    json,
    outputFormat,
    timeoutMs,
    maxTurns,
    maxBudgetUsd,
    quiet,
    continueSession,
    outputLastMessage,
    reviewBase,
    reviewCommit,
    reviewStaged,
    attachments,
    ephemeralPlugins,
    positional: remainingPositional,
    resume: {
      last: resumeLast,
      all: resumeAll,
      sessionId: resumeSessionId,
    },
  };
}

export function resolveInitialPrompt(parsed: ParsedCliArgs, cwd = process.cwd()): {
  workspaceArg?: string;
  initialPrompt?: string;
} {
  if (parsed.command === "resume" || parsed.command === "exec" || parsed.command === "review" || parsed.command === "doctor") {
    const prompt = parsed.positional.join(" ").trim();
    return {
      workspaceArg: parsed.cd,
      initialPrompt: prompt || undefined,
    };
  }
  if (parsed.cd) {
    const prompt = parsed.positional.join(" ").trim();
    return {
      workspaceArg: parsed.cd,
      initialPrompt: prompt || undefined,
    };
  }
  if (parsed.positional.length === 1 && parsed.positional[0] && isWorkspacePathArg(parsed.positional[0], cwd)) {
    return { workspaceArg: parsed.positional[0] };
  }
  const prompt = parsed.positional.join(" ").trim();
  return { initialPrompt: prompt || undefined };
}
