import type { CommandInterceptor, CommandOutcome } from "@alpha/coding-agent";
import { detectBuiltinCliNamespaceInCommand, malformedBuiltinCliOutcome, parseBuiltinCliCommand } from "./builtin-cli-parse";
import type { TimerCancelCondition } from "./chat/contracts";
import type { RuntimeLoopBridge } from "./runtime/loop-tools";

export interface LoopCliContext {
  readonly bridge: RuntimeLoopBridge;
}

export interface LoopCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function parseLoopCliCommand(rawCommand: string): string[] | undefined {
  return parseBuiltinCliCommand(rawCommand, "loop");
}

export function isReadOnlyLoopCommand(rawCommand: string): boolean {
  const args = parseLoopCliCommand(rawCommand);
  if (!args) return false;
  const sub = args[0];
  return !sub || sub === "help" || sub === "--help" || sub === "-h" || sub === "list" || sub === "cancel";
}

const HELP_TEXT = [
  "Usage: alphacode loop <command> [options]",
  "",
  "Commands:",
  '  wakeup --delay <sec> --prompt "<text>" [--reason "<text>"] [--condition any|never|task:<id>] [--check "<cmd>"] [--use-loop-file]',
  '  create --expression "<expr>" --prompt "<text>" [--reason "<text>"] [--max-runs <n>] [--check "<cmd>"] [--use-loop-file]',
  "  list                                  List active loops and scheduled wakeups in this session",
  "  cancel <loopId> | --all               Cancel one loop/wakeup or all in this session",
].join("\n");

function parseTimerCondition(raw: string | undefined): TimerCancelCondition | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "never" || trimmed === "any") return trimmed;
  if (trimmed.startsWith("task:") && trimmed.length > 5 && trimmed.length <= 80) {
    return trimmed as `task:${string}`;
  }
  return undefined;
}

function readFlagValue(arg: string, rest: readonly string[], idxRef: { i: number }): string | undefined {
  const eq = arg.indexOf("=");
  if (eq !== -1) return arg.slice(eq + 1);
  idxRef.i += 1;
  return rest[idxRef.i];
}

