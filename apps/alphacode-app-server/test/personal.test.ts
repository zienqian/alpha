import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { AppConfig } from "../src/config";
import { parseGlobalConfig } from "../src/global-config";
import type { AlfiStateView, PersonalTaskSessionView } from "../src/personal/contracts";
import { isRedLineCommand } from "../src/personal/orchestrator";
import { createPersonalStore } from "../src/personal/store";
import { runGit } from "../src/personal/worktree";
import { startServer } from "../src/server/server";
import { serverPaths } from "../src/server/storage";
import { createClient } from "../src/server/transport";
import { controlledStream, textResponse, toolResponse, waitFor, type RequestBody } from "./helpers";

async function personalFixture(
  reply: (body: RequestBody, count: number) => Response,
  options: { initGit?: boolean; connectorFetch?: typeof fetch; configYaml?: string } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "alphacode-personal-test-"));
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  if (options.initGit) {
    await writeFile(join(workspaceRoot, "README.md"), "# Demo\n");
    await runGit(workspaceRoot, ["init"]);
    await runGit(workspaceRoot, ["add", "-A"]);
    await runGit(workspaceRoot, ["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "init"]);
  }
  const paths = await serverPaths(join(root, "sessions.db"));
  const configDir = join(root, "config");
  if (options.configYaml) {
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "config.yaml"), options.configYaml);
  }
  const config: AppConfig = {
    workspaceRoot,
    databasePath: paths.database,
    configDirectory: configDir,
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
      return Response.json({ choices: [{ message: { content: "Alfi" }, finish_reason: "stop" }] });
    }
    calls.push(body);
    return reply(body, calls.length);
  };

  let server = await startServer({
    databasePath: paths.database,
    directory: paths.directory,
    configDirectory: config.configDirectory,
    idleMs: 60_000,
    personalProvider: () => ({ fetch: providerFetch as typeof fetch }),
    personalConnectorFetch: options.connectorFetch,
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

  // Register project via native /api/connect so Alfi has a ready model config.
  const connected = await nativeClient().request<{ session: { projectId: string } }>("/api/connect", { config });

  return {
    root,
    workspaceRoot,
    projectId: connected.session.projectId,
    paths,
    config,
    calls,
    browser,
    get server() { return server; },
    async restart() {
      await server.close();
      server = await startServer({
        databasePath: paths.database,
        directory: paths.directory,
        configDirectory: config.configDirectory,
        idleMs: 60_000,
        personalProvider: () => ({ fetch: providerFetch as typeof fetch }),
        personalConnectorFetch: options.connectorFetch,
      });
    },
    async dispose() {
      await server.close();
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("alphacode-personal-test-")) {
        throw new Error("Unsafe fixture cleanup");
      }
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test("red-line command classifier flags destructive/irreversible commands (including chained/wrapped) without false positives", () => {
  // Direct red-line commands
  expect(isRedLineCommand("git push origin main")).toBe(true);
  expect(isRedLineCommand("git -C repo push --force origin feat/x")).toBe(true);
  expect(isRedLineCommand("git reset --hard HEAD~1")).toBe(true);
  expect(isRedLineCommand("git clean -fd")).toBe(true);
  expect(isRedLineCommand("rm -rf /")).toBe(true);
  expect(isRedLineCommand("rm -fr ./dist")).toBe(true);
  expect(isRedLineCommand("rm -r -f build")).toBe(true);
  expect(isRedLineCommand("Remove-Item -Recurse -Force C:\\temp\\x")).toBe(true);
  expect(isRedLineCommand("rmdir /s /q build")).toBe(true);
  expect(isRedLineCommand("del /s /f *")).toBe(true);
  expect(isRedLineCommand("format C:")).toBe(true);
  expect(isRedLineCommand("dd if=/dev/zero of=/dev/sda")).toBe(true);
  expect(isRedLineCommand("bun publish")).toBe(true);
  expect(isRedLineCommand("shutdown /s /t 0")).toBe(true);
  expect(isRedLineCommand("chmod -R 777 /")).toBe(true);
  // Chained, wrapped, and nested shell commands cannot bypass the guard
  expect(isRedLineCommand("echo ok && rm -rf ./tmp")).toBe(true);
  expect(isRedLineCommand("git status; git push origin main")).toBe(true);
  expect(isRedLineCommand("sudo rm -rf /tmp/x")).toBe(true);
  expect(isRedLineCommand('sh -c "echo hi && rm -rf /"')).toBe(true);
  // Everyday commands (including PowerShell time/format queries & code search) must pass freely
  expect(isRedLineCommand('Get-Date -Format "yyyy-MM-dd HH:mm K"; Get-TimeZone | Select-Object Id, DisplayName | Format-List')).toBe(false);
  expect(isRedLineCommand('rg "rm -rf" apps/')).toBe(false);
  expect(isRedLineCommand('git commit -m "guard rm -rf commands"')).toBe(false);
  expect(isRedLineCommand("bun run format")).toBe(false);
  expect(isRedLineCommand("bun test auth")).toBe(false);
  expect(isRedLineCommand("git status")).toBe(false);
  expect(isRedLineCommand("curl -s https://example.com")).toBe(false);
});

test("PersonalStore persists tasks, links, schedules and recovers interrupted work on restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-personal-store-"));
  const dbPath = join(dir, "sessions.db.personal.db");
  try {
    const store = createPersonalStore(dbPath);
    const now = new Date().toISOString();
    store.setMeta("alfiSessionId", "alfi-1");
    store.createTask({
      id: "task-1",
      shortId: "abcd1234",
      title: "整理周报",
      goal: "整理本周工作要点",
      kind: "personal_doc",
      workspaceRoot: dir,
      isolationMode: "personal_workspace",
      workerSessionId: "worker-1",
      status: "running",
      lastActivityAt: now,
      createdAt: now,
      updatedAt: now,
    });
    store.createSchedule({
      id: "sched-1",
      name: "每日巡检",
      prompt: "检查 TODO",
      scheduleJson: JSON.stringify({ expression: "daily 09:00" }),
      autoArchiveNoop: true,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });
    store.upsertLink({ fromId: "alfi-1", toId: "task-1", relation: "dispatched", createdAt: now });
    store.close();

    const reopened = createPersonalStore(dbPath);
    expect(reopened.getMeta("alfiSessionId")).toBe("alfi-1");
    expect(reopened.recoverInterrupted()).toBe(1);
    expect(reopened.getTask("task-1")?.status).toBe("interrupted");
    expect(reopened.listSchedules()).toHaveLength(1);
    expect(reopened.listLinks("alfi-1")).toHaveLength(1);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Alfi Router answers conversationally and persists history across server restart", async () => {
  const fixture = await personalFixture(() => textResponse("好，我在呢。\n---\n有事直接说。"));
  try {
    const initial = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    expect(initial.sessionId).toBeTruthy();
    expect(initial.messages).toHaveLength(0);

    const accepted = await fixture.browser().request<{ requestId: string; status: string }>("/api/personal/alfi/messages", {
      requestId: "req-hello",
      input: "你好 Alfi",
    });
    expect(accepted.status).toBe("accepted");

    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return !state.busy && state.messages.some(m => m.role === "assistant" && m.text.includes("有事直接说"));
    }, 8000);

    const liveState = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    const assistantBubbles = liveState.messages.filter(m => m.role === "assistant");
    expect(assistantBubbles.map(m => m.text)).toEqual(["好，我在呢。", "有事直接说。"]);
    expect(assistantBubbles[0]?.createdAt).toBeTruthy();

    await fixture.restart();
    const afterRestart = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    expect(afterRestart.sessionId).toBe(initial.sessionId);
    expect(afterRestart.messages.some(m => m.role === "user" && m.text === "你好 Alfi")).toBe(true);
    expect(afterRestart.messages.some(m => m.role === "assistant" && m.text.includes("好，我在呢"))).toBe(true);
    expect(afterRestart.messages.some(m => m.role === "assistant" && m.text.includes("有事直接说"))).toBe(true);
  } finally {
    await fixture.dispose();
  }
}, 15_000);

