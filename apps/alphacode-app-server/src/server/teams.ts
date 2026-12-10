import type { TeamChannelMode } from "../teams/contracts";
import type { TeamsService } from "../teams/coordinator";
import { fail, jsonBody, requiredString } from "./security";

function optionalString(body: Record<string, unknown>, key: string, maxLength: number): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maxLength) return fail(400, "INVALID_INPUT");
  return value;
}

export function createTeamRoutes(options: {
  readonly service: TeamsService;
  readonly stream: (read: () => unknown, signal: AbortSignal) => Response;
}) {
  return async (request: Request, url: URL): Promise<Response> => {
    const path = url.pathname;

    if (path === "/api/teams/state") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(await options.service.getState());
    }

    if (path === "/api/teams/events") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return options.stream(() => options.service.peekState(), request.signal);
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
      return options.stream(() => options.service.getRoomView(roomId), request.signal);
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
