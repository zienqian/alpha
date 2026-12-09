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
  const records: EvalRecord[] = [];
  let skippedByBudget = 0;

  for (const task of options.tasks) {
    for (const adapter of options.adapters) {
      for (let trial = 1; trial <= trials; trial++) {
        const cacheKey = computeCacheKey(task, adapter, trial, fingerprint);
        if (useCache && options.cache) {
          const hit = await options.cache.get(cacheKey);
          if (hit) {
            log(`[cache] ${task.id} | ${adapter.label} | trial ${trial} -> ${hit.verification.passed ? 'PASS' : 'FAIL'}`);
            records.push(hit);
            continue;
          }
        }

        const gate = budget.checkBeforeRun();
        if (!gate.allowed) {
          skippedByBudget++;
          log(`[budget-stop] ${task.id} | ${adapter.label} | ${gate.reason}`);
          continue;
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
          records.push(record);
          const isTransportZeroFailure = run.status === 'failed'
            && run.toolEvents.length === 0
            && run.usage.inputTokens === undefined
            && run.usage.outputTokens === undefined;
          if (options.cache && run.status !== 'unavailable' && !isTransportZeroFailure) {
            await options.cache.set(record);
          }

          const totalTok = (run.usage.inputTokens ?? 0) + (run.usage.outputTokens ?? 0);
          log(
            `[done] ${task.id} | ${adapter.label} -> ${verification.passed ? 'PASS' : 'FAIL'}`
            + ` | calls=${run.modelCalls} tools=${friction.totalToolCalls} err=${friction.toolErrors}`
            + ` reread=${friction.redundantReads} tok=${totalTok} ms=${run.wallClockMs}`,
          );
        } finally {
          await sandbox.cleanup();
        }
      }
    }
  }

  return { dryRun: false, plan, records, skippedByBudget };
}
