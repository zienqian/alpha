import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  analyzeFriction,
  buildEvalReport,
  compareEvalReports,
  renderComparisonMarkdown,
  type EvalRecord,
  type NormalizedToolEvent,
} from '../src/index';

function makeRecord(overrides: {
  taskId: string;
  passed: boolean;
  harness?: 'alpha-sdk' | 'codex';
  variant?: string;
  model?: string;
  modelCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  wallClockMs?: number;
  events?: readonly NormalizedToolEvent[];
}): EvalRecord {
  const events = overrides.events ?? [
    { index: 0, rawName: 'read_file', kind: 'read', targetPath: 'src/a.ts', status: 'ok' },
    { index: 1, rawName: 'edit_file', kind: 'edit', targetPath: 'src/a.ts', status: 'ok' },
  ];
  return {
    schemaVersion: 1,
    cacheKey: `key-${overrides.taskId}-${overrides.harness ?? 'alpha-sdk'}-${overrides.variant ?? 'base'}`,
    timestamp: '2026-12-10T00:00:00.000Z',
    taskId: overrides.taskId,
    taskTitle: overrides.taskId,
    tier: 'L1',
    dimension: 'smoke',
    hypothesis: 'test',
    trial: 1,
    run: {
      harness: overrides.harness ?? 'alpha-sdk',
      model: overrides.model ?? 'gpt-5.3-codex',
      adapterVariant: overrides.variant,
      status: overrides.passed ? 'completed' : 'failed',
      wallClockMs: overrides.wallClockMs ?? 1200,
      modelCalls: overrides.modelCalls ?? 3,
      usage: {
        inputTokens: overrides.inputTokens ?? 2000,
        outputTokens: overrides.outputTokens ?? 200,
        ...(overrides.cacheReadTokens !== undefined ? { cacheReadTokens: overrides.cacheReadTokens } : {}),
      },
      toolEvents: events,
      finalMessage: 'done',
      rawLog: '{}',
    },
    verification: {
      passed: overrides.passed,
      checks: [{ name: 'bun test', passed: overrides.passed, detail: overrides.passed ? 'ok' : 'failed' }],
      outOfScopeFiles: [],
      violatedUntouchedPaths: [],
      diff: { changedFiles: ['src/a.ts'], addedFiles: [], deletedFiles: [], addedLines: 2, removedLines: 1, patch: '' },
    },
    friction: analyzeFriction(events),
  };
}

