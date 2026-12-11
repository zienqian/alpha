import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { CodingAction } from "@alpha/coding-agent";
import type { AppConfig } from "../src/config";
import { runGit } from "../src/personal/worktree";
import { startServer } from "../src/server/server";
import { serverPaths } from "../src/server/storage";
import { createClient } from "../src/server/transport";
import type { TeamAutonomyConfig, TeamEmployeeProfileView, TeamRoomView, TeamsStateView } from "../src/teams/contracts";
import {
  classifyChannelIntent,
  createTeamPolicyGuard,
  formatTraceSummary,
  hasTurnBudget,
  isSafeReadOnlyTeamCommand,
  summarizeToolDetail,
} from "../src/teams/coordinator";
import type { GhBridge, GhExternalIssue, GhFailedRun, GhPrComment, GhPrInspection } from "../src/teams/gh-bridge";
import { createHrService } from "../src/teams/hr";
import { createTeamsStore } from "../src/teams/store";
import { classifyPrReviewComment, distillCultureFromOutcome, distillSkillFromRecovery } from "../src/teams/taste";
import { textResponse, toolResponse, waitFor, type RequestBody } from "./helpers";

function createMockGhBridge(overrides: Partial<GhBridge> = {}): GhBridge & {
  prState: "OPEN" | "MERGED" | "CLOSED";
  prMergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  prComments: GhPrComment[];
  openBugIssues: GhExternalIssue[];
  failedCiRuns: GhFailedRun[];
  rebasedBranches: string[];
  postedPrComments: { prNumber: number; body: string }[];
  mergedNumbers: number[];
  closedNumbers: number[];
  createdIssues: { title: string; body: string }[];
  createdPrs: { title: string; branch: string }[];
} {
  const state = {
    prState: "OPEN" as "OPEN" | "MERGED" | "CLOSED",
    prMergeable: "MERGEABLE" as "MERGEABLE" | "CONFLICTING" | "UNKNOWN",
    prComments: [] as GhPrComment[],
    openBugIssues: [] as GhExternalIssue[],
    failedCiRuns: [] as GhFailedRun[],
    rebasedBranches: [] as string[],
    postedPrComments: [] as { prNumber: number; body: string }[],
    mergedNumbers: [] as number[],
    closedNumbers: [] as number[],
    createdIssues: [] as { title: string; body: string }[],
    createdPrs: [] as { title: string; branch: string }[],
  };

  return {
    ...state,
    get prState() { return state.prState; },
    set prState(val: "OPEN" | "MERGED" | "CLOSED") { state.prState = val; },
    get prMergeable() { return state.prMergeable; },
    set prMergeable(val: "MERGEABLE" | "CONFLICTING" | "UNKNOWN") { state.prMergeable = val; },
    get prComments() { return state.prComments; },
    set prComments(val: GhPrComment[]) { state.prComments = val; },
    get openBugIssues() { return state.openBugIssues; },
    set openBugIssues(val: GhExternalIssue[]) { state.openBugIssues = val; },
    get failedCiRuns() { return state.failedCiRuns; },
    set failedCiRuns(val: GhFailedRun[]) { state.failedCiRuns = val; },
    get rebasedBranches() { return state.rebasedBranches; },
    get postedPrComments() { return state.postedPrComments; },
    get mergedNumbers() { return state.mergedNumbers; },
    get closedNumbers() { return state.closedNumbers; },
    get createdIssues() { return state.createdIssues; },
    get createdPrs() { return state.createdPrs; },
    async isAvailable() { return true; },
    async detectRepo() { return "acme/alpha"; },
    async detectDefaultBranch() { return "main"; },
    async createIssue(input) {
      state.createdIssues.push({ title: input.title, body: input.body });
      const num = 100 + state.createdIssues.length;
      return { number: num, url: `https://github.com/acme/alpha/issues/${num}` };
    },
    async pushAndCreatePr(input) {
      state.createdPrs.push({ title: input.title, branch: input.branch });
      const num = 200 + state.createdPrs.length;
      return { number: num, url: `https://github.com/acme/alpha/pull/${num}` };
    },
    async inspectPr(_cwd, prNumber): Promise<GhPrInspection> {
      return {
        state: state.prState,
        mergeable: state.prMergeable,
        headSha: "deadbeef1234",
        url: `https://github.com/acme/alpha/pull/${prNumber}`,
        comments: state.prComments,
      };
    },
    async commentOnPr(_cwd, prNumber, body) {
      state.postedPrComments.push({ prNumber, body });
      return true;
    },
    async mergePr(_cwd, prNumber) {
      state.prState = "MERGED";
      state.mergedNumbers.push(prNumber);
      return { ok: true, detail: `Merged #${prNumber}` };
    },
    async closePr(_cwd, prNumber) {
      state.prState = "CLOSED";
      state.closedNumbers.push(prNumber);
      return { ok: true, detail: `Closed #${prNumber}` };
    },
    async rebaseAndPush(input) {
      state.rebasedBranches.push(input.branch);
      state.prMergeable = "MERGEABLE";
      return { ok: true, detail: `rebased ${input.branch}` };
    },
    async listOpenBugIssues() {
      return state.openBugIssues;
    },
    async listFailedCiRuns() {
      return state.failedCiRuns;
    },
    ...overrides,
  };
}