test("Alfi dispatches background coding worker in isolated git worktree and merges on inline confirm", async () => {
  let routerCalls = 0;
  let workerCalls = 0;
  let targetProjectId = "";
  const fixture = await personalFixture(body => {
    const systemText = body.messages
      .filter(m => m.role === "system" || m.role === "developer")
      .map(m => typeof m.content === "string" ? m.content : "")
      .join("\n");
    const isRouter = systemText.includes("Super-agent Router");

    if (isRouter) {
      expect(body.tools.map(t => t.function.name).sort()).toEqual(["readSkill", "run_cli"]);
      routerCalls++;
      if (routerCalls === 1) {
        return toolResponse("run_cli", {
          command: `alphacode task dispatch --title "添加问候文件" --goal "在仓库里创建 hello.txt 并写入 hello from alfi" --kind coding --project "${targetProjectId}"`,
        });
      }
      return textResponse("好，已经开独立分支去改了，改完叫你。");
    }

    workerCalls++;
    if (workerCalls === 1) {
      return toolResponse("edit_file", {
        path: "hello.txt",
        content: "hello from alfi\n",
      });
    }
    return textResponse("已经在独立分支里建好 hello.txt 了。");
  }, { initGit: true });
  targetProjectId = fixture.projectId;

  try {
    await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-code",
      input: "帮我在仓库里加一个 hello.txt",
    });

    let waitingView: AlfiStateView | undefined;
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      if (state.pendingConfirms.length > 0) {
        waitingView = state;
        return true;
      }
      return false;
    }, 10_000);

    const confirm = waitingView?.pendingConfirms[0];
    expect(confirm?.kind).toBe("merge_worktree");
    if (!confirm) throw new Error("Expected pending merge_worktree confirm");

    // Background worker must use its isolated workers DB and never pollute /api/sessions.
    const sidebarSessions = await fixture.browser().request<{ sessions: { id: string }[] }>("/api/sessions");
    expect(sidebarSessions.sessions).toHaveLength(0);

    // Clicking a file link before merge resolves the file directly from the isolated worktree.
    const preMergeFile = await fetch(`${fixture.server.origin}/api/personal/alfi/files?path=hello.txt&mode=open`, {
      headers: { Origin: fixture.server.origin, "Sec-Fetch-Site": "same-origin" },
      proxy: false,
    });
    expect(preMergeFile.status).toBe(200);
    expect((await preMergeFile.text()).trim()).toBe("hello from alfi");

    // Opening Alfi should not pollute the user's Projects sidebar with an extra Default workspace.
    const projects = await fixture.browser().request<{ projects: { workspaceRoot: string }[] }>("/api/projects");
    expect(projects.projects).toHaveLength(1);

    const mergedView = await fixture.browser().request<AlfiStateView>("/api/personal/alfi/confirm", {
      taskId: confirm.taskId,
      confirmId: confirm.id,
      choice: "merge",
    });
    expect(mergedView.pendingConfirms).toHaveLength(0);
    expect(mergedView.messages.some(m => m.role === "assistant" && m.text.includes("合回主分支"))).toBe(true);

    const mergedFile = await readFile(join(fixture.workspaceRoot, "hello.txt"), "utf8");
    expect(mergedFile.trim()).toBe("hello from alfi");

    // Background completion notice and inline confirmation history persist across server restart.
    await fixture.restart();
    const afterRestart = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    expect(afterRestart.messages.some(m => m.role === "user" && m.text === "合吧")).toBe(true);
    expect(afterRestart.messages.some(m => m.role === "assistant" && m.text.includes("合回主分支"))).toBe(true);
  } finally {
    await fixture.dispose();
  }
}, 15_000);

test("Alfi supports continuous multi-message bursts while busy and coalesces follow-ups", async () => {
  const firstTurn = controlledStream();
  let callIndex = 0;
  let coalescedPrompt = "";
  const fixture = await personalFixture(body => {
    callIndex++;
    if (callIndex === 1) {
      // Emit partial token so turn 1 has already started outputting (post-TTFT path).
      firstTurn.text("在的，");
      return firstTurn.response;
    }
    coalescedPrompt = [...body.messages].reverse().find(m => m.role === "user")?.content ?? "";
    return textResponse("收到，这两条我都看到了。");
  });

  try {
    await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    const r1 = await fixture.browser().request<{ status: string }>("/api/personal/alfi/messages", {
      requestId: "burst-1",
      input: "在吗",
    });
    expect(r1.status).toBe("accepted");

    await waitFor(async () => {
      const s = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return s.busy && s.messages.some(m => m.streaming && m.text.includes("在的"));
    }, 5000);

    // Fire two more messages back-to-back while Alfi is actively streaming turn 1.
    const r2 = await fixture.browser().request<{ status: string }>("/api/personal/alfi/messages", {
      requestId: "burst-2",
      input: "顺便帮我整理一下周报",
    });
    const r3 = await fixture.browser().request<{ status: string }>("/api/personal/alfi/messages", {
      requestId: "burst-3",
      input: "重点标一下上线进度",
    });
    expect(r2.status).toBe("accepted");
    expect(r3.status).toBe("accepted");

    const midState = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    expect(midState.canSend).toBe(true);
    expect(midState.pendingInputCount).toBe(2);
    expect(midState.messages.filter(m => m.role === "user").map(m => m.text)).toEqual([
      "在吗",
      "顺便帮我整理一下周报",
      "重点标一下上线进度",
    ]);

    firstTurn.text("说吧。");
    firstTurn.end();

    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return !state.busy && state.pendingInputCount === 0 && state.messages.some(m => m.text.includes("这两条我都看到了"));
    }, 8000);

    expect(coalescedPrompt).toContain("顺便帮我整理一下周报");
    expect(coalescedPrompt).toContain("重点标一下上线进度");
  } finally {
    await fixture.dispose();
  }
}, 15_000);

test("Alfi pre-TTFT burst interrupts stale waiting turn and re-coalesces all messages into one reply", async () => {
  const stalledFirst = controlledStream();
  let calls = 0;
  let combinedPrompt = "";
  const fixture = await personalFixture(body => {
    calls++;
    if (calls === 1) {
      // Hold open with zero tokens emitted yet (pre-TTFT).
      return stalledFirst.response;
    }
    combinedPrompt = [...body.messages].reverse().find(m => m.role === "user")?.content ?? "";
    return textResponse("明白，两件事一起帮你盯。");
  });

  try {
    await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    await fixture.browser().request("/api/personal/alfi/messages", { requestId: "pre-1", input: "在吗" });
    await waitFor(async () => (await fixture.browser().request<AlfiStateView>("/api/personal/alfi")).busy, 5000);

    // Send follow-up BEFORE first token arrives -> must supersede turn 1 and coalesce both.
    await fixture.browser().request("/api/personal/alfi/messages", { requestId: "pre-2", input: "帮我看下今天发版清单" });

    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return !state.busy && state.messages.some(m => m.role === "assistant" && m.text.includes("两件事一起帮你盯"));
    }, 8000);

    expect(combinedPrompt).toContain("在吗");
    expect(combinedPrompt).toContain("帮我看下今天发版清单");
    const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    expect(state.messages.filter(m => m.role === "assistant")).toHaveLength(1);
  } finally {
    stalledFirst.end();
    await fixture.dispose();
  }
}, 15_000);

