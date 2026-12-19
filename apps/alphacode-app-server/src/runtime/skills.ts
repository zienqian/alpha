import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSkills, readSkill, type LoadSkillsResult, type SkillMetadata, type SkillRoot } from "@alpha/coding-agent";
import type { AppConfig } from "../config";
import { defaultSkillsSettings } from "../global-config";
import { parseInput, skillInputPrefix } from "../input";
import { settingsError } from "./session-settings";
import { displayText } from "./tool-records";

export const RESERVED_SKILL_NAMES = ["skills", "permission", "permissions", "web", "compact", "hooks", "worktree", "instructions", "cost", "mcp", "export", "loop"] as const;
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface RuntimeSkillRoot extends SkillRoot {
  id: string;
  kind: "local" | "shared" | "claude";
  enabled: boolean;
}

export async function isProjectTrusted(settings: { trustedProjects: readonly string[] }, cwd: string): Promise<boolean> {
  const canonical = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  let target: string;
  try { target = canonical(await realpath(cwd)); } catch { target = canonical(cwd); }
  for (const project of settings.trustedProjects) {
    try { if (canonical(await realpath(project)) === target) return true; }
    catch { continue; }
  }
  return false;
}

export async function runtimeSkillRoots(config: Pick<AppConfig, "configDirectory" | "skills" | "projectRoot">, cwd?: string): Promise<RuntimeSkillRoot[]> {
  const settings = config.skills ?? defaultSkillsSettings;
  const trustTarget = config.projectRoot ?? cwd;
  const trusted = trustTarget ? await isProjectTrusted(settings, trustTarget) : false;
  const roots: RuntimeSkillRoot[] = [];
  const add = (path: string, source: SkillRoot["source"], kind: RuntimeSkillRoot["kind"], enabled = true) =>
    roots.push({ id: `${source}-${kind}`, path, source, kind, enabled, trusted: source === "user" || trusted });
  if (cwd) {
    add(join(cwd, ".alphacode", "skills"), "project", "local");
    add(join(cwd, ".agents", "skills"), "project", "shared", settings.sharedDirectories);
    add(join(cwd, ".claude", "skills"), "project", "claude", settings.claudeDirectories);
  }
  add(join(config.configDirectory ?? join(homedir(), ".alphacode"), "skills"), "user", "local");
  add(join(homedir(), ".agents", "skills"), "user", "shared", settings.sharedDirectories);
  add(join(homedir(), ".claude", "skills"), "user", "claude", settings.claudeDirectories);
  return roots;
}

export async function builtinSkillRoot(): Promise<SkillRoot | undefined> {
  for (const relativePath of ["../builtin-skills", "../../src/builtin-skills"]) {
    try {
      const dir = await realpath(fileURLToPath(new URL(relativePath, import.meta.url)));
      return { path: dir, source: "user", trusted: true };
    } catch {
      continue;
    }
  }
  return undefined;
}

export async function loadRuntimeSkills(
  config: AppConfig,
  cwd: string,
  extra?: {
    readonly extraRoots?: readonly SkillRoot[];
    readonly allowedNames?: readonly string[];
    readonly includeBuiltins?: boolean;
    readonly builtinNames?: readonly string[];
  },
): Promise<LoadSkillsResult> {
  const baseRoots = (await runtimeSkillRoots(config, cwd)).filter(root => root.enabled);
  const extraRoots = extra?.extraRoots ?? [];
  const requestedBuiltins = extra?.builtinNames !== undefined
    ? new Set(extra.builtinNames)
    : extra?.includeBuiltins ? undefined : null;
  const builtin = requestedBuiltins !== null ? await builtinSkillRoot() : undefined;
  const loaded = await loadSkills({
    roots: [...extraRoots, ...baseRoots, ...(builtin ? [builtin] : [])],
    disabledNames: (config.skills ?? defaultSkillsSettings).disabledNames,
    reservedNames: [...RESERVED_SKILL_NAMES],
  });
  const builtinPrefix = builtin ? builtin.path.replace(/[\\/]+$/, "").toLowerCase() : undefined;
  const isFromBuiltin = (baseDir: string) => {
    if (!builtinPrefix) return false;
    const normalized = baseDir.toLowerCase();
    return normalized === builtinPrefix || normalized.startsWith(`${builtinPrefix}/`) || normalized.startsWith(`${builtinPrefix}\\`);
  };
  let skills = requestedBuiltins
    ? loaded.skills.filter(skill => !isFromBuiltin(skill.baseDir) || requestedBuiltins.has(skill.name))
    : loaded.skills;
  if (!extra?.allowedNames) return { skills, diagnostics: loaded.diagnostics };
  const allow = new Set(extra.allowedNames);
  const extraBaseDirs = extraRoots.map(root => root.path.replace(/[\\/]+$/, "").toLowerCase());
  const isFromExtra = (baseDir: string) => {
    const normalized = baseDir.toLowerCase();
    return extraBaseDirs.some(prefix => normalized === prefix || normalized.startsWith(`${prefix}/`) || normalized.startsWith(`${prefix}\\`));
  };
  skills = skills.filter(skill => allow.has(skill.name) || isFromExtra(skill.baseDir) || isFromBuiltin(skill.baseDir));
  return {
    skills,
    diagnostics: loaded.diagnostics,
  };
}

export function skillStatus(loaded: LoadSkillsResult): string {
  return ["Available skills", ...loaded.skills.map(skill => `/${skill.name}${skill.argumentHint ? ` ${displayText(skill.argumentHint, 256)}` : ""} — ${displayText(skill.description, 1024)}${!skill.userInvocable ? " (model only)" : skill.disableModelInvocation ? " (manual only)" : ""}`),
    ...(!loaded.skills.length ? ["No skills loaded."] : []),
    ...loaded.diagnostics.map(diagnostic => `${diagnostic.severity}: ${diagnostic.code} — ${displayText(diagnostic.path, 1024)}${diagnostic.field ? ` (${displayText(diagnostic.field)})` : ""}`),
    "Configure skills in the global config.yaml. Project skills require an exact trustedProjects entry. Restart to reload."].join("\n");
}

export async function prepareSkillInput(input: string, skills: readonly SkillMetadata[], signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const parsed = parseInput(input);
  if (parsed.kind === "prompt") return parsed.text;
  const skill = skills.find(entry => entry.name === parsed.name);
  if (!skill) throw settingsError("SKILL_NOT_FOUND");
  if (!skill.userInvocable) throw settingsError("SKILL_USER_INVOCATION_DISABLED");
  if (Buffer.byteLength(parsed.arguments) > 8192) throw settingsError("SKILL_ARGUMENTS_TOO_LARGE");
  const content = await readSkill(skill, { signal });
  signal.throwIfAborted();
  const result = skillInputPrefix + JSON.stringify({ kind: "alpha.skill-input", version: 1, displayText: parsed.displayText, skill: content, arguments: parsed.arguments });
  if (Buffer.byteLength(result) > 48 * 1024) throw settingsError("SKILL_CONTENT_TOO_LARGE");
  return result;
}
