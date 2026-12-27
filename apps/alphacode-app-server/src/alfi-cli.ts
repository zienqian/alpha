import type { PersonalPendingConfirm, PersonalTaskKind, PersonalTaskPriority, PersonalTaskRecord } from "./personal/contracts";
import type { TeamAutonomyConfig, TeamChannelMode } from "./teams/contracts";
import type { VirtualCliResult } from "./virtual-cli-agent";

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

export interface AlfiTaskCliContext {
  readonly listProjects: () => { projects: Array<{ projectId: string; name: string; workspaceRoot: string }>; personalWorkspace?: string };
  readonly hasRegisteredProject: (query: string) => boolean;
  readonly dispatchTask: (input: { title: string; goal: string; kind?: PersonalTaskKind; priority?: PersonalTaskPriority; projectId?: string; routeToTaskId?: string; forceNew?: boolean }) => Promise<PersonalTaskRecord>;
  readonly routeToTask?: (taskId: string, instruction: string) => Promise<{
    ok: boolean;
    mode: "batched_queued" | "batched_running" | "resumed" | "rejected";
    task?: PersonalTaskRecord;
    pendingInputCount?: number;
    reason?: string;
  }>;
  readonly listTasks: () => Array<{ id: string; title: string; kind: string; status: string; outputRef?: string; resultSummary?: string }>;
  readonly steerTask: (taskId: string, instruction: string) => Promise<unknown>;
  readonly cancelTask: (taskId: string) => Promise<unknown>;
  readonly recallObject: (id: string, options?: { section?: "summary" | "messages" | "output"; offset?: number; limit?: number }) => unknown | Promise<unknown>;
  readonly listPendingConfirms: () => readonly PersonalPendingConfirm[];
  readonly resolvePendingConfirm: (taskId: string, choice: string, confirmId?: string) => Promise<unknown>;
}

