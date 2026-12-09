import { join } from "node:path";
import {
  loadHooks,
  type HookSourceRoot,
  type LifecycleHookEvent,
  type LifecycleHookExecution,
  type LoadHooksResult,
} from "@alpha/coding-agent";
import type { AppConfig } from "../config";
import { defaultSkillsSettings, globalConfigDirectory } from "../global-config";
import { isProjectTrusted } from "./skills";
import { displayText } from "./tool-records";

export interface HookSessionStats {
  total: number;
  blocked: number;
  feedback: number;
  errors: number;
  recent: LifecycleHookExecution[];
}

export function createHookSessionStats(): HookSessionStats {
  return { total: 0, blocked: 0, feedback: 0, errors: 0, recent: [] };
}

export function recordHookExecution(stats: HookSessionStats, execution: LifecycleHookExecution): void {
  stats.total++;
  if (execution.outcome === "block") stats.blocked++;
  else if (execution.outcome === "feedback") stats.feedback++;
  else if (execution.outcome === "error" || execution.outcome === "timeout") stats.errors++;
  stats.recent.push(execution);
  if (stats.recent.length > 10) stats.recent.shift();
}

export async function runtimeHookRoots(
  config: Pick<AppConfig, "configDirectory" | "skills" | "projectRoot">,
  cwd?: string,
): Promise<HookSourceRoot[]> {
  const settings = config.skills ?? defaultSkillsSettings;
  const trustTarget = config.projectRoot ?? cwd;
  const trusted = trustTarget ? await isProjectTrusted(settings, trustTarget) : false;
  const configDir = config.configDirectory ?? globalConfigDirectory();
  const roots: HookSourceRoot[] = [
    { path: join(configDir, "hooks.json"), source: "user", trusted: true },
  ];
  if (cwd) {
    roots.push({ path: join(cwd, ".alphacode", "hooks.json"), source: "project", trusted });
  }
  return roots;
}

export async function loadRuntimeHooks(
  config: Pick<AppConfig, "configDirectory" | "skills" | "projectRoot">,
  cwd?: string,
): Promise<LoadHooksResult> {
  const roots = await runtimeHookRoots(config, cwd);
  return loadHooks({ roots });
}

const HOOK_EVENTS: readonly LifecycleHookEvent[] = ["PreToolUse", "PostToolUse", "Stop"];

export function formatHooksStatus(loaded: LoadHooksResult, stats?: HookSessionStats): string {
  const lines: string[] = ["Lifecycle hooks"];

  if (loaded.hooks.length === 0) {
    lines.push("No lifecycle hooks loaded.");
  } else {
    for (const event of HOOK_EVENTS) {
      const rules = loaded.hooks.filter(rule => rule.event === event);
      if (rules.length === 0) continue;
      lines.push(`${event} (${rules.length}):`);
      for (const rule of rules) {
        const label = rule.id ? `${displayText(rule.id, 64)} ` : "";
        const matcher = event !== "Stop" ? `[${displayText(rule.matcher ?? "*", 64)}] ` : "";
        const flags = [
          rule.source,
          rule.failClosed ? "fail-closed" : undefined,
          rule.timeoutMs ? `${Math.round(rule.timeoutMs / 1000)}s` : undefined,
        ].filter(Boolean).join(", ");
        lines.push(`  - ${label}${matcher}${displayText(rule.command, 160)}${flags ? ` (${flags})` : ""}`);
      }
    }
  }

  if (stats && stats.total > 0) {
    lines.push("");
    lines.push(
      `Session activity: ${stats.total} run(s) · ${stats.blocked} blocked · ${stats.feedback} feedback · ${stats.errors} error/timeout`,
    );
    for (const entry of stats.recent.slice(-5)) {
      const toolPart = entry.toolName ? ` ${entry.toolName}` : "";
      const detail = entry.reason
        ? ` — ${displayText(entry.reason, 120)}`
        : entry.additionalContext
          ? ` — ${displayText(entry.additionalContext, 120)}`
          : "";
      lines.push(`  • [${entry.event}:${entry.outcome}] ${displayText(entry.hookId, 48)}${toolPart} (${entry.durationMs}ms)${detail}`);
    }
  }

  if (loaded.diagnostics.length > 0) {
    lines.push("");
    lines.push("Diagnostics:");
    for (const diagnostic of loaded.diagnostics) {
      lines.push(`  - ${diagnostic.severity}: ${diagnostic.code} — ${displayText(diagnostic.path, 512)}${diagnostic.detail ? ` (${displayText(diagnostic.detail, 240)})` : ""}`);
    }
  }

  lines.push("");
  const userSource = loaded.sources.find(source => source.source === "user");
  const projectSource = loaded.sources.find(source => source.source === "project");
  if (userSource) lines.push(`User hooks: ${displayText(userSource.path, 512)} (${userSource.exists ? `${userSource.loaded} loaded` : "not found"})`);
  if (projectSource) {
    const status = !projectSource.exists
      ? "not found"
      : !projectSource.trusted
        ? "skipped (untrusted project)"
        : `${projectSource.loaded} loaded`;
    lines.push(`Project hooks: ${displayText(projectSource.path, 512)} (${status})`);
  }
  lines.push("Project hooks require an exact trustedProjects entry in ~/.alphacode/config.yaml. Restart session to reload.");
  return lines.join("\n");
}
