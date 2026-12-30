import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AppUpdateErrorCode, AppUpdateState } from "./update-contract";

export const DEFAULT_UPDATE_ENDPOINT = "https://api.github.com/repos/zienqian/alpha/releases/latest";
export const DEFAULT_STARTUP_CHECK_DELAY_MS = 5_000;
export const DEFAULT_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_FOCUS_CHECK_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const FAILED_RETRY_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
const MAX_REDIRECTS = 5;
const MAX_RELEASE_NOTES_LENGTH = 32_768;
const CHECK_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const PROGRESS_EMIT_INTERVAL_MS = 100;

const SUPPORTED_TARGETS = new Set(["win32-x64", "darwin-arm64", "darwin-x64", "linux-x64"]);
const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parseStableVersion(raw: string): string | undefined {
  const trimmed = raw.trim();
  const normalized = trimmed.startsWith("v") || trimmed.startsWith("V") ? trimmed.slice(1) : trimmed;
  if (!STABLE_VERSION.test(normalized)) return undefined;
  const parts = normalized.split(".").map(Number);
  if (parts.some(part => !Number.isSafeInteger(part))) return undefined;
  return normalized;
}

export function compareVersions(a: string, b: string): number {
  const left = parseStableVersion(a);
  const right = parseStableVersion(b);
  if (!left || !right) throw new Error(`Invalid stable version comparison: "${a}" vs "${b}"`);
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const l = leftParts[i] ?? 0;
    const r = rightParts[i] ?? 0;
    if (l !== r) return l - r;
  }
  return 0;
}

export function platformAssetNames(platform: NodeJS.Platform, arch: string): readonly string[] {
  const target = `${platform}-${arch}`;
  if (!SUPPORTED_TARGETS.has(target)) return [];
  if (platform === "darwin") {
    return [`alphacode-app-${target}.dmg`, `alphacode-app-${target}.tar.gz`];
  }
  return [`alphacode-app-${target}.tar.gz`];
}

export function platformAssetName(platform: NodeJS.Platform, arch: string): string | undefined {
  return platformAssetNames(platform, arch)[0];
}

export function parseSha256Sums(content: string, assetName: string): string | undefined {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match || !match[1] || !match[2]) continue;
    const digest = match[1].toLowerCase();
    const file = match[2].trim();
    if (file === assetName) return digest;
  }
  return undefined;
}

function isLoopbackHttp(url: URL): boolean {
  return url.protocol === "http:" && url.hostname === "127.0.0.1" && Boolean(url.port);
}

export function resolveUpdateEndpoint(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_UPDATE_ENDPOINT;
  try {
    const url = new URL(trimmed);
    if (url.username || url.password) return DEFAULT_UPDATE_ENDPOINT;
    if (url.protocol === "https:" || isLoopbackHttp(url)) return url.href;
  } catch { /* Fall back to default endpoint on malformed override. */ }
  return DEFAULT_UPDATE_ENDPOINT;
}

export function isAllowedUpdateURL(raw: string, endpoint: string): string | undefined {
  try {
    const candidate = new URL(raw);
    if (candidate.username || candidate.password) return undefined;
    if (candidate.protocol === "https:") return candidate.href;
    const base = new URL(endpoint);
    if (isLoopbackHttp(base) && isLoopbackHttp(candidate) && candidate.origin === base.origin) {
      return candidate.href;
    }
  } catch { /* Reject invalid URLs. */ }
  return undefined;
}

export function deriveGitHubWebLatestUrl(endpoint: string): string | undefined {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.hostname !== "api.github.com") return undefined;
    const match = /^\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases\/latest\/?$/.exec(url.pathname);
    if (!match || !match[1] || !match[2]) return undefined;
    return `https://github.com/${match[1]}/${match[2]}/releases/latest`;
  } catch {
    return undefined;
  }
}