export function executeLoopCli(args: readonly string[], ctx: LoopCliContext): LoopCliResult {
  const sub = args[0];
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    return { exitCode: 0, stdout: `${HELP_TEXT}\n`, stderr: "" };
  }

  if (sub === "list") {
    const loops = ctx.bridge.listLoops();
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, count: loops.length, loops })}\n`,
      stderr: "",
    };
  }

  if (sub === "cancel") {
    const rest = args.slice(1);
    const cancelAll = rest.includes("--all");
    if (cancelAll) {
      const removed = ctx.bridge.cancelAllLoops();
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({ ok: true, cancelAll: true, removedCount: removed })}\n`,
        stderr: "",
      };
    }
    const loopId = rest.find(a => !a.startsWith("-"))?.trim();
    if (!loopId) {
      return { exitCode: 1, stdout: "", stderr: "Provide a <loopId> or --all.\n" };
    }
    const removed = ctx.bridge.cancelLoop(loopId);
    if (!removed) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `${JSON.stringify({ ok: false, code: "LOOP_NOT_FOUND", detail: { loopId } })}\n`,
      };
    }
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, loopId, removed: true })}\n`,
      stderr: "",
    };
  }

  if (sub === "wakeup") {
    let delaySeconds: number | undefined;
    let prompt: string | undefined;
    let reason: string | undefined;
    let timerCondition: TimerCancelCondition | undefined;
    let checkCommand: string | undefined;
    let useLoopFile: boolean | undefined;

    const rest = args.slice(1);
    const idxRef = { i: 0 };
    for (; idxRef.i < rest.length; idxRef.i++) {
      const arg = rest[idxRef.i];
      if (!arg) continue;
      if (arg === "--delay" || arg.startsWith("--delay=") || arg === "--delay-seconds" || arg.startsWith("--delay-seconds=")) {
        const val = readFlagValue(arg, rest, idxRef);
        const num = Number(val);
        if (!Number.isFinite(num)) return { exitCode: 1, stdout: "", stderr: "--delay requires a finite number of seconds.\n" };
        delaySeconds = num;
        continue;
      }
      if (arg === "--prompt" || arg.startsWith("--prompt=")) {
        prompt = readFlagValue(arg, rest, idxRef)?.trim();
        continue;
      }
      if (arg === "--reason" || arg.startsWith("--reason=")) {
        reason = readFlagValue(arg, rest, idxRef)?.trim();
        continue;
      }
      if (arg === "--condition" || arg.startsWith("--condition=") || arg === "--timer-condition" || arg.startsWith("--timer-condition=")) {
        const val = readFlagValue(arg, rest, idxRef);
        const parsed = parseTimerCondition(val);
        if (!parsed) return { exitCode: 1, stdout: "", stderr: "--condition must be 'any', 'never', or 'task:<taskId>'.\n" };
        timerCondition = parsed;
        continue;
      }
      if (arg === "--check" || arg.startsWith("--check=") || arg === "--check-command" || arg.startsWith("--check-command=")) {
        checkCommand = readFlagValue(arg, rest, idxRef)?.trim();
        continue;
      }
      if (arg === "--use-loop-file") {
        useLoopFile = true;
        continue;
      }
      return { exitCode: 1, stdout: "", stderr: `Unknown option for wakeup: ${arg}\n` };
    }

    if (delaySeconds === undefined || !prompt) {
      return { exitCode: 1, stdout: "", stderr: "Usage: alphacode loop wakeup --delay <sec> --prompt \"<text>\"\n" };
    }
    const loop = ctx.bridge.createWakeup({
      delaySeconds,
      prompt: prompt.slice(0, 8000),
      ...(reason ? { reason: reason.slice(0, 160) } : {}),
      ...(timerCondition ? { timerCondition } : {}),
      ...(checkCommand ? { checkCommand: checkCommand.slice(0, 500) } : {}),
      ...(useLoopFile !== undefined ? { useLoopFile } : {}),
    });
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({
        ok: true,
        loop,
        message: `Scheduled wakeup ${loop.id} in ${loop.delaySeconds ?? delaySeconds}s. End your turn cleanly and wait for wakeup.`,
      })}\n`,
      stderr: "",
    };
  }

  if (sub === "create") {
    let expression: string | undefined;
    let prompt: string | undefined;
    let reason: string | undefined;
    let maxRuns: number | undefined;
    let checkCommand: string | undefined;
    let useLoopFile: boolean | undefined;

    const rest = args.slice(1);
    const idxRef = { i: 0 };
    for (; idxRef.i < rest.length; idxRef.i++) {
      const arg = rest[idxRef.i];
      if (!arg) continue;
      if (arg === "--expression" || arg.startsWith("--expression=") || arg === "--expr" || arg.startsWith("--expr=")) {
        expression = readFlagValue(arg, rest, idxRef)?.trim();
        continue;
      }
      if (arg === "--prompt" || arg.startsWith("--prompt=")) {
        prompt = readFlagValue(arg, rest, idxRef)?.trim();
        continue;
      }
      if (arg === "--reason" || arg.startsWith("--reason=")) {
        reason = readFlagValue(arg, rest, idxRef)?.trim();
        continue;
      }
      if (arg === "--max-runs" || arg.startsWith("--max-runs=")) {
        const num = Number(readFlagValue(arg, rest, idxRef));
        if (!Number.isInteger(num) || num <= 0) return { exitCode: 1, stdout: "", stderr: "--max-runs requires a positive integer.\n" };
        maxRuns = num;
        continue;
      }
      if (arg === "--check" || arg.startsWith("--check=") || arg === "--check-command" || arg.startsWith("--check-command=")) {
        checkCommand = readFlagValue(arg, rest, idxRef)?.trim();
        continue;
      }
      if (arg === "--use-loop-file") {
        useLoopFile = true;
        continue;
      }
      return { exitCode: 1, stdout: "", stderr: `Unknown option for create: ${arg}\n` };
    }

    if (!expression || !prompt) {
      return { exitCode: 1, stdout: "", stderr: "Usage: alphacode loop create --expression \"<expr>\" --prompt \"<text>\"\n" };
    }
    const created = ctx.bridge.createCron({
      expression: expression.slice(0, 120),
      prompt: prompt.slice(0, 8000),
      ...(reason ? { reason: reason.slice(0, 160) } : {}),
      ...(maxRuns !== undefined ? { maxRuns } : {}),
      ...(checkCommand ? { checkCommand: checkCommand.slice(0, 500) } : {}),
      ...(useLoopFile !== undefined ? { useLoopFile } : {}),
    });
    if (!created.ok) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `${JSON.stringify({ ok: false, code: "INVALID_LOOP_EXPRESSION", detail: { reason: created.error } })}\n`,
      };
    }
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({
        ok: true,
        loop: created.loop,
        message: `Created recurring loop ${created.loop.id} (${created.loop.expression ?? expression}).`,
      })}\n`,
      stderr: "",
    };
  }

  return { exitCode: 1, stdout: "", stderr: `Unknown loop subcommand "${sub}". Run \`alphacode loop --help\`.\n` };
}

export function createRuntimeLoopCommandInterceptor(ctx: LoopCliContext): CommandInterceptor {
  return async (input): Promise<CommandOutcome | undefined> => {
    const args = parseLoopCliCommand(input.command);
    if (!args) {
      if (detectBuiltinCliNamespaceInCommand(input.command, ["loop"])) {
        return malformedBuiltinCliOutcome("loop");
      }
      return undefined;
    }
    const res = executeLoopCli(args, ctx);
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
