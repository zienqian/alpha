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
  readonly stream: (read: () => unknown, signal: AbortSignal) => Response;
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
      const accepted = await options.service.sendMessage(input, requestId);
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

    return fail(404, "NOT_FOUND");
  };
}
