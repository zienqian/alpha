import { test, spyOn } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import { createSqliteSessionStore } from '@alpha/adk-session/sqlite';
import { key, seed } from './helpers';

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-session-list-'));
  const filename = join(dir, 'sessions.db');
  const store = await createSqliteSessionStore({ filename });
  const external = new Database(filename);
  return { store, external, filename, async [Symbol.asyncDispose]() {
    external.close();
    await store.close();
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    assert.ok(basename(dir).startsWith('alpha-session-list-'));
    await rm(dir, { recursive: true, force: true });
  } };
}

test('SQLite list reuses validated summaries without decoding archive bodies; read still validates', async () => {
  await using f = await fixture();
  await f.store.create(key('cached'), { ...seed('cached'), metadata: { marker: 'list-cache-body', text: 'x'.repeat(10000) } });
  const original = JSON.parse;
  let decodes = 0;
  const spy = spyOn(JSON, 'parse').mockImplementation((text, ...args) => {
    if (text.includes('list-cache-body')) decodes++;
    return original(text, ...args);
  });
  try {
    const first = await f.store.list('test');
    assert.equal(decodes, 1);
    assert.deepEqual(await f.store.list('test'), first);
    assert.equal(decodes, 1);
    assert.ok(Object.isFrozen(first) && Object.isFrozen(first.items) && Object.isFrozen(first.items[0]));
    await f.store.read(key('cached'));
    assert.equal(decodes, 2);
  } finally { spy.mockRestore(); }
});

test('SQLite list refreshes local successful CAS and pending state, but ignores failed CAS and rolled-back writes', async () => {
  await using f = await fixture();
  const data = seed('cached');
  await f.store.create(key('cached'), data);
  await f.store.list('test');
  const pending = { ...data, title: 'renamed', pending: {
    requestId: 'request', inputHash: 'a'.repeat(64), token: 'token', startedAt: data.updatedAt,
  } };
  assert.equal((await f.store.compareAndSet(key('cached'), 0, pending)).applied, true);
  const listed = await f.store.list('test');
  assert.deepEqual(listed.items[0], { id: 'cached', revision: 1, title: 'renamed', createdAt: data.createdAt, updatedAt: data.updatedAt, status: 'pending' });
  assert.equal((await f.store.compareAndSet(key('cached'), 0, { ...data, title: 'loser' })).applied, false);
  assert.deepEqual(await f.store.list('test'), listed);
  f.external.exec("CREATE TRIGGER reject_write BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'rollback'); END");
  await assert.rejects(f.store.compareAndSet(key('cached'), 1, data), { code: 'STORE_UNAVAILABLE' });
  assert.deepEqual(await f.store.list('test'), listed);
  f.external.exec('DROP TRIGGER reject_write');
  assert.equal((await f.store.compareAndSet(key('cached'), 1, data)).applied, true);
  assert.equal((await f.store.list('test')).items[0].status, 'ready');
  await f.store.compareAndSet(key('cached'), 2, null);
  assert.deepEqual((await f.store.list('test')).items, []);
});

test('SQLite list observes another connection updating, adding and deleting without timestamp changes', async () => {
  await using f = await fixture();
  const writer = await createSqliteSessionStore({ filename: f.filename });
  try {
    await writer.create(key('first'), seed('first'));
    assert.equal((await f.store.list('test')).items[0].title, '');
    await writer.compareAndSet(key('first'), 0, { ...seed('first'), title: 'external' });
    assert.equal((await f.store.list('test')).items[0].title, 'external');
    await writer.create(key('second'), seed('second'));
    assert.deepEqual((await f.store.list('test')).items.map(row => row.id), ['second', 'first']);
    await writer.compareAndSet(key('first'), 1, null);
    assert.deepEqual((await f.store.list('test')).items.map(row => row.id), ['second']);
  } finally { await writer.close(); }
});

test('SQLite list does not hide raw same-revision corruption and recovers after repair', async () => {
  await using f = await fixture();
  await f.store.create(key('cached'), seed('cached'));
  await f.store.list('test');
  f.external.query('UPDATE sessions SET body=? WHERE id=?').run('{broken', 'cached');
  await assert.rejects(f.store.list('test'), { code: 'SESSION_FORMAT_INVALID' });
  f.external.query('UPDATE sessions SET body=? WHERE id=?').run(JSON.stringify({ ...seed('cached'), title: 'repaired' }), 'cached');
  assert.equal((await f.store.list('test')).items[0].title, 'repaired');
});

test('SQLite list pins a read snapshot while another connection commits during archive decoding', async () => {
  await using f = await fixture();
  for (const id of ['z', 'a']) await f.store.create(key(id), seed(id));
  const original = JSON.parse;
  let committed = false;
  const spy = spyOn(JSON, 'parse').mockImplementation((text, ...args) => {
    if (!committed && text.includes('"formatVersion"')) {
      committed = true;
      f.external.query('UPDATE sessions SET body=? WHERE id=?').run(JSON.stringify({ ...seed('a'), title: 'during read' }), 'a');
    }
    return original(text, ...args);
  });
  try {
    assert.deepEqual((await f.store.list('test')).items.map(row => row.title), ['', '']);
    assert.equal(committed, true);
    assert.deepEqual((await f.store.list('test')).items.map(row => row.title), ['', 'during read']);
  } finally { spy.mockRestore(); }
});

test('SQLite summary cache separates namespaces, retains stable UTF-8 cursors and closes', async () => {
  await using f = await fixture();
  for (const namespace of ['a:b', 'a']) {
    for (const id of ['中文', 'ä', 'z', 'a']) await f.store.create({ namespace, id }, { ...seed(id), title: namespace });
    const first = await f.store.list(namespace, { limit: 2 });
    assert.deepEqual(first.items.map(row => row.id), ['中文', 'ä']);
    assert.ok(first.items.every(row => row.title === namespace));
    assert.deepEqual(await f.store.list(namespace, { limit: 2 }), first);
    const next = await f.store.list(namespace, { limit: 2, cursor: first.cursor });
    assert.deepEqual(next.items.map(row => row.id), ['z', 'a']);
    assert.equal(next.cursor, undefined);
  }
  await f.store.close();
  await assert.rejects(f.store.list('a'), { code: 'STORE_CLOSED' });
});

test('SQLite summary retention stays bounded when scanning more than a thousand archives', async () => {
  await using f = await fixture();
  const insert = f.external.query('INSERT INTO sessions(namespace,id,revision,created_at,updated_at,body) VALUES(?,?,0,?,?,?)');
  f.external.transaction(() => {
    for (let index = 0; index < 1200; index++) {
      const data = seed(String(index).padStart(4, '0'));
      insert.run('test', data.id, data.createdAt, data.updatedAt, JSON.stringify(data));
    }
  })();
  let cursor;
  let count = 0;
  do {
    const result = await f.store.list('test', { cursor, limit: 100 });
    count += result.items.length;
    cursor = result.cursor;
  } while (cursor);
  assert.equal(count, 1200);
  const original = JSON.parse;
  let archivesDecoded = 0;
  const spy = spyOn(JSON, 'parse').mockImplementation((text, ...args) => {
    if (text.includes('"formatVersion"')) archivesDecoded++;
    return original(text, ...args);
  });
  try {
    assert.equal((await f.store.list('test', { limit: 1 })).items[0].id, '1199');
    assert.ok(archivesDecoded > 0, 'the oldest visited summaries should have been evicted');
  } finally { spy.mockRestore(); }
});
