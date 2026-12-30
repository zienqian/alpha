import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ClientRequest, ClientRequestConstructorOptions } from "electron";
import { isAppUpdateState } from "../src/update-contract";
import {
  compareVersions,
  createAppUpdater,
  DEFAULT_UPDATE_ENDPOINT,
  deriveGitHubWebLatestUrl,
  isAllowedUpdateURL,
  parseGitHubRelease,
  parseGitHubReleaseTagFromUrl,
  parseSha256Sums,
  parseStableVersion,
  platformAssetName,
  platformAssetNames,
  resolveUpdateEndpoint,
} from "../src/updater";
import { createElectronUpdateFetch } from "../src/updater-net";

async function withTempDirs(fn: (dirs: { root: string; userDataDir: string; downloadsDir: string }) => Promise<void>) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "alphacode-updater-test-"));
  const userDataDir = join(root, "userData");
  const downloadsDir = join(root, "downloads");
  try {
    await fn({ root, userDataDir, downloadsDir });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, origin: string) => void,
  fn: (origin: string) => Promise<void>,
) {
  let origin = "";
  const server = createServer((req, res) => handler(req, res, origin));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  origin = `http://127.0.0.1:${port}`;
  try {
    await fn(origin);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

test("version parsing, comparison, platform asset resolution, and SHA256SUMS parsing", () => {
  expect(parseStableVersion("v0.1.16")).toBe("0.1.16");
  expect(parseStableVersion("V1.2.3")).toBe("1.2.3");
  expect(parseStableVersion("0.1.15")).toBe("0.1.15");
  for (const invalid of ["", "v0.1.16-beta.1", "v01.2.3", "1.2", "abc", "v1.2.3+build"]) {
    expect(parseStableVersion(invalid)).toBeUndefined();
  }
  expect(compareVersions("0.1.16", "0.1.15")).toBeGreaterThan(0);
  expect(compareVersions("0.2.0", "0.1.99")).toBeGreaterThan(0);
  expect(compareVersions("1.0.0", "0.99.99")).toBeGreaterThan(0);
  expect(compareVersions("0.1.15", "v0.1.15")).toBe(0);
  expect(compareVersions("0.1.14", "0.1.15")).toBeLessThan(0);

  expect(platformAssetNames("darwin", "arm64")).toEqual([
    "alphacode-app-darwin-arm64.dmg",
    "alphacode-app-darwin-arm64.tar.gz",
  ]);
  expect(platformAssetName("darwin", "arm64")).toBe("alphacode-app-darwin-arm64.dmg");
  expect(platformAssetName("win32", "x64")).toBe("alphacode-app-win32-x64.tar.gz");
  expect(platformAssetName("linux", "x64")).toBe("alphacode-app-linux-x64.tar.gz");
  expect(platformAssetName("linux", "arm64")).toBeUndefined();

  const digest = "a".repeat(64);
  const sums = `${digest}  alphacode-app-win32-x64.tar.gz\r\n${"b".repeat(64)} *alphacode-app-darwin-arm64.dmg\r\n`;
  expect(parseSha256Sums(sums, "alphacode-app-win32-x64.tar.gz")).toBe(digest);
  expect(parseSha256Sums(sums, "alphacode-app-darwin-arm64.dmg")).toBe("b".repeat(64));
  expect(parseSha256Sums(sums, "missing.tar.gz")).toBeUndefined();
});

test("endpoint and update URL validation enforce HTTPS (or matching loopback test origin) without credentials", () => {
  expect(resolveUpdateEndpoint(undefined)).toBe(DEFAULT_UPDATE_ENDPOINT);
  expect(resolveUpdateEndpoint("http://evil.example/releases")).toBe(DEFAULT_UPDATE_ENDPOINT);
  expect(resolveUpdateEndpoint("https://user:pass@example.com/releases")).toBe(DEFAULT_UPDATE_ENDPOINT);
  expect(resolveUpdateEndpoint("https://example.com/releases/latest")).toBe("https://example.com/releases/latest");
  expect(resolveUpdateEndpoint("http://127.0.0.1:4567/latest")).toBe("http://127.0.0.1:4567/latest");

  expect(isAllowedUpdateURL("https://github.com/zienqian/alpha/releases/tag/v0.1.16", DEFAULT_UPDATE_ENDPOINT))
    .toBe("https://github.com/zienqian/alpha/releases/tag/v0.1.16");
  expect(isAllowedUpdateURL("http://github.com/zienqian/alpha/releases/tag/v0.1.16", DEFAULT_UPDATE_ENDPOINT))
    .toBeUndefined();
  expect(isAllowedUpdateURL("file:///etc/passwd", DEFAULT_UPDATE_ENDPOINT)).toBeUndefined();
  expect(isAllowedUpdateURL("javascript:alert(1)", DEFAULT_UPDATE_ENDPOINT)).toBeUndefined();
  expect(isAllowedUpdateURL("http://127.0.0.1:4567/download", "http://127.0.0.1:4567/latest"))
    .toBe("http://127.0.0.1:4567/download");
  expect(isAllowedUpdateURL("http://127.0.0.1:9999/download", "http://127.0.0.1:4567/latest"))
    .toBeUndefined();
});

test("parseGitHubRelease ignores drafts/prereleases and prefers macOS DMG with tar.gz fallback", () => {
  const endpoint = DEFAULT_UPDATE_ENDPOINT;
  expect(parseGitHubRelease({ tag_name: "v0.1.16", draft: true }, "win32", "x64", endpoint)).toBeUndefined();
  expect(parseGitHubRelease({ tag_name: "v0.1.16", prerelease: true }, "win32", "x64", endpoint)).toBeUndefined();
  expect(parseGitHubRelease({ tag_name: "v0.1.16-rc.1" }, "win32", "x64", endpoint)).toBeUndefined();

  const macWithBoth = parseGitHubRelease({
    tag_name: "v0.1.16",
    name: "AlphaCode v0.1.16",
    body: "Release notes",
    html_url: "https://github.com/zienqian/alpha/releases/tag/v0.1.16",
    assets: [
      { name: "alphacode-app-darwin-arm64.tar.gz", size: 100, browser_download_url: "https://github.com/a/tar" },
      { name: "alphacode-app-darwin-arm64.dmg", size: 200, browser_download_url: "https://github.com/a/dmg" },
      { name: "SHA256SUMS", size: 50, browser_download_url: "https://github.com/a/sums" },
    ],
  }, "darwin", "arm64", endpoint);
  expect(macWithBoth?.assetName).toBe("alphacode-app-darwin-arm64.dmg");
  expect(macWithBoth?.assetSize).toBe(200);
  expect(macWithBoth?.checksumAssetUrl).toBe("https://github.com/a/sums");

  const macTarOnly = parseGitHubRelease({
    tag_name: "v0.1.16",
    assets: [
      { name: "alphacode-app-darwin-arm64.tar.gz", size: 100, browser_download_url: "https://github.com/a/tar" },
    ],
  }, "darwin", "arm64", endpoint);
  expect(macTarOnly?.assetName).toBe("alphacode-app-darwin-arm64.tar.gz");
});

test("isAppUpdateState validates IPC payloads strictly", () => {
  expect(isAppUpdateState({
    status: "available",
    currentVersion: "0.1.15",
    autoCheck: true,
    latestVersion: "0.1.16",
    hasDirectDownload: true,
    dismissed: false,
    manualCheck: false,
  })).toBe(true);
  expect(isAppUpdateState(null)).toBe(false);
  expect(isAppUpdateState({ status: "bogus", currentVersion: "0.1.15", autoCheck: true, hasDirectDownload: false, dismissed: false, manualCheck: false })).toBe(false);
  expect(isAppUpdateState({ status: "error", currentVersion: "0.1.15", autoCheck: true, hasDirectDownload: false, dismissed: false, manualCheck: true, errorCode: "BOGUS" })).toBe(false);
});

test("detects newer release, caches ETag (304), downloads with SHA-256 verification, and reveals file", async () => {
  const archivePayload = "simulated-alphacode-v0.1.16-archive-binary-content";
  const archiveDigest = sha256(archivePayload);
  let releaseRequests = 0;

  await withTempDirs(async ({ userDataDir, downloadsDir }) => {
    await withHttpServer((req, res, origin) => {
      if (req.url === "/releases/latest") {
        releaseRequests += 1;
        if (req.headers["if-none-match"] === '"etag-v0.1.16"') {
          res.writeHead(304);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json", etag: '"etag-v0.1.16"' });
        res.end(JSON.stringify({
          tag_name: "v0.1.16",
          name: "AlphaCode v0.1.16",
          body: "- Added auto update detection",
          html_url: `${origin}/releases/tag/v0.1.16`,
          published_at: "2026-12-30T06:00:00Z",
          assets: [
            {
              name: "alphacode-app-win32-x64.tar.gz",
              size: Buffer.byteLength(archivePayload),
              browser_download_url: `${origin}/download/redirect`,
            },
            {
              name: "SHA256SUMS",
              size: 120,
              browser_download_url: `${origin}/download/SHA256SUMS`,
            },
          ],
        }));
        return;
      }
      if (req.url === "/download/redirect") {
        res.writeHead(302, { location: `${origin}/download/alphacode-app-win32-x64.tar.gz` });
        res.end();
        return;
      }
      if (req.url === "/download/alphacode-app-win32-x64.tar.gz") {
        res.writeHead(200, {
          "content-type": "application/gzip",
          "content-length": String(Buffer.byteLength(archivePayload)),
        });
        res.end(archivePayload);
        return;
      }
      if (req.url === "/download/SHA256SUMS") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`${archiveDigest}  alphacode-app-win32-x64.tar.gz\n`);
        return;
      }
      res.writeHead(404).end();
    }, async origin => {
      const openedUrls: string[] = [];
      const revealedPaths: string[] = [];
      const updater = createAppUpdater({
        currentVersion: "0.1.15",
        platform: "win32",
        arch: "x64",
        userDataDir,
        downloadsDir,
        endpoint: `${origin}/releases/latest`,
        openExternal: url => { openedUrls.push(url); },
        showItemInFolder: filePath => { revealedPaths.push(filePath); },
      });

      try {
        // First check discovers v0.1.16.
        const available = await updater.checkForUpdates({ manual: false });
        expect(available.status).toBe("available");
        expect(available.latestVersion).toBe("0.1.16");
        expect(available.hasDirectDownload).toBe(true);
        expect(available.dismissed).toBe(false);
        expect(releaseRequests).toBe(1);

        // Second check sends If-None-Match and handles 304 seamlessly.
        const cached = await updater.checkForUpdates({ manual: false });
        expect(cached.status).toBe("available");
        expect(cached.latestVersion).toBe("0.1.16");
        expect(releaseRequests).toBe(2);

        // Open release page uses verified host URL.
        expect(await updater.openReleasePage()).toBe(true);
        expect(openedUrls).toEqual([`${origin}/releases/tag/v0.1.16`]);

        // Download verifies SHA-256 and atomically moves final archive into downloadsDir.
        const downloaded = await updater.downloadUpdate();
        expect(downloaded.status).toBe("downloaded");
        expect(downloaded.checksumVerified).toBe(true);
        const expectedDownloadPath = join(downloadsDir, "alphacode-app-win32-x64-v0.1.16.tar.gz");
        expect(downloaded.downloadedPath).toBe(expectedDownloadPath);
        expect(await readFile(expectedDownloadPath, "utf8")).toBe(archivePayload);
        expect(existsSync(`${expectedDownloadPath}.part`)).toBe(false);

        // Reveal downloaded file opens system file manager at host-held path.
        expect(updater.revealDownload()).toBe(true);
        expect(revealedPaths).toEqual([expectedDownloadPath]);
      } finally {
        updater.dispose();
      }
    });
  });
});

test("fails closed on SHA-256 mismatch and removes temporary download file", async () => {
  const archivePayload = "tampered-archive-payload";
  await withTempDirs(async ({ userDataDir, downloadsDir }) => {
    await withHttpServer((req, res, origin) => {
      if (req.url === "/releases/latest") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          tag_name: "v0.1.16",
          html_url: `${origin}/releases/tag/v0.1.16`,
          assets: [
            { name: "alphacode-app-linux-x64.tar.gz", size: archivePayload.length, browser_download_url: `${origin}/file` },
            { name: "SHA256SUMS", size: 100, browser_download_url: `${origin}/sums` },
          ],
        }));
        return;
      }
      if (req.url === "/file") {
        res.writeHead(200).end(archivePayload);
        return;
      }
      if (req.url === "/sums") {
        res.writeHead(200).end(`${"f".repeat(64)}  alphacode-app-linux-x64.tar.gz\n`);
        return;
      }
      res.writeHead(404).end();
    }, async origin => {
      const updater = createAppUpdater({
        currentVersion: "0.1.15",
        platform: "linux",
        arch: "x64",
        userDataDir,
        downloadsDir,
        endpoint: `${origin}/releases/latest`,
      });
      try {
        await updater.checkForUpdates({ manual: true });
        const result = await updater.downloadUpdate();
        expect(result.status).toBe("error");
        expect(result.errorCode).toBe("CHECKSUM_MISMATCH");
        expect(existsSync(join(downloadsDir, "alphacode-app-linux-x64-v0.1.16.tar.gz"))).toBe(false);
        expect(existsSync(join(downloadsDir, "alphacode-app-linux-x64-v0.1.16.tar.gz.part"))).toBe(false);
      } finally {
        updater.dispose();
      }
    });
  });
});

