import type {
  BudgetLimits,
  EvalRecord,
  EvalTaskSpec,
  HarnessAdapter,
} from './contracts';
import { BudgetTracker, computeCacheKey, type EvalCache } from './budget';
import { analyzeFriction } from './graders/friction';
import { verifyTaskResult } from './graders/verify';
import { createTaskSandbox } from './sandbox';

export interface RunSuiteOptions {
  readonly tasks: readonly EvalTaskSpec[];
  readonly adapters: readonly HarnessAdapter[];
  readonly trials?: number;
  readonly concurrency?: number;
  readonly budget: BudgetLimits;
  readonly cache?: EvalCache;
  readonly useCache?: boolean;
  readonly dryRun?: boolean;
  readonly harnessFingerprint?: string;
  readonly onProgress?: (line: string) => void;
}

export interface DryRunPlanItem {
  readonly taskId: string;
  readonly tier: string;
  readonly dimension: string;
  readonly adapter: string;
  readonly model: string;
  readonly trial: number;
  readonly cacheKey: string;
  readonly cached: boolean;
  readonly fixtureBytes: number;
}

export interface RunSuiteOutput {
  readonly dryRun: boolean;
  readonly plan: readonly DryRunPlanItem[];
  readonly records: readonly EvalRecord[];
  readonly skippedByBudget: number;
}

function fixtureSizeBytes(task: EvalTaskSpec): number {
  let total = 0;
  for (const content of Object.values(task.files)) {
    total += new TextEncoder().encode(content).length;
  }
  return total;
}

export async function runEvalSuite(options: RunSuiteOptions): Promise<RunSuiteOutput> {
  const trials = Math.max(1, options.trials ?? 1);
  const useCache = options.useCache !== false;
  const fingerprint = options.harnessFingerprint ?? 'v1';
  const log = options.onProgress ?? (() => undefined);

  const plan: DryRunPlanItem[] = [];
  for (const task of options.tasks) {
    const bytes = fixtureSizeBytes(task);
    for (const adapter of options.adapters) {
      for (let trial = 1; trial <= trials; trial++) {
        const cacheKey = computeCacheKey(task, adapter, trial, fingerprint);
        const cached = Boolean(useCache && options.cache && await options.cache.get(cacheKey));
        plan.push({
          taskId: task.id,
          tier: task.tier,
          dimension: task.dimension,
          adapter: adapter.label,
          model: adapter.model,
          trial,
          cacheKey,
          cached,
          fixtureBytes: bytes,
        });
      }
    }
  }

  if (options.dryRun) {
    return { dryRun: true, plan, records: [], skippedByBudget: 0 };
  }

  const budget = new BudgetTracker(options.budget);
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
  const jobs: Array<{ index: number; task: EvalTaskSpec; adapter: HarnessAdapter; trial: number; cacheKey: string }> = [];
  for (const task of options.tasks) {
    for (const adapter of options.adapters) {
      for (let trial = 1; trial <= trials; trial++) {
        jobs.push({
          index: jobs.length,
          task,
          adapter,
          trial,
          cacheKey: computeCacheKey(task, adapter, trial, fingerprint),
        });
      }
    }
  }

  const slots: Array<EvalRecord | undefined> = new Array(jobs.length);
  let skippedByBudget = 0;
  let nextJob = 0;

  async function runOne(job: typeof jobs[number]): Promise<void> {
    const { task, adapter, trial, cacheKey } = job;
    if (useCache && options.cache) {
      const hit = await options.cache.get(cacheKey);
      if (hit) {
        log(`[cache] ${task.id} | ${adapter.label} | trial ${trial} -> ${hit.verification.passed ? 'PASS' : 'FAIL'}`);
        slots[job.index] = hit;
        return;
      }
    }

    const gate = budget.checkBeforeRun();
    if (!gate.allowed) {
      skippedByBudget++;
      log(`[budget-stop] ${task.id} | ${adapter.label} | ${gate.reason}`);
      return;
    }

    log(`[run] ${task.id} | ${adapter.label} (${adapter.model}) | trial ${trial}...`);
    const sandbox = await createTaskSandbox(task);
    const controller = new AbortController();
    try {
      const timeoutMs = task.timeoutMs ?? options.budget.defaultTaskTimeoutMs;
      const run = await adapter.run({
        task,
        cwd: sandbox.cwd,
        timeoutMs,
        signal: controller.signal,
      });
      const verification = await verifyTaskResult(task, sandbox, run.finalMessage);
      const friction = analyzeFriction(run.toolEvents);

      budget.recordUsage(
        run.usage.inputTokens ?? 0,
        run.usage.outputTokens ?? 0,
        run.usage.totalCostUsd ?? 0,
      );

      const record: EvalRecord = {
        schemaVersion: 1,
        cacheKey,
        timestamp: new Date().toISOString(),
        taskId: task.id,
        taskTitle: task.title,
        tier: task.tier,
        dimension: task.dimension,
        hypothesis: task.hypothesis,
        trial,
        run,
        verification,
        friction,
      };
      slots[job.index] = record;
      const isTransportZeroFailure = run.status === 'failed'
        && run.toolEvents.length === 0
        && run.usage.inputTokens === undefined
        && run.usage.outputTokens === undefined;
      if (options.cache && run.status !== 'unavailable' && !isTransportZeroFailure) {
        await options.cache.set(record);
      }

      const totalTok = (run.usage.inputTokens ?? 0) + (run.usage.outputTokens ?? 0);
      const cm = run.telemetry?.contextManagement;
      const pruneNote = cm
        ? ` prune=${cm.microcompactEvents}/${cm.maxPrunedToolResults}(-${cm.microPruneTokensSaved}t) cmp=${cm.llmCompactionCount}`
        : '';
      log(
        `[done] ${task.id} | ${adapter.label} -> ${verification.passed ? 'PASS' : 'FAIL'}`
        + ` | calls=${run.modelCalls} tools=${friction.totalToolCalls} err=${friction.toolErrors}`
        + ` reread=${friction.redundantReads} tok=${totalTok}${pruneNote} ms=${run.wallClockMs}`,
      );
    } finally {
      await sandbox.cleanup();
    }
  }

  const workerCount = Math.min(concurrency, Math.max(1, jobs.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextJob++;
        const job = jobs[idx];
        if (!job) break;
        await runOne(job);
      }
    }),
  );

  const records = slots.filter((r): r is EvalRecord => r !== undefined);
  return { dryRun: false, plan, records, skippedByBudget };
}
