import type { TeamChannelMode } from "../teams/contracts";
import type { TeamsService } from "../teams/coordinator";
import { fail, jsonBody, requiredString } from "./security";

function optionalString(body: Record<string, unknown>, key: string, maxLength: number): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maxLength) return fail(400, "INVALID_INPUT");
  return value;
}

function createRoomDeltaStream(
  service: TeamsService,
  roomId: string,
  signal: AbortSignal,
  onActivity?: () => void,
  registerCloser?: (close: () => void) => () => void,
): Response {
  const encoder = new TextEncoder();
  const heartbeatFrame = encoder.encode(": heartbeat\n\n");
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let dirtySnapshot = true;
  let dirtyActivity = false;
  let heartbeatPending = false;
  let ended = false;
  let unregisterCloser: (() => void) | undefined;
  const heartbeat = setInterval(() => {
    heartbeatPending = true;
    flush();
  }, 15_000);
  heartbeat.unref?.();

  const finish = () => {
    if (ended) return;
    ended = true;
    clearInterval(heartbeat);
    unsubscribe();
    unregisterCloser?.();
    unregisterCloser = undefined;
    signal.removeEventListener("abort", finish);
    try { controller?.close(); } catch { /* Consumer may have already cancelled. */ }
  };

  unregisterCloser = registerCloser?.(finish);

  function flush() {
    if (ended || !controller || controller.desiredSize === null || controller.desiredSize <= 0) return;
    if (dirtySnapshot) {
      dirtySnapshot = false;
      dirtyActivity = false;
      heartbeatPending = false;
      try {
        const snapshot = service.getRoomView(roomId);
        onActivity?.();
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(snapshot ?? null)}\n\n`));
      } catch (error) {
        controller.error(error);
        finish();
      }
      return;
    }
    if (dirtyActivity) {
      dirtyActivity = false;
      heartbeatPending = false;
      try {
        const delta = service.getRoomActivitySnapshot(roomId);
        onActivity?.();
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(delta)}\n\n`));
      } catch (error) {
        controller.error(error);
        finish();
      }
      return;
    }
    if (heartbeatPending) {
      heartbeatPending = false;
      controller.enqueue(heartbeatFrame);
    }
  }

  const unsubscribe = service.subscribeRoomEvents(roomId, kind => {
    if (kind === "snapshot") {
      dirtySnapshot = true;
    } else if (!dirtySnapshot) {
      dirtyActivity = true;
    }
    flush();
  });

  const body = new ReadableStream<Uint8Array>({
    start(target) {
      controller = target;
      if (signal.aborted) finish();
      else {
        signal.addEventListener("abort", finish, { once: true });
        flush();
      }
    },
    pull() { flush(); },
    cancel() { finish(); },
  }, { highWaterMark: 1 });

  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    },
  });
}

