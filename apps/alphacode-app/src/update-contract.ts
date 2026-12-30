/**
 * Shared desktop app update state contract.
 * Kept free of Node built-ins so sandboxed preload bundles stay self-contained.
 */

export const APP_UPDATE_STATUSES = [
  "idle",
  "checking",
  "up-to-date",
  "available",
  "downloading",
  "downloaded",
  "error",
] as const;

export type AppUpdateStatus = (typeof APP_UPDATE_STATUSES)[number];

export const APP_UPDATE_ERROR_CODES = [
  "NETWORK_ERROR",
  "RATE_LIMITED",
  "INVALID_RELEASE",
  "NO_ASSET",
  "DOWNLOAD_FAILED",
  "CHECKSUM_MISMATCH",
  "CANCELLED",
] as const;

export type AppUpdateErrorCode = (typeof APP_UPDATE_ERROR_CODES)[number];

export interface AppUpdateState {
  readonly status: AppUpdateStatus;
  readonly currentVersion: string;
  readonly autoCheck: boolean;
  readonly latestVersion?: string;
  readonly releaseName?: string;
  readonly releaseNotes?: string;
  readonly releaseUrl?: string;
  readonly publishedAt?: string;
  readonly assetName?: string;
  readonly assetSize?: number;
  readonly hasDirectDownload: boolean;
  readonly downloadedBytes?: number;
  readonly totalBytes?: number;
  readonly downloadedPath?: string;
  readonly checksumVerified?: boolean;
  readonly lastCheckedAt?: string;
  readonly skippedVersion?: string;
  readonly dismissed: boolean;
  readonly manualCheck: boolean;
  readonly errorCode?: AppUpdateErrorCode;
}

const statusSet = new Set<string>(APP_UPDATE_STATUSES);
const errorCodeSet = new Set<string>(APP_UPDATE_ERROR_CODES);

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === "number" && Number.isFinite(value));
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === "boolean";
}

export function isAppUpdateState(value: unknown): value is AppUpdateState {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.status !== "string" || !statusSet.has(candidate.status)) return false;
  if (typeof candidate.currentVersion !== "string" || !candidate.currentVersion) return false;
  if (typeof candidate.autoCheck !== "boolean") return false;
  if (typeof candidate.hasDirectDownload !== "boolean") return false;
  if (typeof candidate.dismissed !== "boolean") return false;
  if (typeof candidate.manualCheck !== "boolean") return false;
  if (candidate.errorCode !== undefined && (typeof candidate.errorCode !== "string" || !errorCodeSet.has(candidate.errorCode))) {
    return false;
  }
  return (
    isOptionalString(candidate.latestVersion)
    && isOptionalString(candidate.releaseName)
    && isOptionalString(candidate.releaseNotes)
    && isOptionalString(candidate.releaseUrl)
    && isOptionalString(candidate.publishedAt)
    && isOptionalString(candidate.assetName)
    && isOptionalFiniteNumber(candidate.assetSize)
    && isOptionalFiniteNumber(candidate.downloadedBytes)
    && isOptionalFiniteNumber(candidate.totalBytes)
    && isOptionalString(candidate.downloadedPath)
    && isOptionalBoolean(candidate.checksumVerified)
    && isOptionalString(candidate.lastCheckedAt)
    && isOptionalString(candidate.skippedVersion)
  );
}