async function teamsServerFixture(
  reply: (body: RequestBody, count: number) => Response | Promise<Response>,
  ghBridge: GhBridge,
) {
  const root = await mkdtemp(join(tmpdir(), "alphacode-teams-test-"));
  const workspaceRoot = join(root, "alpha");
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(workspaceRoot, "README.md"), "# Alpha\n");
  await runGit(workspaceRoot, ["init"]);
  await runGit(workspaceRoot, ["config", "user.name", "Test"]);
  await runGit(workspaceRoot, ["config", "user.email", "test@local"]);
  await runGit(workspaceRoot, ["add", "-A"]);
  await runGit(workspaceRoot, ["commit", "-m", "init"]);

  const paths = await serverPaths(join(root, "sessions.db"));
  const config: AppConfig = {
    workspaceRoot,
    databasePath: paths.database,
    configDirectory: join(root, "config"),
    modelId: "offline-model",
    baseURL: "https://offline.invalid/v1",
    apiKeyEnv: "UNUSED",
    noAuth: true,
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
  };
  const calls: RequestBody[] = [];
  const providerFetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as RequestBody;
    if (!body.stream) {
      return Response.json({ choices: [{ message: { content: "Team" }, finish_reason: "stop" }] });
    }
    calls.push(body);
    return reply(body, calls.length);
  };

  const server = await startServer({
    databasePath: paths.database,
    directory: paths.directory,
    configDirectory: config.configDirectory,
    idleMs: 60_000,
    personalProvider: () => ({ fetch: providerFetch as typeof fetch }),
    teamsGhBridge: ghBridge,
  });

  const nativeClient = () => createClient(server);
  const browser = () => createClient({
    origin: server.origin,
    fetch: (url, init) => {
      const headers = new Headers(init.headers);
      headers.set("Origin", server.origin);
      headers.set("Sec-Fetch-Site", "same-origin");
      return fetch(url, { ...init, headers, proxy: false });
    },
  });

  const connected = await nativeClient().request<{ session: { projectId: string } }>("/api/connect", { config });

  return {
    root,
    workspaceRoot,
    projectId: connected.session.projectId,
    config,
    calls,
    browser,
    server,
    async dispose() {
      await server.close();
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("alphacode-teams-test-")) {
        throw new Error("Unsafe fixture cleanup");
      }
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test("TeamsStore seeds 4 founding employees, plain-text profiles, culture.md, distilled skills, and quoted messages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-teams-store-"));
  const store = createTeamsStore({
    databasePath: join(dir, "sessions.db"),
    configDirectory: join(dir, "config"),
  });
  try {
    const employees = store.listEmployees();
    expect(employees.map(e => e.id)).toEqual(["hr", "pm", "coder", "qa"]);
    expect(employees[0]?.isHr).toBe(true);
    expect(employees.every(e => e.dmRoomId.startsWith("dm:"))).toBe(true);

    // Plain-text files exist under config/teams/
    const culture = store.readCulture();
    expect(culture.length).toBeGreaterThan(20);
    const profileYaml = await readFile(join(store.employeeDir("coder"), "profile.yaml"), "utf8");
    expect(profileYaml).toContain("陈墨");

    // Distilled skill persistence
    const skillPath = store.writeEmployeeDistilledSkill("qa", {
      name: "boundary-checklist",
      description: "Check empty states and IME Enter",
      body: "Always test empty payloads and IME composition.",
    });
    expect(skillPath).toContain("SKILL.md");
    const distilled = store.listEmployeeDistilledSkills("qa");
    expect(distilled.map(s => s.name)).toContain("boundary-checklist");

    // Worklog persistence
    store.appendWorklog("coder", {
      timestamp: new Date().toISOString(),
      roomId: "ch-1",
      title: "Fix sidebar tabs",
      outcome: "merged",
      prNumber: 201,
      summary: "Delivered segmented pill tab",
    });
    expect(store.readWorklog("coder")).toHaveLength(1);

    // Messages with replyToMessageId
    const beforeCount = store.listMessages("dm:coder").length;
    const m1 = store.appendMessage({
      id: "msg-1",
      roomId: "dm:coder",
      authorKind: "employee",
      authorId: "coder",
      content: "第一条方案说明",
      createdAt: new Date().toISOString(),
    });
    const m2 = store.appendMessage({
      id: "msg-2",
      roomId: "dm:coder",
      authorKind: "user",
      authorId: "user",
      content: "这里再确认下边界条件",
      replyToMessageId: m1.id,
      createdAt: new Date().toISOString(),
    });
    expect(store.getMessage(m2.id)?.replyToMessageId).toBe("msg-1");
    expect(store.listMessages("dm:coder")).toHaveLength(beforeCount + 2);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("createTeamPolicyGuard hard-blocks gh pr merge, main push, force push, and enforces role capability policies", () => {
  const codingGuard = createTeamPolicyGuard("coding_worktree");
  const qaGuard = createTeamPolicyGuard("qa_verify");
  const pmGuard = createTeamPolicyGuard("readonly_doc");
  const hrGuard = createTeamPolicyGuard("hr_admin");

  const baseAction = {
    cwd: "/repo",
    call: { assistantId: "asst-1", callId: "call-1", name: "bash", effect: "write" as const, arguments: {} },
    digest: "digest-1",
  };
  const cmd = (command: string): CodingAction => ({
    ...baseAction,
    kind: "command",
    preview: { type: "command", command, cwd: "/repo", shell: "pwsh" },
  });
  const write: CodingAction = {
    ...baseAction,
    kind: "edit",
    preview: { type: "path", path: "src/app.ts" },
  };
  const read: CodingAction = {
    ...baseAction,
    kind: "read",
    preview: { type: "path", path: "src/app.ts" },
  };
  const search: CodingAction = {
    ...baseAction,
    kind: "search",
    preview: { type: "path", path: "src" },
  };

  // Universal hard denies
  for (const guard of [codingGuard, qaGuard, pmGuard, hrGuard]) {
    expect(guard(cmd("gh pr merge 201 --squash"))).toBe("deny");
    expect(guard(cmd("git push origin main"))).toBe("deny");
    expect(guard(cmd("git push --force origin feat/x"))).toBe("deny");
    expect(guard(cmd("rm -rf /"))).toBe("deny");
  }

  // Role-specific capabilities
  expect(codingGuard(write)).toBe("allow");
  expect(codingGuard(cmd("bun test"))).toBe("allow");
  expect(codingGuard(cmd("git push origin feat/x"))).toBe("deny");

  expect(qaGuard(read)).toBe("allow");
  expect(qaGuard(search)).toBe("allow");
  expect(qaGuard(cmd("bun test"))).toBe("allow");
  expect(qaGuard(write)).toBe("deny");

  expect(pmGuard(read)).toBe("allow");
  expect(pmGuard(search)).toBe("allow");
  expect(pmGuard(cmd("git status"))).toBe("allow");
  expect(pmGuard(cmd("git log -n 5"))).toBe("allow");
  expect(pmGuard(cmd("git status && rm -rf /"))).toBe("deny");
  expect(pmGuard(write)).toBe("deny");
  expect(pmGuard(cmd("bun test"))).toBe("deny");

  expect(hrGuard(read)).toBe("allow");
  expect(hrGuard(search)).toBe("allow");
  expect(hrGuard(cmd("git diff"))).toBe("allow");
  expect(hrGuard(write)).toBe("deny");

  expect(isSafeReadOnlyTeamCommand("rg foo src")).toBe(true);
  expect(isSafeReadOnlyTeamCommand("rg foo | sh")).toBe(false);
});

test("HrService prioritizes internal distilled skills, handles hire + dormant 0s recall, cross-employee share, and culture updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-teams-hr-"));
  try {
    const store = createTeamsStore({
      databasePath: join(dir, "sessions.db"),
      configDirectory: join(dir, "config"),
    });
    const hr = createHrService({
      store,
      configDirectory: join(dir, "config"),
    });

    // Distill a skill on coder and verify search finds it first as "learned"
    const distilled = hr.distillSkill("coder", {
      name: "alpha-sse-pattern",
      description: "Reconnect SSE cleanly with AbortController",
      body: "Always wrap subscribeSnapshots with AbortController.",
    });
    expect(distilled.ok).toBe(true);

    const found = await hr.searchSkills("sse");
    expect(found[0]?.name).toBe("alpha-sse-pattern");
    expect(found[0]?.source).toBe("learned");
    expect(found[0]?.fromEmployeeId).toBe("coder");

    // Share distilled skill from coder -> qa
    const shared = hr.shareSkill("coder", "qa", "alpha-sse-pattern");
    expect(shared.ok).toBe(true);
    expect(store.listEmployeeDistilledSkills("qa").map(s => s.name)).toContain("alpha-sse-pattern");
    expect(store.getEmployee("qa")?.mountedSkills).toContain("alpha-sse-pattern");

    // Hire a specialist employee
    const hired = await hr.hireOrRecallEmployee({
      name: "林安",
      role: "安全工程师",
      bio: "负责审计 SSRF、鉴权和依赖安全。",
      toolPolicy: "qa_verify",
      skillQuery: "sse",
    });
    expect(hired.recalled).toBe(false);
    expect(hired.employee.status).toBe("active");
    expect(hired.equippedSkills).toContain("alpha-sse-pattern");

    // Simulate idle > 14 days and archive to dormant pool
    const oldDate = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString();
    store.updateEmployee(hired.employee.id, { lastActiveAt: oldDate });
    const archived = hr.archiveIdleEmployees(14);
    expect(archived.map(e => e.id)).toContain(hired.employee.id);
    expect(store.getEmployee(hired.employee.id)?.status).toBe("dormant");

    // Core founding employees are never archived even if old
    store.updateEmployee("pm", { lastActiveAt: oldDate });
    expect(hr.archiveIdleEmployees(14)).toHaveLength(0);
    expect(store.getEmployee("pm")?.status).toBe("active");

    // 0s recall from dormant pool when requesting matching role
    const recalled = await hr.hireOrRecallEmployee({
      name: "安全顾问",
      role: "安全工程师",
      bio: "复查鉴权安全",
    });
    expect(recalled.recalled).toBe(true);
    expect(recalled.employee.id).toBe(hired.employee.id);
    expect(recalled.employee.status).toBe("active");

    // Culture update persists to culture.md
    const nextCulture = hr.updateCulture("所有接口鉴权必须默认拒绝");
    expect(nextCulture).toContain("所有接口鉴权必须默认拒绝");
    expect(store.readCulture()).toContain("所有接口鉴权必须默认拒绝");

    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("End-to-end /api/teams lifecycle: launch channel -> PM/Coder/QA -> PR -> quote-reply -> GitHub merge sync settles channel", async () => {
  const ghBridge = createMockGhBridge();
  const fx = await teamsServerFixture((_body, count) => {
    if (count === 1) {
      return textResponse("已收敛方案：在侧栏新增分段 Tab，验收条件 2 条。");
    }
    if (count === 2) {
      return toolResponse("edit_file", {
        path: "sidebar-tab.ts",
        content: "export const tab = 'channels';\n",
      });
    }
    if (count === 3) {
      return textResponse("已在独立 worktree 创建 sidebar-tab.ts 并完成实现。");
    }
    if (count === 4) {
      return textResponse("边界条件与回归测试全绿，可以提 PR。");
    }
    return textResponse("收到你的引用补充，已按要求确认细节。");
  }, ghBridge);

  try {
    const client = fx.browser();

    // Initial state has 4 founding employees and no active channels
    const initial = await client.request<TeamsStateView>("/api/teams/state");
    expect(initial.employees.map(e => e.id)).toEqual(["hr", "pm", "coder", "qa"]);
    expect(initial.channelGroups).toHaveLength(0);

    // Launch a new autonomous channel under our git project
    const launched = await client.request<{ room: { id: string; projectId?: string } }>("/api/teams/channels", {
      title: "侧栏分段 Tab",
      goal: "为 AlphaCode 侧栏新增项目/频道分段 Tab",
      projectId: fx.projectId,
    });
    const roomId = launched.room.id;
    expect(launched.room.projectId).toBe(fx.projectId);

    // Wait for autonomous PM -> Coder -> QA -> PR delivery to settle into waiting_pr
    await waitFor(async () => {
      const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
      if (view.room.status === "failed") {
        throw new Error(`Channel failed: ${view.messages.map(m => m.content).join(" | ")}`);
      }
      return view.room.status === "waiting_pr" && Boolean(view.room.ghPrNumber);
    }, 15_000);

    const delivered = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
    expect(delivered.room.ghIssueNumber).toBe(101);
    expect(delivered.room.ghPrNumber).toBe(201);
    expect(delivered.ghLinks.some(l => l.kind === "issue" && l.number === 101)).toBe(true);
    expect(delivered.ghLinks.some(l => l.kind === "pr" && l.number === 201)).toBe(true);
    expect(delivered.messages.some(m => m.authorId === "pm")).toBe(true);
    expect(delivered.messages.some(m => m.authorId === "coder")).toBe(true);
    expect(delivered.messages.some(m => m.authorId === "qa")).toBe(true);

    // Sidebar state groups active channel by project and counts open PR
    const activeState = await client.request<TeamsStateView>("/api/teams/state");
    expect(activeState.openPrCount).toBe(1);
    expect(activeState.channelGroups).toHaveLength(1);
    expect(activeState.channelGroups[0]?.channels[0]?.id).toBe(roomId);

    // Quote-reply to coder's message
    const coderMsg = delivered.messages.find(m => m.authorId === "coder");
    expect(coderMsg).toBeDefined();
    await client.request<{ room: TeamRoomView }>(`/api/teams/rooms/${encodeURIComponent(roomId)}/messages`, {
      content: "这里顺便确认下移动端折叠状态",
      replyToMessageId: coderMsg?.id,
    });
    await waitFor(async () => {
      const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
      return view.messages.some(m => m.authorKind === "user" && m.replyToMessageId === coderMsg?.id)
        && view.messages.some(m => m.content.includes("收到你的引用补充"));
    }, 10_000);

    // Simulate user merging PR #201 on GitHub, then trigger sync-gh
    ghBridge.prState = "MERGED";
    const synced = await client.request<{ room: { status: string; ghPrState?: string } }>(`/api/teams/channels/${encodeURIComponent(roomId)}/sync-gh`, {});
    expect(synced.room.status).toBe("merged");
    expect(synced.room.ghPrState).toBe("merged");

    // Merged channel leaves active sidebar list and records employee worklog
    const afterMerge = await client.request<TeamsStateView>("/api/teams/state");
    expect(afterMerge.openPrCount).toBe(0);
    expect(afterMerge.channelGroups).toHaveLength(0);

    const hrProfile = await client.request<TeamEmployeeProfileView>("/api/teams/employees/hr/profile");
    expect(hrProfile.employee.id).toBe("hr");
    expect(hrProfile.cultureMarkdown).toBeTruthy();

    const coderProfile = await client.request<TeamEmployeeProfileView>("/api/teams/employees/coder/profile");
    expect(coderProfile.worklog.some(w => w.roomId === roomId && w.outcome === "merged")).toBe(true);
  } finally {
    await fx.dispose();
  }
}, 20_000);

test("Phase 2 Taste & Skill Distiller: comment classification, 80-line culture cap, and recovery SKILL.md", async () => {
  expect(classifyPrReviewComment("这个方案的需求范围太大了，文案也再精简下")).toBe("pm");
  expect(classifyPrReviewComment("这里有 null 空指针 bug，补个单测修复下")).toBe("coder");

  const dir = await mkdtemp(join(tmpdir(), "alphacode-teams-taste-"));
  const store = createTeamsStore({
    databasePath: join(dir, "sessions.db"),
    configDirectory: join(dir, "config"),
  });
  try {
    const hr = createHrService({ store, configDirectory: join(dir, "config") });
    const fakeRoom = store.createRoom({
      id: "ch-taste-1",
      kind: "channel",
      title: "修复 CRLF 测试",
      goal: "兼容 Windows core.autocrlf",
      origin: "user",
      status: "waiting_pr",
      memberIds: ["pm", "coder", "qa"],
      artifacts: [],
      turnsUsed: 4,
      maxTurns: 16,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const distilled = await distillSkillFromRecovery({
      hr,
      employeeId: "coder",
      room: fakeRoom,
      rejectionNote: "Windows core.autocrlf=true 把 LF 转成 CRLF 导致断言失败",
      fixSummary: "归一化换行符后再做文件内容断言",
      askModel: async () => JSON.stringify({
        name: "windows-crlf-assertions",
        description: "Windows 下编写文件断言时规范化换行符",
        body: "# Windows CRLF\n\n断言前先 `.replace(/\\r\\n/g, '\\n')`。",
      }),
    });
    expect(distilled.skillName).toBe("windows-crlf-assertions");
    expect(distilled.artifact.kind).toBe("skill");
    expect(store.listEmployeeDistilledSkills("coder").map(s => s.name)).toContain("windows-crlf-assertions");

    const cultureRes = await distillCultureFromOutcome({
      store,
      outcome: "closed",
      room: fakeRoom,
      feedback: "不要为了小配置引入独立后台页面",
      askModel: async () => "绝不为小能力新增独立配置页",
    });
    expect(cultureRes.updated).toBe(true);
    expect(cultureRes.culture).toContain("绝不为小能力新增独立配置页");
    expect(cultureRes.culture.split(/\r?\n/).length).toBeLessThanOrEqual(80);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Phase 2 & 3 E2E: QA rejection auto-skill + PR conflict auto-rebase + DM propose_channel + autonomy patrol + dual-path race", async () => {
  const ghBridge = createMockGhBridge();
  let stage = "phase2";

  const fx = await teamsServerFixture(body => {
    const promptText = body.messages.map(m => typeof m.content === "string" ? m.content : "").join("\n");

    // 1) Internal quick helper prompts (skill distillation / race blind judge / culture)
    if (promptText.includes("团队技能沉淀助手")) {
      return textResponse(JSON.stringify({
        name: "autocrlf-guard",
        description: "跨平台测试换行符防回归",
        body: "# autocrlf-guard\n\n读取磁盘文件断言时统一归一化 CRLF。",
      }));
    }
    if (promptText.includes("双路径赛马的盲评裁判")) {
      return textResponse(JSON.stringify({
        winner: "B",
        scoreA: 78,
        scoreB: 92,
        reason: "方案 B 结构更清晰且测试覆盖更完整。",
      }));
    }

    // 2) DM propose_channel flow (via Builtin team Skill + controlled alphacode team propose CLI, 0 extraTools)
    if (stage === "dm_propose") {
      const toolNames = body.tools.map(t => t.function.name);
      expect(toolNames).not.toContain("propose_channel");
      expect(toolNames).not.toContain("ask_colleague");
      expect(toolNames).not.toContain("invite_colleague");
      const hasToolResult = body.messages.some(m => m.role === "tool");
      if (!hasToolResult && promptText.includes("全员交给你")) {
        return toolResponse("run_command", {
          command: 'alphacode team propose --title "状态同步优化" --goal "修复后台任务状态同步与重启恢复"',
        });
      }
      return textResponse("收到，已经拉起「状态同步优化」频道并叫齐同事开干了！");
    }

    // 3) Dual-path race flow
    if (stage === "race") {
      const hasToolResult = body.messages.some(m => m.role === "tool");
      if (promptText.includes("方案 A（最小侵入") && !hasToolResult) {
        return toolResponse("edit_file", { path: "race-a.ts", content: "export const a = 1;\n" });
      }
      if (promptText.includes("替代方案 B") && !hasToolResult) {
        return toolResponse("edit_file", { path: "race-b.ts", content: "export const b = 2;\n" });
      }
      return textResponse("本路方案实现与单测已跑通。");
    }

    // 4) Phase 2 QA rejection -> fix -> auto-distill skill + PR comment routing
    if (promptText.includes("老板在 GitHub PR #") && promptText.includes("产品/方案评论")) {
      return textResponse("已确认收敛范围，去掉多余开关即可。");
    }
    if (promptText.includes("请先只读快速勘察")) {
      return textResponse("方案：修复重启后合并确认丢失，补两条回归测试。");
    }
    if (promptText.includes("当前隔离 Worktree 中完成最小")) {
      const hasToolResult = body.messages.some(m => m.role === "tool");
      if (!hasToolResult) {
        return toolResponse("edit_file", { path: "recover.ts", content: "export const recover = 1;\n" });
      }
      return textResponse("已修改 recover.ts。");
    }
    if (promptText.includes("请独立对抗验收")) {
      if (promptText.includes("已修复，请复测") || body.messages.some(m => typeof m.content === "string" && m.content.includes("已修复"))) {
        return textResponse("复测通过，LF/CRLF 均绿灯。");
      }
      if (!stage.includes("qa_rejected_once")) {
        stage = "phase2_qa_rejected_once";
        return textResponse("[REJECT] 漏测了 keep 路径且未兼容 CRLF。");
      }
      return textResponse("复测全部通过。");
    }
    if (promptText.includes("发现了以下问题并打回")) {
      const hasToolResult = body.messages.some(m => m.role === "tool");
      if (!hasToolResult) {
        return toolResponse("edit_file", { path: "recover-fix.ts", content: "export const fixed = true;\n" });
      }
      return textResponse("已补齐 keep 路径与 CRLF 兼容断言。");
    }
    return textResponse("已处理完成。");
  }, ghBridge);

  try {
    const client = fx.browser();

    // A) Phase 2: QA rejection -> Coder fix -> Auto-distill SKILL.md artifact
    const ch = await client.request<{ room: { id: string } }>("/api/teams/channels", {
      title: "重启确认恢复",
      goal: "修复重启后合并确认丢失",
      projectId: fx.projectId,
    });
    await waitFor(async () => {
      const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(ch.room.id)}`);
      return view.room.status === "waiting_pr" && Boolean(view.room.ghPrNumber);
    }, 15_000);

    const viewAfterQa = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(ch.room.id)}`);
    expect(viewAfterQa.artifacts.some(a => a.kind === "skill" && a.title.includes("autocrlf-guard"))).toBe(true);

    // B) Phase 2: PR becomes CONFLICTING + receives a product/scope review comment -> auto-rebase + PM routing
    ghBridge.prMergeable = "CONFLICTING";
    ghBridge.prComments = [{
      id: "c-pm-1",
      author: "boss",
      body: "这个方案的需求范围可以再收敛一下，文案也精简一点",
      createdAt: new Date().toISOString(),
    }];
    await client.request(`/api/teams/channels/${encodeURIComponent(ch.room.id)}/sync-gh`, {});
    await waitFor(async () => {
      const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(ch.room.id)}`);
      return ghBridge.rebasedBranches.length >= 1
        && view.messages.some(m => m.authorId === "pm" && m.content.includes("已确认收敛范围"));
    }, 10_000);
    expect(ghBridge.postedPrComments.some(c => c.body.includes("林策"))).toBe(true);

    // C) Real-case fix: PM in 1v1 DM invokes propose_channel and returns clickable channel pill
    stage = "dm_propose";
    await client.request("/api/teams/rooms/dm%3Apm/messages", { content: "全员交给你" });
    await waitFor(async () => {
      const dm = await client.request<TeamRoomView>("/api/teams/rooms/dm%3Apm");
      return dm.messages.some(m => Boolean(m.deliverMeta?.channelId));
    }, 10_000);

    // D) Phase 3: Autonomy config & external GitHub Bug Issue auto-rescue (deduplicated)
    const configured = await client.request<TeamAutonomyConfig>("/api/teams/autonomy", {
      enabled: true,
      dailyMaxProposals: 2,
      quietHoursOnly: false,
    });
    expect(configured.enabled).toBe(true);

    ghBridge.openBugIssues = [{
      number: 77,
      title: "Sidebar badge flickers on reconnect",
      body: "Repro: reconnect SSE twice",
      url: "https://github.com/acme/alpha/issues/77",
      labels: ["bug"],
      updatedAt: new Date().toISOString(),
    }];
    const patrol1 = await client.request<{ ran: boolean; launchedChannels: { origin: string }[] }>("/api/teams/autonomy/patrol", {});
    expect(patrol1.ran).toBe(true);
    expect(patrol1.launchedChannels).toHaveLength(1);
    expect(patrol1.launchedChannels[0]?.origin).toBe("external_event");

    // Second patrol does not duplicate already-handled issue #77
    const patrol2 = await client.request<{ ran: boolean; launchedChannels: unknown[] }>("/api/teams/autonomy/patrol", {});
    expect(patrol2.launchedChannels).toHaveLength(0);

    // E) Phase 3: Dual-path race + blind QA evaluation
    stage = "race";
    const raced = await client.request<{ room: { id: string; mode?: string } }>("/api/teams/channels", {
      title: "双路径架构对比",
      goal: "比较两种状态缓存实现并盲评选优",
      projectId: fx.projectId,
      mode: "race",
    });
    expect(raced.room.mode).toBe("race");
    await waitFor(async () => {
      const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(raced.room.id)}`);
      return view.room.status === "waiting_pr" && view.messages.some(m => (m.deliverMeta?.raceCandidates?.length ?? 0) === 2);
    }, 15_000);

    const raceView = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(raced.room.id)}`);
    const raceMsg = raceView.messages.find(m => (m.deliverMeta?.raceCandidates?.length ?? 0) === 2);
    expect(raceMsg?.deliverMeta?.raceCandidates?.find(c => c.winner)?.label).toBe("B");
  } finally {
    await fx.dispose();
  }
}, 30_000);

test("Dogfood regression: interrupted running channels recover on startup and offline channels settle locally via /settle", async () => {
  const offlineGh = createMockGhBridge({
    async isAvailable() { return false; },
    async detectRepo() { return undefined; },
  });
  const fx = await teamsServerFixture(body => {
    const promptText = body.messages.map(m => typeof m.content === "string" ? m.content : "").join("\n");
    if (promptText.includes("当前隔离 Worktree 中完成最小")) {
      const hasToolResult = body.messages.some(m => m.role === "tool");
      if (!hasToolResult) {
        return toolResponse("edit_file", { path: "local-win.ts", content: "export const ok = true;\n" });
      }
      return textResponse("已在本地隔离分支创建 local-win.ts。");
    }
    return textResponse("验收通过，本地分支可合入。");
  }, offlineGh);

  try {
    const client = fx.browser();
    const ch = await client.request<{ room: { id: string } }>("/api/teams/channels", {
      title: "本地离线合入测试",
      goal: "新增 local-win.ts 并走本地结项",
      projectId: fx.projectId,
    });
    await waitFor(async () => {
      const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(ch.room.id)}`);
      return view.room.status === "waiting_pr" && Boolean(view.room.worktreeBranch);
    }, 15_000);

    // Local settle merges worktree branch cleanly into workspaceRoot and archives channel.
    const settled = await client.request<{ ok: boolean; room?: { status: string } }>(
      `/api/teams/channels/${encodeURIComponent(ch.room.id)}/settle`,
      { outcome: "merged" },
    );
    expect(settled.ok).toBe(true);
    expect(settled.room?.status).toBe("merged");
    const mergedFile = await readFile(join(fx.workspaceRoot, "local-win.ts"), "utf8");
    expect(mergedFile).toContain("export const ok = true");
  } finally {
    await fx.dispose();
  }
}, 20_000);

