import { join, resolve } from "node:path";
import type { CommandInterceptor, CommandOutcome } from "@alpha/coding-agent";
import { parseBuiltinCliCommand } from "./builtin-cli-parse";
import type { PersonalScheduleView } from "./personal/contracts";
import type { PersonalScheduler } from "./personal/scheduler";
import { ensureServer } from "./server/lifecycle";
import { createNativeClient } from "./server/http";
import { globalConfigDirectory, readGlobalDefaults } from "./global-config";

export interface RuntimeScheduleOptions {
  readonly scheduler: PersonalScheduler;
  readonly projectId?: string;
  readonly listProjects: () => readonly { readonly id: string; readonly name: string }[];
  readonly resolveProject: (query: string) => string | undefined;
}

export interface ScheduleCliBackend {
  list(): Promise<{
    readonly schedules: readonly PersonalScheduleView[];
    readonly projects: readonly { readonly id: string; readonly name: string }[];
  }>;
  create(input: {
    readonly name: string;
    readonly prompt: string;
    readonly expression: string;
    readonly projectId?: string;
    readonly autoArchiveNoop?: boolean;
    readonly enabled?: boolean;
    readonly sourceSessionId?: string;
    readonly sourceSessionTitle?: string;
  }): Promise<PersonalScheduleView>;
  update(
    id: string,
    patch: {
      readonly name?: string;
      readonly prompt?: string;
      readonly expression?: string;
      readonly projectId?: string | null;
      readonly autoArchiveNoop?: boolean;
      readonly enabled?: boolean;
    },
  ): Promise<PersonalScheduleView | undefined>;
  remove(id: string): Promise<boolean>;
  runNow(id: string): Promise<{
    readonly ok: boolean;
    readonly code?: string;
    readonly taskId?: string;
    readonly schedule?: PersonalScheduleView;
  }>;
  resolveProject(query: string): Promise<string | undefined>;
}

export interface ScheduleCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Strictly tokenizes a pure `alphacode schedule ...` command string without
 * allowing shell chaining, pipes, redirections, subshells, or variable expansion.
 * Returns the subcommand argv (everything after `alphacode schedule`) or undefined
 * if the command is not a pure built-in schedule invocation.
 */
export function parseScheduleCliCommand(rawCommand: string): string[] | undefined {
  return parseBuiltinCliCommand(rawCommand, "schedule");
}

export function isReadOnlyScheduleCommand(rawCommand: string): boolean {
  const args = parseScheduleCliCommand(rawCommand);
  if (!args) return false;
  const sub = args[0];
  return sub === undefined || sub === "list" || sub === "ls" || sub === "--help" || sub === "-h" || sub === "help";
}

const HELP_TEXT = [
  "Usage: alphacode schedule <command> [options]",
  "",
  "Commands:",
  "  list                              List all scheduled tasks",
  "  create [options]                  Create a recurring scheduled task",
  "  update <id> [options]             Update an existing scheduled task",
  "  pause <id>                        Pause a scheduled task",
  "  resume <id>                       Resume a paused scheduled task",
  "  run <id>                          Trigger an immediate background run",
  "  delete <id>                       Delete a scheduled task",
  "",
  "Options for create / update:",
  "  --name <name>                     Task name",
  "  --schedule, --cadence <expr>      Cadence (daily 09:00, weekdays 09:00, every 30m, 5-field cron)",
  "  --prompt <text>                   Task instructions",
  "  --project <id-or-name>            Target registered project",
  "  --personal                        Target personal workspace",
  "  --quiet / --no-quiet              Auto-archive [NOOP] runs quietly (default: --quiet)",
  "  --paused                          Create in paused state (create only)",
  "  --json                            Output raw JSON",
].join("\n");

interface ParsedFlags {
  readonly positionals: string[];
  readonly name?: string;
  readonly schedule?: string;
  readonly prompt?: string;
  readonly project?: string;
  readonly personal: boolean;
  readonly quiet?: boolean;
  readonly paused: boolean;
  readonly json: boolean;
}

