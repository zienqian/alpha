import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { KERNEL_SINGLETON_SLOTS, type KernelSingletonSlot } from "@alpha/plugin-sdk";
import {
  addPlugin,
  computeProjectPluginsDigest,
  discoverInstalledPlugins,
  initPluginScaffold,
  removePlugin,
  resolvePluginAlias,
  resolvePluginPlan,
  type PluginCandidate,
} from "@alpha/plugin-host";
import {
  defaultPluginsSettings,
  defaultSkillsSettings,
  globalConfigDirectory,
  readGlobalDefaults,
  updatePluginsSettings,
  updateSkillsSettings,
} from "./global-config";
import { OFFICIAL_BUILTIN_MANIFESTS } from "./runtime/plugins";
import { isProjectTrusted } from "./runtime/skills";

export interface PluginCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const VALID_SLOTS = new Set<string>(KERNEL_SINGLETON_SLOTS);

const HELP_TEXT = `Usage: alphacode plugin [--profile <name>] <command> [options]

Commands:
  add <source> [--local] [--allow-scripts]   Install a plugin from npm, git, or local path (alias: install)
  remove <id>                                Uninstall a user/profile plugin (alias: rm)
  list [--json]                              List official, installed, and project plugins
  info <id>                                  Show detailed metadata, capabilities, and service dependencies
  enable <id>                                Enable a disabled plugin
  disable <id>                               Disable a plugin (including official plugins)
  use <slot> <id|--default>                  Select the active owner of a singleton slot (${KERNEL_SINGLETON_SLOTS.join(", ")})
  trust [path]                               Inspect and trust project plugins under .alphacode/
  init <name> [dir]                          Scaffold a new AlphaCode plugin package
`;

function formatError(error: unknown): string {
  if (error instanceof Error) return `${error.message}\n`;
  return `${String(error)}\n`;
}

