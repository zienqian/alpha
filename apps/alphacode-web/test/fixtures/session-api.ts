import { vi } from "vitest";
import { demoFolders } from "./demo-data";
import type { ChatAttachment, ProjectInfo, SessionInfo, SessionView } from "@/features/sessions/api";

export function mockSessionApi() {
  const projects: ProjectInfo[] = [];
  const removedProjects = new Set<string>();
  const uploadedFiles = new Map<string, Map<string, ChatAttachment>>();
  const memorySettings = {
    enabled: false,
    autoExtract: true,
    autoDream: true,
    memoryDir: "/tmp/alphacode-memory",
  };
  const infos: SessionInfo[] = demoFolders.flatMap((folder) => folder.sessions.map((session) => ({
    id: session.id, projectId: folder.id, workspaceRoot: folder.path, title: session.title,
    updatedAt: "2026-11-09T01:00:00.000Z", status: "ready",
  })));
  function info(id: string) {
    const result = infos.find((item) => item.id === id);
    if (!result) throw new Error(`Missing fixture info: ${id}`);
    return result;
  }
  const views = new Map<string, SessionView>(demoFolders.flatMap((folder) => folder.sessions.map((session) => [session.id, {
    instanceId: "test-server", sequence: 1, session: info(session.id), modelId: "offline-model",
    state: { busy: false, canSend: true, closing: false, settingsSaving: false, phase: "idle", permissionMode: "ask", status: "Ready", messages: session.messages.map(({ content, ...message }) => ({ ...message, text: content })) },
  }])));
  const overrides = new Map<string, (init: RequestInit) => Response | Promise<Response>>();
  const streams = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();
  const encoder = new TextEncoder();
  const encode = (value: unknown) => encoder.encode(`data: ${JSON.stringify(value)}\n\n`);
  function emit(path: string, value: unknown) { for (const stream of streams.get(path) ?? []) stream.enqueue(encode(value)); }
  function openSse(path: string, initial: unknown, signal?: AbortSignal | null) {
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const finish = () => {
      if (!streams.get(path)?.delete(controller)) return;
      signal?.removeEventListener("abort", finish);
      controller.close();
    };
    return new Response(new ReadableStream<Uint8Array>({
      start(target) {
        controller = target;
        const set = streams.get(path) ?? new Set();
        set.add(controller); streams.set(path, set);
        controller.enqueue(encode(initial));
        signal?.addEventListener("abort", finish, { once: true });
        if (signal?.aborted) finish();
      },
      cancel() { streams.get(path)?.delete(controller); signal?.removeEventListener("abort", finish); },
    }), { headers: { "Content-Type": "text/event-stream" } });
  }
  function publish(id: string) {
    const current = views.get(id);
    if (!current) throw new Error(`Missing fixture: ${id}`);
    current.sequence++;
    emit(`/api/sessions/${id}/events`, current);
    emit("/api/events", { instanceId: "test-server", sequence: current.sequence });
  }
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    const override = overrides.get(path);
    if (override) return override(init);
    const parsedUrl = new URL(path, "http://localhost");
    const pathname = parsedUrl.pathname;
    if (pathname === "/api/settings/memory") {
      if ((init.method ?? "GET") === "GET") {
        return Response.json({ ...memorySettings });
      }
      if (init.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Partial<typeof memorySettings>;
        if (typeof body.enabled === "boolean") memorySettings.enabled = body.enabled;
        if (typeof body.autoExtract === "boolean") memorySettings.autoExtract = body.autoExtract;
        if (typeof body.autoDream === "boolean") memorySettings.autoDream = body.autoDream;
        return Response.json({ ...memorySettings });
      }
    }
    if (path === "/api/projects" && init.method === "POST") {
      const body = JSON.parse(String(init.body));
      const projectId = infos.find(info => info.workspaceRoot === body.workspaceRoot)?.projectId ?? crypto.randomUUID();
      const project = { projectId, workspaceRoot: body.workspaceRoot, name: body.name };
      removedProjects.delete(projectId);
      projects.splice(0, projects.length, ...projects.filter(item => item.projectId !== projectId), project);
      return Response.json({ project }, { status: 201 });
    }
    if (path === "/api/projects") return Response.json({ projects: projects.filter(project => !removedProjects.has(project.projectId)) });
    if (path.startsWith("/api/projects/") && init.method === "DELETE") {
      removedProjects.add(decodeURIComponent(path.slice("/api/projects/".length)));
      return Response.json({ ok: true });
    }
    if (path.endsWith("/events")) {
      const id = path.slice("/api/sessions/".length, -"/events".length);
      const initial = path === "/api/events" ? { instanceId: "test-server", sequence: 1 } : views.get(id);
      if (!initial) return Response.json({ code: "SESSION_NOT_FOUND" }, { status: 404 });
      return openSse(path, initial, init.signal);
    }
    if (path === "/api/sessions" && init.method === "POST") {
      const { projectId } = JSON.parse(String(init.body));
      const template = projectId === undefined ? undefined : infos.find(item => item.projectId === projectId);
      if (projectId !== undefined && !template) throw new Error("Missing project fixture");
      const created: SessionView = template
        ? { ...view(template.id), session: { ...template, id: crypto.randomUUID(), title: "" }, state: { ...view(template.id).state, messages: [] } }
        : { instanceId: "test-server", sequence: 1, modelId: "offline-model",
          session: { id: crypto.randomUUID(), projectId: "default-project", workspaceRoot: "/home/test/.alphacode/workspace", title: "", updatedAt: "2026-11-14T01:00:00.000Z", status: "ready" },
          state: { busy: false, canSend: true, closing: false, settingsSaving: false, phase: "idle", permissionMode: "ask", status: "Ready", messages: [] } };
      infos.push(created.session); views.set(created.session.id, created);
      if (projectId === undefined && !projects.some(project => project.projectId === created.session.projectId)) projects.push({
        projectId: created.session.projectId, workspaceRoot: created.session.workspaceRoot, name: "workspace", isDefaultWorkspace: true,
      });
      return Response.json(created, { status: 201 });
    }
    const sessionUpload = /^\/api\/sessions\/([^/]+)\/uploads$/.exec(pathname);
    if (sessionUpload?.[1] && init.method === "POST") {
      const sessionId = decodeURIComponent(sessionUpload[1]);
      if (!views.has(sessionId)) return Response.json({ code: "SESSION_NOT_FOUND" }, { status: 404 });
      const form = init.body as FormData;
      const bucket = uploadedFiles.get(`session:${sessionId}`) ?? new Map<string, ChatAttachment>();
      uploadedFiles.set(`session:${sessionId}`, bucket);
      const created: ChatAttachment[] = [];
      for (const [, entry] of form.entries()) {
        if (entry instanceof File) {
          const uploadId = crypto.randomUUID();
          const item: ChatAttachment = {
            id: uploadId,
            name: entry.name || "file",
            mediaType: entry.type || "application/octet-stream",
            size: entry.size,
            url: `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}`,
          };
          bucket.set(uploadId, item);
          created.push(item);
        }
      }
      return Response.json({ attachments: created }, { status: 201 });
    }
    const action = /^\/api\/sessions\/([^/]+)\/(requests|cancel|approval|permission|queue)$/.exec(path);
    if (action?.[1]) {
      const current = view(action[1]);
      const body = JSON.parse(String(init.body));
      if (action[2] === "queue") {
        const queue = [...(current.state.queuedRequests ?? [])];
        const index = queue.findIndex(item => item.requestId === body.requestId);
        const item = queue[index];
        if (!item) return Response.json({ code: "STALE_REQUEST" }, { status: 409 });
        if (body.action === "edit") queue[index] = { ...item, input: body.input };
        if (body.action === "move") {
          queue.splice(index, 1);
          queue.splice(body.beforeRequestId === null ? queue.length : queue.findIndex(item => item.requestId === body.beforeRequestId), 0, item);
        }
        if (body.action === "steer") queue[index] = { ...item, steering: true };
        current.state = { ...current.state, queuedRequests: queue };
        publish(current.session.id);
        return Response.json(current);
      }
      if (action[2] === "permission") {
        if (current.state.busy || current.state.settingsSaving || !current.state.canSend) return Response.json({ code: "SESSION_BUSY" }, { status: 409 });
        current.state = { ...current.state, permissionMode: body.mode };
        publish(current.session.id);
        return Response.json(current);
      }
      if (action[2] === "requests") {
        const bucket = uploadedFiles.get(`session:${current.session.id}`);
        const attachments = Array.isArray(body.attachmentIds)
          ? (body.attachmentIds as string[]).map(itemId => bucket?.get(itemId)).filter((item): item is ChatAttachment => Boolean(item))
          : [];
        if (current.state.busy) {
          current.state = { ...current.state, queuedRequests: [...(current.state.queuedRequests ?? []), {
            requestId: body.requestId, input: body.input ?? "",
            ...(attachments.length ? { attachments } : {}),
          }] };
          publish(current.session.id);
          return Response.json({ requestId: body.requestId, status: "accepted" }, { status: 202 });
        }
        current.requestId = body.requestId;
        current.state = { ...current.state, busy: true, canSend: false, canQueue: true, canSteer: true, phase: "thinking",
          messages: [...current.state.messages, {
            id: body.requestId, role: "user", text: body.input ?? "",
            ...(attachments.length ? { attachments } : {}),
          }] };
        publish(current.session.id);
        return Response.json({ requestId: body.requestId, status: "accepted" }, { status: 202 });
      }
      if (action[2] === "cancel" && body.queuedOnly) {
        current.state = { ...current.state, queuedRequests: current.state.queuedRequests?.filter(item => item.requestId !== body.requestId) };
        publish(current.session.id);
        return Response.json({ ok: true });
      }
      current.state = { ...current.state, approval: undefined,
        ...(action[2] === "cancel" ? { busy: false, canSend: true, phase: "idle" } : {}) };
      current.approvalId = undefined;
      publish(current.session.id);
      return Response.json({ ok: true });
    }
    if (path === "/api/sessions") return Response.json({ sessions: infos.filter(info => !removedProjects.has(info.projectId)) });
    if (path.startsWith("/api/sessions/search?")) {
      const query = (new URL(path, "http://localhost").searchParams.get("q") ?? "").toLowerCase();
      const results = infos.filter(info => !removedProjects.has(info.projectId)).flatMap(session => {
        const snippets = (views.get(session.id)?.state.messages ?? []).filter(message => message.text.toLowerCase().includes(query))
          .map(message => ({ messageId: message.id, role: message.role, text: message.text }));
        return snippets.length || `${session.title}\n${session.workspaceRoot}`.toLowerCase().includes(query)
          ? [{ session, snippets: snippets.slice(0, 3), matchCount: snippets.length }] : [];
      });
      return Response.json({ results });
    }
    const id = decodeURIComponent(path.slice("/api/sessions/".length));
    const currentView = views.get(id);
    if (currentView && removedProjects.has(currentView.session.projectId)) return Response.json({ code: "SESSION_NOT_FOUND" }, { status: 404 });
    if (currentView && init.method === "PATCH") {
      currentView.session.title = JSON.parse(String(init.body)).title;
      currentView.session.titleStatus = "ready";
      publish(id);
      return Response.json({ session: currentView.session });
    }
    if (init.method === "DELETE") {
      views.delete(id);
      const index = infos.findIndex(info => info.id === id);
      if (index >= 0) infos.splice(index, 1);
      return Response.json({ ok: true });
    }
    return currentView ? Response.json(currentView) : Response.json({ code: "SESSION_NOT_FOUND" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  function view(id: string) {
    const result = views.get(id);
    if (!result) throw new Error(`Missing fixture view: ${id}`);
    return result;
  }
  return {
    fetch, infos, views, projects, overrides, info, view, emit, publish, streams,
  };
}
