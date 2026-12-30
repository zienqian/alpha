import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type {
  LoadMcpConfigOptions,
  McpConfigLoadResult,
  McpDiagnostic,
  McpServerConfig,
  McpServerScope,
  McpSourceStatus,
} from './contracts';

const MAX_CONFIG_BYTES = 128 * 1024;
const MAX_SERVERS_PER_FILE = 32;
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_QUALIFIED_TOOL_LENGTH = 64;
const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function sanitizeMcpSegment(value: string): string {
  const cleaned = value.trim().replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'item';
}

export function formatMcpQualifiedToolName(serverName: string, toolName: string): string {
  const safeServer = sanitizeMcpSegment(serverName);
  const safeTool = sanitizeMcpSegment(toolName);
  const base = `mcp__${safeServer}__${safeTool}`;
  if (base.length <= MAX_QUALIFIED_TOOL_LENGTH) return base;
  const hash = createHash('sha256').update(`${serverName}\0${toolName}`).digest('hex').slice(0, 6);
  const prefix = base.slice(0, MAX_QUALIFIED_TOOL_LENGTH - 7).replace(/_+$/g, '');
  return `${prefix}_${hash}`;
}

export function parseMcpQualifiedToolName(name: string): { readonly server: string; readonly tool: string } | undefined {
  if (!name.startsWith('mcp__')) return undefined;
  const rest = name.slice(5);
  const sep = rest.indexOf('__');
  if (sep <= 0 || sep >= rest.length - 2) return undefined;
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) };
}

function expandEnvValue(
  raw: string,
  env: Readonly<Record<string, string | undefined>>,
  missingVars: Set<string>,
): string {
  return raw.replace(ENV_PATTERN, (_match, varName: string, fallback: string | undefined) => {
    const resolved = env[varName];
    if (resolved !== undefined && resolved.length > 0) return resolved;
    if (fallback !== undefined) return fallback;
    missingVars.add(varName);
    return '';
  });
}

function normalizeTimeout(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, rounded));
}

function validateHttpUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export interface ParseMcpConfigOptions {
  readonly scope: McpServerScope;
  readonly path: string;
  readonly pluginId?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface ParseMcpConfigResult {
  readonly servers: readonly McpServerConfig[];
  readonly diagnostics: readonly McpDiagnostic[];
}

export function parseMcpConfig(raw: string, options: ParseMcpConfigOptions): ParseMcpConfigResult {
  const diagnostics: McpDiagnostic[] = [];
  const servers: McpServerConfig[] = [];
  const env = options.env ?? process.env;

  if (Buffer.byteLength(raw, 'utf8') > MAX_CONFIG_BYTES) {
    diagnostics.push({
      severity: 'error',
      code: 'MCP_CONFIG_TOO_LARGE',
      path: options.path,
      detail: `Config exceeds ${MAX_CONFIG_BYTES} bytes.`,
    });
    return { servers, diagnostics };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    diagnostics.push({
      severity: 'error',
      code: 'MCP_CONFIG_INVALID_JSON',
      path: options.path,
      detail: error instanceof Error ? error.message : 'Invalid JSON syntax.',
    });
    return { servers, diagnostics };
  }

  if (!isRecord(parsed)) {
    diagnostics.push({
      severity: 'error',
      code: 'MCP_CONFIG_INVALID_SHAPE',
      path: options.path,
      detail: 'Root JSON value must be an object containing "mcpServers".',
    });
    return { servers, diagnostics };
  }

  const rawMap = parsed.mcpServers ?? parsed.servers;
  if (rawMap === undefined) {
    return { servers, diagnostics };
  }
  if (!isRecord(rawMap)) {
    diagnostics.push({
      severity: 'error',
      code: 'MCP_CONFIG_INVALID_SHAPE',
      path: options.path,
      detail: '"mcpServers" must be an object mapping server names to configurations.',
    });
    return { servers, diagnostics };
  }

  const entries = Object.entries(rawMap);
  if (entries.length > MAX_SERVERS_PER_FILE) {
    diagnostics.push({
      severity: 'warning',
      code: 'MCP_SERVER_LIMIT',
      path: options.path,
      detail: `Only the first ${MAX_SERVERS_PER_FILE} servers were loaded.`,
    });
  }

  const seenSafeNames = new Set<string>();
  for (const [rawName, entry] of entries.slice(0, MAX_SERVERS_PER_FILE)) {
    const name = rawName.trim();
    if (!name || name.length > 64 || hasControlChars(name)) {
      diagnostics.push({
        severity: 'warning',
        code: 'MCP_SERVER_INVALID_NAME',
        path: options.path,
        server: rawName,
        detail: 'Server name must be 1-64 printable characters.',
      });
      continue;
    }
    if (!isRecord(entry)) {
      diagnostics.push({
        severity: 'warning',
        code: 'MCP_SERVER_INVALID_CONFIG',
        path: options.path,
        server: name,
        detail: 'Server configuration must be an object.',
      });
      continue;
    }

    const safeName = sanitizeMcpSegment(name).toLowerCase();
    if (seenSafeNames.has(safeName)) {
      diagnostics.push({
        severity: 'warning',
        code: 'MCP_SERVER_DUPLICATE_NAME',
        path: options.path,
        server: name,
        detail: 'Duplicate normalized server name ignored.',
      });
      continue;
    }
    seenSafeNames.add(safeName);

    const disabled = entry.disabled === true || entry.enabled === false;
    const timeoutMs = normalizeTimeout(entry.timeoutMs ?? entry.timeout) ?? DEFAULT_TIMEOUT_MS;
    const rawType = typeof entry.type === 'string' ? entry.type.trim().toLowerCase()
      : typeof entry.transport === 'string' ? entry.transport.trim().toLowerCase()
        : undefined;

    let transport: 'stdio' | 'http' | undefined;
    if (rawType === 'stdio') transport = 'stdio';
    else if (rawType === 'http' || rawType === 'streamable-http' || rawType === 'streamable_http' || rawType === 'sse') {
      transport = 'http';
    } else if (rawType !== undefined) {
      diagnostics.push({
        severity: 'warning',
        code: 'MCP_SERVER_UNSUPPORTED_TRANSPORT',
        path: options.path,
        server: name,
        detail: `Unsupported transport "${rawType}". Use "stdio" or "http".`,
      });
      continue;
    } else if (typeof entry.command === 'string' && entry.command.trim()) {
      transport = 'stdio';
    } else if (typeof entry.url === 'string' && entry.url.trim()) {
      transport = 'http';
    } else {
      diagnostics.push({
        severity: 'warning',
        code: 'MCP_SERVER_INVALID_CONFIG',
        path: options.path,
        server: name,
        detail: 'Server must specify either "command" (stdio) or "url" (http).',
      });
      continue;
    }

    const missingVars = new Set<string>();

    if (transport === 'stdio') {
      const rawCommand = typeof entry.command === 'string' ? entry.command.trim() : '';
      if (!rawCommand || hasControlChars(rawCommand)) {
        diagnostics.push({
          severity: 'warning',
          code: 'MCP_SERVER_INVALID_COMMAND',
          path: options.path,
          server: name,
          detail: 'Stdio MCP server requires a valid non-empty "command".',
        });
        continue;
      }
      const command = expandEnvValue(rawCommand, env, missingVars).trim();
      if (!command || hasControlChars(command)) {
        diagnostics.push({
          severity: 'warning',
          code: 'MCP_SERVER_INVALID_COMMAND',
          path: options.path,
          server: name,
          detail: 'Resolved stdio command is empty or invalid.',
        });
        continue;
      }

      const rawArgs = entry.args;
      const args: string[] = [];
      if (rawArgs !== undefined) {
        if (!Array.isArray(rawArgs) || !rawArgs.every(item => typeof item === 'string')) {
          diagnostics.push({
            severity: 'warning',
            code: 'MCP_SERVER_INVALID_ARGS',
            path: options.path,
            server: name,
            detail: '"args" must be an array of strings.',
          });
          continue;
        }
        for (const item of rawArgs) {
          args.push(expandEnvValue(item, env, missingVars));
        }
      }

      const envRecord: Record<string, string> = {};
      const envKeys: string[] = [];
      if (entry.env !== undefined) {
        if (!isRecord(entry.env)) {
          diagnostics.push({
            severity: 'warning',
            code: 'MCP_SERVER_INVALID_ENV',
            path: options.path,
            server: name,
            detail: '"env" must be a string-to-string object.',
          });
          continue;
        }
        for (const [key, val] of Object.entries(entry.env)) {
          if (typeof val !== 'string' || !key.trim() || hasControlChars(key)) continue;
          envKeys.push(key);
          envRecord[key] = expandEnvValue(val, env, missingVars);
        }
      }

      const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() && !hasControlChars(entry.cwd)
        ? expandEnvValue(entry.cwd.trim(), env, missingVars)
        : undefined;

      if (missingVars.size > 0) {
        diagnostics.push({
          severity: 'warning',
          code: 'MCP_ENV_UNSET',
          path: options.path,
          server: name,
          detail: `Unset environment variable(s): ${Array.from(missingVars).sort().join(', ')}`,
        });
      }

      servers.push(Object.freeze({
        name,
        transport: 'stdio',
        scope: options.scope,
        sourcePath: options.path,
        ...(options.pluginId ? { pluginId: options.pluginId } : {}),
        disabled,
        timeoutMs,
        command,
        args: Object.freeze(args),
        ...(envKeys.length > 0 ? { env: Object.freeze(envRecord) } : {}),
        envKeys: Object.freeze(envKeys),
        ...(cwd ? { cwd } : {}),
      }));
    } else {
      const rawUrl = typeof entry.url === 'string' ? entry.url.trim() : '';
      const expandedUrl = expandEnvValue(rawUrl, env, missingVars);
      const validUrl = validateHttpUrl(expandedUrl);
      if (!validUrl) {
        diagnostics.push({
          severity: 'warning',
          code: 'MCP_SERVER_INVALID_URL',
          path: options.path,
          server: name,
          detail: 'HTTP MCP server requires a valid http:// or https:// URL.',
        });
        continue;
      }

      const headersRecord: Record<string, string> = {};
      const headerKeys: string[] = [];
      if (entry.headers !== undefined) {
        if (!isRecord(entry.headers)) {
          diagnostics.push({
            severity: 'warning',
            code: 'MCP_SERVER_INVALID_HEADERS',
            path: options.path,
            server: name,
            detail: '"headers" must be a string-to-string object.',
          });
          continue;
        }
        for (const [key, val] of Object.entries(entry.headers)) {
          if (typeof val !== 'string' || !key.trim() || hasControlChars(key) || hasControlChars(val)) continue;
          headerKeys.push(key);
          headersRecord[key] = expandEnvValue(val, env, missingVars);
        }
      }

      if (missingVars.size > 0) {
        diagnostics.push({
          severity: 'warning',
          code: 'MCP_ENV_UNSET',
          path: options.path,
          server: name,
          detail: `Unset environment variable(s): ${Array.from(missingVars).sort().join(', ')}`,
        });
      }

      servers.push(Object.freeze({
        name,
        transport: 'http',
        scope: options.scope,
        sourcePath: options.path,
        ...(options.pluginId ? { pluginId: options.pluginId } : {}),
        disabled,
        timeoutMs,
        url: validUrl,
        ...(headerKeys.length > 0 ? { headers: Object.freeze(headersRecord) } : {}),
        headerKeys: Object.freeze(headerKeys),
      }));
    }
  }

  return { servers: Object.freeze(servers), diagnostics: Object.freeze(diagnostics) };
}

async function readOptionalFile(path: string): Promise<{ exists: boolean; content?: string; error?: string }> {
  try {
    const content = await readFile(path, 'utf8');
    return { exists: true, content };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { exists: false };
    }
    return {
      exists: true,
      error: error instanceof Error ? error.message : 'Unable to read MCP config file.',
    };
  }
}

