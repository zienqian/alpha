import { SessionApiError } from "@/features/sessions/api";
import type { ProviderAdapterKind, ProviderCatalog, ProviderModelSummary } from "./providers-api";

export type MagpieState = "running" | "installed_stopped" | "not_installed";
export type MagpieSource = "user" | "managed" | "http_only";
export type MagpieInstallPhase =
  | "idle"
  | "fetching_release"
  | "downloading"
  | "verifying"
  | "installing"
  | "done"
  | "failed"
  | "cancelled";

export interface MagpieStatus {
  readonly state: MagpieState;
  readonly binaryPath?: string;
  readonly source?: MagpieSource;
  readonly version?: string;
  readonly baseURL?: string;
  readonly managedByApp: boolean;
  readonly alreadyConnected: boolean;
  readonly installCommand: string;
}

export interface MagpieInstallJob {
  readonly phase: MagpieInstallPhase;
  readonly version?: string;
  readonly downloadedBytes: number;
  readonly totalBytes?: number;
  readonly binaryPath?: string;
  readonly errorCode?: string;
  readonly errorDetail?: string;
  readonly installCommand: string;
}

export interface MagpieQuotaWindow {
  readonly label?: string;
  readonly used?: number;
  readonly limit?: number;
  readonly remaining?: number;
  readonly remainingPercent?: number;
  readonly unit?: string;
  readonly resetsAt?: string;
  readonly runsOutAt?: string;
}

export interface MagpieQuotaProvider {
  readonly provider: string;
  readonly name: string;
  readonly kind?: string;
  readonly account?: string;
  readonly status: "ok" | "limited" | "error";
  readonly error?: string;
  readonly readAt?: string;
  readonly windows: readonly MagpieQuotaWindow[];
}

export interface MagpieOverview {
  readonly status: MagpieStatus;
  readonly providers: readonly MagpieQuotaProvider[];
  readonly models: readonly string[];
  readonly fetchedAt: string;
  readonly quotaError?: string;
}

export interface MagpieConnectInput {
  readonly baseURL?: string;
  readonly adapter?: ProviderAdapterKind;
  readonly models?: readonly ProviderModelSummary[];
  readonly defaultModelId?: string;
}

async function requestJson<T>(
  path: string,
  signal: AbortSignal,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
): Promise<T> {
  const response = await fetch(path, {
    method,
    signal,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({})) as { code?: string };
    throw new SessionApiError(response.status, errorBody.code ?? `HTTP_${response.status}`);
  }
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new SessionApiError(response.status, "API_UNAVAILABLE");
  }
  return await response.json() as T;
}

export const magpieStatusQueryKey = ["settings", "magpie", "status"] as const;
export const magpieOverviewQueryKey = ["settings", "magpie", "overview"] as const;

export function getMagpieStatus(signal: AbortSignal): Promise<MagpieStatus> {
  return requestJson<MagpieStatus>("/api/settings/magpie/status", signal);
}

export function startMagpieInstall(): Promise<MagpieInstallJob> {
  return requestJson<MagpieInstallJob>("/api/settings/magpie/install", AbortSignal.timeout(10_000), {}, "POST");
}

export function getMagpieInstallStatus(signal: AbortSignal): Promise<MagpieInstallJob> {
  return requestJson<MagpieInstallJob>("/api/settings/magpie/install/status", signal);
}

export function cancelMagpieInstall(): Promise<MagpieInstallJob> {
  return requestJson<MagpieInstallJob>("/api/settings/magpie/install/cancel", AbortSignal.timeout(10_000), {}, "POST");
}

export function startMagpieGateway(): Promise<MagpieStatus> {
  return requestJson<MagpieStatus>("/api/settings/magpie/start", AbortSignal.timeout(15_000), {}, "POST");
}

export function getMagpieOverview(signal: AbortSignal): Promise<MagpieOverview> {
  return requestJson<MagpieOverview>("/api/settings/magpie/overview", signal);
}

export function connectMagpie(input: MagpieConnectInput = {}): Promise<ProviderCatalog> {
  return requestJson<ProviderCatalog>("/api/settings/magpie/connect", AbortSignal.timeout(15_000), input, "POST");
}

export function dismissOnboarding(): Promise<ProviderCatalog> {
  return requestJson<ProviderCatalog>("/api/settings/onboarding/dismiss", AbortSignal.timeout(10_000), {}, "POST");
}

export function pickPrimaryQuotaWindow(provider: MagpieQuotaProvider): MagpieQuotaWindow | undefined {
  if (provider.windows.length === 0) return undefined;
  const withPercent = provider.windows.filter(win => win.remainingPercent !== undefined);
  if (withPercent.length > 0) {
    return withPercent.reduce((lowest, item) =>
      (item.remainingPercent ?? 100) < (lowest.remainingPercent ?? 100) ? item : lowest,
    );
  }
  return provider.windows[0];
}

export function matchQuotaProviderForModel(
  modelId: string,
  providers: readonly MagpieQuotaProvider[],
): MagpieQuotaProvider | undefined {
  const slash = modelId.indexOf("/");
  if (slash <= 0) return undefined;
  const prefix = modelId.slice(0, slash).toLowerCase();
  return providers.find(item => {
    const key = item.provider.toLowerCase();
    const name = item.name.toLowerCase();
    return key === prefix || name === prefix || key.startsWith(`${prefix}-`) || key.startsWith(`${prefix}_`);
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatResetTimeRemaining(isoDate?: string): string | undefined {
  if (!isoDate) return undefined;
  const target = Date.parse(isoDate);
  if (!Number.isFinite(target)) return undefined;
  const diffMs = target - Date.now();
  if (diffMs <= 0) return undefined;
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}
