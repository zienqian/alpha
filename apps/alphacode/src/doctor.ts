import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { getProviderApiKey, maskApiKey, parseGlobalConfig, type GlobalDefaults } from "@alpha/alphacode-app-server/settings";
import { loadRuntimeHooks } from "@alpha/alphacode-app-server/hooks";
import { loadRuntimeInstructionsInfo } from "@alpha/alphacode-app-server/instructions";
import { loadRuntimeMcpConfig, userMcpConfigPath } from "@alpha/alphacode-app-server/mcp";
import { parseCliArgs } from "./cli-args";
import { createI18n, namespaces, type Translate } from "./i18n/instance";
import type { Locale } from "./i18n/locale";
import { readGitBranch } from "./ui/git-branch";

export interface DoctorCheck {
  readonly id: string;
  readonly label: string;
  readonly status: "ok" | "warn" | "error";
  readonly detail: string;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly summary: string;
  readonly checks: readonly DoctorCheck[];
}

function expandHome(path: string): string {
  return path === "~" ? homedir() : /^~[/\\]/.test(path) ? join(homedir(), path.slice(2)) : path;
}

async function probeBinary(command: string[]): Promise<string | undefined> {
  try {
    const proc = Bun.spawn(command, { stdout: "pipe", stderr: "ignore" });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0) return undefined;
    return stdout.split(/\r?\n/)[0]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function probeServer(
  databasePath: string,
  t: Translate,
): Promise<{ status: "ok" | "warn"; detail: string }> {
  const descriptorPath = join(dirname(databasePath), `.${basename(databasePath)}.server`, "server.json");
  if (!existsSync(descriptorPath)) {
    return { status: "ok", detail: t("cli:doctor.serverIdle") };
  }
  try {
    const raw = JSON.parse(await readFile(descriptorPath, "utf8")) as { origin?: string; token?: string };
    if (!raw.origin || !raw.token) {
      return { status: "warn", detail: t("cli:doctor.serverIncomplete", { file: descriptorPath }) };
    }
    const response = await fetch(`${raw.origin}/api/info`, {
      headers: { Authorization: `Bearer ${raw.token}` },
      signal: AbortSignal.timeout(1500),
      proxy: false,
    } as RequestInit);
    if (!response.ok) {
      return { status: "warn", detail: t("cli:doctor.serverHttpError", { status: response.status }) };
    }
    const info = await response.json() as { protocolVersion?: number };
    return { status: "ok", detail: t("cli:doctor.serverRunning", { origin: raw.origin, version: info.protocolVersion ?? "?" }) };
  } catch {
    return { status: "ok", detail: t("cli:doctor.serverStale") };
  }
}

export async function runDoctor(options: {
  env?: Record<string, string | undefined>;
  args?: readonly string[];
  cwd?: string;
  locale?: Locale;
} = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const args = options.args ?? [];
  const cwd = options.cwd ?? process.cwd();
  const t = createI18n((options.locale ?? { language: "en", formatLocale: "en-US" }).language).getFixedT(null, namespaces);
  const parsed = parseCliArgs(args);
  const checks: DoctorCheck[] = [];

  checks.push({
    id: "runtime",
    label: t("cli:doctor.runtimeLabel"),
    status: "ok",
    detail: `Bun ${Bun.version} (${process.platform}/${process.arch})`,
  });

  const [gitVersion, rgVersion, browserVersion] = await Promise.all([
    probeBinary(["git", "--version"]),
    probeBinary(["rg", "--version"]),
    probeBinary(["agent-browser", "--version"]),
  ]);
  checks.push({
    id: "git",
    label: t("cli:doctor.gitLabel"),
    status: gitVersion ? "ok" : "warn",
    detail: gitVersion ?? t("cli:doctor.gitMissing"),
  });
  checks.push({
    id: "ripgrep",
    label: t("cli:doctor.rgLabel"),
    status: rgVersion ? "ok" : "warn",
    detail: rgVersion ?? t("cli:doctor.rgMissing"),
  });
  checks.push({
    id: "browser",
    label: t("cli:doctor.browserLabel"),
    status: browserVersion ? "ok" : "warn",
    detail: browserVersion ?? t("cli:doctor.browserMissing"),
  });

  const configDir = resolve(cwd, expandHome(env.ALPHACODE_HOME?.trim() || join(homedir(), ".alphacode")));
  const configPath = join(configDir, "config.yaml");
  let defaults: GlobalDefaults = {};
  if (existsSync(configPath)) {
    try {
      const source = await readFile(configPath, "utf8");
      defaults = parseGlobalConfig(source, configPath);
      checks.push({ id: "config", label: t("cli:doctor.configLabel"), status: "ok", detail: configPath });
    } catch (error) {
      checks.push({
        id: "config",
        label: t("cli:doctor.configLabel"),
        status: "error",
        detail: error instanceof Error ? error.message : t("cli:doctor.configInvalid", { file: configPath }),
      });
    }
  } else {
    checks.push({ id: "config", label: t("cli:doctor.configLabel"), status: "warn", detail: t("cli:doctor.configMissing", { file: configPath }) });
  }

  const workspaceRoot = resolve(cwd, expandHome(parsed.cd ?? env.ALPHACODE_WORKSPACE ?? cwd));
  const workspaceExists = existsSync(workspaceRoot) && statSync(workspaceRoot).isDirectory();
  const branch = workspaceExists ? await readGitBranch(workspaceRoot) : undefined;
  checks.push({
    id: "workspace",
    label: t("cli:doctor.workspaceLabel"),
    status: workspaceExists ? "ok" : "error",
    detail: workspaceExists ? `${workspaceRoot}${branch ? ` (${branch})` : ""}` : t("cli:doctor.workspaceMissing", { path: workspaceRoot }),
  });

  const defaultProvider = !parsed.baseURL && !env.ADK_BASE_URL && defaults.defaultProviderId
    ? defaults.providers?.[defaults.defaultProviderId]
    : undefined;
  const modelId = parsed.model ?? (env.ADK_MODEL !== undefined ? env.ADK_MODEL.trim() : defaults.modelId);
  const modelDetail = modelId
    ? (defaultProvider ? `${defaultProvider.id}/${modelId}` : modelId)
    : t("cli:doctor.modelMissing", { file: configPath });
  checks.push({
    id: "model",
    label: t("cli:doctor.modelLabel"),
    status: modelId ? "ok" : "error",
    detail: modelDetail,
  });

  const baseURL = parsed.baseURL ?? env.ADK_BASE_URL ?? defaultProvider?.baseURL ?? defaults.baseURL ?? "https://api.openai.com/v1";
  const apiKeyEnv = env.ADK_API_KEY_ENV ?? defaultProvider?.apiKeyEnv ?? defaults.apiKeyEnv ?? "OPENAI_API_KEY";
  const noAuth = env.ADK_AUTH
    ? env.ADK_AUTH === "none"
    : env.ADK_API_KEY_ENV !== undefined
      ? false
      : defaultProvider
        ? defaultProvider.authKind === "none"
        : (defaults.noAuth ?? false);
  const storedKey = defaultProvider && defaultProvider.authKind === "stored" && !env.ADK_AUTH && env.ADK_API_KEY_ENV === undefined
    ? await getProviderApiKey(configDir, defaultProvider.id)
    : undefined;
  const hasEnvKey = Boolean(env[apiKeyEnv]?.trim());
  const authOk = noAuth || Boolean(storedKey) || hasEnvKey;
  const authDetail = noAuth
    ? t("cli:doctor.authNone", { url: baseURL })
    : storedKey
      ? t("cli:doctor.authStored", { url: baseURL, masked: maskApiKey(storedKey) })
      : defaultProvider?.authKind === "stored" && !env.ADK_AUTH && env.ADK_API_KEY_ENV === undefined
        ? t("cli:doctor.authStoredMissing", { url: baseURL, provider: defaultProvider.id })
        : hasEnvKey
          ? t("cli:doctor.authSet", { url: baseURL, env: apiKeyEnv })
          : t("cli:doctor.authMissing", { url: baseURL, env: apiKeyEnv });
  checks.push({
    id: "auth",
    label: t("cli:doctor.authLabel"),
    status: authOk ? "ok" : "error",
    detail: authDetail,
  });

  const instructionsInfo = await loadRuntimeInstructionsInfo(
    { configDirectory: configDir },
    workspaceExists ? workspaceRoot : undefined,
  );
  const projectSources = instructionsInfo.project?.sources ?? [];
  const projectDiagnostics = instructionsInfo.project?.diagnostics ?? [];
  const rootFiles = projectSources.filter(s => s.kind === "root" || s.kind === "local").map(s => s.path);
  const importCount = projectSources.filter(s => s.kind === "import").length;
  const ruleCount = projectSources.filter(s => s.kind === "rule").length;
  const agentsParts = [
    instructionsInfo.global.exists ? t("cli:doctor.instructionsGlobal") : undefined,
    rootFiles.length > 0 ? rootFiles.join(" + ") : undefined,
    importCount > 0 ? t("cli:doctor.instructionsImports", { count: importCount }) : undefined,
    ruleCount > 0 ? t("cli:doctor.instructionsRules", { count: ruleCount }) : undefined,
  ].filter(Boolean);
  const firstInstructionDiag = projectDiagnostics[0];
  const instructionsBase = agentsParts.length ? agentsParts.join(" · ") : t("cli:doctor.instructionsNone");
  checks.push({
    id: "instructions",
    label: t("cli:doctor.instructionsLabel"),
    status: projectDiagnostics.length > 0 ? "warn" : "ok",
    detail: projectDiagnostics.length > 0
      ? t("cli:doctor.instructionsWarning", {
          summary: instructionsBase,
          warnings: projectDiagnostics.length,
          detail: firstInstructionDiag
            ? `${firstInstructionDiag.code} (${firstInstructionDiag.path})`
            : "",
        })
      : instructionsBase,
  });

  const hooksResult = await loadRuntimeHooks(
    { configDirectory: configDir, skills: defaults.skills },
    workspaceExists ? workspaceRoot : undefined,
  );
  const preCount = hooksResult.hooks.filter(hook => hook.event === "PreToolUse").length;
  const postCount = hooksResult.hooks.filter(hook => hook.event === "PostToolUse").length;
  const stopCount = hooksResult.hooks.filter(hook => hook.event === "Stop").length;
  const firstDiag = hooksResult.diagnostics[0];
  const hooksStatus: DoctorCheck["status"] = hooksResult.diagnostics.length > 0 ? "warn" : "ok";
  const hooksDetail = hooksResult.diagnostics.length > 0
    ? t("cli:doctor.hooksWarning", {
      count: hooksResult.hooks.length,
      warnings: hooksResult.diagnostics.length,
      detail: firstDiag ? `${firstDiag.code}${firstDiag.detail ? ` (${firstDiag.detail})` : ""}` : "",
    })
    : hooksResult.hooks.length > 0
      ? t("cli:doctor.hooksConfigured", {
        count: hooksResult.hooks.length,
        pre: preCount,
        post: postCount,
        stop: stopCount,
      })
      : t("cli:doctor.hooksNone", { file: join(configDir, "hooks.json") });
  checks.push({
    id: "hooks",
    label: t("cli:doctor.hooksLabel"),
    status: hooksStatus,
    detail: hooksDetail,
  });

  const mcpResult = await loadRuntimeMcpConfig(
    { configDirectory: configDir, skills: defaults.skills },
    workspaceExists ? workspaceRoot : undefined,
    env,
  );
  const mcpStdioCount = mcpResult.servers.filter(s => s.transport === "stdio" && !s.disabled).length;
  const mcpHttpCount = mcpResult.servers.filter(s => s.transport === "http" && !s.disabled).length;
  const mcpActiveCount = mcpStdioCount + mcpHttpCount;
  const firstMcpDiag = mcpResult.diagnostics[0];
  const mcpStatus: DoctorCheck["status"] = mcpResult.diagnostics.length > 0 ? "warn" : "ok";
  const mcpDetail = mcpResult.diagnostics.length > 0
    ? t("cli:doctor.mcpWarning", {
      count: mcpActiveCount,
      warnings: mcpResult.diagnostics.length,
      detail: firstMcpDiag ? `${firstMcpDiag.code}${firstMcpDiag.detail ? ` (${firstMcpDiag.detail})` : ""}` : "",
    })
    : mcpResult.servers.length > 0
      ? t("cli:doctor.mcpConfigured", {
        count: mcpResult.servers.length,
        stdio: mcpStdioCount,
        http: mcpHttpCount,
      })
      : t("cli:doctor.mcpNone", { file: userMcpConfigPath(configDir) });
  checks.push({
    id: "mcp",
    label: t("cli:doctor.mcpLabel"),
    status: mcpStatus,
    detail: mcpDetail,
  });

  const databasePath = env.ALPHACODE_DB !== undefined
    ? resolve(cwd, expandHome(env.ALPHACODE_DB))
    : resolve(configDir, expandHome(defaults.databasePath ?? "sessions.db"));
  checks.push({
    id: "database",
    label: t("cli:doctor.dbLabel"),
    status: "ok",
    detail: existsSync(databasePath) ? databasePath : t("cli:doctor.dbMissing", { path: databasePath }),
  });

  const serverProbe = await probeServer(databasePath, t);
  checks.push({ id: "server", label: t("cli:doctor.serverLabel"), status: serverProbe.status, detail: serverProbe.detail });

  const ok = !checks.some(check => check.status === "error");
  return { ok, summary: ok ? t("cli:doctor.summaryOk") : t("cli:doctor.summaryFail"), checks };
}

export function formatDoctorReport(report: DoctorReport): string {
  const icon = (status: DoctorCheck["status"]) => (status === "ok" ? "✓" : status === "warn" ? "!" : "✗");
  const maxLabel = Math.max(12, ...report.checks.map(check => Bun.stringWidth(check.label)));
  const lines = report.checks.map(check => {
    const pad = " ".repeat(Math.max(1, maxLabel - Bun.stringWidth(check.label) + 2));
    return `  ${icon(check.status)} ${check.label}${pad}${check.detail}`;
  });
  lines.push("");
  lines.push(report.summary);
  return lines.join("\n");
}
