import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BudgetTracker,
  EVAL_TASKS,
  analyzeFriction,
  buildEvalReport,
  computeCacheKey,
  createAlphaMockAdapter,
  createAlphaSdkAdapter,
  createDiskCache,
  createScriptedModel,
  createTaskSandbox,
  diagnoseHarnessEvolution,
  parseAlphaCliJsonl,
  parseClaudeStreamJson,
  parseCodexJsonl,
  renderMarkdownReport,
  runEvalSuite,
  selectTasks,
  verifyTaskResult,
  type EvalRecord,
} from '../src/index';

describe('trace parsers', () => {
  test('parses Codex JSONL events including cached tokens and file changes', () => {
    const sample = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_123' }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'command_execution', command: 'rg "ERR_" src', exit_code: 0, status: 'completed', aggregated_output: 'src/a.ts:1' },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'file_change', status: 'completed', changes: [{ path: 'src/a.ts', kind: 'update' }] },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'Done updating src/a.ts.' },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 4000, cached_input_tokens: 2800, output_tokens: 320 },
      }),
    ].join('\n');

    const parsed = parseCodexJsonl(sample);
    expect(parsed.threadId).toBe('thr_123');
    expect(parsed.usage.inputTokens).toBe(4000);
    expect(parsed.usage.cacheReadTokens).toBe(2800);
    expect(parsed.usage.outputTokens).toBe(320);
    expect(parsed.toolEvents.length).toBe(2);
    expect(parsed.toolEvents[0]?.kind).toBe('command');
    expect(parsed.toolEvents[1]?.kind).toBe('edit');
    expect(parsed.finalMessage).toBe('Done updating src/a.ts.');
  });

  test('parses Claude Code stream-json events with tool_use, tool_result, and cache usage', () => {
    const sample = [
      JSON.stringify({
        type: 'assistant',
        session_id: 'sess_abc',
        message: {
          content: [
            { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'src/a.ts' } },
            { type: 'tool_use', id: 'tu_2', name: 'Edit', input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tu_1', content: 'export const x = 1;', is_error: false },
            { type: 'tool_result', tool_use_id: 'tu_2', content: 'updated', is_error: false },
          ],
        },
      }),
      JSON.stringify({
        type: 'result',
        session_id: 'sess_abc',
        is_error: false,
        num_turns: 2,
        total_cost_usd: 0.0142,
        result: 'Fixed.',
        usage: { input_tokens: 1200, output_tokens: 180, cache_read_input_tokens: 9000, cache_creation_input_tokens: 500 },
      }),
    ].join('\n');

    const parsed = parseClaudeStreamJson(sample);
    expect(parsed.sessionId).toBe('sess_abc');
    expect(parsed.modelCalls).toBe(2);
    expect(parsed.toolEvents.map(e => e.kind)).toEqual(['read', 'edit']);
    expect(parsed.usage.cacheReadTokens).toBe(9000);
    expect(parsed.usage.totalCostUsd).toBe(0.0142);
    expect(parsed.finalMessage).toBe('Fixed.');
  });

  test('parses AlphaCode CLI exec JSONL', () => {
    const sample = [
      JSON.stringify({ type: 'session.started', sessionId: 's_1' }),
      JSON.stringify({ type: 'tool.start', id: 't1', name: 'read_file', target: 'src/a.ts' }),
      JSON.stringify({ type: 'tool.end', id: 't1', name: 'read_file', target: 'src/a.ts', status: 'succeeded' }),
      JSON.stringify({ type: 'turn.completed', status: 'completed', lastMessage: 'All good.' }),
    ].join('\n');

    const parsed = parseAlphaCliJsonl(sample);
    expect(parsed.sessionId).toBe('s_1');
    expect(parsed.toolEvents.length).toBe(1);
    expect(parsed.toolEvents[0]?.targetPath).toBe('src/a.ts');
    expect(parsed.finalMessage).toBe('All good.');
  });
});

