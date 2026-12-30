import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Json, JsonObject, Tool, ToolContext } from '@alpha/adk/core';
import type { CodingContext } from '../contracts';
import type {
  McpClientHandle,
  McpConnectOptions,
  McpDiagnostic,
  McpHttpServerConfig,
  McpServerConfig,
  McpServerRuntimeStatus,
  McpSessionManager,
  McpStdioServerConfig,
  McpToolAnnotations,
  McpToolCallResult,
  McpToolDefinition,
  McpToolImage,
} from './contracts';
import { encode } from '../internal';
import { formatMcpQualifiedToolName } from './config';
import {
  McpAuthRequiredError,
  isMcpAuthRequiredError,
  type McpOAuthAuthProvider,
} from './oauth';

const MCP_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const MAX_TOOL_PAGES = 10;
const MAX_TOOLS_PER_SERVER = 200;
const MAX_TOOL_OUTPUT_BYTES = 64 * 1024;
const MAX_MCP_IMAGES_PER_CALL = 6;
const MAX_MCP_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_STDERR_BYTES = 4096;
const VISION_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

interface JsonRpcResponse {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string; readonly data?: unknown };
}

interface RpcTransport {
  request(method: string, params: Record<string, unknown> | undefined, timeoutMs: number, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeJson(value: unknown, depth = 0): Json | undefined {
  if (depth > 16) return null;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    const items: Json[] = [];
    for (const item of value) {
      const clean = sanitizeJson(item, depth + 1);
      if (clean !== undefined) items.push(clean);
    }
    return Object.freeze(items);
  }
  if (isRecord(value)) {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value)) {
      const clean = sanitizeJson(v, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return Object.freeze(out);
  }
  return undefined;
}

function normalizeInputSchema(raw: unknown): JsonObject {
  const sanitized = isRecord(raw) ? sanitizeJson(raw) : undefined;
  if (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
    const obj = sanitized as Record<string, Json>;
    if (obj.type === 'object') return Object.freeze(obj);
    return Object.freeze({ ...obj, type: 'object' });
  }
  return Object.freeze({ type: 'object', properties: Object.freeze({}) });
}

function parseAnnotations(raw: unknown): McpToolAnnotations | undefined {
  if (!isRecord(raw)) return undefined;
  const out: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  } = {};
  if (typeof raw.title === 'string' && raw.title.trim()) out.title = raw.title.trim();
  if (typeof raw.readOnlyHint === 'boolean') out.readOnlyHint = raw.readOnlyHint;
  if (typeof raw.destructiveHint === 'boolean') out.destructiveHint = raw.destructiveHint;
  if (typeof raw.idempotentHint === 'boolean') out.idempotentHint = raw.idempotentHint;
  if (typeof raw.openWorldHint === 'boolean') out.openWorldHint = raw.openWorldHint;
  return Object.keys(out).length > 0 ? Object.freeze(out) : undefined;
}

function clipTextBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const notice = '\n...[MCP output truncated]';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(notice, 'utf8'));
  let end = Math.min(text.length, budget);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > budget) {
    end -= Math.max(1, Math.floor((Buffer.byteLength(text.slice(0, end), 'utf8') - budget) / 2));
  }
  return `${text.slice(0, end)}${notice}`;
}

