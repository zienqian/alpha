// Run from the repository root: bun packages/adk-session/bench/list.js
// Uses only a temporary database. Reports JSON for repeatable before/after runs.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createSqliteSessionStore } from '../src/sqlite/index';

const count = 300;
const dir = await mkdtemp(join(tmpdir(), 'alpha-session-list-bench-'));
const filename = join(dir, 'sessions.db');
let store = await createSqliteSessionStore({ filename });
try {
  const text = '历史工具结果与代码 abcdefghijklmnopqrstuvwxyz\n'.repeat(1600);
  let archiveBytes = 0;
  for (let index = 0; index < count; index++) {
    const id = `session-${String(index).padStart(4, '0')}`;
    const key = { namespace: 'bench', id };
    const data = {
      formatVersion: 1, id, agentKey: 'bench', title: `会话 ${index}`, metadata: {},
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', turns: [], pending: null,
    };
    await store.create(key, data);
    await store.compareAndSet(key, 0, data);
    const archive = { ...data, turns: [{
      requestId: 'request', inputHash: 'a'.repeat(64), committedRevision: 2,
      committedAt: data.updatedAt, historyStatus: 'ready',
      run: { runId: 'run', status: 'completed', text },
      messages: [
        { id: 'user', role: 'user', content: '请分析历史记录' },
        { id: 'assistant', role: 'assistant', outcome: 'completed', text, toolCalls: [], finishReason: 'stop' },
      ],
    }] };
    await store.compareAndSet(key, 1, archive);
    archiveBytes += Buffer.byteLength(JSON.stringify(archive));
  }
  await store.close();
  store = await createSqliteSessionStore({ filename });
  async function scan() {
    let cursor;
    let rows = 0;
    do {
      const page = await store.list('bench', { limit: 100, cursor });
      rows += page.items.length;
      cursor = page.cursor;
    } while (cursor);
    assert.equal(rows, count);
  }
  const start = performance.now();
  await scan();
  const coldMs = performance.now() - start;
  const samples = [];
  for (let round = 0; round < 9; round++) {
    const start = performance.now();
    await scan();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const key = { namespace: 'bench', id: 'session-0000' };
  const saved = await store.read(key);
  await store.compareAndSet(key, saved.revision, { ...saved.data, title: 'local edit' });
  const localStart = performance.now();
  await scan();
  const localUpdateScanMs = performance.now() - localStart;
  const writer = await createSqliteSessionStore({ filename });
  try {
    await writer.compareAndSet(key, saved.revision + 1, { ...saved.data, title: 'external edit' });
  } finally { await writer.close(); }
  const externalStart = performance.now();
  await scan();
  const externalUpdateScanMs = performance.now() - externalStart;
  console.log(JSON.stringify({ bun: Bun.version, sessions: count, archiveBytes, coldMs,
    warmMedianMs: samples[4], warmMinMs: samples[0], warmMaxMs: samples[8], localUpdateScanMs, externalUpdateScanMs }, null, 2));
} finally {
  await store.close();
  assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
  assert.ok(basename(dir).startsWith('alpha-session-list-bench-'));
  await rm(dir, { recursive: true, force: true });
}
