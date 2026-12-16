import { createHash, randomUUID } from "node:crypto";
import { execFile as nodeExecFile, spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { access, chmod, mkdir, open, rename, rm } from "node:fs/promises";
import { homedir as nodeHomedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  MagpieConnectInput,
  MagpieInstallJob,
  MagpieOverview,
  MagpieQuotaProvider,
  MagpieQuotaWindow,
  MagpieSource,
  MagpieStatus,
  ProviderAdapterKind,
  ProviderModelSummary,
} from "../chat/contracts";
import {
  globalConfigDirectory,
  readGlobalDefaults,
  setOnboardingDismissed,
  upsertCustomProviderConfig,
  type CustomProviderConfig,
} from "../global-config";
import { buildProviderCatalog } from "./providers";
import { fail, jsonBody } from "./security";

export const DEFAULT_MAGPIE_ORIGIN = "http://127.0.0.1:3425";
const MAGPIE_RELEASES_API = "https://api.github.com/repos/yetone/magpie-releases/releases/latest";
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);
const MAX_BINARY_BYTES = 150 * 1024 * 1024;
const CLI_TIMEOUT_MS = 6000;
const QUOTA_CLI_TIMEOUT_MS = 10_000;
const LOOPBACK_PROBE_TIMEOUT_MS = 1500;
const LOOPBACK_API_TIMEOUT_MS = 8000;
const START_READY_TIMEOUT_MS = 8000;

export interface ExecFileResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface ManagedProcessLike {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
}

export interface MagpieServiceDeps {
  readonly configDirectory?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly homedir?: () => string;
  readonly env?: NodeJS.ProcessEnv;
  readonly which?: (command: string) => string | null;
  readonly fileExists?: (path: string) => Promise<boolean>;
  readonly execFile?: (file: string, args: readonly string[], timeoutMs: number) => Promise<ExecFileResult>;
  readonly spawn?: (file: string, args: readonly string[]) => ManagedProcessLike;
  readonly fetch?: typeof globalThis.fetch;
  readonly releasesApiUrl?: string;
  readonly defaultOrigin?: string;
  readonly readyTimeoutMs?: number;
  readonly onChanged?: () => void;
  readonly onDefaultModelChanged?: (modelId: string, providerId?: string) => Promise<void> | void;
}

function defaultExecFile(file: string, args: readonly string[], timeoutMs: number): Promise<ExecFileResult> {
  return new Promise((resolveExec, rejectExec) => {
    nodeExecFile(
      file,
      [...args],
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          rejectExec(error);
          return;
        }
        resolveExec({
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });
}

function defaultSpawn(file: string, args: readonly string[]): ManagedProcessLike {
  const child: ChildProcess = nodeSpawn(file, [...args], {
    detached: false,
    windowsHide: true,
    stdio: "ignore",
  });
  return {
    get pid() { return child.pid; },
    get exitCode() { return child.exitCode; },
    get killed() { return child.killed; },
    kill: signal => child.kill(signal),
    once(event: "exit" | "error", listener: (...eventArgs: never[]) => void) {
      if (event === "exit") {
        child.once("exit", listener as (code: number | null, signal: NodeJS.Signals | null) => void);
      } else {
        child.once("error", listener as (error: Error) => void);
      }
      return child;
    },
  };
}

async function defaultFileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export function getManualInstallCommand(platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return "https://github.com/yetone/magpie-releases/releases";
  }
  return "curl -fsSL https://usemagpie.ai/install.sh | sh";
}

export function resolveMagpieReleaseAssetName(platform: NodeJS.Platform, arch: string): string | undefined {
  const normalizedArch = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : undefined;
  if (!normalizedArch) return undefined;
  if (platform === "darwin") return `magpie-cli-darwin-${normalizedArch}`;
  if (platform === "linux") return `magpie-cli-linux-${normalizedArch}`;
  if (platform === "win32") return `magpie-cli-windows-${normalizedArch}.exe`;
  return undefined;
}

export function normalizeLoopbackOrigin(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let candidate = trimmed;
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `http://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password) return undefined;
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
      return undefined;
    }
    const normalizedHost = host === "localhost" ? "127.0.0.1" : host === "::1" ? "[::1]" : host;
    const port = parsed.port ? `:${parsed.port}` : "";
    return `${parsed.protocol}//${normalizedHost}${port}`;
  } catch {
    return undefined;
  }
}

function toBaseURL(origin: string): string {
  return `${origin.replace(/\/+$/, "")}/v1`;
}