export async function executeAlfiTaskCli(args: readonly string[], ctx: AlfiTaskCliContext): Promise<VirtualCliResult> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    return {
      exitCode: 0,
      stdout: [
        "Usage: alphacode task <projects|dispatch|send|list|recall|steer|cancel|confirm-list|confirm> [options]",
      ].join("\n") + "\n",
      stderr: "",
    };
  }

  const rest = args.slice(1);

  if (sub === "projects") {
    return { exitCode: 0, stdout: `${JSON.stringify(ctx.listProjects())}\n`, stderr: "" };
  }

  if (sub === "list" || sub === "ls") {
    return { exitCode: 0, stdout: `${JSON.stringify({ tasks: ctx.listTasks() })}\n`, stderr: "" };
  }

  if (sub === "recall") {
    let id: string | undefined;
    let section: "summary" | "messages" | "output" | undefined;
    let offset: number | undefined;
    let limit: number | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--section" || arg.startsWith("--section=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        if (res.value !== "summary" && res.value !== "messages" && res.value !== "output") {
          return { exitCode: 1, stdout: "", stderr: `Invalid --section "${res.value}". Use summary, messages, or output.\n` };
        }
        section = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--offset" || arg.startsWith("--offset=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        const parsed = Number(res.value);
        if (!Number.isFinite(parsed) || parsed < 0) return { exitCode: 1, stdout: "", stderr: `Invalid --offset "${res.value}".\n` };
        offset = Math.trunc(parsed); i = res.nextIndex; continue;
      }
      if (arg === "--limit" || arg.startsWith("--limit=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        const parsed = Number(res.value);
        if (!Number.isFinite(parsed) || parsed <= 0) return { exitCode: 1, stdout: "", stderr: `Invalid --limit "${res.value}".\n` };
        limit = Math.trunc(parsed); i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      if (!id) id = arg.trim();
    }
    if (!id) return { exitCode: 1, stdout: "", stderr: "recall requires <taskId>.\n" };
    const result = await ctx.recallObject(id.slice(0, 100), {
      ...(section ? { section } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return { exitCode: 0, stdout: `${JSON.stringify(result)}\n`, stderr: "" };
  }

  if (sub === "dispatch") {
    let title: string | undefined;
    let goal: string | undefined;
    let kind: PersonalTaskKind | undefined;
    let priority: PersonalTaskPriority | undefined;
    let projectId: string | undefined;
    let routeToTaskId: string | undefined;
    let forceNew = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--title" || arg.startsWith("--title=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        title = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--goal" || arg.startsWith("--goal=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        goal = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--kind" || arg.startsWith("--kind=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        if (res.value === "worker") {
          kind = "coding"; i = res.nextIndex; continue;
        }
        if (res.value !== "personal_doc" && res.value !== "research" && res.value !== "coding") {
          return { exitCode: 1, stdout: "", stderr: `Invalid --kind "${res.value}". Use coding, research, personal_doc, or omit --kind.\n` };
        }
        kind = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--project" || arg.startsWith("--project=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        projectId = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--priority" || arg.startsWith("--priority=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        if (res.value !== "urgent" && res.value !== "normal" && res.value !== "background") {
          return { exitCode: 1, stdout: "", stderr: `Invalid --priority "${res.value}". Use urgent, normal, or background.\n` };
        }
        priority = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--task" || arg.startsWith("--task=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        routeToTaskId = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--force-new" || arg === "--new") {
        forceNew = true; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
    }
    if (routeToTaskId?.trim()) {
      if (!goal?.trim()) {
        return { exitCode: 1, stdout: "", stderr: "dispatch --task requires --goal.\n" };
      }
      if (ctx.routeToTask) {
        const routed = await ctx.routeToTask(routeToTaskId.trim().slice(0, 100), goal.trim().slice(0, 8000));
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({
            ok: routed.ok,
            mode: routed.mode,
            ...(routed.task ? {
              taskId: routed.task.id,
              title: routed.task.title,
              isolationMode: routed.task.isolationMode,
              status: routed.task.status,
            } : {}),
            ...(routed.pendingInputCount !== undefined ? { pendingInputCount: routed.pendingInputCount } : {}),
            ...(routed.reason ? { error: routed.reason } : {}),
          })}\n`,
          stderr: "",
        };
      }
    }
    if (!title?.trim() || !goal?.trim()) {
      return { exitCode: 1, stdout: "", stderr: "dispatch requires --title and --goal.\n" };
    }
    const requestedProject = projectId?.trim().slice(0, 240);
    if (requestedProject && !ctx.hasRegisteredProject(requestedProject)) {
      const available = ctx.listProjects().projects.map(p => ({ projectId: p.projectId, name: p.name }));
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({
          ok: false,
          error: "PROJECT_NOT_FOUND",
          message: `未找到名为或 ID 为「${requestedProject}」的项目，请从以下已登记项目中选择准确 projectId，或省略 --project 使用个人工作区。`,
          projects: available,
        })}\n`,
        stderr: "",
      };
    }
    const existingActiveIds = new Set(
      ctx.listTasks()
        .filter(t => t.status === "queued" || t.status === "running" || t.status === "waiting_confirm")
        .map(t => t.id),
    );
    const task = await ctx.dispatchTask({
      title: title.trim().slice(0, 120),
      goal: goal.trim().slice(0, 8000),
      ...(kind ? { kind } : {}),
      ...(priority ? { priority } : {}),
      ...(requestedProject ? { projectId: requestedProject } : {}),
      ...(routeToTaskId?.trim() ? { routeToTaskId: routeToTaskId.trim().slice(0, 100) } : {}),
      ...(forceNew ? { forceNew: true } : {}),
    });
    const deduplicated = !routeToTaskId?.trim() && existingActiveIds.has(task.id);
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({
        ok: true,
        taskId: task.id,
        title: task.title,
        isolationMode: task.isolationMode,
        status: task.status,
        ...(deduplicated ? {
          deduplicated: true,
          note: "已自动并入同项目同主题的进行中后台会话；如确实需要另起一个并行任务，请传 --force-new。",
        } : {}),
      })}\n`,
      stderr: "",
    };
  }

  if (sub === "send" || sub === "continue") {
    let taskId: string | undefined;
    let instruction: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (
        arg === "--goal" || arg.startsWith("--goal=")
        || arg === "--instruction" || arg.startsWith("--instruction=")
        || arg === "--text" || arg.startsWith("--text=")
      ) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        instruction = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--task" || arg.startsWith("--task=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        taskId = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      if (!taskId) taskId = arg;
      else if (!instruction) instruction = arg;
    }
    if (!taskId?.trim() || !instruction?.trim()) {
      return { exitCode: 1, stdout: "", stderr: "send requires <taskId> and --goal.\n" };
    }
    if (!ctx.routeToTask) {
      return { exitCode: 1, stdout: "", stderr: "Task session routing is unavailable.\n" };
    }
    const routed = await ctx.routeToTask(taskId.trim().slice(0, 100), instruction.trim().slice(0, 8000));
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({
        ok: routed.ok,
        mode: routed.mode,
        ...(routed.task ? {
          taskId: routed.task.id,
          title: routed.task.title,
          isolationMode: routed.task.isolationMode,
          status: routed.task.status,
        } : {}),
        ...(routed.pendingInputCount !== undefined ? { pendingInputCount: routed.pendingInputCount } : {}),
        ...(routed.reason ? { error: routed.reason } : {}),
      })}\n`,
      stderr: "",
    };
  }

  if (sub === "steer") {
    let taskId: string | undefined;
    let instruction: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--instruction" || arg.startsWith("--instruction=") || arg === "--text" || arg.startsWith("--text=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        instruction = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      if (!taskId) taskId = arg;
      else if (!instruction) instruction = arg;
    }
    if (!taskId?.trim() || !instruction?.trim()) {
      return { exitCode: 1, stdout: "", stderr: "steer requires <taskId> and --instruction.\n" };
    }
    return { exitCode: 0, stdout: `${JSON.stringify(await ctx.steerTask(taskId.trim().slice(0, 100), instruction.trim().slice(0, 4000)))}\n`, stderr: "" };
  }

  if (sub === "cancel") {
    const taskId = rest.find(a => !a.startsWith("-"))?.trim();
    if (!taskId) return { exitCode: 1, stdout: "", stderr: "cancel requires <taskId>.\n" };
    return { exitCode: 0, stdout: `${JSON.stringify(await ctx.cancelTask(taskId.slice(0, 100)))}\n`, stderr: "" };
  }

  if (sub === "confirm-list" || sub === "pending") {
    return { exitCode: 0, stdout: `${JSON.stringify({ pending: ctx.listPendingConfirms() })}\n`, stderr: "" };
  }

  if (sub === "confirm" || sub === "resolve") {
    let taskId: string | undefined;
    let choice: string | undefined;
    let confirmId: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--task" || arg.startsWith("--task=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        taskId = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--choice" || arg.startsWith("--choice=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        choice = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--confirm-id" || arg.startsWith("--confirm-id=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        confirmId = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      if (!taskId) taskId = arg;
      else if (!choice) choice = arg;
    }
    if (!taskId?.trim() || !choice?.trim()) {
      return { exitCode: 1, stdout: "", stderr: "confirm requires <taskId> and --choice.\n" };
    }
    const outcome = await ctx.resolvePendingConfirm(
      taskId.trim().slice(0, 120),
      choice.trim().slice(0, 64),
      confirmId?.trim().slice(0, 120),
    );
    return { exitCode: 0, stdout: `${JSON.stringify(outcome)}\n`, stderr: "" };
  }

  return { exitCode: 1, stdout: "", stderr: `Unknown task subcommand "${sub}". Run "alphacode task --help".\n` };
}