export function formatMcpCallResult(raw: unknown): McpToolCallResult {
  if (!isRecord(raw)) {
    return { content: clipTextBytes(String(raw ?? ''), MAX_TOOL_OUTPUT_BYTES), isError: false };
  }
  const isError = raw.isError === true;
  const parts: string[] = [];
  const images: McpToolImage[] = [];
  if (Array.isArray(raw.content)) {
    for (const block of raw.content) {
      if (!isRecord(block)) continue;
      const type = typeof block.type === 'string' ? block.type : '';
      if (type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      } else if (type === 'image') {
        const mime = typeof block.mimeType === 'string' ? block.mimeType.trim().toLowerCase() : 'image/*';
        const data = typeof block.data === 'string' ? block.data.trim() : '';
        const approxBytes = data ? Math.round((data.length * 3) / 4) : 0;
        const size = data ? `${approxBytes} bytes` : 'binary';
        parts.push(`[Image content: ${mime}, ${size}]`);
        if (data && VISION_IMAGE_TYPES.has(mime) && approxBytes > 0 && approxBytes <= MAX_MCP_IMAGE_BYTES && images.length < MAX_MCP_IMAGES_PER_CALL) {
          images.push(Object.freeze({ mediaType: mime, data, bytes: approxBytes }));
        }
      } else if (type === 'audio') {
        const mime = typeof block.mimeType === 'string' ? block.mimeType : 'audio/*';
        parts.push(`[Audio content: ${mime}]`);
      } else if (type === 'resource' && isRecord(block.resource)) {
        const uri = typeof block.resource.uri === 'string' ? block.resource.uri : 'resource';
        if (typeof block.resource.text === 'string') {
          parts.push(`[Resource ${uri}]\n${block.resource.text}`);
        } else {
          parts.push(`[Binary resource: ${uri}]`);
        }
      } else if (type === 'resource_link') {
        const uri = typeof block.uri === 'string' ? block.uri : '';
        const name = typeof block.name === 'string' ? block.name : uri;
        parts.push(`[Resource link: ${name}${uri && uri !== name ? ` (${uri})` : ''}]`);
      } else {
        parts.push(JSON.stringify(block));
      }
    }
  }
  if (raw.structuredContent !== undefined) {
    try {
      const structured = JSON.stringify(raw.structuredContent, null, 2);
      if (structured && !parts.includes(structured)) parts.push(structured);
    } catch {
      // Ignore unserializable structuredContent.
    }
  }
  const joined = parts.length > 0 ? parts.join('\n\n') : '';
  return {
    content: clipTextBytes(joined, MAX_TOOL_OUTPUT_BYTES),
    isError,
    ...(images.length > 0 ? { images: Object.freeze(images) } : {}),
  };
}

