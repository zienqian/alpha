import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatRuntime } from "../src/chat/contracts";
import type { AppConfig } from "../src/config";
import type { GlobalDefaults } from "../src/global-config";
import { startServer } from "../src/server/server";
import { createClient } from "../src/server/transport";
import type { TeamEmployeeRecord, TeamRoomRecord, TeamRoomView, TeamsStateView } from "../src/teams/contracts";
import type { GhBridge } from "../src/teams/gh-bridge";
import { createEmployeeSessionPool, deterministicTeamSessionId } from "../src/teams/session-pool";
import { parseChannelMentions, planChannelTopology, resolveModelForTier, routeChannelMessage, selectDeltaTranscript } from "../src/teams/router";
import { mergeBlackboardPatch } from "../src/teams/native-tools";
import { waitFor } from "./helpers";

function createMinimalGhBridge(): GhBridge {
  return {
    async isAvailable() { return false; },
    async detectRepo() { return undefined; },
    async createIssue() { return undefined; },
    async pushAndCreatePr() { return undefined; },
    async inspectPr() { return undefined; },
    async mergePr() { return { ok: true, detail: "merged" }; },
    async closePr() { return { ok: true, detail: "closed" }; },
    async commentOnPr() { return true; },
  };
}

function sseJson(chunks: unknown[]): Response {
  const payload = `${chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function textResponse(text: string): Response {
  return sseJson([
    { id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 8 } },
  ]);
}

function toolCallResponse(name: string, args: Record<string, unknown>, id = "call_1"): Response {
  return sseJson([
    {
      id: "c_tool",
      choices: [{
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
        },
        finish_reason: null,
      }],
    },
    { id: "c_tool", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 12, completion_tokens: 8 } },
  ]);
}

const SAMPLE_EMPLOYEES: TeamEmployeeRecord[] = [
  { id: "hr", name: "HR", initial: "HR", role: "人才官", avatarTone: "hr", bio: "人事", isHr: true, isCore: true, status: "active", modelTier: "fast", toolPolicy: "hr_admin", mountedSkills: [], dmRoomId: "dm:hr", lastActiveAt: "2026-12-17T00:00:00Z", createdAt: "2026-12-17T00:00:00Z" },
  { id: "pm", name: "林策", initial: "策", role: "产品", avatarTone: "violet", bio: "需求与产品方案", isHr: false, isCore: true, status: "active", modelTier: "fast", toolPolicy: "readonly_doc", mountedSkills: [], dmRoomId: "dm:pm", lastActiveAt: "2026-12-17T00:00:00Z", createdAt: "2026-12-17T00:00:00Z" },
  { id: "coder", name: "陈墨", initial: "墨", role: "研发", avatarTone: "sky", bio: "代码实现与修复", isHr: false, isCore: true, status: "active", modelTier: "coding", toolPolicy: "coding_worktree", mountedSkills: [], dmRoomId: "dm:coder", lastActiveAt: "2026-12-17T00:00:00Z", createdAt: "2026-12-17T00:00:00Z" },
  { id: "qa", name: "苏柠", initial: "柠", role: "QA", avatarTone: "emerald", bio: "单测回归与边界验收", isHr: false, isCore: true, status: "active", modelTier: "reasoning", toolPolicy: "qa_verify", mountedSkills: [], dmRoomId: "dm:qa", lastActiveAt: "2026-12-17T00:00:00Z", createdAt: "2026-12-17T00:00:00Z" },
  { id: "arch", name: "沈砚", initial: "砚", role: "架构师", avatarTone: "amber", bio: "分布式并发与性能架构", isHr: false, isCore: false, status: "active", modelTier: "reasoning", toolPolicy: "readonly_doc", mountedSkills: [], dmRoomId: "dm:arch", lastActiveAt: "2026-12-17T00:00:00Z", createdAt: "2026-12-17T00:00:00Z" },
];

const SAMPLE_ROOM: TeamRoomRecord = {
  id: "ch-test",
  kind: "channel",
  title: "测试频道",
  goal: "优化频道流式体验",
  origin: "user",
  status: "waiting_pr",
  memberIds: ["pm", "coder", "qa"],
  artifacts: [],
  turnsUsed: 0,
  maxTurns: 16,
  createdAt: "2026-12-17T00:00:00Z",
  updatedAt: "2026-12-17T00:00:00Z",
};

describe("Agent Teams v3 — Pure Engine Units", () => {
  test("resolveModelForTier honors profiles, provider catalogs, and reasoningEffort fallback", () => {
    const base: AppConfig = {
      workspaceRoot: "/tmp",
      databasePath: "/tmp/db",
      modelId: "claude-sonnet-4",
      providerId: "anthropic",
      baseURL: "https://api.example.com",
      apiKeyEnv: "API_KEY",
      noAuth: true,
      permissionMode: "full",
    };

    const defaults: GlobalDefaults = {
      providers: {
        anthropic: {
          id: "anthropic",
          name: "Anthropic",
          adapter: "anthropic-messages",
          baseURL: "https://api.example.com",
          authKind: "env",
          models: [
            { id: "claude-haiku-4" },
            { id: "claude-sonnet-4" },
            { id: "claude-opus-4" },
          ],
        },
      },
    };

    expect(resolveModelForTier(base, "fast", defaults).config.modelId).toBe("claude-haiku-4");
    expect(resolveModelForTier(base, "fast", defaults).config.reasoningEffort).toBe("low");
    expect(resolveModelForTier(base, "reasoning", defaults).config.modelId).toBe("claude-opus-4");
    expect(resolveModelForTier(base, "reasoning", defaults).config.reasoningEffort).toBe("high");
    expect(resolveModelForTier(base, "coding", defaults).config.modelId).toBe("claude-sonnet-4");

    // Explicit profile overrides catalog
    const withProfile: GlobalDefaults = {
      ...defaults,
      profiles: { fast: { modelId: "custom-flash-model", reasoningEffort: "minimal" } },
    };
    const fastResolved = resolveModelForTier(base, "fast", withProfile);
    expect(fastResolved.config.modelId).toBe("custom-flash-model");
    expect(fastResolved.config.reasoningEffort).toBe("minimal");
  });

  test("createEmployeeSessionPool reuses warm runtimes, tracks cursors, and bumps generation on recycle", async () => {
    const pool = createEmployeeSessionPool({ maxWarmEntries: 4 });
    let createdCount = 0;
    let closedCount = 0;
    const makeFakeRuntime = (): ChatRuntime => ({
      close: async () => { closedCount++; },
    } as unknown as ChatRuntime);

    const key = { roomId: "ch-1", employeeId: "coder", cwd: "/repo", policy: "coding_worktree", modelKey: "m1" };
    const expectedBase = deterministicTeamSessionId(key);

    const lease1 = await pool.acquire(key, async () => { createdCount++; return makeFakeRuntime(); });
    expect(lease1.reused).toBe(false);
    expect(lease1.sessionId).toBe(expectedBase);
    await lease1.release({ healthy: true, lastSeenMessageId: "msg-10" });

    // Second turn reuses exact same warm runtime & sessionId!
    const lease2 = await pool.acquire(key, async () => { createdCount++; return makeFakeRuntime(); });
    expect(lease2.reused).toBe(true);
    expect(lease2.sessionId).toBe(expectedBase);
    expect(lease2.lastSeenMessageId).toBe("msg-10");
    expect(createdCount).toBe(1);

    // Unhealthy release recycles runtime & bumps generation on next acquire (no SQLite sessionId collision!)
    await lease2.release({ healthy: false });
    expect(closedCount).toBe(1);

    const lease3 = await pool.acquire(key, async () => { createdCount++; return makeFakeRuntime(); });
    expect(lease3.reused).toBe(false);
    expect(lease3.sessionId).toBe(`${expectedBase}-g2`);
    expect(createdCount).toBe(2);

    // Evicting while in-use defers close until release
    await pool.evictRoom("ch-1");
    expect(closedCount).toBe(1);
    await lease3.release({ healthy: true });
    expect(closedCount).toBe(2);

    await pool.closeAll();
  });

  test("parseChannelMentions & routeChannelMessage handle @everyone, multi-@mention auto-invite, and parallel heuristic routing", async () => {
    const allMention = parseChannelMentions("@everyone 请同步下进度", SAMPLE_EMPLOYEES, SAMPLE_ROOM.memberIds);
    expect(allMention.broadcastAll).toBe(true);
    expect(allMention.targets.map(e => e.id)).toEqual(["pm", "coder", "qa"]);

    const multiMention = parseChannelMentions("@林策 @沈砚 你们一起评估下架构方案", SAMPLE_EMPLOYEES, SAMPLE_ROOM.memberIds);
    expect(multiMention.broadcastAll).toBe(false);
    expect(multiMention.targets.map(e => e.id)).toEqual(["pm", "arch"]);
    expect(multiMention.newlyInvited.map(e => e.id)).toEqual(["arch"]);

    const routeEveryone = await routeChannelMessage({
      room: SAMPLE_ROOM,
      content: "@所有人 汇报一下",
      isDoc: true,
      allActiveEmployees: SAMPLE_EMPLOYEES,
      roomMembers: SAMPLE_EMPLOYEES.slice(1, 4),
    });
    expect(routeEveryone.mode).toBe("parallel");
    expect(routeEveryone.targets.map(t => t.id)).toEqual(["pm", "coder", "qa"]);

    const routeMultiAngle = await routeChannelMessage({
      room: SAMPLE_ROOM,
      content: "帮我看一下产品方案和代码实现风险",
      isDoc: true,
      allActiveEmployees: SAMPLE_EMPLOYEES,
      roomMembers: SAMPLE_EMPLOYEES.slice(1, 4),
    });
    expect(routeMultiAngle.mode).toBe("parallel");
    expect(routeMultiAngle.targets.map(t => t.id)).toContain("pm");
    expect(routeMultiAngle.targets.map(t => t.id)).toContain("coder");
  });

  test("selectDeltaTranscript returns only unseen delta messages for warm sessions and mergeBlackboardPatch merges cleanly", () => {
    const msgs = [
      { id: "m1", roomId: "ch-1", authorKind: "user" as const, authorId: "user", content: "old 1", createdAt: "2026-12-17T00:00:01Z" },
      { id: "m2", roomId: "ch-1", authorKind: "employee" as const, authorId: "pm", content: "old 2", createdAt: "2026-12-17T00:00:02Z" },
      { id: "m3", roomId: "ch-1", authorKind: "user" as const, authorId: "user", content: "new delta", createdAt: "2026-12-17T00:00:03Z" },
    ];
    const delta = selectDeltaTranscript({
      messages: msgs,
      lastSeenMessageId: "m2",
      reusedSession: true,
      resolveAuthorName: m => m.authorId,
    });
    expect(delta.transcript).toBe("user：new delta");
    expect(delta.latestMessageId).toBe("m3");

    const bb1 = mergeBlackboardPatch(undefined, {
      summary: "初步共识",
      upsertTasks: [{ id: "t1", title: "调研", ownerId: "pm", status: "in_progress" }],
      addDecisions: ["采用持久 Session"],
      addKeyFiles: ["src/teams/coordinator.ts"],
    });
    const bb2 = mergeBlackboardPatch(bb1, {
      upsertTasks: [
        { id: "t1", title: "调研", status: "done" },
        { id: "t2", title: "编码", ownerId: "coder", status: "in_progress" },
      ],
      addDecisions: ["采用持久 Session", "支持并行流式"],
    });
    expect(bb2.tasks).toHaveLength(2);
    expect(bb2.tasks[0]?.status).toBe("done");
    expect(bb2.tasks[0]?.ownerId).toBe("pm");
    expect(bb2.decisions).toEqual(["采用持久 Session", "支持并行流式"]);
    expect(bb2.keyFiles).toEqual(["src/teams/coordinator.ts"]);
  });
});

describe("Agent Teams v3 — End-to-End Swarm, Native Tools, Approvals & Routines", () => {
  test("Parallel @everyone fan-out, native blackboard + handoff chaining, inline approval card, and routines lifecycle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alphacode-teams-v3-"));
    const workspaceRoot = join(dir, "repo");
    mkdirSync(workspaceRoot, { recursive: true });
    const ghBridge = createMinimalGhBridge();

    let calledBlackboardAndHandoff = false;
    let calledApproval = false;
    let sawWarmSessionHistoryOnTurn2 = false;

    const server = await startServer({
      directory: dir,
      configDirectory: join(dir, "config"),
      databasePath: join(dir, "sessions.db"),
      port: 0,
      teamsGhBridge: ghBridge,
      personalProvider: () => ({
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            stream?: boolean;
            messages: { role: string; content: unknown }[];
          };
          if (!body.stream) {
            return Response.json({ choices: [{ message: { content: "Team" }, finish_reason: "stop" }] });
          }
          const sys = String(body.messages.find(m => m.role === "system")?.content ?? "");
          const userMsgs = body.messages.filter(m => m.role === "user").map(m => String(m.content));
          const allUser = userMsgs.join("\n");
          const lastUser = userMsgs.at(-1) ?? "";
          const toolMsgs = body.messages.filter(m => m.role === "tool").map(m => String(m.content));

          // Scenario A: Native team_blackboard_update + team_handoff chaining (runs on warm reused PM session!)
          if (sys.includes("团队中的成员：林策") && lastUser.includes("更新黑板并交棒给陈墨")) {
            if (allUser.includes("请先只读快速勘察")) sawWarmSessionHistoryOnTurn2 = true;
            if (!calledBlackboardAndHandoff) {
              calledBlackboardAndHandoff = true;
              return toolCallResponse("team_blackboard_update", {
                summary: "已达成共识：接入流式协议与持久会话",
                tasks: [{ id: "stream", title: "流式多智能体改造", ownerId: "coder", status: "in_progress" }],
                decisions: ["采用增量事件与持久化池"],
                keyFiles: ["apps/alphacode-app-server/src/teams/coordinator.ts"],
              }, "call_bb");
            }
            if (toolMsgs.length === 1) {
              return toolCallResponse("team_handoff", {
                targetEmployeeIds: ["coder"],
                brief: "请陈墨接棒评估流式改造的工程改动范围。",
                parallel: true,
              }, "call_ho");
            }
            return textResponse("黑板已更新，已正式交棒给陈墨推进。");
          }

          if (sys.includes("团队中的成员：陈墨") && lastUser.includes("接棒评估流式改造")) {
            return textResponse("陈墨已接棒收到，确认只需改造 coordinator 与前端流式组件。");
          }

          // Scenario B: Inline approval card via native team_request_approval!
          if (sys.includes("团队中的成员：陈墨") && lastUser.includes("申请高风险操作审批")) {
            if (!calledApproval) {
              calledApproval = true;
              return toolCallResponse("team_request_approval", {
                actionKind: "external",
                title: "执行外部发布脚本",
                detail: "将更新生产环境频道配置，需要老板确认。",
                command: "bun run deploy:channels",
              }, "call_appr");
            }
            const approved = toolMsgs.some(t => t.includes('"approved":true'));
            return textResponse(approved ? "老板已批准，外部发布流程已完成。" : "老板已拒绝，已取消操作。");
          }

          // Scenario C: @everyone parallel fan-out!
          if (lastUser.includes("并行同步各角色观点")) {
            if (sys.includes("团队中的成员：林策")) return textResponse("林策观点：产品体验优先零黑盒等待。");
            if (sys.includes("团队中的成员：陈墨")) return textResponse("陈墨观点：技术上启用 Session Pool 保缓存。");
            if (sys.includes("团队中的成员：苏柠")) return textResponse("苏柠观点：补充端到端并发与审批回归测试。");
          }

          // Initial doc channel run
          if (lastUser.includes("请先只读快速勘察")) {
            return textResponse("林策初步方案：构建流式多智能体频道。");
          }
          if (lastUser.includes("评审这份纯方案") || lastUser.includes("请独立审校这份纯方案")) {
            return textResponse("苏柠审校通过，方案结构清晰。");
          }

          return textResponse("已收到并完成处理。");
        },
      }),
    });

    try {
      const client = createClient(server);
      await Bun.write(join(workspaceRoot, "README.md"), "# test\n");
      const config: AppConfig = {
        workspaceRoot,
        databasePath: join(dir, "sessions.db"),
        configDirectory: join(dir, "config"),
        modelId: "mock-model",
        baseURL: "https://mock.local/v1",
        apiKeyEnv: "UNUSED",
        noAuth: true,
        skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
      };
      const connected = await client.request<{ session: { projectId: string } }>("/api/connect", { config });
      const projectId = connected.session.projectId;

      // 1) Launch a doc channel (parallel fan-out)
      const created = await client.request<{ room: { id: string } }>("/api/teams/channels", {
        title: "纯方案：v3 丝滑频道演进",
        goal: "输出纯方案与演进路线，不改代码",
        projectId,
      });
      const roomId = created.room.id;

      await waitFor(async () => {
        const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
        return !view.busy && view.room.status === "waiting_pr";
      }, 15_000);

      // Verify initial blackboard was automatically seeded by PM!
      const afterInit = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
      expect(afterInit.blackboard?.tasks.length).toBeGreaterThanOrEqual(2);

      // 2) Test native team_blackboard_update + team_handoff chaining!
      await client.request(`/api/teams/rooms/${encodeURIComponent(roomId)}/messages`, {
        content: "@林策 请更新黑板并交棒给陈墨",
      });
      await waitFor(async () => {
        const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
        return !view.busy && view.messages.some(m => m.authorId === "coder" && m.content.includes("陈墨已接棒收到"));
      }, 15_000);

      const afterHandoff = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
      expect(sawWarmSessionHistoryOnTurn2).toBe(true);
      expect(afterHandoff.blackboard?.summary).toContain("流式协议与持久会话");
      expect(afterHandoff.blackboard?.decisions).toContain("采用增量事件与持久化池");
      expect(afterHandoff.messages.some(m => m.authorId === "pm" && m.handoffTo?.includes("coder"))).toBe(true);
      expect(afterHandoff.messages.some(m => m.authorId === "pm" && (m.traceSteps?.length ?? 0) >= 2)).toBe(true);

      // 3) Test @everyone parallel fan-out!
      await client.request(`/api/teams/rooms/${encodeURIComponent(roomId)}/messages`, {
        content: "@everyone 并行同步各角色观点",
      });
      await waitFor(async () => {
        const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
        return !view.busy
          && view.messages.some(m => m.content.includes("林策观点"))
          && view.messages.some(m => m.content.includes("陈墨观点"))
          && view.messages.some(m => m.content.includes("苏柠观点"));
      }, 15_000);

      // 4) Test inline Approval Card via native team_request_approval + REST resolution!
      await client.request(`/api/teams/rooms/${encodeURIComponent(roomId)}/messages`, {
        content: "@陈墨 请申请高风险操作审批",
      });
      await waitFor(async () => {
        const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
        return (view.pendingApprovals?.length ?? 0) === 1;
      }, 10_000);

      const stateWithApproval = await client.request<TeamsStateView>("/api/teams/state");
      const chSummary = stateWithApproval.channelGroups.flatMap(g => g.channels).find(c => c.id === roomId);
      expect(chSummary?.pendingApprovalCount).toBe(1);

      const roomWithApproval = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
      const approval = roomWithApproval.pendingApprovals?.[0];
      expect(approval).toBeTruthy();
      if (!approval) throw new Error("expected pending approval");
      expect(approval.title).toBe("执行外部发布脚本");
      expect(approval.command).toBe("bun run deploy:channels");

      const approvedRes = await client.request<{ ok: boolean }>(
        `/api/teams/channels/${encodeURIComponent(roomId)}/approvals/${encodeURIComponent(approval.id)}`,
        { decision: "approve" },
      );
      expect(approvedRes.ok).toBe(true);

      await waitFor(async () => {
        const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
        return !view.busy && view.messages.some(m => m.authorId === "coder" && m.content.includes("老板已批准"));
      }, 15_000);

      // 5) Test Routines CRUD + Run!
      const createdRoutine = await client.request<{ routine: { id: string; name: string } }>("/api/teams/routines", {
        name: "每日架构巡检",
        goal: "只读检查频道架构与性能瓶颈，不改业务代码",
        projectId,
        schedule: "daily",
        sourceRoomId: roomId,
      });
      expect(createdRoutine.routine.name).toBe("每日架构巡检");

      const roomAfterRoutine = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(roomId)}`);
      expect(roomAfterRoutine.routines?.some(r => r.id === createdRoutine.routine.id)).toBe(true);

      const runRes = await client.request<{ ok: boolean; room?: { id: string } }>(
        `/api/teams/routines/${encodeURIComponent(createdRoutine.routine.id)}/run`,
        {},
      );
      expect(runRes.ok).toBe(true);
      expect(runRes.room?.id).toBeTruthy();

      // Clean delete routine
      const delRes = await client.request<{ ok: boolean }>(
        `/api/teams/routines/${encodeURIComponent(createdRoutine.routine.id)}`,
        undefined,
        undefined,
        "DELETE",
      );
      expect(delRes.ok).toBe(true);

      // 6) Test direct_answer adaptive topology + strict room.memberIds enforcement (no uninvited PM!)
      const quickRoom = await client.request<{ room: TeamRoomRecord }>("/api/teams/channels", {
        title: "解释一下 session-pool 怎么复用热会话",
        goal: "解释一下 session-pool 怎么复用热会话，不改业务代码",
        projectId,
        memberIds: ["coder"],
      });
      await waitFor(async () => {
        const view = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(quickRoom.room.id)}`);
        return !view.busy && view.room.status === "waiting_pr";
      }, 15_000);
      const quickView = await client.request<TeamRoomView>(`/api/teams/rooms/${encodeURIComponent(quickRoom.room.id)}`);
      expect(quickView.messages.some(m => m.authorId === "coder")).toBe(true);
      expect(quickView.messages.some(m => m.authorId === "pm")).toBe(false);
      expect(quickView.messages.some(m => m.authorId === "qa")).toBe(false);
      expect(quickView.artifacts.some(a => a.title.endsWith("-spec.md"))).toBe(false);

      // 7) Test lightweight room SSE stream emits initial full snapshot and activity deltas
      const sseController = new AbortController();
      const sseResp = await fetch(`${server.origin}/api/teams/rooms/${encodeURIComponent(quickRoom.room.id)}/events`, {
        headers: { Authorization: `Bearer ${server.token}`, Accept: "text/event-stream" },
        signal: sseController.signal,
      });
      expect(sseResp.ok).toBe(true);
      const reader = sseResp.body?.getReader();
      expect(reader).toBeTruthy();
      const firstChunk = reader ? await reader.read() : undefined;
      const firstText = firstChunk?.value ? new TextDecoder().decode(firstChunk.value) : "";
      expect(firstText).toContain(`"id":"${quickRoom.room.id}"`);
      sseController.abort();
      await reader?.cancel().catch(() => undefined);

      // 8) Live channel member invite & remove (and last-member protection)
      const invited = await client.request<{ ok: boolean; room?: TeamRoomView }>(
        `/api/teams/channels/${encodeURIComponent(quickRoom.room.id)}/members`,
        { employeeId: "pm" },
      );
      expect(invited.ok).toBe(true);
      expect(invited.room?.members.some(m => m.id === "pm")).toBe(true);

      const removed = await client.request<{ ok: boolean; room?: TeamRoomView }>(
        `/api/teams/channels/${encodeURIComponent(quickRoom.room.id)}/members/pm`,
        undefined,
        undefined,
        "DELETE",
      );
      expect(removed.ok).toBe(true);
      expect(removed.room?.members.some(m => m.id === "pm")).toBe(false);

      // Removing the last remaining member must be rejected
      const lastResp = await fetch(`${server.origin}/api/teams/channels/${encodeURIComponent(quickRoom.room.id)}/members/coder`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${server.token}` },
      });
      expect(lastResp.status).toBe(400);
      const lastBody = await lastResp.json() as { ok?: boolean };
      expect(lastBody.ok).toBe(false);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("planChannelTopology chooses lightest effective harness per task shape", () => {
    const base = { title: "测试", goal: "测试", mode: "standard" as const };
    expect(planChannelTopology({
      room: { ...base, mode: "race" },
      deliveryKind: "code",
      members: SAMPLE_EMPLOYEES,
    }).topology).toBe("tournament_race");

    expect(planChannelTopology({
      room: base,
      deliveryKind: "code",
      members: SAMPLE_EMPLOYEES,
    }).topology).toBe("build_verify");

    expect(planChannelTopology({
      room: { ...base, title: "解释一下路由机制", goal: "怎么工作的" },
      deliveryKind: "doc",
      members: SAMPLE_EMPLOYEES,
    }).topology).toBe("direct_answer");

    expect(planChannelTopology({
      room: { ...base, title: "架构演进方案", goal: "输出 RFC 方案" },
      deliveryKind: "doc",
      members: SAMPLE_EMPLOYEES.slice(1, 2),
    }).topology).toBe("direct_answer");

    expect(planChannelTopology({
      room: { ...base, title: "架构演进方案", goal: "输出 RFC 方案" },
      deliveryKind: "doc",
      members: SAMPLE_EMPLOYEES,
    }).topology).toBe("parallel_research");
  });
});
