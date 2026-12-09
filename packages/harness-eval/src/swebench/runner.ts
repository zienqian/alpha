import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  BudgetLimits,
  EvalRecord,
  EvalTaskSpec,
  HarnessAdapter,
  VerificationResult,
} from '../contracts';
import { BudgetTracker, type EvalCache } from '../budget';
import { analyzeFriction } from '../graders/friction';
import { sha256 } from '../sandbox';
import type { SweBenchInstance, SweBenchPrediction } from './pool';
import { createSweBenchWorkspace, extractPatchFiles } from './workspace';

export function buildSweBenchPrompt(instance: SweBenchInstance): string {
  return [
    `You are working on the open-source repository \`${instance.repo}\` (instance \`${instance.instanceId}\`).`,
    'Resolve the following issue with the smallest complete code change in the repository. Do NOT create git commits or push.',
    'Where possible, run focused tests or checks available in this environment to verify your change.',
    '',
    '## Issue Description',
    instance.problemStatement.trim(),
  ].join('\n');
}

export function evaluatePatchLocalization(
  modelPatch: string,
  goldPatch: string,
): { passed: boolean; matchedFiles: string[]; goldFiles: string[]; touchedFiles: string[]; recall: number } {
  const goldFiles = extractPatchFiles(goldPatch);
  const touchedFiles = extractPatchFiles(modelPatch);
  const touchedSet = new Set(touchedFiles);
  const matchedFiles = goldFiles.filter(f => touchedSet.has(f));
  const recall = goldFiles.length > 0 ? matchedFiles.length / goldFiles.length : (touchedFiles.length > 0 ? 1 : 0);
  return {
    passed: modelPatch.trim().length > 0 && recall > 0,
    matchedFiles,
    goldFiles,
    touchedFiles,
    recall,
  };
}

export interface RunSweBenchOptions {
  readonly instances: readonly SweBenchInstance[];
  readonly adapters: readonly HarnessAdapter[];
  readonly budget: BudgetLimits;
  readonly cacheRoot: string;
  readonly outDir: string;
  readonly cache?: EvalCache;
  readonly useCache?: boolean;
  readonly onProgress?: (line: string) => void;
}

export interface RunSweBenchOutput {
  readonly records: readonly EvalRecord[];
  readonly predictionFiles: Readonly<Record<string, string>>;
  readonly skippedByBudget: number;
}

function makeSweBenchCacheKey(instance: SweBenchInstance, adapter: HarnessAdapter): string {
  return sha256(JSON.stringify({
    schemaVersion: 1,
    kind: 'swebench',
    instanceId: instance.instanceId,
    baseCommit: instance.baseCommit,
    harness: adapter.kind,
    label: adapter.label,
    model: adapter.model,
    variant: adapter.variant ?? null,
  })).slice(0, 24);
}

