import type { CommandInterceptor, CommandOutcome } from "@alpha/coding-agent";
import { detectBuiltinCliNamespaceInCommand, malformedBuiltinCliOutcome, parseBuiltinCliCommand } from "./builtin-cli-parse";
import type { PlanItem, PlanItemStatus, SessionPlan } from "./chat/contracts";
import { isPlanItemStatus, restoreSessionPlan } from "./runtime/session-plan";

export interface PlanCliContext {
  readonly getPlan: () => SessionPlan | undefined;
  readonly setPlan: (plan: SessionPlan | undefined) => void;
}

export interface PlanCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function parsePlanCliCommand(rawCommand: string): string[] | undefined {
  return parseBuiltinCliCommand(rawCommand, "plan");
}

const HELP_TEXT = [
  "Usage: alphacode plan <command> [options]",
  "",
  "Commands:",
  '  set [--explanation <text>] --step "<status>:<text>" ...     Replace the active checklist',
  "  set [--explanation <text>] --steps '<json-array>'           Replace checklist from JSON",
  "  show                                                        Show current checklist",
  "  clear                                                       Clear the active checklist",
  "",
  "Statuses: pending | in_progress | completed | cancelled",
].join("\n");

function parseStepSpec(raw: string): { step: string; status: PlanItemStatus } | undefined {
  const idx = raw.indexOf(":");
  if (idx > 0) {
    const prefix = raw.slice(0, idx).trim();
    const rest = raw.slice(idx + 1).trim();
    if (isPlanItemStatus(prefix) && rest) {
      return { status: prefix, step: rest };
    }
  }
  const trimmed = raw.trim();
  return trimmed ? { status: "pending", step: trimmed } : undefined;
}

function summarizePlan(items: readonly PlanItem[]): string {
  if (!items.length) return "Plan cleared.";
  const completed = items.filter(i => i.status === "completed").length;
  const active = items.filter(i => i.status !== "cancelled").length || items.length;
  const current = items.find(i => i.status === "in_progress");
  return current ? `${completed}/${active} completed · In progress: ${current.step}` : `${completed}/${active} completed`;
}

export function executePlanCli(args: readonly string[], ctx: PlanCliContext): PlanCliResult {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    return { exitCode: 0, stdout: `${HELP_TEXT}\n`, stderr: "" };
  }

  if (sub === "show" || sub === "list") {
    const plan = ctx.getPlan();
    if (!plan || plan.items.length === 0) {
      return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, plan: null })}\n`, stderr: "" };
    }
    return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, plan })}\n`, stderr: "" };
  }

  if (sub === "clear") {
    ctx.setPlan(undefined);
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, cleared: true, items: [], summary: "Plan cleared." })}\n`,
      stderr: "",
    };
  }

  if (sub === "set" || sub === "update") {
    let explanation: string | undefined;
    let stepsJson: string | undefined;
    const rawSteps: string[] = [];

    const rest = args.slice(1);
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--explanation" || arg.startsWith("--explanation=")) {
        const eq = arg.indexOf("=");
        const val = eq !== -1 ? arg.slice(eq + 1) : rest[++i];
        if (val === undefined) return { exitCode: 1, stdout: "", stderr: "--explanation requires a value.\n" };
        explanation = val;
        continue;
      }
      if (arg === "--steps" || arg.startsWith("--steps=") || arg === "--plan" || arg.startsWith("--plan=")) {
        const eq = arg.indexOf("=");
        const val = eq !== -1 ? arg.slice(eq + 1) : rest[++i];
        if (val === undefined) return { exitCode: 1, stdout: "", stderr: "--steps requires a JSON array.\n" };
        stepsJson = val;
        continue;
      }
      if (arg === "--step" || arg.startsWith("--step=")) {
        const eq = arg.indexOf("=");
        const val = eq !== -1 ? arg.slice(eq + 1) : rest[++i];
        if (val === undefined) return { exitCode: 1, stdout: "", stderr: "--step requires a value.\n" };
        rawSteps.push(val);
        continue;
      }
      if (arg.startsWith("-")) {
        return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      }
      rawSteps.push(arg);
    }

    let rawItems: unknown[] = [];
    if (stepsJson !== undefined) {
      try {
        const parsed = JSON.parse(stepsJson) as unknown;
        if (!Array.isArray(parsed)) {
          return { exitCode: 1, stdout: "", stderr: "--steps must be a JSON array.\n" };
        }
        rawItems = parsed;
      } catch {
        return { exitCode: 1, stdout: "", stderr: "Invalid JSON in --steps.\n" };
      }
    } else {
      for (const spec of rawSteps) {
        const item = parseStepSpec(spec);
        if (item) rawItems.push(item);
      }
    }

    if (rawItems.length === 0) {
      ctx.setPlan(undefined);
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({ ok: true, cleared: true, items: [], summary: "Plan cleared." })}\n`,
        stderr: "",
      };
    }

    const normalized = restoreSessionPlan({
      explanation,
      items: rawItems,
      updatedAt: new Date().toISOString(),
    });
    if (!normalized) {
      return { exitCode: 1, stdout: "", stderr: "No valid plan steps provided.\n" };
    }

    ctx.setPlan(normalized);
    const inProgressCount = normalized.items.filter(item => item.status === "in_progress").length;
    const hasOpenSteps = normalized.items.some(item => item.status === "in_progress" || item.status === "pending");
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({
        ok: true,
        cleared: false,
        ...(normalized.explanation ? { explanation: normalized.explanation } : {}),
        items: normalized.items,
        summary: summarizePlan(normalized.items),
        ...(hasOpenSteps ? { reminder: "Update completed steps or run 'alphacode plan clear' before your final response." } : {}),
        ...(inProgressCount > 1 ? { warning: "Multiple steps are marked in_progress; prefer keeping at most one active step at a time." } : {}),
      })}\n`,
      stderr: "",
    };
  }

  return { exitCode: 1, stdout: "", stderr: `Unknown plan subcommand "${sub}". Run "alphacode plan --help".\n` };
}

export function createRuntimePlanCommandInterceptor(ctx: PlanCliContext): CommandInterceptor {
  return async (input): Promise<CommandOutcome | undefined> => {
    const args = parsePlanCliCommand(input.command);
    if (!args) {
      if (detectBuiltinCliNamespaceInCommand(input.command, ["plan"])) {
        return malformedBuiltinCliOutcome("plan");
      }
      return undefined;
    }
    const res = executePlanCli(args, ctx);
    return {
      status: "exited",
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      truncated: false,
      outputIncomplete: false,
    };
  };
}