export function parseGitHubReleaseTagFromUrl(rawUrl: string): string | undefined {
  try {
    const url = new URL(rawUrl);
    const match = /\/releases\/tag\/([^/?#]+)\/?$/.exec(url.pathname);
    if (!match || !match[1]) return undefined;
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

export interface ParsedRelease {
  readonly version: string;
  readonly releaseName?: string;
  readonly releaseNotes?: string;
  readonly releaseUrl?: string;
  readonly publishedAt?: string;
  readonly assetName?: string;
  readonly assetSize?: number;
  readonly assetDownloadUrl?: string;
  readonly checksumAssetUrl?: string;
}

export function parseGitHubRelease(
  payload: unknown,
  platform: NodeJS.Platform,
  arch: string,
  endpoint: string,
): ParsedRelease | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const data = payload as Record<string, unknown>;
  if (data.draft === true || data.prerelease === true) return undefined;
  if (typeof data.tag_name !== "string") return undefined;
  const version = parseStableVersion(data.tag_name);
  if (!version) return undefined;

  const releaseName = typeof data.name === "string" && data.name.trim() ? data.name.trim() : `AlphaCode v${version}`;
  const rawBody = typeof data.body === "string" ? data.body.trim() : "";
  const releaseNotes = rawBody ? rawBody.slice(0, MAX_RELEASE_NOTES_LENGTH) : undefined;
  const releaseUrl = typeof data.html_url === "string" ? isAllowedUpdateURL(data.html_url, endpoint) : undefined;
  const publishedAt = typeof data.published_at === "string" && data.published_at.trim() ? data.published_at.trim() : undefined;

  const preferredAssets = platformAssetNames(platform, arch);
  let assetPriority = Number.POSITIVE_INFINITY;
  let assetName: string | undefined;
  let assetSize: number | undefined;
  let assetDownloadUrl: string | undefined;
  let checksumAssetUrl: string | undefined;

  if (Array.isArray(data.assets)) {
    for (const item of data.assets) {
      if (!item || typeof item !== "object") continue;
      const asset = item as Record<string, unknown>;
      const name = typeof asset.name === "string" ? asset.name : undefined;
      const rawUrl = typeof asset.browser_download_url === "string" ? asset.browser_download_url : undefined;
      const safeUrl = rawUrl ? isAllowedUpdateURL(rawUrl, endpoint) : undefined;
      if (!name || !safeUrl) continue;
      const priority = preferredAssets.indexOf(name);
      if (priority >= 0 && priority < assetPriority) {
        assetPriority = priority;
        assetName = name;
        assetDownloadUrl = safeUrl;
        assetSize = typeof asset.size === "number" && Number.isFinite(asset.size) && asset.size >= 0 ? asset.size : undefined;
      } else if (name === "SHA256SUMS") {
        checksumAssetUrl = safeUrl;
      }
    }
  }

  return {
    version,
    releaseName,
    releaseNotes,
    releaseUrl,
    publishedAt,
    assetName,
    assetSize,
    assetDownloadUrl,
    checksumAssetUrl,
  };
}

interface PersistedUpdaterPreferences {
  autoCheck: boolean;
  skippedVersion?: string;
  lastCheckedAt?: string;
  etag?: string;
  cachedRelease?: ParsedRelease;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface AppUpdaterOptions {
  readonly currentVersion: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly userDataDir: string;
  readonly downloadsDir: string;
  readonly endpoint?: string;
  readonly fallbackEndpoint?: string;
  readonly startupDelayMs?: number;
  readonly checkIntervalMs?: number;
  readonly fetch?: FetchLike;
  readonly openExternal?: (url: string) => Promise<void> | void;
  readonly showItemInFolder?: (filePath: string) => void;
  readonly onDiagnostic?: (message: string) => void;
  readonly now?: () => number;
}

export interface AppUpdater {
  getState(): AppUpdateState;
  subscribe(listener: (state: AppUpdateState) => void): () => void;
  startAutoCheck(): void;
  stopAutoCheck(): void;
  checkForUpdates(options?: { manual?: boolean; minIntervalMs?: number }): Promise<AppUpdateState>;
  downloadUpdate(): Promise<AppUpdateState>;
  cancelDownload(): Promise<AppUpdateState>;
  openReleasePage(): Promise<boolean>;
  revealDownload(): boolean;
  dismiss(): AppUpdateState;
  skipVersion(): AppUpdateState;
  setAutoCheck(enabled: boolean): AppUpdateState;
  dispose(): void;
}

async function fetchWithSafeRedirects(
  fetchFn: FetchLike,
  initialUrl: string,
  init: RequestInit,
  endpoint: string,
): Promise<Response> {
  let currentUrl = isAllowedUpdateURL(initialUrl, endpoint);
  if (!currentUrl) throw new Error("DISALLOWED_UPDATE_URL");
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetchFn(currentUrl, { ...init, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return response;
      const resolved = new URL(location, currentUrl).href;
      const safe = isAllowedUpdateURL(resolved, endpoint);
      if (!safe) {
        try { await response.body?.cancel(); } catch { /* Best-effort cancel. */ }
        throw new Error("DISALLOWED_UPDATE_REDIRECT");
      }
      try { await response.body?.cancel(); } catch { /* Best-effort cancel. */ }
      currentUrl = safe;
      continue;
    }
    return response;
  }
  throw new Error("TOO_MANY_REDIRECTS");
}

function readPreferences(stateFile: string, endpoint: string): { prefs: PersistedUpdaterPreferences; corrupt: boolean } {
  const defaults: PersistedUpdaterPreferences = { autoCheck: true };
  if (!existsSync(stateFile)) return { prefs: defaults, corrupt: false };
  try {
    const raw = JSON.parse(readFileSync(stateFile, "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return { prefs: defaults, corrupt: true };
    const record = raw as Record<string, unknown>;
    const autoCheck = typeof record.autoCheck === "boolean" ? record.autoCheck : true;
    const skippedVersion = typeof record.skippedVersion === "string" ? parseStableVersion(record.skippedVersion) : undefined;
    const lastCheckedAt = typeof record.lastCheckedAt === "string" ? record.lastCheckedAt : undefined;
    const etag = typeof record.etag === "string" && record.etag.trim() ? record.etag.trim() : undefined;
    let cachedRelease: ParsedRelease | undefined;
    if (record.cachedRelease && typeof record.cachedRelease === "object") {
      const cached = record.cachedRelease as Record<string, unknown>;
      const version = typeof cached.version === "string" ? parseStableVersion(cached.version) : undefined;
      if (version) {
        const assetDownloadUrl = typeof cached.assetDownloadUrl === "string" ? isAllowedUpdateURL(cached.assetDownloadUrl, endpoint) : undefined;
        const checksumAssetUrl = typeof cached.checksumAssetUrl === "string" ? isAllowedUpdateURL(cached.checksumAssetUrl, endpoint) : undefined;
        const releaseUrl = typeof cached.releaseUrl === "string" ? isAllowedUpdateURL(cached.releaseUrl, endpoint) : undefined;
        cachedRelease = {
          version,
          releaseName: typeof cached.releaseName === "string" ? cached.releaseName : undefined,
          releaseNotes: typeof cached.releaseNotes === "string" ? cached.releaseNotes.slice(0, MAX_RELEASE_NOTES_LENGTH) : undefined,
          releaseUrl,
          publishedAt: typeof cached.publishedAt === "string" ? cached.publishedAt : undefined,
          assetName: typeof cached.assetName === "string" ? cached.assetName : undefined,
          assetSize: typeof cached.assetSize === "number" && Number.isFinite(cached.assetSize) ? cached.assetSize : undefined,
          assetDownloadUrl,
          checksumAssetUrl,
        };
      }
    }
    return { prefs: { autoCheck, skippedVersion, lastCheckedAt, etag, cachedRelease }, corrupt: false };
  } catch {
    return { prefs: defaults, corrupt: true };
  }
}

export function createAppUpdater(options: AppUpdaterOptions): AppUpdater {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const endpoint = resolveUpdateEndpoint(options.endpoint);
  const fallbackEndpoint = options.fallbackEndpoint
    ? isAllowedUpdateURL(options.fallbackEndpoint, endpoint)
    : deriveGitHubWebLatestUrl(endpoint);
  const fetchFn: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const onDiagnostic = options.onDiagnostic;
  const now = options.now ?? (() => Date.now());
  const startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_CHECK_DELAY_MS;
  const checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
  const normalizedCurrentVersion = parseStableVersion(options.currentVersion) ?? options.currentVersion;
  const stateFile = join(options.userDataDir, "updater.json");

  const loaded = readPreferences(stateFile, endpoint);
  const prefs: PersistedUpdaterPreferences = loaded.prefs;
  let hadCorruptFile = loaded.corrupt;

  let currentRelease: ParsedRelease | undefined;
  let disposed = false;
  let autoCheckRunning = false;
  let lastAttemptAt: number | undefined;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let intervalTimer: ReturnType<typeof setInterval> | undefined;
  let activeCheck: Promise<AppUpdateState> | undefined;
  let activeCheckManual = false;
  let activeCheckAbort: AbortController | undefined;
  let activeDownload: Promise<AppUpdateState> | undefined;
  let activeDownloadAbort: AbortController | undefined;
  let activePartFile: string | undefined;

  const listeners = new Set<(state: AppUpdateState) => void>();

  let state: AppUpdateState = {
    status: "idle",
    currentVersion: normalizedCurrentVersion,
    autoCheck: prefs.autoCheck,
    hasDirectDownload: false,
    lastCheckedAt: prefs.lastCheckedAt,
    skippedVersion: prefs.skippedVersion,
    dismissed: false,
    manualCheck: false,
  };

  function persistPreferences() {
    try {
      mkdirSync(dirname(stateFile), { recursive: true });
      if (hadCorruptFile && existsSync(stateFile)) {
        try { renameSync(stateFile, `${stateFile}.corrupt`); } catch { /* Best-effort preservation. */ }
        hadCorruptFile = false;
      }
      writeFileSync(stateFile, JSON.stringify(prefs, null, 2));
    } catch { /* Preference persistence must never interrupt app operation. */ }
  }

  function setState(next: AppUpdateState) {
    if (disposed) return;
    state = next;
    for (const listener of listeners) {
      try { listener(state); } catch { /* Isolate observer failures. */ }
    }
  }

  function buildReleaseFields(release: ParsedRelease) {
    return {
      latestVersion: release.version,
      releaseName: release.releaseName,
      releaseNotes: release.releaseNotes,
      releaseUrl: release.releaseUrl,
      publishedAt: release.publishedAt,
      assetName: release.assetName,
      assetSize: release.assetSize,
      hasDirectDownload: Boolean(release.assetDownloadUrl),
    };
  }

  function clearTimers() {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = undefined;
    }
  }

  function scheduleTimers() {
    clearTimers();
    if (disposed || !autoCheckRunning || !prefs.autoCheck) return;
    if (startupDelayMs >= 0) {
      startupTimer = setTimeout(() => {
        startupTimer = undefined;
        if (!disposed && autoCheckRunning && prefs.autoCheck) {
          void checkForUpdates({ manual: false });
        }
      }, startupDelayMs);
      startupTimer.unref?.();
    }
    if (checkIntervalMs > 0) {
      intervalTimer = setInterval(() => {
        if (!disposed && autoCheckRunning && prefs.autoCheck) {
          void checkForUpdates({ manual: false });
        }
      }, checkIntervalMs);
      intervalTimer.unref?.();
    }
  }

  function applyCheckedRelease(release: ParsedRelease, manual: boolean, checkedAt: string, previousDownloadedPath?: string): AppUpdateState {
    prefs.lastCheckedAt = checkedAt;
    prefs.cachedRelease = release;
    persistPreferences();

    const currentValid = parseStableVersion(normalizedCurrentVersion);
    const hasUpdate = currentValid ? compareVersions(release.version, currentValid) > 0 : false;
    if (!hasUpdate) {
      currentRelease = undefined;
      setState({
        status: "up-to-date",
        currentVersion: normalizedCurrentVersion,
        autoCheck: prefs.autoCheck,
        latestVersion: release.version,
        releaseName: release.releaseName,
        releaseNotes: release.releaseNotes,
        releaseUrl: release.releaseUrl,
        publishedAt: release.publishedAt,
        hasDirectDownload: false,
        lastCheckedAt: checkedAt,
        skippedVersion: prefs.skippedVersion,
        dismissed: false,
        manualCheck: manual,
      });
      return state;
    }

    currentRelease = release;
    if (
      previousDownloadedPath
      && state.latestVersion === release.version
      && existsSync(previousDownloadedPath)
    ) {
      setState({
        status: "downloaded",
        currentVersion: normalizedCurrentVersion,
        autoCheck: prefs.autoCheck,
        ...buildReleaseFields(release),
        downloadedBytes: state.downloadedBytes,
        totalBytes: state.totalBytes,
        downloadedPath: previousDownloadedPath,
        checksumVerified: state.checksumVerified,
        lastCheckedAt: checkedAt,
        skippedVersion: prefs.skippedVersion,
        dismissed: false,
        manualCheck: manual,
      });
      return state;
    }

    const isSkipped = !manual && prefs.skippedVersion === release.version;
    const sameVersionAlreadyDismissed = !manual && state.latestVersion === release.version && state.dismissed;
    setState({
      status: "available",
      currentVersion: normalizedCurrentVersion,
      autoCheck: prefs.autoCheck,
      ...buildReleaseFields(release),
      lastCheckedAt: checkedAt,
      skippedVersion: prefs.skippedVersion,
      dismissed: isSkipped || sameVersionAlreadyDismissed,
      manualCheck: manual,
    });
    return state;
  }

  async function fetchGitHubWebReleaseFallback(
    fallbackUrl: string,
    signal: AbortSignal,
  ): Promise<ParsedRelease | undefined> {
    const safeFallback = isAllowedUpdateURL(fallbackUrl, endpoint);
    if (!safeFallback) return undefined;
    try {
      const response = await fetchFn(safeFallback, {
        method: "GET",
        headers: {
          Accept: "text/html,application/json",
          "User-Agent": `AlphaCode/${normalizedCurrentVersion}`,
        },
        cache: "no-store",
        redirect: "manual",
        signal,
      });

      let rawTag: string | undefined;
      let releaseUrl: string | undefined;

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        try { await response.body?.cancel(); } catch { /* Best-effort cancel. */ }
        if (!location) return undefined;
        const resolved = isAllowedUpdateURL(new URL(location, safeFallback).href, endpoint);
        if (!resolved) return undefined;
        rawTag = parseGitHubReleaseTagFromUrl(resolved);
        releaseUrl = resolved;
      } else if (response.ok) {
        try {
          const body = await response.json() as Record<string, unknown>;
          if (typeof body.tag_name === "string") {
            rawTag = body.tag_name.trim();
            const base = safeFallback.replace(/\/releases\/latest\/?$/, "");
            releaseUrl = isAllowedUpdateURL(`${base}/releases/tag/${encodeURIComponent(rawTag)}`, endpoint);
          }
        } catch {
          return undefined;
        }
      } else {
        try { await response.body?.cancel(); } catch { /* Best-effort cancel. */ }
        return undefined;
      }

      if (!rawTag) return undefined;
      const version = parseStableVersion(rawTag);
      if (!version) return undefined;

      const cachedSameVersion = prefs.cachedRelease?.version === version ? prefs.cachedRelease : undefined;
      let assetName = cachedSameVersion?.assetName;
      let assetDownloadUrl = cachedSameVersion?.assetDownloadUrl;
      let checksumAssetUrl = cachedSameVersion?.checksumAssetUrl;

      const downloadBaseRaw = releaseUrl
        ? releaseUrl.replace(/\/releases\/tag\/[^/?#]+\/?$/, `/releases/download/${encodeURIComponent(rawTag)}`)
        : undefined;
      const downloadBase = downloadBaseRaw ? isAllowedUpdateURL(downloadBaseRaw, endpoint) : undefined;

      if (downloadBase && (!assetDownloadUrl || !checksumAssetUrl)) {
        const sumsUrl = isAllowedUpdateURL(`${downloadBase}/SHA256SUMS`, endpoint);
        if (sumsUrl) {
          try {
            const sumResponse = await fetchWithSafeRedirects(
              fetchFn,
              sumsUrl,
              {
                method: "GET",
                headers: { "User-Agent": `AlphaCode/${normalizedCurrentVersion}` },
                cache: "no-store",
                signal,
              },
              endpoint,
            );
            if (sumResponse.ok) {
              const sumText = await sumResponse.text();
              checksumAssetUrl = sumsUrl;
              for (const candidate of platformAssetNames(platform, arch)) {
                if (parseSha256Sums(sumText, candidate)) {
                  const candidateUrl = isAllowedUpdateURL(`${downloadBase}/${candidate}`, endpoint);
                  if (candidateUrl) {
                    assetName = candidate;
                    assetDownloadUrl = candidateUrl;
                    break;
                  }
                }
              }
            } else {
              try { await sumResponse.body?.cancel(); } catch { /* Best-effort cancel. */ }
            }
          } catch { /* Still surface the release page link if SHA256SUMS probe fails. */ }
        }
      }

      return {
        version,
        releaseName: cachedSameVersion?.releaseName ?? `AlphaCode v${version}`,
        releaseNotes: cachedSameVersion?.releaseNotes,
        releaseUrl: releaseUrl ?? cachedSameVersion?.releaseUrl,
        publishedAt: cachedSameVersion?.publishedAt,
        assetName,
        assetSize: cachedSameVersion?.assetSize,
        assetDownloadUrl,
        checksumAssetUrl,
      };
    } catch {
      return undefined;
    }
  }

  async function checkForUpdates(checkOptions?: { manual?: boolean; minIntervalMs?: number }): Promise<AppUpdateState> {
    if (disposed) return state;
    const manual = Boolean(checkOptions?.manual);

    // Never interrupt an active or finished download with a background check.
    if (state.status === "downloading" || (!manual && state.status === "downloaded")) {
      return state;
    }

    if (!manual && checkOptions?.minIntervalMs !== undefined && checkOptions.minIntervalMs > 0) {
      if (!prefs.autoCheck || startupTimer) return state;
      const currentMs = now();
      const lastCheckedMs = prefs.lastCheckedAt ? Date.parse(prefs.lastCheckedAt) : Number.NaN;
      if (Number.isFinite(lastCheckedMs) && currentMs >= lastCheckedMs && currentMs - lastCheckedMs < checkOptions.minIntervalMs) {
        return state;
      }
      const retryCooldown = Math.min(checkOptions.minIntervalMs, FAILED_RETRY_COOLDOWN_MS);
      if (lastAttemptAt !== undefined && currentMs >= lastAttemptAt && currentMs - lastAttemptAt < retryCooldown) {
        return state;
      }
    }

    if (activeCheck) {
      if (manual && !activeCheckManual) {
        activeCheckManual = true;
        setState({ ...state, manualCheck: true });
      }
      return activeCheck;
    }

    lastAttemptAt = now();
    const previousState = state;
    activeCheckManual = manual;
    const abortController = new AbortController();
    activeCheckAbort = abortController;

    setState({
      ...state,
      status: "checking",
      manualCheck: manual,
      errorCode: undefined,
    });

    const run = (async (): Promise<AppUpdateState> => {
      const timeout = setTimeout(() => abortController.abort(), CHECK_TIMEOUT_MS);
      timeout.unref?.();
      const tryFallback = async (reason: string): Promise<AppUpdateState | undefined> => {
        if (!fallbackEndpoint || disposed) return undefined;
        onDiagnostic?.(`Primary update check failed (${reason}); trying GitHub web fallback.`);
        const fallbackRelease = await fetchGitHubWebReleaseFallback(fallbackEndpoint, abortController.signal);
        if (disposed || !fallbackRelease) return undefined;
        if (prefs.cachedRelease?.version !== fallbackRelease.version) {
          prefs.etag = undefined;
        }
        const checkedAt = new Date(now()).toISOString();
        return applyCheckedRelease(fallbackRelease, activeCheckManual, checkedAt, previousState.downloadedPath);
      };
      try {
        const headers: Record<string, string> = {
          Accept: "application/vnd.github+json",
          "User-Agent": `AlphaCode/${normalizedCurrentVersion}`,
        };
        if (prefs.etag && prefs.cachedRelease) {
          headers["If-None-Match"] = prefs.etag;
        }
        const response = await fetchWithSafeRedirects(
          fetchFn,
          endpoint,
          { method: "GET", headers, cache: "no-store", signal: abortController.signal },
          endpoint,
        );
        if (disposed) return state;
        const checkedAt = new Date(now()).toISOString();

        if (response.status === 304 && prefs.cachedRelease) {
          return applyCheckedRelease(prefs.cachedRelease, activeCheckManual, checkedAt, previousState.downloadedPath);
        }

        if (response.status === 403 || response.status === 429) {
          const recovered = await tryFallback(`HTTP ${response.status}`);
          if (recovered) return recovered;
          onDiagnostic?.(`Update check rate-limited (HTTP ${response.status}).`);
          return handleCheckFailure("RATE_LIMITED", previousState);
        }
        if (!response.ok) {
          const recovered = await tryFallback(`HTTP ${response.status}`);
          if (recovered) return recovered;
          onDiagnostic?.(`Update check failed with HTTP ${response.status}.`);
          return handleCheckFailure("NETWORK_ERROR", previousState);
        }

        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          onDiagnostic?.("Update check returned invalid JSON.");
          return handleCheckFailure("INVALID_RELEASE", previousState);
        }

        const parsed = parseGitHubRelease(payload, platform, arch, endpoint);
        if (!parsed) {
          onDiagnostic?.("Update check returned an unrecognized release payload.");
          return handleCheckFailure("INVALID_RELEASE", previousState);
        }

        const nextEtag = response.headers.get("etag");
        if (nextEtag) prefs.etag = nextEtag;
        return applyCheckedRelease(parsed, activeCheckManual, checkedAt, previousState.downloadedPath);
      } catch (error) {
        if (disposed) return state;
        const reason = error instanceof Error ? error.message : "NETWORK_ERROR";
        const recovered = await tryFallback(reason);
        if (recovered) return recovered;
        onDiagnostic?.(`Update check error: ${reason}`);
        return handleCheckFailure("NETWORK_ERROR", previousState);
      } finally {
        clearTimeout(timeout);
        if (activeCheckAbort === abortController) activeCheckAbort = undefined;
        activeCheck = undefined;
      }
    })();

    activeCheck = run;
    return run;
  }

  function handleCheckFailure(errorCode: AppUpdateErrorCode, previousState: AppUpdateState): AppUpdateState {
    if (!activeCheckManual) {
      // Automatic background checks fail silently so offline users are never nagged.
      setState({
        ...previousState,
        autoCheck: prefs.autoCheck,
        skippedVersion: prefs.skippedVersion,
        manualCheck: false,
      });
      return state;
    }
    setState({
      ...previousState,
      status: "error",
      autoCheck: prefs.autoCheck,
      skippedVersion: prefs.skippedVersion,
      manualCheck: true,
      errorCode,
    });
    return state;
  }

  async function downloadUpdate(): Promise<AppUpdateState> {
    if (disposed) return state;
    if (activeDownload) return activeDownload;
    if (!currentRelease || !currentRelease.assetDownloadUrl || !currentRelease.assetName) {
      setState({
        ...state,
        status: "error",
        errorCode: "NO_ASSET",
      });
      return state;
    }
    if (state.status !== "available" && state.status !== "error") {
      return state;
    }

    const release = currentRelease;
    const downloadUrl = release.assetDownloadUrl;
    const assetName = release.assetName;
    if (!downloadUrl || !assetName) {
      setState({
        ...state,
        status: "error",
        errorCode: "NO_ASSET",
      });
      return state;
    }
    const versionedFilename = assetName.replace(/(\.tar\.gz|\.dmg)$/, `-v${release.version}$1`);
    const finalPath = join(options.downloadsDir, versionedFilename);
    const partPath = `${finalPath}.part`;

    const abortController = new AbortController();
    activeDownloadAbort = abortController;
    activePartFile = partPath;

    setState({
      status: "downloading",
      currentVersion: normalizedCurrentVersion,
      autoCheck: prefs.autoCheck,
      ...buildReleaseFields(release),
      downloadedBytes: 0,
      totalBytes: release.assetSize,
      lastCheckedAt: prefs.lastCheckedAt,
      skippedVersion: prefs.skippedVersion,
      dismissed: false,
      manualCheck: state.manualCheck,
    });

    const run = (async (): Promise<AppUpdateState> => {
      const timeout = setTimeout(() => abortController.abort(), DOWNLOAD_TIMEOUT_MS);
      timeout.unref?.();
      let stream: ReturnType<typeof createWriteStream> | undefined;
      try {
        await mkdir(options.downloadsDir, { recursive: true });
        const response = await fetchWithSafeRedirects(
          fetchFn,
          downloadUrl,
          {
            method: "GET",
            headers: { "User-Agent": `AlphaCode/${normalizedCurrentVersion}` },
            signal: abortController.signal,
          },
          endpoint,
        );
        if (!response.ok || !response.body) {
          throw new Error("DOWNLOAD_FAILED");
        }

        const headerLength = Number.parseInt(response.headers.get("content-length") ?? "", 10);
        const totalBytes = Number.isFinite(headerLength) && headerLength > 0 ? headerLength : release.assetSize;

        const writeStream = createWriteStream(partPath);
        stream = writeStream;
        const streamError = new Promise<never>((_resolve, reject) => {
          writeStream.once("error", reject);
        });
        const hash = createHash("sha256");
        const reader = response.body.getReader();
        let downloadedBytes = 0;
        let lastEmit = now();

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (abortController.signal.aborted || disposed) {
              throw new Error("CANCELLED");
            }
            hash.update(value);
            downloadedBytes += value.byteLength;
            if (!writeStream.write(value)) {
              await Promise.race([
                new Promise<void>(resolve => writeStream.once("drain", resolve)),
                streamError,
              ]);
            }
            const currentMs = now();
            if (currentMs - lastEmit >= PROGRESS_EMIT_INTERVAL_MS) {
              lastEmit = currentMs;
              setState({
                ...state,
                status: "downloading",
                downloadedBytes,
                totalBytes,
              });
            }
          }
        } finally {
          reader.releaseLock();
        }

        await new Promise<void>((resolve, reject) => {
          writeStream.once("error", reject);
          writeStream.end(() => resolve());
        });
        stream = undefined;

        if (abortController.signal.aborted || disposed) {
          throw new Error("CANCELLED");
        }

        const actualDigest = hash.digest("hex").toLowerCase();
        let checksumVerified = false;
        if (release.checksumAssetUrl) {
          const sumResponse = await fetchWithSafeRedirects(
            fetchFn,
            release.checksumAssetUrl,
            {
              method: "GET",
              headers: { "User-Agent": `AlphaCode/${normalizedCurrentVersion}` },
              signal: abortController.signal,
            },
            endpoint,
          );
          if (!sumResponse.ok) {
            throw new Error("CHECKSUM_MISMATCH");
          }
          const sumText = await sumResponse.text();
          const expectedDigest = parseSha256Sums(sumText, assetName);
          if (!expectedDigest || expectedDigest !== actualDigest) {
            throw new Error("CHECKSUM_MISMATCH");
          }
          checksumVerified = true;
        }

        await rename(partPath, finalPath);
        activePartFile = undefined;

        setState({
          status: "downloaded",
          currentVersion: normalizedCurrentVersion,
          autoCheck: prefs.autoCheck,
          ...buildReleaseFields(release),
          downloadedBytes,
          totalBytes: totalBytes ?? downloadedBytes,
          downloadedPath: finalPath,
          checksumVerified,
          lastCheckedAt: prefs.lastCheckedAt,
          skippedVersion: prefs.skippedVersion,
          dismissed: false,
          manualCheck: state.manualCheck,
        });
        return state;
      } catch (error) {
        if (stream) {
          stream.destroy();
        }
        await rm(partPath, { force: true }).catch(() => undefined);
        activePartFile = undefined;

        if (disposed) return state;

        const message = error instanceof Error ? error.message : "DOWNLOAD_FAILED";
        if (abortController.signal.aborted || message === "CANCELLED") {
          setState({
            status: "available",
            currentVersion: normalizedCurrentVersion,
            autoCheck: prefs.autoCheck,
            ...buildReleaseFields(release),
            lastCheckedAt: prefs.lastCheckedAt,
            skippedVersion: prefs.skippedVersion,
            dismissed: false,
            manualCheck: state.manualCheck,
          });
          return state;
        }

        const errorCode: AppUpdateErrorCode = message === "CHECKSUM_MISMATCH" ? "CHECKSUM_MISMATCH" : "DOWNLOAD_FAILED";
        setState({
          status: "error",
          currentVersion: normalizedCurrentVersion,
          autoCheck: prefs.autoCheck,
          ...buildReleaseFields(release),
          lastCheckedAt: prefs.lastCheckedAt,
          skippedVersion: prefs.skippedVersion,
          dismissed: false,
          manualCheck: state.manualCheck,
          errorCode,
        });
        return state;
      } finally {
        clearTimeout(timeout);
        if (activeDownloadAbort === abortController) activeDownloadAbort = undefined;
        activeDownload = undefined;
      }
    })();

    activeDownload = run;
    return run;
  }

  async function cancelDownload(): Promise<AppUpdateState> {
    if (!activeDownloadAbort) return state;
    activeDownloadAbort.abort();
    if (activeDownload) {
      await activeDownload.catch(() => undefined);
    }
    return state;
  }

  async function openReleasePage(): Promise<boolean> {
    const target = state.releaseUrl ? isAllowedUpdateURL(state.releaseUrl, endpoint) : undefined;
    if (!target || !options.openExternal) return false;
    try {
      await options.openExternal(target);
      return true;
    } catch {
      return false;
    }
  }

  function revealDownload(): boolean {
    if (!state.downloadedPath || !options.showItemInFolder || !existsSync(state.downloadedPath)) return false;
    try {
      options.showItemInFolder(state.downloadedPath);
      return true;
    } catch {
      return false;
    }
  }

  function dismiss(): AppUpdateState {
    if (disposed || state.dismissed) return state;
    setState({ ...state, dismissed: true });
    return state;
  }

  function skipVersion(): AppUpdateState {
    if (disposed || !state.latestVersion) return state;
    prefs.skippedVersion = state.latestVersion;
    persistPreferences();
    setState({
      ...state,
      skippedVersion: prefs.skippedVersion,
      dismissed: true,
    });
    return state;
  }

  function setAutoCheck(enabled: boolean): AppUpdateState {
    if (disposed) return state;
    prefs.autoCheck = Boolean(enabled);
    persistPreferences();
    if (prefs.autoCheck && autoCheckRunning) scheduleTimers();
    else clearTimers();
    setState({ ...state, autoCheck: prefs.autoCheck });
    return state;
  }

  function startAutoCheck() {
    if (disposed) return;
    autoCheckRunning = true;
    scheduleTimers();
  }

  function stopAutoCheck() {
    autoCheckRunning = false;
    clearTimers();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    autoCheckRunning = false;
    clearTimers();
    activeCheckAbort?.abort();
    activeDownloadAbort?.abort();
    if (activePartFile) {
      void rm(activePartFile, { force: true }).catch(() => undefined);
      activePartFile = undefined;
    }
    listeners.clear();
  }

  return {
    getState: () => state,
    subscribe: listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    startAutoCheck,
    stopAutoCheck,
    checkForUpdates,
    downloadUpdate,
    cancelDownload,
    openReleasePage,
    revealDownload,
    dismiss,
    skipVersion,
    setAutoCheck,
    dispose,
  };
}