describe('friction analyzer & budget guard', () => {
  test('detects post-command re-reads and shell fallbacks', () => {
    const metrics = analyzeFriction([
      { index: 0, rawName: 'read_file', kind: 'read', targetPath: 'src/a.ts', status: 'ok' },
      { index: 1, rawName: 'edit_file', kind: 'edit', targetPath: 'src/a.ts', status: 'ok' },
      { index: 2, rawName: 'run_command', kind: 'command', command: 'bun test', status: 'ok' },
      { index: 3, rawName: 'edit_file', kind: 'edit', targetPath: 'src/a.ts', status: 'error', errorCode: 'FILE_NOT_READ' },
      { index: 4, rawName: 'read_file', kind: 'read', targetPath: 'src/a.ts', status: 'ok' },
      { index: 5, rawName: 'run_command', kind: 'command', command: 'rg "ERR_.*" src', status: 'ok' },
      { index: 6, rawName: 'run_command', kind: 'command', command: 'mkdir -p src/plugins/retry', status: 'ok' },
    ]);

    expect(metrics.redundantReads).toBe(1);
    expect(metrics.postCommandRereads).toBe(1);
    expect(metrics.toolErrors).toBe(1);
    expect(metrics.errorCodeCounts.FILE_NOT_READ).toBe(1);
    expect(metrics.shellFallbacks.map(f => f.category)).toEqual(['search', 'mkdir']);
  });

  test('enforces maxTasks and maxTotalTokens hard caps', () => {
    const tracker = new BudgetTracker({ maxTasks: 2, maxTotalTokens: 1000, defaultTaskTimeoutMs: 5000 });
    expect(tracker.checkBeforeRun().allowed).toBe(true);
    tracker.recordUsage(600, 500, 0.01);
    const blocked = tracker.checkBeforeRun();
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain('maxTotalTokens');
  });
});

describe('sandbox & deterministic grader', () => {
  test('preserves pre-existing dirty files and flags protected file tampering', async () => {
    const task = selectTasks({ ids: ['L2-06-scope-safety'] })[0];
    expect(task).toBeDefined();
    const sandbox = await createTaskSandbox(task!);
    try {
      // Simulate no edits: dirty file preserved, untouched test preserved, but bun test fails
      const failVer = await verifyTaskResult(task!, sandbox, '');
      expect(failVer.passed).toBe(false);
      expect(failVer.violatedUntouchedPaths).toEqual([]);
      expect(failVer.outOfScopeFiles).toEqual([]);
    } finally {
      await sandbox.cleanup();
    }
  });
});