test("v2 Policy & Intent: allows read-only gh diagnostics, blocks gh mutations, and classifies doc vs code channels", () => {
  expect(isSafeReadOnlyTeamCommand("gh run view 123456 --log-failed")).toBe(true);
  expect(isSafeReadOnlyTeamCommand("gh run list --limit 5")).toBe(true);
  expect(isSafeReadOnlyTeamCommand("gh pr diff 42")).toBe(true);
  expect(isSafeReadOnlyTeamCommand("gh issue view 9")).toBe(true);
  expect(isSafeReadOnlyTeamCommand("gh status")).toBe(true);
  expect(isSafeReadOnlyTeamCommand("gh repo view")).toBe(true);

  expect(isSafeReadOnlyTeamCommand("gh pr merge 42 --squash")).toBe(false);
  expect(isSafeReadOnlyTeamCommand("gh issue create --title hi")).toBe(false);
  expect(isSafeReadOnlyTeamCommand("gh run view 123 && rm -rf /")).toBe(false);
  expect(isSafeReadOnlyTeamCommand("gh pr diff 1 | sh")).toBe(false);

  expect(classifyChannelIntent({
    title: "Alpha RSI 演进方案",
    goal: "不修改业务代码，先让全员共创 Alpha RSI 演进技术方案",
    worktreePath: "/wt",
    mode: "standard",
  })).toBe("doc");
  expect(classifyChannelIntent({
    title: "Alpha 架构演进方案",
    goal: "评估多 Agent 调度路线图与可行性分析",
    worktreePath: "/wt",
    mode: "standard",
  })).toBe("doc");
  expect(classifyChannelIntent({
    title: "急救 CI: CI",
    goal: "定位并修复主分支单测失败，跑绿后提 PR",
    worktreePath: "/wt",
    mode: "standard",
  })).toBe("code");
});

