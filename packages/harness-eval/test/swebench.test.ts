import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SWEBENCH_POOL,
  buildSweBenchPrompt,
  evaluatePatchLocalization,
  extractPatchFiles,
  loadSweBenchInstances,
  sampleSweBenchPool,
} from '../src/index';

describe('SWE-bench pool & stratified sampler', () => {
  test('contains 20 unique real instances balanced across 4 categories', () => {
    const ids = new Set(SWEBENCH_POOL.map(item => item.instanceId));
    expect(ids.size).toBe(20);
    for (const cat of ['python-web', 'python-core', 'javascript', 'typescript'] as const) {
      expect(SWEBENCH_POOL.filter(i => i.category === cat).length).toBe(5);
    }
  });

  test('stratified sampling covers every category and replays deterministically with the same seed', () => {
    const draw8a = sampleSweBenchPool({ pool: SWEBENCH_POOL, count: 8, seed: 42, stratified: true });
    const draw8b = sampleSweBenchPool({ pool: SWEBENCH_POOL, count: 8, seed: 42, stratified: true });
    expect(draw8a.selected.map(i => i.instanceId)).toEqual(draw8b.selected.map(i => i.instanceId));
    expect(draw8a.selected.length).toBe(8);
    // Count 8 across 4 categories must pick exactly 2 from each category
    for (const cat of ['python-web', 'python-core', 'javascript', 'typescript'] as const) {
      expect(draw8a.selected.filter(i => i.category === cat).length).toBe(2);
    }

    // Count 5 across 4 categories must cover all 4 categories at least once
    const draw5 = sampleSweBenchPool({ pool: SWEBENCH_POOL, count: 5, seed: 12345, stratified: true });
    expect(draw5.selected.length).toBe(5);
    expect(new Set(draw5.selected.map(i => i.category)).size).toBe(4);
  });

  test('supports filtering by category or explicit instance IDs', () => {
    const tsOnly = sampleSweBenchPool({ pool: SWEBENCH_POOL, count: 3, seed: 7, categories: ['typescript'] });
    expect(tsOnly.selected.length).toBe(3);
    expect(tsOnly.selected.every(i => i.category === 'typescript')).toBe(true);

    const exact = sampleSweBenchPool({
      pool: SWEBENCH_POOL,
      count: 5,
      ids: ['pallets__flask-5014', 'axios__axios-6539'],
    });
    expect(exact.selected.map(i => i.instanceId)).toEqual(['pallets__flask-5014', 'axios__axios-6539']);
  });
});

describe('SWE-bench patch localization & local loader', () => {
  test('extracts files and scores gold file localization accurately', () => {
    const gold = [
      'diff --git a/src/flask/blueprints.py b/src/flask/blueprints.py',
      '--- a/src/flask/blueprints.py',
      '+++ b/src/flask/blueprints.py',
      '@@ -1 +1 @@',
      '-old',
      '+new',
    ].join('\n');
    expect(extractPatchFiles(gold)).toEqual(['src/flask/blueprints.py']);

    const hit = evaluatePatchLocalization(gold, gold);
    expect(hit.passed).toBe(true);
    expect(hit.recall).toBe(1);

    const miss = evaluatePatchLocalization(
      'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-a\n+b\n',
      gold,
    );
    expect(miss.passed).toBe(false);
    expect(miss.recall).toBe(0);
  });

  test('loads instances from local JSONL and caches to disk without network', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alpha-swebench-test-'));
    try {
      const jsonlPath = join(dir, 'mini.jsonl');
      await writeFile(jsonlPath, JSON.stringify({
        instance_id: 'pallets__flask-5014',
        repo: 'pallets/flask',
        base_commit: 'abc1234567890',
        problem_statement: 'Blueprint should reject empty name.',
        patch: 'diff --git a/src/flask/blueprints.py b/src/flask/blueprints.py\n',
        test_patch: 'diff --git a/tests/test_blueprints.py b/tests/test_blueprints.py\n',
        FAIL_TO_PASS: JSON.stringify(['tests/test_blueprints.py::test_empty_name']),
        PASS_TO_PASS: JSON.stringify([]),
      }) + '\n', 'utf8');

      const entry = SWEBENCH_POOL.find(e => e.instanceId === 'pallets__flask-5014')!;
      const loaded = await loadSweBenchInstances([entry], {
        cacheRoot: join(dir, 'cache'),
        localDatasetFile: jsonlPath,
      });
      expect(loaded.length).toBe(1);
      expect(loaded[0]!.baseCommit).toBe('abc1234567890');
      expect(loaded[0]!.failToPass).toEqual(['tests/test_blueprints.py::test_empty_name']);
      expect(buildSweBenchPrompt(loaded[0]!)).toContain('Blueprint should reject empty name.');

      // Second call hits disk cache even without localDatasetFile or fetch
      const cached = await loadSweBenchInstances([entry], {
        cacheRoot: join(dir, 'cache'),
        fetchImpl: (() => { throw new Error('Network must not be called on cache hit'); }) as unknown as typeof fetch,
      });
      expect(cached[0]!.baseCommit).toBe('abc1234567890');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