function parseFlags(args: readonly string[]): { ok: true; value: ParsedFlags } | { ok: false; error: string } {
  const positionals: string[] = [];
  let name: string | undefined;
  let schedule: string | undefined;
  let prompt: string | undefined;
  let project: string | undefined;
  let personal = false;
  let quiet: boolean | undefined;
  let paused = false;
  let json = false;

  const takeValue = (index: number, flag: string): { value: string; nextIndex: number } | { error: string } => {
    const eq = flag.indexOf("=");
    if (eq !== -1) return { value: flag.slice(eq + 1), nextIndex: index };
    const next = args[index + 1];
    if (next === undefined) return { error: `Option ${flag} requires a value.` };
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--personal") { personal = true; continue; }
    if (arg === "--quiet") { quiet = true; continue; }
    if (arg === "--no-quiet") { quiet = false; continue; }
    if (arg === "--paused") { paused = true; continue; }
    if (arg === "--json") { json = true; continue; }

    if (arg === "--name" || arg.startsWith("--name=")) {
      const res = takeValue(i, arg);
      if ("error" in res) return { ok: false, error: res.error };
      name = res.value; i = res.nextIndex; continue;
    }
    if (arg === "--schedule" || arg.startsWith("--schedule=") || arg === "--cadence" || arg.startsWith("--cadence=") || arg === "--expression" || arg.startsWith("--expression=")) {
      const res = takeValue(i, arg);
      if ("error" in res) return { ok: false, error: res.error };
      schedule = res.value; i = res.nextIndex; continue;
    }
    if (arg === "--prompt" || arg.startsWith("--prompt=")) {
      const res = takeValue(i, arg);
      if ("error" in res) return { ok: false, error: res.error };
      prompt = res.value; i = res.nextIndex; continue;
    }
    if (arg === "--project" || arg.startsWith("--project=")) {
      const res = takeValue(i, arg);
      if ("error" in res) return { ok: false, error: res.error };
      project = res.value; i = res.nextIndex; continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown option: ${arg}` };
    }
    positionals.push(arg);
  }

  return {
    ok: true,
    value: { positionals, name, schedule, prompt, project, personal, quiet, paused, json },
  };
}

function formatScheduleLine(item: PersonalScheduleView): string {
  const status = item.running ? "running" : !item.valid ? "invalid" : item.enabled ? "active" : "paused";
  const scope = item.projectName ?? "personal";
  const next = item.nextRunAt ? ` | next: ${item.nextRunAt}` : "";
  return `[${item.id}] ${item.name} (${item.expression}) [${status}] scope=${scope}${next}`;
}

export async function executeScheduleCli(
  args: readonly string[],
  backend: ScheduleCliBackend,
  context?: {
    readonly defaultProjectId?: string;
    readonly sourceSessionId?: string;
    readonly sourceSessionTitle?: string;
  },
): Promise<ScheduleCliResult> {
  const subcommand = args[0];
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    return { exitCode: 0, stdout: `${HELP_TEXT}\n`, stderr: "" };
  }

  const parsed = parseFlags(args.slice(1));
  if (!parsed.ok) {
    return { exitCode: 1, stdout: "", stderr: `${parsed.error}\n` };
  }
  const flags = parsed.value;

  try {
    if (subcommand === "list" || subcommand === "ls") {
      const { schedules } = await backend.list();
      if (flags.json) {
        return { exitCode: 0, stdout: `${JSON.stringify({ schedules }, null, 2)}\n`, stderr: "" };
      }
      if (schedules.length === 0) {
        return { exitCode: 0, stdout: "No scheduled tasks configured.\n", stderr: "" };
      }
      return {
        exitCode: 0,
        stdout: `${schedules.map(formatScheduleLine).join("\n")}\n`,
        stderr: "",
      };
    }

    if (subcommand === "create") {
      const name = flags.name?.trim();
      const expression = flags.schedule?.trim();
      const prompt = flags.prompt?.trim();
      if (!name || !expression || !prompt) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "create requires --name, --schedule, and --prompt.\n",
        };
      }
      let projectId: string | undefined;
      if (flags.personal) {
        projectId = undefined;
      } else if (flags.project !== undefined) {
        const trimmed = flags.project.trim();
        if (!trimmed || trimmed.toLowerCase() === "personal") {
          projectId = undefined;
        } else {
          const matched = await backend.resolveProject(trimmed);
          if (!matched) {
            const { projects } = await backend.list();
            const available = projects.map(p => `${p.name} (${p.id})`).join(", ") || "none";
            return {
              exitCode: 1,
              stdout: "",
              stderr: `Project "${trimmed}" not found. Registered projects: ${available}. Use --personal for personal workspace.\n`,
            };
          }
          projectId = matched;
        }
      } else {
        projectId = context?.defaultProjectId;
      }

      const created = await backend.create({
        name,
        prompt,
        expression,
        projectId,
        autoArchiveNoop: flags.quiet ?? true,
        enabled: !flags.paused,
        sourceSessionId: context?.sourceSessionId,
        sourceSessionTitle: context?.sourceSessionTitle,
      });
      if (flags.json) {
        return { exitCode: 0, stdout: `${JSON.stringify({ schedule: created }, null, 2)}\n`, stderr: "" };
      }
      return {
        exitCode: 0,
        stdout: `Created schedule: ${formatScheduleLine(created)}\n`,
        stderr: "",
      };
    }

    if (subcommand === "update") {
      const id = flags.positionals[0]?.trim();
      if (!id) return { exitCode: 1, stdout: "", stderr: "update requires <schedule-id>.\n" };
      let projectPatch: string | null | undefined;
      if (flags.personal) {
        projectPatch = null;
      } else if (flags.project !== undefined) {
        const trimmed = flags.project.trim();
        if (!trimmed || trimmed.toLowerCase() === "personal") {
          projectPatch = null;
        } else {
          const matched = await backend.resolveProject(trimmed);
          if (!matched) {
            return { exitCode: 1, stdout: "", stderr: `Project "${trimmed}" not found.\n` };
          }
          projectPatch = matched;
        }
      }
      const updated = await backend.update(id, {
        ...(flags.name !== undefined ? { name: flags.name.trim() } : {}),
        ...(flags.schedule !== undefined ? { expression: flags.schedule.trim() } : {}),
        ...(flags.prompt !== undefined ? { prompt: flags.prompt.trim() } : {}),
        ...(projectPatch !== undefined ? { projectId: projectPatch } : {}),
        ...(flags.quiet !== undefined ? { autoArchiveNoop: flags.quiet } : {}),
      });
      if (!updated) return { exitCode: 1, stdout: "", stderr: `Schedule "${id}" not found.\n` };
      if (flags.json) {
        return { exitCode: 0, stdout: `${JSON.stringify({ schedule: updated }, null, 2)}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: `Updated schedule: ${formatScheduleLine(updated)}\n`, stderr: "" };
    }

    if (subcommand === "pause" || subcommand === "resume") {
      const id = flags.positionals[0]?.trim();
      if (!id) return { exitCode: 1, stdout: "", stderr: `${subcommand} requires <schedule-id>.\n` };
      const updated = await backend.update(id, { enabled: subcommand === "resume" });
      if (!updated) return { exitCode: 1, stdout: "", stderr: `Schedule "${id}" not found.\n` };
      if (flags.json) {
        return { exitCode: 0, stdout: `${JSON.stringify({ schedule: updated }, null, 2)}\n`, stderr: "" };
      }
      return {
        exitCode: 0,
        stdout: `${subcommand === "resume" ? "Resumed" : "Paused"} schedule: ${formatScheduleLine(updated)}\n`,
        stderr: "",
      };
    }

    if (subcommand === "run") {
      const id = flags.positionals[0]?.trim();
      if (!id) return { exitCode: 1, stdout: "", stderr: "run requires <schedule-id>.\n" };
      const result = await backend.runNow(id);
      if (!result.ok) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Failed to start schedule "${id}": ${result.code ?? "SCHEDULE_DISPATCH_FAILED"}.\n`,
        };
      }
      if (flags.json) {
        return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: "" };
      }
      const label = result.schedule ? formatScheduleLine(result.schedule) : id;
      return { exitCode: 0, stdout: `Started schedule run: ${label}\n`, stderr: "" };
    }

    if (subcommand === "delete" || subcommand === "rm" || subcommand === "remove") {
      const id = flags.positionals[0]?.trim();
      if (!id) return { exitCode: 1, stdout: "", stderr: "delete requires <schedule-id>.\n" };
      const removed = await backend.remove(id);
      if (!removed) return { exitCode: 1, stdout: "", stderr: `Schedule "${id}" not found.\n` };
      if (flags.json) {
        return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, id }, null, 2)}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: `Deleted schedule: ${id}\n`, stderr: "" };
    }

    return {
      exitCode: 1,
      stdout: "",
      stderr: `Unknown schedule subcommand "${subcommand}". Run "alphacode schedule --help" for usage.\n`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, stdout: "", stderr: `${message}\n` };
  }
}

export function createRuntimeScheduleCommandInterceptor(options: {
  readonly schedules: RuntimeScheduleOptions;
  readonly sessionId: string;
  readonly getSessionTitle: () => string | undefined;
}): CommandInterceptor {
  const backend: ScheduleCliBackend = {
    async list() {
      return {
        schedules: options.schedules.scheduler.listViews(),
        projects: options.schedules.listProjects(),
      };
    },
    async create(input) {
      return options.schedules.scheduler.create(input);
    },
    async update(id, patch) {
      return options.schedules.scheduler.update(id, patch);
    },
    async remove(id) {
      return options.schedules.scheduler.remove(id);
    },
    async runNow(id) {
      const result = await options.schedules.scheduler.runNow(id);
      return {
        ok: result.ok,
        ...(result.code ? { code: result.code } : {}),
        ...(result.task ? { taskId: result.task.id } : {}),
        ...(result.schedule ? { schedule: result.schedule } : {}),
      };
    },
    async resolveProject(query) {
      return options.schedules.resolveProject(query);
    },
  };

  return async (input, cmdOptions): Promise<CommandOutcome | undefined> => {
    const argv = parseScheduleCliCommand(input.command);
    if (!argv) return undefined;
    if (cmdOptions.signal?.aborted) {
      return { status: "not_started", code: "COMMAND_CANCELLED" };
    }
    const res = await executeScheduleCli(argv, backend, {
      defaultProjectId: options.schedules.projectId,
      sourceSessionId: options.sessionId,
      sourceSessionTitle: options.getSessionTitle()?.trim() || undefined,
    });
    if (res.stdout) {
      cmdOptions.captureOutput?.("stdout", res.stdout);
      cmdOptions.onOutput?.("stdout", res.stdout);
    }
    if (res.stderr) {
      cmdOptions.captureOutput?.("stderr", res.stderr);
      cmdOptions.onOutput?.("stderr", res.stderr);
    }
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

/**
 * Standalone CLI runner used by `alphacode schedule ...` from a terminal.
 * Discovers or starts the local AlphaCode server and calls `/api/personal/schedules`.
 */
export async function runScheduleCli(
  args: readonly string[],
  options?: { readonly databasePath?: string; readonly configDirectory?: string; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string },
): Promise<ScheduleCliResult> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    return { exitCode: 0, stdout: `${HELP_TEXT}\n`, stderr: "" };
  }
  const configDir = options?.configDirectory ?? globalConfigDirectory(options?.env, options?.cwd);
  const defaults = await readGlobalDefaults(configDir).catch(() => ({ databasePath: undefined }));
  const databasePath = options?.databasePath
    ?? (defaults.databasePath ? resolve(configDir, defaults.databasePath) : join(configDir, "sessions.db"));
  const descriptor = await ensureServer(databasePath);
  const client = createNativeClient(descriptor);

  const backend: ScheduleCliBackend = {
    async list() {
      return client.request<{
        schedules: PersonalScheduleView[];
        projects: { id: string; name: string }[];
      }>("/api/personal/schedules", undefined, AbortSignal.timeout(15000));
    },
    async create(input) {
      const res = await client.request<{ schedule: PersonalScheduleView }>(
        "/api/personal/schedules",
        input,
        AbortSignal.timeout(15000),
      );
      return res.schedule;
    },
    async update(id, patch) {
      try {
        const res = await client.request<{ schedule: PersonalScheduleView }>(
          `/api/personal/schedules/${encodeURIComponent(id)}`,
          patch,
          AbortSignal.timeout(15000),
          "PATCH",
        );
        return res.schedule;
      } catch (error) {
        if (error instanceof Error && error.message === "SCHEDULE_NOT_FOUND") return undefined;
        throw error;
      }
    },
    async remove(id) {
      try {
        await client.request<{ ok: true }>(
          `/api/personal/schedules/${encodeURIComponent(id)}`,
          undefined,
          AbortSignal.timeout(15000),
          "DELETE",
        );
        return true;
      } catch (error) {
        if (error instanceof Error && error.message === "SCHEDULE_NOT_FOUND") return false;
        throw error;
      }
    },
    async runNow(id) {
      try {
        const res = await client.request<{
          ok: true;
          task?: { id: string };
          schedule?: PersonalScheduleView;
        }>(
          `/api/personal/schedules/${encodeURIComponent(id)}/run`,
          {},
          AbortSignal.timeout(15000),
        );
        return {
          ok: true,
          ...(res.task?.id ? { taskId: res.task.id } : {}),
          ...(res.schedule ? { schedule: res.schedule } : {}),
        };
      } catch (error) {
        return { ok: false, code: error instanceof Error ? error.message : "SCHEDULE_DISPATCH_FAILED" };
      }
    },
    async resolveProject(query) {
      const { projects } = await backend.list();
      const exact = projects.find(p => p.id === query);
      if (exact) return exact.id;
      const lower = query.trim().toLowerCase();
      return projects.find(p => p.name.toLowerCase() === lower)?.id;
    },
  };

  return executeScheduleCli(args, backend);
}
