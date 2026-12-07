// Opt-in live probe. Creates and changes only a validated temporary fixture.
// Reads provider/model settings from --config <path> or ~/.alphacode/config.yaml by default.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createProvider } from '@alpha/provider';
import { createSession, createSessionPlugin, createMemorySessionStore } from '@alpha/adk-session';
import { createCodingAgent } from '../dist/index';

async function loadYamlDefaults() {
  const idx = process.argv.indexOf('--config');
  const file = idx !== -1 ? process.argv[idx + 1] : join(process.env.ALPHACODE_HOME || join(homedir(), '.alphacode'), 'config.yaml');
  try {
    const parsed = Bun.YAML.parse(await readFile(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    return {
      modelId: parsed.model?.id,
      baseURL: parsed.provider?.options?.baseURL,
      noAuth: parsed.provider?.options?.apiKey?.none === true,
      keyEnv: parsed.provider?.options?.apiKey?.env,
    };
  } catch (err) {
    if (idx === -1 && err?.code === 'ENOENT') return {};
    throw err;
  }
}

const yaml = await loadYamlDefaults();
const baseURL = process.env.ADK_BASE_URL ?? yaml.baseURL;
const modelId = process.env.ADK_MODEL ?? yaml.modelId;
const noAuth = process.env.ADK_AUTH !== undefined ? process.env.ADK_AUTH === 'none' : Boolean(yaml.noAuth);
const keyEnv = process.env.ADK_API_KEY_ENV ?? yaml.keyEnv ?? 'OPENAI_API_KEY';
if (!baseURL || !modelId) throw Error('Configure ~/.alphacode/config.yaml (or pass --config / set ADK_BASE_URL and ADK_MODEL).');
const started = Date.now(), root = await mkdtemp(join(tmpdir(), 'alpha-coding-live-'));
const source = `exports.nextCursor = function nextCursor(items, limit, offset = 0) {\n  if (items.length <= limit) return undefined;\n  return offset + items.length;\n};\n`;
const tests = `const test = require('bun:test').test;\nconst assert = require('node:assert/strict');\nconst {nextCursor} = require('./pagination.cjs');\ntest('empty page ends pagination', () => assert.equal(nextCursor([], 2, 0), undefined));\ntest('short page ends pagination', () => assert.equal(nextCursor(['a'], 2, 4), undefined));\ntest('full page advances the cursor', () => assert.equal(nextCursor(['a','b'], 2, 4), 6));\n`;
let session, agent, modelCalls = 0, approved = 0, changes = 0;
const store = createMemorySessionStore();
try {
  await writeFile(join(root, 'pagination.cjs'), source); await writeFile(join(root, 'pagination.test.cjs'), tests);
  await writeFile(join(root, 'AGENTS.md'), 'Use bun:test. Preserve the tests. Make the smallest source fix.');
  const before = Bun.spawnSync([process.execPath, 'test', './pagination.test.cjs'], { cwd: root, windowsHide: true }); assert.equal(before.exitCode, 1);
  const model = createProvider({ providers: { local: {
    adapter: 'openai-completions', options: { baseURL, apiKey: noAuth ? { none: true } : { env: keyEnv } },
    models: { coding: { id: modelId } },
  } } }).use('local', 'coding');
  session = await createSession({ store, namespace: 'coding-live', agentKey: `coding-c1:${root}` });
  agent = await createCodingAgent({ model, cwd: root, plugins: [createSessionPlugin({ session })],
    approve(action) { if (action.preview.type === 'command' && action.preview.command.trim() === 'bun test ./pagination.test.cjs') { approved++; return 'allow'; } return 'deny'; },
    onEvent(event) { if (event.type === 'file.changed') changes++; },
  });
  agent.subscribe(event => { if (event.type === 'model.start') modelCalls++; if (event.type === 'tool.end') console.log(JSON.stringify({ event: 'tool.end', name: event.name, execution: event.execution })); });
  const input = '修复 pagination.cjs 中 nextCursor 的边界错误。先用 run_command 执行 bun test ./pagination.test.cjs 获取失败证据，然后用 read_file 读取源码和测试，用 edit_file 做最小修复，再运行同一测试命令确认通过。不要改测试文件，不要创建其他文件。最后简要说明修改和测试结果。';
  const result = await agent.prompt(input, { requestId: 'fix-pagination' });
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.equal(await readFile(join(root, 'pagination.test.cjs'), 'utf8'), tests);
  const after = Bun.spawnSync([process.execPath, 'test', './pagination.test.cjs'], { cwd: root, windowsHide: true }); assert.equal(after.exitCode, 0, after.stdout.toString() + after.stderr.toString());
  const toolResults = agent.state.messages.filter(m => m.role === 'toolResult' && m.execution === 'succeeded').map(m => JSON.parse(m.content));
  assert.ok(toolResults.some(r => r.code === 'COMMAND_EXIT_NONZERO' && r.detail.exitCode === 1));
  assert.ok(toolResults.some(r => r.ok && r.data.exitCode === 0));
  assert.ok(changes >= 1); assert.ok(approved >= 2); assert.equal(session.state.persistence.status, 'saved');
  const counts = { modelCalls, changes, approved }; assert.deepEqual(await agent.prompt(input, { requestId: 'fix-pagination' }), result); assert.deepEqual({ modelCalls, changes, approved }, counts);
  await agent.close();
  // Reattach using the same public Session plugin; the saved receipt skips the entire Loop.
  agent = await createCodingAgent({ model, cwd: root, plugins: [createSessionPlugin({ session })] });
  agent.subscribe(event => { if (event.type === 'model.start') modelCalls++; });
  assert.deepEqual(await agent.prompt(input, { requestId: 'fix-pagination' }), result); assert.equal(modelCalls, counts.modelCalls);
  console.log(JSON.stringify({ status: 'passed', verified: true, date: new Date().toISOString(), endpoint: new URL(baseURL).origin, model: modelId,
    modelCalls, approvedCommands: approved, fileChanges: changes, beforeExit: before.exitCode, afterExit: after.exitCode, testsUnchanged: true,
    replayModelCalls: 0, replayEffects: 0, reattached: true, sessionRevision: session.state.revision, elapsedMs: Date.now() - started }));
} finally {
  try { await agent?.close(); } finally { try { await session?.close(); } finally { await store.close(); } }
  assert.equal(dirname(resolve(root)), resolve(tmpdir())); assert.ok(basename(root).startsWith('alpha-coding-live-'));
  await rm(root, { recursive: true, force: true });
}