function createStdioTransport(server: McpStdioServerConfig, defaultCwd?: string): RpcTransport {
  let nextId = 1;
  let closed = false;
  let stdoutBuffer = '';
  let stderrTail = '';
  const pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (reason: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    cleanupAbort?: () => void;
  }>();

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(server.command, [...server.args], {
      cwd: server.cwd ?? defaultCwd,
      env: server.env ? { ...process.env, ...server.env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to spawn MCP server process.';
    throw new Error(message, { cause: error });
  }

  const failAll = (reason: Error) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      pending.delete(id);
      entry.reject(reason);
    }
  };

  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail += chunk.toString('utf8');
    if (stderrTail.length > MAX_STDERR_BYTES) {
      stderrTail = stderrTail.slice(-MAX_STDERR_BYTES);
    }
  });

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuffer += chunk.toString('utf8');
    let newlineIndex = stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '').trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      newlineIndex = stdoutBuffer.indexOf('\n');
      if (!line) continue;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line) as JsonRpcResponse;
      } catch {
        // Ignore non-JSON log lines written to stdout by third-party MCP servers.
        continue;
      }
      if (typeof msg.id === 'number') {
        const waiter = pending.get(msg.id);
        if (!waiter) continue;
        clearTimeout(waiter.timer);
        waiter.cleanupAbort?.();
        pending.delete(msg.id);
        if (msg.error) {
          waiter.reject(new Error(msg.error.message || `MCP JSON-RPC error (${msg.error.code ?? 'unknown'})`));
        } else {
          waiter.resolve(msg.result);
        }
      }
    }
  });

  child.on('error', (error) => {
    closed = true;
    failAll(new Error(`MCP stdio error: ${error.message}`));
  });

  child.on('exit', (code, signal) => {
    closed = true;
    const suffix = stderrTail.trim() ? ` (${stderrTail.trim().slice(-240)})` : '';
    failAll(new Error(`MCP server exited (${code !== null ? `code ${code}` : `signal ${signal ?? 'unknown'}`})${suffix}`));
  });

  const writeMessage = (payload: Record<string, unknown>) => {
    if (closed || !child.stdin.writable) {
      throw new Error('MCP stdio transport is closed.');
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  return {
    request(method, params, timeoutMs, signal) {
      if (closed) return Promise.reject(new Error('MCP stdio transport is closed.'));
      if (signal?.aborted) return Promise.reject(new Error('MCP request aborted.'));
      const id = nextId++;
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          const entry = pending.get(id);
          if (!entry) return;
          entry.cleanupAbort?.();
          pending.delete(id);
          reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms.`));
        }, timeoutMs);

        let cleanupAbort: (() => void) | undefined;
        if (signal) {
          const onAbort = () => {
            const entry = pending.get(id);
            if (!entry) return;
            clearTimeout(entry.timer);
            pending.delete(id);
            try {
              writeMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'Client aborted' } });
            } catch {
              // Best effort notification.
            }
            reject(new Error('MCP request aborted.'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
          cleanupAbort = () => signal.removeEventListener('abort', onAbort);
        }

        pending.set(id, { resolve, reject, timer, cleanupAbort });
        try {
          writeMessage({
            jsonrpc: '2.0',
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          });
        } catch (error) {
          clearTimeout(timer);
          cleanupAbort?.();
          pending.delete(id);
          reject(error instanceof Error ? error : new Error('Failed to write MCP stdio request.'));
        }
      });
    },
    async notify(method, params) {
      if (closed) return;
      try {
        writeMessage({
          jsonrpc: '2.0',
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch {
        // Ignore notification write errors on closing stream.
      }
    },
    async close() {
      if (closed && child.exitCode !== null) return;
      closed = true;
      failAll(new Error('MCP client closed.'));
      try { child.stdin.end(); } catch { /* ignore */ }
      if (child.exitCode !== null || child.killed) return;
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(killTimer);
          clearTimeout(hardTimer);
          resolve();
        };
        const killTimer = setTimeout(() => {
          try { child.kill(); } catch { /* ignore */ }
        }, 250);
        const hardTimer = setTimeout(finish, 800);
        child.once('exit', finish);
      });
    },
  };
}

function extractRpcFromSse(sseText: string, expectedId: number): JsonRpcResponse | undefined {
  const events = sseText.replace(/\r\n/g, '\n').split('\n\n');
  let fallback: JsonRpcResponse | undefined;
  for (const event of events) {
    const dataLines: string[] = [];
    for (const line of event.split('\n')) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const rawData = dataLines.join('\n').trim();
    if (!rawData) continue;
    try {
      const parsed = JSON.parse(rawData) as unknown;
      if (isRecord(parsed)) {
        const rpc = parsed as JsonRpcResponse;
        if (rpc.id === expectedId) return rpc;
        if (rpc.result !== undefined || rpc.error !== undefined) fallback = rpc;
      }
    } catch {
      // Ignore non-JSON SSE chunks.
    }
  }
  return fallback;
}

function hasAuthorizationHeader(headers?: Readonly<Record<string, string>>): boolean {
  if (!headers) return false;
  return Object.keys(headers).some(key => key.toLowerCase() === 'authorization');
}

function createHttpTransport(
  server: McpHttpServerConfig,
  fetchImpl: typeof fetch = fetch,
  authProvider?: McpOAuthAuthProvider,
): RpcTransport {
  let nextId = 1;
  let sessionId: string | undefined;

  const buildHeaders = async (tokenOverride?: string): Promise<Record<string, string>> => {
    const headers: Record<string, string> = {
      ...(server.headers ?? {}),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    };
    if (tokenOverride) {
      headers.Authorization = `Bearer ${tokenOverride}`;
    } else if (authProvider && !hasAuthorizationHeader(server.headers)) {
      const token = await authProvider.getAccessToken(server).catch(() => undefined);
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  };

  return {
    async request(method, params, timeoutMs, signal) {
      const id = nextId++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms.`)), timeoutMs);
      const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
      try {
        let response = await fetchImpl(server.url, {
          method: 'POST',
          headers: await buildHeaders(),
          body,
          signal: combinedSignal,
        });
        if (response.status === 401 && authProvider?.onUnauthorized && !hasAuthorizationHeader(server.headers)) {
          const wwwAuth = response.headers.get('www-authenticate') ?? undefined;
          const refreshedToken = await authProvider.onUnauthorized(server, wwwAuth).catch(() => undefined);
          if (refreshedToken) {
            response = await fetchImpl(server.url, {
              method: 'POST',
              headers: await buildHeaders(refreshedToken),
              body,
              signal: combinedSignal,
            });
          }
        }
        const newSessionId = response.headers.get('mcp-session-id');
        if (newSessionId) sessionId = newSessionId;

        const text = await response.text();
        if (response.status === 401) {
          const wwwAuth = response.headers.get('www-authenticate') ?? undefined;
          throw new McpAuthRequiredError(
            `MCP server "${server.name}" requires OAuth authentication.`,
            wwwAuth,
          );
        }
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim() + (text ? `: ${text.slice(0, 200)}` : ''));
        }
        const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
        let rpc: JsonRpcResponse | undefined;
        if (contentType.includes('text/event-stream')) {
          rpc = extractRpcFromSse(text, id);
        } else {
          const parsed = JSON.parse(text) as unknown;
          if (Array.isArray(parsed)) {
            rpc = parsed.find((item): item is JsonRpcResponse => isRecord(item) && item.id === id)
              ?? (isRecord(parsed[0]) ? parsed[0] as JsonRpcResponse : undefined);
          } else if (isRecord(parsed)) {
            rpc = parsed as JsonRpcResponse;
          }
        }
        if (!rpc) {
          throw new Error(`Invalid MCP HTTP response for "${method}".`);
        }
        if (rpc.error) {
          throw new Error(rpc.error.message || `MCP JSON-RPC error (${rpc.error.code ?? 'unknown'})`);
        }
        return rpc.result;
      } catch (error) {
        if (controller.signal.aborted) {
          const reason = controller.signal.reason;
          throw reason instanceof Error ? reason : new Error(`MCP request "${method}" timed out after ${timeoutMs}ms.`);
        }
        throw error instanceof Error ? error : new Error('MCP HTTP request failed.');
      } finally {
        clearTimeout(timer);
      }
    },
    async notify(method, params) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      try {
        await fetchImpl(server.url, {
          method: 'POST',
          headers: await buildHeaders(),
          body: JSON.stringify({
            jsonrpc: '2.0',
            method,
            ...(params !== undefined ? { params } : {}),
          }),
          signal: controller.signal,
        });
      } catch {
        // Best-effort notification.
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      if (!sessionId) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2_000);
      try {
        await fetchImpl(server.url, {
          method: 'DELETE',
          headers: await buildHeaders(),
          signal: controller.signal,
        });
      } catch {
        // Ignore session close errors.
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export async function connectMcpServer(
  server: McpServerConfig,
  options: McpConnectOptions = {},
): Promise<McpClientHandle> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? server.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const transport = server.transport === 'stdio'
    ? createStdioTransport(server, options.cwd)
    : createHttpTransport(server, options.fetchImpl, options.authProvider);

  try {
    const initRaw = await transport.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'alphacode', version: '1.0.0' },
      },
      timeoutMs,
      options.signal,
    );
    await transport.notify('notifications/initialized');

    const initObj = isRecord(initRaw) ? initRaw : {};
    const protocolVersion = typeof initObj.protocolVersion === 'string' ? initObj.protocolVersion : undefined;
    const rawServerInfo = isRecord(initObj.serverInfo) ? initObj.serverInfo : undefined;
    const serverInfo = rawServerInfo
      ? Object.freeze({
        ...(typeof rawServerInfo.name === 'string' ? { name: rawServerInfo.name } : {}),
        ...(typeof rawServerInfo.version === 'string' ? { version: rawServerInfo.version } : {}),
      })
      : undefined;

    const tools: McpToolDefinition[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const listRaw = await transport.request(
        'tools/list',
        cursor ? { cursor } : undefined,
        timeoutMs,
        options.signal,
      );
      const listObj = isRecord(listRaw) ? listRaw : {};
      const pageTools = Array.isArray(listObj.tools) ? listObj.tools : [];
      for (const rawTool of pageTools) {
        if (tools.length >= MAX_TOOLS_PER_SERVER) break;
        if (!isRecord(rawTool) || typeof rawTool.name !== 'string' || !rawTool.name.trim()) continue;
        const toolName = rawTool.name.trim();
        const description = typeof rawTool.description === 'string' ? rawTool.description.trim() : '';
        const inputSchema = normalizeInputSchema(rawTool.inputSchema);
        const annotations = parseAnnotations(rawTool.annotations);
        tools.push(Object.freeze({
          name: toolName,
          qualifiedName: formatMcpQualifiedToolName(server.name, toolName),
          serverName: server.name,
          description: description || `MCP tool "${toolName}" from server "${server.name}".`,
          inputSchema,
          ...(annotations ? { annotations } : {}),
        }));
      }
      const nextCursor = typeof listObj.nextCursor === 'string' && listObj.nextCursor.trim()
        ? listObj.nextCursor.trim()
        : undefined;
      if (!nextCursor || tools.length >= MAX_TOOLS_PER_SERVER) break;
      cursor = nextCursor;
    }

    const status: McpServerRuntimeStatus = Object.freeze({
      name: server.name,
      transport: server.transport,
      scope: server.scope,
      sourcePath: server.sourcePath,
      ...(server.pluginId ? { pluginId: server.pluginId } : {}),
      disabled: false,
      status: 'connected',
      tools: Object.freeze(tools),
      ...(serverInfo ? { serverInfo } : {}),
      ...(protocolVersion ? { protocolVersion } : {}),
      latencyMs: Math.max(0, Date.now() - startedAt),
    });

    return {
      server,
      status,
      async callTool(toolName, args, signal) {
        const callTimeout = server.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
        const resultRaw = await transport.request(
          'tools/call',
          { name: toolName, arguments: args },
          callTimeout,
          signal,
        );
        return formatMcpCallResult(resultRaw);
      },
      async close() {
        await transport.close();
      },
    };
  } catch (error) {
    await transport.close().catch(() => undefined);
    throw error;
  }
}

