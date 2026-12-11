import { expect, test } from "bun:test";
import { describeAlfiCliActivity } from "../src/alfi-cli";
import { executeHrCli } from "../src/hr-cli";
import { executePlanCli, parsePlanCliCommand } from "../src/plan-cli";
import { executeTeamEmployeeCli, parseTeamCliCommand } from "../src/team-cli";
import { createVirtualCliTools, formatBuiltinSkillCatalog, loadBuiltinSkillDoc } from "../src/virtual-cli-agent";
import type { SessionPlan } from "../src/chat/contracts";
import type { TeamAutonomyConfig, TeamEmployeeRecord } from "../src/teams/contracts";

test("createVirtualCliTools exposes strictly 2 tools (readSkill + run_cli), loads Builtin Skills, and blocks shell metacharacters", async () => {
  const executed: Array<{ ns: string; args: readonly string[] }> = [];
  const tools = createVirtualCliTools({
    allowedSkills: ["task", "schedule", "memory", "team", "connector", "hr", "plan"],
    handlers: {
      task: args => {
        executed.push({ ns: "task", args });
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, sub: args[0] }), stderr: "" };
      },
    },
  });

  expect(tools.map(t => t.info.name).sort()).toEqual(["readSkill", "run_cli"]);

  const readSkill = tools.find(t => t.info.name === "readSkill");
  const runCli = tools.find(t => t.info.name === "run_cli");
  if (!readSkill || !runCli) throw new Error("Missing virtual CLI tools");

  const signal = new AbortController().signal;
  const fakeCtx = { agentId: "a", runId: "r", assistantId: "m", callId: "c", signal, app: undefined };

  // All 7 Builtin Skills load cleanly from disk.
  for (const skillName of ["task", "schedule", "memory", "team", "connector", "hr", "plan"]) {
    const doc = await loadBuiltinSkillDoc(skillName);
    expect(doc?.name).toBe(skillName);
    expect(doc?.body.length).toBeGreaterThan(50);
  }
  const catalog = await formatBuiltinSkillCatalog(["task", "schedule", "hr"]);
  expect(catalog).toContain("- task:");
  expect(catalog).toContain("- schedule:");
  expect(catalog).toContain("- hr:");

  const skillBody = await (await readSkill.prepare({ name: "hr" }, signal)).execute(fakeCtx);
  expect(skillBody).toContain("alphacode hr hire");

  // Clean virtual CLI command executes in-process.
  const okOut = await (await runCli.prepare({ command: "alphacode task projects" }, signal)).execute(fakeCtx);
  expect(JSON.parse(okOut)).toEqual({ ok: true, sub: "projects" });
  expect(executed).toHaveLength(1);

  // Shell injection / chaining / unknown namespace rejected without executing handler.
  for (const bad of [
    "alphacode task list && rm -rf /",
    "alphacode task list | cat",
    "alphacode task list $(whoami)",
    "alphacode unknown sub",
    "ls -la",
  ]) {
    const res = JSON.parse(await (await runCli.prepare({ command: bad }, signal)).execute(fakeCtx)) as { ok: boolean; code: string };
    expect(res.ok).toBe(false);
    expect(res.code).toBe("INVALID_CLI_COMMAND");
  }
  expect(executed).toHaveLength(1);
});

test("executePlanCli sets, updates, warns on multiple in_progress, shows, and clears plan", () => {
  expect(parsePlanCliCommand('alphacode plan set --step "in_progress:Step 1"')).toEqual(["set", "--step", "in_progress:Step 1"]);
  expect(parsePlanCliCommand("alphacode plan clear && echo hi")).toBeUndefined();

  let current: SessionPlan | undefined;
  const ctx = {
    getPlan: () => current,
    setPlan: (next: SessionPlan | undefined) => { current = next; },
  };

  const setRes = executePlanCli(
    ["set", "--explanation", "Refactor", "--step", "completed:Read", "--step", "in_progress:Edit", "--step", "pending:Test"],
    ctx,
  );
  expect(setRes.exitCode).toBe(0);
  expect(JSON.parse(setRes.stdout)).toMatchObject({ ok: true, cleared: false, summary: "1/3 completed · In progress: Edit" });
  expect(current?.items).toHaveLength(3);

  const warnRes = executePlanCli(
    ["set", "--steps", JSON.stringify([{ step: "A", status: "in_progress" }, { step: "B", status: "in_progress" }])],
    ctx,
  );
  expect(warnRes.exitCode).toBe(0);
  expect(JSON.parse(warnRes.stdout).warning).toContain("Multiple steps");

  const showRes = executePlanCli(["show"], ctx);
  expect(JSON.parse(showRes.stdout).plan.items).toHaveLength(2);

  const clearRes = executePlanCli(["clear"], ctx);
  expect(clearRes.exitCode).toBe(0);
  expect(JSON.parse(clearRes.stdout)).toMatchObject({ ok: true, cleared: true });
  expect(current).toBeUndefined();
});