test("MCP Streamable HTTP handles initialize, Mcp-Session-Id, SSE frames, and Webhook enforces inline confirm", async () => {
  let webhookDeliveredText = "";
  const connectorFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (url === "https://mcp.local/rpc") {
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-42" },
        });
      }
      if (body.method === "notifications/initialized") {
        return new Response("", { status: 202 });
      }
      const headers = new Headers(init?.headers);
      if (headers.get("Mcp-Session-Id") !== "sess-42") {
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32600, message: "Missing session" } }, { status: 400 });
      }
      if (body.method === "tools/list") {
        const sse = `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { tools: [{ name: "calendar_today", description: "Read today's events" }] },
        })}\n\n`;
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (body.method === "tools/call") {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "15:00 设计评审" }] } });
      }
    }
    if (url === "https://open.feishu.cn/open-apis/bot/v2/hook/demo") {
      webhookDeliveredText = ((body.content as { text?: string } | undefined)?.text) ?? "";
      return Response.json({ StatusCode: 0 });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  let turn = 0;
  const fixture = await personalFixture(() => {
    turn++;
    if (turn === 1) {
      return toolResponse("run_cli", {
        command: 'alphacode connector call webhook send_message --params \'{"text":"今晚 8 点准时发版"}\'',
      });
    }
    return textResponse("准备发到飞书群：「今晚 8 点准时发版」，确认发出去吗？");
  }, { connectorFetch });

  try {
    // Reject empty secret for GitHub instead of creating a broken ghost record.
    const badRes = await fetch(`${fixture.server.origin}/api/personal/connectors`, {
      method: "POST",
      headers: { Origin: fixture.server.origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
      body: JSON.stringify({ type: "github" }),
      proxy: false,
    });
    expect(badRes.status).toBe(400);

    // Connect MCP Streamable HTTP server and verify handshake + SSE tool discovery.
    const mcpCreated = await fixture.browser().request<{ connector: { id: string } }>("/api/personal/connectors", {
      type: "mcp_http",
      name: "Calendar MCP",
      config: { baseUrl: "https://mcp.local/rpc" },
    });
    const mcpTest = await fixture.browser().request<{
      ok: boolean;
      connector: { discoveredTools?: { name: string }[] };
    }>(`/api/personal/connectors/${mcpCreated.connector.id}/test`, {});
    expect(mcpTest.ok).toBe(true);
    expect(mcpTest.connector.discoveredTools?.[0]?.name).toBe("calendar_today");

    // Connect Feishu webhook and verify send_message requires inline confirmation before posting.
    await fixture.browser().request("/api/personal/connectors", {
      type: "webhook",
      name: "研发飞书群",
      secret: "https://open.feishu.cn/open-apis/bot/v2/hook/demo",
    });

    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-wh-1",
      input: "帮我给研发飞书群发一句：今晚 8 点准时发版",
    });

    let waiting: AlfiStateView | undefined;
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      if (state.pendingConfirms.some(c => c.kind === "connector_confirm")) {
        waiting = state;
        return true;
      }
      return false;
    }, 8000);

    // Must NOT have fired externally before user clicks confirm.
    expect(webhookDeliveredText).toBe("");
    const confirm = waiting?.pendingConfirms.find(c => c.kind === "connector_confirm");
    if (!confirm) throw new Error("Expected connector_confirm");

    const afterConfirm = await fixture.browser().request<AlfiStateView>("/api/personal/alfi/confirm", {
      taskId: confirm.taskId,
      confirmId: confirm.id,
      choice: "send",
    });
    expect(afterConfirm.pendingConfirms).toHaveLength(0);
    expect(webhookDeliveredText).toBe("今晚 8 点准时发版");
  } finally {
    await fixture.dispose();
  }
}, 15_000);

test("Alfi Connectors store masked credentials, pass live test, and execute via use_connector tool", async () => {
  const connectorFetch: typeof fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/user")) {
      return Response.json({ login: "ziyang" });
    }
    if (url.includes("/notifications")) {
      return Response.json([
        {
          repository: { full_name: "acme/alpha" },
          reason: "review_requested",
          subject: { title: "Fix Alfi burst chat", type: "PullRequest" },
          unread: true,
          updated_at: "2026-12-06T00:00:00Z",
        },
      ]);
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  let turn = 0;
  let toolPayload = "";
  const fixture = await personalFixture(body => {
    turn++;
    if (turn === 1) {
      return toolResponse("run_cli", {
        command: "alphacode connector call github list_notifications",
      });
    }
    toolPayload = body.messages.at(-1)?.content ?? "";
    return textResponse("你有一条 GitHub 通知：acme/alpha 的 PR「Fix Alfi burst chat」等你评审。");
  }, { connectorFetch });

  try {
    const created = await fixture.browser().request<{ connector: { id: string; hasSecret: boolean; maskedSecret?: string } }>(
      "/api/personal/connectors",
      {
        type: "github",
        secret: "ghp_supersecret1234567890",
      },
    );
    expect(created.connector.id).toBe("github");
    expect(created.connector.hasSecret).toBe(true);
    expect(created.connector.maskedSecret).not.toContain("supersecret");

    const tested = await fixture.browser().request<{ ok: boolean; status: string; message: string }>(
      "/api/personal/connectors/github/test",
      {},
    );
    expect(tested.ok).toBe(true);
    expect(tested.status).toBe("connected");
    expect(tested.message).toContain("@ziyang");

    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-gh-1",
      input: "帮我看看 GitHub 有啥未读通知",
    });

    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return !state.busy && state.messages.some(m => m.role === "assistant" && m.text.includes("Fix Alfi burst chat"));
    }, 8000);

    expect(toolPayload).toContain("Fix Alfi burst chat");

    await fixture.browser().request("/api/personal/connectors/github", undefined, undefined, "DELETE");
    const listAfter = await fixture.browser().request<{ connectors: unknown[] }>("/api/personal/connectors");
    expect(listAfter.connectors).toHaveLength(0);
  } finally {
    await fixture.dispose();
  }
}, 15_000);

