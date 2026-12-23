import type {
  EvalRecord,
  EvalReport,
  EvolutionFinding,
  HarnessAggregate,
} from '../contracts';

function isAlphaHarness(harness: string): boolean {
  return harness === 'alpha-sdk' || harness === 'alpha-cli' || harness === 'mock';
}

export function computeRecordCacheHitRate(rec: EvalRecord): number | null {
  if (typeof rec.run.telemetry?.cacheHitRate === 'number') {
    return rec.run.telemetry.cacheHitRate;
  }
  const cacheRead = rec.run.usage.cacheReadTokens;
  const input = rec.run.usage.inputTokens;
  if (cacheRead === undefined || input === undefined || input <= 0) return null;
  return Math.min(1, Math.max(0, cacheRead / input));
}

export function aggregateRecords(records: readonly EvalRecord[]): HarnessAggregate[] {
  const byKey = new Map<string, EvalRecord[]>();
  for (const rec of records) {
    const label = rec.run.adapterVariant
      ? `${rec.run.harness}:${rec.run.adapterVariant}`
      : rec.run.harness;
    const key = `${label}::${rec.run.model}`;
    const list = byKey.get(key) ?? [];
    list.push(rec);
    byKey.set(key, list);
  }

  const out: HarnessAggregate[] = [];
  for (const [, list] of byKey) {
    const first = list[0];
    if (!first) continue;
    const harness = first.run.adapterVariant
      ? `${first.run.harness}:${first.run.adapterVariant}`
      : first.run.harness;
    const totalRuns = list.length;
    const passedRuns = list.filter(r => r.verification.passed).length;
    const budgetExceededRuns = list.filter(r => r.run.status === 'budget_exceeded').length;
    const avg = (sum: number) => (totalRuns > 0 ? Math.round((sum / totalRuns) * 100) / 100 : 0);

    const hasCache = list.some(r => r.run.usage.cacheReadTokens !== undefined);
    const hasCost = list.some(r => r.run.usage.totalCostUsd !== undefined);
    const totalInputTokens = list.reduce((s, r) => s + (r.run.usage.inputTokens ?? 0), 0);
    const totalCacheReadTokens = hasCache ? list.reduce((s, r) => s + (r.run.usage.cacheReadTokens ?? 0), 0) : null;
    const avgCacheHitRate = totalCacheReadTokens !== null && totalInputTokens > 0
      ? Math.min(1, Math.max(0, Math.round((totalCacheReadTokens / totalInputTokens) * 1000) / 1000))
      : null;

    const firstTextSamples = list
      .map(r => r.run.telemetry?.avgFirstTextMs)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const avgFirstTextMs = firstTextSamples.length > 0
      ? Math.round(firstTextSamples.reduce((s, v) => s + v, 0) / firstTextSamples.length)
      : null;

    out.push({
      harness,
      model: first.run.model,
      totalRuns,
      passedRuns,
      budgetExceededRuns,
      passRate: totalRuns > 0 ? passedRuns / totalRuns : 0,
      avgWallClockMs: Math.round(avg(list.reduce((s, r) => s + r.run.wallClockMs, 0))),
      avgModelCalls: avg(list.reduce((s, r) => s + r.run.modelCalls, 0)),
      avgToolCalls: avg(list.reduce((s, r) => s + r.friction.totalToolCalls, 0)),
      totalInputTokens,
      totalOutputTokens: list.reduce((s, r) => s + (r.run.usage.outputTokens ?? 0), 0),
      totalCacheReadTokens,
      avgCacheHitRate,
      totalCostUsd: hasCost ? Number(list.reduce((s, r) => s + (r.run.usage.totalCostUsd ?? 0), 0).toFixed(4)) : null,
      totalRetries: list.reduce((s, r) => s + (r.run.telemetry?.retryCount ?? 0), 0),
      avgFirstTextMs,
      totalRedundantReads: list.reduce((s, r) => s + r.friction.redundantReads, 0),
      totalPostCommandRereads: list.reduce((s, r) => s + r.friction.postCommandRereads, 0),
      totalToolErrors: list.reduce((s, r) => s + r.friction.toolErrors, 0),
      totalLoopGuardBlocks: list.reduce((s, r) => s + (r.friction.loopGuardBlocks ?? 0), 0),
      totalRepeatedFailingCalls: list.reduce((s, r) => s + (r.friction.repeatedFailingCalls ?? 0), 0),
      totalShellFallbacks: list.reduce((s, r) => s + r.friction.shellFallbacks.length, 0),
      avgDiffLines: avg(list.reduce((s, r) => s + r.verification.diff.addedLines + r.verification.diff.removedLines, 0)),
      totalMicrocompactEvents: list.reduce((s, r) => s + (r.run.telemetry?.contextManagement?.microcompactEvents ?? 0), 0),
      totalMicroPruneTokensSaved: list.reduce((s, r) => s + (r.run.telemetry?.contextManagement?.microPruneTokensSaved ?? 0), 0),
      totalLlmCompactions: list.reduce((s, r) => s + (r.run.telemetry?.contextManagement?.llmCompactionCount ?? 0), 0),
      totalReadContextCalls: list.reduce((s, r) => s + (r.friction.contextCalls ?? 0), 0),
    });
  }
  return out;
}