function parseJsonSafely(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const arrStart = trimmed.indexOf("[");
    const idx = start === -1 ? arrStart : arrStart === -1 ? start : Math.min(start, arrStart);
    if (idx > 0) {
      try {
        return JSON.parse(trimmed.slice(idx));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizePercentValue(value: number, treatUnitFractionAsRatio = false): number {
  if (treatUnitFractionAsRatio && value >= 0 && value <= 1) {
    return clampPercent(value * 100);
  }
  return clampPercent(value);
}

function extractStatusInfo(payload: unknown): { running: boolean; origin?: string; version?: string } {
  const root = asRecord(payload);
  if (!root) return { running: false };
  const gateway = asRecord(root.gateway) ?? asRecord(root.server) ?? asRecord(root.daemon);

  const runningCandidates = [
    root.running,
    root.Running,
    root.active,
    gateway?.running,
    gateway?.Running,
    gateway?.active,
  ];
  let running = runningCandidates.some(value => value === true);
  if (!running) {
    const stateText = asNonEmptyString(root.status ?? root.state ?? gateway?.status ?? gateway?.state)?.toLowerCase();
    if (stateText === "running" || stateText === "online" || stateText === "ok" || stateText === "healthy" || stateText === "started") {
      running = true;
    }
  }

  const version = asNonEmptyString(root.version ?? root.Version ?? gateway?.version);

  const urlCandidates = [
    asNonEmptyString(root.baseURL),
    asNonEmptyString(root.baseUrl),
    asNonEmptyString(root.base_url),
    asNonEmptyString(root.url),
    asNonEmptyString(root.endpoint),
    asNonEmptyString(root.listen),
    asNonEmptyString(root.addr),
    asNonEmptyString(root.address),
    asNonEmptyString(gateway?.baseURL),
    asNonEmptyString(gateway?.url),
    asNonEmptyString(gateway?.listen),
    asNonEmptyString(gateway?.addr),
    asNonEmptyString(gateway?.address),
  ];

  let origin: string | undefined;
  for (const candidate of urlCandidates) {
    if (!candidate) continue;
    const resolved = normalizeLoopbackOrigin(candidate);
    if (resolved) {
      origin = resolved;
      break;
    }
  }

  if (!origin) {
    const port = asFiniteNumber(root.port ?? root.Port ?? gateway?.port ?? gateway?.Port);
    if (port && Number.isInteger(port) && port > 0 && port <= 65535) {
      origin = `http://127.0.0.1:${port}`;
    }
  }

  return { running, ...(origin ? { origin } : {}), ...(version ? { version } : {}) };
}

export function parseMagpieModelsPayload(payload: unknown): readonly string[] {
  const ids = new Set<string>();
  const collect = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item === "string" && item.trim()) {
        ids.add(item.trim());
      } else {
        const record = asRecord(item);
        if (!record) continue;
        const id = asNonEmptyString(record.id ?? record.model ?? record.name);
        if (id) ids.add(id);
      }
    }
  };
  if (Array.isArray(payload)) {
    collect(payload);
  } else {
    const root = asRecord(payload);
    if (root) {
      collect(root.data);
      collect(root.models);
      collect(root.items);
    }
  }
  return [...ids].sort((left, right) => left.localeCompare(right));
}