describe('compareEvalReports & regression gate', () => {
  test('reports PASS gate when candidate fixes tasks, cuts tokens, and resolves P0 findings', () => {
    const baseline = buildEvalReport([
      makeRecord({ taskId: 'T1', passed: true, inputTokens: 3000, cacheReadTokens: 1000, wallClockMs: 1800 }),
      makeRecord({
        taskId: 'T2',
        passed: false,
        inputTokens: 4000,
        cacheReadTokens: 1000,
        wallClockMs: 2400,
        events: [
          { index: 0, rawName: 'edit_file', kind: 'edit', targetPath: 'src/a.ts', status: 'error', errorCode: 'TEXT_NOT_FOUND' },
          { index: 1, rawName: 'edit_file', kind: 'edit', targetPath: 'src/a.ts', status: 'denied', errorCode: 'LOOP_GUARD_BLOCKED' },
        ],
      }),
    ]);

    const candidate = buildEvalReport([
      makeRecord({ taskId: 'T1', passed: true, inputTokens: 2400, cacheReadTokens: 1800, wallClockMs: 1200 }),
      makeRecord({ taskId: 'T2', passed: true, inputTokens: 2600, cacheReadTokens: 1800, wallClockMs: 1400 }),
    ]);

    const cmp = compareEvalReports(baseline, candidate, { maxTokenRegressionPct: 0.1 });
    expect(cmp.gate.passed).toBe(true);
    expect(cmp.gate.failures).toEqual([]);
    expect(cmp.summary.fixed).toBe(1);
    expect(cmp.summary.regressions).toBe(0);
    expect(cmp.summary.resolvedFindings).toContain('ALPHA-DOOM-LOOP');
    expect(cmp.harnessDeltas[0]?.passRateDelta).toBe(0.5);
    expect(cmp.harnessDeltas[0]?.totalTokensDelta).toBeLessThan(0);
    expect(cmp.harnessDeltas[0]?.loopGuardBlocksDelta).toBe(-1);

    const md = renderComparisonMarkdown(cmp);
    expect(md).toContain('**Gate Verdict**: PASS');
    expect(md).toContain('ALPHA-DOOM-LOOP');
    expect(md).toContain('fixed');
  });

  test('fails regression gate on PASS->FAIL transition, token blowup, or new P0 findings', () => {
    const baseline = buildEvalReport([
      makeRecord({ taskId: 'T1', passed: true, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 600 }),
      makeRecord({ taskId: 'T2', passed: true, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 600 }),
    ]);

    const candidate = buildEvalReport([
      makeRecord({ taskId: 'T1', passed: true, inputTokens: 2000, outputTokens: 200, cacheReadTokens: 800 }),
      makeRecord({
        taskId: 'T2',
        passed: false,
        inputTokens: 2000,
        outputTokens: 200,
        cacheReadTokens: 800,
        events: [
          { index: 0, rawName: 'edit_file', kind: 'edit', targetPath: 'src/a.ts', status: 'denied', errorCode: 'LOOP_GUARD_BLOCKED' },
        ],
      }),
    ]);

    const cmp = compareEvalReports(baseline, candidate, { maxTokenRegressionPct: 0.25 });
    expect(cmp.gate.passed).toBe(false);
    expect(cmp.summary.regressions).toBe(1);
    expect(cmp.gate.failures.some(f => f.includes('T2'))).toBe(true);
    expect(cmp.gate.failures.some(f => f.includes('Token usage increased'))).toBe(true);
    expect(cmp.gate.failures.some(f => f.includes('ALPHA-DOOM-LOOP'))).toBe(true);
  });

  test('pairs single-harness reports across different adapter variants', () => {
    const baseline = buildEvalReport([makeRecord({ taskId: 'T1', passed: true, variant: 'v1', inputTokens: 2000 })]);
    const candidate = buildEvalReport([makeRecord({ taskId: 'T1', passed: true, variant: 'v2', inputTokens: 1500 })]);

    const cmp = compareEvalReports(baseline, candidate);
    expect(cmp.gate.passed).toBe(true);
    expect(cmp.harnessDeltas[0]?.harness).toBe('alpha-sdk:v1 -> alpha-sdk:v2');
    expect(cmp.taskTransitions[0]?.tokensDelta).toBe(-500);
  });

  test('CLI `compare` subcommand writes markdown and enforces --fail-on-regression exit code', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alpha-eval-compare-'));
    try {
      const basePath = join(dir, 'baseline.json');
      const passPath = join(dir, 'pass.json');
      const failPath = join(dir, 'fail.json');
      const outMdPath = join(dir, 'comparison.md');

      const baseReport = buildEvalReport([makeRecord({ taskId: 'T1', passed: true })]);
      const passReport = buildEvalReport([makeRecord({ taskId: 'T1', passed: true, inputTokens: 1500 })]);
      const failReport = buildEvalReport([makeRecord({ taskId: 'T1', passed: false })]);

      await Promise.all([
        writeFile(basePath, JSON.stringify(baseReport), 'utf8'),
        writeFile(passPath, JSON.stringify(passReport), 'utf8'),
        writeFile(failPath, JSON.stringify(failReport), 'utf8'),
      ]);

      const cliPath = resolve(import.meta.dir, '../src/cli.ts');
      const passProc = Bun.spawnSync(
        ['bun', '--no-env-file', '--conditions=alpha-source', cliPath, 'compare', basePath, passPath, '--fail-on-regression', '--out-md', outMdPath],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      expect(passProc.exitCode).toBe(0);
      const writtenMd = await readFile(outMdPath, 'utf8');
      expect(writtenMd).toContain('**Gate Verdict**: PASS');

      const failProc = Bun.spawnSync(
        ['bun', '--no-env-file', '--conditions=alpha-source', cliPath, 'compare', basePath, failPath, '--fail-on-regression', '--json'],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      expect(failProc.exitCode).toBe(1);
      const jsonOut = JSON.parse(new TextDecoder().decode(failProc.stdout)) as { gate: { passed: boolean }; summary: { regressions: number } };
      expect(jsonOut.gate.passed).toBe(false);
      expect(jsonOut.summary.regressions).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