test("background failures stay silent, manual failures surface error codes, and concurrent checks coalesce", async () => {
  await withTempDirs(async ({ userDataDir, downloadsDir }) => {
    let statusCode = 500;
    let requestCount = 0;
    let releaseResponse: (() => void) | undefined;

    await withHttpServer((req, res, origin) => {
      if (req.url === "/releases/latest") {
        requestCount += 1;
        if (statusCode === 200) {
          releaseResponse = () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ tag_name: "v0.1.15", html_url: `${origin}/tag/v0.1.15`, assets: [] }));
          };
          return;
        }
        res.writeHead(statusCode).end();
        return;
      }
      res.writeHead(404).end();
    }, async origin => {
      const updater = createAppUpdater({
        currentVersion: "0.1.15",
        platform: "win32",
        arch: "x64",
        userDataDir,
        downloadsDir,
        endpoint: `${origin}/releases/latest`,
      });
      try {
        // Background 500 fails silently (stays idle).
        const bgFail = await updater.checkForUpdates({ manual: false });
        expect(bgFail.status).toBe("idle");
        expect(bgFail.errorCode).toBeUndefined();

        // Manual 429 reports RATE_LIMITED.
        statusCode = 429;
        const rateLimited = await updater.checkForUpdates({ manual: true });
        expect(rateLimited.status).toBe("error");
        expect(rateLimited.errorCode).toBe("RATE_LIMITED");

        // Concurrent checks coalesce into a single HTTP request and upgrade manualCheck.
        statusCode = 200;
        const countBefore = requestCount;
        const p1 = updater.checkForUpdates({ manual: false });
        const p2 = updater.checkForUpdates({ manual: true });
        await Bun.sleep(30);
        expect(requestCount).toBe(countBefore + 1);
        releaseResponse?.();
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1.status).toBe("up-to-date");
        expect(r2.status).toBe("up-to-date");
        expect(r2.manualCheck).toBe(true);
      } finally {
        updater.dispose();
      }
    });
  });
});