export async function runPluginCli(
  rawArgs: readonly string[],
  options: { readonly env?: Record<string, string | undefined>; readonly cwd?: string } = {},
): Promise<PluginCliResult> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const homeDir = globalConfigDirectory(env, cwd);

  let profile: string | undefined;
  let localFlag = false;
  let allowScripts = false;
  let jsonFlag = false;
  let defaultFlag = false;
  let helpFlag = false;
  const positional: string[] = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === undefined) continue;
    if (arg === "-h" || arg === "--help") { helpFlag = true; continue; }
    if (arg === "--local" || arg === "-l") { localFlag = true; continue; }
    if (arg === "--allow-scripts") { allowScripts = true; continue; }
    if (arg === "--json") { jsonFlag = true; continue; }
    if (arg === "--default") { defaultFlag = true; continue; }
    if (arg === "--profile" || arg.startsWith("--profile=")) {
      const value = arg.startsWith("--profile=") ? arg.slice(10) : rawArgs[++i];
      if (!value?.trim()) {
        return { exitCode: 1, stdout: "", stderr: "Option --profile requires a value.\n" };
      }
      profile = value.trim();
      continue;
    }
    if (arg.startsWith("-")) {
      return { exitCode: 1, stdout: "", stderr: `Unknown option: ${arg}\n` };
    }
    positional.push(arg);
  }

  const sub = positional[0]?.toLowerCase();
  if (helpFlag || !sub || sub === "help") {
    return { exitCode: 0, stdout: HELP_TEXT, stderr: "" };
  }

  const loadCatalog = async (projectRoot?: string) => {
    const defaults = await readGlobalDefaults(homeDir).catch(() => undefined);
    const settings = defaults?.plugins ?? defaultPluginsSettings;
    const skillsSettings = defaults?.skills ?? defaultSkillsSettings;
    const canonicalProject = projectRoot ? await realpath(projectRoot).catch(() => projectRoot) : undefined;
    const projectTrusted = canonicalProject ? await isProjectTrusted(skillsSettings, canonicalProject) : false;
    const digestInfo = canonicalProject ? await computeProjectPluginsDigest(canonicalProject) : undefined;
    const expectedDigest = canonicalProject ? settings.trustedProjectDigests[canonicalProject] : undefined;
    const projectCanLoad = Boolean(projectTrusted && digestInfo?.digest && expectedDigest === digestInfo.digest);

    const discovered = await discoverInstalledPlugins({
      homeDir,
      profile,
      projectRoot: canonicalProject,
      projectTrusted: projectCanLoad,
      cwd,
    });
    const builtins: PluginCandidate[] = OFFICIAL_BUILTIN_MANIFESTS.map(manifest => ({
      source: "builtin",
      manifest,
    }));
    const plan = resolvePluginPlan([...builtins, ...discovered.entries], {
      disabledIds: settings.disabled,
      slots: settings.slots,
      projectTrust: {
        projectTrusted,
        expectedDigest,
        currentDigest: digestInfo?.digest,
      },
    });
    return { settings, plan, discovered, digestInfo, projectTrusted, expectedDigest };
  };

  try {
    if (sub === "add" || sub === "install") {
      const source = positional[1];
      if (!source) {
        return { exitCode: 1, stdout: "", stderr: "Usage: alphacode plugin add <source> [--local] [--profile <name>] [--allow-scripts]\n" };
      }
      const added = await addPlugin({
        homeDir,
        source,
        cwd,
        profile,
        localProjectRoot: localFlag ? cwd : undefined,
        allowScripts,
      });
      const caps = added.manifest.capabilities.join(", ") || "none";
      const lines = [
        `Installed ${added.entry.id}@${added.entry.version} (${added.entry.sourceKind})`,
        `Capabilities: ${caps}`,
        `Saved to: ${added.targetFile}`,
      ];
      if (localFlag) {
        lines.push("Note: Run `alphacode plugin trust` in this project to approve loading project plugins.");
      }
      return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
    }

    if (sub === "remove" || sub === "rm" || sub === "uninstall") {
      const query = positional[1];
      if (!query) {
        return { exitCode: 1, stdout: "", stderr: "Usage: alphacode plugin remove <id>\n" };
      }
      const { plan } = await loadCatalog(cwd);
      const ids = plan.records.map(r => r.candidate.manifest.id);
      const resolved = resolvePluginAlias(query, ids);
      if (resolved.ambiguous) {
        return { exitCode: 1, stdout: "", stderr: `Ambiguous plugin name "${query}": ${resolved.ambiguous.join(", ")}\n` };
      }
      const targetId = resolved.id ?? query;
      const targetRec = plan.records.find(r => r.candidate.manifest.id === targetId);
      if (targetRec?.candidate.source === "builtin") {
        return { exitCode: 1, stdout: "", stderr: `Official builtin plugin "${targetId}" cannot be removed. Use \`alphacode plugin disable ${targetId}\` instead.\n` };
      }
      const result = await removePlugin({ homeDir, pluginId: targetId, profile });
      if (!result.removed) {
        return { exitCode: 1, stdout: "", stderr: `Plugin not found: ${targetId}\n` };
      }
      return { exitCode: 0, stdout: `Removed ${targetId}\n`, stderr: "" };
    }

    if (sub === "list" || sub === "ls") {
      const { plan, discovered } = await loadCatalog(cwd);
      if (jsonFlag) {
        const payload = {
          plugins: plan.records.map(r => ({
            id: r.candidate.manifest.id,
            version: r.candidate.manifest.version,
            source: r.candidate.source,
            slot: r.candidate.manifest.slot,
            activeSlotOwner: r.activeSlotOwner,
            capabilities: r.candidate.manifest.capabilities,
            status: r.status,
            reason: r.reason,
          })),
          slotOwners: plan.slotOwners,
          diagnostics: [...discovered.diagnostics, ...plan.diagnostics],
        };
        return { exitCode: 0, stdout: `${JSON.stringify(payload, null, 2)}\n`, stderr: "" };
      }
      const lines: string[] = [];
      const activeCount = plan.records.filter(r => r.status === "active").length;
      lines.push(`Plugins (${activeCount}/${plan.records.length} active${profile ? `, profile: ${profile}` : ""})`);
      for (const r of plan.records) {
        const slotText = r.candidate.manifest.slot
          ? r.activeSlotOwner
            ? ` [slot: ${r.candidate.manifest.slot} ★]`
            : ` [slot: ${r.candidate.manifest.slot}]`
          : "";
        const reasonText = r.status !== "active" && r.reason ? ` (${r.reason})` : "";
        lines.push(`- ${r.candidate.manifest.id}@${r.candidate.manifest.version} [${r.candidate.source}, ${r.status}]${slotText}${reasonText}`);
      }
      const diags = [...discovered.diagnostics, ...plan.diagnostics];
      if (diags.length > 0) {
        lines.push("");
        lines.push("Diagnostics:");
        for (const d of diags) {
          lines.push(`  - [${d.severity}] ${d.code}: ${d.message}`);
        }
      }
      return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
    }

    if (sub === "info") {
      const query = positional[1];
      if (!query) {
        return { exitCode: 1, stdout: "", stderr: "Usage: alphacode plugin info <id>\n" };
      }
      const { plan } = await loadCatalog(cwd);
      const resolved = resolvePluginAlias(query, plan.records.map(r => r.candidate.manifest.id));
      if (resolved.ambiguous) {
        return { exitCode: 1, stdout: "", stderr: `Ambiguous plugin name "${query}": ${resolved.ambiguous.join(", ")}\n` };
      }
      const target = plan.records.find(r => r.candidate.manifest.id === (resolved.id ?? query));
      if (!target) {
        return { exitCode: 1, stdout: "", stderr: `Plugin not found: ${query}\n` };
      }
      const m = target.candidate.manifest;
      const lines = [
        `${m.id}@${m.version} (${target.candidate.source}, ${target.status})`,
        ...(m.displayName ? [`Name: ${m.displayName}`] : []),
        ...(m.description ? [`Description: ${m.description}`] : []),
        `Capabilities: ${m.capabilities.join(", ") || "none"}`,
        ...(m.slot ? [`Slot: ${m.slot}${target.activeSlotOwner ? " (active owner)" : " (shadowed)"}`] : []),
        ...(m.provides.length ? [`Provides: ${m.provides.join(", ")}`] : []),
        ...(m.requires.length ? [`Requires: ${m.requires.join(", ")}`] : []),
        ...(m.optionalServices.length ? [`Optional services: ${m.optionalServices.join(", ")}`] : []),
      ];
      return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
    }

    if (sub === "enable" || sub === "disable") {
      const queries = positional.slice(1);
      if (queries.length === 0) {
        return { exitCode: 1, stdout: "", stderr: `Usage: alphacode plugin ${sub} <id> [id2 ...]\n` };
      }
      const { settings, plan } = await loadCatalog(cwd);
      const allIds = plan.records.map(r => r.candidate.manifest.id);
      const targetIds: string[] = [];
      for (const query of queries) {
        const resolved = resolvePluginAlias(query, allIds);
        if (resolved.ambiguous) {
          return { exitCode: 1, stdout: "", stderr: `Ambiguous plugin name "${query}": ${resolved.ambiguous.join(", ")}\n` };
        }
        targetIds.push(resolved.id ?? query);
      }
      const targetSet = new Set(targetIds);
      const nextDisabled = sub === "enable"
        ? settings.disabled.filter(id => !targetSet.has(id))
        : [...new Set([...settings.disabled, ...targetIds])];
      await updatePluginsSettings(homeDir, { disabled: nextDisabled });
      return {
        exitCode: 0,
        stdout: `${sub === "enable" ? "Enabled" : "Disabled"} ${targetIds.join(", ")} (takes effect in new sessions)\n`,
        stderr: "",
      };
    }

    if (sub === "use") {
      const slot = positional[1];
      const query = positional[2];
      if (!slot || !VALID_SLOTS.has(slot) || (!query && !defaultFlag)) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Usage: alphacode plugin use <${KERNEL_SINGLETON_SLOTS.join("|")}> <pluginId|--default>\n`,
        };
      }
      if (defaultFlag) {
        await updatePluginsSettings(homeDir, { slots: { [slot as KernelSingletonSlot]: null } });
        return { exitCode: 0, stdout: `Reset slot "${slot}" to default owner.\n`, stderr: "" };
      }
      const { plan } = await loadCatalog(cwd);
      const resolved = resolvePluginAlias(query ?? "", plan.records.map(r => r.candidate.manifest.id));
      if (resolved.ambiguous) {
        return { exitCode: 1, stdout: "", stderr: `Ambiguous plugin name "${query}": ${resolved.ambiguous.join(", ")}\n` };
      }
      const targetId = resolved.id ?? query ?? "";
      await updatePluginsSettings(homeDir, { slots: { [slot as KernelSingletonSlot]: targetId } });
      return { exitCode: 0, stdout: `Bound slot "${slot}" → ${targetId} (takes effect in new sessions)\n`, stderr: "" };
    }

    if (sub === "trust") {
      const targetPath = positional[1] ? resolve(cwd, positional[1]) : cwd;
      const canonical = await realpath(targetPath);
      const digestInfo = await computeProjectPluginsDigest(canonical);
      if (digestInfo.error) {
        return { exitCode: 1, stdout: "", stderr: `${digestInfo.error.code}: ${digestInfo.error.message}\n` };
      }
      const defaults = await readGlobalDefaults(homeDir).catch(() => undefined);
      const skills = defaults?.skills ?? defaultSkillsSettings;
      if (!skills.trustedProjects.includes(canonical)) {
        await updateSkillsSettings(homeDir, { trustedProjects: [...skills.trustedProjects, canonical] });
      }
      if (digestInfo.digest) {
        await updatePluginsSettings(homeDir, { trustedProjectDigests: { [canonical]: digestInfo.digest } });
        return {
          exitCode: 0,
          stdout: `Trusted project plugins for ${canonical}\nDigest: ${digestInfo.digest}\nFiles (${digestInfo.files.length}): ${digestInfo.files.join(", ")}\n`,
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: `Trusted project ${canonical} (no project plugins currently present under .alphacode/).\n`,
        stderr: "",
      };
    }

    if (sub === "init") {
      const name = positional[1];
      if (!name) {
        return { exitCode: 1, stdout: "", stderr: "Usage: alphacode plugin init <name> [dir]\n" };
      }
      const parentDir = positional[2] ? resolve(cwd, positional[2]) : cwd;
      const scaffold = await initPluginScaffold(parentDir, name);
      const lines = [
        `Created plugin scaffold "${scaffold.packageName}" at ${scaffold.directory}`,
        `Files: ${scaffold.files.join(", ")}`,
        `Next: alphacode plugin add ${scaffold.directory}`,
      ];
      return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
    }

    return { exitCode: 1, stdout: "", stderr: `Unknown plugin command: ${sub}\n\n${HELP_TEXT}` };
  } catch (error) {
    return { exitCode: 1, stdout: "", stderr: formatError(error) };
  }
}
