import type { EvalReport } from '../contracts';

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
  lines.push('| Harness | Model | Pass | Avg Calls | Avg Tools | Input / Output Tokens | Cache Read | Redundant Reads (Post-Cmd) | Tool Errors | Shell Fallbacks | Avg Latency |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const agg of report.aggregates) {
    const cacheStr = agg.totalCacheReadTokens === null ? 'N/A' : String(agg.totalCacheReadTokens);
    const callsStr = agg.avgModelCalls === 0 && agg.avgToolCalls > 0 ? 'N/A' : String(agg.avgModelCalls);
    lines.push(
      `| ${agg.harness} | ${agg.model} | ${agg.passedRuns}/${agg.totalRuns} (${pct(agg.passRate)}) | ${callsStr} | ${agg.avgToolCalls}`
      + ` | ${agg.totalInputTokens} / ${agg.totalOutputTokens} | ${cacheStr}`
      + ` | ${agg.totalRedundantReads} (${agg.totalPostCommandRereads}) | ${agg.totalToolErrors} | ${agg.totalShellFallbacks} | ${agg.avgWallClockMs} ms |`,
    );
  }
  lines.push('');

  // 2. Task Matrix
  lines.push('## 2. Task-by-Task Results');
  lines.push('');
  lines.push('| Task | Dimension | Harness | Status | Calls | Tools | Errors | Rereads | Shell Fallback | Tokens (In/Out) | Time |');
  lines.push('| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const rec of report.records) {
    const harnessLabel = rec.run.adapterVariant ? `${rec.run.harness}:${rec.run.adapterVariant}` : rec.run.harness;
    const badge = rec.verification.passed ? 'PASS' : `FAIL (${rec.run.status})`;
    const callsStr = rec.run.modelCalls === 0 && rec.friction.totalToolCalls > 0 ? 'N/A' : String(rec.run.modelCalls);
    const tokStr = `${rec.run.usage.inputTokens ?? '-'} / ${rec.run.usage.outputTokens ?? '-'}`;
    lines.push(
      `| ${rec.taskId} | ${rec.dimension} | ${harnessLabel} | ${badge} | ${callsStr} | ${rec.friction.totalToolCalls}`
      + ` | ${rec.friction.toolErrors} | ${rec.friction.redundantReads} | ${rec.friction.shellFallbacks.length} | ${tokStr} | ${rec.run.wallClockMs} ms |`,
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