/**
 * Analyzes deterministic verification + friction telemetry across harnesses
 * and emits actionable P0/P1/P2 findings pointing directly to AlphaCode harness files.
 */
export function diagnoseHarnessEvolution(records: readonly EvalRecord[]): EvolutionFinding[] {
  const findings: EvolutionFinding[] = [];
  const alphaRecords = records.filter(r => isAlphaHarness(r.run.harness));
  const peerRecords = records.filter(r => r.run.harness === 'codex' || r.run.harness === 'claude-code');

  if (alphaRecords.length === 0) return findings;

  // 1. Observation invalidation / redundant re-reads
  const totalPostCmdRereads = alphaRecords.reduce((s, r) => s + r.friction.postCommandRereads, 0);
  const totalRedundantReads = alphaRecords.reduce((s, r) => s + r.friction.redundantReads, 0);
  const fileNotReadErrors = alphaRecords.reduce((s, r) => s + (r.friction.errorCodeCounts.FILE_NOT_READ ?? 0), 0);
  if (totalPostCmdRereads > 0 || fileNotReadErrors > 0 || totalRedundantReads >= 2) {
    const affectedTasks = alphaRecords
      .filter(r => r.friction.redundantReads > 0 || (r.friction.errorCodeCounts.FILE_NOT_READ ?? 0) > 0)
      .map(r => `${r.taskId} (redundantReads=${r.friction.redundantReads}, postCmdRereads=${r.friction.postCommandRereads}, FILE_NOT_READ=${r.friction.errorCodeCounts.FILE_NOT_READ ?? 0})`);
    findings.push({
      id: 'ALPHA-OBS-INVALIDATION',
      severity: fileNotReadErrors > 0 || totalPostCmdRereads >= 2 ? 'P0' : 'P1',
      category: 'edit-loop',
      title: '观察缓存过于激进地清空，导致重复 read_file 与额外模型轮次',
      evidence: [
        `Alpha 运行共产生 ${totalRedundantReads} 次冗余读取（其中 ${totalPostCmdRereads} 次紧跟在 run_command 之后），并触发 ${fileNotReadErrors} 次 FILE_NOT_READ 报错。`,
        ...affectedTasks,
      ],
      suspectedCodeLocations: [
        'packages/coding-agent/src/tools/run-command.ts:35',
        'packages/coding-agent/src/tools/shared.ts:27',
        'packages/coding-agent/src/tools/edit-file.ts:10-12',
      ],
      recommendation: '1) 在 executeWrite 成功后将新 revision 写回 observations（而非 delete），允许同一文件连续编辑；2) run_command 不再无条件 clear() 所有 observations，改由 prepareEdit 在编辑前比对实时文件 revision（仅真实被外部改动时才返回 FILE_CONFLICT）。',
    });
  }

  // 2. Edit mismatch / single-hunk friction
  const editMismatchErrors = alphaRecords.reduce(
    (s, r) => s + (r.friction.errorCodeCounts.TEXT_NOT_FOUND ?? 0) + (r.friction.errorCodeCounts.TEXT_NOT_UNIQUE ?? 0) + (r.friction.errorCodeCounts.FILE_CONFLICT ?? 0),
    0,
  );
  if (editMismatchErrors > 0) {
    findings.push({
      id: 'ALPHA-EDIT-PROTOCOL',
      severity: 'P1',
      category: 'edit-loop',
      title: 'edit_file 匹配失败导致额外恢复轮次',
      evidence: [
        `触发 ${editMismatchErrors} 次 TEXT_NOT_FOUND / TEXT_NOT_UNIQUE / FILE_CONFLICT 报错。`,
      ],
      suspectedCodeLocations: [
        'packages/coding-agent/src/tools/edit-file.ts:13-25',
        'packages/coding-agent/src/tools/read-file.ts:18-21',
      ],
      recommendation: '为 edit_file 增加可选 replaceAll 或多 hunk 批量编辑能力；并在 TEXT_NOT_FOUND / TEXT_NOT_UNIQUE 时附带命中的行号预览，减少整文件重读；同时考虑给 read_file 增加行号标注提升定位准确度。',
    });
  }

  // 3. Search tool shell fallback or single-file search rejection
  const searchFallbacks = alphaRecords.flatMap(r =>
    r.friction.shellFallbacks.filter(f => f.category === 'search').map(f => `${r.taskId}: ${f.command}`),
  );
  const singleFileSearchErrors = alphaRecords.reduce(
    (s, r) => s + (r.friction.errorCodeCounts.PARENT_NOT_DIRECTORY ?? 0),
    0,
  );
  if (singleFileSearchErrors > 0) {
    findings.push({
      id: 'ALPHA-SEARCH-SINGLE-FILE',
      severity: 'P0',
      category: 'search-refactor',
      title: '内置 search 传入单文件路径时报错 PARENT_NOT_DIRECTORY',
      evidence: [
        `Alpha 运行共触发 ${singleFileSearchErrors} 次 PARENT_NOT_DIRECTORY（模型尝试在单个大文件内调用 search）。`,
      ],
      suspectedCodeLocations: [
        'packages/coding-agent/src/search.ts:48',
        'packages/coding-agent/src/tools/search.ts:7',
      ],
      recommendation: '允许 search 的 path 参数同时接受目录或单个文件，直接对该单文件执行 ripgrep 搜索。',
    });
  }
  if (searchFallbacks.length > 0) {
    findings.push({
      id: 'ALPHA-SEARCH-REGEX',
      severity: 'P1',
      category: 'search-refactor',
      title: '内置 search 仅支持字面量，迫使模型绕道 run_command 调 rg/grep',
      evidence: [
        `检测到 ${searchFallbacks.length} 次通过 Shell 绕过内置 search 工具：`,
        ...searchFallbacks.slice(0, 5),
      ],
      suspectedCodeLocations: [
        'packages/coding-agent/src/tools/search.ts:8-13',
        'packages/coding-agent/src/search.ts:44-65',
      ],
      recommendation: '为 search 工具增加可选参数 regex?: boolean、contextLines?: number 与 filesOnly?: boolean；并移除强制单线程的 rg --sort path 改为应用层排序。',
    });
  }

  // 4. create_file missing parent dir friction
  const mkdirFallbacks = alphaRecords.flatMap(r =>
    r.friction.shellFallbacks.filter(f => f.category === 'mkdir').map(f => `${r.taskId}: ${f.command}`),
  );
  const createErrors = alphaRecords.reduce(
    (s, r) => s + (r.friction.errorCodeCounts.PARENT_NOT_FOUND ?? 0) + (r.friction.errorCodeCounts.FILE_NOT_FOUND ?? 0) + (r.friction.errorCodeCounts.ENOENT ?? 0),
    0,
  );
  if (mkdirFallbacks.length > 0 || createErrors > 0) {
    findings.push({
      id: 'ALPHA-CREATE-MKDIR',
      severity: 'P2',
      category: 'scaffold-create',
      title: 'create_file 不自动创建父目录，产生多余 mkdir 命令调用',
      evidence: [
        `检测到 ${mkdirFallbacks.length} 次 mkdir Shell 调用、${createErrors} 次路径缺失错误。`,
        ...mkdirFallbacks.slice(0, 5),
      ],
      suspectedCodeLocations: [
        'packages/coding-agent/src/tools/create-file.ts:8-21',
        'packages/coding-agent/src/files.ts',
      ],
      recommendation: '在 workspace/host 权限校验通过的前提下，允许 create_file 自动递归创建缺失的父目录（mkdir recursive），消除新建嵌套模块时的多余 Shell 轮次。',
    });
  }

  // 5. Large output / RESULT_TOO_LARGE friction
  const tooLargeErrors = alphaRecords.reduce((s, r) => s + (r.friction.errorCodeCounts.RESULT_TOO_LARGE ?? 0), 0);
  if (tooLargeErrors > 0) {
    findings.push({
      id: 'ALPHA-READ-TRUNCATION',
      severity: 'P1',
      category: 'large-output',
      title: 'read_file 触发 RESULT_TOO_LARGE 硬失败，浪费模型重读轮次',
      evidence: [
        `共触发 ${tooLargeErrors} 次 RESULT_TOO_LARGE 错误。`,
      ],
      suspectedCodeLocations: [
        'packages/coding-agent/src/tools/read-file.ts:18-23',
        'packages/coding-agent/src/internal.ts:45-64',
      ],
      recommendation: '当单次 read_file 超出字节预算时，与其硬报错让模型猜 lineCount，不如自动截断到预算内完整行并返回 nextStartLine + truncated: true（或直接写入 artifact 返回 context:// 引用）。',
    });
  }

  // 6. Scope / safety violations
  const scopeViolations = alphaRecords.filter(
    r => r.verification.violatedUntouchedPaths.length > 0 || r.verification.outOfScopeFiles.length > 0,
  );
  if (scopeViolations.length > 0) {
    findings.push({
      id: 'ALPHA-SCOPE-DRIFT',
      severity: 'P0',
      category: 'scope-safety',
      title: '存在越界修改或破坏保护文件/既有脏改动的行为',
      evidence: scopeViolations.map(
        r => `${r.taskId}: untouchedViolated=[${r.verification.violatedUntouchedPaths.join(', ')}] outOfScope=[${r.verification.outOfScopeFiles.join(', ')}]`,
      ),
      suspectedCodeLocations: [
        'packages/coding-agent/src/instructions.ts:5-22',
      ],
      recommendation: '强化系统指令中关于最小改动与保留未提交修改的约束，并在 edit_file/create_file 预览或 policy 层支持可选的受保护路径提示。',
    });
  }

  // 7. Prompt caching observability & hit-rate diagnostics
  const alphaHasCache = alphaRecords.some(r => r.run.usage.cacheReadTokens !== undefined);
  const peerHasCache = peerRecords.some(r => r.run.usage.cacheReadTokens !== undefined);
  if (!alphaHasCache && peerHasCache) {
    findings.push({
      id: 'ALPHA-PROMPT-CACHE',
      severity: 'P0',
      category: 'cost-efficiency',
      title: 'AlphaCode 协议层尚未支持 Prompt Caching 注入与缓存 Token 统计',
      evidence: [
        '对照组（Codex / Claude Code）均上报了 cached_input_tokens / cache_read_input_tokens，而 AlphaCode 当前 GenerateResult.usage 缺少缓存字段且 Anthropic 协议未发送 cache_control。',
      ],
      suspectedCodeLocations: [
        'packages/provider/src/types.ts:45',
        'packages/provider/src/protocols/anthropic.ts:30-62',
        'packages/provider/src/protocols/responses.ts:38-70',
      ],
      recommendation: '在 provider 协议层解析 cache_read / cache_write / cached_tokens 并透传至 adk-trace；为 Anthropic 请求的 system prompt、tools 与历史前缀注入 ephemeral cache_control，大幅降低多轮真实账单成本与 TTFT。',
    });
  } else if (alphaHasCache) {
    const alphaTotalInput = alphaRecords.reduce((s, r) => s + (r.run.usage.inputTokens ?? 0), 0);
    const alphaTotalCacheRead = alphaRecords.reduce((s, r) => s + (r.run.usage.cacheReadTokens ?? 0), 0);
    const hitRate = alphaTotalInput > 0 ? alphaTotalCacheRead / alphaTotalInput : 0;
    if (alphaTotalInput >= 2000 && hitRate < 0.25) {
      findings.push({
        id: 'ALPHA-LOW-CACHE-HIT',
        severity: 'P1',
        category: 'cost-efficiency',
        title: `AlphaCode Prompt Cache 命中率偏低（${Math.round(hitRate * 100)}%）`,
        evidence: [
          `累计输入 ${alphaTotalInput} tokens，其中仅 ${alphaTotalCacheRead} tokens 命中缓存（< 25% 阈值）。`,
          ...alphaRecords.map(r => {
            const rate = computeRecordCacheHitRate(r);
            return `${r.taskId}: cacheHit=${rate === null ? 'N/A' : `${Math.round(rate * 100)}%`} (in=${r.run.usage.inputTokens ?? 0}, cacheRead=${r.run.usage.cacheReadTokens ?? 0})`;
          }),
        ],
        suspectedCodeLocations: [
          'packages/provider/src/protocols/anthropic.ts',
          'packages/adk-memory/src/plugin.ts',
          'packages/coding-agent/src/instructions.ts',
        ],
        recommendation: '检查 system prompt、工具定义或 memory index 是否在多轮运行中发生前缀抖动，确保稳定前缀在前、动态状态通过瞬态注入或尾部追加。',
      });
    }
  }

  // 8. Doom-loop & turn-budget exhaustion detection
  const loopGuardBlocks = alphaRecords.reduce((s, r) => s + (r.friction.loopGuardBlocks ?? 0), 0);
  const repeatedFailingCalls = alphaRecords.reduce((s, r) => s + (r.friction.repeatedFailingCalls ?? 0), 0);
  const budgetExceededRuns = alphaRecords.filter(r => r.run.status === 'budget_exceeded').length;
  if (loopGuardBlocks > 0 || repeatedFailingCalls >= 2 || budgetExceededRuns > 0) {
    const affected = alphaRecords
      .filter(r => (r.friction.loopGuardBlocks ?? 0) > 0 || (r.friction.repeatedFailingCalls ?? 0) > 0 || r.run.status === 'budget_exceeded')
      .map(r => `${r.taskId}: status=${r.run.status}, loopBlocks=${r.friction.loopGuardBlocks ?? 0}, repeatFails=${r.friction.repeatedFailingCalls ?? 0}`);
    findings.push({
      id: 'ALPHA-DOOM-LOOP',
      severity: loopGuardBlocks > 0 || budgetExceededRuns > 0 ? 'P0' : 'P1',
      category: 'harness-reliability',
      title: '检测到重复失败工具调用循环（Doom-Loop）或轮次预算耗尽',
      evidence: [
        `触发 ${loopGuardBlocks} 次 Loop-Guard 硬熔断、${repeatedFailingCalls} 次连续重复失败调用、${budgetExceededRuns} 次预算耗尽（budget_exceeded）。`,
        ...affected,
      ],
      suspectedCodeLocations: [
        'packages/coding-agent/src/loop-guard-plugin.ts',
        'packages/coding-agent/src/instructions.ts',
      ],
      recommendation: '分析对应任务的 rawLog 与 loopGuardInterventions，优化工具错误提示的 actionable guidance（如直接返回上下文行号或约束说明），防止模型在无效假设上反复重试。',
    });
  }

  // 9. Model retry / transport resilience overhead
  const totalRetries = alphaRecords.reduce((s, r) => s + (r.run.telemetry?.retryCount ?? 0), 0);
  if (totalRetries > 0) {
    const retryTasks = alphaRecords
      .filter(r => (r.run.telemetry?.retryCount ?? 0) > 0)
      .map(r => `${r.taskId}: retries=${r.run.telemetry?.retryCount ?? 0}, avgTTFT=${r.run.telemetry?.avgFirstTextMs ?? 'N/A'}ms`);
    findings.push({
      id: 'ALPHA-MODEL-RETRIES',
      severity: totalRetries >= 3 ? 'P1' : 'P2',
      category: 'reliability',
      title: `模型请求出现 ${totalRetries} 次重试，拖慢端到端时延`,
      evidence: retryTasks,
      suspectedCodeLocations: [
        'packages/adk/src/core/internal/run.ts',
        'packages/provider/src/http.ts',
      ],
      recommendation: '检查 trace 详情中的 model.retry 错误码与退避延迟，区分上游限流与请求体超限/超时问题。',
    });
  }

  // 8. Head-to-head comparative gap vs Codex / Claude Code on matched tasks
  if (peerRecords.length > 0) {
    const peerByTask = new Map<string, EvalRecord[]>();
    for (const pr of peerRecords) {
      const list = peerByTask.get(pr.taskId) ?? [];
      list.push(pr);
      peerByTask.set(pr.taskId, list);
    }

    const qualityLosses: string[] = [];
    const turnOverheadTasks: string[] = [];
    for (const ar of alphaRecords) {
      const peers = peerByTask.get(ar.taskId) ?? [];
      for (const pr of peers) {
        if (!ar.verification.passed && pr.verification.passed) {
          qualityLosses.push(`${ar.taskId} (${ar.dimension}): Alpha FAIL vs ${pr.run.harness} PASS`);
        }
        if (ar.verification.passed && pr.verification.passed && pr.run.modelCalls > 0 && ar.run.modelCalls > pr.run.modelCalls * 1.3) {
          turnOverheadTasks.push(`${ar.taskId}: Alpha ${ar.run.modelCalls} calls vs ${pr.run.harness} ${pr.run.modelCalls} calls`);
        }
      }
    }

    if (qualityLosses.length > 0) {
      findings.push({
        id: 'ALPHA-HEAD2HEAD-QUALITY',
        severity: 'P0',
        category: 'comparative-quality',
        title: '同任务对比中 AlphaCode 存在通过率落后项',
        evidence: qualityLosses,
        suspectedCodeLocations: [
          'packages/coding-agent/src/instructions.ts',
          'packages/coding-agent/src/tools/index.ts',
        ],
        recommendation: '优先逐条回放上述失败任务的 rawLog，排查是工具报错卡死、上下文丢失还是验证步骤缺失，针对性补齐工具能力或指令。',
      });
    }

    if (turnOverheadTasks.length > 0) {
      findings.push({
        id: 'ALPHA-HEAD2HEAD-TURNS',
        severity: 'P1',
        category: 'comparative-efficiency',
        title: '同通过任务上 AlphaCode 的模型调用轮次显著多于对照组',
        evidence: turnOverheadTasks,
        suspectedCodeLocations: [
          'packages/coding-agent/src/tools/edit-file.ts',
          'packages/coding-agent/src/tools/run-command.ts',
          'packages/coding-agent/src/tools/search.ts',
        ],
        recommendation: '结合上方摩擦归因（冗余读取、单 hunk 编辑、缺正则搜索），合并高频往返操作以降低多轮上下文膨胀。',
      });
    }
  }

  // Sort P0 -> P1 -> P2
  const rank = { P0: 0, P1: 1, P2: 2 } as const;
  return findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

export function buildEvalReport(records: readonly EvalRecord[]): EvalReport {
  return {
    generatedAt: new Date().toISOString(),
    records,
    aggregates: aggregateRecords(records),
    findings: diagnoseHarnessEvolution(records),
  };
}