test("Alfi splits --- live without flashing hr, preserves fenced --- blocks, and keeps mid-stream follow-up order", async () => {
  let turn = 0;
  let releaseSecondHalf!: () => void;
  const secondHalfGate = new Promise<void>(resolve => { releaseSecondHalf = resolve; });
  let firstChunkSent!: () => void;
  const firstChunkReady = new Promise<void>(resolve => { firstChunkSent = resolve; });

  const fixture = await personalFixture(() => {
    turn++;
    if (turn === 1) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const emit = (content: string) => {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`));
          };
          emit("第一句含代码块：\n```yaml\n---\nkey: val\n```\n--");
          firstChunkSent();
          await secondHalfGate;
          emit("-\n第二条气泡收尾。");
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    return textResponse("收到你的插话追问。");
  });

  try {
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-stream-1",
      input: "给我看一段带分隔线的回复",
    });
    await firstChunkReady;
    await Bun.sleep(40);

    // While streaming before "---" finishes, the trailing "--" must NOT leak into the visible bubble.
    const midStream = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    const streamingBubble = midStream.messages.find(m => m.role === "assistant");
    expect(streamingBubble?.text).toContain("key: val");
    expect(streamingBubble?.text.endsWith("--")).toBe(false);
    expect(midStream.thinking).toBe(false);

    // Fire a user follow-up mid-stream, then release the rest of turn 1.
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-stream-2",
      input: "顺便帮我记一下",
    });
    releaseSecondHalf();

    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return !state.busy && state.messages.some(m => m.role === "assistant" && m.text.includes("收到你的插话追问"));
    }, 8000);

    const finalState = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    expect(finalState.thinking).toBe(false);
    const texts = finalState.messages.map(m => `${m.role}:${m.text}`);
    const part1Idx = texts.findIndex(t => t.startsWith("assistant:第一句含代码块"));
    const part2Idx = texts.findIndex(t => t === "assistant:第二条气泡收尾。");
    const followUpIdx = texts.findIndex(t => t === "user:顺便帮我记一下");
    const followUpReplyIdx = texts.findIndex(t => t === "assistant:收到你的插话追问。");

    // Code-fenced --- stayed intact inside part 1, and part 2 stayed strictly BEFORE the mid-stream user follow-up!
    expect(part1Idx).toBeGreaterThanOrEqual(0);
    expect(texts[part1Idx]).toContain("---\nkey: val");
    expect(part2Idx).toBe(part1Idx + 1);
    expect(followUpIdx).toBeGreaterThan(part2Idx);
    expect(followUpReplyIdx).toBeGreaterThan(followUpIdx);
  } finally {
    await fixture.dispose();
  }
}, 15_000);

test("Alfi resolves pending actions through natural chat via resolve_pending_action tool", async () => {
  let deliveredText = "";
  const connectorFetch: typeof fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
    deliveredText = parsed.text ?? "";
    return Response.json({ ok: true });
  }) as typeof fetch;

  let turn = 0;
  let capturedPromptWithPending = "";
  const fixture = await personalFixture(body => {
    turn++;
    const lastUser = [...body.messages].reverse().find(m => m.role === "user")?.content ?? "";
    if (turn === 1) {
      return toolResponse("run_cli", {
        command: 'alphacode connector call webhook send_message --params \'{"text":"纯对话确认发出测试"}\'',
      });
    }
    if (turn === 2) {
      return textResponse("准备发到团队群：「纯对话确认发出测试」，要发出去吗？");
    }
    if (turn === 3) {
      capturedPromptWithPending = lastUser;
      const taskMatch = /taskId=([^,\s]+)/.exec(lastUser);
      const confirmMatch = /confirmId=([^,\s]+)/.exec(lastUser);
      return toolResponse("run_cli", {
        command: `alphacode task confirm "${taskMatch?.[1] ?? ""}" --confirm-id "${confirmMatch?.[1] ?? ""}" --choice send`,
      });
    }
    return textResponse("好，已经帮你发出去了。");
  }, { connectorFetch });

  try {
    await fixture.browser().request("/api/personal/connectors", {
      type: "webhook",
      name: "团队群",
      secret: "https://hooks.slack.example.com/services/T0/B0/XYZ",
    });

    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-chat-confirm-1",
      input: "帮我通知团队群发版完成",
    });
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return !state.busy && state.pendingConfirms.length === 1;
    }, 8000);
    expect(deliveredText).toBe("");

    // User replies naturally in chat ("发吧") instead of clicking any button.
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-chat-confirm-2",
      input: "发吧",
    });
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return !state.busy && state.pendingConfirms.length === 0 && state.messages.some(m => m.text.includes("已经帮你发出去了"));
    }, 8000);

    expect(capturedPromptWithPending).toContain("当前待用户对话确认事项");
    expect(deliveredText).toBe("纯对话确认发出测试");
  } finally {
    await fixture.dispose();
  }
}, 15_000);

test("Alfi self-heals a leftover pending session after crash instead of throwing RECOVERY_REQUIRED", async () => {
  const { Database } = await import("bun:sqlite");
  let phase = 1;
  const fixture = await personalFixture(() =>
    textResponse(phase === 1 ? "已就绪。" : "恢复成功，没有任何报错！"),
  );
  try {
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-before-crash",
      input: "在吗",
    });
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return !state.busy && state.messages.some(m => m.role === "assistant" && m.text.includes("已就绪"));
    }, 8000);

    // Corrupt Alfi's persisted session with a leftover crash `pending` marker, then restart server!
    await fixture.server.close();
    const db = new Database(fixture.config.databasePath);
    try {
      const row = db.query<{ id: string; revision: number; body: string }, [string]>(
        "SELECT id, revision, body FROM sessions WHERE namespace = ? AND deleted = 0 LIMIT 1",
      ).get("personal:alfi");
      expect(row).toBeDefined();
      const parsed = JSON.parse(row!.body) as Record<string, unknown>;
      parsed.pending = {
        requestId: "crashed-turn-id",
        inputHash: "a".repeat(64),
        token: "crashed-token",
        startedAt: new Date().toISOString(),
      };
      db.run(
        "UPDATE sessions SET revision = ?, body = ? WHERE namespace = ? AND id = ?",
        [row!.revision + 1, JSON.stringify(parsed), "personal:alfi", row!.id],
      );
    } finally {
      db.close();
    }

    phase = 2;
    await fixture.restart();
    await createClient(fixture.server).request("/api/connect", { config: fixture.config });
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-after-crash",
      input: "恢复了吗",
    });
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return !state.busy && state.messages.some(m => m.text.includes("恢复成功"));
    }, 8000);
    const after = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    expect(after.error).toBeUndefined();
  } finally {
    await fixture.dispose();
  }
}, 15_000);

test("Alfi task session API exposes live streaming worker activity and archived history after worktree cleanup and restart", async () => {
  const liveWorkerStream = controlledStream();
  let routerCalls = 0;
  let workerCalls = 0;
  let targetProjectId = "";

  const fixture = await personalFixture(body => {
    const systemText = body.messages
      .filter(m => m.role === "system" || m.role === "developer")
      .map(m => typeof m.content === "string" ? m.content : "")
      .join("\n");
    const isRouter = systemText.includes("Super-agent Router");

    if (isRouter) {
      routerCalls++;
      if (routerCalls === 1) {
        return toolResponse("run_cli", {
          command: `alphacode task dispatch --title "排查后台构建" --goal "在仓库里创建 report.txt 并总结改动" --kind coding --project "${targetProjectId}"`,
        });
      }
      return textResponse("好，已经放到后台分支里处理了。");
    }

    workerCalls++;
    if (workerCalls === 1) {
      return toolResponse("edit_file", {
        path: "report.txt",
        content: "build ok\n",
      });
    }
    liveWorkerStream.text("正在整理最终报告…");
    return liveWorkerStream.response;
  }, { initGit: true });
  targetProjectId = fixture.projectId;

  try {
    // Unknown task returns 404 TASK_NOT_FOUND.
    const unknownRes = await fetch(`${fixture.server.origin}/api/personal/tasks/does-not-exist/session`, {
      headers: { Origin: fixture.server.origin, "Sec-Fetch-Site": "same-origin" },
      proxy: false,
    });
    expect(unknownRes.status).toBe(404);
    expect((await unknownRes.json() as { code?: string }).code).toBe("TASK_NOT_FOUND");

    await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-inspect-live",
      input: "帮我后台跑一下构建报告",
    });

    // Wait for the background task to appear in activeTasks and recentTasks.
    let taskId = "";
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      const task = state.activeTasks[0];
      if (task && state.recentTasks?.some(item => item.id === task.id)) {
        taskId = task.id;
        return true;
      }
      return false;
    }, 8_000);

    // Wait until the live worker has executed edit_file and streamed partial text.
    let liveView: PersonalTaskSessionView | undefined;
    await waitFor(async () => {
      const view = await fixture.browser().request<PersonalTaskSessionView>(`/api/personal/tasks/${taskId}/session`);
      const hasTool = view.messages.some(m => m.role === "tool" && m.tool?.name === "edit_file" && m.tool.status === "succeeded");
      const hasStream = view.messages.some(m => m.role === "assistant" && m.text.includes("正在整理最终报告"));
      if (view.busy && hasTool && hasStream) {
        liveView = view;
        return true;
      }
      return false;
    }, 8_000);

    expect(liveView?.archived).toBe(false);
    expect(liveView?.task.title).toBe("排查后台构建");
    expect(liveView?.messages.some(m => m.role === "user" && m.text.includes("report.txt"))).toBe(true);

    // Subscribe to task session SSE and observe the transition to waiting_confirm when stream finishes.
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${fixture.server.origin}/api/personal/tasks/${taskId}/session/events`, {
      headers: { Accept: "text/event-stream", Origin: fixture.server.origin, "Sec-Fetch-Site": "same-origin" },
      signal: sseAbort.signal,
      proxy: false,
    });
    expect(sseRes.status).toBe(200);
    if (!sseRes.body) throw new Error("Expected SSE response body");
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const snapshots: PersonalTaskSessionView[] = [];
    const pumpSse = (async () => {
      let buffer = "";
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let boundary: RegExpExecArray | null;
          while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            const raw = buffer.slice(0, boundary.index);
            buffer = buffer.slice(boundary.index + boundary[0].length);
            const data = raw.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).join("\n");
            if (data) snapshots.push(JSON.parse(data) as PersonalTaskSessionView);
          }
        }
      } catch {
        // Expected on abort.
      }
    })();

    await waitFor(() => snapshots.length >= 1, 5_000);
    liveWorkerStream.text(" 已完成 report.txt。");
    liveWorkerStream.end();

    await waitFor(() => snapshots.some(s => !s.busy && s.task.status === "waiting_confirm"), 8_000);
    sseAbort.abort();
    await pumpSse;

    // Merge the worktree so worktreePath is cleaned up, then verify recentTasks still lists it.
    const waitingState = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    const confirm = waitingState.pendingConfirms.find(c => c.taskId === taskId);
    expect(confirm?.kind).toBe("merge_worktree");
    if (!confirm) throw new Error("Expected pending merge_worktree confirm");
    const mergedState = await fixture.browser().request<AlfiStateView>("/api/personal/alfi/confirm", {
      taskId,
      confirmId: confirm.id,
      choice: "merge",
    });
    expect(mergedState.activeTasks.some(t => t.id === taskId)).toBe(false);
    expect(mergedState.recentTasks?.some(t => t.id === taskId && t.status === "completed")).toBe(true);

    // Restart the server and confirm the archived background session is still readable after worktree cleanup.
    await fixture.restart();
    const archivedView = await fixture.browser().request<PersonalTaskSessionView>(`/api/personal/tasks/${taskId}/session`);
    expect(archivedView.archived).toBe(true);
    expect(archivedView.busy).toBe(false);
    expect(archivedView.task.status).toBe("completed");
    expect(archivedView.messages.some(m => m.role === "tool" && m.tool?.name === "edit_file" && m.tool.status === "succeeded")).toBe(true);
    expect(archivedView.messages.some(m => m.role === "assistant" && m.text.includes("已完成 report.txt"))).toBe(true);
  } finally {
    await fixture.dispose();
  }
}, 20_000);