function normalizeQuotaWindow(raw: unknown): MagpieQuotaWindow | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const label = asNonEmptyString(record.label ?? record.name ?? record.window ?? record.period ?? record.id);
  const used = asFiniteNumber(record.used ?? record.consumed);
  const limit = asFiniteNumber(record.limit ?? record.total ?? record.quota ?? record.max);
  const remaining = asFiniteNumber(record.remaining ?? record.left ?? record.available);
  const unit = asNonEmptyString(record.unit);
  const resetsAt = asNonEmptyString(record.resetsAt ?? record.resetAt ?? record.resets_at ?? record.reset_at);
  const runsOutAt = asNonEmptyString(record.runsOutAt ?? record.runs_out_at);

  const rawRemainingPct = asFiniteNumber(
    record.remainingPercent ?? record.remaining_percent ?? record.remainingPct ?? record.remaining_pct ?? record.leftPercent,
  );
  const rawUsedPct = asFiniteNumber(
    record.usedPercent ?? record.used_percent ?? record.usedPct ?? record.used_pct ?? record.utilization ?? record.percentUsed,
  );
  const rawRemainingRatio = asFiniteNumber(record.remainingRatio ?? record.remaining_ratio);
  const rawUsedRatio = asFiniteNumber(record.usedRatio ?? record.used_ratio);

  let remainingPercent: number | undefined;
  if (rawRemainingPct !== undefined) {
    remainingPercent = normalizePercentValue(rawRemainingPct, false);
  } else if (rawRemainingRatio !== undefined) {
    remainingPercent = normalizePercentValue(rawRemainingRatio, true);
  } else if (rawUsedPct !== undefined) {
    remainingPercent = clampPercent(100 - normalizePercentValue(rawUsedPct, false));
  } else if (rawUsedRatio !== undefined) {
    remainingPercent = clampPercent(100 - normalizePercentValue(rawUsedRatio, true));
  } else if (limit !== undefined && limit > 0 && remaining !== undefined) {
    remainingPercent = clampPercent((remaining / limit) * 100);
  } else if (limit !== undefined && limit > 0 && used !== undefined) {
    remainingPercent = clampPercent(((limit - used) / limit) * 100);
  } else if (used !== undefined && limit === undefined && remaining === undefined && used >= 0 && used <= 100 && unit === "%") {
    remainingPercent = clampPercent(100 - used);
  } else if (remaining !== undefined && limit === undefined && used === undefined && remaining >= 0 && remaining <= 100 && unit === "%") {
    remainingPercent = clampPercent(remaining);
  }

  if (
    label === undefined
    && used === undefined
    && limit === undefined
    && remaining === undefined
    && remainingPercent === undefined
    && resetsAt === undefined
    && runsOutAt === undefined
  ) {
    return undefined;
  }

  return {
    ...(label ? { label } : {}),
    ...(used !== undefined ? { used } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    ...(unit ? { unit } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(runsOutAt ? { runsOutAt } : {}),
  };
}

function looksLikeQuotaPayload(payload: unknown): boolean {
  if (Array.isArray(payload)) {
    return payload.length === 0 || payload.some(item => {
      const rec = asRecord(item);
      return Boolean(rec && (rec.provider || rec.windows || rec.kind || rec.readAt || rec.name));
    });
  }
  const root = asRecord(payload);
  if (!root) return false;
  return Array.isArray(root.providers) || Array.isArray(root.quotas) || Array.isArray(root.accounts) || Array.isArray(root.cards);
}

export function normalizeMagpieQuotasPayload(payload: unknown): readonly MagpieQuotaProvider[] {
  let rawItems: unknown[] = [];
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else {
    const root = asRecord(payload);
    if (root) {
      if (Array.isArray(root.providers)) rawItems = root.providers;
      else if (Array.isArray(root.quotas)) rawItems = root.quotas;
      else if (Array.isArray(root.accounts)) rawItems = root.accounts;
      else if (Array.isArray(root.cards)) rawItems = root.cards;
      else if (Array.isArray(root.data)) rawItems = root.data;
    }
  }

  const providers: MagpieQuotaProvider[] = [];
  for (const item of rawItems) {
    const record = asRecord(item);
    if (!record) continue;
    const provider = asNonEmptyString(record.provider ?? record.vendor ?? record.id ?? record.name);
    if (!provider) continue;
    const name = asNonEmptyString(record.name ?? record.label ?? record.title) ?? provider;
    const kind = asNonEmptyString(record.kind ?? record.type ?? record.plan);
    const account = asNonEmptyString(record.account ?? record.accountLabel ?? record.planName);
    const error = asNonEmptyString(record.error ?? record.errorMessage);
    const readAt = asNonEmptyString(record.readAt ?? record.read_at ?? record.asOf ?? record.updatedAt);

    const windowsSource = Array.isArray(record.windows)
      ? record.windows
      : Array.isArray(record.limits)
        ? record.limits
        : [];
    const windows: MagpieQuotaWindow[] = [];
    for (const rawWin of windowsSource) {
      const parsed = normalizeQuotaWindow(rawWin);
      if (parsed) windows.push(parsed);
    }
    if (windows.length === 0) {
      const single = normalizeQuotaWindow(record);
      if (single && (single.remainingPercent !== undefined || single.remaining !== undefined || single.used !== undefined)) {
        windows.push(single);
      }
    }

    const explicitlyLimited = record.limited === true || record.rateLimited === true || record.exhausted === true;
    const anyDepleted = windows.some(win => win.remainingPercent === 0 || (win.remaining !== undefined && win.remaining <= 0));
    const status: MagpieQuotaProvider["status"] = error
      ? "error"
      : explicitlyLimited || anyDepleted
        ? "limited"
        : "ok";

    providers.push({
      provider,
      name,
      ...(kind ? { kind } : {}),
      ...(account ? { account } : {}),
      status,
      ...(error ? { error } : {}),
      ...(readAt ? { readAt } : {}),
      windows,
    });
  }
  return providers;
}

export function extractExpectedSha256FromText(text: string, assetName: string): string | undefined {
  const escaped = assetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`([a-fA-F0-9]{64})\\s+\\*?${escaped}(?:\\s|$)`, "m"),
    new RegExp(`${escaped}(?:\\.sha256)?\\s*[:=]\\s*(?:sha256:)?([a-fA-F0-9]{64})`, "mi"),
    new RegExp(`sha256:([a-fA-F0-9]{64})\\s+${escaped}`, "mi"),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) return match[1].toLowerCase();
  }
  const trimmed = text.trim();
  if (/^[a-fA-F0-9]{64}$/.test(trimmed)) return trimmed.toLowerCase();
  return undefined;
}

function isAllowedDownloadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    return ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isAdapter(value: unknown): value is ProviderAdapterKind {
  return value === "openai-completions" || value === "openai-responses" || value === "anthropic-messages";
}

function hasControlBreak(value: string): boolean {
  return value.includes("\r") || value.includes("\n") || value.includes("\0");
}

function parseConnectModel(raw: unknown): ProviderModelSummary {
  if (typeof raw === "string") {
    const id = raw.trim();
    if (!id || id.length > 200 || hasControlBreak(id)) throw fail(400, "INVALID_CONFIG");
    return { id };
  }
  const record = asRecord(raw);
  if (!record) throw fail(400, "INVALID_CONFIG");
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (!id || id.length > 200 || hasControlBreak(id)) throw fail(400, "INVALID_CONFIG");
  const label = typeof record.label === "string" && record.label.trim() ? record.label.trim().slice(0, 80) : undefined;
  return { id, ...(label ? { label } : {}) };
}

