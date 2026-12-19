import type {
  ChannelAgentPermissionMode,
  ChannelAgentReasoningEffort,
  ChannelAgentResetMode,
  ChannelAgentRuntime,
  ChannelTaskPriority,
  ChannelTaskStatus,
} from "../channels/contracts";
import type { ChannelsService } from "../channels/service";
import { fail, jsonBody, requiredString } from "./security";

function parseRuntime(value: unknown): ChannelAgentRuntime {
  if (value === "claude-code" || value === "codex" || value === "opencode" || value === "external") {
    return value;
  }
  return "alphacode";
}

function optionalString(body: Record<string, unknown>, key: string, maxLength = 4000): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > maxLength) return fail(400, "INVALID_INPUT");
  return value;
}

function parseReasoningEffort(raw: unknown): ChannelAgentReasoningEffort | undefined {
  if (raw === "off" || raw === "minimal" || raw === "low" || raw === "medium" || raw === "high" || raw === "xhigh") {
    return raw;
  }
  return undefined;
}

function parsePermissionMode(raw: unknown): ChannelAgentPermissionMode | undefined {
  if (raw === "ask" || raw === "auto" || raw === "full") return raw;
  return undefined;
}

export function createChannelRoutes(options: {
  readonly service: ChannelsService;
  readonly stream: (read: () => unknown, signal: AbortSignal, scope?: string) => Response;
}) {
  return async (request: Request, url: URL): Promise<Response> => {
    const path = url.pathname;
    const method = request.method;

    if (path === "/api/channels/state" && method === "GET") {
      return Response.json(options.service.getState());
    }

    if (path === "/api/channels/events" && method === "GET") {
      return options.stream(() => options.service.getState(), request.signal, "channels:state");
    }

    if (path === "/api/channels/runtimes" && method === "GET") {
      const force = url.searchParams.get("refresh") === "1";
      return Response.json({ runtimes: options.service.listRuntimes(force) });
    }

    // Create channel (public | private)
    if (path === "/api/channels/rooms" && method === "POST") {
      const body = await jsonBody(request);
      const title = requiredString(body, "title", 120);
      const kind = body.kind === "private" ? "private" : "public";
      const topic = optionalString(body, "topic", 400);
      const defaultProjectId = optionalString(body, "defaultProjectId", 120);
      const memberAgentIds = Array.isArray(body.memberAgentIds)
        ? body.memberAgentIds.filter((x): x is string => typeof x === "string")
        : undefined;
      const channel = options.service.createChannel({
        kind,
        title,
        ...(topic ? { topic } : {}),
        ...(defaultProjectId ? { defaultProjectId } : {}),
        ...(memberAgentIds ? { memberAgentIds } : {}),
      });
      return Response.json({ channel, state: options.service.getState() }, { status: 201 });
    }

    // Message Emoji Reactions (toggle)
    const msgReactMatch = /^\/api\/channels\/messages\/([^/]+)\/reactions$/.exec(path);
    if (msgReactMatch && method === "POST") {
      const messageId = decodeURIComponent(msgReactMatch[1]!);
      const body = await jsonBody(request);
      const emoji = requiredString(body, "emoji", 16);
      const res = options.service.toggleUserReaction(messageId, emoji);
      if (!res.ok || !res.channelId) return fail(404, "MESSAGE_NOT_FOUND");
      return Response.json({
        ok: true,
        added: res.added,
        room: options.service.getRoomView(res.channelId),
        ...(res.threadRootId ? { thread: options.service.getThreadView(res.channelId, res.threadRootId) } : {}),
      });
    }

    // Channel messages
    const msgMatch = /^\/api\/channels\/rooms\/([^/]+)\/messages$/.exec(path);
    if (msgMatch && method === "POST") {
      const channelId = decodeURIComponent(msgMatch[1]!);
      const body = await jsonBody(request);
      const content = requiredString(body, "content", 12_000);
      const threadRootId = optionalString(body, "threadRootId", 128);
      const taskId = optionalString(body, "taskId", 128);
      const result = options.service.postUserMessage(channelId, {
        content,
        ...(threadRootId ? { threadRootId } : {}),
        ...(taskId ? { taskId } : {}),
      });
      return Response.json({
        result,
        room: options.service.getRoomView(channelId),
        ...(threadRootId ? { thread: options.service.getThreadView(channelId, threadRootId) } : {}),
      }, { status: 201 });
    }

    // Thread view & follow toggle
    const threadMatch = /^\/api\/channels\/rooms\/([^/]+)\/threads\/([^/]+)$/.exec(path);
    if (threadMatch && method === "GET") {
      const channelId = decodeURIComponent(threadMatch[1]!);
      const rootId = decodeURIComponent(threadMatch[2]!);
      const thread = options.service.getThreadView(channelId, rootId);
      if (!thread) return fail(404, "THREAD_NOT_FOUND");
      return Response.json(thread);
    }

    const threadFollowMatch = /^\/api\/channels\/threads\/([^/]+)\/follow$/.exec(path);
    if (threadFollowMatch && method === "POST") {
      const rootId = decodeURIComponent(threadFollowMatch[1]!);
      const body = await jsonBody(request);
      const following = body.following !== false;
      options.service.setUserThreadFollow(rootId, following);
      return Response.json({ ok: true, threadRootId: rootId, following });
    }

    // Room members invite
    const roomMembersMatch = /^\/api\/channels\/rooms\/([^/]+)\/members$/.exec(path);
    if (roomMembersMatch && method === "POST") {
      const channelId = decodeURIComponent(roomMembersMatch[1]!);
      const body = await jsonBody(request);
      const agentIds = Array.isArray(body.agentIds) ? body.agentIds.filter((x): x is string => typeof x === "string") : [];
      if (agentIds.length === 0) return fail(400, "AGENT_IDS_REQUIRED");
      const members = options.service.addChannelMembers(channelId, agentIds);
      return Response.json({ members, room: options.service.getRoomView(channelId), state: options.service.getState() });
    }

    // Room view / delete
    const roomMatch = /^\/api\/channels\/rooms\/([^/]+)$/.exec(path);
    if (roomMatch) {
      const channelId = decodeURIComponent(roomMatch[1]!);
      if (method === "GET") {
        const view = options.service.getRoomView(channelId);
        if (!view) return fail(404, "CHANNEL_NOT_FOUND");
        return Response.json(view);
      }
      if (method === "DELETE") {
        const ok = options.service.deleteChannel(channelId);
        if (!ok) return fail(400, "CANNOT_DELETE_CHANNEL");
        return Response.json({ ok: true, state: options.service.getState() });
      }
    }

    // Multica Tasks Kanban CRUD
    if (path === "/api/channels/tasks" && method === "GET") {
      const channelId = url.searchParams.get("channelId") || undefined;
      const status = (url.searchParams.get("status") || undefined) as ChannelTaskStatus | undefined;
      const assigneeAgentId = url.searchParams.get("assignee") || undefined;
      return Response.json({
        tasks: options.service.store.listTasks({
          ...(channelId ? { channelId } : {}),
          ...(status ? { status } : {}),
          ...(assigneeAgentId ? { assigneeAgentId } : {}),
        }),
      });
    }

    const VALID_STATUSES = new Set<ChannelTaskStatus>([
      "backlog",
      "todo",
      "in_progress",
      "in_review",
      "blocked",
      "done",
      "cancelled",
    ]);
    const VALID_PRIORITIES = new Set<ChannelTaskPriority>(["urgent", "P1", "P2", "P3", "none"]);

    if (path === "/api/channels/tasks" && method === "POST") {
      const body = await jsonBody(request);
      const title = requiredString(body, "title", 200);
      const channelId = optionalString(body, "channelId", 128) ?? "all";
      const description = optionalString(body, "description", 20_000);
      const priority = (typeof body.priority === "string" && VALID_PRIORITIES.has(body.priority as ChannelTaskPriority)
        ? body.priority
        : "none") as ChannelTaskPriority;
      const status = (typeof body.status === "string" && VALID_STATUSES.has(body.status as ChannelTaskStatus)
        ? body.status
        : "todo") as ChannelTaskStatus;
      const assigneeAgentId = optionalString(body, "assigneeAgentId", 128);
      const sourceMessageId = optionalString(body, "sourceMessageId", 128);
      const projectId = optionalString(body, "projectId", 128);
      const noStart = body.noStart === true;
      const task = options.service.createTask({
        channelId,
        title,
        ...(description ? { description } : {}),
        status,
        priority,
        ...(assigneeAgentId ? { assigneeAgentId } : {}),
        ...(sourceMessageId ? { sourceMessageId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(noStart ? { noStart: true } : {}),
      });
      return Response.json({ task, state: options.service.getState() }, { status: 201 });
    }

    const taskMoveMatch = /^\/api\/channels\/tasks\/([^/]+)\/move$/.exec(path);
    if (taskMoveMatch && method === "POST") {
      const taskId = decodeURIComponent(taskMoveMatch[1]!);
      const body = await jsonBody(request);
      const status = typeof body.status === "string" && VALID_STATUSES.has(body.status as ChannelTaskStatus)
        ? (body.status as ChannelTaskStatus)
        : undefined;
      const assigneeAgentId =
        body.assigneeAgentId === null || typeof body.assigneeAgentId === "string"
          ? body.assigneeAgentId
          : undefined;
      const beforeId =
        body.beforeId === null || typeof body.beforeId === "string"
          ? body.beforeId
          : undefined;
      const afterId =
        body.afterId === null || typeof body.afterId === "string"
          ? body.afterId
          : undefined;
      const position = typeof body.position === "number" && Number.isFinite(body.position) ? body.position : undefined;
      const noStart = body.noStart === true;
      const task = options.service.moveTask(taskId, {
        ...(status !== undefined ? { status } : {}),
        ...(assigneeAgentId !== undefined ? { assigneeAgentId } : {}),
        ...(beforeId !== undefined ? { beforeId } : {}),
        ...(afterId !== undefined ? { afterId } : {}),
        ...(position !== undefined ? { position } : {}),
        ...(noStart ? { noStart: true } : {}),
      });
      if (!task) return fail(404, "TASK_NOT_FOUND");
      return Response.json({ task, state: options.service.getState() });
    }

    const taskWorktreeMatch = /^\/api\/channels\/tasks\/([^/]+)\/worktree$/.exec(path);
    if (taskWorktreeMatch && method === "POST") {
      const taskId = decodeURIComponent(taskWorktreeMatch[1]!);
      const body = await jsonBody(request).catch(() => ({} as Record<string, unknown>));
      const projectId = optionalString(body, "projectId", 128);
      const res = await options.service.initTaskWorktree(taskId, projectId);
      if (!res.ok) return Response.json({ ok: false, error: res.error }, { status: 400 });
      return Response.json({ ok: true, task: res.task, state: options.service.getState() });
    }

    const taskPrSyncMatch = /^\/api\/channels\/tasks\/([^/]+)\/pr\/sync$/.exec(path);
    if (taskPrSyncMatch && method === "POST") {
      const taskId = decodeURIComponent(taskPrSyncMatch[1]!);
      const res = await options.service.syncTaskPr(taskId);
      return Response.json({ ...res, state: options.service.getState() }, { status: res.ok ? 200 : 400 });
    }

    const taskPrMatch = /^\/api\/channels\/tasks\/([^/]+)\/pr$/.exec(path);
    if (taskPrMatch && method === "POST") {
      const taskId = decodeURIComponent(taskPrMatch[1]!);
      const body = await jsonBody(request).catch(() => ({} as Record<string, unknown>));
      const prBody = optionalString(body, "body", 20_000);
      const res = await options.service.createTaskPr(taskId, prBody);
      return Response.json({ ...res, state: options.service.getState() }, { status: res.ok ? 200 : 400 });
    }

    const taskMatch = /^\/api\/channels\/tasks\/([^/]+)$/.exec(path);
    if (taskMatch && method === "DELETE") {
      const taskId = decodeURIComponent(taskMatch[1]!);
      const ok = options.service.deleteTask(taskId);
      if (!ok) return fail(404, "TASK_NOT_FOUND");
      return Response.json({ ok: true, state: options.service.getState() });
    }
    if (taskMatch && (method === "PATCH" || method === "POST")) {
      const taskId = decodeURIComponent(taskMatch[1]!);
      const body = await jsonBody(request);
      const task = options.service.updateTask(taskId, {
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(typeof body.description === "string" ? { description: body.description } : {}),
        ...(typeof body.status === "string" && VALID_STATUSES.has(body.status as ChannelTaskStatus)
          ? { status: body.status as ChannelTaskStatus }
          : {}),
        ...(typeof body.priority === "string" && VALID_PRIORITIES.has(body.priority as ChannelTaskPriority)
          ? { priority: body.priority as ChannelTaskPriority }
          : {}),
        ...(typeof body.position === "number" && Number.isFinite(body.position) ? { position: body.position } : {}),
        ...(body.assigneeAgentId === null || typeof body.assigneeAgentId === "string"
          ? { assigneeAgentId: body.assigneeAgentId }
          : {}),
        ...(typeof body.runSummary === "string" ? { runSummary: body.runSummary } : {}),
        ...(body.noStart === true ? { noStart: true } : {}),
      });
      if (!task) return fail(404, "TASK_NOT_FOUND");
      return Response.json({ task, state: options.service.getState() });
    }

    // Artifacts
    if (path === "/api/channels/artifacts" && method === "POST") {
      const body = await jsonBody(request);
      const channelId = requiredString(body, "channelId", 128);
      const title = requiredString(body, "title", 200);
      const content = requiredString(body, "content", 200_000);
      const note = optionalString(body, "note", 400);
      const taskId = optionalString(body, "taskId", 128);
      const isAnnouncement = body.isAnnouncement === true;
      const artifact = options.service.pushArtifact({
        channelId,
        title,
        content,
        ...(note ? { note } : {}),
        ...(taskId ? { taskId } : {}),
        isAnnouncement,
      });
      return Response.json({ artifact, room: options.service.getRoomView(channelId) }, { status: 201 });
    }

    // Reminders
    if (path === "/api/channels/reminders" && method === "POST") {
      const body = await jsonBody(request);
      const agentId = requiredString(body, "agentId", 128);
      const channelId = requiredString(body, "channelId", 128);
      const note = requiredString(body, "note", 500);
      const threadRootId = optionalString(body, "threadRootId", 128);
      const taskId = optionalString(body, "taskId", 128);
      const at = optionalString(body, "at", 64) ?? "+15m";
      const rel = /^\+(\d+)(s|m|h|d)$/i.exec(at.trim());
      let fireAt: string;
      if (rel) {
        const n = Number(rel[1]);
        const unit = rel[2]!.toLowerCase();
        const mult = unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
        fireAt = new Date(Date.now() + n * mult).toISOString();
      } else {
        const parsed = Date.parse(at);
        fireAt = Number.isNaN(parsed) ? new Date(Date.now() + 15 * 60_000).toISOString() : new Date(parsed).toISOString();
      }
      const reminder = options.service.createReminder({
        agentId,
        channelId,
        ...(threadRootId ? { threadRootId } : {}),
        ...(taskId ? { taskId } : {}),
        fireAt,
        note,
      });
      return Response.json({ reminder }, { status: 201 });
    }

    // Action Cards (Agent-Draft + Human-Commit)
    const actionCommitMatch = /^\/api\/channels\/actions\/([^/]+)\/commit$/.exec(path);
    if (actionCommitMatch && method === "POST") {
      const cardId = decodeURIComponent(actionCommitMatch[1]!);
      const body = await jsonBody(request).catch(() => ({} as Record<string, unknown>));
      const res = options.service.commitActionCard(cardId, body);
      if (!res.ok) return Response.json({ ok: false, error: res.error, card: res.card }, { status: 400 });
      const room = res.card ? options.service.getRoomView(res.card.channelId) : undefined;
      return Response.json({
        ...res,
        ...(room ? { room } : {}),
        state: options.service.getState(),
      });
    }

    const actionDismissMatch = /^\/api\/channels\/actions\/([^/]+)\/dismiss$/.exec(path);
    if (actionDismissMatch && method === "POST") {
      const cardId = decodeURIComponent(actionDismissMatch[1]!);
      const card = options.service.dismissActionCard(cardId);
      if (!card) return fail(404, "ACTION_CARD_NOT_FOUND");
      return Response.json({
        ok: true,
        card,
        room: options.service.getRoomView(card.channelId),
        state: options.service.getState(),
      });
    }

    // Agents management + Three-tier Reset + External CLI
    if (path === "/api/channels/agents" && method === "POST") {
      const body = await jsonBody(request);
      const handle = requiredString(body, "handle", 64);
      const description = optionalString(body, "description", 1000) ?? optionalString(body, "role", 120);
      const agent = options.service.createOrUpdateAgent({
        handle,
        displayName: optionalString(body, "displayName", 80),
        description,
        runtime: parseRuntime(body.runtime),
        model: optionalString(body, "model", 120),
        providerId: optionalString(body, "providerId", 64),
        reasoningEffort: parseReasoningEffort(body.reasoningEffort),
        permissionMode: parsePermissionMode(body.permissionMode),
        bridgeUrl: optionalString(body, "bridgeUrl", 300),
        bridgeToken: optionalString(body, "bridgeToken", 200),
      });
      return Response.json({ agent, state: options.service.getState() }, { status: 201 });
    }

    const agentBridgeCmdMatch = /^\/api\/channels\/agents\/([^/]+)\/bridge-command$/.exec(path);
    if (agentBridgeCmdMatch && method === "GET") {
      const agentId = decodeURIComponent(agentBridgeCmdMatch[1]!);
      const info = options.service.getAgentBridgeCommand(agentId, url.origin);
      if (!info) return fail(404, "AGENT_NOT_FOUND");
      return Response.json(info);
    }

    const agentResetMatch = /^\/api\/channels\/agents\/([^/]+)\/reset$/.exec(path);
    if (agentResetMatch && method === "POST") {
      const agentId = decodeURIComponent(agentResetMatch[1]!);
      const body = await jsonBody(request);
      const mode = (body.mode === "session_reset" || body.mode === "full_reset" ? body.mode : "restart") as ChannelAgentResetMode;
      const result = await options.service.resetAgent(agentId, mode);
      if (!result.ok) return fail(404, "AGENT_NOT_FOUND");
      return Response.json({ ...result, state: options.service.getState() });
    }

    const agentRetryMatch = /^\/api\/channels\/agents\/([^/]+)\/retry$/.exec(path);
    if (agentRetryMatch && method === "POST") {
      const agentId = decodeURIComponent(agentRetryMatch[1]!);
      const body = await jsonBody(request);
      const channelId = requiredString(body, "channelId", 128);
      const threadRootId = optionalString(body, "threadRootId", 128);
      const res = options.service.retryAgent(agentId, channelId, threadRootId);
      if (!res.ok) return fail(404, "AGENT_OR_CHANNEL_NOT_FOUND");
      return Response.json({ ok: true, room: options.service.getRoomView(channelId), state: options.service.getState() });
    }

    const agentRemindersMatch = /^\/api\/channels\/agents\/([^/]+)\/reminders$/.exec(path);
    if (agentRemindersMatch && method === "GET") {
      const agentId = decodeURIComponent(agentRemindersMatch[1]!);
      return Response.json({ reminders: options.service.listAgentReminders(agentId) });
    }

    // External agent / CLI bridge endpoint (verifies Bearer token for external agents)
    const agentCliMatch = /^\/api\/channels\/agents\/([^/]+)\/cli$/.exec(path);
    if (agentCliMatch && method === "POST") {
      const agentId = decodeURIComponent(agentCliMatch[1]!);
      const agent = options.service.store.getAgent(agentId);
      if (!agent) return fail(404, "AGENT_NOT_FOUND");
      const authHeader = request.headers.get("authorization");
      if (agent.bridgeToken && (authHeader !== null || agent.runtime === "external")) {
        if (authHeader !== `Bearer ${agent.bridgeToken}`) {
          return fail(401, "UNAUTHORIZED");
        }
      }
      const body = await jsonBody(request);
      const args = Array.isArray(body.args) ? body.args.filter((x): x is string => typeof x === "string") : [];
      const res = await options.service.runAgentCli(agentId, args);
      return Response.json(res, { status: res.exitCode === 0 ? 200 : res.exitCode === 2 ? 409 : 400 });
    }

    const agentSingleMatch = /^\/api\/channels\/agents\/([^/]+)$/.exec(path);
    if (agentSingleMatch) {
      const agentId = decodeURIComponent(agentSingleMatch[1]!);
      if (method === "PATCH") {
        const existing = options.service.store.getAgent(agentId);
        if (!existing) return fail(404, "AGENT_NOT_FOUND");
        const body = await jsonBody(request);
        const agent = options.service.createOrUpdateAgent({
          id: existing.id,
          handle: existing.handle,
          displayName: optionalString(body, "displayName", 80) ?? existing.displayName,
          description: optionalString(body, "description", 1000) ?? existing.description,
          runtime: body.runtime !== undefined ? parseRuntime(body.runtime) : existing.runtime,
          model: body.model !== undefined ? (optionalString(body, "model", 120) ?? "") : existing.model,
          providerId: body.providerId !== undefined ? (optionalString(body, "providerId", 64) ?? "") : existing.providerId,
          reasoningEffort: body.reasoningEffort !== undefined ? parseReasoningEffort(body.reasoningEffort) : existing.reasoningEffort,
          permissionMode: body.permissionMode !== undefined ? parsePermissionMode(body.permissionMode) : existing.permissionMode,
          bridgeUrl: optionalString(body, "bridgeUrl", 300),
        });
        return Response.json({ agent, state: options.service.getState() });
      }
      if (method === "DELETE") {
        const ok = options.service.deleteAgent(agentId);
        if (!ok) return fail(404, "AGENT_NOT_FOUND");
        return Response.json({ ok: true, state: options.service.getState() });
      }
    }

    return fail(404, "NOT_FOUND");
  };
}