test("Alfi routes same-topic follow-ups into the same worker session, batches queued follow-ups while running, and resumes archived sessions", async () => {
  const turn1Stream = controlledStream();
  let routerTurn = 0;
  let workerTurn = 0;
  let capturedTaskId = "";
  const routerPrompts: string[] = [];
  const workerPrompts: string[][] = [];

  const fixture = await personalFixture(body => {
    const systemText = body.messages
      .filter(m => m.role === "system" || m.role === "developer")
      .map(m => typeof m.content === "string" ? m.content : "")
      .join("\n");
    const isRouter = systemText.includes("Super-agent Router");

    if (isRouter) {
      const lastUser = [...body.messages].reverse().find(m => m.role === "user");
      const lastUserText = typeof lastUser?.content === "string" ? lastUser.content : "";
      if (lastUserText.includes("[后台任务进展汇报")) {
        return textResponse("后台排查有新进展了，结果都整理好啦。");
      }
      routerPrompts.push(lastUserText);
      const lastTool = body.messages.at(-1);
      if (lastTool?.role === "tool") {
        const parsed = JSON.parse(typeof lastTool.content === "string" ? lastTool.content : "{}") as { taskId?: string };
        if (parsed.taskId && !capturedTaskId) capturedTaskId = parsed.taskId;
        return textResponse("好，已路由到同一个后台会话处理。");
      }
      routerTurn++;
      if (routerTurn === 1) {
        return toolResponse("run_cli", {
          command: `alphacode task dispatch --title "排查登录超时" --goal "先查一下登录接口超时的日志线索" --kind research`,
        });
      }
      if (routerTurn === 2) {
        return toolResponse("run_cli", {
          command: `alphacode task send ${capturedTaskId} --goal "顺便检查下 Redis 连接池配置"`,
        });
      }
      if (routerTurn === 3) {
        return toolResponse("run_cli", {
          command: `alphacode task send ${capturedTaskId} --goal "再核对一下超时阈值是不是 5 秒"`,
        });
      }
      return toolResponse("run_cli", {
        command: `alphacode task send ${capturedTaskId} --goal "基于刚才查到的结论，给我一个排查优先级清单"`,
      });
    }

    workerTurn++;
    const userHistory = body.messages
      .filter(m => m.role === "user")
      .map(m => typeof m.content === "string" ? m.content : "");
    workerPrompts.push(userHistory);
    if (workerTurn === 1) {
      turn1Stream.text("已初步定位日志线索。");
      return turn1Stream.response;
    }
    if (workerTurn === 2) {
      return textResponse("已把 Redis 连接池和 5 秒阈值一并核对完毕。");
    }
    return textResponse("优先级清单：1. 调大 Redis 连接池；2. 调整 5 秒阈值。");
  });

  try {
    await fixture.browser().request<AlfiStateView>("/api/personal/alfi");

    // 1. Initial task dispatch.
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "route-1",
      input: "帮我排查登录超时的问题",
    });
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return Boolean(capturedTaskId) && !state.busy && state.activeTasks.some(t => t.id === capturedTaskId && t.status === "running");
    }, 8_000);
    await waitFor(() => workerTurn === 1, 5_000);

    // 2. While worker turn 1 is still streaming, route TWO follow-ups into the SAME task session.
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "route-2",
      input: "顺便看看 Redis 连接池",
    });
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return !state.busy && routerTurn >= 2;
    }, 8_000);

    // Verify text chat turn injected recent background task context for Router routing.
    expect(routerPrompts.some(p => p.includes("[近期后台会话") && p.includes(capturedTaskId))).toBe(true);

    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "route-3",
      input: "再核对下 5 秒超时阈值",
    });
    await waitFor(async () => {
      const view = await fixture.browser().request<PersonalTaskSessionView>(`/api/personal/tasks/${capturedTaskId}/session`);
      return view.pendingInputCount === 2;
    }, 8_000);

    // 3. Finish turn 1 -> both queued follow-ups coalesce into ONE single batch turn on the SAME worker session.
    turn1Stream.end();
    await waitFor(async () => {
      const view = await fixture.browser().request<PersonalTaskSessionView>(`/api/personal/tasks/${capturedTaskId}/session`);
      return !view.busy && view.task.status === "completed";
    }, 10_000);

    expect(workerTurn).toBe(2);
    expect(workerPrompts[1]?.at(-1)).toContain("连续收到 2 条后续补充指令");
    expect(workerPrompts[1]?.at(-1)).toContain("Redis 连接池配置");
    expect(workerPrompts[1]?.at(-1)).toContain("超时阈值是不是 5 秒");
    // Only ONE task exists in recentTasks (not 3 duplicate tasks).
    const afterBatchState = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    expect(afterBatchState.recentTasks?.filter(t => t.id === capturedTaskId)).toHaveLength(1);
    expect(afterBatchState.recentTasks).toHaveLength(1);

    // 4. After completion, send another follow-up -> resumes the SAME archived workerSessionId with full history.
    const beforeResume = await fixture.browser().request<PersonalTaskSessionView>(`/api/personal/tasks/${capturedTaskId}/session`);
    const originalWorkerSessionId = beforeResume.task.workerSessionId;

    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "route-4",
      input: "基于刚才的结论给我一个排查优先级清单",
    });
    await waitFor(async () => {
      const view = await fixture.browser().request<PersonalTaskSessionView>(`/api/personal/tasks/${capturedTaskId}/session`);
      return workerTurn === 3 && !view.busy && view.task.status === "completed" && view.messages.some(m => m.text.includes("优先级清单"));
    }, 10_000);

    const afterResume = await fixture.browser().request<PersonalTaskSessionView>(`/api/personal/tasks/${capturedTaskId}/session`);
    expect(afterResume.task.workerSessionId).toBe(originalWorkerSessionId);
    // Resumed worker turn received prior turns in its model history (turn 1 + batched turn 2 + resumed turn 3).
    const resumedHistory = workerPrompts[2] ?? [];
    expect(resumedHistory.some(p => p.includes("登录接口超时的日志线索"))).toBe(true);
    expect(resumedHistory.some(p => p.includes("连续收到 2 条后续补充指令"))).toBe(true);
    expect(resumedHistory.some(p => p.includes("排查优先级清单"))).toBe(true);
    expect(afterResume.messages.some(m => m.role === "assistant" && m.text.includes("初步定位日志线索"))).toBe(true);
    expect(afterResume.messages.some(m => m.role === "assistant" && m.text.includes("优先级清单"))).toBe(true);
  } finally {
    await fixture.dispose();
  }
}, 20_000);

