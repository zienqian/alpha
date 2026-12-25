import { test, spyOn } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import { createSqliteSessionStore } from '../src/sqlite/index';
import { key, seed } from './helpers';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'alpha-conditional-read-'));
  const filename = join(root, 'sessions.db');
  const store = await createSqliteSessionStore({ filename });
  const external = new Database(filename);
  return { store, external, filename, async [Symbol.asyncDispose]() {
    external.close(); await store.close();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('alpha-conditional-read-'));
    await rm(root, { recursive: true, force: true });
  } };
}

test('conditional reads avoid body decoding and observe successful local updates and deletion', async () => {
  await using f = await fixture();
  await f.store.create(key('session'), seed('session'));
  const first = await f.store.readConditional(key('session'));
  assert.equal(first.status, 'found');
  const spy = spyOn(JSON, 'parse');
  try {
    assert.deepEqual(await f.store.readConditional(key('session'), first.version), { status: 'unchanged', version: first.version });
    assert.equal(spy.mock.calls.length, 0);
  } finally { spy.mockRestore(); }
  await f.store.compareAndSet(key('session'), 0, { ...seed('session'), title: 'renamed' });
  const changed = await f.store.readConditional(key('session'), first.version);
  assert.equal(changed.snapshot.data.title, 'renamed');
  assert.notEqual(changed.version, first.version);
  assert.equal((await f.store.compareAndSet(key('session'), 0, seed('session'))).applied, false);
  assert.equal((await f.store.readConditional(key('session'), changed.version)).status, 'unchanged');
  await f.store.compareAndSet(key('session'), 1, null);
  assert.deepEqual(await f.store.readConditional(key('session'), changed.version), { status: 'missing' });
});

test('conditional versions are scoped to namespace, ID and store instance and reject closed/invalid reads', async () => {
  await using f = await fixture();
  await f.store.create(key('session'), seed('session'));
  await f.store.create({ namespace: 'other', id: 'session' }, seed('session'));
  const first = await f.store.readConditional(key('session'));
  assert.equal((await f.store.readConditional({ namespace: 'other', id: 'session' }, first.version)).status, 'found');
  const other = await createSqliteSessionStore({ filename: f.filename });
  try { assert.equal((await other.readConditional(key('session'), first.version)).status, 'found'); }
  finally { await other.close(); }
  await assert.rejects(f.store.readConditional(key('session'), 42), { code: 'SESSION_INPUT_INVALID' });
  await assert.rejects(f.store.readConditional(key('')), { code: 'SESSION_INPUT_INVALID' });
  await f.store.close();
  await assert.rejects(f.store.readConditional(key('session'), first.version), { code: 'STORE_CLOSED' });
});

test('same-revision external edits and corruption invalidate conditional reads, with recovery after repair', async () => {
  await using f = await fixture();
  await f.store.create(key('session'), seed('session'));
  const first = await f.store.readConditional(key('session'));
  f.external.query('UPDATE sessions SET body=? WHERE id=?').run('{broken', 'session');
  await assert.rejects(f.store.readConditional(key('session'), first.version), { code: 'SESSION_FORMAT_INVALID' });
  f.external.query('UPDATE sessions SET body=? WHERE id=?').run(JSON.stringify({ ...seed('session'), title: 'repaired' }), 'session');
  const repaired = await f.store.readConditional(key('session'), first.version);
  assert.equal(repaired.snapshot.data.title, 'repaired');
  assert.equal((await f.store.readConditional(key('session'), repaired.version)).status, 'unchanged');
});

test('conditional token and body share a snapshot when an external writer commits during decode', async () => {
  await using f = await fixture();
  await f.store.create(key('session'), seed('session'));
  const original = JSON.parse;
  let committed = false;
  const spy = spyOn(JSON, 'parse').mockImplementation((text, ...args) => {
    if (!committed && text.includes('"formatVersion"')) {
      committed = true;
      f.external.query('UPDATE sessions SET body=? WHERE id=?').run(JSON.stringify({ ...seed('session'), title: 'concurrent' }), 'session');
    }
    return original(text, ...args);
  });
  try {
    const first = await f.store.readConditional(key('session'));
    assert.equal(first.snapshot.data.title, '');
    assert.equal((await f.store.readConditional(key('session'), first.version)).snapshot.data.title, 'concurrent');
  } finally { spy.mockRestore(); }
});