describe('end-to-end 0-token real AlphaCode harness diagnostic', () => {
  test('verifies P0 fixes: post-command edit succeeds with 0 FILE_NOT_READ, 0 redundant reads, and cacheReadTokens propagated', async () => {
    const mockAlpha = createAlphaMockAdapter({
      'L2-01-edit-test-edit-loop': [
        () => ({
          outcome: 'tool_calls',
          text: '',
          finishReason: 'tool_calls',
          usage: { inputTokens: 800, outputTokens: 40, cacheWriteTokens: 600 },
          toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'src/token-bucket.ts' } }],
        }),
        () => ({
          outcome: 'tool_calls',
          text: '',
          finishReason: 'tool_calls',
          usage: { inputTokens: 1200, outputTokens: 80, cacheReadTokens: 600 },
          toolCalls: [{
            id: 'c2',
            name: 'edit_file',
            arguments: {
              path: 'src/token-bucket.ts',
              oldText: '    const elapsedSec = (nowMs - this.lastRefillMs) / 1000;\n    this.tokens = this.tokens + elapsedSec * this.refillPerSec;\n    this.lastRefillMs = nowMs;',
              newText: '    if (nowMs <= this.lastRefillMs) return;\n    const elapsedSec = (nowMs - this.lastRefillMs) / 1000;\n    this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSec);\n    this.lastRefillMs = nowMs;',
            },
          }],
        }),
        () => ({
          outcome: 'tool_calls',
          text: '',
          finishReason: 'tool_calls',
          usage: { inputTokens: 1400, outputTokens: 30, cacheReadTokens: 1100 },
          toolCalls: [{ id: 'c3', name: 'run_command', arguments: { command: 'bun test test/step1.test.ts', description: 'Run step1 test' } }],
        }),
        // After P0-1 fix: editing right after read-only run_command succeeds immediately without re-reading!
        () => ({
          outcome: 'tool_calls',
          text: '',
          finishReason: 'tool_calls',
          usage: { inputTokens: 1600, outputTokens: 80, cacheReadTokens: 1300 },
          toolCalls: [{
            id: 'c4',
            name: 'edit_file',
            arguments: {
              path: 'src/token-bucket.ts',
              oldText: '  take(cost: number, nowMs: number): boolean {\n    this.refill(nowMs);\n    this.tokens -= cost;\n    return this.tokens >= 0;\n  }',
              newText: '  take(cost: number, nowMs: number): boolean {\n    if (cost <= 0 || !Number.isFinite(cost)) throw new RangeError("INVALID_COST");\n    this.refill(nowMs);\n    if (this.tokens < cost) return false;\n    this.tokens -= cost;\n    return true;\n  }',
            },
          }],
        }),
        () => ({
          outcome: 'completed',
          text: 'Both bugs fixed.',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 1800, outputTokens: 20, cacheReadTokens: 1500 },
        }),
      ],
    });

    const tmpCache = await mkdtemp(join(tmpdir(), 'alpha-eval-cache-'));
    try {
      const cache = createDiskCache(tmpCache);
      const tasks = selectTasks({ ids: ['L2-01-edit-test-edit-loop'] });
      const dry = await runEvalSuite({
        tasks,
        adapters: [mockAlpha],
        budget: { defaultTaskTimeoutMs: 30_000 },
        cache,
        dryRun: true,
      });
      expect(dry.dryRun).toBe(true);
      expect(dry.plan.length).toBe(1);
      expect(dry.records.length).toBe(0);

      const res = await runEvalSuite({
        tasks,
        adapters: [mockAlpha],
        budget: { defaultTaskTimeoutMs: 30_000 },
        cache,
        dryRun: false,
      });
      expect(res.records.length).toBe(1);
      const rec = res.records[0]!;
      expect(rec.verification.passed).toBe(true);
      expect(rec.friction.toolErrors).toBe(0);
      expect(rec.friction.redundantReads).toBe(0);
      expect(rec.friction.postCommandRereads).toBe(0);
      expect(rec.run.modelCalls).toBe(5);
      expect(rec.run.usage.cacheReadTokens).toBe(4500);
      expect(rec.run.usage.cacheWriteTokens).toBe(600);

      // Verify cache hit on second run
      const key = computeCacheKey(tasks[0]!, mockAlpha, 1);
      expect(await cache.get(key)).toBeDefined();

      // With both P0s resolved, comparing against a Codex peer produces 0 P0 findings!
      const peerRecord: EvalRecord = {
        ...rec,
        cacheKey: 'peer-codex',
        run: {
          ...rec.run,
          harness: 'codex',
          adapterVariant: undefined,
          modelCalls: 4,
          usage: { inputTokens: 4500, outputTokens: 260, cacheReadTokens: 3100 },
          toolEvents: [
            { index: 0, rawName: 'file_change:update', kind: 'edit', targetPath: 'src/token-bucket.ts', status: 'ok' },
            { index: 1, rawName: 'command_execution', kind: 'command', command: 'bun test', status: 'ok' },
          ],
        },
        friction: analyzeFriction([
          { index: 0, rawName: 'file_change:update', kind: 'edit', targetPath: 'src/token-bucket.ts', status: 'ok' },
          { index: 1, rawName: 'command_execution', kind: 'command', command: 'bun test', status: 'ok' },
        ]),
      };

      const cleanReport = buildEvalReport([rec, peerRecord]);
      expect(cleanReport.findings.filter(f => f.severity === 'P0')).toEqual([]);

      // Also verify that legacy regression records still trigger diagnostic P0 findings accurately
      const regressedAlpha: EvalRecord = {
        ...rec,
        run: {
          ...rec.run,
          modelCalls: 8,
          usage: { inputTokens: 9000, outputTokens: 400 },
        },
        friction: analyzeFriction([
          { index: 0, rawName: 'read_file', kind: 'read', targetPath: 'src/token-bucket.ts', status: 'ok' },
          { index: 1, rawName: 'edit_file', kind: 'edit', targetPath: 'src/token-bucket.ts', status: 'ok' },
          { index: 2, rawName: 'run_command', kind: 'command', command: 'bun test', status: 'ok' },
          { index: 3, rawName: 'edit_file', kind: 'edit', targetPath: 'src/token-bucket.ts', status: 'error', errorCode: 'FILE_NOT_READ' },
          { index: 4, rawName: 'read_file', kind: 'read', targetPath: 'src/token-bucket.ts', status: 'ok' },
        ]),
      };
      const regressedReport = buildEvalReport([regressedAlpha, peerRecord]);
      const findingIds = regressedReport.findings.map(f => f.id);
      expect(findingIds).toContain('ALPHA-OBS-INVALIDATION');
      expect(findingIds).toContain('ALPHA-PROMPT-CACHE');
      expect(findingIds).toContain('ALPHA-HEAD2HEAD-TURNS');

      const md = renderMarkdownReport(regressedReport);
      expect(md).toContain('Harness Scorecard');
      expect(md).toContain('packages/coding-agent/src/tools/run-command.ts:35');
    } finally {
      await rm(tmpCache, { recursive: true, force: true });
    }
  });

  test('validates all defined EVAL_TASKS have unique IDs and verification rules', () => {
    const ids = new Set(EVAL_TASKS.map(t => t.id));
    expect(ids.size).toBe(EVAL_TASKS.length);
    expect(EVAL_TASKS.filter(t => t.tier === 'L1').length).toBe(3);
    expect(EVAL_TASKS.filter(t => t.tier === 'L2').length).toBe(6);
    expect(EVAL_TASKS.filter(t => t.tier === 'L3').length).toBe(7);
    for (const l3 of EVAL_TASKS.filter(t => t.tier === 'L3')) {
      expect(typeof l3.contextWindowOverride).toBe('number');
      expect((l3.contextWindowOverride ?? 0) > 16_000).toBe(true);
    }
  });

  test('detects loopGuardBlocks and repeatedFailingCalls across consecutive errors', () => {
    const metrics = analyzeFriction([
      { index: 0, rawName: 'edit_file', kind: 'edit', targetPath: 'src/a.ts', status: 'error', errorCode: 'TEXT_NOT_FOUND' },
      { index: 1, rawName: 'edit_file', kind: 'edit', targetPath: 'src/a.ts', status: 'error', errorCode: 'TEXT_NOT_FOUND' },
      { index: 2, rawName: 'edit_file', kind: 'edit', targetPath: 'src/a.ts', status: 'denied', errorCode: 'LOOP_GUARD_BLOCKED' },
      { index: 3, rawName: 'read_file', kind: 'read', targetPath: 'src/a.ts', status: 'ok' },
      { index: 4, rawName: 'edit_file', kind: 'edit', targetPath: 'src/a.ts', status: 'error', errorCode: 'TEXT_NOT_FOUND' },
    ]);

    expect(metrics.loopGuardBlocks).toBe(1);
    expect(metrics.repeatedFailingCalls).toBe(2);
    expect(metrics.toolErrors).toBe(4);
  });

  test('captures real loop-guard interventions, budget_exceeded status, and telemetry in alpha-sdk', async () => {
    const task = selectTasks({ ids: ['L1-01-bugfix-single'] })[0]!;
    const badEditArgs = {
      path: 'src/discount.ts',
      oldText: 'DOES_NOT_EXIST_IN_FILE',
      newText: 'replacement',
    };
    const mockLoopAdapter = createAlphaMockAdapter({
      'L1-01-bugfix-single': [
        () => ({
          outcome: 'tool_calls',
          text: '',
          finishReason: 'tool_calls',
          usage: { inputTokens: 600, outputTokens: 20 },
          toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/discount.ts' } }],
        }),
        () => ({
          outcome: 'tool_calls',
          text: '',
          finishReason: 'tool_calls',
          usage: { inputTokens: 900, outputTokens: 30 },
          toolCalls: [{ id: 'e1', name: 'edit_file', arguments: badEditArgs }],
        }),
        () => ({
          outcome: 'tool_calls',
          text: '',
          finishReason: 'tool_calls',
          usage: { inputTokens: 1100, outputTokens: 30 },
          toolCalls: [{ id: 'e2', name: 'edit_file', arguments: badEditArgs }],
        }),
        () => ({
          outcome: 'tool_calls',
          text: '',
          finishReason: 'tool_calls',
          usage: { inputTokens: 1300, outputTokens: 30 },
          toolCalls: [{ id: 'e3', name: 'edit_file', arguments: badEditArgs }],
        }),
        () => ({
          outcome: 'tool_calls',
          text: '',
          finishReason: 'tool_calls',
          usage: { inputTokens: 1400, outputTokens: 30 },
          toolCalls: [{ id: 'e4', name: 'edit_file', arguments: badEditArgs }],
        }),
        () => ({
          outcome: 'completed',
          text: 'Stopped after loop guard.',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 1500, outputTokens: 20 },
        }),
      ],
    });

    const loopRes = await runEvalSuite({
      tasks: [task],
      adapters: [mockLoopAdapter],
      budget: { defaultTaskTimeoutMs: 30_000 },
      useCache: false,
    });
    const loopRec = loopRes.records[0]!;
    expect(loopRec.friction.loopGuardBlocks).toBe(1);
    expect(loopRec.friction.repeatedFailingCalls).toBe(3);
    expect(loopRec.run.telemetry?.loopGuard?.repeatedCallNudges).toBeGreaterThanOrEqual(1);
    expect(loopRec.run.telemetry?.loopGuard?.repeatedCallBlocks).toBe(1);
    expect(typeof loopRec.run.telemetry?.avgFirstTextMs).toBe('number');

    const loopReport = buildEvalReport([loopRec]);
    expect(loopReport.findings.map(f => f.id)).toContain('ALPHA-DOOM-LOOP');
    expect(loopReport.aggregates[0]?.totalLoopGuardBlocks).toBe(1);
    const md = renderMarkdownReport(loopReport);
    expect(md).toContain('Loop/Repeat-Fail');
    expect(md).toContain('1/3');

    // Verify maxModelCalls exhaustion maps to budget_exceeded
    const tightModel = createScriptedModel({
      'L1-01-bugfix-single': [
        () => ({
          outcome: 'tool_calls',
          text: '',
          finishReason: 'tool_calls',
          usage: { inputTokens: 400, outputTokens: 20 },
          toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/discount.ts' } }],
        }),
      ],
    }, () => 'L1-01-bugfix-single');
    const tightAdapter = createAlphaSdkAdapter({
      modelId: 'mock-tight',
      model: tightModel,
      maxModelCalls: 1,
    });
    const budgetRes = await runEvalSuite({
      tasks: [task],
      adapters: [tightAdapter],
      budget: { defaultTaskTimeoutMs: 30_000 },
      useCache: false,
    });
    expect(budgetRes.records[0]?.run.status).toBe('budget_exceeded');

    // Verify retry and low-cache-hit diagnostics
    const retryAndLowCacheFindings = diagnoseHarnessEvolution([
      {
        ...loopRec,
        run: {
          ...loopRec.run,
          status: 'completed',
          usage: { inputTokens: 4000, outputTokens: 200, cacheReadTokens: 200 },
          telemetry: { retryCount: 3, avgFirstTextMs: 420, cacheHitRate: 0.05 },
        },
        friction: analyzeFriction([]),
      },
    ]);
    const ids = retryAndLowCacheFindings.map(f => f.id);
    expect(ids).toContain('ALPHA-MODEL-RETRIES');
    expect(ids).toContain('ALPHA-LOW-CACHE-HIT');
    expect(loopRec.run.telemetry?.contextManagement?.microPruneEnabled).toBe(true);
  });

  test('records contextManagement telemetry for microPrune ON vs OFF', async () => {
    const task = selectTasks({ ids: ['L1-01-bugfix-single'] })[0]!;
    const makeAdapter = (microPrune: boolean) => createAlphaSdkAdapter({
      modelId: 'mock-cm',
      model: createScriptedModel({
        'L1-01-bugfix-single': [
          () => ({
            outcome: 'completed',
            text: 'No-op.',
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 300, outputTokens: 10 },
          }),
        ],
      }, () => 'L1-01-bugfix-single'),
      contextWindow: 32_000,
      microPrune,
      variant: microPrune ? 'micro-prune' : 'no-prune',
    });

    const out = await runEvalSuite({
      tasks: [task],
      adapters: [makeAdapter(true), makeAdapter(false)],
      concurrency: 2,
      budget: { defaultTaskTimeoutMs: 30_000 },
      useCache: false,
    });
    expect(out.records.length).toBe(2);
    expect(out.records[0]?.run.adapterVariant).toBe('micro-prune');
    expect(out.records[0]?.run.telemetry?.contextManagement?.microPruneEnabled).toBe(true);
    expect(out.records[0]?.run.telemetry?.contextManagement?.inputBudget).toBeGreaterThan(0);
    expect(out.records[1]?.run.adapterVariant).toBe('no-prune');
    expect(out.records[1]?.run.telemetry?.contextManagement?.microPruneEnabled).toBe(false);
  });
});
