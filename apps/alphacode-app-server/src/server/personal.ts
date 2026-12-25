import { CONNECTOR_CATALOG, isConnectorType } from "../personal/connectors";
import type { PersonalService } from "../personal/router";
import { sessionFile } from "./files";
import { fail, jsonBody, requiredString } from "./security";

function optionalString(body: Record<string, unknown>, key: string, maxLength: number): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maxLength) return fail(400, "INVALID_INPUT");
  return value;
}

function optionalObject(body: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail(400, "INVALID_INPUT");
  return value as Record<string, unknown>;
}

export function createPersonalRoutes(options: {
  readonly service: PersonalService;
  readonly stream: (read: () => unknown, signal: AbortSignal, scope?: string) => Response;
}) {
  return async (request: Request, url: URL): Promise<Response> => {
    const path = url.pathname;

    if (path === "/api/personal/alfi") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(await options.service.getState());
    }

    if (path === "/api/personal/alfi/events") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      // Ensure Alfi initializes cleanly before opening the SSE stream so MODEL_REQUIRED
      // surfaces as an HTTP 409 rather than a broken stream.
      await options.service.getState();
      return options.stream(() => options.service.peekState(), request.signal);
    }

    if (path === "/api/personal/alfi/messages") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const input = requiredString(body, "input", 65536);
      const requestId = body.requestId === undefined ? undefined : requiredString(body, "requestId", 100);
      const voiceMode = body.voiceMode === undefined ? undefined : Boolean(body.voiceMode);
      const accepted = await options.service.sendMessage(input, requestId, voiceMode ? { voiceMode: true } : undefined);
      return Response.json(accepted, { status: 202 });
    }

    if (path === "/api/personal/alfi/confirm") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const taskId = requiredString(body, "taskId", 100);
      const confirmId = requiredString(body, "confirmId", 100);
      const choice = requiredString(body, "choice", 64);
      const view = await options.service.confirm(taskId, confirmId, choice);
      return Response.json(view);
    }

    if (path === "/api/personal/alfi/merge-recovery") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const taskId = requiredString(body, "taskId", 100);
      return Response.json(await options.service.reconcileMerge(taskId));
    }

    if (path === "/api/personal/alfi/cancel") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      options.service.cancel();
      return Response.json({ ok: true });
    }

    if (path === "/api/personal/alfi/files") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      const roots = options.service.resolveWorkspaceRoots();
      for (const root of roots) {
        try {
          return await sessionFile(root, url);
        } catch {
          // Try next registered workspace root.
        }
      }
      return fail(404, "FILE_NOT_FOUND");
    }

    const taskSessionEventsMatch = /^\/api\/personal\/tasks\/([^/]+)\/session\/events$/.exec(path);
    if (taskSessionEventsMatch?.[1]) {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      const taskId = decodeURIComponent(taskSessionEventsMatch[1]);
      const initial = await options.service.getTaskSession(taskId);
      if (!initial) return fail(404, "TASK_NOT_FOUND");
      let last = initial;
      return options.stream(() => {
        const live = options.service.peekTaskSession(initial.task.id);
        if (live) {
          last = live;
          return live;
        }
        const refreshed = options.service.refreshTaskSessionMetadata(last);
        last = refreshed;
        return refreshed;
      }, request.signal, `personal-task:${initial.task.id}`);
    }

    const taskSessionMatch = /^\/api\/personal\/tasks\/([^/]+)\/session$/.exec(path);
    if (taskSessionMatch?.[1]) {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      const taskId = decodeURIComponent(taskSessionMatch[1]);
      const view = await options.service.getTaskSession(taskId);
      if (!view) return fail(404, "TASK_NOT_FOUND");
      return Response.json(view, { headers: { "Cache-Control": "no-store" } });
    }

    if (path === "/api/personal/connectors") {
      if (request.method === "GET") {
        const connectors = await options.service.connectors.listViews();
        return Response.json({ catalog: CONNECTOR_CATALOG, connectors });
      }
      if (request.method === "POST") {
        const body = await jsonBody(request);
        const type = body.type;
        if (!isConnectorType(type)) return fail(400, "INVALID_CONNECTOR_TYPE");
        const id = optionalString(body, "id", 80);
        const name = optionalString(body, "name", 80);
        const enabled = body.enabled === undefined ? undefined : Boolean(body.enabled);
        const config = optionalObject(body, "config");
        const secret = optionalString(body, "secret", 4096);
        const connector = await options.service.connectors.upsert({ id, type, name, enabled, config, secret });
        return Response.json({ connector }, { status: 201 });
      }
      return fail(405, "METHOD_NOT_ALLOWED");
    }

    const connectorTestMatch = /^\/api\/personal\/connectors\/([^/]+)\/test$/.exec(path);
    if (connectorTestMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const id = decodeURIComponent(connectorTestMatch[1]);
      const result = await options.service.connectors.test(id);
      return Response.json(result);
    }

    const connectorItemMatch = /^\/api\/personal\/connectors\/([^/]+)$/.exec(path);
    if (connectorItemMatch?.[1]) {
      const id = decodeURIComponent(connectorItemMatch[1]);
      if (request.method === "PATCH") {
        const body = await jsonBody(request);
        const name = optionalString(body, "name", 80);
        const enabled = body.enabled === undefined ? undefined : Boolean(body.enabled);
        const config = optionalObject(body, "config");
        const secret = body.secret === null ? null : optionalString(body, "secret", 4096);
        const connector = await options.service.connectors.update(id, { name, enabled, config, secret });
        return Response.json({ connector });
      }
      if (request.method === "DELETE") {
        const removed = await options.service.connectors.remove(id);
        if (!removed) return fail(404, "CONNECTOR_NOT_FOUND");
        return Response.json({ ok: true });
      }
      return fail(405, "METHOD_NOT_ALLOWED");
    }

    if (path === "/api/personal/schedules/events") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return options.stream(
        () => ({
          schedules: options.service.scheduler.listViews(),
          projects: options.service.listProjects(),
        }),
        request.signal,
      );
    }

    if (path === "/api/personal/schedules") {
      if (request.method === "GET") {
        return Response.json({
          schedules: options.service.scheduler.listViews(),
          projects: options.service.listProjects(),
        });
      }
      if (request.method === "POST") {
        const body = await jsonBody(request);
        const name = requiredString(body, "name", 120);
        const prompt = requiredString(body, "prompt", 4000);
        const expression = requiredString(body, "expression", 120);
        const projectId = optionalString(body, "projectId", 120);
        const autoArchiveNoop = body.autoArchiveNoop === undefined ? undefined : Boolean(body.autoArchiveNoop);
        const enabled = body.enabled === undefined ? undefined : Boolean(body.enabled);
        const sourceSessionId = optionalString(body, "sourceSessionId", 120);
        const sourceSessionTitle = optionalString(body, "sourceSessionTitle", 200);
        const schedule = options.service.scheduler.create({
          name,
          prompt,
          expression,
          projectId,
          autoArchiveNoop,
          enabled,
          sourceSessionId,
          sourceSessionTitle,
        });
        return Response.json({ schedule }, { status: 201 });
      }
      return fail(405, "METHOD_NOT_ALLOWED");
    }

    const scheduleRunMatch = /^\/api\/personal\/schedules\/([^/]+)\/run$/.exec(path);
    if (scheduleRunMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const id = decodeURIComponent(scheduleRunMatch[1]);
      const result = await options.service.scheduler.runNow(id);
      if (!result.ok) {
        if (result.code === "SCHEDULE_NOT_FOUND") return fail(404, "SCHEDULE_NOT_FOUND");
        if (result.code === "SCHEDULE_ALREADY_RUNNING") return fail(409, "SCHEDULE_ALREADY_RUNNING");
        if (result.code === "INVALID_SCHEDULE_EXPRESSION") return fail(400, result.code);
        if (result.code === "MODEL_REQUIRED") return fail(409, "MODEL_REQUIRED");
        return fail(500, result.code ?? "SCHEDULE_DISPATCH_FAILED");
      }
      return Response.json({
        ok: true,
        task: result.task,
        schedule: result.schedule,
      }, { status: 202 });
    }

    const scheduleItemMatch = /^\/api\/personal\/schedules\/([^/]+)$/.exec(path);
    if (scheduleItemMatch?.[1]) {
      const id = decodeURIComponent(scheduleItemMatch[1]);
      if (request.method === "PATCH") {
        const body = await jsonBody(request);
        const name = optionalString(body, "name", 120);
        const prompt = optionalString(body, "prompt", 4000);
        const expression = optionalString(body, "expression", 120);
        const projectId = body.projectId === null ? null : optionalString(body, "projectId", 120);
        const autoArchiveNoop = body.autoArchiveNoop === undefined ? undefined : Boolean(body.autoArchiveNoop);
        const enabled = body.enabled === undefined ? undefined : Boolean(body.enabled);
        const schedule = options.service.scheduler.update(id, {
          name,
          prompt,
          expression,
          projectId,
          autoArchiveNoop,
          enabled,
        });
        if (!schedule) return fail(404, "SCHEDULE_NOT_FOUND");
        return Response.json({ schedule });
      }
      if (request.method === "DELETE") {
        const removed = options.service.scheduler.remove(id);
        if (!removed) return fail(404, "SCHEDULE_NOT_FOUND");
        return Response.json({ ok: true });
      }
      return fail(405, "METHOD_NOT_ALLOWED");
    }

    return fail(404, "NOT_FOUND");
  };
}