export async function testMcpServer(
  server: McpServerConfig,
  options: McpConnectOptions = {},
): Promise<McpServerRuntimeStatus> {
  if (server.disabled) {
    return Object.freeze({
      name: server.name,
      transport: server.transport,
      scope: server.scope,
      sourcePath: server.sourcePath,
      ...(server.pluginId ? { pluginId: server.pluginId } : {}),
      disabled: true,
      status: 'disabled',
      tools: Object.freeze([]),
    });
  }
  const startedAt = Date.now();
  try {
    const handle = await connectMcpServer(server, options);
    const status = handle.status;
    await handle.close().catch(() => undefined);
    return status;
  } catch (error) {
    const authRequired = isMcpAuthRequiredError(error);
    return Object.freeze({
      name: server.name,
      transport: server.transport,
      scope: server.scope,
      sourcePath: server.sourcePath,
      ...(server.pluginId ? { pluginId: server.pluginId } : {}),
      disabled: false,
      status: authRequired ? 'auth_required' : 'error',
      tools: Object.freeze([]),
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: error instanceof Error ? error.message : 'Unable to connect to MCP server.',
    });
  }
}

function createMcpAdkTool<C>(
  def: McpToolDefinition,
  handle: McpClientHandle,
  onImage?: McpConnectOptions['onImage'],
): Tool<CodingContext<C>> {
  const effect = def.annotations?.readOnlyHint === true ? 'read' : 'unknown';
  const description = `[MCP: ${def.serverName}] ${def.description}`;
  const info = Object.freeze({
    name: def.qualifiedName,
    description,
    inputSchema: def.inputSchema,
    effect,
  } as const);

  return Object.freeze({
    info,
    async prepare(raw: JsonObject, signal: AbortSignal) {
      if (signal.aborted) throw new Error('TOOL_INPUT_INVALID');
      const sanitized = isRecord(raw) ? sanitizeJson(raw) : undefined;
      if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) {
        throw new Error('TOOL_INPUT_INVALID');
      }
      const args = sanitized as JsonObject;
      return Object.freeze({
        arguments: args,
        async execute(ctx: ToolContext<CodingContext<C>>): Promise<string> {
          const budget = ctx.app?.state?.budget ?? MAX_TOOL_OUTPUT_BYTES;
          try {
            const callResult = await handle.callTool(def.name, args, ctx.signal);
            if (callResult.isError) {
              return encode({
                ok: false,
                code: 'MCP_TOOL_ERROR',
                detail: { server: def.serverName, tool: def.name, output: callResult.content },
              }, budget, 'compact');
            }
            const storedImages: Array<{
              kind: 'alpha.tool-image';
              source: 'upload';
              uploadId: string;
              path?: string;
              mediaType: string;
              size: number;
              sha256?: string;
            }> = [];
            if (onImage && callResult.images?.length) {
              for (const image of callResult.images) {
                try {
                  const stored = await onImage(image, { serverName: def.serverName, toolName: def.name });
                  if (stored) {
                    storedImages.push({
                      kind: 'alpha.tool-image',
                      source: 'upload',
                      uploadId: stored.uploadId,
                      ...(stored.path ? { path: stored.path } : {}),
                      mediaType: stored.mediaType,
                      size: stored.size,
                      ...(stored.sha256 ? { sha256: stored.sha256 } : {}),
                    });
                  }
                } catch {
                  // Never fail a completed MCP tool call if optional image persistence fails.
                }
              }
            }
            return encode({
              ok: true,
              data: {
                server: def.serverName,
                tool: def.name,
                output: callResult.content,
                ...(storedImages.length > 0 ? { images: storedImages } : {}),
              },
            }, budget, 'compact');
          } catch (error) {
            return encode({
              ok: false,
              code: 'MCP_CALL_FAILED',
              detail: {
                server: def.serverName,
                tool: def.name,
                message: error instanceof Error ? error.message : 'MCP tool invocation failed.',
              },
            }, budget, 'compact');
          }
        },
      });
    },
  });
}