test("executeTeamEmployeeCli handles ask/invite/propose and enforces channel vs DM boundaries", async () => {
  expect(parseTeamCliCommand('alphacode team ask qa "确认边界条件"')).toEqual(["ask", "qa", "确认边界条件"]);
  expect(parseTeamCliCommand("alphacode team invite qa; whoami")).toBeUndefined();

  const asked: Array<[string, string]> = [];
  const invited: string[] = [];
  const proposed: Array<{ title: string; goal: string }> = [];

  const channelHandlers = {
    roomKind: "channel" as const,
    canPropose: false,
    askColleague: async (id: string, q: string) => { asked.push([id, q]); return `reply:${id}`; },
    inviteColleague: (id: string) => { invited.push(id); return `invited:${id}`; },
  };

  expect((await executeTeamEmployeeCli(["ask", "qa", "边界用例？"], channelHandlers)).stdout).toContain("reply:qa");
  expect((await executeTeamEmployeeCli(["invite", "qa"], channelHandlers)).stdout).toContain("invited:qa");
  expect((await executeTeamEmployeeCli(["propose", "--title", "T", "--goal", "G"], channelHandlers)).exitCode).toBe(1);

  const dmHandlers = {
    roomKind: "dm" as const,
    canPropose: true,
    proposeChannel: async (input: { title: string; goal: string }) => {
      proposed.push({ title: input.title, goal: input.goal });
      return JSON.stringify({ ok: true, title: input.title });
    },
  };
  expect((await executeTeamEmployeeCli(["ask", "qa", "hi"], dmHandlers)).exitCode).toBe(1);
  const propRes = await executeTeamEmployeeCli(
    ["propose", "--title", "新优化", "--goal", "清理冗余工具", "--members", "pm,coder", "--mode", "race"],
    dmHandlers,
  );
  expect(propRes.exitCode).toBe(0);
  expect(proposed).toEqual([{ title: "新优化", goal: "清理冗余工具" }]);
});

test("executeHrCli dispatches HR subcommands and describeAlfiCliActivity maps natural Chinese banners", async () => {
  const emp: TeamEmployeeRecord = {
    id: "emp-1",
    name: "阿染",
    initial: "染",
    role: "视觉配色",
    avatarTone: "violet",
    bio: "配色专家",
    status: "active",
    modelTier: "coding",
    toolPolicy: "readonly_doc",
    mountedSkills: ["better-colors"],
    isHr: false,
    isCore: false,
    dmRoomId: "dm-1",
    createdAt: "2026-01-01T00:00:00Z",
    lastActiveAt: "2026-01-01T00:00:00Z",
  };
  let autonomyCfg: TeamAutonomyConfig = {
    enabled: false,
    dailyMaxProposals: 2,
    quietHoursOnly: true,
    projectIds: [],
    todayProposalCount: 0,
  };
  const notes: string[] = [];

  const hrCtx = {
    searchSkills: async (q: string) => [{ name: `skill-${q}` }],
    hireOrRecallEmployee: async () => ({ employee: emp, recalled: false, equippedSkills: ["better-colors"] }),
    equipSkill: async (id: string) => ({ ok: true, employeeId: id }),
    shareSkill: () => ({ ok: true }),
    distillSkill: () => ({ ok: true }),
    archiveEmployee: (q: string) => ({ ok: true as const, archived: { id: q, name: "阿染", role: "视觉配色" } }),
    archiveIdleEmployees: () => [emp],
    updateCulture: (note: string) => { notes.push(note); },
    updateAutonomy: (patch: Partial<TeamAutonomyConfig>) => {
      autonomyCfg = { ...autonomyCfg, ...patch };
      return autonomyCfg;
    },
    runPatrol: async (input: { projectId?: string; preferIdea: boolean }) => ({ ok: true, ...input }),
  };

  expect(JSON.parse((await executeHrCli(["search-skills", "color"], hrCtx)).stdout)[0].name).toBe("skill-color");
  expect(JSON.parse((await executeHrCli(["hire", "--name", "阿染", "--role", "视觉配色"], hrCtx)).stdout).employeeId).toBe("emp-1");
  expect((await executeHrCli(["update-culture", "--note", "先跑测试再提交"], hrCtx)).exitCode).toBe(0);
  expect(notes).toEqual(["先跑测试再提交"]);
  expect(JSON.parse((await executeHrCli(["autonomy", "--enabled", "true", "--daily-max", "4", "--projects", "alpha"], hrCtx)).stdout)).toMatchObject({
    enabled: true,
    dailyMaxProposals: 4,
    projectIds: ["alpha"],
  });
  expect(JSON.parse((await executeHrCli(["patrol", "--prefer-idea"], hrCtx)).stdout)).toEqual({ ok: true, preferIdea: true });

  expect(describeAlfiCliActivity("alphacode task dispatch --title x")).toBe("正在安排后台处理");
  expect(describeAlfiCliActivity("alphacode schedule create --name x")).toBe("正在处理定时安排");
  expect(describeAlfiCliActivity("alphacode memory search foo")).toBe("正在查阅长期记忆");
  expect(describeAlfiCliActivity("alphacode team message r1 --text hi")).toBe("正在向团队频道转达指令");
  expect(describeAlfiCliActivity("alphacode connector call github list_prs")).toBe("正在查看外部服务");
});