test("v2 Reliability: transient model error auto-retries once, persistent failure marks channel failed without waking QA", async () => {
  const ghBridge = createMockGhBridge();
  let mode: "transient" | "persistent" = "transient";
  let coderAttempts = 0;

  const fx = await teamsServerFixture(body => {
    const promptText = body.messages.map(m => typeof m.content === "string" ? m.content : "").join("\n");
    if (promptText.includes("请先只读快速勘察")) {
      return textResponse("方案：新增 retry-ok.ts 并通过单测验证。");
    }
    if (promptText.includes("当前隔离 Worktree 中完成最小")) {
      const hasToolResult = body.messages.some(m => m.role === "tool");
      if (!hasToolResult) {
        coderAttempts++;
        if (mode === "transient" && coderAttempts === 1) {
          return new Response(JSON.stringify({ error: { message: "transient model failure" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        if (mode === "persistent") {
          return new Response(JSON.stringify({ error: { message: "persistent model failure" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        return toolResponse("edit_file", { path: "retry-ok.ts", content: "export const retried = true;\n" });
      }
      return textResponse("已在隔离分支创建 retry-ok.ts。");
    }
    return textResponse("独立验收通过，变更干净。");
  }, ghBridge);

  try {
    const client = fx.browser();

    // A) Transient failure on Coder's first call -> 1x auto-retry succeeds -> PR opened
    const chOk = await client.request<{ room: { id: string } }>("/api/teams/channels", {
      title: "瞬断重试验证",
      goal: "新增 retry-ok.ts 并验证单测通过",
      projectId: fx.projectId,
    });
    await waitFor(async () => {
      const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(chOk.room.id)}`);
      return view.room.status === "waiting_pr" && Boolean(view.room.ghPrNumber);
    }, 15_000);
    expect(coderAttempts).toBe(2);

    // B) Persistent failure -> honestly fails channel, NEVER wakes QA on empty worktree!
    mode = "persistent";
    coderAttempts = 0;
    const chFail = await client.request<{ room: { id: string } }>("/api/teams/channels", {
      title: "持续失败诚实上报",
      goal: "修复模块异常并补测试",
      projectId: fx.projectId,
    });
    await waitFor(async () => {
      const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(chFail.room.id)}`);
      return view.room.status === "failed";
    }, 15_000);

    const failView = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(chFail.room.id)}`);
    expect(failView.room.status).toBe("failed");
    expect(failView.messages.some(m => m.authorId === "qa")).toBe(false);
    expect(failView.messages.some(m => m.authorKind === "system" && m.content.includes("实现阶段执行失败"))).toBe(true);
  } finally {
    await fx.dispose();
  }
}, 25_000);

test("v2 Lifecycle Abort: closing a channel mid-flight aborts active turns and never resurrects", async () => {
  const ghBridge = createMockGhBridge();
  let coderStarted = false;

  const fx = await teamsServerFixture(async body => {
    const promptText = body.messages.map(m => typeof m.content === "string" ? m.content : "").join("\n");
    if (promptText.includes("请先只读快速勘察")) {
      return textResponse("方案：准备改动 abort-test.ts。");
    }
    if (promptText.includes("当前隔离 Worktree 中完成最小")) {
      coderStarted = true;
      await Bun.sleep(600);
      return textResponse("不应在关闭后落库。");
    }
    return textResponse("验收通过。");
  }, ghBridge);

  try {
    const client = fx.browser();
    const ch = await client.request<{ room: { id: string } }>("/api/teams/channels", {
      title: "中途关闭防僵尸",
      goal: "修复僵尸流水线测试",
      projectId: fx.projectId,
    });

    await waitFor(() => coderStarted, 10_000);
    const settled = await client.request<{ ok: boolean; room?: { status: string } }>(
      `/api/teams/channels/${encodeURIComponent(ch.room.id)}/settle`,
      { outcome: "closed", reason: "取消任务" },
    );
    expect(settled.ok).toBe(true);
    expect(settled.room?.status).toBe("closed");

    // Wait beyond the delayed mock response to verify the closed channel never resurrects!
    await Bun.sleep(900);
    const afterView = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(ch.room.id)}`);
    expect(afterView.room.status).toBe("closed");
    expect(afterView.messages.some(m => m.authorId === "qa")).toBe(false);
    expect(afterView.messages.some(m => m.content.includes("不应在关闭后落库"))).toBe(false);
  } finally {
    await fx.dispose();
  }
}, 20_000);

test("v2 Adaptive Doc Channel + Hired Specialist + Consolidated proposal.md + Alfi Direct Channel Control", async () => {
  const ghBridge = createMockGhBridge();
  let alfiStep = 0;
  let capturedChannelId = "";

  const fx = await teamsServerFixture(body => {
    const promptText = body.messages.map(m => typeof m.content === "string" ? m.content : "").join("\n");

    // 1) HR hiring specialist 沈砚 via 2-tool virtual CLI (readSkill + run_cli)
    if (promptText.includes("以下是近期私聊记录") && promptText.includes("招一名 RSI")) {
      expect(body.tools.map(t => t.function.name).sort()).toEqual(["readSkill", "run_cli"]);
      const hasToolResult = body.messages.some(m => m.role === "tool");
      if (!hasToolResult) {
        return toolResponse("run_cli", {
          command: 'alphacode hr hire --name "沈砚" --role "RSI 架构研究专家" --bio "负责 Alpha RSI 架构演进、评估指标与安全闭环设计" --policy readonly_doc',
        });
      }
      return textResponse("已招聘 RSI 架构研究专家 沈砚 加入团队。");
    }

    // 2) Alfi direct channel inspection & directive flow (2-tool virtual CLI)
    if (promptText.includes("你是 Alfi") && promptText.includes("看看方案频道")) {
      expect(body.tools.map(t => t.function.name).sort()).toEqual(["readSkill", "run_cli"]);
      alfiStep++;
      if (alfiStep === 1) {
        return toolResponse("run_cli", { command: "alphacode team list" });
      }
      if (alfiStep === 2) {
        return toolResponse("run_cli", { command: `alphacode team read "${capturedChannelId}" --limit 10` });
      }
      if (alfiStep === 3) {
        return toolResponse("run_cli", {
          command: `alphacode team message "${capturedChannelId}" --text "请 @沈砚 补充一下分阶段灰度验收指标"`,
        });
      }
      return textResponse("我看过「Alpha RSI 演进方案」频道了，完整方案已沉淀，我也已经让沈砚补充灰度验收指标。");
    }

    // 3) Doc channel turns: PM -> 沈砚 -> Coder -> QA -> Directive follow-up
    if (promptText.includes("补充一下分阶段灰度验收指标") && !promptText.includes("你是 Alfi")) {
      return textResponse("沈砚补充：Phase 0 离线回放通过率 >= 95%，Phase 1 影子运行零回退。");
    }
    if (promptText.includes("这是一个方案/架构/调研类频道")) {
      return textResponse("框架已拆解：1) 自我评估回路 2) 沙箱隔离边界 3) 渐进式指标。");
    }
    if (promptText.includes("RSI 架构研究专家")) {
      return textResponse("沈砚架构建议：基于现有 runtime/trace 与 teams/taste 构建离线评测集 + 受控策略演进，不改核心业务路径。");
    }
    if (promptText.includes("核验前面方案的工程可行性")) {
      return textResponse("陈墨工程核验：可复用 coordinator.ts 隔离执行与 store.ts 持久化，P0 仅需只读遥测接入。");
    }
    if (promptText.includes("请独立审校这份纯方案/架构交付文档")) {
      return textResponse("苏柠评审通过：引用模块路径与风险控制清晰，无事实冲突。");
    }
    return textResponse("已处理。");
  }, ghBridge);

  try {
    const client = fx.browser();

    // Hire specialist 沈砚 via HR DM
    await client.request("/api/teams/rooms/dm%3Ahr/messages", { content: "帮我招一名 RSI 架构研究专家 沈砚" });
    await waitFor(async () => {
      const state = await client.request<TeamsStateView>("/api/teams/state");
      return state.employees.some(e => e.name === "沈砚");
    }, 10_000);
    const stateAfterHire = await client.request<TeamsStateView>("/api/teams/state");
    const specialist = stateAfterHire.employees.find(e => e.name === "沈砚");
    expect(specialist).toBeDefined();

    // Launch pure doc channel ("Alpha RSI 演进方案", explicitly no code edits!)
    const launched = await client.request<{ room: { id: string; worktreePath?: string } }>("/api/teams/channels", {
      title: "Alpha RSI 演进方案",
      goal: "不修改业务代码，由 PM、RSI 专家、研发和 QA 共创 Alpha RSI 演进技术方案",
      projectId: fx.projectId,
    });
    capturedChannelId = launched.room.id;
    expect(launched.room.worktreePath).toBeUndefined();

    await waitFor(async () => {
      const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(capturedChannelId)}`);
      if (view.room.status === "failed") {
        throw new Error(`Doc channel failed: ${view.messages.map(m => m.content).join(" | ")}`);
      }
      return view.room.status === "waiting_pr";
    }, 15_000);

    const docView = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(capturedChannelId)}`);
    // Zero GitHub Issue pollution for pure doc channels!
    expect(ghBridge.createdIssues).toHaveLength(0);
    // All 4 members (PM + hired specialist 沈砚 + Coder + QA) actively contributed!
    expect(docView.messages.some(m => m.authorId === "pm")).toBe(true);
    expect(docView.messages.some(m => m.authorId === specialist!.id)).toBe(true);
    expect(docView.messages.some(m => m.authorId === "coder")).toBe(true);
    expect(docView.messages.some(m => m.authorId === "qa")).toBe(true);

    // Consolidated proposal.md artifact created and readable via artifact preview HTTP API!
    const proposalArt = docView.artifacts.find(a => a.title.endsWith("-proposal.md"));
    expect(proposalArt?.path).toBeTruthy();
    const proposalDisk = await readFile(proposalArt!.path!, "utf8");
    expect(proposalDisk).toContain("沈砚");
    const proposalHttp = await client.request<{ artifact: { id: string }; content: string }>(
      `/api/teams/channels/${encodeURIComponent(capturedChannelId)}/artifacts/${encodeURIComponent(proposalArt!.id)}`,
    );
    expect(proposalHttp.artifact.id).toBe(proposalArt!.id);
    expect(proposalHttp.content).toContain("沈砚");

    // Alfi directly inspects & messages the existing channel (without going through HR!)
    await client.request("/api/personal/alfi/messages", { input: "帮我看看方案频道进展，顺便让沈砚补个灰度验收指标" });
    await waitFor(async () => {
      const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(capturedChannelId)}`);
      return view.messages.some(m => m.authorKind === "alfi" && m.content.includes("灰度验收指标"))
        && view.messages.some(m => m.authorId === specialist!.id && m.content.includes("95%"));
    }, 15_000);
  } finally {
    await fx.dispose();
  }
}, 25_000);

test("v2 Autonomy CI Patrol: root-cause deduplication opens 1 channel for 3 failures and merges repeat signals into active channel", async () => {
  const ghBridge = createMockGhBridge();
  ghBridge.failedCiRuns = [
    { id: 901, title: "fix: a", workflowName: "CI", headBranch: "main", url: "https://github.com/acme/alpha/actions/runs/901", createdAt: new Date().toISOString() },
    { id: 902, title: "fix: b", workflowName: "CI", headBranch: "main", url: "https://github.com/acme/alpha/actions/runs/902", createdAt: new Date().toISOString() },
    { id: 903, title: "fix: c", workflowName: "CI", headBranch: "main", url: "https://github.com/acme/alpha/actions/runs/903", createdAt: new Date().toISOString() },
  ];

  const fx = await teamsServerFixture(body => {
    const promptText = body.messages.map(m => typeof m.content === "string" ? m.content : "").join("\n");
    if (promptText.includes("当前隔离 Worktree 中完成最小")) {
      const hasToolResult = body.messages.some(m => m.role === "tool");
      if (!hasToolResult) {
        return toolResponse("edit_file", { path: "ci-fix.ts", content: "export const ciFixed = true;\n" });
      }
      return textResponse("已定位并修复 CI。");
    }
    return textResponse("CI 修复验收通过。");
  }, ghBridge);

  try {
    const client = fx.browser();
    await client.request<TeamAutonomyConfig>("/api/teams/autonomy", {
      enabled: true,
      dailyMaxProposals: 5,
      quietHoursOnly: false,
    });

    // Patrol 1 sees 3 failed runs on the same (CI, main) -> launches ONLY 1 channel!
    const patrol1 = await client.request<{ ran: boolean; launchedChannels: { roomId: string; title: string }[] }>("/api/teams/autonomy/patrol", {});
    expect(patrol1.ran).toBe(true);
    expect(patrol1.launchedChannels).toHaveLength(1);
    const activeRoomId = patrol1.launchedChannels[0]!.roomId;

    // Wait for channel to settle into waiting_pr (still active!)
    await waitFor(async () => {
      const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(activeRoomId)}`);
      return view.room.status === "waiting_pr";
    }, 15_000);

    // Patrol 2 sees a 4th failed run #904 on the same (CI, main) -> launches 0 new channels and merges signal into active channel!
    ghBridge.failedCiRuns = [
      { id: 904, title: "fix: d", workflowName: "CI", headBranch: "main", url: "https://github.com/acme/alpha/actions/runs/904", createdAt: new Date().toISOString() },
    ];
    const patrol2 = await client.request<{ ran: boolean; launchedChannels: unknown[] }>("/api/teams/autonomy/patrol", {});
    expect(patrol2.launchedChannels).toHaveLength(0);

    const activeView = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(activeRoomId)}`);
    expect(activeView.messages.some(m => m.authorKind === "system" && m.content.includes("Run #904"))).toBe(true);
  } finally {
    await fx.dispose();
  }
}, 25_000);

test("v2 Proactive Employee Initiative: multi-role rotation scouts real codebase, skips duplicates, launches proposal channel and notifies Alfi", async () => {
  const ghBridge = createMockGhBridge();
  const seenScouts: string[] = [];

  const fx = await teamsServerFixture(body => {
    const promptText = body.messages.map(m => typeof m.content === "string" ? m.content : "").join("\n");
    if (promptText.includes("【主动巡检 · 自主发掘 Idea】")) {
      const hasToolResult = body.messages.some(m => m.role === "tool");
      if (!hasToolResult) {
        return toolResponse("read_file", { path: "README.md" });
      }
      if (promptText.includes("团队中的成员：林策")) {
        seenScouts.push("pm");
        return textResponse(JSON.stringify({
          title: "优化空状态引导文案",
          goal: "基于 README.md 补齐首次打开项目时的空状态引导与测试。",
          mode: "standard",
        }));
      }
      if (promptText.includes("团队中的成员：陈墨")) {
        seenScouts.push("coder");
        return textResponse(JSON.stringify({
          title: "补齐异常重试单测",
          goal: "基于仓库现状新增边界重试用例并验证全部通过。",
          mode: "standard",
        }));
      }
      return textResponse("NONE");
    }
    if (promptText.includes("当前隔离 Worktree 中完成最小")) {
      const hasToolResult = body.messages.some(m => m.role === "tool");
      if (!hasToolResult) {
        return toolResponse("edit_file", { path: "proactive-idea.ts", content: "export const proactive = true;\n" });
      }
      return textResponse("已实现自驱改进并跑绿测试。");
    }
    return textResponse("已勘察并确认通过。");
  }, ghBridge);

  try {
    const client = fx.browser();
    await client.request<TeamAutonomyConfig>("/api/teams/autonomy", {
      enabled: true,
      dailyMaxProposals: 3,
      quietHoursOnly: false,
    });

    // First proactive idea patrol -> PM (林策) scouts README.md and launches proposal channel!
    const p1 = await client.request<{
      ran: boolean;
      launchedChannels: { roomId: string; title: string; origin: string; proposerId?: string; proposerName?: string }[];
    }>("/api/teams/autonomy/patrol", { force: true, preferIdea: true });
    expect(p1.ran).toBe(true);
    expect(p1.launchedChannels).toHaveLength(1);
    expect(p1.launchedChannels[0]?.origin).toBe("employee_proposal");
    expect(p1.launchedChannels[0]?.proposerId).toBe("pm");
    expect(p1.launchedChannels[0]?.proposerName).toBe("林策");

    // Second proactive idea patrol -> rotates to Coder (陈墨)!
    const p2 = await client.request<{
      ran: boolean;
      launchedChannels: { roomId: string; title: string; origin: string; proposerId?: string; proposerName?: string }[];
    }>("/api/teams/autonomy/patrol", { force: true, preferIdea: true });
    expect(p2.ran).toBe(true);
    expect(p2.launchedChannels).toHaveLength(1);
    expect(p2.launchedChannels[0]?.proposerId).toBe("coder");
    expect(p2.launchedChannels[0]?.proposerName).toBe("陈墨");
    expect(seenScouts).toEqual(["pm", "coder"]);

    // Verify Alfi received proactive initiative notice!
    const alfi = await client.request<{ messages: { role: string; text: string }[] }>("/api/personal/alfi");
    expect(alfi.messages.some(m => m.text.includes("林策") && m.text.includes("优化空状态引导文案"))).toBe(true);

    // Wait for both launched channels to settle cleanly before dispose
    for (const ch of [...p1.launchedChannels, ...p2.launchedChannels]) {
      await waitFor(async () => {
        const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(ch.roomId)}`);
        return view.room.status === "waiting_pr" || view.room.status === "failed";
      }, 15_000);
    }

    // Project allowlist restricts which projects are patrolled
    const scoped = await client.request<TeamAutonomyConfig>("/api/teams/autonomy", {
      projectIds: ["other-project-only"],
    });
    expect(scoped.projectIds).toEqual(["other-project-only"]);
    const skippedPatrol = await client.request<{ ran: boolean; skippedReason?: string }>("/api/teams/autonomy/patrol", {
      force: true,
      preferIdea: true,
    });
    expect(skippedPatrol.ran).toBe(false);
    expect(skippedPatrol.skippedReason).toBe("no_registered_projects");

    // DELETE /api/teams/channels/:id removes channel + worktree + artifacts + worklog entries cleanly
    const delTargetId = p1.launchedChannels[0]!.roomId;
    const deleted = await client.request<{ ok: boolean }>(
      `/api/teams/channels/${encodeURIComponent(delTargetId)}`,
      undefined,
      undefined,
      "DELETE",
    );
    expect(deleted.ok).toBe(true);
    const stateAfterDel = await client.request<TeamsStateView>("/api/teams/state");
    expect(stateAfterDel.channelGroups.flatMap(g => g.channels).some(c => c.id === delTargetId)).toBe(false);
    const coderProfAfterDel = await client.request<TeamEmployeeProfileView>("/api/teams/employees/coder/profile");
    expect(coderProfAfterDel.worklog.some(w => w.roomId === delTargetId)).toBe(false);
  } finally {
    await fx.dispose();
  }
}, 25_000);