export function createTeamRoutes(options: {
  readonly service: TeamsService;
  readonly stream: (read: () => unknown, signal: AbortSignal, scope?: string) => Response;
  readonly onActivity?: () => void;
  readonly registerRoomStream?: (close: () => void) => () => void;
}) {
  return async (request: Request, url: URL): Promise<Response> => {
    const path = url.pathname;

    if (path === "/api/teams/state") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(await options.service.getState());
    }

    if (path === "/api/teams/events") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return options.stream(() => options.service.peekState(), request.signal, "teams:state");
    }

    if (path === "/api/teams/routines") {
      if (request.method === "GET") {
        return Response.json({ routines: options.service.listRoutines() });
      }
      if (request.method === "POST") {
        const body = await jsonBody(request);
        const name = requiredString(body, "name", 120);
        const goal = optionalString(body, "goal", 8000) ?? name;
        const projectId = optionalString(body, "projectId", 160);
        const schedule = optionalString(body, "schedule", 64) ?? "manual";
        const sourceRoomId = optionalString(body, "sourceRoomId", 120);
        const mode: TeamChannelMode = body.mode === "race" ? "race" : "standard";
        const memberIds = Array.isArray(body.memberIds)
          ? body.memberIds.filter((item): item is string => typeof item === "string" && item.length <= 64)
          : undefined;
        const enabled = body.enabled !== false;
        const routine = options.service.createRoutine({
          name,
          goal,
          ...(projectId ? { projectId } : {}),
          mode,
          ...(memberIds ? { memberIds } : {}),
          schedule,
          enabled,
          ...(sourceRoomId ? { sourceRoomId } : {}),
        });
        return Response.json({ routine }, { status: 201 });
      }
      return fail(405, "METHOD_NOT_ALLOWED");
    }

    const routineRunMatch = /^\/api\/teams\/routines\/([^/]+)\/run$/.exec(path);
    if (routineRunMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const routineId = decodeURIComponent(routineRunMatch[1]);
      const result = await options.service.runRoutine(routineId);
      return Response.json(result, { status: result.ok ? 201 : 404 });
    }

    const routineMatch = /^\/api\/teams\/routines\/([^/]+)$/.exec(path);
    if (routineMatch?.[1]) {
      const routineId = decodeURIComponent(routineMatch[1]);
      if (request.method === "PATCH") {
        const body = await jsonBody(request);
        const name = optionalString(body, "name", 120);
        const goal = optionalString(body, "goal", 8000);
        const schedule = optionalString(body, "schedule", 64);
        const mode: TeamChannelMode | undefined = body.mode === "race" ? "race" : body.mode === "standard" ? "standard" : undefined;
        const memberIds = Array.isArray(body.memberIds)
          ? body.memberIds.filter((item): item is string => typeof item === "string" && item.length <= 64)
          : undefined;
        const updated = options.service.updateRoutine(routineId, {
          ...(name !== undefined ? { name } : {}),
          ...(goal !== undefined ? { goal } : {}),
          ...(schedule !== undefined ? { schedule } : {}),
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(memberIds !== undefined ? { memberIds } : {}),
        });
        if (!updated) return fail(404, "ROUTINE_NOT_FOUND");
        return Response.json({ routine: updated });
      }
      if (request.method === "DELETE") {
        const ok = options.service.deleteRoutine(routineId);
        return Response.json({ ok }, { status: ok ? 200 : 404 });
      }
      return fail(405, "METHOD_NOT_ALLOWED");
    }

    if (path === "/api/teams/autonomy") {
      if (request.method === "GET") {
        return Response.json(options.service.getAutonomyConfig());
      }
      if (request.method === "PATCH" || request.method === "POST") {
        const body = await jsonBody(request);
        const projectIds = Array.isArray(body.projectIds)
          ? body.projectIds.filter((item): item is string => typeof item === "string" && item.length <= 160)
          : undefined;
        const updated = options.service.updateAutonomyConfig({
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          ...(typeof body.dailyMaxProposals === "number" ? { dailyMaxProposals: body.dailyMaxProposals } : {}),
          ...(typeof body.quietHoursOnly === "boolean" ? { quietHoursOnly: body.quietHoursOnly } : {}),
          ...(projectIds !== undefined ? { projectIds } : {}),
        });
        return Response.json(updated);
      }
      return fail(405, "METHOD_NOT_ALLOWED");
    }

    if (path === "/api/teams/autonomy/patrol") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const projectId = optionalString(body, "projectId", 160);
      const force = body.force === true;
      const preferIdea = body.preferIdea === true;
      const result = await options.service.runAutonomyPatrol({ force, projectId, preferIdea });
      return Response.json(result);
    }

    if (path === "/api/teams/channels") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const title = requiredString(body, "title", 160);
      const goal = optionalString(body, "goal", 8000) ?? title;
      const projectId = optionalString(body, "projectId", 160);
      const mode: TeamChannelMode = body.mode === "race" ? "race" : "standard";
      const memberIds = Array.isArray(body.memberIds)
        ? body.memberIds.filter((item): item is string => typeof item === "string" && item.length <= 64)
        : undefined;
      const room = await options.service.launchChannel({ title, goal, projectId, mode, memberIds });
      return Response.json({ room }, { status: 201 });
    }

    const roomEventsMatch = /^\/api\/teams\/rooms\/([^/]+)\/events$/.exec(path);
    if (roomEventsMatch?.[1]) {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      const roomId = decodeURIComponent(roomEventsMatch[1]);
      if (!options.service.getRoomView(roomId)) return fail(404, "ROOM_NOT_FOUND");
      return createRoomDeltaStream(
        options.service,
        roomId,
        request.signal,
        options.onActivity,
        options.registerRoomStream,
      );
    }

    const roomMessagesMatch = /^\/api\/teams\/rooms\/([^/]+)\/messages$/.exec(path);
    if (roomMessagesMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const roomId = decodeURIComponent(roomMessagesMatch[1]);
      const body = await jsonBody(request);
      const content = requiredString(body, "content", 32768);
      const replyToMessageId = optionalString(body, "replyToMessageId", 120);
      const result = await options.service.sendRoomMessage(roomId, { content, replyToMessageId });
      return Response.json(result, { status: 202 });
    }

    const roomMatch = /^\/api\/teams\/rooms\/([^/]+)$/.exec(path);
    if (roomMatch?.[1]) {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      const roomId = decodeURIComponent(roomMatch[1]);
      const view = options.service.getRoomView(roomId);
      if (!view) return fail(404, "ROOM_NOT_FOUND");
      return Response.json(view);
    }

    const artifactMatch = /^\/api\/teams\/channels\/([^/]+)\/artifacts\/([^/]+)$/.exec(path);
    if (artifactMatch?.[1] && artifactMatch[2]) {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      const roomId = decodeURIComponent(artifactMatch[1]);
      const artifactId = decodeURIComponent(artifactMatch[2]);
      const loaded = await options.service.readChannelArtifact(roomId, artifactId);
      if (!loaded) return fail(404, "ARTIFACT_NOT_FOUND");
      return Response.json(loaded);
    }

    const deleteChannelMatch = /^\/api\/teams\/channels\/([^/]+)$/.exec(path);
    if (deleteChannelMatch?.[1]) {
      if (request.method !== "DELETE") return fail(405, "METHOD_NOT_ALLOWED");
      const roomId = decodeURIComponent(deleteChannelMatch[1]);
      const result = await options.service.deleteChannel(roomId);
      return Response.json(result, { status: result.ok ? 200 : 404 });
    }

    const syncGhMatch = /^\/api\/teams\/channels\/([^/]+)\/sync-gh$/.exec(path);
    if (syncGhMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const roomId = decodeURIComponent(syncGhMatch[1]);
      const updated = await options.service.syncChannelGh(roomId);
      if (!updated) return fail(404, "ROOM_NOT_FOUND");
      return Response.json({ room: updated });
    }

    const cancelMatch = /^\/api\/teams\/channels\/([^/]+)\/cancel$/.exec(path);
    if (cancelMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const roomId = decodeURIComponent(cancelMatch[1]);
      const result = options.service.cancelChannel(roomId);
      return Response.json(result, { status: result.ok ? 200 : 400 });
    }

    const resumeMatch = /^\/api\/teams\/channels\/([^/]+)\/resume$/.exec(path);
    if (resumeMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const roomId = decodeURIComponent(resumeMatch[1]);
      const body = await jsonBody(request).catch(() => ({} as Record<string, unknown>));
      const directive = optionalString(body, "directive", 4000);
      const result = await options.service.resumeChannel(roomId, directive);
      return Response.json(result, { status: result.ok ? 202 : 400 });
    }

    const recoverMatch = /^\/api\/teams\/channels\/([^/]+)\/recover$/.exec(path);
    if (recoverMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const roomId = decodeURIComponent(recoverMatch[1]);
      if (options.service.getRoomView(roomId)?.room.kind !== "channel") return fail(404, "ROOM_NOT_FOUND");
      const result = await options.service.recoverChannel(roomId);
      return Response.json(result, { status: result.ok ? 200 : 409 });
    }

    const settleMatch = /^\/api\/teams\/channels\/([^/]+)\/settle$/.exec(path);
    if (settleMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const roomId = decodeURIComponent(settleMatch[1]);
      const body = await jsonBody(request);
      const outcome = body.outcome === "merged" ? "merged" : body.outcome === "closed" ? "closed" : undefined;
      if (!outcome) return fail(400, "INVALID_OUTCOME");
      const reason = optionalString(body, "reason", 500);
      const result = await options.service.settleChannel(roomId, outcome, reason);
      return Response.json(result, { status: result.ok ? 200 : 400 });
    }

    const memberRemoveMatch = /^\/api\/teams\/channels\/([^/]+)\/members\/([^/]+)$/.exec(path);
    if (memberRemoveMatch?.[1] && memberRemoveMatch[2]) {
      if (request.method !== "DELETE") return fail(405, "METHOD_NOT_ALLOWED");
      const roomId = decodeURIComponent(memberRemoveMatch[1]);
      const employeeId = decodeURIComponent(memberRemoveMatch[2]);
      const result = options.service.removeChannelMember(roomId, employeeId);
      return Response.json(result, { status: result.ok ? 200 : 400 });
    }

    const memberAddMatch = /^\/api\/teams\/channels\/([^/]+)\/members$/.exec(path);
    if (memberAddMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const roomId = decodeURIComponent(memberAddMatch[1]);
      const body = await jsonBody(request);
      const employeeId = requiredString(body, "employeeId", 64);
      const result = options.service.addChannelMember(roomId, employeeId);
      return Response.json(result, { status: result.ok ? 200 : 400 });
    }

    const approvalMatch = /^\/api\/teams\/channels\/([^/]+)\/approvals\/([^/]+)$/.exec(path);
    if (approvalMatch?.[1] && approvalMatch[2]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const roomId = decodeURIComponent(approvalMatch[1]);
      const approvalId = decodeURIComponent(approvalMatch[2]);
      const body = await jsonBody(request);
      const decision = body.decision === "approve" ? "approve" : body.decision === "deny" ? "deny" : undefined;
      if (!decision) return fail(400, "INVALID_DECISION");
      const note = optionalString(body, "note", 500);
      const result = options.service.resolveApproval(roomId, approvalId, decision, note);
      return Response.json(result, { status: result.ok ? 200 : 404 });
    }

    const profileMatch = /^\/api\/teams\/employees\/([^/]+)\/profile$/.exec(path);
    if (profileMatch?.[1]) {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      const empId = decodeURIComponent(profileMatch[1]);
      const profile = await options.service.getEmployeeProfile(empId);
      if (!profile) return fail(404, "EMPLOYEE_NOT_FOUND");
      return Response.json(profile);
    }

    return fail(404, "NOT_FOUND");
  };
}
