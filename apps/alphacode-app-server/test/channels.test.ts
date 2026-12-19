import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChannelCommandInterceptor, executeChannelCli } from "../src/channels/ch-cli";
import type { ChannelWakeHint } from "../src/channels/contracts";
import { createChannelsService, isSilentChannelReply } from "../src/channels/service";
import { createChannelsStore } from "../src/channels/store";
import { startChannelWakeBridge } from "../src/channels/wake-bridge";
import { runGit } from "../src/personal/worktree";
import { createChannelRoutes } from "../src/server/channels";
import type { GhBridge } from "../src/teams/gh-bridge";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("Raft-aligned Channels Store + Cindy Onboarding + Action Cards + Unified Runtimes", () => {
  test("seeds ONLY #all, #onboarding, and Cindy (no hardcoded coder/reviewer/qa), and wakes Cindy naturally in #onboarding", () => {
    const dir = tempDir("alpha-ch-seed-");
    const store = createChannelsStore({ dbPath: join(dir, "channels.db") });
    try {
      expect(store.getChannel("all")?.kind).toBe("public");
      expect(store.getChannel("onboarding")?.kind).toBe("private");
      expect(store.deleteChannel("all")).toBe(false);

      // Only Cindy exists initially — zero pre-baked coder/reviewer/qa
      const agents = store.listAgents();
      expect(agents.map(a => a.handle)).toEqual(["cindy"]);
      expect(agents[0]!.isOnboarding).toBe(true);
      expect(agents[0]!.runtime).toBe("alphacode");
      expect(agents[0]!.workspaceDir).toBeTruthy();
      expect(existsSync(join(agents[0]!.workspaceDir!, "MEMORY.md"))).toBe(true);
      expect(existsSync(join(agents[0]!.workspaceDir!, "notes", "onboarding_playbook.md"))).toBe(true);

      // Cindy posted her natural 3-message opener + 1 pre-seeded Thread example in #onboarding
      const welcomeMsgs = store.enrichMessages(store.listRecentTopLevelMessages("onboarding", 10));
      expect(welcomeMsgs).toHaveLength(3);
      expect(welcomeMsgs[0]!.authorId).toBe("cindy");
      expect(welcomeMsgs[0]!.content).toContain("Cindy");
      expect(welcomeMsgs[1]!.replyCount).toBe(1);
      expect(welcomeMsgs[1]!.replyPreviews).toHaveLength(1);
      expect(welcomeMsgs[1]!.replyPreviews![0]!.authorName).toBe("Cindy");

      // Emoji reactions: user + agent toggle and aggregate cleanly
      const rUser = store.toggleReaction(welcomeMsgs[0]!.id, "👍", "user", "user");
      expect(rUser?.added).toBe(true);
      store.addReaction(welcomeMsgs[0]!.id, "👍", "agent", "cindy");
      const withReactions = store.enrichMessages(store.listRecentTopLevelMessages("onboarding", 10));
      expect(withReactions[0]!.reactions).toHaveLength(1);
      expect(withReactions[0]!.reactions![0]!.emoji).toBe("👍");
      expect(withReactions[0]!.reactions![0]!.count).toBe(2);
      expect(withReactions[0]!.reactions![0]!.reactedByUser).toBe(true);
      const rOff = store.toggleReaction(welcomeMsgs[0]!.id, "👍", "user", "user");
      expect(rOff?.added).toBe(false);

      // Chatting naturally in #onboarding without @cindy automatically wakes Cindy
      const reply = store.postMessage({
        channelId: "onboarding",
        authorKind: "user",
        authorId: "user",
        content: "我想建一个前端重构团队",
      });
      expect(reply.ok).toBe(true);
      if (reply.ok) expect(reply.wokenAgentIds).toEqual(["cindy"]);

      const priv = store.createChannel({ kind: "private", title: "上线排查", memberAgentIds: ["cindy"] });
      expect(priv.kind).toBe("private");
      expect(store.listChannelAgents(priv.id).map(a => a.id)).toEqual(["cindy"]);
      expect(store.deleteChannel(priv.id)).toBe(true);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Raft Action Cards: Cindy prepares agent:create, channel:create, channel:add_member & question:ask cards; human commits or dismisses", async () => {
    const dir = tempDir("alpha-ch-cards-");
    const mockRegistry = { configs: new Map() } as unknown as Parameters<typeof createChannelsService>[0]["registry"];
    const service = createChannelsService({
      instanceId: "test-cards",
      databasePath: join(dir, "sessions.db"),
      directory: dir,
      registry: mockRegistry,
      wakeDebounceMs: 10,
    });
    try {
      // 1) Cindy prepares an agent:create card via CLI
      const prepAgent = await service.runAgentCli("cindy", [
        "action", "prepare",
        "--target", "onboarding",
        "--kind", "agent:create",
        "--handle", "frontend",
        "--desc", "负责前端界面、组件与交互体验交付",
        "--runtime", "claude-code",
      ]);
      expect(prepAgent.exitCode).toBe(0);
      const agentCard = JSON.parse(prepAgent.stdout) as { id: string; kind: string; status: string };
      expect(agentCard.kind).toBe("agent:create");
      expect(agentCard.status).toBe("pending");

      // Human edits runtime in prefilled dialog & commits card
      const commitAgent = service.commitActionCard(agentCard.id, { runtime: "alphacode" });
      expect(commitAgent.ok).toBe(true);
      expect(commitAgent.createdAgent?.handle).toBe("frontend");
      expect(commitAgent.createdAgent?.runtime).toBe("alphacode");
      expect(commitAgent.card?.status).toBe("committed");
      expect(service.store.getAgent("frontend")?.description).toContain("前端界面");

      // 2) Cindy prepares a channel:create card and human commits it
      const prepCh = await service.runAgentCli("cindy", [
        "action", "prepare",
        "--target", "onboarding",
        "--kind", "channel:create",
        "--name", "frontend",
        "--private",
        "--topic", "前端重构与 UI 走查",
      ]);
      expect(prepCh.exitCode).toBe(0);
      const chCard = JSON.parse(prepCh.stdout) as { id: string };
      const commitCh = service.commitActionCard(chCard.id);
      expect(commitCh.ok).toBe(true);
      expect(commitCh.createdChannel?.kind).toBe("private");
      expect(commitCh.createdChannel?.slug).toBe("frontend");

      // 3) Cindy prepares channel:add_member card and human commits it
      const prepMember = await service.runAgentCli("cindy", [
        "action", "prepare",
        "--target", "onboarding",
        "--kind", "channel:add_member",
        "--channel", commitCh.createdChannel!.id,
        "--agents", "frontend",
      ]);
      expect(prepMember.exitCode).toBe(0);
      const memberCard = JSON.parse(prepMember.stdout) as { id: string };
      const commitMember = service.commitActionCard(memberCard.id);
      expect(commitMember.ok).toBe(true);
      expect(service.store.listChannelAgents(commitCh.createdChannel!.id).map(a => a.handle)).toContain("frontend");

      // 4) Cindy prepares a question:ask card -> human clicks an option -> posts answer & wakes Cindy!
      const prepQ = await service.runAgentCli("cindy", [
        "action", "prepare",
        "--target", "onboarding",
        "--kind", "question:ask",
        "--question", "先从哪个模块开始？",
        "--options", "登录页|任务看板|设置页",
      ]);
      expect(prepQ.exitCode).toBe(0);
      const qCard = JSON.parse(prepQ.stdout) as { id: string };
      const commitQ = service.commitActionCard(qCard.id, { answer: "任务看板" });
      expect(commitQ.ok).toBe(true);
      expect(commitQ.card?.status).toBe("committed");
      const room = service.getRoomView("onboarding")!;
      expect(room.messages.some(m => m.authorKind === "user" && m.content.includes("任务看板"))).toBe(true);

      // 5) Dismissing a pending card marks it dismissed without side effects
      const prepDismiss = await service.runAgentCli("cindy", [
        "action", "prepare",
        "--target", "onboarding",
        "--kind", "agent:create",
        "--handle", "unused-bot",
        "--desc", "test",
      ]);
      const dCard = JSON.parse(prepDismiss.stdout) as { id: string };
      const dismissed = service.dismissActionCard(dCard.id);
      expect(dismissed?.status).toBe("dismissed");
      expect(service.store.getAgent("unused-bot")).toBeUndefined();
    } finally {
      await service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Unified local CLI runtime runner spawns claude-code/codex directly without manual Wake Bridge", async () => {
    const dir = tempDir("alpha-ch-local-rt-");
    const mockRegistry = { configs: new Map() } as unknown as Parameters<typeof createChannelsService>[0]["registry"];
    const invoked: { handle: string; runtime: string; prompt: string }[] = [];

    const service = createChannelsService({
      instanceId: "test-local-rt",
      databasePath: join(dir, "sessions.db"),
      directory: dir,
      registry: mockRegistry,
      wakeDebounceMs: 10,
      localCliRunner: async input => {
        invoked.push({ handle: input.agent.handle, runtime: input.agent.runtime, prompt: input.prompt });
        return { ok: true, replyText: `Claude Code 引擎已完成评审：${input.agent.handle}` };
      },
    });
    try {
      const runtimes = service.listRuntimes(true);
      expect(runtimes.some(r => r.id === "alphacode" && r.available)).toBe(true);
      expect(runtimes.some(r => r.id === "claude-code")).toBe(true);
      expect(runtimes.some(r => r.id === "codex")).toBe(true);

      const arch = service.createOrUpdateAgent({
        handle: "architect",
        description: "系统架构评审专家",
        runtime: "claude-code",
        model: "claude-sonnet-4-5",
      });
      expect(arch.runtime).toBe("claude-code");
      expect(arch.model).toBe("claude-sonnet-4-5");

      service.postUserMessage("all", { content: "@architect 帮我审一下接口设计" });

      for (let i = 0; i < 30; i++) {
        if (invoked.length > 0) break;
        await Bun.sleep(20);
      }
      expect(invoked).toHaveLength(1);
      expect(invoked[0]!.runtime).toBe("claude-code");

      // Wait for reply message to land
      let landed = false;
      for (let i = 0; i < 30; i++) {
        const msgs = service.store.listRecentTopLevelMessages("all", 20);
        if (msgs.some(m => m.authorId === "architect" && m.content.includes("Claude Code 引擎已完成评审"))) {
          landed = true;
          break;
        }
        await Bun.sleep(20);
      }
      expect(landed).toBe(true);
      expect(service.deleteAgent("architect")).toBe(true);
      expect(service.store.getAgent("architect")).toBeUndefined();
    } finally {
      await service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("guarantees transactional #all mention delivery, idempotent ack, and read marks (solves Raft Issue #20)", () => {
    const dir = tempDir("alpha-ch-inbox-");
    const store = createChannelsStore({ dbPath: join(dir, "channels.db") });
    try {
      store.createOrUpdateAgent({ handle: "frontend", description: "前端开发", runtime: "alphacode" });
      store.createOrUpdateAgent({ handle: "docs", description: "文档维护", runtime: "alphacode" });

      const sent = store.postMessage({
        channelId: "all",
        authorKind: "user",
        authorId: "user",
        content: "请 @frontend 和 @docs 看一下最新架构",
      });
      expect(sent.ok).toBe(true);
      if (!sent.ok) return;
      expect([...sent.wokenAgentIds].sort()).toEqual(["docs", "frontend"]);

      const first = store.checkInbox("frontend", { ack: true });
      expect(first.items).toHaveLength(1);
      expect(first.items[0]!.channelId).toBe("all");
      expect(first.messages[0]!.readBy).toContain("frontend");

      // Second check must NOT re-deliver acked message
      const second = store.checkInbox("frontend", { ack: true });
      expect(second.items).toHaveLength(0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces single-level threads, auto-follow, and unfollow", () => {
    const dir = tempDir("alpha-ch-thread-");
    const store = createChannelsStore({ dbPath: join(dir, "channels.db") });
    try {
      const eng = store.createChannel({ kind: "public", title: "engineering" });
      store.createOrUpdateAgent({ handle: "frontend", description: "前端开发", runtime: "alphacode" });

      const root = store.postMessage({
        channelId: eng.id,
        authorKind: "user",
        authorId: "user",
        content: "讨论 SSE 重连方案",
      });
      if (!root.ok) throw new Error("expected root ok");

      const r1 = store.postMessage({
        channelId: eng.id,
        threadRootId: root.message.id,
        authorKind: "user",
        authorId: "user",
        content: "@frontend 你来跟进这个线程",
      });
      if (!r1.ok) throw new Error("expected r1 ok");
      expect(r1.wokenAgentIds).toEqual(["frontend"]);
      expect(store.isFollowingThread(root.message.id, "agent", "frontend")).toBe(true);

      // Replying to a reply flattens to single-level rootMessageId
      const r2 = store.postMessage({
        channelId: eng.id,
        threadRootId: r1.message.id,
        authorKind: "user",
        authorId: "user",
        content: "补充一条边界条件",
      });
      if (!r2.ok) throw new Error("expected r2 ok");
      expect(r2.message.threadRootId).toBe(root.message.id);
      expect(r2.wokenAgentIds).toEqual(["frontend"]);

      // Unfollow stops future thread wakes
      store.setThreadFollow(root.message.id, "agent", "frontend", false);
      const r3 = store.postMessage({
        channelId: eng.id,
        threadRootId: root.message.id,
        authorKind: "user",
        authorId: "user",
        content: "随便记一条备注",
      });
      if (!r3.ok) throw new Error("expected r3 ok");
      expect(r3.wokenAgentIds).toEqual([]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Freshness Gate holds stale agent replies as draft and commits via --send-draft", async () => {
    const dir = tempDir("alpha-ch-fresh-");
    const store = createChannelsStore({ dbPath: join(dir, "channels.db") });
    try {
      const eng = store.createChannel({ kind: "public", title: "engineering" });
      store.createOrUpdateAgent({ handle: "frontend", description: "前端开发", runtime: "alphacode" });
      store.createOrUpdateAgent({ handle: "backend", description: "后端开发", runtime: "alphacode" });

      store.postMessage({ channelId: eng.id, authorKind: "user", authorId: "user", content: "@frontend 查一下 502" });
      store.checkInbox("frontend", { ack: true });

      store.postMessage({
        channelId: eng.id,
        authorKind: "agent",
        authorId: "backend",
        content: "已经定位是 commit b734adc",
        forceAnyway: true,
      });

      const stale = await executeChannelCli(
        ["send", "--target", eng.id, "--text", "我猜是数据库连接超时"],
        { store, agentId: "frontend" },
      );
      expect(stale.exitCode).toBe(2);
      const parsed = JSON.parse(stale.stdout) as { ok: false; stale: true; draftId: string; unseenMessages: unknown[] };
      expect(parsed.stale).toBe(true);
      expect(parsed.unseenMessages).toHaveLength(1);

      const committed = await executeChannelCli(
        ["send", "--send-draft", parsed.draftId],
        { store, agentId: "frontend" },
      );
      expect(committed.exitCode).toBe(0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces chain-depth circuit breaker to prevent infinite agent-to-agent loops", () => {
    const dir = tempDir("alpha-ch-loop-");
    const store = createChannelsStore({ dbPath: join(dir, "channels.db") });
    try {
      store.createOrUpdateAgent({ handle: "bot-a", description: "A", runtime: "alphacode" });
      store.createOrUpdateAgent({ handle: "bot-b", description: "B", runtime: "alphacode" });
      const blocked = store.postMessage({
        channelId: "all",
        authorKind: "agent",
        authorId: "bot-a",
        content: "@bot-b 再帮我看一次",
        chainDepth: 6,
        maxChainDepth: 6,
        forceAnyway: true,
      });
      expect(blocked.ok).toBe(true);
      if (blocked.ok) expect(blocked.wokenAgentIds).toEqual([]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Multica Tasks CRUD + Artifacts versioning + Self-scoped Reminders + Advanced External Agent Wake", async () => {
    const dir = tempDir("alpha-ch-svc-");
    const wakes: ChannelWakeHint[] = [];
    const mockRegistry = { configs: new Map() } as unknown as Parameters<typeof createChannelsService>[0]["registry"];
    const service = createChannelsService({
      instanceId: "test-inst",
      databasePath: join(dir, "sessions.db"),
      directory: dir,
      registry: mockRegistry,
      wakeDebounceMs: 10,
      wakeFetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.body && typeof init.body === "string") {
          wakes.push(JSON.parse(init.body) as ChannelWakeHint);
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    try {
      const ext = service.createOrUpdateAgent({
        handle: "hermes",
        description: "外部自研 Bot",
        runtime: "external",
        bridgeUrl: "http://127.0.0.1:49218/wake",
      });
      expect(ext.bridgeToken).toBeTruthy();

      const task = service.createTask({
        channelId: "all",
        title: "评审 SSE 重连设计",
        priority: "P1",
        assigneeAgentId: ext.id,
      });
      expect(task.key).toBe("ALF-1");
      expect(task.status).toBe("todo");
      expect(task.threadRootId).toBeTruthy();

      await Bun.sleep(50);
      expect(wakes.length).toBeGreaterThanOrEqual(1);
      expect(wakes[0]!.agentId).toBe(ext.id);
      expect(wakes[0]!.reason).toBe("task_assigned");

      const moved = service.updateTask(task.id, { status: "in_review" });
      expect(moved?.status).toBe("in_review");

      const a1 = service.pushArtifact({ channelId: "all", title: "SSE RFC", content: "v1", isAnnouncement: true });
      const a2 = service.pushArtifact({ channelId: "all", title: "SSE RFC", content: "v2", note: "add ack" });
      expect(a1.version).toBe(1);
      expect(a2.version).toBe(2);
      expect(a2.isAnnouncement).toBe(true);

      const remRes = await service.runAgentCli(ext.id, [
        "reminder", "set", "--channel", "all", "--at", new Date(Date.now() - 1000).toISOString(), "--note", "检查 CI 状态",
      ]);
      expect(remRes.exitCode).toBe(0);
      const fired = await service.processDueReminders(new Date(Date.now() + 1000).toISOString());
      expect(fired).toBe(1);

      const rem = service.listAgentReminders(ext.id)[0]!;
      expect(service.store.cancelReminder("cindy", rem.id)).toBe(false);

      const resetRes = await service.resetAgent(ext.id, "full_reset");
      expect(resetRes.ok).toBe(true);
      expect(service.store.pendingInboxCount(ext.id)).toBe(0);
    } finally {
      await service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("End-to-end External Loopback Bridge delivers wake hint, pulls inbox via authenticated CLI, and posts reply back", async () => {
    const dir = tempDir("alpha-ch-bridge-");
    const mockRegistry = { configs: new Map() } as unknown as Parameters<typeof createChannelsService>[0]["registry"];
    const service = createChannelsService({
      instanceId: "test-bridge",
      databasePath: join(dir, "sessions.db"),
      directory: dir,
      registry: mockRegistry,
      wakeDebounceMs: 15,
    });
    const routes = createChannelRoutes({
      service,
      stream: () => new Response("", { status: 200 }),
    });
    const apiServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        try {
          return await routes(req, new URL(req.url));
        } catch (err) {
          const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : 500;
          const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "INTERNAL_ERROR";
          return Response.json({ error: code }, { status });
        }
      },
    });
    const serverUrl = `http://127.0.0.1:${apiServer.port}`;
    const bridge = startChannelWakeBridge({
      serverUrl,
      agentId: "ext-bot",
      debounceMs: 15,
      handler: async ({ inbox }) => {
        const latest = inbox.messages.at(-1);
        return `外部 Bot 已收到：${latest?.content ?? "empty"}`;
      },
    });

    try {
      const regRes = await fetch(`${serverUrl}/api/channels/agents`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          handle: "ext-bot",
          description: "外部程序接入",
          runtime: "external",
          bridgeUrl: bridge.wakeUrl,
          bridgeToken: bridge.token,
        }),
      });
      expect(regRes.status).toBe(201);

      const unauthBridge = await fetch(bridge.wakeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer wrong-token" },
        body: JSON.stringify({ event: "wake" }),
      });
      expect(unauthBridge.status).toBe(401);

      const unauthCli = await fetch(`${serverUrl}/api/channels/agents/ext-bot/cli`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer wrong-token" },
        body: JSON.stringify({ args: ["check"] }),
      });
      expect(unauthCli.status).toBe(401);

      const postRes = await fetch(`${serverUrl}/api/channels/rooms/all/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "@ext-bot 帮我审一下认证中间件" }),
      });
      expect(postRes.status).toBe(201);

      let replied = false;
      for (let i = 0; i < 40; i++) {
        const msgs = service.store.listRecentTopLevelMessages("all", 20);
        if (msgs.some(m => m.authorId === "ext-bot" && m.content.includes("外部 Bot 已收到"))) {
          replied = true;
          break;
        }
        await Bun.sleep(25);
      }
      expect(replied).toBe(true);
      expect(service.store.pendingInboxCount("ext-bot")).toBe(0);
    } finally {
      await bridge.stop();
      apiServer.stop(true);
      await service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Optional Task Worktree -> Commit -> GitHub PR -> Merge Sync & Cleanup lifecycle", async () => {
    const dir = tempDir("alpha-ch-git-");
    const repoDir = join(dir, "repo");
    const init1 = await runGit(dir, ["init", repoDir]);
    expect(init1.exitCode).toBe(0);
    await runGit(repoDir, ["config", "user.email", "test@alphacode.local"]);
    await runGit(repoDir, ["config", "user.name", "Alpha Test"]);
    writeFileSync(join(repoDir, "README.md"), "# Demo Repo\n", "utf8");
    await runGit(repoDir, ["add", "-A"]);
    const firstCommit = await runGit(repoDir, ["commit", "-m", "chore: initial commit"]);
    expect(firstCommit.exitCode).toBe(0);

    let prState: "OPEN" | "MERGED" = "OPEN";
    const mockGh: GhBridge = {
      isAvailable: async () => true,
      detectRepo: async () => "acme/demo",
      createIssue: async () => undefined,
      pushAndCreatePr: async () => ({
        number: 108,
        url: `https://github.com/acme/demo/pull/108`,
      }),
      inspectPr: async () => ({
        state: prState,
        mergeable: "MERGEABLE",
        comments: [],
      }),
      commentOnPr: async () => true,
      mergePr: async () => ({ ok: true, detail: "merged" }),
      closePr: async () => ({ ok: true, detail: "closed" }),
    };

    const mockRegistry = {
      configs: new Map([["proj-demo", { workspaceRoot: repoDir }]]),
    } as unknown as Parameters<typeof createChannelsService>[0]["registry"];

    const service = createChannelsService({
      instanceId: "test-git",
      databasePath: join(dir, "sessions.db"),
      directory: dir,
      registry: mockRegistry,
      ghBridge: mockGh,
    });

    try {
      const task = service.createTask({
        channelId: "all",
        title: "修复健康检查接口",
        priority: "P1",
        projectId: "proj-demo",
      });
      expect(task.key).toBe("ALF-1");

      const wtCli = await service.runAgentCli("cindy", ["task", "worktree-init", "ALF-1"]);
      expect(wtCli.exitCode).toBe(0);
      const afterWt = service.store.getTask("ALF-1")!;
      expect(afterWt.status).toBe("in_progress");
      expect(afterWt.worktreeBranch).toBe("alphacode/task/alf-1");
      expect(afterWt.worktreePath).toBeTruthy();
      expect(existsSync(afterWt.worktreePath!)).toBe(true);

      writeFileSync(join(afterWt.worktreePath!, "health.ts"), "export const ok = true;\n", "utf8");
      const prRes = await service.createTaskPr("ALF-1");
      expect(prRes.ok).toBe(true);
      expect(prRes.prNumber).toBe(108);
      expect(prRes.task?.status).toBe("in_review");
      expect(prRes.task?.ghPrUrl).toBe("https://github.com/acme/demo/pull/108");

      prState = "MERGED";
      const syncRes = await service.syncTaskPr("ALF-1");
      expect(syncRes.ok).toBe(true);
      expect(syncRes.state).toBe("merged");
      expect(syncRes.cleanedWorktree).toBe(true);
      const afterMerge = service.store.getTask("ALF-1")!;
      expect(afterMerge.status).toBe("done");
      expect(afterMerge.ghPrState).toBe("merged");
      expect(afterMerge.worktreePath).toBeUndefined();
      expect(existsSync(afterWt.worktreePath!)).toBe(false);
    } finally {
      await service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Multica Task Move (fractional anchors), Parked Backlog + noStart gate, and Delete Task", () => {
    const dir = tempDir("alpha-ch-move-");
    const store = createChannelsStore({ dbPath: join(dir, "channels.db") });
    try {
      const ag = store.createOrUpdateAgent({ handle: "worker", description: "执行者", runtime: "alphacode" });

      // 1) Creating in Backlog (parked) does NOT wake the agent
      const t1 = store.createTask({
        channelId: "all",
        title: "任务 1",
        status: "backlog",
        priority: "urgent",
        assigneeAgentId: ag.id,
      });
      expect(t1.task.status).toBe("backlog");
      expect(t1.task.priority).toBe("urgent");
      expect(t1.wokenAgentIds).toEqual([]);

      // 2) Creating in Todo with noStart: true also suppresses wakeup
      const t2 = store.createTask({
        channelId: "all",
        title: "任务 2",
        status: "todo",
        priority: "none",
        assigneeAgentId: ag.id,
        noStart: true,
      });
      expect(t2.task.priority).toBe("none");
      expect(t2.wokenAgentIds).toEqual([]);

      const t3 = store.createTask({ channelId: "all", title: "任务 3", status: "todo" });

      // 3) Move t3 between t1 and t2 via relative anchors without waking agent
      const moved = store.moveTask(t3.task.id, { beforeId: t1.task.id, afterId: t2.task.id });
      expect(moved.task).toBeTruthy();
      expect(moved.task!.position).toBeGreaterThan(t1.task.position);
      expect(moved.task!.position).toBeLessThan(t2.task.position);
      expect(moved.wokenAgentIds).toEqual([]);

      const ordered = store.listTasks().map(t => t.id);
      expect(ordered).toEqual([t1.task.id, t3.task.id, t2.task.id]);

      // 4) Promoting t1 out of Backlog wakes the agent unless noStart is passed
      const promotedSilent = store.moveTask(t1.task.id, { status: "todo", noStart: true });
      expect(promotedSilent.task?.status).toBe("todo");
      expect(promotedSilent.wokenAgentIds).toEqual([]);

      store.updateTask(t1.task.id, { status: "backlog", noStart: true });
      const promotedLive = store.moveTask(t1.task.id, { status: "todo" });
      expect(promotedLive.task?.status).toBe("todo");
      expect(promotedLive.wokenAgentIds).toEqual([ag.id]);

      // 5) Delete removes the task cleanly
      const del = store.deleteTask(t2.task.id);
      expect(del.ok).toBe(true);
      expect(store.getTask(t2.task.id)).toBeUndefined();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ch-cli sets explicitMessage only on send and task reply, not on action prepare or react", async () => {
    const dir = tempDir("alpha-ch-explicit-");
    const store = createChannelsStore({ dbPath: join(dir, "channels.db") });
    try {
      const events: Array<{ channelId?: string; explicitMessage?: boolean }> = [];
      const ctx = {
        store,
        agentId: "cindy",
        onMutated: (info?: { readonly channelId?: string; readonly explicitMessage?: boolean }) => {
          events.push({ channelId: info?.channelId, explicitMessage: info?.explicitMessage });
        },
      };

      const act = await executeChannelCli(
        [
          "action", "prepare",
          "--target", "onboarding",
          "--kind", "agent:create",
          "--handle", "coder",
          "--desc", "负责后端核心 API 与数据存储开发，提交前跑通全部单元测试并在任务消息列同步进度。",
          "--model", "codex/gpt-6-luna",
          "--effort", "high",
          "--permission", "auto",
        ],
        {
          ...ctx,
          listModels: async () => [
            { providerId: "magpie", providerName: "Magpie", modelId: "codex/gpt-6-luna", isDefault: true },
            { providerId: "magpie", providerName: "Magpie", modelId: "cloudbase/deepseek-v4.1-flash" },
          ],
        },
      );
      expect(act.exitCode).toBe(0);
      expect(events.at(-1)?.explicitMessage).toBeUndefined();
      const preparedCard = JSON.parse(act.stdout) as { payload: Record<string, unknown> };
      expect(preparedCard.payload.suggestedModel).toBe("codex/gpt-6-luna");
      expect(preparedCard.payload.suggestedProviderId).toBe("magpie");
      expect(preparedCard.payload.suggestedEffort).toBe("high");
      expect(preparedCard.payload.suggestedPermission).toBe("auto");

      const modelListRes = await executeChannelCli(["model", "list"], {
        ...ctx,
        listModels: async () => [{ providerId: "magpie", modelId: "codex/gpt-6-luna", isDefault: true }],
      });
      expect(modelListRes.exitCode).toBe(0);
      expect(modelListRes.stdout).toContain("codex/gpt-6-luna");

      const msgs = store.listRecentTopLevelMessages("onboarding", 10);
      const reactRes = await executeChannelCli(["react", msgs.at(-1)!.id, "👍"], ctx);
      expect(reactRes.exitCode).toBe(0);
      expect(events.at(-1)?.explicitMessage).toBeUndefined();

      const sendRes = await executeChannelCli(
        ["send", "--target", "onboarding", "--text", "已为你起草卡片", "--anyway"],
        ctx,
      );
      expect(sendRes.exitCode).toBe(0);
      expect(events.at(-1)?.explicitMessage).toBe(true);

      // Chained commands with `;`, `&&`, and newlines are intercepted in-process
      const interceptor = createChannelCommandInterceptor(ctx);
      const signal = new AbortController().signal;
      const chained = await interceptor({ command: "alphacode ch agent list; alphacode ch channel list", cwd: dir, timeoutMs: 5000 }, { signal });
      expect(chained).toBeDefined();
      expect(chained?.status).toBe("exited");
      if (chained?.status === "exited") {
        expect(chained.exitCode).toBe(0);
        expect(chained.stdout).toContain("cindy");
        expect(chained.stdout).toContain("onboarding");
      }

      // Malformed piped `alphacode ch` is intercepted with error instead of falling through to OS shell TUI
      const piped = await interceptor({ command: "alphacode ch agent list | head -n 5", cwd: dir, timeoutMs: 5000 }, { signal });
      expect(piped).toBeDefined();
      expect(piped?.status).toBe("exited");
      if (piped?.status === "exited") {
        expect(piped.exitCode).toBe(1);
        expect(piped.stderr).toContain("Built-in");
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolves matching custom provider model on stale defaults and surfaces failed turns in failedAgents with retry", async () => {
    const dir = tempDir("alpha-ch-provider-");
    const configDir = join(dir, "config");
    mkdirSync(configDir, { recursive: true });
    let failMode = true;
    const requestedModels: string[] = [];

    const mockLlm = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = await req.json() as { model?: string; stream?: boolean };
        requestedModels.push(String(body.model ?? ""));
        if (failMode) {
          return new Response(JSON.stringify({ error: { message: "upstream model not found" } }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        const sse = [
          `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "收到，我来帮你搭团队！" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    const baseUrl = `http://127.0.0.1:${mockLlm.port}/v1`;
    writeFileSync(
      join(configDir, "config.yaml"),
      [
        "model:",
        "  id: stale-deleted-model",
        "provider:",
        "  adapter: openai-completions",
        "  options:",
        `    baseURL: ${baseUrl}`,
        "    apiKey:",
        "      none: true",
        "providers:",
        "  localproxy:",
        "    name: Local Proxy",
        "    adapter: openai-completions",
        `    baseURL: ${baseUrl}`,
        "    apiKey:",
        "      none: true",
        "    models:",
        "      - id: codex/gpt-6-luna",
      ].join("\n"),
      "utf8",
    );

    const mockRegistry = { configs: new Map() } as unknown as Parameters<typeof createChannelsService>[0]["registry"];
    const service = createChannelsService({
      instanceId: "test-provider",
      databasePath: join(dir, "sessions.db"),
      directory: dir,
      configDirectory: configDir,
      registry: mockRegistry,
      wakeDebounceMs: 10,
    });

    try {
      const sent = service.postUserMessage("onboarding", { content: "帮我搭一个开发团队" });
      expect(sent.ok).toBe(true);

      // Wait for Cindy's first turn to fail and populate failedAgents
      let failed = false;
      for (let i = 0; i < 60; i++) {
        const room = service.getRoomView("onboarding");
        if (room && room.failedAgents.length > 0) {
          failed = true;
          expect(room.failedAgents[0]!.agentId).toBe("cindy");
          expect(room.failedAgents[0]!.errorText.length).toBeGreaterThan(0);
          break;
        }
        await Bun.sleep(25);
      }
      expect(failed).toBe(true);
      // Should have resolved codex/gpt-6-luna from localproxy instead of stale-deleted-model!
      expect(requestedModels[0]).toBe("codex/gpt-6-luna");

      // Now recover upstream and call retryAgent
      failMode = false;
      const retry = service.retryAgent("cindy", "onboarding");
      expect(retry.ok).toBe(true);

      let replied = false;
      for (let i = 0; i < 60; i++) {
        const room = service.getRoomView("onboarding");
        if (room && room.messages.some(m => m.authorId === "cindy" && m.content.includes("收到，我来帮你搭团队"))) {
          replied = true;
          expect(room.failedAgents.length).toBe(0);
          break;
        }
        await Bun.sleep(25);
      }
      expect(replied).toBe(true);
    } finally {
      mockLlm.stop(true);
      await service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("per-agent permissionMode posts live approval:tool card in channel and resumes when human approves", async () => {
    const dir = tempDir("alpha-ch-approval-");
    const configDir = join(dir, "config");
    mkdirSync(configDir, { recursive: true });
    let agentTurnCalls = 0;

    const mockLlm = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = await req.json() as { model?: string; tools?: unknown[] };
        const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
        if (!hasTools) {
          // Session title generation request (no tools)
          const sse = [
            `data: ${JSON.stringify({ id: "chatcmpl-title", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "Ops Session" }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: "chatcmpl-title", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
            "data: [DONE]\n\n",
          ].join("");
          return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
        }
        agentTurnCalls += 1;
        if (agentTurnCalls === 1) {
          // Turn step 1: invoke a shell command that requires approval in `ask` mode
          const sse = [
            `data: ${JSON.stringify({
              id: "chatcmpl-a1",
              object: "chat.completion.chunk",
              created: 1,
              model: body.model,
              choices: [{
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [{
                    index: 0,
                    id: "call_cmd_1",
                    type: "function",
                    function: { name: "run_command", arguments: JSON.stringify({ command: "echo hello-approved" }) },
                  }],
                },
                finish_reason: null,
              }],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: "chatcmpl-a1",
              object: "chat.completion.chunk",
              created: 1,
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            })}\n\n`,
            "data: [DONE]\n\n",
          ].join("");
          return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
        }
        // Turn step 2: after approval & command execution, post final text reply
        const sse = [
          `data: ${JSON.stringify({
            id: "chatcmpl-a2",
            object: "chat.completion.chunk",
            created: 2,
            model: body.model,
            choices: [{ index: 0, delta: { role: "assistant", content: "命令已获批并执行完成！" }, finish_reason: null }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: "chatcmpl-a2",
            object: "chat.completion.chunk",
            created: 2,
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      },
    });

    const baseUrl = `http://127.0.0.1:${mockLlm.port}/v1`;
    writeFileSync(
      join(configDir, "config.yaml"),
      [
        "providers:",
        "  localproxy:",
        "    name: Local Proxy",
        "    adapter: openai-completions",
        `    baseURL: ${baseUrl}`,
        "    apiKey:",
        "      none: true",
        "    models:",
        "      - id: test-model",
      ].join("\n"),
      "utf8",
    );

    const mockRegistry = { configs: new Map() } as unknown as Parameters<typeof createChannelsService>[0]["registry"];
    const service = createChannelsService({
      instanceId: "test-approval",
      databasePath: join(dir, "sessions.db"),
      directory: dir,
      configDirectory: configDir,
      registry: mockRegistry,
      wakeDebounceMs: 10,
    });

    try {
      const guarded = service.createOrUpdateAgent({
        handle: "ops",
        description: "运维助手",
        runtime: "alphacode",
        permissionMode: "ask",
      });
      expect(guarded.permissionMode).toBe("ask");

      service.postUserMessage("all", { content: "@ops 跑一下 echo hello-approved" });

      // Wait for approval:tool card to appear in #all
      let approvalCardId: string | undefined;
      for (let i = 0; i < 80; i++) {
        const room = service.getRoomView("all");
        const card = room?.messages.find(m => m.actionCard?.kind === "approval:tool" && m.actionCard.status === "pending")?.actionCard;
        if (card) {
          approvalCardId = card.id;
          expect(card.payload.command).toBe("echo hello-approved");
          expect(room?.workingAgents.some(w => w.agentId === "ops" && w.statusText.includes("批准"))).toBe(true);
          break;
        }
        await Bun.sleep(25);
      }
      expect(approvalCardId).toBeTruthy();

      // Human clicks "批准执行"
      const approved = service.commitActionCard(approvalCardId!);
      expect(approved.ok).toBe(true);
      expect(approved.card?.status).toBe("committed");

      // Agent resumes and completes turn
      let done = false;
      for (let i = 0; i < 80; i++) {
        const room = service.getRoomView("all");
        if (room?.messages.some(m => m.authorId === "ops" && m.content.includes("命令已获批并执行完成"))) {
          done = true;
          break;
        }
        await Bun.sleep(25);
      }
      expect(done).toBe(true);
    } finally {
      mockLlm.stop(true);
      await service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Raft ambient channel messages & open tasks wake non-muted topic channel members, skip #all, and enforce atomic task claim", async () => {
    const dir = tempDir("alpha-ch-ambient-");
    const store = createChannelsStore({ dbPath: join(dir, "channels.db") });
    try {
      store.createOrUpdateAgent({ handle: "frontend", description: "负责前端页面与交互", runtime: "alphacode" });
      store.createOrUpdateAgent({ handle: "backend", description: "负责后端接口与数据库", runtime: "alphacode" });
      const dev = store.createChannel({ kind: "public", title: "alphacode-dev", topic: "项目开发" });

      // 1) Unmentioned message in #all stays quiet (mention-explicit)
      const allMsg = store.postMessage({
        channelId: "all",
        authorKind: "user",
        authorId: "user",
        content: "大家好，随便发条全服公告",
      });
      expect(allMsg.ok).toBe(true);
      if (allMsg.ok) expect(allMsg.wokenAgentIds).toEqual([]);

      // 2) Unmentioned top-level message in topic channel wakes all non-muted members with reason=channel_message
      const devMsg = store.postMessage({
        channelId: dev.id,
        authorKind: "user",
        authorId: "user",
        content: "现在谁在线？我们要开新需求了",
      });
      expect(devMsg.ok).toBe(true);
      if (devMsg.ok) {
        expect([...devMsg.wokenAgentIds].sort()).toEqual(["backend", "cindy", "frontend"]);
      }
      const feInbox = store.checkInbox("frontend", { ack: true });
      expect(feInbox.items).toHaveLength(1);
      expect(feInbox.items[0]!.reason).toBe("channel_message");
      store.checkInbox("backend", { ack: true });
      store.checkInbox("cindy", { ack: true });

      // 3) Agent reply without @mention must NOT cascade-broadcast to other agents
      const agentReply = store.postMessage({
        channelId: dev.id,
        authorKind: "agent",
        authorId: "frontend",
        content: "前端在线，随时可以接需求！",
        forceAnyway: true,
      });
      expect(agentReply.ok).toBe(true);
      if (agentReply.ok) expect(agentReply.wokenAgentIds).toEqual([]);

      // 4) Muted agent is excluded from ambient channel_message wakes (still wakes on explicit @mention)
      store.db.query("UPDATE ch_channel_members SET muted = 1 WHERE channel_id = ? AND actor_kind = 'agent' AND actor_id = 'cindy'").run(dev.id);
      const afterMute = store.postMessage({
        channelId: dev.id,
        authorKind: "user",
        authorId: "user",
        content: "登录页按钮样式需要修一下",
      });
      expect(afterMute.ok).toBe(true);
      if (afterMute.ok) {
        expect([...afterMute.wokenAgentIds].sort()).toEqual(["backend", "frontend"]);
      }
      store.checkInbox("frontend", { ack: true });
      store.checkInbox("backend", { ack: true });

      // 5) Unassigned actionable task in topic channel wakes non-muted members with reason=task_open
      const openTask = store.createTask({
        channelId: dev.id,
        title: "修复登录按钮样式错位",
        status: "todo",
        createdBy: "user",
      });
      expect([...openTask.wokenAgentIds].sort()).toEqual(["backend", "frontend"]);
      const openInbox = store.checkInbox("frontend", { ack: true });
      expect(openInbox.items.at(-1)?.reason).toBe("task_open");
      expect(openInbox.items.at(-1)?.taskId).toBe(openTask.task.id);

      // 6) Atomic task claim: frontend claims first; backend gets exitCode=2 alreadyClaimed without overwriting!
      const claim1 = await executeChannelCli(["task", "claim", openTask.task.key], { store, agentId: "frontend" });
      expect(claim1.exitCode).toBe(0);
      expect(store.getTask(openTask.task.key)?.assigneeAgentId).toBe("frontend");
      expect(store.getTask(openTask.task.key)?.status).toBe("in_progress");

      const claim2 = await executeChannelCli(["task", "claim", openTask.task.key], { store, agentId: "backend" });
      expect(claim2.exitCode).toBe(2);
      const claim2Body = JSON.parse(claim2.stdout) as { ok: boolean; alreadyClaimed: boolean; assigneeAgentId: string };
      expect(claim2Body.ok).toBe(false);
      expect(claim2Body.alreadyClaimed).toBe(true);
      expect(claim2Body.assigneeAgentId).toBe("frontend");
      expect(store.getTask(openTask.task.key)?.assigneeAgentId).toBe("frontend");
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Raft ambient turns honor [NO_REPLY] silence and Freshness Gate anti-pile-on re-check", async () => {
    expect(isSilentChannelReply("")).toBe(true);
    expect(isSilentChannelReply("[NO_REPLY]")).toBe(true);
    expect(isSilentChannelReply("[[NO_REPLY]]")).toBe(true);
    expect(isSilentChannelReply("[NO_REPLY]（交给前端同事）")).toBe(true);
    expect(isSilentChannelReply("我来修登录按钮")).toBe(false);

    const dir = tempDir("alpha-ch-silent-");
    const mockRegistry = { configs: new Map() } as unknown as Parameters<typeof createChannelsService>[0]["registry"];
    const callLog: Array<{ handle: string; prompt: string }> = [];

    const service = createChannelsService({
      instanceId: "test-silent",
      databasePath: join(dir, "sessions.db"),
      directory: dir,
      registry: mockRegistry,
      wakeDebounceMs: 10,
      localCliRunner: async input => {
        callLog.push({ handle: input.agent.handle, prompt: input.prompt });
        if (input.agent.handle === "frontend") {
          // Specialist replies promptly
          return { ok: true, replyText: "登录按钮样式我来修，马上看组件。" };
        }
        if (input.agent.handle === "qa") {
          // Specialist recognizes this isn't for QA and stays silent immediately
          return { ok: true, replyText: "[NO_REPLY]" };
        }
        if (input.agent.handle === "backend") {
          // Slow peer finishes after frontend already replied -> hits Freshness Gate!
          if (input.prompt.includes("Freshness Gate")) {
            // Sees frontend already claimed it and decides to stay quiet
            return { ok: true, replyText: "[NO_REPLY]" };
          }
          await Bun.sleep(120);
          return { ok: true, replyText: "要不要让前端看看这个登录按钮？" };
        }
        return { ok: true, replyText: "[NO_REPLY]" };
      },
    });

    try {
      // Set Cindy muted in dev so we test our 3 claude-code peers cleanly
      const dev = service.createChannel({ kind: "public", title: "alphacode-dev", topic: "项目开发" });
      service.createOrUpdateAgent({ handle: "frontend", description: "负责前端页面与样式", runtime: "claude-code" });
      service.createOrUpdateAgent({ handle: "backend", description: "负责后端 API", runtime: "claude-code" });
      service.createOrUpdateAgent({ handle: "qa", description: "负责测试与回归验证", runtime: "claude-code" });
      service.store.db.query("UPDATE ch_channel_members SET muted = 1 WHERE channel_id = ? AND actor_kind = 'agent' AND actor_id = 'cindy'").run(dev.id);

      service.postUserMessage(dev.id, { content: "登录页按钮样式错位了，谁来看一下？" });

      // Wait until all 3 peers finish processing (including backend's Freshness Gate re-check)
      for (let i = 0; i < 60; i++) {
        const backendRechecked = callLog.some(c => c.handle === "backend" && c.prompt.includes("Freshness Gate"));
        const qaChecked = callLog.some(c => c.handle === "qa");
        if (backendRechecked && qaChecked && !service.hasActiveWork()) break;
        await Bun.sleep(25);
      }

      expect(callLog.some(c => c.handle === "frontend")).toBe(true);
      expect(callLog.some(c => c.handle === "qa")).toBe(true);
      expect(callLog.some(c => c.handle === "backend" && c.prompt.includes("Freshness Gate"))).toBe(true);

      // Only frontend posted a message; qa stayed silent directly and backend stayed silent after Freshness Gate!
      const msgs = service.store.listRecentTopLevelMessages(dev.id, 20);
      const agentMsgs = msgs.filter(m => m.authorKind === "agent");
      expect(agentMsgs).toHaveLength(1);
      expect(agentMsgs[0]!.authorId).toBe("frontend");
      expect(agentMsgs[0]!.content).toContain("登录按钮样式我来修");
    } finally {
      await service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