export interface MagpieService {
  getStatus(): Promise<MagpieStatus>;
  getInstallJob(): MagpieInstallJob;
  startInstall(): MagpieInstallJob;
  cancelInstall(): MagpieInstallJob;
  startGateway(): Promise<MagpieStatus>;
  getOverview(): Promise<MagpieOverview>;
  connect(input: MagpieConnectInput): Promise<Awaited<ReturnType<typeof buildProviderCatalog>>>;
  close(): Promise<void>;
}

export function createMagpieService(deps: MagpieServiceDeps = {}): MagpieService {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const getHome = deps.homedir ?? nodeHomedir;
  const env = deps.env ?? process.env;
  const which = deps.which ?? (cmd => Bun.which(cmd));
  const fileExists = deps.fileExists ?? defaultFileExists;
  const execFile = deps.execFile ?? defaultExecFile;
  const spawn = deps.spawn ?? defaultSpawn;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const releasesApiUrl = deps.releasesApiUrl ?? MAGPIE_RELEASES_API;
  const defaultOrigin = normalizeLoopbackOrigin(deps.defaultOrigin ?? DEFAULT_MAGPIE_ORIGIN) ?? DEFAULT_MAGPIE_ORIGIN;
  const readyTimeoutMs = deps.readyTimeoutMs ?? START_READY_TIMEOUT_MS;
  const installCommand = getManualInstallCommand(platform);

  const resolveConfigDir = () => deps.configDirectory ?? globalConfigDirectory();
  const managedBinaryPath = () => join(resolveConfigDir(), "bin", platform === "win32" ? "magpie.exe" : "magpie");

  let managedChild: ManagedProcessLike | undefined;
  let managedOrigin: string | undefined;
  let installAbort: AbortController | undefined;
  let installPromise: Promise<void> | undefined;
  let installJob: MagpieInstallJob = {
    phase: "idle",
    downloadedBytes: 0,
    installCommand,
  };

  function localFetch(url: string, timeoutMs: number): Promise<Response> {
    return fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
      proxy: false,
    } as RequestInit);
  }

  async function probeLoopbackMagpie(origin: string, timeoutMs = LOOPBACK_PROBE_TIMEOUT_MS): Promise<{
    running: boolean;
    models?: readonly string[];
    quotas?: readonly MagpieQuotaProvider[];
  }> {
    const safeOrigin = normalizeLoopbackOrigin(origin);
    if (!safeOrigin) return { running: false };
    try {
      const response = await localFetch(`${safeOrigin}/v1/magpie/quotas`, timeoutMs);
      if (response.ok) {
        const payload = await response.json().catch(() => undefined);
        if (looksLikeQuotaPayload(payload)) {
          return { running: true, quotas: normalizeMagpieQuotasPayload(payload) };
        }
      }
    } catch {
      // Fall through to check /v1/models only if caller already knows it's Magpie.
    }
    return { running: false };
  }

  async function probeLoopbackModels(origin: string, timeoutMs = LOOPBACK_PROBE_TIMEOUT_MS): Promise<readonly string[] | undefined> {
    const safeOrigin = normalizeLoopbackOrigin(origin);
    if (!safeOrigin) return undefined;
    try {
      const response = await localFetch(`${safeOrigin}/v1/models`, timeoutMs);
      if (!response.ok) return undefined;
      const payload = await response.json().catch(() => undefined);
      if (!payload || typeof payload !== "object") return undefined;
      return parseMagpieModelsPayload(payload);
    } catch {
      return undefined;
    }
  }

  async function findBinary(): Promise<{ binaryPath: string; source: MagpieSource } | undefined> {
    const managedPath = resolve(managedBinaryPath());

    const fromPath = which("magpie");
    if (fromPath && await fileExists(fromPath)) {
      const resolvedPath = resolve(fromPath);
      const isManaged = platform === "win32"
        ? resolvedPath.toLowerCase() === managedPath.toLowerCase()
        : resolvedPath === managedPath;
      return { binaryPath: resolvedPath, source: isManaged ? "managed" : "user" };
    }

    const home = getHome();
    const candidates: string[] = [];
    if (platform === "darwin") {
      candidates.push(
        "/opt/homebrew/bin/magpie",
        "/usr/local/bin/magpie",
        join(home, ".local", "bin", "magpie"),
        join(home, "go", "bin", "magpie"),
      );
    } else if (platform === "linux") {
      candidates.push(
        join(home, ".local", "bin", "magpie"),
        "/usr/local/bin/magpie",
        join(home, "go", "bin", "magpie"),
      );
    } else if (platform === "win32") {
      const localAppData = env.LOCALAPPDATA?.trim();
      if (localAppData) {
        candidates.push(
          join(localAppData, "Magpie", "magpie.exe"),
          join(localAppData, "Programs", "Magpie", "magpie.exe"),
        );
      }
      candidates.push(
        join(home, ".local", "bin", "magpie.exe"),
        join(home, "go", "bin", "magpie.exe"),
      );
    }

    for (const candidate of candidates) {
      if (await fileExists(candidate)) {
        return { binaryPath: resolve(candidate), source: "user" };
      }
    }

    if (await fileExists(managedPath)) {
      return { binaryPath: managedPath, source: "managed" };
    }

    return undefined;
  }

  async function getStatus(): Promise<MagpieStatus> {
    const configDir = resolveConfigDir();
    const defaults = await readGlobalDefaults(configDir).catch(() => ({} as Awaited<ReturnType<typeof readGlobalDefaults>>));
    const alreadyConnected = Boolean(defaults.providers?.magpie);
    const configuredOrigin = defaults.providers?.magpie?.baseURL
      ? normalizeLoopbackOrigin(defaults.providers.magpie.baseURL)
      : undefined;

    const found = await findBinary();
    const isManagedAlive = Boolean(managedChild && managedChild.exitCode === null && !managedChild.killed);

    if (isManagedAlive && managedOrigin) {
      const models = await probeLoopbackModels(managedOrigin, LOOPBACK_PROBE_TIMEOUT_MS);
      if (models !== undefined) {
        return {
          state: "running",
          ...(found ? { binaryPath: found.binaryPath, source: found.source } : { binaryPath: managedBinaryPath(), source: "managed" }),
          baseURL: toBaseURL(managedOrigin),
          managedByApp: true,
          alreadyConnected,
          installCommand,
        };
      }
    }

    if (found) {
      let cliInfo: { running: boolean; origin?: string; version?: string } = { running: false };
      try {
        const result = await execFile(found.binaryPath, ["status", "--json"], CLI_TIMEOUT_MS);
        const parsed = parseJsonSafely(result.stdout);
        cliInfo = extractStatusInfo(parsed);
      } catch {
        // Status CLI may fail if daemon isn't running or flags differ; fall back to loopback probe.
      }

      const probeOrigins = [...new Set([cliInfo.origin, configuredOrigin, defaultOrigin].filter((v): v is string => Boolean(v)))];
      if (cliInfo.running && cliInfo.origin) {
        return {
          state: "running",
          binaryPath: found.binaryPath,
          source: found.source,
          ...(cliInfo.version ? { version: cliInfo.version } : {}),
          baseURL: toBaseURL(cliInfo.origin),
          managedByApp: isManagedAlive,
          alreadyConnected,
          installCommand,
        };
      }

      for (const candidateOrigin of probeOrigins) {
        const probed = await probeLoopbackMagpie(candidateOrigin, LOOPBACK_PROBE_TIMEOUT_MS);
        if (probed.running) {
          return {
            state: "running",
            binaryPath: found.binaryPath,
            source: found.source,
            ...(cliInfo.version ? { version: cliInfo.version } : {}),
            baseURL: toBaseURL(candidateOrigin),
            managedByApp: isManagedAlive,
            alreadyConnected,
            installCommand,
          };
        }
      }

      return {
        state: "installed_stopped",
        binaryPath: found.binaryPath,
        source: found.source,
        ...(cliInfo.version ? { version: cliInfo.version } : {}),
        ...(cliInfo.origin ? { baseURL: toBaseURL(cliInfo.origin) } : {}),
        managedByApp: false,
        alreadyConnected,
        installCommand,
      };
    }

    const httpFallbackOrigins = [...new Set([configuredOrigin, defaultOrigin].filter((v): v is string => Boolean(v)))];
    for (const candidateOrigin of httpFallbackOrigins) {
      const probed = await probeLoopbackMagpie(candidateOrigin, LOOPBACK_PROBE_TIMEOUT_MS);
      if (probed.running) {
        return {
          state: "running",
          source: "http_only",
          baseURL: toBaseURL(candidateOrigin),
          managedByApp: false,
          alreadyConnected,
          installCommand,
        };
      }
    }

    return {
      state: "not_installed",
      managedByApp: false,
      alreadyConnected,
      installCommand,
    };
  }

  async function resolveReleaseAndChecksum(assetName: string, signal: AbortSignal): Promise<{
    version?: string;
    downloadUrl: string;
    expectedSha256: string;
    size?: number;
  }> {
    const response = await fetchImpl(releasesApiUrl, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "alphacode",
      },
      signal,
    });
    if (!response.ok) {
      throw Object.assign(new Error(`Release lookup failed with HTTP ${response.status}`), { code: "RELEASE_FETCH_FAILED" });
    }
    const release = asRecord(await response.json());
    if (!release) {
      throw Object.assign(new Error("Invalid release payload"), { code: "RELEASE_FETCH_FAILED" });
    }
    const version = asNonEmptyString(release.tag_name ?? release.name);
    const assets = Array.isArray(release.assets) ? release.assets.map(asRecord).filter((a): a is Record<string, unknown> => Boolean(a)) : [];
    const targetAsset = assets.find(asset => asNonEmptyString(asset.name) === assetName);
    const downloadUrl = targetAsset ? asNonEmptyString(targetAsset.browser_download_url) : undefined;
    if (!targetAsset || !downloadUrl || !isAllowedDownloadUrl(downloadUrl)) {
      throw Object.assign(new Error(`No release asset found for ${assetName}`), { code: "ASSET_NOT_FOUND" });
    }
    const size = asFiniteNumber(targetAsset.size);

    let expectedSha256: string | undefined;
    const digestField = asNonEmptyString(targetAsset.digest);
    if (digestField) {
      const match = /^sha256:([a-fA-F0-9]{64})$/i.exec(digestField);
      if (match?.[1]) expectedSha256 = match[1].toLowerCase();
    }

    if (!expectedSha256) {
      const bodyText = asNonEmptyString(release.body);
      if (bodyText) {
        expectedSha256 = extractExpectedSha256FromText(bodyText, assetName);
      }
    }

    if (!expectedSha256) {
      const checksumAsset = assets.find(asset => {
        const name = asNonEmptyString(asset.name)?.toLowerCase() ?? "";
        return name === `${assetName.toLowerCase()}.sha256`
          || name === "checksums.txt"
          || name === "sha256sums"
          || name === "sha256sums.txt";
      });
      const checksumUrl = checksumAsset ? asNonEmptyString(checksumAsset.browser_download_url) : undefined;
      if (checksumUrl && isAllowedDownloadUrl(checksumUrl)) {
        const checksumResp = await fetchImpl(checksumUrl, {
          headers: { "user-agent": "alphacode" },
          signal,
        });
        if (checksumResp.ok) {
          expectedSha256 = extractExpectedSha256FromText(await checksumResp.text(), assetName);
        }
      }
    }

    if (!expectedSha256) {
      throw Object.assign(new Error("Release checksum unavailable"), { code: "CHECKSUM_UNAVAILABLE" });
    }

    return {
      ...(version ? { version } : {}),
      downloadUrl,
      expectedSha256,
      ...(size !== undefined ? { size } : {}),
    };
  }

  function startInstall(): MagpieInstallJob {
    if (installPromise && (
      installJob.phase === "fetching_release"
      || installJob.phase === "downloading"
      || installJob.phase === "verifying"
      || installJob.phase === "installing"
    )) {
      return installJob;
    }

    const assetName = resolveMagpieReleaseAssetName(platform, arch);
    if (!assetName) {
      installJob = {
        phase: "failed",
        downloadedBytes: 0,
        errorCode: "UNSUPPORTED_PLATFORM",
        errorDetail: `Unsupported platform ${platform}/${arch}`,
        installCommand,
      };
      return installJob;
    }

    const controller = new AbortController();
    installAbort = controller;
    installJob = {
      phase: "fetching_release",
      downloadedBytes: 0,
      installCommand,
    };

    const run = async () => {
      const targetPath = managedBinaryPath();
      const binDir = dirname(targetPath);
      const tmpPath = join(binDir, `.magpie.${randomUUID()}.tmp`);
      let tmpCreated = false;

      try {
        const release = await resolveReleaseAndChecksum(assetName, controller.signal);
        if (release.size !== undefined && release.size > MAX_BINARY_BYTES) {
          throw Object.assign(new Error("Release asset exceeds size limit"), { code: "BINARY_TOO_LARGE" });
        }

        installJob = {
          phase: "downloading",
          ...(release.version ? { version: release.version } : {}),
          downloadedBytes: 0,
          ...(release.size !== undefined ? { totalBytes: release.size } : {}),
          installCommand,
        };

        const downloadResp = await fetchImpl(release.downloadUrl, {
          headers: { "user-agent": "alphacode" },
          signal: controller.signal,
        });
        if (!downloadResp.ok || !downloadResp.body) {
          throw Object.assign(new Error(`Download failed with HTTP ${downloadResp.status}`), { code: "DOWNLOAD_FAILED" });
        }
        if (downloadResp.url && !isAllowedDownloadUrl(downloadResp.url)) {
          throw Object.assign(new Error("Unexpected download redirect host"), { code: "UNTRUSTED_REDIRECT" });
        }
        const headerLen = asFiniteNumber(downloadResp.headers.get("content-length"));
        const totalBytes = headerLen ?? release.size;
        if (totalBytes !== undefined && totalBytes > MAX_BINARY_BYTES) {
          throw Object.assign(new Error("Release asset exceeds size limit"), { code: "BINARY_TOO_LARGE" });
        }

        await mkdir(binDir, { recursive: true });
        const handle = await open(tmpPath, "w", 0o600);
        tmpCreated = true;
        const hash = createHash("sha256");
        let downloadedBytes = 0;

        try {
          const reader = downloadResp.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            downloadedBytes += value.byteLength;
            if (downloadedBytes > MAX_BINARY_BYTES) {
              throw Object.assign(new Error("Downloaded binary exceeds size limit"), { code: "BINARY_TOO_LARGE" });
            }
            hash.update(value);
            await handle.write(value);
            installJob = {
              phase: "downloading",
              ...(release.version ? { version: release.version } : {}),
              downloadedBytes,
              ...(totalBytes !== undefined ? { totalBytes } : {}),
              installCommand,
            };
          }
        } finally {
          await handle.close();
        }

        installJob = {
          phase: "verifying",
          ...(release.version ? { version: release.version } : {}),
          downloadedBytes,
          ...(totalBytes !== undefined ? { totalBytes } : {}),
          installCommand,
        };

        const actualSha256 = hash.digest("hex").toLowerCase();
        if (actualSha256 !== release.expectedSha256) {
          throw Object.assign(new Error("Downloaded binary SHA-256 mismatch"), { code: "CHECKSUM_MISMATCH" });
        }

        installJob = {
          phase: "installing",
          ...(release.version ? { version: release.version } : {}),
          downloadedBytes,
          ...(totalBytes !== undefined ? { totalBytes } : {}),
          installCommand,
        };

        if (platform !== "win32") {
          await chmod(tmpPath, 0o755);
        }
        await rename(tmpPath, targetPath);
        tmpCreated = false;

        installJob = {
          phase: "done",
          ...(release.version ? { version: release.version } : {}),
          downloadedBytes,
          ...(totalBytes !== undefined ? { totalBytes } : {}),
          binaryPath: targetPath,
          installCommand,
        };
      } catch (error) {
        if (tmpCreated) {
          await rm(tmpPath, { force: true }).catch(() => undefined);
        }
        if (controller.signal.aborted) {
          installJob = {
            ...installJob,
            phase: "cancelled",
            errorCode: "INSTALL_CANCELLED",
            errorDetail: undefined,
          };
        } else {
          const known = error as { code?: string; message?: string };
          installJob = {
            ...installJob,
            phase: "failed",
            errorCode: known.code ?? "INSTALL_FAILED",
            errorDetail: known.message,
          };
        }
      } finally {
        if (installAbort === controller) {
          installAbort = undefined;
          installPromise = undefined;
        }
      }
    };

    installPromise = run();
    return installJob;
  }

  function cancelInstall(): MagpieInstallJob {
    if (installAbort) {
      installAbort.abort();
      installJob = {
        ...installJob,
        phase: "cancelled",
        errorCode: "INSTALL_CANCELLED",
      };
    }
    return installJob;
  }

  async function startGateway(): Promise<MagpieStatus> {
    const current = await getStatus();
    if (current.state === "running") {
      // Already running (either external or previously started by us). Do not respawn.
      return current;
    }
    if (current.state === "not_installed" || !current.binaryPath) {
      throw fail(409, "MAGPIE_NOT_INSTALLED");
    }

    const child = spawn(current.binaryPath, ["serve"]);
    managedChild = child;
    const expectedOrigin = current.baseURL ? normalizeLoopbackOrigin(current.baseURL) ?? defaultOrigin : defaultOrigin;
    managedOrigin = expectedOrigin;

    let earlyExit = false;
    child.once("exit", () => {
      earlyExit = true;
      if (managedChild === child) {
        managedChild = undefined;
        managedOrigin = undefined;
      }
    });
    child.once("error", () => {
      earlyExit = true;
      if (managedChild === child) {
        managedChild = undefined;
        managedOrigin = undefined;
      }
    });

    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline) {
      if (earlyExit) {
        throw fail(502, "MAGPIE_START_FAILED");
      }
      const models = await probeLoopbackModels(expectedOrigin, 1000);
      if (models !== undefined) {
        return {
          ...current,
          state: "running",
          baseURL: toBaseURL(expectedOrigin),
          managedByApp: true,
        };
      }
      await Bun.sleep(200);
    }

    // Did not become ready in time; terminate the child we spawned so we don't leak it.
    await terminateManagedChild();
    throw fail(504, "MAGPIE_START_TIMEOUT");
  }

  async function terminateManagedChild(): Promise<void> {
    const child = managedChild;
    if (!child) return;
    managedChild = undefined;
    managedOrigin = undefined;
    if (child.exitCode !== null || child.killed) return;

    await new Promise<void>(resolveStop => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(forceTimer);
        resolveStop();
      };
      child.once("exit", done);
      child.once("error", done);
      const forceTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore already exited errors.
        }
        done();
      }, 2000);
      try {
        child.kill("SIGTERM");
      } catch {
        done();
      }
    });
  }

  async function getOverview(): Promise<MagpieOverview> {
    const status = await getStatus();
    const fetchedAt = new Date().toISOString();
    let models: readonly string[] = [];
    let providers: readonly MagpieQuotaProvider[] = [];
    let quotaError: string | undefined;

    const origin = status.baseURL ? normalizeLoopbackOrigin(status.baseURL) : undefined;
    if (status.state === "running" && origin) {
      const [modelsResult, quotasResult] = await Promise.allSettled([
        localFetch(`${origin}/v1/models`, LOOPBACK_API_TIMEOUT_MS).then(async res => {
          if (!res.ok) throw new Error(`HTTP_${res.status}`);
          return parseMagpieModelsPayload(await res.json());
        }),
        localFetch(`${origin}/v1/magpie/quotas`, LOOPBACK_API_TIMEOUT_MS).then(async res => {
          if (!res.ok) throw new Error(`HTTP_${res.status}`);
          return normalizeMagpieQuotasPayload(await res.json());
        }),
      ]);

      if (modelsResult.status === "fulfilled") {
        models = modelsResult.value;
      }
      if (quotasResult.status === "fulfilled") {
        providers = quotasResult.value;
      } else {
        quotaError = "QUOTA_FETCH_FAILED";
      }
    } else if (status.binaryPath) {
      const [modelsCli, quotasCli] = await Promise.allSettled([
        execFile(status.binaryPath, ["models", "--json"], QUOTA_CLI_TIMEOUT_MS).then(res => parseMagpieModelsPayload(parseJsonSafely(res.stdout))),
        execFile(status.binaryPath, ["quota", "--json"], QUOTA_CLI_TIMEOUT_MS).then(res => normalizeMagpieQuotasPayload(parseJsonSafely(res.stdout))),
      ]);
      if (modelsCli.status === "fulfilled") models = modelsCli.value;
      if (quotasCli.status === "fulfilled") providers = quotasCli.value;
      else quotaError = "QUOTA_FETCH_FAILED";
    }

    return {
      status,
      providers,
      models,
      fetchedAt,
      ...(quotaError ? { quotaError } : {}),
    };
  }

  async function connect(input: MagpieConnectInput) {
    const configDir = resolveConfigDir();
    const status = await getStatus();
    const rawUrl = input.baseURL?.trim() || status.baseURL || toBaseURL(defaultOrigin);
    const origin = normalizeLoopbackOrigin(rawUrl);
    if (!origin) throw fail(400, "INVALID_BASE_URL");
    const baseURL = toBaseURL(origin);

    const adapter: ProviderAdapterKind = isAdapter(input.adapter) ? input.adapter : "openai-completions";
    if (adapter === "anthropic-messages") {
      throw fail(400, "CREDENTIAL_REQUIRED");
    }

    let models: readonly ProviderModelSummary[] = [];
    if (Array.isArray(input.models)) {
      models = input.models.map(parseConnectModel);
    } else if (status.state === "running") {
      const discovered = await probeLoopbackModels(origin, LOOPBACK_API_TIMEOUT_MS);
      if (discovered) {
        models = discovered.slice(0, 50).map(id => ({ id }));
      }
    }

    const defaultModelId = typeof input.defaultModelId === "string" && input.defaultModelId.trim()
      ? input.defaultModelId.trim()
      : models[0]?.id;
    if (defaultModelId && (defaultModelId.length > 200 || hasControlBreak(defaultModelId))) {
      throw fail(400, "INVALID_CONFIG");
    }
    if (defaultModelId && !models.some(item => item.id === defaultModelId)) {
      models = [{ id: defaultModelId }, ...models];
    }

    const configEntry: CustomProviderConfig = {
      id: "magpie",
      name: "Magpie",
      adapter,
      baseURL,
      authKind: "none",
      models,
    };

    await upsertCustomProviderConfig(configDir, configEntry, defaultModelId);
    if (defaultModelId) {
      await deps.onDefaultModelChanged?.(defaultModelId, "magpie");
    }
    deps.onChanged?.();
    return buildProviderCatalog(configDir);
  }

  async function close(): Promise<void> {
    if (installAbort) {
      installAbort.abort();
    }
    // Only stop the gateway if AlphaCode itself spawned it.
    await terminateManagedChild();
  }

  return {
    getStatus,
    getInstallJob: () => installJob,
    startInstall,
    cancelInstall,
    startGateway,
    getOverview,
    connect,
    close,
  };
}