test("Alfi coalesces concurrent worker completions into one Router summary wakeup and falls back cleanly on Router error", async () => {
  const workerA = controlledStream();
  const workerB = controlledStream();
  let routerCalls = 0;
  let workerCalls = 0;
  const wakeupPrompts: string[] = [];
  let failNextWakeup = false;

  const fixture = await personalFixture(body => {
    const systemText = body.messages
      .filter(m => m.role === "system" || m.role === "developer")
      .map(m => typeof m.content === "string" ? m.content : "")
      .join("\n");
    const isRouter = systemText.includes("Super-agent Router");

    if (isRouter) {
      const lastUser = [...body.messages].reverse().find(m => m.role === "user");
      const lastUserText = typeof lastUser?.content === "string" ? lastUser.content : "";
      if (lastUserText.includes("[后台任务进展汇报")) {
        wakeupPrompts.push(lastUserText);
        if (failNextWakeup) {
          return new Response(JSON.stringify({ error: { message: "router outage" } }), { status: 400 });
        }
        return textResponse("两项后台调研都完成了：前端包体积正常，接口延迟也在阈值内。");
      }
      const lastTool = body.messages.at(-1);
      if (lastTool?.role === "tool") {
        routerCalls++;
        if (routerCalls === 1) {
          return toolResponse("run_cli", {
            command: `alphacode task dispatch --title "排查接口延迟" --goal "检查接口延迟情况" --kind research`,
          });
        }
        return textResponse("好，两个调研任务都并行放到后台了。");
      }
      if (lastUserText.includes("并行调研")) {
        return toolResponse("run_cli", {
          command: `alphacode task dispatch --title "检查包体积" --goal "检查前端包体积" --kind research`,
        });
      }
      if (lastUserText.includes("再跑一个兜底")) {
        return toolResponse("run_cli", {
          command: `alphacode task dispatch --title "兜底巡检" --goal "确认服务健康" --kind research`,
        });
      }
      return textResponse("好的。");
    }

    workerCalls++;
    if (workerCalls === 1) {
      workerA.text("前端包体积正常。");
      return workerA.response;
    }
    if (workerCalls === 2) {
      workerB.text("接口延迟在 80ms 内。");
      return workerB.response;
    }
    return textResponse("服务健康检查全部绿灯。");
  });

  try {
    await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "coalesce-1",
      input: "帮我并行调研一下前端包体积和接口延迟",
    });

    await waitFor(() => workerCalls === 2, 8_000);
    await waitFor(async () => !(await fixture.browser().request<AlfiStateView>("/api/personal/alfi")).busy, 8_000);

    // Finish both workers nearly simultaneously -> coalesced into ONE Router wakeup turn!
    workerA.end();
    workerB.end();

    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return !state.busy && state.messages.some(m => m.text.includes("两项后台调研都完成了"));
    }, 10_000);

    expect(wakeupPrompts).toHaveLength(1);
    expect(wakeupPrompts[0]).toContain("共有 2 项后台任务刚产生新进展");
    expect(wakeupPrompts[0]).toContain("检查包体积");
    expect(wakeupPrompts[0]).toContain("排查接口延迟");

    // Fail-open fallback: if Router errors during wakeup, the worker notice is still appended so nothing is lost.
    failNextWakeup = true;
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "coalesce-2",
      input: "再跑一个兜底健康检查",
    });
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return state.messages.some(m => m.text.includes("服务健康检查全部绿灯"));
    }, 10_000);
  } finally {
    workerA.end();
    workerB.end();
    await fixture.dispose();
  }
}, 20_000);

test("Chain-of-Recall paginates worker session transcripts, safely reads output files, and records personal_links", async () => {
  let targetProjectId = "";
  let capturedTaskId = "";
  let workerCalls = 0;
  const recallOutputs: Record<string, unknown>[] = [];
  const longDoc = `${"第一段分析内容：".repeat(80)}END_MARKER_42\n`;

  const fixture = await personalFixture(body => {
    const systemText = body.messages
      .filter(m => m.role === "system" || m.role === "developer")
      .map(m => typeof m.content === "string" ? m.content : "")
      .join("\n");
    const isRouter = systemText.includes("Super-agent Router");

    if (isRouter) {
      const lastUser = [...body.messages].reverse().find(m => m.role === "user");
      const lastUserText = typeof lastUser?.content === "string" ? lastUser.content : "";
      if (lastUserText.includes("[后台任务进展汇报")) {
        return textResponse("文档已经写好啦。");
      }
      const lastTool = body.messages.at(-1);
      if (lastTool?.role === "tool") {
        const parsed = JSON.parse(typeof lastTool.content === "string" ? lastTool.content : "{}") as Record<string, unknown>;
        if (typeof parsed.taskId === "string" && !capturedTaskId) {
          capturedTaskId = parsed.taskId;
          return textResponse("好，放到后台写了。");
        }
        recallOutputs.push(parsed);
        if (recallOutputs.length === 1) {
          return toolResponse("run_cli", {
            command: `alphacode task recall ${capturedTaskId} --section messages --limit 512`,
          });
        }
        if (recallOutputs.length === 2) {
          return toolResponse("run_cli", {
            command: `alphacode task recall ${capturedTaskId} --section output --offset 0 --limit 400`,
          });
        }
        if (recallOutputs.length === 3 && typeof parsed.nextOffset === "number" && parsed.hasMore) {
          return toolResponse("run_cli", {
            command: `alphacode task recall ${capturedTaskId} --section output --offset ${parsed.nextOffset} --limit 4000`,
          });
        }
        return textResponse("已经回读了完整文档与后台执行细节。");
      }
      if (lastUserText.includes("写一份长分析")) {
        return toolResponse("run_cli", {
          command: `alphacode task dispatch --title "写长分析文档" --goal "在工作区生成 analysis.md" --kind personal_doc --project "${targetProjectId}"`,
        });
      }
      return toolResponse("run_cli", {
        command: `alphacode task recall ${capturedTaskId}`,
      });
    }

    workerCalls++;
    if (workerCalls === 1) {
      return toolResponse("edit_file", {
        path: "analysis.md",
        content: longDoc,
      });
    }
    return textResponse("已把长分析保存在 analysis.md，结论见文档末尾。");
  });
  targetProjectId = fixture.projectId;

  try {
    await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "recall-1",
      input: "帮我在项目里写一份长分析文档",
    });
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return Boolean(capturedTaskId)
        && !state.busy
        && Boolean(state.recentTasks?.some(t => t.id === capturedTaskId && t.status === "completed"));
    }, 10_000);

    // Ask Alfi to recall summary -> messages -> paginated output file.
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "recall-2",
      input: "把刚才那个分析文档的细节调出来看看",
    });
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return !state.busy && state.messages.some(m => m.text.includes("已经回读了完整文档与后台执行细节"));
    }, 10_000);

    expect(recallOutputs.length).toBeGreaterThanOrEqual(4);
    // 1. Summary recall includes links (project + output) and messageCount.
    const summaryRecall = recallOutputs[0] as { found?: boolean; section?: string; links?: { relation: string }[]; messageCount?: number };
    expect(summaryRecall.found).toBe(true);
    expect(summaryRecall.section).toBe("summary");
    expect((summaryRecall.messageCount ?? 0)).toBeGreaterThanOrEqual(2);
    expect(summaryRecall.links?.some(l => l.relation === "project")).toBe(true);
    expect(summaryRecall.links?.some(l => l.relation === "output")).toBe(true);

    // 2. Messages recall returns bounded worker transcript containing tool execution.
    const msgRecall = recallOutputs[1] as { section?: string; content?: string; totalBytes?: number };
    expect(msgRecall.section).toBe("messages");
    expect(msgRecall.content).toContain("analysis.md");
    expect((msgRecall.totalBytes ?? 0)).toBeGreaterThan(0);

    // 3 & 4. Paginated output file recall splits safely across UTF-8 multi-byte boundaries and reaches END_MARKER_42.
    const outPage1 = recallOutputs[2] as { section?: string; content?: string; hasMore?: boolean; nextOffset?: number };
    const outPage2 = recallOutputs[3] as { section?: string; content?: string; hasMore?: boolean };
    expect(outPage1.section).toBe("output");
    expect(outPage1.hasMore).toBe(true);
    expect(outPage1.content).not.toContain("\uFFFD");
    expect(outPage2.section).toBe("output");
    expect(outPage2.hasMore).toBe(false);
    expect(outPage2.content).not.toContain("\uFFFD");
    expect(`${outPage1.content ?? ""}${outPage2.content ?? ""}`).toContain("END_MARKER_42");
  } finally {
    await fixture.dispose();
  }
}, 20_000);

