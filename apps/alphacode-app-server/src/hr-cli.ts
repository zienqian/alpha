import type { TeamAutonomyConfig, TeamEmployeeRecord, TeamToolPolicy } from "./teams/contracts";
import type { VirtualCliResult } from "./virtual-cli-agent";

export interface HrCliContext {
  readonly workspaceRoot?: string;
  readonly searchSkills: (query: string, workspaceRoot?: string) => Promise<unknown>;
  readonly hireOrRecallEmployee: (input: {
    readonly name: string;
    readonly role: string;
    readonly bio: string;
    readonly skillQuery?: string;
    readonly toolPolicy: TeamToolPolicy;
  }, workspaceRoot?: string) => Promise<{
    readonly employee: TeamEmployeeRecord;
    readonly recalled: boolean;
    readonly equippedSkills: readonly string[];
  }>;
  readonly equipSkill: (employeeId: string, input: {
    readonly name?: string;
    readonly url?: string;
    readonly fromEmployeeId?: string;
  }) => Promise<unknown>;
  readonly shareSkill: (fromEmployeeId: string, toEmployeeId: string, skillName: string) => unknown;
  readonly distillSkill: (employeeId: string, input: {
    readonly name: string;
    readonly description: string;
    readonly body: string;
  }) => unknown;
  readonly archiveEmployee: (query: string) => { ok: true; archived: { id: string; name: string; role: string } } | { ok: false; error: string };
  readonly archiveIdleEmployees: (idleDays: number) => readonly TeamEmployeeRecord[];
  readonly updateCulture: (note: string) => void;
  readonly updateAutonomy: (patch: {
    readonly enabled?: boolean;
    readonly dailyMaxProposals?: number;
    readonly quietHoursOnly?: boolean;
    readonly projectIds?: readonly string[];
  }) => TeamAutonomyConfig;
  readonly runPatrol: (input: { readonly projectId?: string; readonly preferIdea: boolean }) => Promise<unknown>;
}

function takeVal(args: readonly string[], index: number, flag: string): { value: string; nextIndex: number } | { error: string } {
  const eq = flag.indexOf("=");
  if (eq !== -1) return { value: flag.slice(eq + 1), nextIndex: index };
  const next = args[index + 1];
  if (next === undefined) return { error: `Option ${flag} requires a value.` };
  return { value: next, nextIndex: index + 1 };
}

function parseBoolFlag(raw: string): boolean | undefined {
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "1" || lower === "yes" || lower === "on") return true;
  if (lower === "false" || lower === "0" || lower === "no" || lower === "off") return false;
  return undefined;
}