test("v2 HR DM Reliability: model error in HR DM surfaces honest system error instead of fake '已处理完成。'", async () => {
  const ghBridge = createMockGhBridge();
  const fx = await teamsServerFixture(() => {
    return new Response(JSON.stringify({ error: { message: "upstream rate limit" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }, ghBridge);

  try {
    const client = fx.browser();
    await client.request("/api/teams/rooms/dm%3Ahr/messages", { content: "看看现在团队状态" });
    await waitFor(async () => {
      const dm = await client.request<TeamRoomView>("/api/teams/rooms/dm%3Ahr");
      return dm.messages.some(m => m.authorKind === "system" && m.content.includes("回复失败"));
    }, 10_000);
    const dm = await client.request<TeamRoomView>("/api/teams/rooms/dm%3Ahr");
    expect(dm.messages.some(m => m.authorId === "hr" && m.content === "已处理完成。")).toBe(false);
  } finally {
    await fx.dispose();
  }
}, 15_000);

test("Team telemetry & turn-budget pure helpers format trace summaries, tool details, and enforce maxTurns", () => {
  expect(hasTurnBudget({ turnsUsed: 0, maxTurns: 16 })).toBe(true);
  expect(hasTurnBudget({ turnsUsed: 15, maxTurns: 16 })).toBe(true);
  expect(hasTurnBudget({ turnsUsed: 16, maxTurns: 16 })).toBe(false);
  expect(hasTurnBudget({ turnsUsed: 20, maxTurns: 16 })).toBe(false);
  expect(hasTurnBudget({ turnsUsed: 5, maxTurns: 0 })).toBe(true);

  expect(formatTraceSummary(0, 1250)).toBe("1.3s");
  expect(formatTraceSummary(1, 2400)).toBe("1 tool · 2.4s");
  expect(formatTraceSummary(4, 65_000)).toBe("4 tools · 1m5s");

  expect(summarizeToolDetail({ path: "src/teams/coordinator.ts" })).toBe("src/teams/coordinator.ts");
  expect(summarizeToolDetail({ command: "bun   test   apps/alphacode-app-server/test/teams.test.ts" })).toBe("bun test apps/alphacode-app-server/test/teams.test.ts");
  const clipped = summarizeToolDetail({ target: "a".repeat(80) });
  expect(clipped?.length).toBe(62);
  expect(clipped?.endsWith("…")).toBe(true);
});

test("Channel cancel, resume, traceSummary telemetry, and live worktree preview diff artifact", async () => {
  const ghBridge = createMockGhBridge();
  let holdCoder = true;
  let releaseCoder: (() => void) | undefined;
  let wroteFile = false;

  const fx = await teamsServerFixture(async body => {
    const sys = String(body.messages.find(m => m.role === "system")?.content ?? "");
    const user = String(body.messages.filter(m => m.role === "user").map(m => m.content).join("\n"));

    if (sys.includes("团队中的成员：林策")) {
      return textResponse("方案：在 telemetry-note.ts 追加团队状态说明并验证。");
    }
    if (sys.includes("团队中的成员：陈墨")) {
      if (holdCoder) {
        await new Promise<void>(resolve => {
          releaseCoder = resolve;
          setTimeout(resolve, 4000);
        });
        return textResponse("cancelled turn");
      }
      if (!wroteFile && !body.messages.some(m => m.role === "tool")) {
        wroteFile = true;
        return toolResponse("edit_file", {
          path: "telemetry-note.ts",
          content: "export const telemetry = 'active';\n",
        });
      }
      return textResponse("已在隔离 worktree 新增 telemetry-note.ts 并完成检查。");
    }
    if (sys.includes("团队中的成员：苏柠") && user.includes("验收")) {
      return textResponse("独立核验通过，telemetry-note.ts 改动清晰。");
    }
    return textResponse("已完成。");
  }, ghBridge);

  try {
    const client = fx.browser();
    const launched = await client.request<{ room: { id: string } }>("/api/teams/channels", {
      title: "补充团队遥测说明",
      goal: "实现 README.md 团队遥测说明更新并提 PR",
      projectId: fx.projectId,
    });
    const roomId = launched.room.id;

    // Wait until coder is actively running (held) so we can verify live activeActivity & cancel!
    await waitFor(async () => {
      const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
      return view.busy && view.activeActivity?.employeeId === "coder" && view.activeActivity?.stage === "implement";
    }, 10_000);

    // Pause/stop active channel without destroying worktree
    const cancelled = await client.request<{ ok: boolean; room?: TeamRoomView }>(
      `/api/teams/channels/${encodeURIComponent(roomId)}/cancel`,
      {},
    );
    expect(cancelled.ok).toBe(true);
    expect(cancelled.room?.room.status).toBe("waiting_pr");
    expect(cancelled.room?.room.worktreeBranch).toBeTruthy();
    expect(cancelled.room?.messages.some(m => m.authorKind === "system" && m.content.includes("已手动暂停"))).toBe(true);

    holdCoder = false;
    releaseCoder?.();

    // Resume channel and wait for full delivery!
    const resumed = await client.request<{ ok: boolean; room?: TeamRoomView }>(
      `/api/teams/channels/${encodeURIComponent(roomId)}/resume`,
      { directive: "继续完成 README 更新与验收" },
    );
    expect(resumed.ok).toBe(true);

    await waitFor(async () => {
      const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
      return !view.busy && view.room.status === "waiting_pr" && Boolean(view.room.ghPrNumber);
    }, 15_000);

    const finalView = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
    // Verify per-turn traceSummary was persisted on employee messages
    const employeeMsgs = finalView.messages.filter(m => m.authorKind === "employee" && m.traceSummary);
    expect(employeeMsgs.length).toBeGreaterThanOrEqual(2);
    expect(employeeMsgs.some(m => m.authorId === "coder" && m.traceSummary?.includes("tool"))).toBe(true);

    // Verify live worktree diff preview artifact is readable via /artifacts/:artifactId
    const previewArtifact = finalView.artifacts.find(a => a.kind === "preview");
    expect(previewArtifact).toBeTruthy();
    const diffLoaded = await client.request<{ artifact: { id: string }; content: string }>(
      `/api/teams/channels/${encodeURIComponent(roomId)}/artifacts/${encodeURIComponent(previewArtifact!.id)}`,
    );
    expect(diffLoaded.content).toContain("telemetry-note.ts");
    expect(diffLoaded.content).toContain("export const telemetry = 'active';");
    expect(diffLoaded.content).toContain("```diff");
  } finally {
    releaseCoder?.();
    await fx.dispose();
  }
}, 25_000);