export async function connectMcpServers<C = unknown>(
  servers: readonly McpServerConfig[],
  options: McpConnectOptions & { readonly untrustedServers?: readonly McpServerConfig[] } = {},
): Promise<McpSessionManager<C>> {
  const handles: McpClientHandle[] = [];
  const statuses: McpServerRuntimeStatus[] = [];
  const diagnostics: McpDiagnostic[] = [];
  const tools: Tool<CodingContext<C>>[] = [];
  const toolDefinitions: McpToolDefinition[] = [];
  const seenToolNames = new Set<string>();

  for (const server of options.untrustedServers ?? []) {
    statuses.push(Object.freeze({
      name: server.name,
      transport: server.transport,
      scope: server.scope,
      sourcePath: server.sourcePath,
      disabled: Boolean(server.disabled),
      status: 'untrusted',
      tools: Object.freeze([]),
    }));
  }

  const enabledServers: McpServerConfig[] = [];
  for (const server of servers) {
    if (server.disabled) {
      statuses.push(Object.freeze({
        name: server.name,
        transport: server.transport,
        scope: server.scope,
        sourcePath: server.sourcePath,
        disabled: true,
        status: 'disabled',
        tools: Object.freeze([]),
      }));
    } else {
      enabledServers.push(server);
    }
  }

  const results = await Promise.allSettled(
    enabledServers.map(async server => {
      const startedAt = Date.now();
      try {
        return { server, handle: await connectMcpServer(server, options) };
      } catch (error) {
        return {
          server,
          authRequired: isMcpAuthRequiredError(error),
          error: error instanceof Error ? error.message : 'Unable to connect to MCP server.',
          latencyMs: Math.max(0, Date.now() - startedAt),
        };
      }
    }),
  );

  for (const settled of results) {
    if (settled.status !== 'fulfilled') continue;
    const item = settled.value;
    if ('handle' in item && item.handle) {
      handles.push(item.handle);
      statuses.push(item.handle.status);
      for (const def of item.handle.status.tools) {
        if (seenToolNames.has(def.qualifiedName)) {
          diagnostics.push({
            severity: 'warning',
            code: 'MCP_TOOL_NAME_COLLISION',
            path: item.server.sourcePath,
            server: item.server.name,
            detail: `Skipped duplicate qualified tool "${def.qualifiedName}".`,
          });
          continue;
        }
        seenToolNames.add(def.qualifiedName);
        toolDefinitions.push(def);
        tools.push(createMcpAdkTool<C>(def, item.handle, options.onImage));
      }
    } else {
      const authRequired = 'authRequired' in item && item.authRequired === true;
      statuses.push(Object.freeze({
        name: item.server.name,
        transport: item.server.transport,
        scope: item.server.scope,
        sourcePath: item.server.sourcePath,
        ...(item.server.pluginId ? { pluginId: item.server.pluginId } : {}),
        disabled: false,
        status: authRequired ? 'auth_required' : 'error',
        tools: Object.freeze([]),
        latencyMs: item.latencyMs,
        error: item.error,
      }));
      diagnostics.push({
        severity: authRequired ? 'warning' : 'error',
        code: authRequired ? 'MCP_AUTH_REQUIRED' : 'MCP_CONNECT_FAILED',
        path: item.server.sourcePath,
        server: item.server.name,
        detail: item.error,
      });
    }
  }

  return {
    statuses: Object.freeze(statuses),
    tools: Object.freeze(tools),
    toolDefinitions: Object.freeze(toolDefinitions),
    diagnostics: Object.freeze(diagnostics),
    async close() {
      await Promise.allSettled(handles.map(handle => handle.close()));
    },
  };
}