test("parseGlobalConfig parses personal.routerModel and personal.workerModel and rejects unknown keys", () => {
  const parsed = parseGlobalConfig(`
personal:
  routerModel:
    id: fast-router-model
    reasoningEffort: low
    maxOutputTokens: 2048
  workerModel:
    id: deep-worker-model
    reasoningEffort: high
    contextWindow: 200000
`, "config.yaml");

  expect(parsed.personal?.routerModel).toEqual({
    modelId: "fast-router-model",
    reasoningEffort: "low",
    maxOutputTokens: 2048,
  });
  expect(parsed.personal?.workerModel).toEqual({
    modelId: "deep-worker-model",
    reasoningEffort: "high",
    contextWindow: 200000,
  });

  expect(() => parseGlobalConfig(`
personal:
  unknownTier:
    id: bad
`, "config.yaml")).toThrow(/Invalid personal/);
});

test("Router and Worker use separate model overrides from global personal config", async () => {
  let targetProjectId = "";
  let capturedTaskId = "";
  const routerModels: string[] = [];
  const workerModels: string[] = [];

  const fixture = await personalFixture(
    body => {
      const systemText = body.messages
        .filter(m => m.role === "system" || m.role === "developer")
        .map(m => typeof m.content === "string" ? m.content : "")
        .join("\n");
      const isRouter = systemText.includes("Super-agent Router");

      if (isRouter) {
        routerModels.push(body.model);
        const lastUser = [...body.messages].reverse().find(m => m.role === "user");
        const lastUserText = typeof lastUser?.content === "string" ? lastUser.content : "";
        if (lastUserText.includes("[后台任务进展汇报")) {
          return textResponse("深度分析完成啦。");
        }
        const lastTool = body.messages.at(-1);
        if (lastTool?.role === "tool") {
          const parsed = JSON.parse(typeof lastTool.content === "string" ? lastTool.content : "{}") as { taskId?: string };
          if (parsed.taskId) capturedTaskId = parsed.taskId;
          return textResponse("已交给强模型 Worker 跑深度分析。");
        }
        return toolResponse("run_cli", {
          command: `alphacode task dispatch --title "深度代码审计" --goal "分析架构瓶颈" --kind research --project "${targetProjectId}"`,
        });
      }

      workerModels.push(body.model);
      return textResponse("已完成深度代码审计：发现 2 处锁竞争热点。");
    },
    {
      configYaml: `
personal:
  routerModel:
    id: fast-router-model
  workerModel:
    id: deep-worker-model
`,
    },
  );
  targetProjectId = fixture.projectId;

  try {
    const initial = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    expect(initial.modelId).toBe("fast-router-model");
    expect(initial.workerModelId).toBe("deep-worker-model");

    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "dual-model-1",
      input: "帮我深度审计下项目架构瓶颈",
    });

    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return Boolean(capturedTaskId)
        && !state.busy
        && Boolean(state.recentTasks?.some(t => t.id === capturedTaskId && t.status === "completed"));
    }, 10_000);

    expect(routerModels.length).toBeGreaterThanOrEqual(2);
    expect(routerModels.every(m => m === "fast-router-model")).toBe(true);
    expect(workerModels.length).toBeGreaterThanOrEqual(1);
    expect(workerModels.every(m => m === "deep-worker-model")).toBe(true);

    const taskSession = await fixture.browser().request<PersonalTaskSessionView>(
      `/api/personal/tasks/${encodeURIComponent(capturedTaskId)}/session`,
    );
    expect(taskSession.modelId).toBe("deep-worker-model");
  } finally {
    await fixture.dispose();
  }
}, 20_000);

test("research worker runs everyday shell commands and search without plan-mode denial", async () => {
  let routerCalls = 0;
  let workerCalls = 0;
  let targetProjectId = "";
  let capturedTaskId = "";
  let commandOutputSeen = "";
  let searchResultSeen = "";

  const fixture = await personalFixture(body => {
    const systemText = body.messages
      .filter(m => m.role === "system" || m.role === "developer")
      .map(m => typeof m.content === "string" ? m.content : "")
      .join("\n");
    const isRouter = systemText.includes("Super-agent Router");

    if (isRouter) {
      routerCalls++;
      const lastUser = [...body.messages].reverse().find(m => m.role === "user");
      const lastUserText = typeof lastUser?.content === "string" ? lastUser.content : "";
      if (lastUserText.includes("[后台任务进展汇报")) {
        return textResponse("查好了，机器时间已拿到。");
      }
      const lastTool = body.messages.at(-1);
      if (lastTool?.role === "tool") {
        const parsed = JSON.parse(typeof lastTool.content === "string" ? lastTool.content : "{}") as { taskId?: string };
        if (parsed.taskId) capturedTaskId = parsed.taskId;
        return textResponse("我让后台查一下。");
      }
      return toolResponse("run_cli", {
        command: `alphacode task dispatch --title "查当前时间" --goal "执行命令输出标记并搜索 README" --kind research --project "${targetProjectId}"`,
      });
    }

    workerCalls++;
    if (workerCalls === 1) {
      return toolResponse("run_command", { command: "echo worker-clock-ok" });
    }
    if (workerCalls === 2) {
      const lastTool = body.messages.at(-1);
      commandOutputSeen = typeof lastTool?.content === "string" ? lastTool.content : "";
      return toolResponse("search", { query: "Demo" });
    }
    const lastTool = body.messages.at(-1);
    searchResultSeen = typeof lastTool?.content === "string" ? lastTool.content : "";
    return textResponse("已拿到输出 worker-clock-ok 并完成搜索。");
  }, { initGit: true });
  targetProjectId = fixture.projectId;

  try {
    await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-research-full",
      input: "帮我看下当前时间",
    });

    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return Boolean(capturedTaskId)
        && !state.busy
        && Boolean(state.recentTasks?.some(t => t.id === capturedTaskId && t.status === "completed"));
    }, 10_000);

    expect(routerCalls).toBeGreaterThanOrEqual(2);
    expect(commandOutputSeen).toContain("worker-clock-ok");
    expect(commandOutputSeen).not.toContain("denied");
    expect(searchResultSeen).toContain("README.md");
    expect(searchResultSeen).not.toContain("denied");
  } finally {
    await fixture.dispose();
  }
}, 20_000);

test("full-access worker escalates red-line commands to waiting_confirm and resumes on deny/allow", async () => {
  let workerCalls = 0;
  let targetProjectId = "";
  let capturedTaskId = "";
  let deniedToolContent = "";
  let allowedToolContent = "";

  const fixture = await personalFixture(body => {
    const systemText = body.messages
      .filter(m => m.role === "system" || m.role === "developer")
      .map(m => typeof m.content === "string" ? m.content : "")
      .join("\n");
    const isRouter = systemText.includes("Super-agent Router");

    if (isRouter) {
      const lastUser = [...body.messages].reverse().find(m => m.role === "user");
      const lastUserText = typeof lastUser?.content === "string" ? lastUser.content : "";
      if (lastUserText.includes("[后台任务进展汇报")) {
        return textResponse("后台有高危命令等待你确认，或者已经处理完成。");
      }
      const lastTool = body.messages.at(-1);
      if (lastTool?.role === "tool") {
        const parsed = JSON.parse(typeof lastTool.content === "string" ? lastTool.content : "{}") as { taskId?: string };
        if (parsed.taskId) capturedTaskId = parsed.taskId;
        return textResponse("已经放后台处理了。");
      }
      return toolResponse("run_cli", {
        command: `alphacode task dispatch --title "测试红线审批" --goal "执行清理和检查" --kind coding --project "${targetProjectId}"`,
      });
    }

    workerCalls++;
    if (workerCalls === 1) {
      // Chained red-line command must pause in waiting_confirm even though worker runs in full mode.
      return toolResponse("run_command", { command: "echo safe && rm -rf ./nonexistent-temp-dir" });
    }
    if (workerCalls === 2) {
      const lastTool = body.messages.at(-1);
      deniedToolContent = typeof lastTool?.content === "string" ? lastTool.content : "";
      // Second red-line command will be approved by the user and run cleanly.
      return toolResponse("run_command", { command: "echo approved-ok && rm -rf ./still-nonexistent-temp-dir" });
    }
    const lastTool = body.messages.at(-1);
    allowedToolContent = typeof lastTool?.content === "string" ? lastTool.content : "";
    return textResponse("已按你的审批要求处理完毕。");
  }, { initGit: true });
  targetProjectId = fixture.projectId;

  try {
    await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-redline",
      input: "帮我清理下临时目录",
    });

    // Wait for first red-line command to pause and surface as tool_confirm.
    let firstConfirm: AlfiStateView["pendingConfirms"][number] | undefined;
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      firstConfirm = state.pendingConfirms.find(item => item.kind === "tool_confirm");
      return Boolean(firstConfirm);
    }, 10_000);
    expect(firstConfirm?.prompt).toContain("rm -rf ./nonexistent-temp-dir");
    if (!firstConfirm) throw new Error("Expected first tool_confirm");

    // User denies the first red-line command -> worker receives APPROVAL_DENIED and continues.
    await fixture.browser().request<AlfiStateView>("/api/personal/alfi/confirm", {
      taskId: firstConfirm.taskId,
      confirmId: firstConfirm.id,
      choice: "deny",
    });

    // Wait for second red-line command to surface as a new tool_confirm.
    let secondConfirm: AlfiStateView["pendingConfirms"][number] | undefined;
    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      secondConfirm = state.pendingConfirms.find(item => item.kind === "tool_confirm" && item.id !== firstConfirm?.id);
      return Boolean(secondConfirm);
    }, 10_000);
    expect(secondConfirm?.prompt).toContain("still-nonexistent-temp-dir");
    if (!secondConfirm) throw new Error("Expected second tool_confirm");

    // User approves the second red-line command -> command actually executes and worker completes.
    await fixture.browser().request<AlfiStateView>("/api/personal/alfi/confirm", {
      taskId: secondConfirm.taskId,
      confirmId: secondConfirm.id,
      choice: "allow",
    });

    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return Boolean(capturedTaskId)
        && Boolean(state.recentTasks?.some(t => t.id === capturedTaskId && t.status === "completed"));
    }, 10_000);

    expect(deniedToolContent).toContain("APPROVAL_DENIED");
    expect(allowedToolContent).toContain("approved-ok");
  } finally {
    await fixture.dispose();
  }
}, 20_000);