export interface AlfiConnectorCliContext {
  readonly listConnectors: () => Promise<unknown>;
  readonly callConnector: (connectorId: string, operation: string, params: Record<string, unknown>) => Promise<string>;
}

export async function executeAlfiConnectorCli(args: readonly string[], ctx: AlfiConnectorCliContext): Promise<VirtualCliResult> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    return {
      exitCode: 0,
      stdout: "Usage: alphacode connector <list|call> ...\n",
      stderr: "",
    };
  }

  const rest = args.slice(1);
  if (sub === "list" || sub === "ls") {
    return { exitCode: 0, stdout: `${JSON.stringify(await ctx.listConnectors())}\n`, stderr: "" };
  }

  if (sub === "call" || sub === "use") {
    let connectorId: string | undefined;
    let operation: string | undefined;
    let rawParams: string | undefined;
    const positionals: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--connector" || arg.startsWith("--connector=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        connectorId = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--op" || arg.startsWith("--op=") || arg === "--operation" || arg.startsWith("--operation=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        operation = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--params" || arg.startsWith("--params=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        rawParams = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      positionals.push(arg);
    }
    connectorId = (connectorId ?? positionals[0])?.trim();
    operation = (operation ?? positionals[connectorId === positionals[0] ? 1 : 0])?.trim();
    if (!connectorId || !operation) {
      return { exitCode: 1, stdout: "", stderr: "Usage: alphacode connector call <connectorId> <operation> [--params '{...}']\n" };
    }
    let params: Record<string, unknown> = {};
    if (rawParams !== undefined) {
      try {
        const parsed = JSON.parse(rawParams) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          params = parsed as Record<string, unknown>;
        } else {
          return { exitCode: 1, stdout: "", stderr: "--params must be a JSON object.\n" };
        }
      } catch {
        return { exitCode: 1, stdout: "", stderr: "Invalid JSON in --params.\n" };
      }
    }
    const out = await ctx.callConnector(connectorId.slice(0, 120), operation.slice(0, 120), params);
    return { exitCode: 0, stdout: `${out}\n`, stderr: "" };
  }

  return { exitCode: 1, stdout: "", stderr: `Unknown connector subcommand "${sub}".\n` };
}

