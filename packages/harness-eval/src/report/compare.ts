import type {
  CompareReportsOptions,
  EvalComparisonReport,
  EvalRecord,
  EvalReport,
  HarnessAggregate,
  HarnessComparisonDelta,
  TaskComparisonEntry,
  TaskTransitionKind,
} from '../contracts';
import { aggregateRecords, buildEvalReport, diagnoseHarnessEvolution } from './diagnose';

export type ComparableReportInput = Pick<EvalReport, 'records'> & Partial<EvalReport>;

function recordHarnessLabel(rec: EvalRecord): string {
  return rec.run.adapterVariant ? `${rec.run.harness}:${rec.run.adapterVariant}` : rec.run.harness;
}

function totalTokens(rec: EvalRecord): number {
  return (rec.run.usage.inputTokens ?? 0) + (rec.run.usage.outputTokens ?? 0);
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function filterRecords(records: readonly EvalRecord[], harness?: string): readonly EvalRecord[] {
  if (!harness) return records;
  return records.filter(r => r.run.harness === harness || recordHarnessLabel(r) === harness);
}

function normalizeReport(input: ComparableReportInput, harness?: string): EvalReport {
  const records = filterRecords(input.records, harness);
  if (!harness && input.aggregates && input.findings && input.generatedAt) {
    return {
      generatedAt: input.generatedAt,
      records,
      aggregates: input.aggregates,
      findings: input.findings,
    };
  }
  const built = buildEvalReport(records);
  return {
    generatedAt: input.generatedAt ?? built.generatedAt,
    records,
    aggregates: aggregateRecords(records),
    findings: diagnoseHarnessEvolution(records),
  };
}

function deltaOrNull(base: number | null, cand: number | null, digits = 2): number | null {
  if (base === null || cand === null) return null;
  return round(cand - base, digits);
}

function buildHarnessDeltas(
  baselineAggs: readonly HarnessAggregate[],
  candidateAggs: readonly HarnessAggregate[],
): HarnessComparisonDelta[] {
  const deltas: HarnessComparisonDelta[] = [];
  const usedCand = new Set<number>();

  // First pair exact (harness, model) matches, then fall back to single-aggregate comparison across variants/models.
  for (const base of baselineAggs) {
    let candIndex = candidateAggs.findIndex(
      (c, idx) => !usedCand.has(idx) && c.harness === base.harness && c.model === base.model,
    );
    if (candIndex < 0 && baselineAggs.length === 1 && candidateAggs.length === 1 && !usedCand.has(0)) {
      candIndex = 0;
    }
    if (candIndex < 0) continue;
    usedCand.add(candIndex);
    const cand = candidateAggs[candIndex];
    if (!cand) continue;

    const baseTokens = base.totalInputTokens + base.totalOutputTokens;
    const candTokens = cand.totalInputTokens + cand.totalOutputTokens;
    const tokensDelta = candTokens - baseTokens;
    const totalTokensDeltaPct = baseTokens > 0 ? round(tokensDelta / baseTokens, 4) : null;

    deltas.push({
      harness: base.harness === cand.harness ? cand.harness : `${base.harness} -> ${cand.harness}`,
      model: base.model === cand.model ? cand.model : `${base.model} -> ${cand.model}`,
      baselineRuns: base.totalRuns,
      candidateRuns: cand.totalRuns,
      passRateDelta: round(cand.passRate - base.passRate, 4),
      avgModelCallsDelta: round(cand.avgModelCalls - base.avgModelCalls, 2),
      avgToolCallsDelta: round(cand.avgToolCalls - base.avgToolCalls, 2),
      totalTokensDelta: tokensDelta,
      totalTokensDeltaPct,
      cacheHitRateDelta: deltaOrNull(base.avgCacheHitRate, cand.avgCacheHitRate, 4),
      avgFirstTextMsDelta: deltaOrNull(base.avgFirstTextMs, cand.avgFirstTextMs, 0),
      retriesDelta: cand.totalRetries - base.totalRetries,
      toolErrorsDelta: cand.totalToolErrors - base.totalToolErrors,
      redundantReadsDelta: cand.totalRedundantReads - base.totalRedundantReads,
      loopGuardBlocksDelta: cand.totalLoopGuardBlocks - base.totalLoopGuardBlocks,
      repeatedFailingCallsDelta: cand.totalRepeatedFailingCalls - base.totalRepeatedFailingCalls,
      avgWallClockMsDelta: Math.round(cand.avgWallClockMs - base.avgWallClockMs),
    });
  }
  return deltas;
}

function classifyTransition(basePassed: boolean | null, candPassed: boolean | null): TaskTransitionKind {
  if (basePassed === null) return 'added';
  if (candPassed === null) return 'removed';
  if (basePassed && !candPassed) return 'regression';
  if (!basePassed && candPassed) return 'fixed';
  return candPassed ? 'unchanged_pass' : 'unchanged_fail';
}

const transitionPriority: Record<TaskTransitionKind, number> = {
  regression: 0,
  fixed: 1,
  unchanged_fail: 2,
  added: 3,
  removed: 4,
  unchanged_pass: 5,
};

/**
 * Compares a baseline EvalReport against a candidate EvalReport and evaluates regression gates.
 */
export function compareEvalReports(
  baselineInput: ComparableReportInput,
  candidateInput: ComparableReportInput,
  options: CompareReportsOptions = {},
): EvalComparisonReport {
  const baseline = normalizeReport(baselineInput, options.harness);
  const candidate = normalizeReport(candidateInput, options.harness);

  const singlePairMode = baseline.aggregates.length <= 1 && candidate.aggregates.length <= 1;
  const keyOf = (rec: EvalRecord) =>
    singlePairMode
      ? `${rec.taskId}::${rec.trial}`
      : `${rec.taskId}::${rec.trial}::${recordHarnessLabel(rec)}::${rec.run.model}`;

  const baseMap = new Map<string, EvalRecord>();
  for (const rec of baseline.records) baseMap.set(keyOf(rec), rec);
  const candMap = new Map<string, EvalRecord>();
  for (const rec of candidate.records) candMap.set(keyOf(rec), rec);

  const allKeys = new Set([...baseMap.keys(), ...candMap.keys()]);
  const taskTransitions: TaskComparisonEntry[] = [];

  for (const key of allKeys) {
    const base = baseMap.get(key);
    const cand = candMap.get(key);
    const ref = cand ?? base;
    if (!ref) continue;

    const basePassed = base ? base.verification.passed : null;
    const candPassed = cand ? cand.verification.passed : null;
    const transition = classifyTransition(basePassed, candPassed);

    const baseLabel = base ? recordHarnessLabel(base) : undefined;
    const candLabel = cand ? recordHarnessLabel(cand) : undefined;
    const harness = baseLabel && candLabel && baseLabel !== candLabel
      ? `${baseLabel} -> ${candLabel}`
      : (candLabel ?? baseLabel ?? 'unknown');
    const model = base && cand && base.run.model !== cand.run.model
      ? `${base.run.model} -> ${cand.run.model}`
      : ref.run.model;

    taskTransitions.push({
      taskId: ref.taskId,
      dimension: ref.dimension,
      harness,
      model,
      transition,
      baselinePassed: basePassed,
      candidatePassed: candPassed,
      ...(base ? { baselineStatus: base.run.status } : {}),
      ...(cand ? { candidateStatus: cand.run.status } : {}),
      modelCallsDelta: base && cand ? cand.run.modelCalls - base.run.modelCalls : null,
      toolCallsDelta: base && cand ? cand.friction.totalToolCalls - base.friction.totalToolCalls : null,
      tokensDelta: base && cand ? totalTokens(cand) - totalTokens(base) : null,
      toolErrorsDelta: base && cand ? cand.friction.toolErrors - base.friction.toolErrors : null,
      redundantReadsDelta: base && cand ? cand.friction.redundantReads - base.friction.redundantReads : null,
      wallClockMsDelta: base && cand ? cand.run.wallClockMs - base.run.wallClockMs : null,
    });
  }

  taskTransitions.sort(
    (a, b) => transitionPriority[a.transition] - transitionPriority[b.transition] || a.taskId.localeCompare(b.taskId),
  );

  const harnessDeltas = buildHarnessDeltas(baseline.aggregates, candidate.aggregates);
  const baseFindingIds = new Set(baseline.findings.map(f => f.id));
  const candFindingIds = new Set(candidate.findings.map(f => f.id));
  const newFindings = candidate.findings.filter(f => !baseFindingIds.has(f.id)).map(f => f.id);
  const resolvedFindings = baseline.findings.filter(f => !candFindingIds.has(f.id)).map(f => f.id);

  const regressions = taskTransitions.filter(t => t.transition === 'regression').length;
  const fixed = taskTransitions.filter(t => t.transition === 'fixed').length;
  const unchangedPass = taskTransitions.filter(t => t.transition === 'unchanged_pass').length;
  const unchangedFail = taskTransitions.filter(t => t.transition === 'unchanged_fail').length;
  const added = taskTransitions.filter(t => t.transition === 'added').length;
  const removed = taskTransitions.filter(t => t.transition === 'removed').length;

  const failOnTaskRegression = options.failOnTaskRegression ?? true;
  const maxPassRateDrop = options.maxPassRateDrop ?? 0;
  const failOnNewP0Findings = options.failOnNewP0Findings ?? true;
  const gateFailures: string[] = [];

  if (failOnTaskRegression && regressions > 0) {
    const regressedIds = taskTransitions.filter(t => t.transition === 'regression').map(t => t.taskId);
    gateFailures.push(`${regressions} task regression(s) (PASS -> FAIL): ${regressedIds.join(', ')}`);
  }
  for (const delta of harnessDeltas) {
    if (delta.passRateDelta < -maxPassRateDrop - 1e-9) {
      gateFailures.push(
        `Pass rate dropped for ${delta.harness} (${delta.model}): ${Math.round(delta.passRateDelta * 100)}% (limit: -${Math.round(maxPassRateDrop * 100)}%)`,
      );
    }
    if (
      options.maxTokenRegressionPct !== undefined
      && delta.totalTokensDeltaPct !== null
      && delta.totalTokensDeltaPct > options.maxTokenRegressionPct + 1e-9
    ) {
      gateFailures.push(
        `Token usage increased for ${delta.harness} (${delta.model}): +${Math.round(delta.totalTokensDeltaPct * 100)}% (limit: +${Math.round(options.maxTokenRegressionPct * 100)}%)`,
      );
    }
  }
  if (failOnNewP0Findings) {
    const newP0 = candidate.findings.filter(f => f.severity === 'P0' && !baseFindingIds.has(f.id));
    if (newP0.length > 0) {
      gateFailures.push(`New P0 diagnostic finding(s): ${newP0.map(f => f.id).join(', ')}`);
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    gate: {
      passed: gateFailures.length === 0,
      failures: gateFailures,
    },
    summary: {
      regressions,
      fixed,
      unchangedPass,
      unchangedFail,
      added,
      removed,
      newFindings,
      resolvedFindings,
    },
    harnessDeltas,
    taskTransitions,
  };
}

function signed(value: number | null, suffix = ''): string {
  if (value === null) return '-';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value}${suffix}`;
}

function signedPct(value: number | null): string {
  if (value === null) return '-';
  const pctVal = Math.round(value * 100);
  const sign = pctVal > 0 ? '+' : '';
  return `${sign}${pctVal}%`;
}

export function renderComparisonMarkdown(comparison: EvalComparisonReport): string {
  const lines: string[] = [];
  lines.push('# AlphaCode Harness Eval Comparison (Baseline vs Candidate)');
  lines.push('');
  lines.push(`**Gate Verdict**: ${comparison.gate.passed ? 'PASS' : 'FAIL'}`);
  if (comparison.gate.failures.length > 0) {
    for (const failure of comparison.gate.failures) {
      lines.push(`- ${failure}`);
    }
  }
  lines.push('');
  lines.push(
    `Summary: regressions=${comparison.summary.regressions}, fixed=${comparison.summary.fixed}, `
    + `unchangedPass=${comparison.summary.unchangedPass}, unchangedFail=${comparison.summary.unchangedFail}, `
    + `added=${comparison.summary.added}, removed=${comparison.summary.removed}`,
  );
  if (comparison.summary.newFindings.length > 0) {
    lines.push(`- New findings: ${comparison.summary.newFindings.map(id => `\`${id}\``).join(', ')}`);
  }
  if (comparison.summary.resolvedFindings.length > 0) {
    lines.push(`- Resolved findings: ${comparison.summary.resolvedFindings.map(id => `\`${id}\``).join(', ')}`);
  }
  lines.push('');

  lines.push('## 1. Harness Deltas');
  lines.push('');
  lines.push('| Harness | Model | Pass Δ | Calls Δ | Tools Δ | Tokens Δ | Cache Hit Δ | Errors Δ | Rereads Δ | Loop Blocks Δ | Latency Δ |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const d of comparison.harnessDeltas) {
    const tokDelta = d.totalTokensDeltaPct !== null
      ? `${signed(d.totalTokensDelta)} (${signedPct(d.totalTokensDeltaPct)})`
      : signed(d.totalTokensDelta);
    lines.push(
      `| ${d.harness} | ${d.model} | ${signedPct(d.passRateDelta)} | ${signed(d.avgModelCallsDelta)} | ${signed(d.avgToolCallsDelta)}`
      + ` | ${tokDelta} | ${signedPct(d.cacheHitRateDelta)} | ${signed(d.toolErrorsDelta)} | ${signed(d.redundantReadsDelta)}`
      + ` | ${signed(d.loopGuardBlocksDelta)} | ${signed(d.avgWallClockMsDelta, ' ms')} |`,
    );
  }
  lines.push('');

  lines.push('## 2. Task Transitions');
  lines.push('');
  lines.push('| Task | Dimension | Transition | Calls Δ | Tools Δ | Tokens Δ | Errors Δ | Rereads Δ | Latency Δ |');
  lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const t of comparison.taskTransitions) {
    lines.push(
      `| ${t.taskId} | ${t.dimension} | ${t.transition} | ${signed(t.modelCallsDelta)} | ${signed(t.toolCallsDelta)}`
      + ` | ${signed(t.tokensDelta)} | ${signed(t.toolErrorsDelta)} | ${signed(t.redundantReadsDelta)} | ${signed(t.wallClockMsDelta, ' ms')} |`,
    );
  }
  return lines.join('\n');
}