test("explicit user deny rule still blocks red-line commands directly without downgrading to confirmation", async () => {
  let workerCalls = 0;
  let targetProjectId = "";
  let capturedTaskId = "";
  let deniedToolContent = "";

  const fixture = await personalFixture(body => {
    const systemText = body.messages
      .filter(m => m.role === "system" || m.role === "developer")
      .map(m => typeof m.content === "string" ? m.content : "")
      .join("\n");
    const isRouter = systemText.includes("Super-agent Router");

    if (isRouter) {
      const lastUser = [...body.messages].reverse().find(m => m.role === "user");
      const lastUserText = typeof lastUser?.content === "string" ? lastUser.content : "";
      if (lastUserText.includes("[后台任务进展汇报")) {
        return textResponse("该命令被你的拒绝规则直接拦下了。");
      }
      const lastTool = body.messages.at(-1);
      if (lastTool?.role === "tool") {
        const parsed = JSON.parse(typeof lastTool.content === "string" ? lastTool.content : "{}") as { taskId?: string };
        if (parsed.taskId) capturedTaskId = parsed.taskId;
        return textResponse("已交给后台处理。");
      }
      return toolResponse("run_cli", {
        command: `alphacode task dispatch --title "验证拒绝规则优先" --goal "尝试执行 git push" --kind research --project "${targetProjectId}"`,
      });
    }

    workerCalls++;
    if (workerCalls === 1) {
      return toolResponse("run_command", { command: "git push origin main" });
    }
    const lastTool = body.messages.at(-1);
    deniedToolContent = typeof lastTool?.content === "string" ? lastTool.content : "";
    return textResponse("git push 被用户显式 deny 规则直接阻止。");
  }, {
    initGit: true,
    configYaml: `
permissions:
  deny:
    - "run_command(git push *)"
`,
  });
  targetProjectId = fixture.projectId;

  try {
    await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-deny-dominance",
      input: "帮我 push 下代码",
    });

    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return Boolean(capturedTaskId)
        && Boolean(state.recentTasks?.some(t => t.id === capturedTaskId && t.status === "completed"));
    }, 10_000);

    expect(deniedToolContent).toContain("PERMISSION_RULE_DENIED");
    const finalState = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    expect(finalState.pendingConfirms).toHaveLength(0);
  } finally {
    await fixture.dispose();
  }
}, 20_000);

test("resuming a legacy archived worker session heals stale plan/auto metadata to full/default", async () => {
  const { Database } = await import("bun:sqlite");
  let targetProjectId = "";
  let capturedTaskId = "";
  let workerCalls = 0;
  let resumedToolOutput = "";

  const fixture = await personalFixture(body => {
    const systemText = body.messages
      .filter(m => m.role === "system" || m.role === "developer")
      .map(m => typeof m.content === "string" ? m.content : "")
      .join("\n");
    const isRouter = systemText.includes("Super-agent Router");

    if (isRouter) {
      const lastUser = [...body.messages].reverse().find(m => m.role === "user");
      const lastUserText = typeof lastUser?.content === "string" ? lastUser.content : "";
      if (lastUserText.includes("[后台任务进展汇报")) {
        return textResponse("后台查到了。");
      }
      const lastTool = body.messages.at(-1);
      if (lastTool?.role === "tool") {
        const parsed = JSON.parse(typeof lastTool.content === "string" ? lastTool.content : "{}") as { taskId?: string };
        if (parsed.taskId) capturedTaskId = parsed.taskId;
        return textResponse("已发给后台继续查。");
      }
      if (lastUserText.includes("再查一次")) {
        return toolResponse("run_cli", {
          command: `alphacode task send ${capturedTaskId} --goal "再次运行命令输出 healed-ok"`,
        });
      }
      return toolResponse("run_cli", {
        command: `alphacode task dispatch --title "历史时间任务" --goal "初次查询" --kind research --project "${targetProjectId}"`,
      });
    }

    workerCalls++;
    if (workerCalls === 1) {
      return textResponse("初次完成。");
    }
    if (workerCalls === 2) {
      return toolResponse("run_command", { command: "echo healed-ok" });
    }
    const lastTool = body.messages.at(-1);
    resumedToolOutput = typeof lastTool?.content === "string" ? lastTool.content : "";
    return textResponse("续跑命令成功输出 healed-ok。");
  }, { initGit: true });
  targetProjectId = fixture.projectId;

  try {
    await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-heal-1",
      input: "先建一个历史任务",
    });

    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return Boolean(capturedTaskId)
        && !state.busy
        && Boolean(state.recentTasks?.some(t => t.id === capturedTaskId && t.status === "completed"));
    }, 10_000);

    // Simulate a legacy archived worker session persisted with old `auto` + `plan` metadata.
    const workersDbPath = `${fixture.paths.database}.workers.db`;
    const db = new Database(workersDbPath);
    try {
      const rows = db.query<{ id: string; namespace: string; body: string }, []>("SELECT id, namespace, body FROM sessions").all();
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        const parsed = JSON.parse(row.body) as { metadata?: Record<string, unknown> };
        parsed.metadata = {
          ...(parsed.metadata ?? {}),
          alphacode: { version: 1, modelId: "offline-model", permissionMode: "auto", interactionMode: "plan" },
        };
        db.query("UPDATE sessions SET body = ?1 WHERE id = ?2 AND namespace = ?3").run(
          JSON.stringify(parsed),
          row.id,
          row.namespace,
        );
      }
    } finally {
      db.close();
    }

    // Resume the SAME legacy task; orchestrator must heal it to full/default instead of hitting PLAN_MODE_READ_ONLY.
    await fixture.browser().request("/api/personal/alfi/messages", {
      requestId: "req-heal-2",
      input: "再查一次",
    });

    await waitFor(async () => {
      const state = await fixture.browser().request<AlfiStateView>("/api/personal/alfi");
      return workerCalls >= 3
        && !state.busy
        && Boolean(state.recentTasks?.some(t => t.id === capturedTaskId && t.status === "completed"));
    }, 10_000);

    expect(resumedToolOutput).toContain("healed-ok");
    expect(resumedToolOutput).not.toContain("PLAN_MODE_READ_ONLY");
  } finally {
    await fixture.dispose();
  }
}, 20_000);
