import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { EnvModelFactoryOptions } from './model-factory';

export type ProviderAdapter = NonNullable<EnvModelFactoryOptions['adapter']>;

const VALID_ADAPTERS: ReadonlySet<string> = new Set([
  'openai-completions',
  'openai-responses',
  'anthropic',
  'anthropic-messages',
]);

export interface BrainConfig {
  readonly host: string;
  readonly port: number;
  readonly internalToken: string;
  readonly handsGatewayUrl: string;
  readonly provider: {
    readonly adapter: ProviderAdapter;
    readonly baseURL: string;
    readonly apiKeyEnv: string;
    readonly noAuth: boolean;
  };
}

export interface LoadBrainConfigOptions {
  readonly configPath?: string;
  readonly args?: readonly string[];
  readonly env?: Record<string, string | undefined>;
  readonly cwd?: string;
}

const DEFAULT_CONFIG_FILE = 'config.yaml';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], section: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new Error(`Unknown configuration key "${section ? `${section}.${key}` : key}"`);
    }
  }
}

function parseConfigArg(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--config' || arg === '-c') {
      const next = args[i + 1];
      if (!next) throw new Error('Missing value for --config');
      return next;
    }
    if (arg.startsWith('--config=')) {
      const value = arg.slice('--config='.length);
      if (!value) throw new Error('Missing value for --config');
      return value;
    }
  }
  return undefined;
}

function parseAdapter(value: unknown, source: string): ProviderAdapter {
  if (typeof value !== 'string' || !VALID_ADAPTERS.has(value)) {
    throw new Error(`Invalid ${source} "${String(value)}" (expected openai-completions, openai-responses, or anthropic)`);
  }
  return value as ProviderAdapter;
}

function parsePort(value: unknown, source: string): number {
  const port = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid ${source} "${String(value)}"`);
  }
  return port;
}

export async function loadBrainConfig(options: LoadBrainConfigOptions = {}): Promise<BrainConfig> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const explicitPath = options.configPath?.trim() || parseConfigArg(options.args ?? process.argv.slice(2));
  const targetPath = resolve(cwd, explicitPath || DEFAULT_CONFIG_FILE);

  let host = '127.0.0.1';
  let port = 8081;
  let internalToken = 'dev-insecure-internal-token-change-me';
  let handsGatewayUrl = 'http://127.0.0.1:8080';
  let adapter: ProviderAdapter = 'openai-completions';
  let baseURL = 'https://api.openai.com/v1';
  let apiKeyEnv = 'OPENAI_API_KEY';
  let noAuth = false;

  let rawText: string | undefined;
  try {
    rawText = await readFile(targetPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (explicitPath || code !== 'ENOENT') {
      throw new Error(`Failed to read config file "${targetPath}": ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }

  if (rawText !== undefined && rawText.trim() !== '') {
    const parsed: unknown = Bun.YAML.parse(rawText);
    if (parsed !== null && parsed !== undefined) {
      if (!isRecord(parsed)) {
        throw new Error(`Config file "${targetPath}" must contain a YAML mapping`);
      }
      assertAllowedKeys(parsed, ['server', 'internal_token', 'hands_gateway_url', 'provider'], '');

      if (parsed.server !== undefined) {
        if (!isRecord(parsed.server)) throw new Error('Config "server" must be a YAML mapping');
        assertAllowedKeys(parsed.server, ['host', 'port'], 'server');
        if (parsed.server.host !== undefined) {
          if (typeof parsed.server.host !== 'string') throw new Error('Config "server.host" must be a string');
          host = parsed.server.host;
        }
        if (parsed.server.port !== undefined) {
          port = parsePort(parsed.server.port, 'server.port');
        }
      }

      if (parsed.internal_token !== undefined) {
        if (typeof parsed.internal_token !== 'string') throw new Error('Config "internal_token" must be a string');
        internalToken = parsed.internal_token;
      }

      if (parsed.hands_gateway_url !== undefined) {
        if (typeof parsed.hands_gateway_url !== 'string') throw new Error('Config "hands_gateway_url" must be a string');
        handsGatewayUrl = parsed.hands_gateway_url;
      }

      if (parsed.provider !== undefined) {
        if (!isRecord(parsed.provider)) throw new Error('Config "provider" must be a YAML mapping');
        assertAllowedKeys(parsed.provider, ['adapter', 'base_url', 'api_key_env', 'no_auth'], 'provider');
        if (parsed.provider.adapter !== undefined) {
          adapter = parseAdapter(parsed.provider.adapter, 'provider.adapter');
        }
        if (parsed.provider.base_url !== undefined) {
          if (typeof parsed.provider.base_url !== 'string') throw new Error('Config "provider.base_url" must be a string');
          baseURL = parsed.provider.base_url;
        }
        if (parsed.provider.api_key_env !== undefined) {
          if (typeof parsed.provider.api_key_env !== 'string') throw new Error('Config "provider.api_key_env" must be a string');
          apiKeyEnv = parsed.provider.api_key_env;
        }
        if (parsed.provider.no_auth !== undefined) {
          if (typeof parsed.provider.no_auth !== 'boolean') throw new Error('Config "provider.no_auth" must be a boolean');
          noAuth = parsed.provider.no_auth;
        }
      }
    }
  }

  if (env.BRAIN_HOST !== undefined && env.BRAIN_HOST !== '') host = env.BRAIN_HOST;
  if (env.BRAIN_PORT !== undefined && env.BRAIN_PORT !== '') port = parsePort(env.BRAIN_PORT, 'BRAIN_PORT');
  if (env.INTERNAL_TOKEN !== undefined && env.INTERNAL_TOKEN !== '') internalToken = env.INTERNAL_TOKEN;
  if (env.HANDS_GATEWAY_URL !== undefined && env.HANDS_GATEWAY_URL !== '') handsGatewayUrl = env.HANDS_GATEWAY_URL;
  if (env.ADK_PROVIDER_ADAPTER !== undefined && env.ADK_PROVIDER_ADAPTER !== '') {
    adapter = parseAdapter(env.ADK_PROVIDER_ADAPTER, 'ADK_PROVIDER_ADAPTER');
  }
  if (env.ADK_BASE_URL !== undefined && env.ADK_BASE_URL !== '') baseURL = env.ADK_BASE_URL;
  if (env.ADK_API_KEY_ENV !== undefined && env.ADK_API_KEY_ENV !== '') apiKeyEnv = env.ADK_API_KEY_ENV;
  if (env.ADK_AUTH !== undefined && env.ADK_AUTH !== '') {
    if (env.ADK_AUTH !== 'none' && env.ADK_AUTH !== 'api_key') {
      throw new Error(`Invalid ADK_AUTH "${env.ADK_AUTH}" (expected none or api_key)`);
    }
    noAuth = env.ADK_AUTH === 'none';
  }

  return {
    host,
    port,
    internalToken,
    handsGatewayUrl,
    provider: {
      adapter,
      baseURL,
      apiKeyEnv,
      noAuth,
    },
  };
}
