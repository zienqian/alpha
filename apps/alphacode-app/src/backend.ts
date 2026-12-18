import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";

const execute = promisify(execFile);
export interface Descriptor { origin: string; token: string; instanceId: string; protocolVersion: number }
export interface BackendOptions { root: string; bun: string; database?: string }
export type BackendStatus =
  | { state: "starting" }
  | { state: "ready" }
  | { state: "error"; code?: string };

const expandHome = (value: string, home: string) =>
  value === "~" ? home : /^~[/\\]/.test(value) ? join(home, value.slice(2)) : value;

function isProcessAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function resolveFastPathDescriptor(
  database?: string,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): Promise<{ database: string; descriptorPath: string } | undefined> {
  let databasePath: string;
  const explicit = database ?? env.ALPHACODE_DB;
  if (explicit !== undefined) {
    databasePath = resolve(expandHome(explicit, home));
  } else {
    const configDir = resolve(expandHome(env.ALPHACODE_HOME?.trim() || join(home, ".alphacode"), home));
    try {
      const configText = await readFile(join(configDir, "config.yaml"), "utf8");
      // Defer to the server CLI whenever config.yaml specifies a custom databasePath.
      if (/^\s*databasePath\s*:/m.test(configText)) return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    databasePath = resolve(configDir, "sessions.db");
  }

  let resolved: string;
  try {
    resolved = await realpath(databasePath);
  } catch {
    try {
      resolved = join(await realpath(dirname(databasePath)), basename(databasePath));
    } catch {
      return undefined;
    }
  }
  const normalized = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const directory = join(dirname(normalized), `.${basename(normalized)}.server`);
  return { database: normalized, descriptorPath: join(directory, "server.json") };
}

export async function tryDiscoverBackend(
  database?: string,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): Promise<Descriptor | undefined> {
  const target = await resolveFastPathDescriptor(database, env, home);
  if (!target) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(target.descriptorPath, "utf8"));
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as Partial<Descriptor> & { pid?: unknown; databasePath?: unknown };
  if (candidate.databasePath !== target.database || typeof candidate.pid !== "number" || !isProcessAlive(candidate.pid)) {
    return undefined;
  }
  let descriptor: Descriptor;
  try {
    descriptor = parseDescriptor(raw);
  } catch {
    return undefined;
  }
  try {
    const response = await forwardRequest(descriptor, "/api/info", "GET", undefined, undefined, AbortSignal.timeout(1500));
    const info = await response.json() as { instanceId?: string; protocolVersion?: number };
    if (!response.ok || info.instanceId !== descriptor.instanceId || info.protocolVersion !== 2) return undefined;
    return descriptor;
  } catch {
    return undefined;
  }
}

export function parseDescriptor(value: unknown): Descriptor {
  if (!value || typeof value !== "object") throw new Error("SERVER_INCOMPATIBLE");
  const descriptor = value as Descriptor;
  if (descriptor.protocolVersion !== 2 || typeof descriptor.origin !== "string"
    || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(descriptor.origin)
    || Number(new URL(descriptor.origin).port) > 65535 || typeof descriptor.token !== "string"
    || !/^[\w-]{32,256}$/.test(descriptor.token) || typeof descriptor.instanceId !== "string" || !descriptor.instanceId) {
    throw new Error("SERVER_INCOMPATIBLE");
  }
  return descriptor;
}

// node:http connects directly to loopback, regardless of the system proxy.
// The native credential stays in the main process; renderer headers are not forwarded.
export function forwardRequest(descriptor: Descriptor, path: string, method: string,
  body?: Uint8Array, contentType?: string, signal?: AbortSignal): Promise<Response> {
  if (!path.startsWith("/api/") || path.includes("\r") || path.includes("\n")) return Promise.reject(new Error("INVALID_API_PATH"));
  const origin = new URL(descriptor.origin);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: "127.0.0.1", port: origin.port, path, method, signal,
      headers: { authorization: `Bearer ${descriptor.token}`, origin: descriptor.origin,
        ...(contentType ? { "content-type": contentType } : {}), ...(body ? { "content-length": body.byteLength } : {}) },
    }, incoming => {
      clearTimeout(timer);
      const headers = new Headers({ "cache-control": "no-store" });
      for (const name of ["content-type", "content-disposition", "content-security-policy", "x-content-type-options", "referrer-policy"] as const) {
        const value = incoming.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      const status = incoming.statusCode ?? 502;
      // Never follow backend redirects or expose cookies/native credentials.
      if (status >= 300 && status < 400) { incoming.destroy(); reject(new Error("SERVER_REDIRECT_REJECTED")); return; }
      const stream = Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>;
      resolve(new Response(status === 204 ? null : stream, { status, headers }));
    });
    const timeoutMs = path.startsWith("/api/voice/") ? 240000 : 30000;
    const timer = setTimeout(() => request.destroy(new Error("SERVER_REQUEST_TIMEOUT")), timeoutMs);
    request.once("error", error => { clearTimeout(timer); reject(error); });
    request.end(body);
  });
}

export function createBackend(options: BackendOptions) {
  let connection: Promise<Descriptor> | undefined;
  const connect = () => connection ??= (async () => {
    // Warm-start fast path: reuse a live local daemon directly without spawning Bun.
    const existing = await tryDiscoverBackend(options.database);
    if (existing) return existing;
    const entry = join(options.root, "apps/alphacode-app-server/src/main.ts");
    const args = ["--no-env-file", "--conditions=alpha-source", entry, "--ensure"];
    if (options.database) args.push("--database", options.database);
    const { stdout } = await execute(options.bun, args, {
      cwd: options.root, windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
    }).catch(() => { throw new Error("SERVER_START_FAILED"); });
    const ready = stdout.split(/\r?\n/).map(line => { try { return JSON.parse(line); } catch { return null; } })
      .find(value => value?.event === "ready" && typeof value.descriptorPath === "string");
    if (!ready) throw new Error("SERVER_START_FAILED");
    const descriptor = parseDescriptor(JSON.parse(await readFile(ready.descriptorPath, "utf8")));
    const response = await forwardRequest(descriptor, "/api/info", "GET", undefined, undefined, AbortSignal.timeout(5000));
    const info = await response.json() as { instanceId?: string; protocolVersion?: number };
    if (!response.ok || info.instanceId !== descriptor.instanceId || info.protocolVersion !== 2) throw new Error("SERVER_IDENTITY_MISMATCH");
    return descriptor;
  })().catch(error => { connection = undefined; throw error; });

  return {
    connect,
    async forward(request: Request) {
      const url = new URL(request.url);
      const body = ["GET", "HEAD"].includes(request.method) ? undefined : new Uint8Array(await request.arrayBuffer());
      try {
        return await forwardRequest(await connect(), url.pathname + url.search, request.method,
          body, request.headers.get("content-type") ?? undefined, request.signal);
      } catch {
        // A failed POST may already have been accepted. Let the existing Web UI
        // retry with its original requestId rather than silently replaying it.
        if (!request.signal.aborted) connection = undefined;
        return Response.json({ code: "SERVER_UNAVAILABLE" }, { status: 503 });
      }
    },
  };
}
