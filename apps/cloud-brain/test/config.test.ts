import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadBrainConfig } from '../src/config';

describe('loadBrainConfig', () => {
  test('returns defaults when no config.yaml exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cloud-brain-cfg-'));
    try {
      const cfg = await loadBrainConfig({ cwd: dir, args: [], env: {} });
      expect(cfg).toEqual({
        host: '127.0.0.1',
        port: 8081,
        internalToken: 'dev-insecure-internal-token-change-me',
        handsGatewayUrl: 'http://127.0.0.1:8080',
        provider: {
          adapter: 'openai-completions',
          baseURL: 'https://api.openai.com/v1',
          apiKeyEnv: 'OPENAI_API_KEY',
          noAuth: false,
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('loads config.yaml and applies explicit env overrides without clobbering other fields', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cloud-brain-cfg-'));
    try {
      const file = join(dir, 'custom.yaml');
      await writeFile(file, [
        'server:',
        '  host: 0.0.0.0',
        '  port: 9081',
        'internal_token: local-token',
        'hands_gateway_url: http://127.0.0.1:9080',
        'provider:',
        '  adapter: anthropic',
        '  base_url: http://127.0.0.1:3425/v1',
        '  no_auth: true',
      ].join('\n'));

      const cfg = await loadBrainConfig({
        cwd: dir,
        args: ['--config', file],
        env: { BRAIN_PORT: '9999' },
      });
      expect(cfg.host).toBe('0.0.0.0');
      expect(cfg.port).toBe(9999);
      expect(cfg.internalToken).toBe('local-token');
      expect(cfg.handsGatewayUrl).toBe('http://127.0.0.1:9080');
      expect(cfg.provider.adapter).toBe('anthropic');
      expect(cfg.provider.baseURL).toBe('http://127.0.0.1:3425/v1');
      expect(cfg.provider.noAuth).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('rejects unknown YAML keys and missing explicit path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cloud-brain-cfg-'));
    try {
      const badFile = join(dir, 'bad.yaml');
      await writeFile(badFile, 'bogus: 123\n');
      await expect(loadBrainConfig({ cwd: dir, args: [`--config=${badFile}`], env: {} })).rejects.toThrow('Unknown configuration key');
      await expect(loadBrainConfig({ cwd: dir, args: ['--config', join(dir, 'missing.yaml')], env: {} })).rejects.toThrow('Failed to read config file');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
