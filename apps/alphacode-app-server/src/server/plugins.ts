import { realpath } from "node:fs/promises";
import type { JsonObject } from "@alpha/adk/core";
import {
  isMcpOAuthError,
  loadMcpConfig,
  loadSkills,
  testMcpServer,
  type McpHttpServerConfig,
  type McpServerConfig,
  type McpServerRuntimeStatus,
} from "@alpha/coding-agent";
import { KERNEL_SINGLETON_SLOTS, type KernelSingletonSlot, type PluginAuthMetadata, type PluginManifest } from "@alpha/plugin-sdk";
import {
  addPlugin,
  computeProjectPluginsDigest,
  discoverInstalledPlugins,
  removePlugin,
  resolvePluginAlias,
  resolvePluginPlan,
  resolveSafePluginPath,
  type PluginCandidate,
} from "@alpha/plugin-host";
import type { AppConfig } from "../config";
import {
  defaultPluginsSettings,
  defaultSkillsSettings,
  globalConfigDirectory,
  readGlobalDefaults,
  updatePluginsSettings,
  updateSkillsSettings,
} from "../global-config";
import {
  applyStoredSecretsToMcpServer,
  createMcpOAuthProvider,
  deleteMcpOAuthByPlugin,
  getMcpOAuthRecord,
  getMcpServerSecrets,
  setMcpServerSecrets,
  type McpOAuthFlowManager,
} from "../runtime/mcp-auth";
import { sanitizeMcpServerForView, type SanitizedMcpServerView } from "../runtime/mcp";
import { OFFICIAL_BUILTIN_MANIFESTS } from "../runtime/plugins";
import { isProjectTrusted } from "../runtime/skills";
import {
  CURATED_PLUGIN_MARKETPLACE,
  findCuratedPlugin,
  installCodexBundleFromUrl,
  installCuratedMarketplacePlugin,
  type CuratedPluginSpec,
  type MarketplaceCategory,
} from "./plugin-marketplace";
import { fail, jsonBody, requiredString } from "./security";

export interface PluginRouteOptions {
  readonly configs: ReadonlyMap<string, AppConfig>;
  readonly configDirectory?: string;
  readonly onChanged?: (scope?: string) => void;
  readonly oauthFlows?: McpOAuthFlowManager;
  readonly origin?: () => string;
  readonly fetchImpl?: typeof fetch;
}

export type PluginConnectionState = "not_installed" | "disabled" | "auth_required" | "ready" | "connected";

export interface MarketplacePluginSummary {
  readonly id: string;
  readonly version: string;
  readonly displayName: string;
  readonly developerName: string;
  readonly category: MarketplaceCategory | "extension";
  readonly iconKey?: CuratedPluginSpec["iconKey"];
  readonly brandColor?: string;
  readonly tagline: string;
  readonly taglineZh: string;
  readonly curated: boolean;
  readonly installed: boolean;
  readonly enabled: boolean;
  readonly source: "curated" | "builtin" | "user" | "profile" | "project" | "ephemeral";
  readonly format?: "alphacode" | "codex";
  readonly authKind: "none" | "oauth" | "credential";
  readonly connectionState: PluginConnectionState;
  readonly hasOAuthToken: boolean;
  readonly hasStoredSecrets: boolean;
  readonly mcpCount: number;
  readonly skillCount: number;
  readonly capabilities: readonly string[];
}

export interface PluginDetailSkillView {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly descriptionZh?: string;
}

export interface PluginDetailView extends MarketplacePluginSummary {
  readonly longDescription: string;
  readonly longDescriptionZh: string;
  readonly websiteUrl?: string;
  readonly privacyPolicyUrl?: string;
  readonly termsOfServiceUrl?: string;
  readonly defaultPrompts: readonly string[];
  readonly defaultPromptsZh: readonly string[];
  readonly auth?: PluginAuthMetadata;
  readonly mcpServers: readonly (SanitizedMcpServerView & {
    readonly displayName?: string;
    readonly description?: string;
    readonly descriptionZh?: string;
  })[];
  readonly skills: readonly PluginDetailSkillView[];
  readonly slot?: string;
  readonly reason?: string;
}

const VALID_SLOTS = new Set<string>(KERNEL_SINGLETON_SLOTS);

