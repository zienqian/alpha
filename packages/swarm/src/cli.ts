import type { SwarmCoordinator } from "./coordinator";
import type { SwarmMessageKind, SwarmResult, SwarmTaskStatus } from "./contracts";

const UNSAFE_SHELL_UNQUOTED = /[;&|<>`$()\r\n]/;

/**
 * Strictly tokenizes a pure `alphacode swarm ...` command string without
 * allowing shell chaining, pipes, redirections, subshells, or control chars.
 */
export function parseSwarmCliCommand(rawCommand: string): string[] | undefined {
  const command = rawCommand.trim();
  if (!command || command.length > 16_384) return undefined;
  for (let i = 0; i < command.length; i++) {
    const code = command.charCodeAt(i);
    if (code < 32 || code === 127) return undefined;
  }

  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === undefined) continue;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "`") return undefined;
      if (ch === "$" && (command[i + 1] === "(" || command[i + 1] === "{")) return undefined;
      if (ch === "\\") {
        const next = command[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i++;
          continue;
        }
        if (next === "n") {
          current += "\n";
          i++;
          continue;
        }
      }
      current += ch;
      continue;
    }

    if (UNSAFE_SHELL_UNQUOTED.test(ch)) return undefined;
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\") {
      const next = command[i + 1];
      if (next === undefined) return undefined;
      current += next;
      inToken = true;
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) return undefined;
  if (inToken) tokens.push(current);
  if (tokens.length < 2) return undefined;
  if (tokens[0] !== "alphacode" || tokens[1] !== "swarm") return undefined;
  return tokens.slice(2);
}

export function isReadOnlySwarmCommand(rawCommand: string): boolean {
  const args = parseSwarmCliCommand(rawCommand);
  if (!args) return false;
  const sub = args[0]?.toLowerCase();
  if (!sub || sub === "help" || sub === "--help" || sub === "-h" || sub === "status") return true;
  if (sub === "task") {
    const action = args[1]?.toLowerCase();
    return action === "list" || action === "get";
  }
  return false;
}

export interface SwarmCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const HELP_TEXT = [
  "Usage: alphacode swarm <command> [options]",
  "",
  "Commands:",
  '  start [--title "<text>"] [--delegate] [--max-workers <1..16>]',
  "  mode <normal|delegate>",
  '  spawn --name <name> --brief "<text>" [--role <role>] [--read-only] [--auto-shutdown] [--plan-approval] [--worktree] [--model <id>] [--max-turns <n>]',
  "  status",
  '  task create --title "<title>" [--id <id>] [--desc "<text>"] [--blocked-by <id1,id2>]',
  "  task list",
  "  task get <taskId>",
  "  task claim [taskId] [--worker <name>]",
  '  task update <taskId> [--status pending|blocked|in_progress|completed|cancelled] [--summary "<text>"] [--blocked-by <id1,id2>]',
  '  message --to <worker|lead|*> --content "<text>" [--kind message|broadcast|plan_approval_response|shutdown_request] [--request-id <id>] [--approve|--reject]',
  '  shutdown [worker|all] [--reason "<text>"]',
  "  kill <worker>",
  '  merge <worker> [--cleanup] [--message "<msg>"]',
  "  close [--abort]",
].join("\n");

function readFlagValue(arg: string, rest: readonly string[], idxRef: { i: number }): string | undefined {
  const eq = arg.indexOf("=");
  if (eq !== -1) return arg.slice(eq + 1);
  idxRef.i += 1;
  return rest[idxRef.i];
}

