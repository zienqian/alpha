import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeClient, createSessionManager, remoteChat } from "../src/client";
import {
  createMagpieService,
  extractExpectedSha256FromText,
  normalizeLoopbackOrigin,
  normalizeMagpieQuotasPayload,
  resolveMagpieReleaseAssetName,
  type ManagedProcessLike,
} from "../src/server/magpie";
import { startServer } from "../src/server/server";

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for condition");
}

function createFakeProcess(): ManagedProcessLike & {
  signals: Array<NodeJS.Signals | number | undefined>;
  emitExit: (code?: number) => void;
} {
  let exitCode: number | null = null;
  let killed = false;
  const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  const signals: Array<NodeJS.Signals | number | undefined> = [];

  const proc = {
    pid: 42424,
    get exitCode() { return exitCode; },
    get killed() { return killed; },
    signals,
    emitExit(code = 0) {
      exitCode = code;
      for (const listener of exitListeners.splice(0)) listener(code, null);
    },
    kill(signal?: NodeJS.Signals | number) {
      killed = true;
      signals.push(signal);
      exitCode = 0;
      for (const listener of exitListeners.splice(0)) listener(0, typeof signal === "string" ? signal : null);
      return true;
    },
    once(event: "exit" | "error", listener: (...args: never[]) => void) {
      if (event === "exit") {
        exitListeners.push(listener as (code: number | null, signal: NodeJS.Signals | null) => void);
      }
      return proc;
    },
  };
  return proc;
}

test("Magpie helpers: asset resolution, loopback guard, checksum parsing, and quota normalization", () => {
  expect(resolveMagpieReleaseAssetName("darwin", "arm64")).toBe("magpie-cli-darwin-arm64");
  expect(resolveMagpieReleaseAssetName("win32", "x64")).toBe("magpie-cli-windows-amd64.exe");
  expect(resolveMagpieReleaseAssetName("linux", "x64")).toBe("magpie-cli-linux-amd64");
  expect(resolveMagpieReleaseAssetName("freebsd" as NodeJS.Platform, "x64")).toBeUndefined();

  expect(normalizeLoopbackOrigin("127.0.0.1:3425")).toBe("http://127.0.0.1:3425");
  expect(normalizeLoopbackOrigin("http://localhost:4321/v1")).toBe("http://127.0.0.1:4321");
  expect(normalizeLoopbackOrigin("https://evil.example.com:3425")).toBeUndefined();
  expect(normalizeLoopbackOrigin("http://10.0.0.5:3425")).toBeUndefined();

  const sha = "a".repeat(64);
  expect(extractExpectedSha256FromText(`${sha}  magpie-cli-linux-amd64\n`, "magpie-cli-linux-amd64")).toBe(sha);
  expect(extractExpectedSha256FromText(`magpie-cli-darwin-arm64.sha256: ${sha}`, "magpie-cli-darwin-arm64")).toBe(sha);

  const normalized = normalizeMagpieQuotasPayload({
    providers: [
      {
        provider: "claude",
        name: "Claude Max",
        kind: "subscription",
        windows: [
          { label: "5h", usedPercent: 25, resetsAt: "2026-12-12T20:00:00Z" },
          { label: "7d", used: 40, limit: 100 },
        ],
      },
      {
        provider: "codex",
        name: "ChatGPT Plus",
        kind: "plan",
        windows: [{ label: "5h", remainingPercent: 0 }],
      },
      {
        provider: "copilot",
        name: "GitHub Copilot",
        error: "token expired",
        windows: [],
      },
    ],
  });

  expect(normalized).toHaveLength(3);
  expect(normalized[0]?.status).toBe("ok");
  expect(normalized[0]?.windows[0]?.remainingPercent).toBe(75);
  expect(normalized[0]?.windows[1]?.remainingPercent).toBe(60);
  expect(normalized[1]?.status).toBe("limited");
  expect(normalized[2]?.status).toBe("error");
  expect(normalized[2]?.error).toBe("token expired");
});