test("skipVersion, autoCheck persistence, corrupt file preservation, and download cancellation", async () => {
  await withTempDirs(async ({ userDataDir, downloadsDir }) => {
    // Seed a corrupt updater.json to verify fail-safe fallback and backup preservation.
    const { mkdir } = await import("node:fs/promises");
    await mkdir(userDataDir, { recursive: true });
    await writeFile(join(userDataDir, "updater.json"), "{corrupt-json");

    await withHttpServer((req, res, origin) => {
      if (req.url === "/releases/latest") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          tag_name: "v0.1.16",
          html_url: `${origin}/tag/v0.1.16`,
          assets: [
            { name: "alphacode-app-win32-x64.tar.gz", size: 1024 * 1024, browser_download_url: `${origin}/slow` },
          ],
        }));
        return;
      }
      if (req.url === "/slow") {
        res.writeHead(200, { "content-type": "application/gzip", "content-length": String(1024 * 1024) });
        res.write("chunk-1");
        // Keep stream open until client aborts.
        return;
      }
      res.writeHead(404).end();
    }, async origin => {
      const first = createAppUpdater({
        currentVersion: "0.1.15",
        platform: "win32",
        arch: "x64",
        userDataDir,
        downloadsDir,
        endpoint: `${origin}/releases/latest`,
      });
      try {
        expect(first.getState().autoCheck).toBe(true);
        await first.checkForUpdates({ manual: false });

        // Start slow download, then cancel it cleanly.
        const downloading = first.downloadUpdate();
        await Bun.sleep(40);
        const afterCancel = await first.cancelDownload();
        await downloading;
        expect(afterCancel.status).toBe("available");
        expect(existsSync(join(downloadsDir, "alphacode-app-win32-x64-v0.1.16.tar.gz.part"))).toBe(false);

        // Skip version and disable autoCheck -> persisted and corrupt file backed up.
        first.skipVersion();
        first.setAutoCheck(false);
        expect(existsSync(join(userDataDir, "updater.json.corrupt"))).toBe(true);
      } finally {
        first.dispose();
      }

      // Reload a fresh instance: user-set autoCheck=false and skippedVersion stay intact.
      const second = createAppUpdater({
        currentVersion: "0.1.15",
        platform: "win32",
        arch: "x64",
        userDataDir,
        downloadsDir,
        endpoint: `${origin}/releases/latest`,
      });
      try {
        expect(second.getState().autoCheck).toBe(false);
        expect(second.getState().skippedVersion).toBe("0.1.16");

        // Automatic check respects skippedVersion (stays dismissed).
        const autoChecked = await second.checkForUpdates({ manual: false });
        expect(autoChecked.status).toBe("available");
        expect(autoChecked.dismissed).toBe(true);

        // Manual check reveals update even if previously skipped.
        const manualChecked = await second.checkForUpdates({ manual: true });
        expect(manualChecked.status).toBe("available");
        expect(manualChecked.dismissed).toBe(false);
      } finally {
        second.dispose();
      }
    });
  });
});