export interface AlfiTeamCliContext {
  readonly isAvailable: () => boolean;
  readonly launchChannel: (input: {
    title: string;
    goal: string;
    projectId?: string;
    mode: TeamChannelMode;
    memberIds?: string[];
  }) => Promise<{ id: string; title: string; mode?: TeamChannelMode; projectId?: string; memberIds: readonly string[] }>;
  readonly listChannels: (includeArchived: boolean) => unknown;
  readonly readChannel: (roomId: string, limit: number) => unknown;
  readonly sendChannelDirective: (roomId: string, input: { content: string; targetEmployeeId?: string; resume?: boolean }) => Promise<{
    ok: boolean;
    message: string;
    room?: { room: { status: string }; busy: boolean };
  }>;
  readonly askHrDirect: (request: string) => Promise<string>;
  readonly managePr: (input: { prNumber?: number; roomId?: string; action: "merge" | "close" | "status"; reason?: string }) => Promise<unknown>;
  readonly getAutonomyConfig: () => TeamAutonomyConfig;
  readonly updateAutonomyConfig: (patch: {
    enabled?: boolean;
    dailyMaxProposals?: number;
    quietHoursOnly?: boolean;
    projectIds?: string[];
  }) => TeamAutonomyConfig;
  readonly runAutonomyPatrol: (input: { projectId?: string; preferIdea: boolean }) => Promise<unknown>;
}

