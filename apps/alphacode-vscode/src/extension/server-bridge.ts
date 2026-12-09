import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ProjectInfo, StreamStatus } from "../shared/protocol";

const execute = promisify(execFile);

export interface ServerDescriptor {
  readonly origin: string;
  readonly token: string;
  readonly instanceId: string;
  readonly protocolVersion: number;
}

export interface ServerBridgeOptions {
  readonly extensionPath: string;
  readonly getConfig: () => {
    readonly bunPath?: string;
    readonly repositoryPath?: string;
    readonly databasePath?: string;
  };
  readonly getWorkspaceRoots: () => readonly string[];
}

export class ServerApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message = code,
  ) {
    super(message);
    this.name = "ServerApiError";
  }
}

export function parseDescriptor(value: unknown): ServerDescriptor {
  if (!value || typeof value !== "object") {
    throw new ServerApiError(503, "SERVER_INCOMPATIBLE", "Invalid AlphaCode server descriptor.");
  }
  const descriptor = value as Partial<ServerDescriptor>;
  if (
    descriptor.protocolVersion !== 2
    || typeof descriptor.origin !== "string"
    || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(descriptor.origin)
    || Number(new URL(descriptor.origin).port) > 65535
    || typeof descriptor.token !== "string"
    || !/^[\w-]{32,256}$/.test(descriptor.token)
    || typeof descriptor.instanceId !== "string"
    || !descriptor.instanceId
  ) {
    throw new ServerApiError(503, "SERVER_INCOMPATIBLE", "Incompatible AlphaCode App Server protocol.");
  }
  return descriptor as ServerDescriptor;
}