test("Magpie service detects not_installed, installed_stopped, CLI running, and HTTP-only fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-magpie-detect-"));
  const fakeGateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/magpie/quotas") {
        return Response.json({
          providers: [{ provider: "claude", name: "Claude", windows: [{ label: "5h", remainingPercent: 82 }] }],
        });
      }
      if (url.pathname === "/v1/models") {
        return Response.json({ data: [{ id: "claude/claude-sonnet-4" }, { id: "codex/gpt-5.4" }] });
      }
      return new Response("not found", { status: 404 });
    },
  });

  try {
    // 1. Not installed + unreachable loopback
    const missingSvc = createMagpieService({
      configDirectory: dir,
      platform: "linux",
      arch: "x64",
      which: () => null,
      fileExists: async () => false,
      defaultOrigin: "http://127.0.0.1:1",
    });
    const missingStatus = await missingSvc.getStatus();
    expect(missingStatus.state).toBe("not_installed");
    expect(missingStatus.managedByApp).toBe(false);

    // 2. HTTP-only fallback when Magpie desktop app is running without CLI on PATH
    const httpOnlySvc = createMagpieService({
      configDirectory: dir,
      platform: "darwin",
      arch: "arm64",
      which: () => null,
      fileExists: async () => false,
      defaultOrigin: fakeGateway.url.origin,
    });
    const httpOnlyStatus = await httpOnlySvc.getStatus();
    expect(httpOnlyStatus.state).toBe("running");
    expect(httpOnlyStatus.source).toBe("http_only");
    expect(httpOnlyStatus.baseURL).toBe(`${fakeGateway.url.origin}/v1`);

    // 3. CLI installed but stopped
    const stoppedSvc = createMagpieService({
      configDirectory: dir,
      platform: "linux",
      arch: "x64",
      which: () => "/usr/local/bin/magpie",
      fileExists: async path => path === "/usr/local/bin/magpie",
      execFile: async () => ({ stdout: JSON.stringify({ running: false, version: "0.9.1" }), stderr: "" }),
      defaultOrigin: "http://127.0.0.1:1",
    });
    const stoppedStatus = await stoppedSvc.getStatus();
    expect(stoppedStatus.state).toBe("installed_stopped");
    expect(stoppedStatus.source).toBe("user");
    expect(stoppedStatus.version).toBe("0.9.1");

    // 4. CLI running on custom port reported by `magpie status --json`
    const runningSvc = createMagpieService({
      configDirectory: dir,
      platform: "linux",
      arch: "x64",
      which: () => "/usr/local/bin/magpie",
      fileExists: async path => path === "/usr/local/bin/magpie",
      execFile: async () => ({
        stdout: JSON.stringify({ running: true, listen: fakeGateway.url.origin, version: "0.9.2" }),
        stderr: "",
      }),
    });
    const overview = await runningSvc.getOverview();
    expect(overview.status.state).toBe("running");
    expect(overview.status.version).toBe("0.9.2");
    expect(overview.models).toEqual(["claude/claude-sonnet-4", "codex/gpt-5.4"]);
    expect(overview.providers).toHaveLength(1);
    expect(overview.providers[0]?.windows[0]?.remainingPercent).toBe(82);
  } finally {
    await fakeGateway.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("Magpie installer verifies SHA-256 checksum on success and cleans up on mismatch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-magpie-install-"));
  const binaryContent = new TextEncoder().encode("#!/bin/sh\necho magpie-binary\n");
  const validSha256 = createHash("sha256").update(binaryContent).digest("hex");

  try {
    // 1. Successful download & checksum match
    const okService = createMagpieService({
      configDirectory: dir,
      platform: "linux",
      arch: "x64",
      which: () => null,
      fetch: (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/releases/latest")) {
          return Response.json({
            tag_name: "v1.2.3",
            assets: [
              {
                name: "magpie-cli-linux-amd64",
                size: binaryContent.byteLength,
                digest: `sha256:${validSha256}`,
                browser_download_url: "https://github.com/yetone/magpie-releases/releases/download/v1.2.3/magpie-cli-linux-amd64",
              },
            ],
          });
        }
        return new Response(binaryContent, {
          status: 200,
          headers: { "content-length": String(binaryContent.byteLength) },
        });
      }) as typeof fetch,
    });

    okService.startInstall();
    await waitFor(() => okService.getInstallJob().phase === "done" || okService.getInstallJob().phase === "failed");
    const doneJob = okService.getInstallJob();
    expect(doneJob.phase).toBe("done");
    expect(doneJob.version).toBe("v1.2.3");
    expect(doneJob.binaryPath).toBe(join(dir, "bin", "magpie"));
    const written = await readFile(join(dir, "bin", "magpie"));
    expect(Buffer.compare(written, Buffer.from(binaryContent))).toBe(0);

    // 2. Checksum mismatch deletes temp file and fails cleanly
    const badDir = await mkdtemp(join(tmpdir(), "alphacode-magpie-bad-"));
    try {
      const badService = createMagpieService({
        configDirectory: badDir,
        platform: "linux",
        arch: "x64",
        which: () => null,
        fetch: (async (input: string | URL | Request) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/releases/latest")) {
            return Response.json({
              tag_name: "v1.2.3",
              assets: [
                {
                  name: "magpie-cli-linux-amd64",
                  size: binaryContent.byteLength,
                  digest: `sha256:${"0".repeat(64)}`,
                  browser_download_url: "https://github.com/yetone/magpie-releases/releases/download/v1.2.3/magpie-cli-linux-amd64",
                },
              ],
            });
          }
          return new Response(binaryContent, { status: 200 });
        }) as typeof fetch,
      });

      badService.startInstall();
      await waitFor(() => badService.getInstallJob().phase === "failed");
      expect(badService.getInstallJob().errorCode).toBe("CHECKSUM_MISMATCH");
      let targetExists = true;
      try { await access(join(badDir, "bin", "magpie")); } catch { targetExists = false; }
      expect(targetExists).toBe(false);
    } finally {
      await rm(badDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Magpie lifecycle: terminates gateway spawned by AlphaCode on close, leaves external Magpie untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-magpie-life-"));
  let gatewayReady = false;
  const fakeGateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (!gatewayReady) return new Response("starting", { status: 503 });
      const url = new URL(request.url);
      if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "codex/gpt-5.4" }] });
      if (url.pathname === "/v1/magpie/quotas") return Response.json({ providers: [] });
      return new Response("not found", { status: 404 });
    },
  });

  try {
    // Case A: AlphaCode spawns Magpie -> must kill on close()
    const fakeProc = createFakeProcess();
    let spawnCount = 0;
    const managedSvc = createMagpieService({
      configDirectory: dir,
      platform: "linux",
      arch: "x64",
      which: () => "/usr/local/bin/magpie",
      fileExists: async p => p === "/usr/local/bin/magpie",
      execFile: async () => ({ stdout: JSON.stringify({ running: false }), stderr: "" }),
      spawn: () => {
        spawnCount++;
        gatewayReady = true;
        return fakeProc;
      },
      defaultOrigin: fakeGateway.url.origin,
      readyTimeoutMs: 2000,
    });

    const started = await managedSvc.startGateway();
    expect(spawnCount).toBe(1);
    expect(started.state).toBe("running");
    expect(started.managedByApp).toBe(true);

    await managedSvc.close();
    expect(fakeProc.signals).toEqual(["SIGTERM"]);

    // Case B: External Magpie already running -> must NOT spawn and must NOT kill on close()
    const externalProc = createFakeProcess();
    let externalSpawnCount = 0;
    gatewayReady = true;
    const externalSvc = createMagpieService({
      configDirectory: dir,
      platform: "linux",
      arch: "x64",
      which: () => "/usr/local/bin/magpie",
      fileExists: async p => p === "/usr/local/bin/magpie",
      execFile: async () => ({
        stdout: JSON.stringify({ running: true, listen: fakeGateway.url.origin }),
        stderr: "",
      }),
      spawn: () => {
        externalSpawnCount++;
        return externalProc;
      },
      defaultOrigin: fakeGateway.url.origin,
    });

    const reused = await externalSvc.startGateway();
    expect(externalSpawnCount).toBe(0);
    expect(reused.state).toBe("running");
    expect(reused.managedByApp).toBe(false);

    await externalSvc.close();
    expect(externalProc.signals).toEqual([]);
  } finally {
    await fakeGateway.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("Server routes: onboarding state, dismiss persistence, and one-click Magpie connect", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-magpie-server-"));
  const dbPath = join(dir, "sessions.db");
  const workspace = join(dir, "workspace");
  const configDir = join(dir, "config");
  await Bun.write(join(workspace, "README.md"), "# demo\n");

  const fakeGateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/models") {
        return Response.json({ data: [{ id: "claude/claude-sonnet-4" }, { id: "codex/gpt-5.4" }] });
      }
      if (url.pathname === "/v1/magpie/quotas") {
        return Response.json({
          providers: [
            { provider: "claude", name: "Claude Pro", windows: [{ label: "5h", remainingPercent: 65 }] },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const injectedMagpie = createMagpieService({
    configDirectory: configDir,
    platform: "linux",
    arch: "x64",
    which: () => null,
    fileExists: async () => false,
    defaultOrigin: fakeGateway.url.origin,
  });

  const server = await startServer({
    databasePath: dbPath,
    directory: join(dir, "server"),
    configDirectory: configDir,
    magpieService: injectedMagpie,
  });

  try {
    const client = createNativeClient({ origin: server.origin, token: server.token });
    const initialView = await client.request<Parameters<typeof remoteChat>[1]>("/api/connect", {
      config: {
        workspaceRoot: workspace,
        databasePath: dbPath,
        modelId: "initial-model",
        baseURL: "http://127.0.0.1:1/v1",
        apiKeyEnv: "OPENAI_API_KEY",
        noAuth: true,
        permissionMode: "auto",
        traceEnabled: false,
      },
    });
    const manager = createSessionManager(client, initialView.session.projectId, initialView.session.workspaceRoot);

    const status = await manager.getMagpieStatus?.();
    expect(status?.state).toBe("running");
    expect(status?.alreadyConnected).toBe(false);

    const overview = await manager.getMagpieOverview?.();
    expect(overview?.models).toEqual(["claude/claude-sonnet-4", "codex/gpt-5.4"]);
    expect(overview?.providers[0]?.windows[0]?.remainingPercent).toBe(65);

    // Dismiss onboarding persists to config.yaml
    const dismissedCatalog = await manager.dismissOnboarding?.();
    expect(dismissedCatalog?.onboardingDismissed).toBe(true);
    expect(dismissedCatalog?.needsOnboarding).toBe(false);

    // Connect Magpie writes provider and default model
    const connectedCatalog = await manager.connectMagpie?.({
      models: [{ id: "claude/claude-sonnet-4" }, { id: "codex/gpt-5.4" }],
      defaultModelId: "claude/claude-sonnet-4",
    });
    expect(connectedCatalog?.defaultProviderId).toBe("magpie");
    expect(connectedCatalog?.defaultModelId).toBe("claude/claude-sonnet-4");
    expect(connectedCatalog?.hasConfiguredProvider).toBe(true);
    expect(connectedCatalog?.needsOnboarding).toBe(false);
    const magpieEntry = connectedCatalog?.providers.find(p => p.id === "magpie");
    expect(magpieEntry?.authKind).toBe("none");
    expect(magpieEntry?.baseURL).toBe(`${fakeGateway.url.origin}/v1`);

    const statusAfter = await manager.getMagpieStatus?.();
    expect(statusAfter?.alreadyConnected).toBe(true);
  } finally {
    await server.close();
    await injectedMagpie.close();
    await fakeGateway.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});
