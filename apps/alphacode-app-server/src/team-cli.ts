import type { CommandInterceptor, CommandOutcome } from "@alpha/coding-agent";
import { detectBuiltinCliNamespaceInCommand, malformedBuiltinCliOutcome, parseBuiltinCliCommand } from "./builtin-cli-parse";
import type { TeamChannelMode } from "./teams/contracts";

export interface TeamEmployeeCliHandlers {
  readonly roomKind: "channel" | "dm";
  readonly canPropose: boolean;
  readonly askColleague?: (employeeId: string, question: string) => Promise<string>;
  readonly inviteColleague?: (employeeId: string) => Promise<string> | string;
  readonly proposeChannel?: (input: {
    readonly title: string;
    readonly goal: string;
    readonly projectId?: string;
    readonly memberIds?: readonly string[];
    readonly mode?: TeamChannelMode;
  }) => Promise<string>;
}

export interface TeamCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function parseTeamCliCommand(rawCommand: string): string[] | undefined {
  return parseBuiltinCliCommand(rawCommand, "team");
}

function takeFlagValue(args: readonly string[], index: number, flag: string): { value: string; nextIndex: number } | { error: string } {
  const eq = flag.indexOf("=");
  if (eq !== -1) return { value: flag.slice(eq + 1), nextIndex: index };
  const next = args[index + 1];
  if (next === undefined) return { error: `Option ${flag} requires a value.` };
  return { value: next, nextIndex: index + 1 };
}

export async function executeTeamEmployeeCli(
  args: readonly string[],
  handlers: TeamEmployeeCliHandlers,
): Promise<TeamCliResult> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    return {
      exitCode: 0,
      stdout: [
        "Usage: alphacode team <ask|invite|propose> [options]",
        "  ask <employeeId> <question>",
        "  invite <employeeId>",
        "  propose --title <t> --goal <g> [--project <id>] [--members <a,b>] [--mode standard|race]",
      ].join("\n") + "\n",
      stderr: "",
    };
  }

  const rest = args.slice(1);
  if (sub === "ask") {
    if (handlers.roomKind !== "channel" || !handlers.askColleague) {
      return { exitCode: 1, stdout: "", stderr: "alphacode team ask is only available inside a team channel.\n" };
    }
    let employeeId: string | undefined;
    let question: string | undefined;
    const positionals: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--employee" || arg.startsWith("--employee=") || arg === "--to" || arg.startsWith("--to=")) {
        const res = takeFlagValue(rest, i, arg);
        if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        employeeId = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--question" || arg.startsWith("--question=") || arg === "--text" || arg.startsWith("--text=")) {
        const res = takeFlagValue(rest, i, arg);
        if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        question = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      positionals.push(arg);
    }
    employeeId = (employeeId ?? positionals[0])?.trim();
    question = (question ?? positionals.slice(employeeId === positionals[0] ? 1 : 0).join(" "))?.trim();
    if (!employeeId || !question) {
      return { exitCode: 1, stdout: "", stderr: "Usage: alphacode team ask <employeeId> <question>\n" };
    }
    const reply = await handlers.askColleague(employeeId, question);
    return { exitCode: 0, stdout: `${reply}\n`, stderr: "" };
  }

  if (sub === "invite") {
    if (handlers.roomKind !== "channel" || !handlers.inviteColleague) {
      return { exitCode: 1, stdout: "", stderr: "alphacode team invite is only available inside a team channel.\n" };
    }
    let employeeId: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--employee" || arg.startsWith("--employee=")) {
        const res = takeFlagValue(rest, i, arg);
        if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        employeeId = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      if (!employeeId) employeeId = arg;
    }
    const targetId = employeeId?.trim();
    if (!targetId) {
      return { exitCode: 1, stdout: "", stderr: "Usage: alphacode team invite <employeeId>\n" };
    }
    const msg = await handlers.inviteColleague(targetId);
    return { exitCode: 0, stdout: `${msg}\n`, stderr: "" };
  }

  if (sub === "propose") {
    if (!handlers.canPropose || !handlers.proposeChannel) {
      return { exitCode: 1, stdout: "", stderr: "alphacode team propose is only available in non-HR employee DMs.\n" };
    }
    let title: string | undefined;
    let goal: string | undefined;
    let projectId: string | undefined;
    let mode: TeamChannelMode | undefined;
    const memberIds: string[] = [];

    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--title" || arg.startsWith("--title=")) {
        const res = takeFlagValue(rest, i, arg);
        if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        title = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--goal" || arg.startsWith("--goal=")) {
        const res = takeFlagValue(rest, i, arg);
        if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        goal = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--project" || arg.startsWith("--project=")) {
        const res = takeFlagValue(rest, i, arg);
        if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        projectId = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--mode" || arg.startsWith("--mode=")) {
        const res = takeFlagValue(rest, i, arg);
        if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        mode = res.value === "race" ? "race" : "standard"; i = res.nextIndex; continue;
      }
      if (arg === "--members" || arg.startsWith("--members=") || arg === "--member" || arg.startsWith("--member=")) {
        const res = takeFlagValue(rest, i, arg);
        if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        for (const id of res.value.split(",").map(s => s.trim()).filter(Boolean)) memberIds.push(id);
        i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
    }

    if (!title?.trim() || !goal?.trim()) {
      return { exitCode: 1, stdout: "", stderr: "propose requires --title and --goal.\n" };
    }
    const msg = await handlers.proposeChannel({
      title: title.trim(),
      goal: goal.trim(),
      ...(projectId?.trim() ? { projectId: projectId.trim() } : {}),
      ...(memberIds.length > 0 ? { memberIds } : {}),
      ...(mode ? { mode } : {}),
    });
    return { exitCode: 0, stdout: `${msg}\n`, stderr: "" };
  }

  return { exitCode: 1, stdout: "", stderr: `Unknown team subcommand "${sub}". Available: ask, invite, propose.\n` };
}

export function createTeamEmployeeCommandInterceptor(handlers: TeamEmployeeCliHandlers): CommandInterceptor {
  return async (input): Promise<CommandOutcome | undefined> => {
    const args = parseTeamCliCommand(input.command);
    if (!args) {
      if (detectBuiltinCliNamespaceInCommand(input.command, ["team"])) {
        return malformedBuiltinCliOutcome("team");
      }
      return undefined;
    }
    try {
      const res = await executeTeamEmployeeCli(args, handlers);
      return {
        status: "exited",
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        truncated: false,
        outputIncomplete: false,
      };
    } catch (error) {
      return {
        status: "exited",
        exitCode: 1,
        stdout: "",
        stderr: `${error instanceof Error ? error.message : String(error)}\n`,
        truncated: false,
        outputIncomplete: false,
      };
    }
  };
}