export async function executeAlfiTeamCli(args: readonly string[], ctx: AlfiTeamCliContext): Promise<VirtualCliResult> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    return {
      exitCode: 0,
      stdout: "Usage: alphacode team <launch|list|read|message|hr|pr|autonomy> [options]\n",
      stderr: "",
    };
  }
  if (!ctx.isAvailable()) {
    return { exitCode: 0, stdout: `${JSON.stringify({ ok: false, error: "TEAMS_UNAVAILABLE" })}\n`, stderr: "" };
  }

  const rest = args.slice(1);

  if (sub === "list" || sub === "ls") {
    const includeArchived = rest.includes("--all") || rest.includes("--include-archived");
    return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, channels: ctx.listChannels(includeArchived) })}\n`, stderr: "" };
  }

  if (sub === "read") {
    let roomId: string | undefined;
    let limit = 20;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--limit" || arg.startsWith("--limit=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        const n = Number(res.value);
        if (Number.isFinite(n) && n >= 1) limit = Math.min(50, Math.round(n));
        i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      if (!roomId) roomId = arg;
    }
    if (!roomId?.trim()) return { exitCode: 1, stdout: "", stderr: "read requires <roomId>.\n" };
    const detail = ctx.readChannel(roomId.trim().slice(0, 120), limit);
    if (!detail) return { exitCode: 0, stdout: `${JSON.stringify({ ok: false, error: "CHANNEL_NOT_FOUND" })}\n`, stderr: "" };
    return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, channel: detail })}\n`, stderr: "" };
  }

  if (sub === "launch") {
    let title: string | undefined;
    let goal: string | undefined;
    let projectId: string | undefined;
    let mode: TeamChannelMode = "standard";
    const memberIds: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--title" || arg.startsWith("--title=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        title = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--goal" || arg.startsWith("--goal=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        goal = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--project" || arg.startsWith("--project=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        projectId = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--mode" || arg.startsWith("--mode=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        mode = res.value === "race" ? "race" : "standard"; i = res.nextIndex; continue;
      }
      if (arg === "--members" || arg.startsWith("--members=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        for (const id of res.value.split(",").map(s => s.trim()).filter(Boolean)) memberIds.push(id.slice(0, 64));
        i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
    }
    if (!title?.trim() || !goal?.trim()) {
      return { exitCode: 1, stdout: "", stderr: "launch requires --title and --goal.\n" };
    }
    const room = await ctx.launchChannel({
      title: title.trim().slice(0, 160),
      goal: goal.trim().slice(0, 8000),
      ...(projectId?.trim() ? { projectId: projectId.trim().slice(0, 160) } : {}),
      mode,
      ...(memberIds.length > 0 ? { memberIds } : {}),
    });
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({
        ok: true,
        channelId: room.id,
        title: room.title,
        mode: room.mode ?? "standard",
        projectId: room.projectId,
        members: room.memberIds,
        message: mode === "race"
          ? "已拉起双路径赛马频道，两路方案并行实现后将由 QA 盲评淘汰落选分支。"
          : "已拉起需求频道并开始全自动闭环推进，完成后会自动通知你。",
      })}\n`,
      stderr: "",
    };
  }

  if (sub === "message" || sub === "send") {
    let roomId: string | undefined;
    let content: string | undefined;
    let targetEmployeeId: string | undefined;
    let resume = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--resume") { resume = true; continue; }
      if (arg === "--text" || arg.startsWith("--text=") || arg === "--content" || arg.startsWith("--content=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        content = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--target" || arg.startsWith("--target=") || arg === "--employee" || arg.startsWith("--employee=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        targetEmployeeId = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      if (!roomId) roomId = arg;
      else if (!content) content = arg;
    }
    if (!roomId?.trim() || !content?.trim()) {
      return { exitCode: 1, stdout: "", stderr: "message requires <roomId> and --text.\n" };
    }
    const res = await ctx.sendChannelDirective(roomId.trim().slice(0, 120), {
      content: content.trim().slice(0, 4000),
      ...(targetEmployeeId?.trim() ? { targetEmployeeId: targetEmployeeId.trim().slice(0, 64) } : {}),
      ...(resume ? { resume: true } : {}),
    });
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({
        ok: res.ok,
        message: res.message,
        ...(res.room ? { status: res.room.room.status, busy: res.room.busy } : {}),
      })}\n`,
      stderr: "",
    };
  }

  if (sub === "hr") {
    let request: string | undefined;
    const positionals: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--request" || arg.startsWith("--request=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        request = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      positionals.push(arg);
    }
    const text = (request ?? positionals.join(" ")).trim().slice(0, 2000);
    if (!text) return { exitCode: 1, stdout: "", stderr: "hr requires --request.\n" };
    const reply = await ctx.askHrDirect(text);
    return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, reply })}\n`, stderr: "" };
  }

  if (sub === "pr") {
    let roomId: string | undefined;
    let prNumber: number | undefined;
    let action: "merge" | "close" | "status" = "status";
    let reason: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--pr" || arg.startsWith("--pr=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        const n = Number(res.value);
        if (Number.isFinite(n) && n > 0) prNumber = Math.floor(n);
        i = res.nextIndex; continue;
      }
      if (arg === "--room" || arg.startsWith("--room=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        roomId = res.value; i = res.nextIndex; continue;
      }
      if (arg === "--action" || arg.startsWith("--action=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        if (res.value === "merge" || res.value === "close" || res.value === "status") {
          action = res.value;
        } else if (res.value === "settle") {
          action = "merge";
        }
        i = res.nextIndex; continue;
      }
      if (arg === "--reason" || arg.startsWith("--reason=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        reason = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      if (!roomId && !prNumber) {
        if (/^\d+$/.test(arg)) prNumber = Number(arg);
        else roomId = arg;
      }
    }
    if (!prNumber && !roomId?.trim()) {
      return { exitCode: 1, stdout: "", stderr: "pr requires <roomId> or --pr <number>.\n" };
    }
    const outcome = await ctx.managePr({
      ...(prNumber ? { prNumber } : {}),
      ...(roomId?.trim() ? { roomId: roomId.trim().slice(0, 120) } : {}),
      action,
      ...(reason?.trim() ? { reason: reason.trim().slice(0, 400) } : {}),
    });
    return { exitCode: 0, stdout: `${JSON.stringify(outcome)}\n`, stderr: "" };
  }

  if (sub === "autonomy") {
    let action: "status" | "configure" | "patrol" = "status";
    let enabled: boolean | undefined;
    let dailyMaxProposals: number | undefined;
    let quietHoursOnly: boolean | undefined;
    let projectIds: string[] | undefined;
    let projectId: string | undefined;
    let preferIdea = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--prefer-idea") { preferIdea = true; continue; }
      if (arg === "--all-projects") { projectIds = []; continue; }
      if (arg === "--action" || arg.startsWith("--action=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        if (res.value === "status" || res.value === "configure" || res.value === "patrol") action = res.value;
        i = res.nextIndex; continue;
      }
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
      if (arg === "--project" || arg.startsWith("--project=")) {
        const res = takeVal(rest, i, arg); if ("error" in res) return { exitCode: 1, stdout: "", stderr: `${res.error}\n` };
        projectId = res.value; i = res.nextIndex; continue;
      }
      if (arg.startsWith("-")) return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
      if (arg === "status" || arg === "configure" || arg === "patrol") action = arg;
    }
    if (action === "status") {
      return { exitCode: 0, stdout: `${JSON.stringify(ctx.getAutonomyConfig())}\n`, stderr: "" };
    }
    if (action === "configure") {
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(ctx.updateAutonomyConfig({
          ...(enabled !== undefined ? { enabled } : {}),
          ...(dailyMaxProposals !== undefined ? { dailyMaxProposals } : {}),
          ...(quietHoursOnly !== undefined ? { quietHoursOnly } : {}),
          ...(projectIds !== undefined ? { projectIds } : {}),
        }))}\n`,
        stderr: "",
      };
    }
    return {
      exitCode: 0,
      stdout: `${JSON.stringify(await ctx.runAutonomyPatrol({
        ...(projectId?.trim() ? { projectId: projectId.trim().slice(0, 160) } : {}),
        preferIdea,
      }))}\n`,
      stderr: "",
    };
  }

  return { exitCode: 1, stdout: "", stderr: `Unknown team subcommand "${sub}".\n` };
}