test("derives GitHub web latest fallback URL and extracts release tags from redirect URLs", () => {
  expect(deriveGitHubWebLatestUrl(DEFAULT_UPDATE_ENDPOINT))
    .toBe("https://github.com/zienqian/alpha/releases/latest");
  expect(deriveGitHubWebLatestUrl("https://api.github.com/repos/owner/repo-name/releases/latest/"))
    .toBe("https://github.com/owner/repo-name/releases/latest");
  expect(deriveGitHubWebLatestUrl("http://127.0.0.1:4567/releases/latest")).toBeUndefined();
  expect(deriveGitHubWebLatestUrl("https://example.com/repos/a/b/releases/latest")).toBeUndefined();

  expect(parseGitHubReleaseTagFromUrl("https://github.com/zienqian/alpha/releases/tag/v0.1.17")).toBe("v0.1.17");
  expect(parseGitHubReleaseTagFromUrl("https://github.com/zienqian/alpha/releases/tag/v0.1.17/")).toBe("v0.1.17");
  expect(parseGitHubReleaseTagFromUrl("https://github.com/zienqian/alpha/releases/latest")).toBeUndefined();
});

test("falls back to GitHub web latest redirect and SHA256SUMS when API is rate-limited (403)", async () => {
  const archivePayload = "simulated-alphacode-v0.1.17-fallback-binary";
  const archiveDigest = sha256(archivePayload);
  let apiHits = 0;
  let webHits = 0;

  await withTempDirs(async ({ userDataDir, downloadsDir }) => {
    await withHttpServer((req, res, origin) => {
      if (req.url === "/api/releases/latest") {
        apiHits += 1;
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "API rate limit exceeded" }));
        return;
      }
      if (req.url === "/web/releases/latest") {
        webHits += 1;
        res.writeHead(302, { location: `${origin}/web/releases/tag/v0.1.17` });
        res.end();
        return;
      }
      if (req.url === "/web/releases/download/v0.1.17/SHA256SUMS") {
        res.writeHead(302, { location: `${origin}/cdn/SHA256SUMS` });
        res.end();
        return;
      }
      if (req.url === "/cdn/SHA256SUMS") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`${archiveDigest}  alphacode-app-win32-x64.tar.gz\n`);
        return;
      }
      if (req.url === "/web/releases/download/v0.1.17/alphacode-app-win32-x64.tar.gz") {
        res.writeHead(302, { location: `${origin}/cdn/alphacode-app-win32-x64.tar.gz` });
        res.end();
        return;
      }
      if (req.url === "/cdn/alphacode-app-win32-x64.tar.gz") {
        res.writeHead(200, {
          "content-type": "application/gzip",
          "content-length": String(Buffer.byteLength(archivePayload)),
        });
        res.end(archivePayload);
        return;
      }
      res.writeHead(404).end();
    }, async origin => {
      const diagnostics: string[] = [];
      const updater = createAppUpdater({
        currentVersion: "0.1.16",
        platform: "win32",
        arch: "x64",
        userDataDir,
        downloadsDir,
        endpoint: `${origin}/api/releases/latest`,
        fallbackEndpoint: `${origin}/web/releases/latest`,
        onDiagnostic: message => diagnostics.push(message),
      });

      try {
        // Automatic background check recovers from API 403 via web redirect + SHA256SUMS.
        const available = await updater.checkForUpdates({ manual: false });
        expect(apiHits).toBe(1);
        expect(webHits).toBe(1);
        expect(available.status).toBe("available");
        expect(available.latestVersion).toBe("0.1.17");
        expect(available.releaseUrl).toBe(`${origin}/web/releases/tag/v0.1.17`);
        expect(available.assetName).toBe("alphacode-app-win32-x64.tar.gz");
        expect(available.hasDirectDownload).toBe(true);
        expect(diagnostics.some(msg => msg.includes("HTTP 403"))).toBe(true);

        // Direct download & SHA-256 verification work end-to-end from fallback metadata.
        const downloaded = await updater.downloadUpdate();
        expect(downloaded.status).toBe("downloaded");
        expect(downloaded.checksumVerified).toBe(true);
        expect(downloaded.downloadedPath).toBeTruthy();
        if (downloaded.downloadedPath) {
          expect(await readFile(downloaded.downloadedPath, "utf8")).toBe(archivePayload);
        }
      } finally {
        updater.dispose();
      }
    });
  });
});