export async function executeHrCli(args: readonly string[], ctx: HrCliContext): Promise<VirtualCliResult> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    return {
      exitCode: 0,
      stdout: [
        "Usage: alphacode hr <subcommand> [options]",
        "  search-skills <query>",
        "  hire --name <n> --role <r> [--bio <b>] [--skill-query <q>] [--policy readonly_doc|coding_worktree|qa_verify]",
        "  equip-skill <employeeId> [--name <n>] [--url <u>] [--from <id>]",
        "  share-skill --from <id> --to <id> --skill <name>",
        "  distill-skill <employeeId> --name <n> --description <d> --body <b>",
        "  archive <employeeId-or-name>",
        "  archive-idle [--days 14]",
        "  update-culture --note <principle>",
        "  autonomy [--enabled true|false] [--daily-max N] [--quiet-only true|false] [--projects a,b | --all-projects]",
        "  patrol [--project <id>] [--prefer-idea]",
      ].join("\n") + "\n",
      stderr: "",
    };
  }

  const rest = args.slice(1);

  if (sub === "search-skills" || sub === "search_skills") {
    const query = rest.filter(a => !a.startsWith("-")).join(" ").trim();
    if (!query) return { exitCode: 1, stdout: "", stderr: "search-skills requires <query>.\n" };
    const matches = await ctx.searchSkills(query.slice(0, 200), ctx.workspaceRoot);
    return { exitCode: 0, stdout: `${JSON.stringify(matches)}\n`, stderr: "" };
  }

  if (sub === "hire" || sub === "hire-or-recall" || sub === "hire_or_recall_employee") {
    let name: string | undefined;
    let role: string | undefined;
    let bio = "";
    let skillQuery: string | undefined;
    let toolPolicy: TeamToolPolicy = "readonly_doc";
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--name" || arg.startsWith("--name=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        name = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--role" || arg.startsWith("--role=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        role = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--bio" || arg.startsWith("--bio=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        bio = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--skill-query" || arg.startsWith("--skill-query=") || arg === "--skills" || arg.startsWith("--skills=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        skillQuery = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--policy" || arg.startsWith("--policy=") || arg === "--tool-policy" || arg.startsWith("--tool-policy=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        if (res.value === "readonly_doc" || res.value === "coding_worktree" || res.value === "qa_verify") {
          toolPolicy = res.value;
        }
        i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
    }
    if (!name?.trim() || !role?.trim()) {
      return { exitCode: 1, stdout: "", stderr: "hire requires --name and --role.\n" };
    }
    const res = await ctx.hireOrRecallEmployee({
      name: name.trim().slice(0, 40),
      role: role.trim().slice(0, 40),
      bio: bio.trim().slice(0, 400),
      ...(skillQuery?.trim() ? { skillQuery: skillQuery.trim().slice(0, 200) } : {}),
      toolPolicy,
    }, ctx.workspaceRoot);
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({
        employeeId: res.employee.id,
        name: res.employee.name,
        role: res.employee.role,
        recalled: res.recalled,
        equippedSkills: res.equippedSkills,
      })}\n`,
      stderr: "",
    };
  }

  if (sub === "equip-skill" || sub === "equip_skill") {
    let employeeId: string | undefined;
    let name: string | undefined;
    let url: string | undefined;
    let fromEmployeeId: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--employee" || arg.startsWith("--employee=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        employeeId = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--name" || arg.startsWith("--name=") || arg === "--skill" || arg.startsWith("--skill=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        name = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--url" || arg.startsWith("--url=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        url = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--from" || arg.startsWith("--from=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        fromEmployeeId = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      if (!employeeId) employeeId = arg;
    }
    if (!employeeId?.trim()) return { exitCode: 1, stdout: "", stderr: "equip-skill requires <employeeId>.\n" };
    const res = await ctx.equipSkill(employeeId.trim().slice(0, 64), {
      ...(name?.trim() ? { name: name.trim().slice(0, 80) } : {}),
      ...(url?.trim() ? { url: url.trim().slice(0, 500) } : {}),
      ...(fromEmployeeId?.trim() ? { fromEmployeeId: fromEmployeeId.trim().slice(0, 64) } : {}),
    });
    return { exitCode: 0, stdout: `${JSON.stringify(res)}\n`, stderr: "" };
  }

  if (sub === "share-skill" || sub === "share_skill") {
    let fromId: string | undefined;
    let toId: string | undefined;
    let skillName: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--from" || arg.startsWith("--from=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        fromId = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--to" || arg.startsWith("--to=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        toId = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--skill" || arg.startsWith("--skill=") || arg === "--name" || arg.startsWith("--name=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        skillName = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
    }
    if (!fromId?.trim() || !toId?.trim() || !skillName?.trim()) {
      return { exitCode: 1, stdout: "", stderr: "share-skill requires --from, --to, and --skill.\n" };
    }
    const res = ctx.shareSkill(fromId.trim().slice(0, 64), toId.trim().slice(0, 64), skillName.trim().slice(0, 80));
    return { exitCode: 0, stdout: `${JSON.stringify(res)}\n`, stderr: "" };
  }

  if (sub === "distill-skill" || sub === "distill_skill") {
    let employeeId: string | undefined;
    let name: string | undefined;
    let description: string | undefined;
    let body: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--employee" || arg.startsWith("--employee=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        employeeId = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--name" || arg.startsWith("--name=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        name = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--description" || arg.startsWith("--description=") || arg === "--desc" || arg.startsWith("--desc=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        description = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--body" || arg.startsWith("--body=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        body = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      if (!employeeId) employeeId = arg;
    }
    if (!employeeId?.trim() || !name?.trim() || !description?.trim() || !body?.trim()) {
      return { exitCode: 1, stdout: "", stderr: "distill-skill requires <employeeId>, --name, --description, and --body.\n" };
    }
    const res = ctx.distillSkill(employeeId.trim().slice(0, 64), {
      name: name.trim().slice(0, 80),
      description: description.trim().slice(0, 300),
      body: body.trim().slice(0, 8000),
    });
    return { exitCode: 0, stdout: `${JSON.stringify(res)}\n`, stderr: "" };
  }

  if (sub === "archive" || sub === "archive-employee" || sub === "archive_employee") {
    let query: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--employee" || arg.startsWith("--employee=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        query = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      if (!query) query = arg;
    }
    if (!query?.trim()) return { exitCode: 1, stdout: "", stderr: "archive requires <employeeId-or-name>.\n" };
    const outcome = ctx.archiveEmployee(query.trim().slice(0, 64));
    if (!outcome.ok) return { exitCode: 0, stdout: `${outcome.error}\n`, stderr: "" };
    return { exitCode: 0, stdout: `${JSON.stringify(outcome)}\n`, stderr: "" };
  }

  if (sub === "archive-idle" || sub === "archive_idle_employees") {
    let days = 14;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--days" || arg.startsWith("--days=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        const n = Number(res.value);
        if (Number.isFinite(n) && n >= 0) days = n;
        i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
    }
    const archived = ctx.archiveIdleEmployees(days);
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ archived: archived.map(e => ({ id: e.id, name: e.name, role: e.role })) })}\n`,
      stderr: "",
    };
  }

  if (sub === "update-culture" || sub === "update_culture") {
    let note: string | undefined;
    const positionals: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--note" || arg.startsWith("--note=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        note = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      positionals.push(arg);
    }
    const text = (note ?? positionals.join(" ")).trim().slice(0, 300);
    if (!text) return { exitCode: 1, stdout: "", stderr: "update-culture requires --note.\n" };
    ctx.updateCulture(text);
    return { exitCode: 0, stdout: "已写入 culture.md。\n", stderr: "" };
  }

  if (sub === "autonomy" || sub === "configure-autonomy" || sub === "configure_autonomy") {
    let enabled: boolean | undefined;
    let dailyMaxProposals: number | undefined;
    let quietHoursOnly: boolean | undefined;
    let projectIds: string[] | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--all-projects") { projectIds = []; continue; }
      if (arg === "--enabled" || arg.startsWith("--enabled=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        enabled = parseBoolFlag(res.value); i = res.nextIndex; continue;
      }
      if (arg === "--daily-max" || arg.startsWith("--daily-max=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        const n = Number(res.value);
        if (Number.isFinite(n)) dailyMaxProposals = n;
        i = res.nextIndex; continue;
      }
      if (arg === "--quiet-only" || arg.startsWith("--quiet-only=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        quietHoursOnly = parseBoolFlag(res.value); i = res.nextIndex; continue;
      }
      if (arg === "--projects" || arg.startsWith("--projects=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        projectIds = res.value.split(",").map(s => s.trim()).filter(Boolean);
        i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
    }
    const updated = ctx.updateAutonomy({
      ...(enabled !== undefined ? { enabled } : {}),
      ...(dailyMaxProposals !== undefined ? { dailyMaxProposals } : {}),
      ...(quietHoursOnly !== undefined ? { quietHoursOnly } : {}),
      ...(projectIds !== undefined ? { projectIds } : {}),
    });
    return { exitCode: 0, stdout: `${JSON.stringify(updated)}\n`, stderr: "" };
  }

  if (sub === "patrol" || sub === "trigger-patrol" || sub === "trigger_patrol") {
    let projectId: string | undefined;
    let preferIdea = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--prefer-idea") { preferIdea = true; continue; }
      if (arg === "--project" || arg.startsWith("--project=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        projectId = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
    }
    const result = await ctx.runPatrol({
      ...(projectId?.trim() ? { projectId: projectId.trim().slice(0, 160) } : {}),
      preferIdea,
    });
    return { exitCode: 0, stdout: `${JSON.stringify(result)}\n`, stderr: "" };
  }

  return { exitCode: 1, stdout: "", stderr: `Unknown hr subcommand "${sub}". Run "alphacode hr --help".\n` };
}