export async function runSweBenchSuite(options: RunSweBenchOptions): Promise<RunSweBenchOutput> {
  const budget = new BudgetTracker(options.budget);
  const useCache = options.useCache !== false;
  const log = options.onProgress ?? (() => undefined);
  const records: EvalRecord[] = [];
  const predictionsByHarness = new Map<string, SweBenchPrediction[]>();
  let skippedByBudget = 0;

  for (const instance of options.instances) {
    const prompt = buildSweBenchPrompt(instance);
    const syntheticTask: EvalTaskSpec = {
      id: instance.instanceId,
      title: `[${instance.category}] ${instance.repo}: ${instance.summary}`,
      tier: 'L2',
      dimension: 'search-refactor',
      hypothesis: `Open-source SWE-bench (${instance.dataset}, ${instance.language}, ${instance.difficulty})`,
      files: {},
      turns: [prompt],
      timeoutMs: options.budget.defaultTaskTimeoutMs,
      verify: {},
    };

    for (const adapter of options.adapters) {
      const cacheKey = makeSweBenchCacheKey(instance, adapter);
      if (useCache && options.cache) {
        const hit = await options.cache.get(cacheKey);
        if (hit) {
          log(`[cache] ${instance.instanceId} | ${adapter.label} -> ${hit.verification.passed ? 'PATCH+LOC OK' : 'NO_MATCH'}`);
          records.push(hit);
          const list = predictionsByHarness.get(adapter.label) ?? [];
          list.push({
            instance_id: instance.instanceId,
            model_name_or_path: `${adapter.label}__${adapter.model}`,
            model_patch: hit.verification.diff.patch,
          });
          predictionsByHarness.set(adapter.label, list);
          continue;
        }
      }

      const gate = budget.checkBeforeRun();
      if (!gate.allowed) {
        skippedByBudget++;
        log(`[budget-stop] ${instance.instanceId} | ${adapter.label} | ${gate.reason}`);
        continue;
      }

      log(`[run] ${instance.instanceId} (${instance.category}) | ${adapter.label} (${adapter.model})...`);
      const workspace = await createSweBenchWorkspace(instance, options.cacheRoot, log);
      const controller = new AbortController();
      try {
        const run = await adapter.run({
          task: syntheticTask,
          cwd: workspace.cwd,
          timeoutMs: options.budget.defaultTaskTimeoutMs,
          signal: controller.signal,
        });
        const { patch, diff } = await workspace.captureModelPatch();
        const loc = evaluatePatchLocalization(patch, instance.goldPatch);
        const verification: VerificationResult = {
          passed: run.status === 'completed' && loc.passed,
          checks: [
            {
              name: 'patch-nonempty',
              passed: patch.trim().length > 0,
              detail: patch.trim().length > 0 ? `${diff.addedLines} added / ${diff.removedLines} removed lines` : 'Empty git diff',
            },
            {
              name: 'gold-file-localization',
              passed: loc.passed,
              detail: `matched ${loc.matchedFiles.length}/${loc.goldFiles.length} gold file(s): [${loc.matchedFiles.join(', ')}] (gold=[${loc.goldFiles.join(', ')}], touched=[${loc.touchedFiles.join(', ')}])`,
            },
          ],
          outOfScopeFiles: [],
          violatedUntouchedPaths: [],
          diff,
        };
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
          taskId: instance.instanceId,
          taskTitle: syntheticTask.title,
          tier: 'L2',
          dimension: 'search-refactor',
          hypothesis: syntheticTask.hypothesis,
          trial: 1,
          run,
          verification,
          friction,
        };
        records.push(record);

        const list = predictionsByHarness.get(adapter.label) ?? [];
        list.push({
          instance_id: instance.instanceId,
          model_name_or_path: `${adapter.label}__${adapter.model}`,
          model_patch: patch,
        });
        predictionsByHarness.set(adapter.label, list);

        const isTransportZeroFailure = run.status === 'failed'
          && run.toolEvents.length === 0
          && run.usage.inputTokens === undefined
          && run.usage.outputTokens === undefined;
        if (options.cache && run.status !== 'unavailable' && !isTransportZeroFailure) {
          await options.cache.set(record);
        }

        const totalTok = (run.usage.inputTokens ?? 0) + (run.usage.outputTokens ?? 0);
        log(
          `[done] ${instance.instanceId} | ${adapter.label} -> ${verification.passed ? 'PATCH+LOC OK' : 'CHECK_NEEDED'}`
          + ` | goldLoc=${loc.matchedFiles.length}/${loc.goldFiles.length}`
          + ` | calls=${run.modelCalls} tools=${friction.totalToolCalls} err=${friction.toolErrors}`
          + ` tok=${totalTok} ms=${run.wallClockMs}`,
        );
      } finally {
        await workspace.cleanup();
      }
    }
  }

  const predictionFiles: Record<string, string> = {};
  for (const [label, preds] of predictionsByHarness) {
    const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filePath = join(options.outDir, `predictions-${safeLabel}.jsonl`);
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, preds.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8');
    predictionFiles[label] = filePath;
  }

  return { records, predictionFiles, skippedByBudget };
}