function normalizeFsPath(value: string): string {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function hasServerEntry(root: string): { entry: string; sourceMode: boolean } | undefined {
  const sourceEntry = join(root, "apps", "alphacode-app-server", "src", "main.ts");
  if (existsSync(sourceEntry)) return { entry: sourceEntry, sourceMode: true };
  const distEntry = join(root, "apps", "alphacode-app-server", "dist", "main.js");
  if (existsSync(distEntry)) return { entry: distEntry, sourceMode: false };
  return undefined;
}

export function resolveServerEntry(
  extensionPath: string,
  configuredRepoPath: string | undefined,
  workspaceRoots: readonly string[],
): { root: string; entry: string; sourceMode: boolean } {
  const candidates: string[] = [];
  if (configuredRepoPath?.trim()) candidates.push(resolve(configuredRepoPath.trim()));

  // Walk up from extensionPath (covers monorepo apps/alphacode-vscode during dev/F5)
  let current = resolve(extensionPath);
  for (let depth = 0; depth < 5; depth += 1) {
    candidates.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  for (const root of workspaceRoots) {
    candidates.push(resolve(root));
  }

  for (const candidate of candidates) {
    const found = hasServerEntry(candidate);
    if (found) return { root: candidate, ...found };
  }

  throw new ServerApiError(
    503,
    "SERVER_REPO_NOT_FOUND",
    "Could not locate apps/alphacode-app-server. Set alphacode.repositoryPath in VS Code settings.",
  );
}

/**
 * Direct loopback HTTP request to AlphaCode App Server.
 * Credentials stay strictly inside the Extension Host and are never exposed to the Webview.
 */
export function loopbackRequestJson<T>(
  descriptor: ServerDescriptor,
  path: string,
  method: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  if (!path.startsWith("/api/") || path.includes("\r") || path.includes("\n")) {
    return Promise.reject(new ServerApiError(400, "INVALID_API_PATH", "Invalid API path."));
  }
  const origin = new URL(descriptor.origin);
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");

  return new Promise<T>((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: origin.port,
        path,
        method,
        signal,
        headers: {
          authorization: `Bearer ${descriptor.token}`,
          origin: descriptor.origin,
          accept: "application/json",
          ...(payload ? { "content-type": "application/json", "content-length": String(payload.byteLength) } : {}),
        },
      },
      res => {
        clearTimeout(timer);
        const status = res.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          res.destroy();
          rejectPromise(new ServerApiError(502, "SERVER_REDIRECT_REJECTED", "Server redirect rejected."));
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("error", err => rejectPromise(new ServerApiError(503, "SERVER_IO_ERROR", err.message)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = undefined;
          if (text.trim()) {
            try {
              parsed = JSON.parse(text);
            } catch {
              if (status >= 200 && status < 300) {
                rejectPromise(new ServerApiError(status, "INVALID_JSON", "Unexpected non-JSON server response."));
                return;
              }
            }
          }
          if (status < 200 || status >= 300) {
            const code = typeof (parsed as { code?: unknown } | undefined)?.code === "string"
              ? (parsed as { code: string }).code
              : `HTTP_${status}`;
            rejectPromise(new ServerApiError(status, code, code));
            return;
          }
          resolvePromise(parsed as T);
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new ServerApiError(504, "SERVER_REQUEST_TIMEOUT", "Request timed out."));
    }, 30_000);

    req.once("error", err => {
      clearTimeout(timer);
      if (err instanceof ServerApiError) {
        rejectPromise(err);
        return;
      }
      rejectPromise(new ServerApiError(503, "SERVER_UNAVAILABLE", err.message));
    });

    req.end(payload);
  });
}

export function defaultDescriptorPath(databasePath?: string): string {
  const rawDb = databasePath?.trim()
    || process.env.ALPHACODE_DB?.trim()
    || join(process.env.ALPHACODE_HOME?.trim() || join(homedir(), ".alphacode"), "sessions.db");
  const resolvedDb = resolve(rawDb);
  return join(dirname(resolvedDb), `.${basename(resolvedDb)}.server`, "server.json");
}

async function tryDiscoverLiveDescriptor(databasePath?: string): Promise<ServerDescriptor | undefined> {
  const descriptorFile = defaultDescriptorPath(databasePath);
  if (!existsSync(descriptorFile)) return undefined;
  try {
    const raw = JSON.parse(await readFile(descriptorFile, "utf8")) as unknown;
    const descriptor = parseDescriptor(raw);
    const info = await loopbackRequestJson<{ instanceId?: string; protocolVersion?: number }>(
      descriptor,
      "/api/info",
      "GET",
      undefined,
      AbortSignal.timeout(1_500),
    );
    if (info.instanceId === descriptor.instanceId && info.protocolVersion === 2) {
      return descriptor;
    }
  } catch {
    // Stale or unreachable descriptor; fall through to --ensure bootstrap.
  }
  return undefined;
}

export class AlphaCodeServerBridge {
  private descriptorPromise?: Promise<ServerDescriptor>;
  private lastDescriptor?: ServerDescriptor;

  constructor(private readonly options: ServerBridgeOptions) {}

  reset(): void {
    this.descriptorPromise = undefined;
    this.lastDescriptor = undefined;
  }

  async connect(): Promise<ServerDescriptor> {
    if (this.descriptorPromise) return this.descriptorPromise;

    this.descriptorPromise = (async () => {
      const config = this.options.getConfig();

      // Fast path: reuse an already-running shared AlphaCode App Server without spawning Bun.
      const liveDescriptor = await tryDiscoverLiveDescriptor(config.databasePath);
      if (liveDescriptor) {
        this.lastDescriptor = liveDescriptor;
        return liveDescriptor;
      }

      const bunExe = config.bunPath?.trim() || "bun";
      const target = resolveServerEntry(
        this.options.extensionPath,
        config.repositoryPath,
        this.options.getWorkspaceRoots(),
      );

      const args = ["--no-env-file"];
      if (target.sourceMode) args.push("--conditions=alpha-source");
      args.push(target.entry, "--ensure");
      if (config.databasePath?.trim()) {
        args.push("--database", config.databasePath.trim());
      }

      let stdout: string;
      try {
        const result = await execute(bunExe, args, {
          cwd: target.root,
          windowsHide: true,
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
        });
        stdout = result.stdout;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new ServerApiError(
          503,
          "SERVER_START_FAILED",
          `Failed to start or discover AlphaCode App Server via "${bunExe}". ${detail}`,
        );
      }

      const ready = stdout
        .split(/\r?\n/)
        .map(line => {
          try {
            return JSON.parse(line) as { event?: string; descriptorPath?: string };
          } catch {
            return null;
          }
        })
        .find(value => value?.event === "ready" && typeof value.descriptorPath === "string");

      if (!ready?.descriptorPath) {
        throw new ServerApiError(503, "SERVER_START_FAILED", "AlphaCode App Server did not report ready descriptor.");
      }

      const rawDescriptor = JSON.parse(await readFile(ready.descriptorPath, "utf8")) as unknown;
      const descriptor = parseDescriptor(rawDescriptor);
      const info = await loopbackRequestJson<{ instanceId?: string; protocolVersion?: number }>(
        descriptor,
        "/api/info",
        "GET",
        undefined,
        AbortSignal.timeout(5_000),
      );
      if (info.instanceId !== descriptor.instanceId || info.protocolVersion !== 2) {
        throw new ServerApiError(503, "SERVER_IDENTITY_MISMATCH", "App Server identity verification failed.");
      }

      this.lastDescriptor = descriptor;
      return descriptor;
    })().catch(error => {
      this.descriptorPromise = undefined;
      this.lastDescriptor = undefined;
      throw error;
    });

    return this.descriptorPromise;
  }

  async requestJson<T>(path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
    const descriptor = await this.connect();
    try {
      return await loopbackRequestJson<T>(descriptor, path, method, body, signal);
    } catch (error) {
      if (
        error instanceof ServerApiError
        && (error.code === "SERVER_UNAVAILABLE" || error.code === "SERVER_IO_ERROR")
        && !signal?.aborted
      ) {
        this.reset();
      }
      throw error;
    }
  }

  async ensureWorkspaceProject(workspaceRoot: string): Promise<ProjectInfo> {
    const normalizedTarget = normalizeFsPath(workspaceRoot);
    const { projects } = await this.requestJson<{ projects: ProjectInfo[] }>("/api/projects", "GET");
    const existing = projects.find(project => normalizeFsPath(project.workspaceRoot) === normalizedTarget);
    if (existing) return existing;

    const name = basename(workspaceRoot) || "Workspace";
    const { project } = await this.requestJson<{ project: ProjectInfo }>("/api/projects", "POST", {
      name: name.slice(0, 100),
      workspaceRoot,
    });
    return project;
  }

  subscribeSse<T>(
    path: string,
    onEvent: (data: T) => void,
    onStatus: (status: StreamStatus) => void,
    signal: AbortSignal,
  ): void {
    if (!path.startsWith("/api/") || path.includes("\r") || path.includes("\n")) {
      onStatus("error");
      return;
    }

    let attempt = 0;

    const runLoop = async () => {
      while (!signal.aborted) {
        onStatus(attempt === 0 ? "connecting" : "reconnecting");
        let terminal = false;

        try {
          const descriptor = await this.connect();
          const origin = new URL(descriptor.origin);
          await new Promise<void>((resolveStream, rejectStream) => {
            const req = httpRequest(
              {
                hostname: "127.0.0.1",
                port: origin.port,
                path,
                method: "GET",
                signal,
                headers: {
                  authorization: `Bearer ${descriptor.token}`,
                  origin: descriptor.origin,
                  accept: "text/event-stream",
                  "cache-control": "no-cache",
                },
              },
              res => {
                const status = res.statusCode ?? 502;
                if (status === 401 || status === 403 || status === 404) {
                  terminal = true;
                  res.resume();
                  rejectStream(new ServerApiError(status, `HTTP_${status}`));
                  return;
                }
                if (status < 200 || status >= 300) {
                  res.resume();
                  rejectStream(new ServerApiError(status, `HTTP_${status}`));
                  return;
                }

                attempt = 0;
                onStatus("connected");

                let buffer = "";
                const flushFrame = (frame: string) => {
                  const dataLines: string[] = [];
                  for (const line of frame.split(/\r?\n/)) {
                    if (line.startsWith("data:")) {
                      dataLines.push(line.slice(5).trimStart());
                    }
                  }
                  if (dataLines.length === 0) return;
                  try {
                    const parsed = JSON.parse(dataLines.join("\n")) as T;
                    onEvent(parsed);
                  } catch {
                    // Ignore malformed or comment keepalive frames.
                  }
                };

                res.setEncoding("utf8");
                res.on("data", (chunk: string) => {
                  buffer += chunk;
                  let splitIndex = buffer.indexOf("\n\n");
                  let separatorLen = 2;
                  const crlfIndex = buffer.indexOf("\r\n\r\n");
                  if (crlfIndex !== -1 && (splitIndex === -1 || crlfIndex < splitIndex)) {
                    splitIndex = crlfIndex;
                    separatorLen = 4;
                  }
                  while (splitIndex !== -1) {
                    const frame = buffer.slice(0, splitIndex);
                    buffer = buffer.slice(splitIndex + separatorLen);
                    flushFrame(frame);
                    splitIndex = buffer.indexOf("\n\n");
                    separatorLen = 2;
                    const nextCrlf = buffer.indexOf("\r\n\r\n");
                    if (nextCrlf !== -1 && (splitIndex === -1 || nextCrlf < splitIndex)) {
                      splitIndex = nextCrlf;
                      separatorLen = 4;
                    }
                  }
                });

                res.on("end", () => resolveStream());
                res.on("error", err => rejectStream(err));
              },
            );

            req.on("error", err => rejectStream(err));
            req.end();
          });
        } catch (error) {
          if (signal.aborted) return;
          if (terminal) {
            onStatus("error");
            return;
          }
          if (
            error instanceof ServerApiError
            && (error.code === "SERVER_UNAVAILABLE" || error.code === "SERVER_START_FAILED")
          ) {
            this.reset();
          }
        }

        if (signal.aborted) return;
        attempt += 1;
        const delayMs = Math.min(8_000, 1_000 * 2 ** Math.min(attempt - 1, 3));
        await new Promise<void>(done => {
          const timer = setTimeout(done, delayMs);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              done();
            },
            { once: true },
          );
        });
      }
    };

    void runLoop();
  }

  get connectedDescriptor(): ServerDescriptor | undefined {
    return this.lastDescriptor;
  }
}