export function createPluginRoutes(options: PluginRouteOptions) {
  const configDir = () => options.configDirectory ?? globalConfigDirectory();

  async function buildCatalog(projectRoot?: string, profile?: string) {
    const dir = configDir();
    const defaults = await readGlobalDefaults(dir).catch(() => undefined);
    const settings = defaults?.plugins ?? defaultPluginsSettings;
    const skillsSettings = defaults?.skills ?? defaultSkillsSettings;

    let projectTrusted = false;
    let projectDigest: string | undefined;
    let projectDigestError: { code: string; message: string } | undefined;
    let canonicalProject: string | undefined;

    if (projectRoot) {
      canonicalProject = await realpath(projectRoot).catch(() => projectRoot);
      projectTrusted = await isProjectTrusted(skillsSettings, canonicalProject);
      const digestInfo = await computeProjectPluginsDigest(canonicalProject);
      projectDigest = digestInfo.digest;
      projectDigestError = digestInfo.error;
    }

    const expectedDigest = canonicalProject ? settings.trustedProjectDigests[canonicalProject] : undefined;
    const projectCanLoad = projectTrusted && Boolean(projectDigest) && expectedDigest === projectDigest;

    const discovered = await discoverInstalledPlugins({
      homeDir: dir,
      profile,
      projectRoot: canonicalProject,
      projectTrusted: projectCanLoad,
    });

    const builtinCandidates: PluginCandidate[] = OFFICIAL_BUILTIN_MANIFESTS.map(manifest => ({
      source: "builtin",
      manifest,
    }));

    const plan = resolvePluginPlan([...builtinCandidates, ...discovered.entries], {
      disabledIds: settings.disabled,
      slots: settings.slots,
      projectTrust: {
        projectTrusted,
        expectedDigest,
        currentDigest: projectDigest,
      },
    });

    return {
      discovered,
      plan,
      settings,
      plugins: plan.records.map(r => ({
        id: r.candidate.manifest.id,
        version: r.candidate.manifest.version,
        source: r.candidate.source,
        displayName: r.candidate.manifest.displayName,
        description: r.candidate.manifest.description,
        capabilities: r.candidate.manifest.capabilities,
        slot: r.candidate.manifest.slot,
        activeSlotOwner: r.activeSlotOwner,
        provides: r.candidate.manifest.provides,
        requires: r.candidate.manifest.requires,
        optionalServices: r.candidate.manifest.optionalServices,
        status: r.status,
        reason: r.reason,
      })),
      slotOwners: plan.slotOwners,
      diagnostics: [
        ...(projectDigestError ? [{ code: projectDigestError.code, severity: "error", message: projectDigestError.message }] : []),
        ...discovered.diagnostics,
        ...plan.diagnostics,
      ],
      ...(canonicalProject ? {
        projectTrust: {
          projectRoot: canonicalProject,
          projectTrusted,
          digest: projectDigest,
          approvedDigest: expectedDigest,
          trusted: projectCanLoad,
        },
      } : {}),
    };
  }

  async function resolvePluginMcpServers(
    dir: string,
    manifest: PluginManifest,
    rootDir?: string,
  ): Promise<readonly McpServerConfig[]> {
    if (!rootDir || !manifest.contributes.mcp) return [];
    try {
      const mcpPath = await resolveSafePluginPath(rootDir, manifest.contributes.mcp, manifest.id);
      const loaded = await loadMcpConfig({
        pluginConfigPaths: [{ pluginId: manifest.id, path: mcpPath, trusted: true }],
      });
      return await Promise.all(loaded.servers.map(s => applyStoredSecretsToMcpServer(dir, s)));
    } catch {
      return [];
    }
  }

  async function resolvePluginSkills(
    manifest: PluginManifest,
    rootDir?: string,
  ): Promise<readonly PluginDetailSkillView[]> {
    if (!rootDir || !manifest.contributes.skills?.length) return [];
    const roots = [];
    for (const rel of manifest.contributes.skills) {
      try {
        const resolved = await resolveSafePluginPath(rootDir, rel, manifest.id);
        roots.push({ path: resolved, source: "user" as const, trusted: true });
      } catch {
        // Ignore broken paths already surfaced in diagnostics.
      }
    }
    if (roots.length === 0) return [];
    const loaded = await loadSkills({ roots });
    return loaded.skills.map(skill => ({
      name: skill.name,
      title: skill.name,
      description: skill.description,
    }));
  }

  async function evaluateAuthState(
    dir: string,
    installed: boolean,
    enabled: boolean,
    auth: PluginAuthMetadata | undefined,
    servers: readonly McpServerConfig[],
    curated?: CuratedPluginSpec,
  ): Promise<{
    readonly connectionState: PluginConnectionState;
    readonly hasOAuthToken: boolean;
    readonly hasStoredSecrets: boolean;
  }> {
    let hasOAuthToken = false;
    let hasStoredSecrets = false;

    const httpUrls: string[] = [];
    for (const s of servers) {
      if (s.transport === "http") httpUrls.push(s.url);
      const sec = await getMcpServerSecrets(dir, s.name, s.pluginId);
      if (sec && (Object.keys(sec.headers ?? {}).length > 0 || Object.keys(sec.env ?? {}).length > 0)) {
        hasStoredSecrets = true;
      }
    }
    if (httpUrls.length === 0 && curated?.mcpServer.transport === "http" && curated.mcpServer.url) {
      httpUrls.push(curated.mcpServer.url);
    }
    for (const u of httpUrls) {
      if (await getMcpOAuthRecord(dir, u)) {
        hasOAuthToken = true;
        break;
      }
    }

    if (!installed) {
      return { connectionState: "not_installed", hasOAuthToken, hasStoredSecrets };
    }
    if (!enabled) {
      return { connectionState: "disabled", hasOAuthToken, hasStoredSecrets };
    }
    if (auth?.kind === "oauth") {
      if (hasOAuthToken || hasStoredSecrets) {
        return { connectionState: "connected", hasOAuthToken, hasStoredSecrets };
      }
      return { connectionState: "auth_required", hasOAuthToken, hasStoredSecrets };
    }
    if (auth?.kind === "credential") {
      const anyRequired = auth.credentialFields?.some(f => f.required) ?? false;
      if (anyRequired && !hasStoredSecrets) {
        return { connectionState: "auth_required", hasOAuthToken, hasStoredSecrets };
      }
      return { connectionState: hasStoredSecrets ? "connected" : "ready", hasOAuthToken, hasStoredSecrets };
    }
    return { connectionState: "ready", hasOAuthToken, hasStoredSecrets };
  }

  async function buildMarketplaceView(projectRoot?: string, profile?: string) {
    const dir = configDir();
    const catalog = await buildCatalog(projectRoot, profile);
    const entryById = new Map(catalog.discovered.entries.map(e => [e.manifest.id, e]));
    const planById = new Map(catalog.plan.records.map(r => [r.candidate.manifest.id, r]));
    const disabledSet = new Set(catalog.settings.disabled);

    const items: MarketplacePluginSummary[] = [];
    const seenIds = new Set<string>();

    // 1. Curated marketplace plugins (always visible so users can browse & one-click install)
    for (const spec of CURATED_PLUGIN_MARKETPLACE) {
      seenIds.add(spec.id);
      const installedEntry = entryById.get(spec.id);
      const installed = Boolean(installedEntry);
      const enabled = installed && !disabledSet.has(spec.id);
      const servers = installedEntry
        ? await resolvePluginMcpServers(dir, installedEntry.manifest, installedEntry.rootDir)
        : [];
      const authState = await evaluateAuthState(dir, installed, enabled, spec.auth, servers, spec);
      items.push({
        id: spec.id,
        version: installedEntry?.manifest.version ?? spec.version,
        displayName: spec.displayName,
        developerName: spec.developerName,
        category: spec.category,
        iconKey: spec.iconKey,
        brandColor: spec.brandColor,
        tagline: spec.tagline,
        taglineZh: spec.taglineZh,
        curated: true,
        installed,
        enabled,
        source: installedEntry?.source ?? "curated",
        format: installedEntry?.manifest.format ?? "codex",
        authKind: spec.auth.kind,
        connectionState: authState.connectionState,
        hasOAuthToken: authState.hasOAuthToken,
        hasStoredSecrets: authState.hasStoredSecrets,
        mcpCount: 1,
        skillCount: spec.skills.length,
        capabilities: ["mcp", "skills"],
      });
    }

    // 2. Non-curated installed user / profile / project plugins (Codex bundles, npm, local .ts)
    for (const entry of catalog.discovered.entries) {
      const id = entry.manifest.id;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const enabled = !disabledSet.has(id);
      const servers = await resolvePluginMcpServers(dir, entry.manifest, entry.rootDir);
      const skills = await resolvePluginSkills(entry.manifest, entry.rootDir);
      const authState = await evaluateAuthState(dir, true, enabled, entry.manifest.auth, servers);
      const rawCategory = entry.manifest.interface?.category?.toLowerCase();
      const category: MarketplaceCategory | "extension" = rawCategory === "creativity"
        ? "creativity"
        : rawCategory === "productivity"
          ? "productivity"
          : rawCategory === "developer" || rawCategory === "developer tools"
            ? "developer"
            : "extension";
      const tagline = entry.manifest.interface?.shortDescription ?? entry.manifest.description ?? "";
      items.push({
        id,
        version: entry.manifest.version,
        displayName: entry.manifest.displayName ?? entry.manifest.interface?.displayName ?? id,
        developerName: entry.manifest.interface?.developerName ?? (entry.source === "project" ? "Project" : "Community"),
        category,
        ...(entry.manifest.interface?.brandColor ? { brandColor: entry.manifest.interface.brandColor } : {}),
        tagline,
        taglineZh: tagline,
        curated: false,
        installed: true,
        enabled,
        source: entry.source,
        format: entry.manifest.format,
        authKind: entry.manifest.auth?.kind ?? "none",
        connectionState: authState.connectionState,
        hasOAuthToken: authState.hasOAuthToken,
        hasStoredSecrets: authState.hasStoredSecrets,
        mcpCount: servers.length,
        skillCount: skills.length,
        capabilities: entry.manifest.capabilities,
      });
    }

    // 3. Builtin kernel/runtime plugins summary (kept separate so users can also inspect advanced runtime plugins)
    const builtins = catalog.plugins
      .filter(p => p.source === "builtin")
      .map(p => ({
        ...p,
        enabled: !disabledSet.has(p.id),
      }));

    return {
      items,
      builtins,
      slotOwners: catalog.slotOwners,
      diagnostics: catalog.diagnostics,
      ...(catalog.projectTrust ? { projectTrust: catalog.projectTrust } : {}),
      installedCount: items.filter(i => i.installed).length,
      connectedCount: items.filter(i => i.connectionState === "connected" || i.connectionState === "ready").length,
      hasCustomEntries: catalog.plan.records.some(r => r.candidate.source !== "builtin") || planById.size > 0,
    };
  }

  async function buildPluginDetail(pluginId: string, projectRoot?: string, profile?: string): Promise<PluginDetailView | undefined> {
    const dir = configDir();
    const catalog = await buildCatalog(projectRoot, profile);
    const entryById = new Map(catalog.discovered.entries.map(e => [e.manifest.id, e]));
    const planById = new Map(catalog.plan.records.map(r => [r.candidate.manifest.id, r]));
    const disabledSet = new Set(catalog.settings.disabled);

    const curated = findCuratedPlugin(pluginId);
    const installedEntry = entryById.get(curated?.id ?? pluginId);
    const planRecord = planById.get(curated?.id ?? pluginId);

    if (!curated && !installedEntry && !planRecord) {
      return undefined;
    }

    if (curated) {
      const installed = Boolean(installedEntry);
      const enabled = installed && !disabledSet.has(curated.id);
      const servers = installedEntry
        ? await resolvePluginMcpServers(dir, installedEntry.manifest, installedEntry.rootDir)
        : [];
      const authState = await evaluateAuthState(dir, installed, enabled, curated.auth, servers, curated);

      const mcpViews = servers.length > 0
        ? await Promise.all(servers.map(async s => {
            const oauthRec = s.transport === "http" ? await getMcpOAuthRecord(dir, s.url) : undefined;
            const sec = await getMcpServerSecrets(dir, s.name, s.pluginId);
            const hasSec = Boolean(sec && (Object.keys(sec.headers ?? {}).length > 0 || Object.keys(sec.env ?? {}).length > 0));
            return {
              ...sanitizeMcpServerForView(s, true, { hasOAuthToken: Boolean(oauthRec), hasStoredSecrets: hasSec }),
              displayName: curated.mcpServer.displayName,
              description: curated.mcpServer.description,
              descriptionZh: curated.mcpServer.descriptionZh,
            };
          }))
        : [{
            name: curated.mcpServer.name,
            transport: curated.mcpServer.transport,
            scope: "plugin" as const,
            sourcePath: `marketplace:${curated.id}`,
            pluginId: curated.id,
            disabled: !enabled,
            trusted: true,
            ...(authState.hasOAuthToken ? { hasOAuthToken: true } : {}),
            ...(authState.hasStoredSecrets ? { hasStoredSecrets: true } : {}),
            ...(curated.mcpServer.url ? { url: curated.mcpServer.url } : {}),
            ...(curated.mcpServer.command ? { command: curated.mcpServer.command, args: curated.mcpServer.args ?? [] } : {}),
            displayName: curated.mcpServer.displayName,
            description: curated.mcpServer.description,
            descriptionZh: curated.mcpServer.descriptionZh,
          }];

      return {
        id: curated.id,
        version: installedEntry?.manifest.version ?? curated.version,
        displayName: curated.displayName,
        developerName: curated.developerName,
        category: curated.category,
        iconKey: curated.iconKey,
        brandColor: curated.brandColor,
        tagline: curated.tagline,
        taglineZh: curated.taglineZh,
        longDescription: curated.longDescription,
        longDescriptionZh: curated.longDescriptionZh,
        websiteUrl: curated.websiteUrl,
        ...(curated.privacyPolicyUrl ? { privacyPolicyUrl: curated.privacyPolicyUrl } : {}),
        ...(curated.termsOfServiceUrl ? { termsOfServiceUrl: curated.termsOfServiceUrl } : {}),
        defaultPrompts: curated.defaultPrompts,
        defaultPromptsZh: curated.defaultPromptsZh,
        auth: curated.auth,
        curated: true,
        installed,
        enabled,
        source: installedEntry?.source ?? "curated",
        format: installedEntry?.manifest.format ?? "codex",
        authKind: curated.auth.kind,
        connectionState: authState.connectionState,
        hasOAuthToken: authState.hasOAuthToken,
        hasStoredSecrets: authState.hasStoredSecrets,
        mcpCount: mcpViews.length,
        skillCount: curated.skills.length,
        capabilities: ["mcp", "skills"],
        mcpServers: mcpViews,
        skills: curated.skills.map(s => ({
          name: s.name,
          title: s.title,
          description: s.description,
          descriptionZh: s.descriptionZh,
        })),
        ...(planRecord?.reason ? { reason: planRecord.reason } : {}),
      };
    }

    const manifest = installedEntry?.manifest ?? planRecord?.candidate.manifest;
    const source = installedEntry?.source ?? planRecord?.candidate.source;
    if (!manifest || !source) return undefined;
    const enabled = !disabledSet.has(manifest.id);
    const servers = installedEntry
      ? await resolvePluginMcpServers(dir, manifest, installedEntry.rootDir)
      : [];
    const skills = installedEntry
      ? await resolvePluginSkills(manifest, installedEntry.rootDir)
      : [];
    const authState = await evaluateAuthState(dir, true, enabled, manifest.auth, servers);
    const mcpViews = await Promise.all(servers.map(async s => {
      const oauthRec = s.transport === "http" ? await getMcpOAuthRecord(dir, s.url) : undefined;
      const sec = await getMcpServerSecrets(dir, s.name, s.pluginId);
      const hasSec = Boolean(sec && (Object.keys(sec.headers ?? {}).length > 0 || Object.keys(sec.env ?? {}).length > 0));
      return sanitizeMcpServerForView(s, true, { hasOAuthToken: Boolean(oauthRec), hasStoredSecrets: hasSec });
    }));
    const ui = manifest.interface;
    const tagline = ui?.shortDescription ?? manifest.description ?? "";
    const longDescription = ui?.longDescription ?? manifest.description ?? "";
    const prompts = ui?.defaultPrompts ?? [];

    return {
      id: manifest.id,
      version: manifest.version,
      displayName: manifest.displayName ?? ui?.displayName ?? manifest.id,
      developerName: ui?.developerName ?? (source === "builtin" ? "AlphaCode" : "Community"),
      category: "extension",
      ...(ui?.brandColor ? { brandColor: ui.brandColor } : {}),
      tagline,
      taglineZh: tagline,
      longDescription,
      longDescriptionZh: longDescription,
      ...(ui?.websiteUrl ? { websiteUrl: ui.websiteUrl } : {}),
      ...(ui?.privacyPolicyUrl ? { privacyPolicyUrl: ui.privacyPolicyUrl } : {}),
      ...(ui?.termsOfServiceUrl ? { termsOfServiceUrl: ui.termsOfServiceUrl } : {}),
      defaultPrompts: prompts,
      defaultPromptsZh: prompts,
      ...(manifest.auth ? { auth: manifest.auth } : {}),
      curated: false,
      installed: true,
      enabled,
      source,
      format: manifest.format,
      authKind: manifest.auth?.kind ?? "none",
      connectionState: authState.connectionState,
      hasOAuthToken: authState.hasOAuthToken,
      hasStoredSecrets: authState.hasStoredSecrets,
      mcpCount: mcpViews.length,
      skillCount: skills.length,
      capabilities: manifest.capabilities,
      mcpServers: mcpViews,
      skills,
      ...(manifest.slot ? { slot: manifest.slot } : {}),
      ...(planRecord?.reason ? { reason: planRecord.reason } : {}),
    };
  }

  async function resolveHttpMcpTargetForPlugin(
    dir: string,
    pluginId: string,
    requestedServerName?: string,
  ): Promise<{ readonly server: McpHttpServerConfig; readonly pluginId: string }> {
    const catalog = await buildCatalog();
    const entry = catalog.discovered.entries.find(e => e.manifest.id === pluginId);
    if (entry) {
      const servers = await resolvePluginMcpServers(dir, entry.manifest, entry.rootDir);
      const target = requestedServerName
        ? servers.find(s => s.name === requestedServerName && s.transport === "http")
        : servers.find(s => s.transport === "http");
      if (target && target.transport === "http") {
        return { server: target, pluginId: entry.manifest.id };
      }
    }
    const curated = findCuratedPlugin(pluginId);
    if (curated && curated.mcpServer.transport === "http" && curated.mcpServer.url) {
      return {
        pluginId: curated.id,
        server: Object.freeze({
          name: curated.mcpServer.name,
          transport: "http",
          scope: "plugin",
          sourcePath: `marketplace:${curated.id}`,
          pluginId: curated.id,
          url: curated.mcpServer.url,
          headerKeys: Object.freeze([]),
        }),
      };
    }
    return fail(400, "PLUGIN_NO_HTTP_MCP");
  }

  return async function handlePluginRoute(request: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    const method = request.method;

    // GET /api/plugins/marketplace
    if (path === "/api/plugins/marketplace" && method === "GET") {
      const projectId = url.searchParams.get("projectId") ?? undefined;
      const profile = url.searchParams.get("profile") ?? undefined;
      const projectRoot = projectId ? options.configs.get(projectId)?.workspaceRoot : undefined;
      return Response.json(await buildMarketplaceView(projectRoot, profile));
    }

    // GET /api/plugins/detail/:id
    if (path.startsWith("/api/plugins/detail/") && method === "GET") {
      const rawId = decodeURIComponent(path.slice("/api/plugins/detail/".length));
      if (!rawId) fail(400, "PLUGIN_INVALID_ID");
      const projectId = url.searchParams.get("projectId") ?? undefined;
      const profile = url.searchParams.get("profile") ?? undefined;
      const projectRoot = projectId ? options.configs.get(projectId)?.workspaceRoot : undefined;
      const detail = await buildPluginDetail(rawId, projectRoot, profile);
      if (!detail) fail(404, "PLUGIN_NOT_FOUND");
      return Response.json(detail);
    }

    // POST /api/plugins/install (unified curated marketplace / Codex GitHub URL / npm / local)
    if (path === "/api/plugins/install" && method === "POST") {
      const body = await jsonBody(request);
      const profile = typeof body.profile === "string" && body.profile.trim() ? body.profile.trim() : undefined;
      const marketplaceId = typeof body.marketplaceId === "string" && body.marketplaceId.trim()
        ? body.marketplaceId.trim()
        : undefined;
      const bundleUrl = typeof body.url === "string" && body.url.trim()
        ? body.url.trim()
        : undefined;
      const source = typeof body.source === "string" && body.source.trim()
        ? body.source.trim()
        : undefined;

      let added;
      if (marketplaceId) {
        added = await installCuratedMarketplacePlugin({
          homeDir: configDir(),
          pluginId: marketplaceId,
          profile,
        });
      } else if (bundleUrl) {
        added = await installCodexBundleFromUrl({
          homeDir: configDir(),
          url: bundleUrl,
          profile,
          signal: request.signal,
        });
      } else if (source) {
        added = await addPlugin({
          homeDir: configDir(),
          source,
          profile,
          allowScripts: body.allowScripts === true,
        });
      } else {
        return fail(400, "PLUGIN_INSTALL_SOURCE_REQUIRED");
      }

      // Ensure newly installed plugin is not stuck in disabled list.
      const dir = configDir();
      const defaults = await readGlobalDefaults(dir).catch(() => undefined);
      const current = defaults?.plugins ?? defaultPluginsSettings;
      if (current.disabled.includes(added.manifest.id)) {
        await updatePluginsSettings(dir, {
          disabled: current.disabled.filter(id => id !== added.manifest.id),
        });
      }

      options.onChanged?.("plugins");
      const detail = await buildPluginDetail(added.manifest.id, undefined, profile);
      const nextAction = detail?.connectionState === "auth_required"
        ? (detail.authKind === "oauth" ? "oauth" : "credentials")
        : "ready";

      return Response.json({
        ok: true,
        plugin: added.entry,
        manifest: added.manifest,
        detail,
        nextAction,
        requiresNewSession: true,
      }, { status: 201 });
    }

    // Plugin action routes: /api/plugins/actions/:id/<action>
    const actionMatch = /^\/api\/plugins\/actions\/([^/]+)\/(oauth\/start|oauth\/disconnect|credentials|test)$/.exec(path);
    if (actionMatch?.[1] && actionMatch[2]) {
      if (method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const pluginId = decodeURIComponent(actionMatch[1]);
      const action = actionMatch[2];
      const dir = configDir();

      if (action === "oauth/start") {
        if (!options.oauthFlows || !options.origin) {
          return fail(501, "OAUTH_UNAVAILABLE");
        }
        const body = await jsonBody(request).catch(() => ({} as Record<string, unknown>));
        const requestedServer = typeof body.serverName === "string" && body.serverName.trim()
          ? body.serverName.trim()
          : undefined;
        const target = await resolveHttpMcpTargetForPlugin(dir, pluginId, requestedServer);
        const redirectUri = `${options.origin()}/api/mcp/oauth/callback`;
        try {
          const started = await options.oauthFlows.startFlow({
            configDirectory: dir,
            mcpUrl: target.server.url,
            serverName: target.server.name,
            pluginId: target.pluginId,
            redirectUri,
            fetchImpl: options.fetchImpl,
            signal: request.signal,
          });
          return Response.json({ ok: true, ...started });
        } catch (error) {
          return Response.json(
            {
              ok: false,
              code: isMcpOAuthError(error) ? error.code : "OAUTH_START_FAILED",
              message: error instanceof Error ? error.message : "Unable to start OAuth.",
            },
            { status: 502 },
          );
        }
      }

      if (action === "oauth/disconnect") {
        await deleteMcpOAuthByPlugin(dir, pluginId);
        options.onChanged?.("plugins");
        const detail = await buildPluginDetail(pluginId);
        return Response.json({ ok: true, detail });
      }

      if (action === "credentials") {
        const body = await jsonBody(request);
        const values = body.values && typeof body.values === "object" && !Array.isArray(body.values)
          ? (body.values as Record<string, unknown>)
          : {};
        const curated = findCuratedPlugin(pluginId);
        const catalog = await buildCatalog();
        const entry = catalog.discovered.entries.find(e => e.manifest.id === pluginId);
        const authMeta = curated?.auth ?? entry?.manifest.auth;
        const serverName = authMeta?.mcpServerName ?? curated?.mcpServer.name ?? pluginId;
        const headers: Record<string, string> = {};
        const env: Record<string, string> = {};

        if (authMeta?.credentialFields?.length) {
          for (const field of authMeta.credentialFields) {
            const raw = values[field.key];
            if (typeof raw !== "string" || !raw.trim()) {
              if (field.required) {
                return fail(400, "PLUGIN_CREDENTIALS_REQUIRED");
              }
              continue;
            }
            const trimmed = raw.trim();
            if (field.target === "header" && field.headerName) {
              headers[field.headerName] = `${field.headerPrefix ?? ""}${trimmed}`;
            } else if (field.target === "env" && field.envVar) {
              env[field.envVar] = trimmed;
            }
          }
        }
        await setMcpServerSecrets(dir, serverName, {
          pluginId,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
        });
        options.onChanged?.("plugins");
        const detail = await buildPluginDetail(pluginId);
        return Response.json({ ok: true, detail });
      }

      if (action === "test") {
        const catalog = await buildCatalog();
        const entry = catalog.discovered.entries.find(e => e.manifest.id === pluginId);
        const servers = entry
          ? await resolvePluginMcpServers(dir, entry.manifest, entry.rootDir)
          : [];
        if (servers.length === 0) {
          return fail(404, "PLUGIN_NO_MCP_SERVER");
        }
        const authProvider = createMcpOAuthProvider(dir, { fetchImpl: options.fetchImpl });
        const statuses: McpServerRuntimeStatus[] = await Promise.all(
          servers.map(server => testMcpServer(server, {
            authProvider,
            fetchImpl: options.fetchImpl,
            timeoutMs: Math.min(server.timeoutMs ?? 15_000, 15_000),
            signal: request.signal,
          })),
        );
        return Response.json({ ok: true, statuses });
      }
    }

    // GET /api/plugins
    if (path === "/api/plugins" && method === "GET") {
      const projectId = url.searchParams.get("projectId") ?? undefined;
      const profile = url.searchParams.get("profile") ?? undefined;
      const projectRoot = projectId ? options.configs.get(projectId)?.workspaceRoot : undefined;
      const catalog = await buildCatalog(projectRoot, profile);
      return Response.json({
        plugins: catalog.plugins,
        slotOwners: catalog.slotOwners,
        settings: {
          disabled: catalog.settings.disabled,
          slots: catalog.settings.slots,
        },
        diagnostics: catalog.diagnostics,
        ...(catalog.projectTrust ? { projectTrust: catalog.projectTrust } : {}),
      });
    }

    // POST /api/plugins/add
    if (path === "/api/plugins/add" && method === "POST") {
      const body = await jsonBody(request);
      const source = requiredString(body, "source");
      const profile = typeof body.profile === "string" && body.profile.trim() ? body.profile.trim() : undefined;
      const localProjectRoot = typeof body.projectRoot === "string" && body.projectRoot.trim() ? body.projectRoot.trim() : undefined;
      const allowScripts = body.allowScripts === true;
      const added = await addPlugin({
        homeDir: configDir(),
        source,
        profile,
        localProjectRoot,
        allowScripts,
      });
      options.onChanged?.("plugins");
      return Response.json({
        ok: true,
        plugin: added.entry,
        manifest: added.manifest,
        requiresNewSession: true,
      }, { status: 201 });
    }

    // POST /api/plugins/trust
    if (path === "/api/plugins/trust" && method === "POST") {
      const body = await jsonBody(request);
      const projectRoot = requiredString(body, "projectRoot");
      const canonical = await realpath(projectRoot).catch(() => fail(400, "PROJECT_NOT_FOUND"));
      const digestInfo = await computeProjectPluginsDigest(canonical);
      if (digestInfo.error) {
        fail(400, digestInfo.error.code);
      }
      const dir = configDir();
      const defaults = await readGlobalDefaults(dir).catch(() => undefined);
      const skills = defaults?.skills ?? defaultSkillsSettings;
      if (!skills.trustedProjects.includes(canonical)) {
        await updateSkillsSettings(dir, {
          trustedProjects: [...skills.trustedProjects, canonical],
        });
      }
      if (digestInfo.digest) {
        await updatePluginsSettings(dir, {
          trustedProjectDigests: { [canonical]: digestInfo.digest },
        });
      }
      options.onChanged?.("plugins");
      return Response.json({
        ok: true,
        projectRoot: canonical,
        digest: digestInfo.digest,
        files: digestInfo.files,
      });
    }

    // PUT /api/plugins/slots/:slot
    if (path.startsWith("/api/plugins/slots/") && method === "PUT") {
      const slot = decodeURIComponent(path.slice("/api/plugins/slots/".length));
      if (!VALID_SLOTS.has(slot)) fail(400, "PLUGIN_INVALID_SLOT");
      const body = await jsonBody(request);
      const rawId = body.pluginId;
      if (rawId !== null && rawId !== undefined && typeof rawId !== "string") {
        fail(400, "PLUGIN_INVALID_ID");
      }
      let resolvedId: string | null = null;
      if (typeof rawId === "string" && rawId.trim()) {
        const catalog = await buildCatalog();
        const resolved = resolvePluginAlias(rawId, catalog.plugins.map(p => p.id));
        resolvedId = resolved.id ?? rawId.trim();
      }
      const updated = await updatePluginsSettings(configDir(), {
        slots: { [slot as KernelSingletonSlot]: resolvedId },
      });
      options.onChanged?.("plugins");
      return Response.json({ ok: true, slots: updated.slots, requiresNewSession: true });
    }

    // PATCH or DELETE /api/plugins/:id
    if (path.startsWith("/api/plugins/")) {
      const rawId = decodeURIComponent(path.slice("/api/plugins/".length));
      if (!rawId) fail(400, "PLUGIN_INVALID_ID");
      const catalog = await buildCatalog();
      const matched = resolvePluginAlias(rawId, catalog.plugins.map(p => p.id));
      const pluginId = matched.id ?? rawId;

      if (method === "DELETE") {
        const target = catalog.plugins.find(p => p.id === pluginId);
        if (target?.source === "builtin") {
          fail(400, "PLUGIN_BUILTIN_CANNOT_REMOVE");
        }
        const profile = url.searchParams.get("profile") ?? undefined;
        const result = await removePlugin({ homeDir: configDir(), pluginId, profile });
        if (!result.removed) fail(404, "PLUGIN_NOT_FOUND");
        await deleteMcpOAuthByPlugin(configDir(), pluginId);
        options.onChanged?.("plugins");
        return Response.json({ ok: true, removed: pluginId, requiresNewSession: true });
      }

      if (method === "PATCH") {
        const body = await jsonBody(request);
        const dir = configDir();
        const defaults = await readGlobalDefaults(dir).catch(() => undefined);
        const current = defaults?.plugins ?? defaultPluginsSettings;
        let nextDisabled: readonly string[] | undefined;
        if (typeof body.enabled === "boolean") {
          nextDisabled = body.enabled
            ? current.disabled.filter(id => id !== pluginId)
            : [...new Set([...current.disabled, pluginId])];
        }
        let nextConfig: Record<string, JsonObject | null> | undefined;
        if (body.config !== undefined) {
          if (body.config !== null && (typeof body.config !== "object" || Array.isArray(body.config))) {
            fail(400, "PLUGIN_INVALID_CONFIG");
          }
          nextConfig = { [pluginId]: body.config as JsonObject | null };
        }
        const updated = await updatePluginsSettings(dir, {
          ...(nextDisabled !== undefined ? { disabled: nextDisabled } : {}),
          ...(nextConfig !== undefined ? { config: nextConfig } : {}),
        });
        options.onChanged?.("plugins");
        return Response.json({ ok: true, pluginId, settings: updated, requiresNewSession: true });
      }
    }

    return fail(404, "NOT_FOUND");
  };
}