export function describeAlfiCliActivity(command: string): string {
  const trimmed = command.trim();
  if (/^alphacode\s+connector\b/.test(trimmed)) return "正在查看外部服务";
  if (/^alphacode\s+schedule\b/.test(trimmed)) return "正在处理定时安排";
  if (/^alphacode\s+task\s+projects\b/.test(trimmed)) return "正在查看项目列表";
  if (/^alphacode\s+task\s+(dispatch|send|continue)\b/.test(trimmed)) return "正在安排后台处理";
  if (/^alphacode\s+task\s+(steer|cancel)\b/.test(trimmed)) return "正在调整后台任务";
  if (/^alphacode\s+task\s+(recall|list|ls)\b/.test(trimmed)) return "正在回查任务记录";
  if (/^alphacode\s+task\s+(confirm|confirm-list|resolve|pending)\b/.test(trimmed)) return "正在执行确认操作";
  if (/^alphacode\s+team\s+launch\b/.test(trimmed)) return "正在拉起团队需求频道";
  if (/^alphacode\s+team\s+(list|ls)\b/.test(trimmed)) return "正在查看团队频道列表";
  if (/^alphacode\s+team\s+read\b/.test(trimmed)) return "正在查看团队频道进展";
  if (/^alphacode\s+team\s+(message|send)\b/.test(trimmed)) return "正在向团队频道转达指令";
  if (/^alphacode\s+team\s+hr\b/.test(trimmed)) return "正在联系 HR 协调团队";
  if (/^alphacode\s+team\s+pr\b/.test(trimmed)) return "正在通过 gh 处理 PR";
  if (/^alphacode\s+team\s+autonomy\b/.test(trimmed)) return "正在协调团队自驱巡检";
  return "正在处理";
}