test("throttled background checks respect minIntervalMs, autoCheck, and failure retry cooldown", async () => {
  let currentNow = Date.parse("2026-12-30T10:00:00Z");
  let version = "v0.1.16";
  let shouldFail = false;
  let hits = 0;

  await withTempDirs(async ({ userDataDir, downloadsDir }) => {
    await withHttpServer((req, res, origin) => {
      if (req.url === "/releases/latest") {
        hits += 1;
        if (shouldFail) {
          res.writeHead(503).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          tag_name: version,
          html_url: `${origin}/releases/tag/${version}`,
          assets: [],
        }));
        return;
      }
      res.writeHead(404).end();
    }, async origin => {
      const updater = createAppUpdater({
        currentVersion: "0.1.16",
        platform: "win32",
        arch: "x64",
        userDataDir,
        downloadsDir,
        endpoint: `${origin}/releases/latest`,
        now: () => currentNow,
      });

      try {
        // Initial failure starts a 5-minute retry cooldown for focus checks.
        shouldFail = true;
        await updater.checkForUpdates({ manual: false });
        expect(hits).toBe(1);

        currentNow += 2 * 60 * 1000; // +2 min -> still within retry cooldown
        await updater.checkForUpdates({ manual: false, minIntervalMs: 30 * 60 * 1000 });
        expect(hits).toBe(1);

        currentNow += 4 * 60 * 1000; // +6 min total -> retries and succeeds
        shouldFail = false;
        const upToDate = await updater.checkForUpdates({ manual: false, minIntervalMs: 30 * 60 * 1000 });
        expect(hits).toBe(2);
        expect(upToDate.status).toBe("up-to-date");

        // Publish v0.1.17: within 30 min window, focus check is throttled.
        version = "v0.1.17";
        currentNow += 10 * 60 * 1000;
        await updater.checkForUpdates({ manual: false, minIntervalMs: 30 * 60 * 1000 });
        expect(hits).toBe(2);

        // After 30 min elapse, focus check detects v0.1.17 automatically.
        currentNow += 25 * 60 * 1000;
        const detected = await updater.checkForUpdates({ manual: false, minIntervalMs: 30 * 60 * 1000 });
        expect(hits).toBe(3);
        expect(detected.status).toBe("available");
        expect(detected.latestVersion).toBe("0.1.17");

        // When autoCheck is disabled, throttled background checks do nothing.
        updater.setAutoCheck(false);
        currentNow += 60 * 60 * 1000;
        await updater.checkForUpdates({ manual: false, minIntervalMs: 30 * 60 * 1000 });
        expect(hits).toBe(3);
      } finally {
        updater.dispose();
      }
    });
  });
});

