import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { BudgetLimits, EvalRecord, EvalTaskSpec, HarnessAdapter } from './contracts';
import { sha256 } from './sandbox';

export function computeCacheKey(
  task: EvalTaskSpec,
  adapter: Pick<HarnessAdapter, 'kind' | 'label' | 'model' | 'variant'>,
  trial: number,
  harnessFingerprint = 'v1',
): string {
  const payload = JSON.stringify({
    schemaVersion: 1,
    harnessFingerprint,
    taskId: task.id,
    files: task.files,
    dirty: task.preExistingDirtyFiles ?? null,
    turns: task.turns,
    contextWindowOverride: task.contextWindowOverride ?? null,
    verify: task.verify,
    harness: adapter.kind,
    label: adapter.label,
    model: adapter.model,
    variant: adapter.variant ?? null,
    trial,
  });
  return sha256(payload).slice(0, 24);
}

export interface EvalCache {
  get(key: string): Promise<EvalRecord | undefined>;
  set(record: EvalRecord): Promise<void>;
}

export function createDiskCache(rootDir: string): EvalCache {
  const cacheDir = join(rootDir, 'cache');
  return {
    async get(key: string): Promise<EvalRecord | undefined> {
      try {
        const raw = await readFile(join(cacheDir, `${key}.json`), 'utf8');
        const parsed = JSON.parse(raw) as EvalRecord;
        if (parsed?.schemaVersion === 1 && parsed.cacheKey === key) return parsed;
        return undefined;
      } catch {
        return undefined;
      }
    },
    async set(record: EvalRecord): Promise<void> {
      const target = join(cacheDir, `${record.cacheKey}.json`);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, JSON.stringify(record, null, 2), 'utf8');
    },
  };
}

export class BudgetTracker {
  private executedRuns = 0;
  private totalTokens = 0;
  private totalUsd = 0;

  constructor(private readonly limits: BudgetLimits) {}

  checkBeforeRun(): { allowed: boolean; reason?: string } {
    if (this.limits.maxTasks !== undefined && this.executedRuns >= this.limits.maxTasks) {
      return { allowed: false, reason: `maxTasks limit reached (${this.executedRuns}/${this.limits.maxTasks})` };
    }
    if (this.limits.maxTotalTokens !== undefined && this.totalTokens >= this.limits.maxTotalTokens) {
      return { allowed: false, reason: `maxTotalTokens limit reached (${this.totalTokens}/${this.limits.maxTotalTokens})` };
    }
    if (this.limits.maxTotalUsd !== undefined && this.totalUsd >= this.limits.maxTotalUsd) {
      return { allowed: false, reason: `maxTotalUsd limit reached ($${this.totalUsd.toFixed(4)}/$${this.limits.maxTotalUsd.toFixed(4)})` };
    }
    return { allowed: true };
  }

  recordUsage(inputTokens = 0, outputTokens = 0, costUsd = 0): void {
    this.executedRuns += 1;
    this.totalTokens += inputTokens + outputTokens;
    this.totalUsd += costUsd;
  }

  snapshot() {
    return {
      executedRuns: this.executedRuns,
      totalTokens: this.totalTokens,
      totalUsd: this.totalUsd,
    };
  }
}
