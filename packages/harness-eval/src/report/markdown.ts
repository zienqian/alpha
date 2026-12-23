import type { EvalReport } from '../contracts';
import { computeRecordCacheHitRate } from './diagnose';

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

export function renderMarkdownReport(report: EvalReport): string {
  const lines: string[] = [];
  lines.push('# AlphaCode Harness Eval & Evolution Report');
  lines.push('');
  lines.push(`Generated at: ${report.generatedAt} | Total runs: ${report.records.length}`);
  lines.push('');

  // 1. Scorecard
  lines.push('## 1. Harness Scorecard');
  lines.push('');
  lines.push('| Harness | Model | Pass | Avg Calls | Avg Tools | Input / Output Tokens | Cache Read (Hit%) | Retries | Avg TTFT | Micro-Prune (Saved / Cmp) | Redundant Reads (Post-Cmd) | Tool Errors | Loop/Repeat-Fail | Shell Fallbacks | Avg Latency |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const agg of report.aggregates) {
    const cacheStr = agg.totalCacheReadTokens === null
      ? 'N/A'
      : `${agg.totalCacheReadTokens}${agg.avgCacheHitRate !== null ? ` (${pct(agg.avgCacheHitRate)})` : ''}`;
    const callsStr = agg.avgModelCalls === 0 && agg.avgToolCalls > 0 ? 'N/A' : String(agg.avgModelCalls);
    const ttftStr = agg.avgFirstTextMs === null ? '-' : `${agg.avgFirstTextMs} ms`;
    const loopStr = `${agg.totalLoopGuardBlocks}/${agg.totalRepeatedFailingCalls}`;
    const pruneStr = `${agg.totalMicrocompactEvents ?? 0} (-${agg.totalMicroPruneTokensSaved ?? 0}t / ${agg.totalLlmCompactions ?? 0} cmp)`;
    lines.push(
      `| ${agg.harness} | ${agg.model} | ${agg.passedRuns}/${agg.totalRuns} (${pct(agg.passRate)}) | ${callsStr} | ${agg.avgToolCalls}`
      + ` | ${agg.totalInputTokens} / ${agg.totalOutputTokens} | ${cacheStr} | ${agg.totalRetries} | ${ttftStr} | ${pruneStr}`
      + ` | ${agg.totalRedundantReads} (${agg.totalPostCommandRereads}) | ${agg.totalToolErrors} | ${loopStr} | ${agg.totalShellFallbacks} | ${agg.avgWallClockMs} ms |`,
    );
  }
  lines.push('');

  // 2. Task Matrix
  lines.push('## 2. Task-by-Task Results');
  lines.push('');
  lines.push('| Task | Dimension | Harness | Status | Calls | Tools | Errors | Loop | Rereads | Shell Fallback | Tokens (In/Out) | Cache% | Retries/TTFT | Time |');
  lines.push('| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const rec of report.records) {
    const harnessLabel = rec.run.adapterVariant ? `${rec.run.harness}:${rec.run.adapterVariant}` : rec.run.harness;
    const badge = rec.verification.passed ? 'PASS' : `FAIL (${rec.run.status})`;
    const callsStr = rec.run.modelCalls === 0 && rec.friction.totalToolCalls > 0 ? 'N/A' : String(rec.run.modelCalls);
    const tokStr = `${rec.run.usage.inputTokens ?? '-'} / ${rec.run.usage.outputTokens ?? '-'}`;
    const cacheHit = computeRecordCacheHitRate(rec);
    const cacheStr = cacheHit === null ? '-' : pct(cacheHit);
    const retryCount = rec.run.telemetry?.retryCount ?? 0;
    const ttft = rec.run.telemetry?.avgFirstTextMs;
    const retryTtftStr = ttft !== undefined && ttft !== null ? `${retryCount}/${ttft}ms` : String(retryCount);
    const loopCount = `${rec.friction.loopGuardBlocks ?? 0}/${rec.friction.repeatedFailingCalls ?? 0}`;
    lines.push(
      `| ${rec.taskId} | ${rec.dimension} | ${harnessLabel} | ${badge} | ${callsStr} | ${rec.friction.totalToolCalls}`
      + ` | ${rec.friction.toolErrors} | ${loopCount} | ${rec.friction.redundantReads} | ${rec.friction.shellFallbacks.length} | ${tokStr} | ${cacheStr} | ${retryTtftStr} | ${rec.run.wallClockMs} ms |`,
    );
  }
  lines.push('');

  // 3. Evolution Findings & Guidance
  lines.push('## 3. Harness 进化诊断与改造建议');
  lines.push('');
  if (report.findings.length === 0) {
    lines.push('本次运行未触发自动摩擦/退化告警。');
  } else {
    for (const finding of report.findings) {
      lines.push(`### [${finding.severity}] ${finding.title} (\`${finding.id}\`)`);
      lines.push('');
      lines.push(`- **维度**: \`${finding.category}\``);
      lines.push(`- **证据**:`);
      for (const item of finding.evidence) {
        lines.push(`  - ${item}`);
      }
      lines.push(`- **对应源码**: ${finding.suspectedCodeLocations.map(p => `\`${p}\``).join(', ')}`);
      lines.push(`- **改造建议**: ${finding.recommendation}`);
      lines.push('');
    }
  }

  return lines.join('\n');
}
