// bun apps/alphacode-app-server/bench/session-search.js
// Temporary SQLite archives only; no model or user database access.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createSqliteSessionStore } from '../../../packages/adk-session/src/sqlite/index';
import { archiveSearchMessages, searchSession } from '../src/server/search';
import { createSessionSearchIndex } from '../src/server/search-index';

import { searchPattern } from '../src/server/search-text';

const count = 300;
const root = await mkdtemp(join(tmpdir(), 'alpha-search-bench-'));
const filename = join(root, 'sessions.db');
let store = await createSqliteSessionStore({ filename });
let archiveBytes = 0;
let server;
try {
  const text = '历史工具结果与代码 abcdefghijklmnopqrstuvwxyz\n'.repeat(1600);
  for (let index = 0; index < count; index++) {
    const id = `session-${String(index).padStart(4, '0')}`;
    const data = {
      formatVersion: 1, id, agentKey: 'bench', title: `会话 ${index}`, metadata: {},
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', pending: null,
      turns: [{ requestId: 'request', inputHash: 'a'.repeat(64), committedRevision: 2,
        committedAt: '2026-01-01T00:00:00.000Z', historyStatus: 'ready',
        run: { runId: 'run', status: 'completed', text: `${text}needle-${index}` },
        messages: [{ id: 'user', role: 'user', content: '请分析历史记录' },
          { id: 'assistant', role: 'assistant', outcome: 'completed', text: `${text}needle-${index}`, toolCalls: [], finishReason: 'stop' }],
      }],
    };
    const key = { namespace: 'bench', id };
    await store.create(key, { ...data, turns: [] });
    await store.compareAndSet(key, 0, { ...data, turns: [] });
    await store.compareAndSet(key, 1, data);
    archiveBytes += Buffer.byteLength(JSON.stringify(data));
  }
  await store.close();
  store = await createSqliteSessionStore({ filename });
  const indexed = process.argv.includes('--indexed');
  const http = process.argv.includes('--http');
  const index = createSessionSearchIndex(store);
  if (http) {
    const directory = join(root, 'server');
    await mkdir(directory);
    await writeFile(join(directory, 'projects.json'), JSON.stringify({ bench: {
      workspaceRoot: root, databasePath: filename, configDirectory: join(root, 'config'),
      modelId: 'offline', baseURL: 'https://offline.invalid', apiKeyEnv: 'UNUSED', noAuth: true,
    } }));
    const { startServer } = await import('../src/server/server');
    server = await startServer({ databasePath: filename, directory, configDirectory: join(root, 'config'),
      createChat: async () => { throw new Error('Search must not open runtimes'); } });
  }
  async function scan(query, expected = query === 'no-match-unique' ? 0 : 1) {
    if (server) {
      const start = performance.now();
      const response = await fetch(`${server.origin}/api/sessions/search?q=${encodeURIComponent(query)}`, { proxy: false });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).results.length, expected);
      return { total: performance.now() - start };
    }
    const times = { list: 0, read: 0, project: 0, match: 0 };
    let cursor;
    const hits = [];
    do {
      let start = performance.now();
      const page = await store.list('bench', { limit: 100, cursor });
      times.list += performance.now() - start;
      for (const item of page.items) {
        if (indexed) {
          start = performance.now();
          const result = await index.search({ ...item, projectId: 'bench', workspaceRoot: '/bench' }, searchPattern(query));
          times.match += performance.now() - start;
          if (result) hits.push(result);
          continue;
        }
        start = performance.now();
        const saved = await store.read({ namespace: 'bench', id: item.id });
        times.read += performance.now() - start;
        start = performance.now();
        const messages = archiveSearchMessages(saved.data);
        times.project += performance.now() - start;
        start = performance.now();
        const result = searchSession({ ...item, projectId: 'bench', workspaceRoot: '/bench' }, messages, query);
        times.match += performance.now() - start;
        if (result) hits.push(result);
      }
      cursor = page.cursor;
    } while (cursor);
    assert.equal(hits.length, expected);
    return { ...times, total: Object.values(times).reduce((a, b) => a + b, 0) };
  }
  const cold = await scan('needle-299');
  const samples = [];
  for (let round = 0; round < 9; round++) samples.push(await scan(round % 2 ? 'no-match-unique' : 'needle-299'));
  samples.sort((a, b) => a.total - b.total);
  const updatedKey = { namespace: 'bench', id: 'session-0299' };
  function updateText(data, text) {
    return { ...data, turns: data.turns.map(turn => ({ ...turn, run: { ...turn.run, text },
      messages: turn.messages.map(message => message.role === 'assistant' ? { ...message, text } : message) })) };
  }
  const saved = await store.read(updatedKey);
  await store.compareAndSet(updatedKey, saved.revision, updateText(saved.data, 'updated-local'));
  const afterLocalUpdate = await scan('updated-local');
  await scan('needle-299', 0);
  const writer = await createSqliteSessionStore({ filename });
  try { await writer.compareAndSet(updatedKey, saved.revision + 1, updateText(saved.data, 'updated-external')); }
  finally { await writer.close(); }
  const afterExternalUpdate = await scan('updated-external');
  await scan('updated-local', 0);
  console.log(JSON.stringify({ bun: Bun.version, indexed, http, sessions: count, archiveBytes, cache: http ? undefined : index.stats, cold, warmMedian: samples[4], warmMin: samples[0].total, warmMax: samples[8].total, afterLocalUpdate, afterExternalUpdate }, null, 2));
} finally {
  await server?.close();
  await store.close();
  assert.equal(dirname(resolve(root)), resolve(tmpdir()));
  assert.ok(basename(root).startsWith('alpha-search-bench-'));
  await rm(root, { recursive: true, force: true });
}
