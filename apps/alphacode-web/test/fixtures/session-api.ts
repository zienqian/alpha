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
  const permissionRulesState = {
    allow: [] as string[],
    ask: [] as string[],
    deny: [] as string[],
  };
  let globalInstructionsContent = "";
  const userHooksState: Array<{
    event: "PreToolUse" | "PostToolUse" | "Stop";
    matcher?: string;
    command: string;
    failClosed?: boolean;
    source: "user";
  }> = [];
  const userMcpServersState: Array<{
    name: string;
    transport: "http" | "stdio";
    scope: "user";
    sourcePath: string;
    disabled: boolean;
    trusted: boolean;
    url?: string;
    command?: string;
    args?: string[];
  }> = [];
  const buildPermissionsView = () => ({
    configPath: "/home/test/.alphacode/config.yaml",
    projectId: projects[0]?.projectId,
    projects: projects.map(item => ({
      id: item.projectId,
      name: item.name ?? item.workspaceRoot,
      path: item.workspaceRoot,
      trusted: true,
    })),
    user: {
      allow: [...permissionRulesState.allow],
      ask: [...permissionRulesState.ask],
      deny: [...permissionRulesState.deny],
    },
    ...(projects[0] ? {
      project: {
        id: projects[0].projectId,
        name: projects[0].name ?? projects[0].workspaceRoot,
        workspaceRoot: projects[0].workspaceRoot,
        path: `${projects[0].workspaceRoot}/.alphacode/permissions.json`,
        exists: false,
        trusted: true,
        rules: { allow: [], ask: [], deny: [] },
      },
    } : {}),
    diagnostics: [],
  });
  const buildHooksView = () => ({
    projectId: projects[0]?.projectId,
    projects: projects.map(item => ({
      id: item.projectId,
      name: item.name ?? item.workspaceRoot,
      path: item.workspaceRoot,
      trusted: true,
    })),
    hooks: [...userHooksState],
    sources: [
      { source: "user", path: "/home/test/.alphacode/hooks.json", exists: userHooksState.length > 0, trusted: true, loaded: userHooksState.length },
      ...(projects[0] ? [{
        source: "project",
        path: `${projects[0].workspaceRoot}/.alphacode/hooks.json`,
        exists: false,
        trusted: true,
        loaded: 0,
      }] : []),
    ],
    diagnostics: [],
  });
  const buildInstructionsView = () => ({
    projectId: projects[0]?.projectId,
    projects: projects.map(item => ({
      id: item.projectId,
      name: item.name ?? item.workspaceRoot,
      path: item.workspaceRoot,
      trusted: true,
    })),
    global: {
      path: "/home/test/.alphacode/AGENTS.md",
      exists: globalInstructionsContent.length > 0,
      bytes: new TextEncoder().encode(globalInstructionsContent).length,
      content: globalInstructionsContent,
    },
    ...(projects[0] ? {
      project: {
        id: projects[0].projectId,
        name: projects[0].name ?? projects[0].workspaceRoot,
        workspaceRoot: projects[0].workspaceRoot,
        sources: [],
        diagnostics: [],
        totalActiveBytes: 0,
        maxBytes: 32768,
        maxDynamicBytes: 24576,
      },
    } : {}),
  });
  const buildMcpView = () => ({
    userConfigPath: "/home/test/.alphacode/mcp.json",
    projectId: projects[0]?.projectId,
    projects: projects.map(p => ({ id: p.projectId, name: p.name ?? p.projectId, path: p.workspaceRoot, trusted: true })),
    servers: [...userMcpServersState],
    sources: [{ scope: "user", path: "/home/test/.alphacode/mcp.json", exists: userMcpServersState.length > 0, trusted: true, loaded: userMcpServersState.length }],
    diagnostics: [],
  });
  let providerCatalog: {
    defaultModelId?: string;
    defaultProviderId?: string;
    defaultReasoningEffort?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
    defaultPermissionMode?: "ask" | "auto" | "full";
    presetModels: Array<{ id: string; label?: string; reasoningEffort?: string }>;
    providers: Array<{
      id: string;
      name: string;
      adapter: "openai-completions" | "openai-responses" | "anthropic-messages";
      baseURL: string;
      authKind: "env" | "stored" | "none";
      apiKeyEnv?: string;
      authConfigured: boolean;
      maskedKey?: string;
      models: Array<{ id: string; label?: string; reasoningEffort?: string }>;
    }>;
    hasConfiguredProvider?: boolean;
    onboardingDismissed?: boolean;
    needsOnboarding?: boolean;
  } = {
    defaultModelId: "offline-model",
    defaultReasoningEffort: "off",
    defaultPermissionMode: "ask",
    presetModels: [{ id: "offline-model", label: "Default" }],
    providers: [],
  };
  const gitFiles: Array<{
    path: string;
    status: "modified" | "added" | "deleted" | "renamed" | "untracked" | "copied" | "unmerged";
    staged: boolean;
    unstaged: boolean;
    additions: number;
    deletions: number;
    diff: string;
  }> = [
    {
      path: "src/app.tsx",
      status: "modified",
      staged: false,
      unstaged: true,
      additions: 12,
      deletions: 4,
      diff: [
        "diff --git a/src/app.tsx b/src/app.tsx",
        "--- a/src/app.tsx",
        "+++ b/src/app.tsx",
        "@@ -10,4 +10,6 @@",
        " export function App() {",
        "-  return <OldView />;",
        "+  return <NewView />;",
        " }",
      ].join("\n"),
    },
    {
      path: "src/features/git-api.ts",
      status: "untracked",
      staged: false,
      unstaged: true,
      additions: 6,
      deletions: 0,
      diff: [
        "--- /dev/null",
        "+++ b/src/features/git-api.ts",
        "@@ -0,0 +1,2 @@",
        "+export const ready = true;",
      ].join("\n"),
    },
  ];
  const buildGitSnapshot = () => ({
    isGitRepo: true,
    workspaceRoot: "/repo/alpha",
    branch: "main",
    headSha: "7300453",
    clean: gitFiles.length === 0,
    totalAdditions: gitFiles.reduce((sum, item) => sum + item.additions, 0),
    totalDeletions: gitFiles.reduce((sum, item) => sum + item.deletions, 0),
    truncated: false,
    files: gitFiles.map(item => ({ ...item })),
  });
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
  const memoryFiles = new Map<string, string>([
    ["user/preferences.md", "# Preferences\n\nAlways run bun test.\n"],
  ]);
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
    const parsedUrl = new URL(path, "http://localhost");
    const pathname = parsedUrl.pathname;
    const override = overrides.get(path) ?? overrides.get(pathname);
    if (override) return override(init);
    if (pathname === "/api/settings/onboarding/dismiss" && init.method === "POST") {
      providerCatalog = {
        ...providerCatalog,
        onboardingDismissed: true,
        needsOnboarding: false,
      };
      return Response.json(providerCatalog);
    }
    if (pathname === "/api/settings/defaults" && (init.method === "PATCH" || init.method === "POST")) {
      const body = JSON.parse(String(init.body)) as {
        modelId?: string;
        providerId?: string | null;
        reasoningEffort?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
        permissionMode?: "ask" | "auto" | "full";
      };
      providerCatalog = {
        ...providerCatalog,
        ...(body.modelId !== undefined ? { defaultModelId: body.modelId } : {}),
        ...(body.providerId !== undefined
          ? { defaultProviderId: body.providerId && body.providerId !== "default" ? body.providerId : undefined }
          : {}),
        ...(body.reasoningEffort !== undefined ? { defaultReasoningEffort: body.reasoningEffort } : {}),
        ...(body.permissionMode !== undefined ? { defaultPermissionMode: body.permissionMode } : {}),
      };
      if (body.permissionMode !== undefined) {
        for (const current of views.values()) {
          if (current.state.closing || current.state.permissionModeSource === "local") continue;
          if (current.state.busy || current.state.approval) {
            const nextPending = { ...current.state.pendingSettings };
            if (body.permissionMode === current.state.permissionMode) delete nextPending.permissionMode;
            else nextPending.permissionMode = body.permissionMode;
            current.state = { ...current.state, pendingSettings: Object.keys(nextPending).length ? nextPending : undefined };
          } else {
            const nextPending = { ...current.state.pendingSettings };
            delete nextPending.permissionMode;
            current.state = {
              ...current.state,
              permissionMode: body.permissionMode,
              permissionModeSource: "global",
              pendingSettings: Object.keys(nextPending).length ? nextPending : undefined,
            };
          }
          publish(current.session.id);
        }
      }
      return Response.json(providerCatalog);
    }
    if (pathname === "/api/settings/default-model" && init.method === "POST") {
      const body = JSON.parse(String(init.body)) as { modelId: string; providerId?: string };
      providerCatalog = {
        ...providerCatalog,
        defaultModelId: body.modelId,
        defaultProviderId: body.providerId && body.providerId !== "default" ? body.providerId : undefined,
      };
      return Response.json(providerCatalog);
    }
    if (pathname === "/api/settings/providers/discover" && init.method === "POST") {
      return Response.json({ models: ["deepseek-chat", "deepseek-reasoner"] });
    }
    if (pathname === "/api/settings/providers/test" && init.method === "POST") {
      return Response.json({ ok: true, latencyMs: 42, modelCount: 2 });
    }
    if (pathname === "/api/settings/providers") {
      if ((init.method ?? "GET") === "GET") return Response.json(providerCatalog);
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          id: string;
          name?: string;
          adapter?: "openai-completions" | "openai-responses" | "anthropic-messages";
          baseURL: string;
          authKind?: "env" | "stored" | "none";
          apiKeyEnv?: string;
          apiKey?: string;
          models?: Array<{ id: string; label?: string }>;
          setDefaultModelId?: string;
        };
        const existing = providerCatalog.providers.find(item => item.id === body.id);
        const maskedKey = body.apiKey
          ? `${body.apiKey.slice(0, 4)}…${body.apiKey.slice(-4)}`
          : existing?.maskedKey;
        const models = [...(body.models ?? existing?.models ?? [])];
        if (body.setDefaultModelId && !models.some(item => item.id === body.setDefaultModelId)) {
          models.unshift({ id: body.setDefaultModelId });
        }
        const entry = {
          id: body.id,
          name: body.name || body.id,
          adapter: body.adapter ?? "openai-completions",
          baseURL: body.baseURL,
          authKind: body.authKind ?? "none",
          ...(body.apiKeyEnv ? { apiKeyEnv: body.apiKeyEnv } : {}),
          authConfigured: body.authKind === "none" ? true : body.authKind === "stored" ? Boolean(maskedKey) : true,
          ...(body.authKind === "stored" && maskedKey ? { maskedKey } : {}),
          models,
        };
        providerCatalog = {
          ...providerCatalog,
          ...(body.setDefaultModelId ? { defaultModelId: body.setDefaultModelId, defaultProviderId: body.id } : {}),
          providers: [...providerCatalog.providers.filter(item => item.id !== body.id), entry],
        };
        return Response.json(providerCatalog, { status: existing ? 200 : 201 });
      }
    }
    const providerModelMatch = /^\/api\/settings\/providers\/([^/]+)\/models(?:\/(.+))?$/.exec(pathname);
    if (providerModelMatch?.[1]) {
      const targetProviderId = decodeURIComponent(providerModelMatch[1]);
      const targetModelId = providerModelMatch[2] ? decodeURIComponent(providerModelMatch[2]) : undefined;
      if (!targetModelId && init.method === "POST") {
        const body = JSON.parse(String(init.body)) as { id: string; label?: string };
        if (targetProviderId === "default") {
          providerCatalog = {
            ...providerCatalog,
            presetModels: [...providerCatalog.presetModels.filter(item => item.id !== body.id), body],
          };
        } else {
          providerCatalog = {
            ...providerCatalog,
            providers: providerCatalog.providers.map(item => item.id === targetProviderId
              ? { ...item, models: [...item.models.filter(m => m.id !== body.id), body] }
              : item),
          };
        }
        return Response.json(providerCatalog, { status: 201 });
      }
      if (targetModelId && init.method === "DELETE") {
        if (targetProviderId === "default") {
          providerCatalog = {
            ...providerCatalog,
            presetModels: providerCatalog.presetModels.filter(item => item.id !== targetModelId),
          };
        } else {
          providerCatalog = {
            ...providerCatalog,
            providers: providerCatalog.providers.map(item => item.id === targetProviderId
              ? { ...item, models: item.models.filter(m => m.id !== targetModelId) }
              : item),
          };
        }
        return Response.json(providerCatalog);
      }
    }
    const providerDeleteMatch = /^\/api\/settings\/providers\/([^/]+)$/.exec(pathname);
    if (providerDeleteMatch?.[1] && init.method === "DELETE") {
      const targetProviderId = decodeURIComponent(providerDeleteMatch[1]);
      providerCatalog = {
        ...providerCatalog,
        defaultProviderId: providerCatalog.defaultProviderId === targetProviderId ? undefined : providerCatalog.defaultProviderId,
        providers: providerCatalog.providers.filter(item => item.id !== targetProviderId),
      };
      return Response.json(providerCatalog);
    }
    const gitMatch = /^\/api\/(sessions|projects)\/([^/]+)\/git(?:\/(action))?$/.exec(pathname);
    if (gitMatch?.[1] && gitMatch[2]) {
      const gitAction = gitMatch[3];
      if (!gitAction && (init.method ?? "GET") === "GET") {
        return Response.json(buildGitSnapshot());
      }
      if (gitAction === "action" && init.method === "POST") {
        const body = JSON.parse(String(init.body)) as { action: "stage" | "unstage" | "discard"; path: string };
        const index = gitFiles.findIndex(item => item.path === body.path);
        if (index >= 0) {
          const current = gitFiles[index]!;
          if (body.action === "stage") {
            gitFiles[index] = {
              ...current,
              status: current.status === "untracked" ? "added" : current.status,
              staged: true,
              unstaged: false,
            };
          } else if (body.action === "unstage") {
            gitFiles[index] = {
              ...current,
              staged: false,
              unstaged: true,
            };
          } else if (body.action === "discard") {
            gitFiles.splice(index, 1);
          }
        }
        return Response.json(buildGitSnapshot());
      }
    }
    if (pathname === "/api/plugins/marketplace" && (init.method ?? "GET") === "GET") {
      return Response.json({
        items: [],
        builtins: [],
        slotOwners: {},
        diagnostics: [],
        installedCount: 0,
        connectedCount: 0,
      });
    }
    if (pathname === "/api/skills" && (init.method ?? "GET") === "GET") {
      return Response.json({
        projects: projects.map(project => ({ id: project.projectId, name: project.name, path: project.workspaceRoot, trusted: true })),
        directories: [],
        skills: [
          {
            name: "review-pr",
            description: "Review local git changes and highlight bugs",
            filePath: "/repo/.agents/skills/review-pr/SKILL.md",
            directoryId: "project-local",
            source: "project",
            kind: "local",
            status: "available",
            userInvocable: true,
            disableModelInvocation: false,
            argumentHint: "[base-branch]",
          },
          {
            name: "better-ui",
            description: "Polish layout, contrast and typography",
            filePath: "/home/test/.alphacode/skills/better-ui/SKILL.md",
            directoryId: "user-local",
            source: "user",
            kind: "local",
            status: "available",
            userInvocable: true,
            disableModelInvocation: false,
          },
          {
            name: "hidden-internal",
            description: "Model-only internal helper",
            filePath: "/home/test/.alphacode/skills/hidden-internal/SKILL.md",
            directoryId: "user-local",
            source: "user",
            kind: "local",
            status: "available",
            userInvocable: false,
            disableModelInvocation: false,
          },
        ],
        diagnostics: [],
      });
    }
    if (/^\/api\/(?:projects|sessions)\/[^/]+\/files\/search$/.test(pathname) && (init.method ?? "GET") === "GET") {
      const q = (parsedUrl.searchParams.get("q") ?? "").trim().toLowerCase();
      const catalog: Array<{ path: string; gitStatus?: "modified" | "added" | "renamed" | "untracked"; staged?: boolean }> = [
        { path: "apps/alphacode-web/src/features/sessions/session-pane.tsx", gitStatus: "modified", staged: false },
        { path: "apps/alphacode-web/src/features/sessions/file-mention-palette.tsx", gitStatus: "untracked", staged: false },
        { path: "README.md" },
        { path: "package.json" },
        { path: "packages/adk/src/core/create-agent.ts" },
        { path: "docs/design notes.md" },
      ];
      const files = catalog
        .map(item => {
          if (!q) return item;
          const lower = item.path.toLowerCase();
          const idx = lower.indexOf(q);
          if (idx >= 0) {
            return { ...item, matchIndices: Array.from({ length: q.length }, (_, offset) => idx + offset) };
          }
          let qi = 0;
          const indices: number[] = [];
          for (let i = 0; i < lower.length && qi < q.length; i++) {
            if (lower[i] === q[qi]) {
              indices.push(i);
              qi++;
            }
          }
          return qi === q.length ? { ...item, matchIndices: indices } : null;
        })
        .filter((item): item is NonNullable<typeof item> => Boolean(item));
      return Response.json({
        files,
        totalIndexed: catalog.length,
        truncated: false,
        isGitRepo: true,
      });
    }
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
    if (pathname === "/api/settings/memory/files" && (init.method ?? "GET") === "GET") {
      return Response.json({
        memoryDir: memorySettings.memoryDir,
        files: [...memoryFiles.entries()].map(([relativePath, content]) => ({
          relativePath,
          sizeBytes: content.length,
          updatedAt: "2026-12-18T00:00:00.000Z",
        })),
      });
    }
    if (pathname.startsWith("/api/settings/memory/files/")) {
      const relPath = decodeURIComponent(pathname.slice("/api/settings/memory/files/".length));
      if ((init.method ?? "GET") === "GET") {
        const content = memoryFiles.get(relPath);
        if (content === undefined) return Response.json({ code: "NOT_FOUND" }, { status: 404 });
        return Response.json({ relativePath: relPath, content, sizeBytes: content.length, updatedAt: "2026-12-18T00:00:00.000Z" });
      }
      if (init.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { content: string };
        memoryFiles.set(relPath, body.content);
        return Response.json({ relativePath: relPath, sizeBytes: body.content.length, updatedAt: "2026-12-18T00:00:01.000Z" });
      }
      if (init.method === "DELETE") {
        memoryFiles.delete(relPath);
        return Response.json({ ok: true });
      }
    }
    if (pathname === "/api/settings/permissions" && (init.method ?? "GET") === "GET") {
      return Response.json(buildPermissionsView());
    }
    if (pathname === "/api/settings/permissions/rules") {
      const body = JSON.parse(String(init.body)) as { bucket: "allow" | "ask" | "deny"; rule: string };
      const rule = body.rule.trim();
      const list = permissionRulesState[body.bucket];
      if (init.method === "POST") {
        const changed = !list.includes(rule);
        if (changed) list.push(rule);
        return Response.json({ ...buildPermissionsView(), canonical: rule, changed });
      }
      if (init.method === "DELETE") {
        const idx = list.indexOf(rule);
        const changed = idx >= 0;
        if (changed) list.splice(idx, 1);
        return Response.json({ ...buildPermissionsView(), canonical: rule, changed });
      }
    }
    if (pathname === "/api/settings/permissions/simulate" && init.method === "POST") {
      const body = JSON.parse(String(init.body)) as { tool: string; target?: string; mode?: "ask" | "auto" | "full"; interactionMode?: "default" | "plan" };
      return Response.json({
        tool: body.tool,
        target: body.target ?? ".",
        mode: body.mode ?? "ask",
        interactionMode: body.interactionMode ?? "default",
        decision: body.interactionMode === "plan" ? "deny" : body.tool === "run_command" ? "ask" : "allow",
        source: body.interactionMode === "plan" ? "plan" : "mode",
      });
    }
    if (pathname === "/api/settings/hooks") {
      if ((init.method ?? "GET") === "GET") return Response.json(buildHooksView());
      const body = JSON.parse(String(init.body)) as {
        event: "PreToolUse" | "PostToolUse" | "Stop";
        matcher?: string;
        command: string;
        failClosed?: boolean;
      };
      if (init.method === "POST") {
        userHooksState.push({
          event: body.event,
          ...(body.matcher ? { matcher: body.matcher } : {}),
          command: body.command,
          ...(body.failClosed ? { failClosed: true } : {}),
          source: "user",
        });
        return Response.json(buildHooksView());
      }
      if (init.method === "DELETE") {
        const idx = userHooksState.findIndex(h => h.event === body.event && h.command === body.command && h.matcher === body.matcher);
        if (idx >= 0) userHooksState.splice(idx, 1);
        return Response.json(buildHooksView());
      }
    }
    if (pathname === "/api/settings/instructions") {
      if ((init.method ?? "GET") === "GET") return Response.json(buildInstructionsView());
      if (init.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { content?: string };
        globalInstructionsContent = body.content ?? "";
        return Response.json(buildInstructionsView());
      }
    }
    if (pathname === "/api/settings/mcp" && (init.method ?? "GET") === "GET") {
      return Response.json(buildMcpView());
    }
    if (pathname === "/api/settings/mcp/servers") {
      const body = JSON.parse(String(init.body)) as {
        name: string;
        transport?: "http" | "stdio";
        url?: string;
        command?: string;
        args?: string[];
        disabled?: boolean;
      };
      if (init.method === "POST") {
        const idx = userMcpServersState.findIndex(s => s.name === body.name);
        const entry = {
          name: body.name,
          transport: body.transport ?? "http",
          scope: "user" as const,
          sourcePath: "/home/test/.alphacode/mcp.json",
          disabled: Boolean(body.disabled),
          trusted: true,
          ...(body.url ? { url: body.url } : {}),
          ...(body.command ? { command: body.command } : {}),
          ...(body.args ? { args: body.args } : {}),
        };
        if (idx >= 0) userMcpServersState[idx] = entry;
        else userMcpServersState.push(entry);
        return Response.json(buildMcpView());
      }
      if (init.method === "PATCH") {
        const target = userMcpServersState.find(s => s.name === body.name);
        if (target) target.disabled = Boolean(body.disabled);
        return Response.json(buildMcpView());
      }
      if (init.method === "DELETE") {
        const idx = userMcpServersState.findIndex(s => s.name === body.name);
        if (idx >= 0) userMcpServersState.splice(idx, 1);
        return Response.json(buildMcpView());
      }
    }
    if (pathname === "/api/settings/mcp/test" && init.method === "POST") {
      const body = JSON.parse(String(init.body)) as { serverName?: string };
      return Response.json({
        status: {
          name: body.serverName ?? "docs",
          transport: "http",
          scope: "user",
          sourcePath: "/home/test/.alphacode/mcp.json",
          disabled: false,
          status: "connected",
          latencyMs: 18,
          tools: [],
        },
      });
    }
    if (pathname === "/api/filesystem/directories" && (init.method ?? "GET") === "GET") {
      const requestedPath = parsedUrl.searchParams.get("path") ?? "/Users/dev";
      const showHidden = parsedUrl.searchParams.get("showHidden") === "1";
      const tree: Record<string, {
        parent: string | null;
        entries: Array<{ name: string; path: string; isGitRepo?: boolean; hidden?: boolean }>;
      }> = {
        "/": {
          parent: null,
          entries: [
            { name: "Users", path: "/Users" },
            { name: "projects", path: "/projects" },
          ],
        },
        "/Users": {
          parent: "/",
          entries: [{ name: "dev", path: "/Users/dev" }],
        },
        "/Users/dev": {
          parent: "/Users",
          entries: [
            { name: ".config", path: "/Users/dev/.config", hidden: true },
            { name: "Desktop", path: "/Users/dev/Desktop" },
            { name: "work", path: "/Users/dev/work" },
          ],
        },
        "/Users/dev/Desktop": {
          parent: "/Users/dev",
          entries: [],
        },
        "/Users/dev/work": {
          parent: "/Users/dev",
          entries: [
            { name: "alpha", path: "/Users/dev/work/alpha", isGitRepo: true },
            { name: "forgev3_fe", path: "/Users/dev/work/forgev3_fe", isGitRepo: true },
            { name: "notes", path: "/Users/dev/work/notes" },
          ],
        },
        "/Users/dev/work/forgev3_fe": {
          parent: "/Users/dev/work",
          entries: [{ name: "src", path: "/Users/dev/work/forgev3_fe/src" }],
        },
        "/projects": {
          parent: "/",
          entries: [{ name: "empty", path: "/projects/empty" }],
        },
      };
      const node = tree[requestedPath];
      if (!node) return Response.json({ code: "DIRECTORY_NOT_FOUND" }, { status: 404 });
      return Response.json({
        path: requestedPath,
        parent: node.parent,
        home: "/Users/dev",
        separator: "/",
        roots: [
          { kind: "home", label: "dev", path: "/Users/dev" },
          { kind: "desktop", label: "Desktop", path: "/Users/dev/Desktop" },
          { kind: "root", label: "/", path: "/" },
        ],
        entries: node.entries
          .filter(entry => showHidden || !entry.hidden)
          .map(entry => ({ name: entry.name, path: entry.path, ...(entry.isGitRepo ? { isGitRepo: true } : {}) })),
        truncated: false,
      });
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
      const defaultPermission = providerCatalog.defaultPermissionMode ?? "ask";
      const created: SessionView = template
        ? { ...view(template.id), session: { ...template, id: crypto.randomUUID(), title: "" }, state: { ...view(template.id).state, messages: [] } }
        : { instanceId: "test-server", sequence: 1, modelId: "offline-model",
          session: { id: crypto.randomUUID(), projectId: "default-project", workspaceRoot: "/home/test/.alphacode/workspace", title: "", updatedAt: "2026-11-14T01:00:00.000Z", status: "ready" },
          state: { busy: false, canSend: true, closing: false, settingsSaving: false, phase: "idle", permissionMode: defaultPermission, status: "Ready", messages: [] } };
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
    const action = /^\/api\/sessions\/([^/]+)\/(requests|cancel|approval|permission|interaction-mode|model|reasoning|fork|rewind|queue)$/.exec(path);
    if (action?.[1]) {
      const current = view(action[1]);
      const body = JSON.parse(String(init.body));
      if (action[2] === "interaction-mode") {
        if (current.state.closing || current.state.settingsSaving || (!current.state.canSend && !current.state.busy)) return Response.json({ code: "SESSION_BUSY" }, { status: 409 });
        if (current.state.busy) {
          const nextPending = { ...current.state.pendingSettings };
          if (body.mode === (current.state.interactionMode ?? "default")) delete nextPending.interactionMode;
          else nextPending.interactionMode = body.mode;
          current.state = { ...current.state, pendingSettings: Object.keys(nextPending).length ? nextPending : undefined };
        } else {
          current.state = { ...current.state, interactionMode: body.mode };
        }
        publish(current.session.id);
        return Response.json(current);
      }
      if (action[2] === "fork") {
        if (current.state.busy || current.state.settingsSaving) return Response.json({ code: "SESSION_BUSY" }, { status: 409 });
        let messages = [...current.state.messages];
        if (typeof body.upToUserMessageId === "string" && body.upToUserMessageId) {
          const idx = messages.findIndex(m => m.role === "user" && (m.id === body.upToUserMessageId || m.sourceId === body.upToUserMessageId));
          if (idx >= 0) {
            const nextUser = messages.findIndex((m, i) => i > idx && m.role === "user");
            if (nextUser >= 0) messages = messages.slice(0, nextUser);
          }
        } else if (typeof body.turnCount === "number") {
          let seenUsers = 0;
          const cutoff = messages.findIndex(m => {
            if (m.role !== "user") return false;
            seenUsers++;
            return seenUsers > body.turnCount;
          });
          if (cutoff >= 0) messages = messages.slice(0, cutoff);
        }
        const newId = crypto.randomUUID();
        const forked: SessionView = {
          ...current,
          sequence: 1,
          session: {
            ...current.session,
            id: newId,
            title: body.title || `${current.session.title || "New session"} (fork)`,
            updatedAt: new Date().toISOString(),
          },
          state: { ...current.state, messages },
        };
        infos.unshift(forked.session);
        views.set(newId, forked);
        return Response.json(forked, { status: 201 });
      }
      if (action[2] === "rewind") {
        if (current.state.busy || current.state.settingsSaving) return Response.json({ code: "SESSION_BUSY" }, { status: 409 });
        const messages = [...current.state.messages];
        let cutIdx = -1;
        if (typeof body.beforeUserMessageId === "string" && body.beforeUserMessageId) {
          cutIdx = messages.findIndex(m => m.role === "user" && (m.id === body.beforeUserMessageId || m.sourceId === body.beforeUserMessageId));
        }
        if (cutIdx < 0 && typeof body.turnIndex === "number") {
          let userCount = 0;
          cutIdx = messages.findIndex(m => {
            if (m.role !== "user") return false;
            if (userCount === body.turnIndex) return true;
            userCount++;
            return false;
          });
        }
        if (cutIdx < 0) return Response.json({ code: "MESSAGE_NOT_FOUND" }, { status: 404 });
        const rewoundPrompt = messages[cutIdx]?.text ?? "";
        current.state = { ...current.state, messages: messages.slice(0, cutIdx) };
        publish(current.session.id);
        return Response.json({ view: current, rewoundPrompt });
      }
      if (action[2] === "model") {
        if (current.state.closing || current.state.settingsSaving || (!current.state.canSend && !current.state.busy)) return Response.json({ code: "SESSION_BUSY" }, { status: 409 });
        const nextModelId = String(body.modelId);
        const trimmed = body.providerId !== undefined ? String(body.providerId).trim() : undefined;
        const normalizedProvider = trimmed === undefined ? (current.state.providerId ?? "") : (trimmed === "default" ? "" : trimmed);
        if (current.state.busy) {
          const nextPending = { ...current.state.pendingSettings };
          if (nextModelId === current.modelId && normalizedProvider === (current.state.providerId ?? "")) {
            delete nextPending.modelId;
            delete nextPending.providerId;
          } else {
            nextPending.modelId = nextModelId;
            nextPending.providerId = normalizedProvider;
          }
          current.state = { ...current.state, pendingSettings: Object.keys(nextPending).length ? nextPending : undefined };
        } else {
          current.modelId = nextModelId;
          if (body.providerId !== undefined) {
            current.state = { ...current.state, providerId: trimmed && trimmed !== "default" ? trimmed : undefined };
          }
        }
        publish(current.session.id);
        return Response.json(current);
      }
      if (action[2] === "reasoning") {
        if (current.state.closing || current.state.settingsSaving || (!current.state.canSend && !current.state.busy)) return Response.json({ code: "SESSION_BUSY" }, { status: 409 });
        if (current.state.busy) {
          const nextPending = { ...current.state.pendingSettings };
          if (body.effort === (current.state.reasoningEffort ?? "off")) delete nextPending.reasoningEffort;
          else nextPending.reasoningEffort = body.effort;
          current.state = { ...current.state, pendingSettings: Object.keys(nextPending).length ? nextPending : undefined };
        } else {
          current.state = { ...current.state, reasoningEffort: body.effort };
        }
        publish(current.session.id);
        return Response.json(current);
      }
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
        if (current.state.closing || current.state.settingsSaving || current.state.approval || (!current.state.canSend && !current.state.busy)) return Response.json({ code: "SESSION_BUSY" }, { status: 409 });
        const resetToGlobal = body.mode === "global";
        const targetMode = resetToGlobal ? (providerCatalog.defaultPermissionMode ?? "ask") : body.mode;
        const targetSource = resetToGlobal ? "global" as const : "local" as const;
        if (current.state.busy) {
          const nextPending = { ...current.state.pendingSettings };
          if (targetMode === current.state.permissionMode && targetSource === (current.state.permissionModeSource ?? "global")) delete nextPending.permissionMode;
          else nextPending.permissionMode = targetMode;
          current.state = { ...current.state, pendingSettings: Object.keys(nextPending).length ? nextPending : undefined };
        } else {
          current.state = { ...current.state, permissionMode: targetMode, permissionModeSource: targetSource };
        }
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