export function createMagpieRoutes(options: {
  readonly service: MagpieService;
  readonly configDirectory?: string;
  readonly onChanged?: () => void;
}) {
  const resolveDir = () => options.configDirectory ?? globalConfigDirectory();

  return async (request: Request, url: URL): Promise<Response> => {
    const path = url.pathname;

    if (path === "/api/settings/magpie/status") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(await options.service.getStatus());
    }

    if (path === "/api/settings/magpie/install") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(options.service.startInstall(), { status: 202 });
    }

    if (path === "/api/settings/magpie/install/status") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(options.service.getInstallJob());
    }

    if (path === "/api/settings/magpie/install/cancel") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(options.service.cancelInstall());
    }

    if (path === "/api/settings/magpie/start") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(await options.service.startGateway());
    }

    if (path === "/api/settings/magpie/overview") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(await options.service.getOverview());
    }

    if (path === "/api/settings/magpie/connect") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const catalog = await options.service.connect({
        baseURL: typeof body.baseURL === "string" ? body.baseURL : undefined,
        adapter: isAdapter(body.adapter) ? body.adapter : undefined,
        models: Array.isArray(body.models) ? (body.models as readonly ProviderModelSummary[]) : undefined,
        defaultModelId: typeof body.defaultModelId === "string" ? body.defaultModelId : undefined,
      });
      return Response.json(catalog);
    }

    if (path === "/api/settings/onboarding/dismiss") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const dir = resolveDir();
      await setOnboardingDismissed(dir, true);
      options.onChanged?.();
      return Response.json(await buildProviderCatalog(dir));
    }

    return fail(404, "NOT_FOUND");
  };
}
