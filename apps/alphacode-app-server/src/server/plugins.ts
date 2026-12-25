import { realpath } from "node:fs/promises";
import type { JsonObject } from "@alpha/adk/core";
import { KERNEL_SINGLETON_SLOTS, type KernelSingletonSlot } from "@alpha/plugin-sdk";
import {
  addPlugin,
  computeProjectPluginsDigest,
  discoverInstalledPlugins,
  removePlugin,
  resolvePluginAlias,
  resolvePluginPlan,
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
import { OFFICIAL_BUILTIN_MANIFESTS } from "../runtime/plugins";
import { isProjectTrusted } from "../runtime/skills";
import { fail, jsonBody, requiredString } from "./security";

export interface PluginRouteOptions {
  readonly configs: ReadonlyMap<string, AppConfig>;
  readonly configDirectory?: string;
  readonly onChanged?: (scope?: string) => void;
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
      settings: {
        disabled: settings.disabled,
        slots: settings.slots,
      },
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

  return async function handlePluginRoute(request: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    const method = request.method;

    // GET /api/plugins
    if (path === "/api/plugins" && method === "GET") {
      const projectId = url.searchParams.get("projectId") ?? undefined;
      const profile = url.searchParams.get("profile") ?? undefined;
      const projectRoot = projectId ? options.configs.get(projectId)?.workspaceRoot : undefined;
      return Response.json(await buildCatalog(projectRoot, profile));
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
