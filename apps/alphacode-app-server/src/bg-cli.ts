import type { BackgroundCommandManager, CommandInterceptor, CommandOutcome } from "@alpha/coding-agent";
import { detectBuiltinCliNamespaceInCommand, malformedBuiltinCliOutcome, parseBuiltinCliCommand } from "./builtin-cli-parse";

export interface BgCliContext {
  readonly getManager: () => BackgroundCommandManager | undefined;
}

export interface BgCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function parseBgCliCommand(rawCommand: string): string[] | undefined {
  return parseBuiltinCliCommand(rawCommand, "bg");
}

export function isReadOnlyBgCommand(rawCommand: string): boolean {
  const args = parseBgCliCommand(rawCommand);
  if (!args) return false;
  const sub = args[0];
  return !sub || sub === "help" || sub === "--help" || sub === "-h" || sub === "list" || sub === "output";
}

const HELP_TEXT = [
  "Usage: alphacode bg <command> [options]",
  "",
  "Commands:",
  "  list                                                            List background commands in this session",
  "  output <taskId> [--from-start] [--block] [--timeout-ms <ms>] [--max-bytes <n>]  Read output of a background command",
  "  stop <taskId>                                                   Terminate a running background command",
].join("\n");

function parseOptionalInt(raw: string | undefined, flag: string): { ok: true; value: number } | { ok: false; error: string } {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return { ok: false, error: `${flag} requires a non-negative integer.` };
  }
  return { ok: true, value: parsed };
}

export async function executeBgCli(
  args: readonly string[],
  ctx: BgCliContext,
  signal?: AbortSignal,
): Promise<BgCliResult> {
  const sub = args[0];
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    return { exitCode: 0, stdout: `${HELP_TEXT}\n`, stderr: "" };
  }

  const manager = ctx.getManager();
  if (!manager) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `${JSON.stringify({ ok: false, code: "BACKGROUND_COMMANDS_DISABLED", detail: { reason: "Background commands are disabled in this session." } })}\n`,
    };
  }

  if (sub === "list") {
    const tasks = manager.list();
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, tasks })}\n`,
      stderr: "",
    };
  }

  if (sub === "output" || sub === "logs") {
    let taskId: string | undefined;
    let fromStart = false;
    let block = false;
    let timeoutMs: number | undefined;
    let maxBytes: number | undefined;

    const rest = args.slice(1);
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--from-start") {
        fromStart = true;
        continue;
      }
      if (arg === "--block") {
        block = true;
        continue;
      }
      if (arg === "--timeout-ms" || arg.startsWith("--timeout-ms=")) {
        const eq = arg.indexOf("=");
        const raw = eq !== -1 ? arg.slice(eq + 1) : rest[++i];
        const parsed = parseOptionalInt(raw, "--timeout-ms");
        if (!parsed.ok) return { exitCode: 1, stdout: "", stderr: `${parsed.error}\n` };
        timeoutMs = parsed.value;
        continue;
      }
      if (arg === "--max-bytes" || arg.startsWith("--max-bytes=")) {
        const eq = arg.indexOf("=");
        const raw = eq !== -1 ? arg.slice(eq + 1) : rest[++i];
        const parsed = parseOptionalInt(raw, "--max-bytes");
        if (!parsed.ok) return { exitCode: 1, stdout: "", stderr: `${parsed.error}\n` };
        maxBytes = parsed.value;
        continue;
      }
      if (arg.startsWith("-")) {
        return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      }
      if (!taskId) {
        taskId = arg;
      }
    }

    if (!taskId) {
      const tasks = manager.list();
      return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, tasks })}\n`, stderr: "" };
    }

    const out = await manager.getOutput(taskId, {
      block,
      fromStart,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      signal,
    });
    if (!out) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `${JSON.stringify({ ok: false, code: "TASK_NOT_FOUND", detail: { taskId, hint: "Run `alphacode bg list` to inspect known tasks." } })}\n`,
      };
    }
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, ...out })}\n`,
      stderr: "",
    };
  }

  if (sub === "stop" || sub === "kill") {
    const taskId = args[1]?.trim();
    if (!taskId || taskId.startsWith("-")) {
      return { exitCode: 1, stdout: "", stderr: "Usage: alphacode bg stop <taskId>\n" };
    }
    const stopped = await manager.stop(taskId);
    if (!stopped) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `${JSON.stringify({ ok: false, code: "TASK_NOT_FOUND", detail: { taskId, hint: "Run `alphacode bg list` to inspect known tasks." } })}\n`,
      };
    }
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, ...stopped })}\n`,
      stderr: "",
    };
  }

  return { exitCode: 1, stdout: "", stderr: `Unknown bg subcommand "${sub}". Run \`alphacode bg --help\`.\n` };
}

export function createRuntimeBgCommandInterceptor(ctx: BgCliContext): CommandInterceptor {
  return async (input, options): Promise<CommandOutcome | undefined> => {
    const args = parseBgCliCommand(input.command);
    if (!args) {
      if (detectBuiltinCliNamespaceInCommand(input.command, ["bg"])) {
        return malformedBuiltinCliOutcome("bg");
      }
      return undefined;
    }
    const res = await executeBgCli(args, ctx, options.signal);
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