function outcomeToCli<T>(outcome: SwarmResult<T>): SwarmCliResult {
  if (outcome.ok) {
    return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, data: outcome.data })}\n`, stderr: "" };
  }
  return {
    exitCode: 1,
    stdout: "",
    stderr: `${JSON.stringify({ ok: false, code: outcome.code, message: outcome.message })}\n`,
  };
}

export async function executeSwarmCli(
  args: readonly string[],
  coordinator: SwarmCoordinator,
): Promise<SwarmCliResult> {
  const sub = args[0]?.toLowerCase();
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    return { exitCode: 0, stdout: `${HELP_TEXT}\n`, stderr: "" };
  }

  if (sub === "status") {
    return outcomeToCli(coordinator.getStatus());
  }

  if (sub === "start") {
    let title = "Session Swarm";
    let leadMode: "normal" | "delegate" | undefined;
    let maxWorkers: number | undefined;
    const rest = args.slice(1);
    const idxRef = { i: 0 };
    for (; idxRef.i < rest.length; idxRef.i++) {
      const arg = rest[idxRef.i];
      if (!arg) continue;
      if (arg === "--delegate") leadMode = "delegate";
      else if (arg === "--normal") leadMode = "normal";
      else if (arg === "--title" || arg.startsWith("--title=")) {
        const v = readFlagValue(arg, rest, idxRef);
        if (v) title = v;
      } else if (arg === "--max-workers" || arg.startsWith("--max-workers=")) {
        const v = Number(readFlagValue(arg, rest, idxRef));
        if (Number.isInteger(v) && v >= 1 && v <= 16) maxWorkers = v;
      }
    }
    return outcomeToCli(coordinator.startSwarm({ title, leadMode, maxWorkers }));
  }

  if (sub === "mode") {
    const mode = args[1]?.toLowerCase();
    if (mode !== "normal" && mode !== "delegate") {
      return { exitCode: 1, stdout: "", stderr: "Usage: alphacode swarm mode <normal|delegate>\n" };
    }
    return outcomeToCli(coordinator.setLeadMode(mode));
  }

  if (sub === "spawn") {
    let name = "";
    let role: string | undefined;
    let brief = "";
    let modelId: string | undefined;
    let readOnly = false;
    let autoShutdown = false;
    let requirePlanApproval = false;
    let workspace: "inherit" | "worktree" = "inherit";
    let maxModelCalls: number | undefined;
    const rest = args.slice(1);
    const idxRef = { i: 0 };
    for (; idxRef.i < rest.length; idxRef.i++) {
      const arg = rest[idxRef.i];
      if (!arg) continue;
      if (arg === "--read-only") readOnly = true;
      else if (arg === "--auto-shutdown") autoShutdown = true;
      else if (arg === "--plan-approval") requirePlanApproval = true;
      else if (arg === "--worktree") workspace = "worktree";
      else if (arg === "--name" || arg.startsWith("--name=")) name = readFlagValue(arg, rest, idxRef) ?? "";
      else if (arg === "--role" || arg.startsWith("--role=")) role = readFlagValue(arg, rest, idxRef);
      else if (arg === "--brief" || arg.startsWith("--brief=")) brief = readFlagValue(arg, rest, idxRef) ?? "";
      else if (arg === "--model" || arg.startsWith("--model=")) modelId = readFlagValue(arg, rest, idxRef);
      else if (arg === "--max-turns" || arg.startsWith("--max-turns=")) {
        const v = Number(readFlagValue(arg, rest, idxRef));
        if (Number.isInteger(v) && v >= 1 && v <= 40) maxModelCalls = v;
      }
    }
    if (!name.trim() || !brief.trim()) {
      return { exitCode: 1, stdout: "", stderr: 'Usage: alphacode swarm spawn --name <name> --brief "<text>" [options]\n' };
    }
    return outcomeToCli(await coordinator.spawnWorker({
      name,
      role,
      brief,
      modelId,
      readOnly,
      autoShutdown,
      requirePlanApproval,
      workspace,
      maxModelCalls,
    }));
  }

  if (sub === "task") {
    const action = args[1]?.toLowerCase();
    const rest = args.slice(2);
    if (action === "list") return outcomeToCli(coordinator.listTasks());
    if (action === "get") {
      const taskId = rest[0]?.trim();
      if (!taskId) return { exitCode: 1, stdout: "", stderr: "Usage: alphacode swarm task get <taskId>\n" };
      return outcomeToCli(coordinator.getTask(taskId));
    }
    if (action === "create") {
      let id: string | undefined;
      let title = "";
      let description: string | undefined;
      let blockedBy: string[] | undefined;
      const idxRef = { i: 0 };
      for (; idxRef.i < rest.length; idxRef.i++) {
        const arg = rest[idxRef.i];
        if (!arg) continue;
        if (arg === "--id" || arg.startsWith("--id=")) id = readFlagValue(arg, rest, idxRef);
        else if (arg === "--title" || arg.startsWith("--title=")) title = readFlagValue(arg, rest, idxRef) ?? "";
        else if (arg === "--desc" || arg.startsWith("--desc=")) description = readFlagValue(arg, rest, idxRef);
        else if (arg === "--blocked-by" || arg.startsWith("--blocked-by=")) {
          const raw = readFlagValue(arg, rest, idxRef) ?? "";
          blockedBy = raw.split(",").map(s => s.trim()).filter(Boolean);
        }
      }
      if (!title.trim()) {
        return { exitCode: 1, stdout: "", stderr: 'Usage: alphacode swarm task create --title "<title>" [--blocked-by a,b]\n' };
      }
      return outcomeToCli(coordinator.createTask({ id, title, description, blockedBy }));
    }
    if (action === "claim") {
      let taskId: string | undefined;
      let workerName = "lead";
      const idxRef = { i: 0 };
      for (; idxRef.i < rest.length; idxRef.i++) {
        const arg = rest[idxRef.i];
        if (!arg) continue;
        if (arg === "--worker" || arg.startsWith("--worker=")) workerName = readFlagValue(arg, rest, idxRef) ?? "lead";
        else if (!arg.startsWith("-") && !taskId) taskId = arg;
      }
      return outcomeToCli(coordinator.claimTask(workerName, taskId));
    }
    if (action === "update") {
      let taskId: string | undefined;
      let status: SwarmTaskStatus | undefined;
      let resultSummary: string | undefined;
      let blockedBy: string[] | undefined;
      const idxRef = { i: 0 };
      for (; idxRef.i < rest.length; idxRef.i++) {
        const arg = rest[idxRef.i];
        if (!arg) continue;
        if (arg === "--status" || arg.startsWith("--status=")) {
          const raw = readFlagValue(arg, rest, idxRef);
          if (raw === "pending" || raw === "blocked" || raw === "in_progress" || raw === "completed" || raw === "cancelled") {
            status = raw;
          }
        } else if (arg === "--summary" || arg.startsWith("--summary=")) {
          resultSummary = readFlagValue(arg, rest, idxRef);
        } else if (arg === "--blocked-by" || arg.startsWith("--blocked-by=")) {
          const raw = readFlagValue(arg, rest, idxRef) ?? "";
          blockedBy = raw.split(",").map(s => s.trim()).filter(Boolean);
        } else if (!arg.startsWith("-") && !taskId) {
          taskId = arg;
        }
      }
      if (!taskId) return { exitCode: 1, stdout: "", stderr: "Usage: alphacode swarm task update <taskId> [options]\n" };
      return outcomeToCli(coordinator.updateTask({ taskId, status, resultSummary, blockedBy }));
    }
    return { exitCode: 1, stdout: "", stderr: "Unknown task action. Use create | list | get | claim | update.\n" };
  }

  if (sub === "message") {
    let to = "";
    let content = "";
    let kind: SwarmMessageKind | undefined;
    let requestId: string | undefined;
    let approved: boolean | undefined;
    const rest = args.slice(1);
    const idxRef = { i: 0 };
    for (; idxRef.i < rest.length; idxRef.i++) {
      const arg = rest[idxRef.i];
      if (!arg) continue;
      if (arg === "--approve") approved = true;
      else if (arg === "--reject") approved = false;
      else if (arg === "--to" || arg.startsWith("--to=")) to = readFlagValue(arg, rest, idxRef) ?? "";
      else if (arg === "--content" || arg.startsWith("--content=")) content = readFlagValue(arg, rest, idxRef) ?? "";
      else if (arg === "--request-id" || arg.startsWith("--request-id=")) requestId = readFlagValue(arg, rest, idxRef);
      else if (arg === "--kind" || arg.startsWith("--kind=")) {
        const raw = readFlagValue(arg, rest, idxRef);
        if (
          raw === "message"
          || raw === "broadcast"
          || raw === "plan_approval_request"
          || raw === "plan_approval_response"
          || raw === "shutdown_request"
          || raw === "shutdown_response"
        ) {
          kind = raw;
        }
      }
    }
    if (!to.trim() || !content.trim()) {
      return { exitCode: 1, stdout: "", stderr: 'Usage: alphacode swarm message --to <worker|*> --content "<text>"\n' };
    }
    return outcomeToCli(coordinator.sendMessage({
      fromActor: "lead",
      toActor: to,
      kind,
      content,
      requestId,
      approved,
    }));
  }

  if (sub === "shutdown") {
    const rest = args.slice(1);
    let target: string | undefined;
    let reason: string | undefined;
    const idxRef = { i: 0 };
    for (; idxRef.i < rest.length; idxRef.i++) {
      const arg = rest[idxRef.i];
      if (!arg) continue;
      if (arg === "--reason" || arg.startsWith("--reason=")) reason = readFlagValue(arg, rest, idxRef);
      else if (!arg.startsWith("-") && !target) target = arg;
    }
    return outcomeToCli(await coordinator.requestShutdown(target, reason));
  }

  if (sub === "kill") {
    const name = args[1]?.trim();
    if (!name) return { exitCode: 1, stdout: "", stderr: "Usage: alphacode swarm kill <worker>\n" };
    return outcomeToCli(await coordinator.killWorker(name));
  }

  if (sub === "merge") {
    const rest = args.slice(1);
    let name: string | undefined;
    let cleanup = false;
    let commitMessage: string | undefined;
    const idxRef = { i: 0 };
    for (; idxRef.i < rest.length; idxRef.i++) {
      const arg = rest[idxRef.i];
      if (!arg) continue;
      if (arg === "--cleanup") cleanup = true;
      else if (arg === "--message" || arg.startsWith("--message=")) commitMessage = readFlagValue(arg, rest, idxRef);
      else if (!arg.startsWith("-") && !name) name = arg;
    }
    if (!name) return { exitCode: 1, stdout: "", stderr: "Usage: alphacode swarm merge <worker> [--cleanup]\n" };
    return outcomeToCli(await coordinator.mergeWorkerWorktree(name, { cleanup, commitMessage }));
  }

  if (sub === "close") {
    const aborted = args.slice(1).includes("--abort");
    return outcomeToCli(await coordinator.closeSwarm(aborted));
  }

  return { exitCode: 1, stdout: "", stderr: `Unknown swarm subcommand "${sub}". Run "alphacode swarm help".\n` };
}

const ALPHACODE_BIN_TOKEN = /^(?:.*[/\\])?alphacode(?:\.exe)?$/i;

function containsSwarmCliInvocation(rawCommand: string): boolean {
  const trimmed = rawCommand.trim();
  if (!trimmed || trimmed.length > 32_768) return false;
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === undefined) continue;
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === "\\" && i + 1 < trimmed.length) {
        current += trimmed[i + 1] ?? "";
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < trimmed.length) {
      current += ch + (trimmed[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\r" || ch === "\n") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      if ((ch === "&" || ch === "|") && trimmed[i + 1] === ch) i++;
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());

  for (const segment of segments) {
    const tokens: string[] = [];
    let token = "";
    let inToken = false;
    let tQuote: "'" | '"' | null = null;
    for (let i = 0; i < segment.length && tokens.length < 2; i++) {
      const ch = segment[i];
      if (ch === undefined) continue;
      if (tQuote === "'") {
        if (ch === "'") tQuote = null;
        else token += ch;
        continue;
      }
      if (tQuote === '"') {
        if (ch === '"') tQuote = null;
        else if (ch === "\\" && i + 1 < segment.length) {
          token += segment[i + 1] ?? "";
          i++;
        } else token += ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (inToken) {
          tokens.push(token);
          token = "";
          inToken = false;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        tQuote = ch;
        inToken = true;
        continue;
      }
      if (ch === "<" || ch === ">") break;
      token += ch;
      inToken = true;
    }
    if (inToken && tokens.length < 2) tokens.push(token);
    const [first, second] = tokens;
    if (first !== undefined && second !== undefined && ALPHACODE_BIN_TOKEN.test(first) && second.toLowerCase() === "swarm") {
      return true;
    }
  }
  return false;
}

/**
 * In-process command interceptor for `alphacode swarm ...` via `run_command`.
 * Matches AlphaCode's CommandInterceptor signature without depending on `@alpha/coding-agent`.
 */
export function createSwarmCommandInterceptor(coordinator: SwarmCoordinator) {
  return async (input: { readonly command: string }) => {
    const argv = parseSwarmCliCommand(input.command);
    if (!argv) {
      if (containsSwarmCliInvocation(input.command)) {
        return {
          status: "exited" as const,
          exitCode: 1,
          stdout: "",
          stderr: "Built-in `alphacode swarm` commands must be invoked directly as a single standalone command without shell operators (`;`, `&&`, `|`, redirections, newlines, or `; exit $LASTEXITCODE`). Call `alphacode swarm ...` directly.\n",
          truncated: false,
          outputIncomplete: false,
          durationMs: 0,
          shell: "builtin",
        };
      }
      return undefined;
    }
    const startedAt = Date.now();
    const res = await executeSwarmCli(argv, coordinator);
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      truncated: false,
      outputIncomplete: false,
      durationMs: Math.max(0, Date.now() - startedAt),
      shell: "builtin",
    };
  };
}