test("createElectronUpdateFetch surfaces 3xx redirects for manual mode, handles 304, streams bodies, and aborts", async () => {
  class MockClientRequest extends EventEmitter {
    aborted = false;
    constructor(readonly options: ClientRequestConstructorOptions) { super(); }
    abort() { this.aborted = true; }
    end() {
      const url = this.options.url ?? "";
      queueMicrotask(() => {
        if (this.aborted) return;
        if (url.endsWith("/redirect")) {
          this.emit("redirect", 302, "GET", "https://objects.example/pkg.tar.gz", {
            location: ["https://objects.example/pkg.tar.gz"],
          });
          return;
        }
        if (url.endsWith("/not-modified")) {
          const incoming = Object.assign(new EventEmitter(), {
            statusCode: 304,
            statusMessage: "Not Modified",
            headers: { etag: 'W/"abc"' },
          });
          this.emit("response", incoming);
          return;
        }
        if (url.endsWith("/stream")) {
          const incoming = Object.assign(new EventEmitter(), {
            statusCode: 200,
            statusMessage: "OK",
            headers: { "content-type": "application/octet-stream", "content-length": "11" },
          });
          this.emit("response", incoming);
          incoming.emit("data", Buffer.from("hello "));
          incoming.emit("data", Buffer.from("world"));
          incoming.emit("end");
          return;
        }
      });
    }
  }

  const created: MockClientRequest[] = [];
  const electronFetch = createElectronUpdateFetch({
    request: options => {
      const req = new MockClientRequest(options);
      created.push(req);
      return req as unknown as ClientRequest;
    },
  });

  // Manual redirect resolves with status 302 + Location header and aborts Electron request cleanly.
  const redir = await electronFetch("https://github.com/zienqian/alpha/releases/latest/redirect", {
    method: "GET",
    redirect: "manual",
  });
  expect(redir.status).toBe(302);
  expect(redir.headers.get("location")).toBe("https://objects.example/pkg.tar.gz");
  expect(created[0]?.aborted).toBe(true);

  // 304 Not Modified returns null body and preserves ETag.
  const notMod = await electronFetch("https://api.github.com/not-modified", {
    method: "GET",
    headers: { "If-None-Match": 'W/"abc"' },
    redirect: "manual",
  });
  expect(notMod.status).toBe(304);
  expect(notMod.headers.get("etag")).toBe('W/"abc"');

  // Streaming 200 response assembles chunks intact.
  const streamed = await electronFetch("https://objects.example/stream", {
    method: "GET",
    redirect: "manual",
  });
  expect(streamed.status).toBe(200);
  expect(await streamed.text()).toBe("hello world");

  // Aborted signal rejects immediately and aborts the underlying ClientRequest.
  const ac = new AbortController();
  const pending = electronFetch("https://objects.example/hang", {
    method: "GET",
    signal: ac.signal,
  });
  ac.abort(new Error("USER_CANCELLED"));
  await expect(pending).rejects.toThrow("USER_CANCELLED");
  expect(created[created.length - 1]?.aborted).toBe(true);
});