export async function loadMcpConfig(options: LoadMcpConfigOptions): Promise<McpConfigLoadResult> {
  const sources: McpSourceStatus[] = [];
  const diagnostics: McpDiagnostic[] = [];
  const byName = new Map<string, McpServerConfig>();
  const untrustedServers: McpServerConfig[] = [];

  for (const pluginSource of options.pluginConfigPaths ?? []) {
    const trusted = pluginSource.trusted !== false;
    const file = await readOptionalFile(pluginSource.path);
    if (!file.exists) {
      sources.push(Object.freeze({
        scope: 'plugin',
        path: pluginSource.path,
        pluginId: pluginSource.pluginId,
        exists: false,
        trusted,
        loaded: 0,
      }));
      continue;
    }
    if (file.error !== undefined) {
      diagnostics.push({
        severity: 'error',
        code: 'MCP_CONFIG_READ_ERROR',
        path: pluginSource.path,
        detail: file.error,
      });
      sources.push(Object.freeze({
        scope: 'plugin',
        path: pluginSource.path,
        pluginId: pluginSource.pluginId,
        exists: true,
        trusted,
        loaded: 0,
      }));
      continue;
    }
    const parsed = parseMcpConfig(file.content ?? '', {
      scope: 'plugin',
      path: pluginSource.path,
      pluginId: pluginSource.pluginId,
      env: options.env,
    });
    diagnostics.push(...parsed.diagnostics);
    if (!trusted) {
      untrustedServers.push(...parsed.servers);
      sources.push(Object.freeze({
        scope: 'plugin',
        path: pluginSource.path,
        pluginId: pluginSource.pluginId,
        exists: true,
        trusted: false,
        loaded: 0,
      }));
      continue;
    }
    for (const server of parsed.servers) {
      byName.set(server.name, server);
    }
    sources.push(Object.freeze({
      scope: 'plugin',
      path: pluginSource.path,
      pluginId: pluginSource.pluginId,
      exists: true,
      trusted: true,
      loaded: parsed.servers.length,
    }));
  }

  if (options.userConfigPath) {
    const file = await readOptionalFile(options.userConfigPath);
    if (!file.exists) {
      sources.push(Object.freeze({
        scope: 'user',
        path: options.userConfigPath,
        exists: false,
        trusted: true,
        loaded: 0,
      }));
    } else if (file.error !== undefined) {
      diagnostics.push({
        severity: 'error',
        code: 'MCP_CONFIG_READ_ERROR',
        path: options.userConfigPath,
        detail: file.error,
      });
      sources.push(Object.freeze({
        scope: 'user',
        path: options.userConfigPath,
        exists: true,
        trusted: true,
        loaded: 0,
      }));
    } else {
      const parsed = parseMcpConfig(file.content ?? '', {
        scope: 'user',
        path: options.userConfigPath,
        env: options.env,
      });
      diagnostics.push(...parsed.diagnostics);
      for (const server of parsed.servers) {
        byName.set(server.name, server);
      }
      sources.push(Object.freeze({
        scope: 'user',
        path: options.userConfigPath,
        exists: true,
        trusted: true,
        loaded: parsed.servers.length,
      }));
    }
  }

  const projectTrusted = options.projectTrusted === true;
  const projectPaths = options.projectConfigPaths ?? [];
  for (const projectPath of projectPaths) {
    const file = await readOptionalFile(projectPath);
    if (!file.exists) {
      sources.push(Object.freeze({
        scope: 'project',
        path: projectPath,
        exists: false,
        trusted: projectTrusted,
        loaded: 0,
      }));
      continue;
    }
    if (file.error !== undefined) {
      diagnostics.push({
        severity: 'error',
        code: 'MCP_CONFIG_READ_ERROR',
        path: projectPath,
        detail: file.error,
      });
      sources.push(Object.freeze({
        scope: 'project',
        path: projectPath,
        exists: true,
        trusted: projectTrusted,
        loaded: 0,
      }));
      continue;
    }

    const parsed = parseMcpConfig(file.content ?? '', {
      scope: 'project',
      path: projectPath,
      env: options.env,
    });
    diagnostics.push(...parsed.diagnostics);

    if (!projectTrusted) {
      if (parsed.servers.length > 0) {
        untrustedServers.push(...parsed.servers);
        diagnostics.push({
          severity: 'warning',
          code: 'MCP_PROJECT_UNTRUSTED',
          path: projectPath,
          detail: `Skipped ${parsed.servers.length} project MCP server(s) because this project is not trusted.`,
        });
      }
      sources.push(Object.freeze({
        scope: 'project',
        path: projectPath,
        exists: true,
        trusted: false,
        loaded: 0,
      }));
      continue;
    }

    for (const server of parsed.servers) {
      byName.set(server.name, server);
    }
    sources.push(Object.freeze({
      scope: 'project',
      path: projectPath,
      exists: true,
      trusted: true,
      loaded: parsed.servers.length,
    }));
  }

  return Object.freeze({
    servers: Object.freeze(Array.from(byName.values())),
    untrustedServers: Object.freeze(untrustedServers),
    sources: Object.freeze(sources),
    diagnostics: Object.freeze(diagnostics),
  });
}
