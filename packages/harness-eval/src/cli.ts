import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseCodingToolSelectionSpec, type CodingToolPluginShortName } from '@alpha/coding-agent';
import type { BudgetLimits, HarnessAdapter, TaskTier } from './contracts';
import { createAlphaCliAdapter } from './adapters/alpha-cli';
import { createAlphaSdkAdapter, type AlphaProviderAdapterKind, type AlphaToolsPreset } from './adapters/alpha-sdk';
import { createClaudeCliAdapter } from './adapters/claude-cli';
import { createCodexCliAdapter } from './adapters/codex-cli';
import { createAlphaMockAdapter } from './adapters/mock';
import { createDiskCache } from './budget';
import { compareEvalReports, renderComparisonMarkdown, type ComparableReportInput } from './report/compare';
import { buildEvalReport } from './report/diagnose';
import { renderMarkdownReport } from './report/markdown';
import { runEvalSuite } from './runner';
import { EVAL_TASKS, selectTasks } from './tasks/suite';
import { SWEBENCH_POOL, type SweBenchCategory } from './swebench/pool';
import { sampleSweBenchPool } from './swebench/sampler';
import { loadSweBenchInstances } from './swebench/loader';
import { runSweBenchSuite } from './swebench/runner';

interface ParsedOptions {
  command: 'list' | 'doctor' | 'run' | 'mock-demo' | 'swebench' | 'compare' | 'help';
  subcommand?: string;
  tier: TaskTier | 'all';
  tasks: string[];
  harnesses: string[];
  model: string;
  alphaModel?: string;
  alphaAdapter: AlphaProviderAdapterKind;
  alphaBaseURL?: string;
  alphaApiKeyEnv?: string;
  alphaNoAuth: boolean;
  alphaContextWindow?: number;
  alphaMicroPruneTrigger?: number;
  alphaMicroPruneTarget?: number;
  alphaKeepRecent?: number;
  alphaReadContext: boolean;
  plugins: string[];
  codexKeepConfig: boolean;
  codexCleanMcp: boolean;
  concurrency: number;
  reasoningEffort?: string;
  execute: boolean;
  useCache: boolean;
  trials: number;
  sampleCount: number;
  seed?: number;
  stratified: boolean;
  categories: SweBenchCategory[];
  ids: string[];
  datasetFile?: string;
  maxTasks?: number;
  maxTokens?: number;
  maxUsd?: number;
  timeoutMs: number;
  outDir: string;
  compareFiles: string[];
  compareHarness?: string;
  failOnRegression: boolean;
  maxPassRateDrop?: number;
  maxTokenRegressionPct?: number;
  allowNewP0: boolean;
  outMd?: string;
  json: boolean;
}

function parseArgs(argv: readonly string[]): ParsedOptions {
  const opts: ParsedOptions = {
    command: 'help',
    tier: 'L1',
    tasks: [],
    harnesses: ['alpha-sdk', 'codex'],
    model: 'gpt-5.3-codex',
    alphaAdapter: 'openai-responses',
    alphaNoAuth: false,
    alphaReadContext: false,
    plugins: [],
    codexKeepConfig: false,
    codexCleanMcp: false,
    concurrency: 1,
    execute: false,
    useCache: true,
    trials: 1,
    sampleCount: 5,
    stratified: true,
    categories: [],
    ids: [],
    timeoutMs: 120_000,
    outDir: resolve(process.cwd(), '.eval-results'),
    compareFiles: [],
    failOnRegression: false,
    allowNewP0: false,
    json: false,
  };

  let idx = 0;
  const first = argv[0];
  if (
    first === 'list'
    || first === 'doctor'
    || first === 'run'
    || first === 'mock-demo'
    || first === 'swebench'
    || first === 'compare'
    || first === 'help'
  ) {
    opts.command = first;
    idx = 1;
    if (first === 'swebench' && argv[1] && !argv[1].startsWith('-')) {
      opts.subcommand = argv[1];
      idx = 2;
    }
  }

  for (; idx < argv.length; idx++) {
    const arg = argv[idx];
    if (!arg) continue;
    const next = () => argv[++idx] ?? '';
    if (arg === '--tier') opts.tier = next() as TaskTier | 'all';
    else if (arg === '--tasks') opts.tasks = next().split(',').map(s => s.trim()).filter(Boolean);
    else if (arg === '--harnesses') opts.harnesses = next().split(',').map(s => s.trim()).filter(Boolean);
    else if (arg === '--harness') opts.compareHarness = next();
    else if (arg === '--model' || arg === '-m') opts.model = next();
    else if (arg === '--alpha-model') opts.alphaModel = next();
    else if (arg === '--alpha-adapter') opts.alphaAdapter = next() as AlphaProviderAdapterKind;
    else if (arg === '--alpha-base-url') opts.alphaBaseURL = next();
    else if (arg === '--alpha-api-key-env') opts.alphaApiKeyEnv = next();
    else if (arg === '--alpha-no-auth') opts.alphaNoAuth = true;
    else if (arg === '--alpha-context-window') opts.alphaContextWindow = Number(next()) || undefined;
    else if (arg === '--alpha-micro-prune-trigger') opts.alphaMicroPruneTrigger = Number(next()) || undefined;
    else if (arg === '--alpha-micro-prune-target') opts.alphaMicroPruneTarget = Number(next()) || undefined;
    else if (arg === '--alpha-keep-recent') {
      const v = Number(next());
      if (Number.isInteger(v) && v >= 0) opts.alphaKeepRecent = v;
    }
    else if (arg === '--alpha-read-context') opts.alphaReadContext = true;
    else if (arg === '--plugin') {
      const p = next().trim();
      if (p) opts.plugins.push(resolve(process.cwd(), p));
    }
    else if (arg === '--codex-keep-config') opts.codexKeepConfig = true;
    else if (arg === '--codex-clean-mcp') opts.codexCleanMcp = true;
    else if (arg === '--concurrency') opts.concurrency = Math.max(1, Number(next()) || 1);
    else if (arg === '--effort') opts.reasoningEffort = next();
    else if (arg === '--sample' || arg === '--count') opts.sampleCount = Math.max(1, Number(next()) || 5);
    else if (arg === '--seed') opts.seed = Number(next());
    else if (arg === '--no-stratified') opts.stratified = false;
    else if (arg === '--category' || arg === '--categories') opts.categories = next().split(',').map(s => s.trim()).filter(Boolean) as SweBenchCategory[];
    else if (arg === '--ids') opts.ids = next().split(',').map(s => s.trim()).filter(Boolean);
    else if (arg === '--dataset-file') opts.datasetFile = resolve(process.cwd(), next());
    else if (arg === '--execute') opts.execute = true;
    else if (arg === '--dry-run') opts.execute = false;
    else if (arg === '--no-cache') opts.useCache = false;
    else if (arg === '--trials') opts.trials = Math.max(1, Number(next()) || 1);
    else if (arg === '--max-tasks') opts.maxTasks = Number(next()) || undefined;
    else if (arg === '--max-tokens') opts.maxTokens = Number(next()) || undefined;
    else if (arg === '--max-usd') opts.maxUsd = Number(next()) || undefined;
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(next()) || 120_000;
    else if (arg === '--out') opts.outDir = resolve(process.cwd(), next());
    else if (arg === '--fail-on-regression') opts.failOnRegression = true;
    else if (arg === '--max-pass-rate-drop') opts.maxPassRateDrop = Number(next());
    else if (arg === '--max-token-regression') opts.maxTokenRegressionPct = Number(next());
    else if (arg === '--allow-new-p0') opts.allowNewP0 = true;
    else if (arg === '--out-md') opts.outMd = resolve(process.cwd(), next());
    else if (arg === '--json') opts.json = true;
    else if (arg === '-h' || arg === '--help') opts.command = 'help';
    else if (opts.command === 'compare' && !arg.startsWith('-')) opts.compareFiles.push(resolve(process.cwd(), arg));
  }
  return opts;
}

const ALPHA_PRESET_BY_HARNESS: Readonly<Record<string, AlphaToolsPreset>> = Object.freeze({
  'alpha-bash': 'bash-only',
  'alpha-sdk:bash-only': 'bash-only',
  'alpha-bash-edit': 'bash-edit',
  'alpha-sdk:bash-edit': 'bash-edit',
  'alpha-sdk:bash-read': 'bash-read',
  'alpha-sdk:bash-search': 'bash-search',
  'alpha-sdk:bash-read-search': 'bash-read-search',
  'alpha-sdk:core-4': 'core-4',
});

function parseAlphaHarnessSpec(name: string): {
  readonly toolsPreset: AlphaToolsPreset;
  readonly toolPlugins?: readonly CodingToolPluginShortName[];
  readonly microPruneOverride?: false;
  readonly variant?: string;
} | undefined {
  if (name === 'alpha-sdk') return { toolsPreset: 'default' };
  if (name === 'alpha-sdk:micro-prune') return { toolsPreset: 'default', variant: 'micro-prune' };
  if (name === 'alpha-sdk:no-prune') return { toolsPreset: 'default', microPruneOverride: false, variant: 'no-prune' };
  if (Object.hasOwn(ALPHA_PRESET_BY_HARNESS, name)) {
    const preset = ALPHA_PRESET_BY_HARNESS[name]!;
    return { toolsPreset: preset, variant: preset };
  }
  if (name.startsWith('alpha-sdk:tools=')) {
    const raw = name.slice('alpha-sdk:tools='.length);
    const parsed = parseCodingToolSelectionSpec(raw);
    if (!parsed) {
      throw new Error(`Invalid tool plugin specification "${name}". Allowed short names: bash, read, search, edit, subagent, skills (joined by "+").`);
    }
    return { toolsPreset: 'default', toolPlugins: parsed, variant: `tools=${parsed.join('+')}` };
  }
  return undefined;
}

function buildAdapters(opts: ParsedOptions): HarnessAdapter[] {
  const list: HarnessAdapter[] = [];
  const effort = opts.reasoningEffort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | undefined;
  const microPruneConfig = (
    opts.alphaMicroPruneTrigger !== undefined
    || opts.alphaMicroPruneTarget !== undefined
    || opts.alphaKeepRecent !== undefined
  )
    ? {
      enabled: true,
      ...(opts.alphaMicroPruneTrigger !== undefined ? { triggerRatio: opts.alphaMicroPruneTrigger } : {}),
      ...(opts.alphaMicroPruneTarget !== undefined ? { targetRatio: opts.alphaMicroPruneTarget } : {}),
      ...(opts.alphaKeepRecent !== undefined ? { keepRecentToolResults: opts.alphaKeepRecent } : {}),
    }
    : true;

  for (const name of opts.harnesses) {
    const alphaSpec = parseAlphaHarnessSpec(name);
    if (alphaSpec) {
      list.push(createAlphaSdkAdapter({
        modelId: opts.alphaModel ?? opts.model,
        adapter: opts.alphaAdapter,
        baseURL: opts.alphaBaseURL,
        apiKeyEnv: opts.alphaApiKeyEnv,
        noAuth: opts.alphaNoAuth,
        contextWindow: opts.alphaContextWindow,
        microPrune: alphaSpec.microPruneOverride ?? microPruneConfig,
        variant: alphaSpec.variant,
        thinkingLevel: effort,
        toolsPreset: alphaSpec.toolsPreset,
        toolPlugins: alphaSpec.toolPlugins,
        includeReadContext: opts.alphaReadContext,
        ...(opts.plugins.length > 0 ? { ephemeralPluginPaths: opts.plugins } : {}),
      }));
    } else if (name === 'alpha-cli') {
      list.push(createAlphaCliAdapter({
        modelId: opts.alphaModel ?? opts.model,
        reasoningEffort: opts.reasoningEffort,
      }));
    } else if (name === 'codex') {
      list.push(createCodexCliAdapter({
        modelId: opts.model,
        reasoningEffort: opts.reasoningEffort,
        keepUserConfig: opts.codexKeepConfig,
        cleanMcp: opts.codexCleanMcp,
      }));
    } else if (name === 'claude' || name === 'claude-code') {
      list.push(createClaudeCliAdapter({
        modelId: opts.model,
      }));
    } else {
      throw new Error(
        `Unknown harness: ${name}. Expected alpha-sdk, alpha-sdk:bash-only, alpha-sdk:bash-read, alpha-sdk:bash-edit, alpha-sdk:bash-search, alpha-sdk:bash-read-search, alpha-sdk:core-4, alpha-sdk:tools=<a+b>, alpha-sdk:micro-prune, alpha-sdk:no-prune, alpha-cli, codex, or claude-code.`,
      );
    }
  }
  return list;
}

function printHelp(): void {
  console.log([
    'AlphaCode Harness Eval CLI (token-frugal by default)',
    '',
    'Commands:',
    '  list                     List all built-in diagnostic tasks (L1 smoke + L2 friction suite)',
    '  doctor                   Check available harnesses & CLIs (0 tokens)',
    '  mock-demo                Run a 0-token demonstration against the REAL AlphaCode harness',
    '  run                      Plan (dry-run by default) or execute (--execute) a paired eval run',
    '  compare <base> <cand>    Compare two report.json files for pass/token/friction regressions',
    '  swebench pool            List all 20 curated open-source SWE-bench pool instances (4 categories x 5)',
    '  swebench sample          Preview a stratified random sample from the pool (0 tokens, prints --seed)',
    '  swebench run             Plan (dry-run) or execute (--execute) sampled open-source SWE-bench tasks',
    '',
    'Common flags for `run` / `swebench run`:',
    '  --tier <L1|L2|all>              Task tier for built-in suite (default: L1)',
    '  --tasks <id1,id2>               Specific built-in task IDs',
    '  --sample <n>                    Number of SWE-bench cases to draw from pool (default: 5)',
    '  --seed <int>                    Reproducible random seed for SWE-bench sampling',
    '  --category <c1,c2>              Filter SWE-bench pool: python-web,python-core,javascript,typescript',
    '  --ids <id1,id2>                 Run exact SWE-bench instance_ids',
    '  --dataset-file <path.jsonl>     Optional local SWE-bench JSONL file',
    '  --harnesses <a,b>               Harnesses: alpha-sdk,alpha-sdk:bash-only,alpha-sdk:bash-read,alpha-sdk:bash-edit,',
    '                                  alpha-sdk:bash-search,alpha-sdk:bash-read-search,alpha-sdk:core-4,alpha-sdk:tools=bash+edit,',
    '                                  alpha-cli,codex,claude-code (default: alpha-sdk,codex)',
    '  --plugin <path>                 Mount an ephemeral local plugin file/package into alpha-sdk (repeatable)',
    '  --alpha-read-context            Include read_context tool for artifact paging in custom toolsets',
    '  --model <modelId>               Shared model ID for fair comparison',
    '  --alpha-model <modelId>         Optional separate model alias for alpha-sdk (e.g. codex/gpt-6-astra)',
    '  --alpha-adapter <kind>          openai-responses | openai-completions | anthropic-messages',
    '  --alpha-base-url <url>          Optional custom base URL for alpha-sdk',
    '  --alpha-api-key-env <ENV>       Optional API key env var for alpha-sdk',
    '  --alpha-no-auth                 Use unauthenticated local proxy for alpha-sdk',
    '  --codex-keep-config             Keep $CODEX_HOME/config.toml (for local proxies like Magpie)',
    '  --effort <level>                Reasoning effort (e.g. low, medium, high)',
    '  --execute                       Actually call models (omitted = safe 0-token dry-run)',
    '  --max-tasks <n>                 Hard cap on uncached runs',
    '  --max-tokens <n>                Hard cap on total tokens spent in this invocation',
    '  --max-usd <amount>              Hard cap on reported USD cost',
    '  --no-cache                      Ignore cached run records',
    '  --out <dir>                     Output directory (default: .eval-results)',
    '',
    'Flags for `compare <baseline.json> <candidate.json>`:',
    '  --harness <name>                Filter both reports to one harness',
    '  --fail-on-regression            Exit non-zero if the regression gate fails',
    '  --max-pass-rate-drop <ratio>    Allowed pass-rate drop (default: 0)',
    '  --max-token-regression <ratio>  Max allowed relative token increase (e.g. 0.25)',
    '  --allow-new-p0                  Do not fail gate on new P0 findings',
    '  --out-md <file>                 Write Markdown comparison report to a file',
    '  --json                          Print JSON comparison report instead of Markdown',
  ].join('\n'));
}

async function runMockDemo(outDir: string): Promise<void> {
  // Exercises REAL @alpha/coding-agent tools (read_file -> edit_file -> run_command -> edit_file -> run_command)
  // with 0 API tokens, proving zero redundant re-reads and zero FILE_NOT_READ errors after the P0 fix!
  const mockAdapter = createAlphaMockAdapter({
    'L2-01-edit-test-edit-loop': [
      () => ({
        outcome: 'tool_calls',
        text: '',
        finishReason: 'tool_calls',
        usage: { inputTokens: 900, outputTokens: 45, cacheWriteTokens: 700 },
        toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'src/token-bucket.ts' } }],
      }),
      () => ({
        outcome: 'tool_calls',
        text: '',
        finishReason: 'tool_calls',
        usage: { inputTokens: 1350, outputTokens: 95, cacheReadTokens: 700 },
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
        usage: { inputTokens: 1650, outputTokens: 40, cacheReadTokens: 1200 },
        toolCalls: [{ id: 'c3', name: 'run_command', arguments: { command: 'bun test test/step1.test.ts', description: 'Run step1 test' } }],
      }),
      () => ({
        outcome: 'tool_calls',
        text: '',
        finishReason: 'tool_calls',
        usage: { inputTokens: 1900, outputTokens: 90, cacheReadTokens: 1500 },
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
        outcome: 'tool_calls',
        text: '',
        finishReason: 'tool_calls',
        usage: { inputTokens: 2150, outputTokens: 35, cacheReadTokens: 1800 },
        toolCalls: [{ id: 'c5', name: 'run_command', arguments: { command: 'bun test', description: 'Run full test suite' } }],
      }),
      () => ({
        outcome: 'completed',
        text: 'Fixed both refill and take bugs in src/token-bucket.ts; all tests pass.',
        toolCalls: [],
        finishReason: 'stop',
        usage: { inputTokens: 2350, outputTokens: 30, cacheReadTokens: 2050 },
      }),
    ],
  });

  const tasks = selectTasks({ ids: ['L2-01-edit-test-edit-loop'] });
  const res = await runEvalSuite({
    tasks,
    adapters: [mockAdapter],
    budget: { defaultTaskTimeoutMs: 60_000 },
    useCache: false,
    dryRun: false,
    onProgress: line => console.log(line),
  });
  const report = buildEvalReport(res.records);
  const markdown = renderMarkdownReport(report);
  const mdPath = resolve(outDir, 'mock-demo-report.md');
  await mkdir(dirname(mdPath), { recursive: true });
  await writeFile(mdPath, markdown, 'utf8');
  console.log('\n' + markdown);
  console.log(`Saved mock report to ${mdPath}`);
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.command === 'help') {
    printHelp();
    return;
  }

  if (opts.command === 'list') {
    for (const task of EVAL_TASKS) {
      console.log(`[${task.tier}] ${task.id.padEnd(26)} (${task.dimension.padEnd(17)}) - ${task.title}`);
    }
    return;
  }

  if (opts.command === 'doctor') {
    const adapters = [
      createAlphaSdkAdapter({ modelId: opts.model, adapter: opts.alphaAdapter, apiKeyEnv: opts.alphaApiKeyEnv }),
      createAlphaCliAdapter({ modelId: opts.model }),
      createCodexCliAdapter({ modelId: opts.model }),
      createClaudeCliAdapter({ modelId: opts.model }),
    ];
    for (const adapter of adapters) {
      const check = await adapter.checkAvailable();
      console.log(`${adapter.label.padEnd(14)} : ${check.ok ? `READY (${check.version ?? 'ok'})` : `UNAVAILABLE (${check.reason})`}`);
    }
    return;
  }

  if (opts.command === 'mock-demo') {
    await runMockDemo(opts.outDir);
    return;
  }

  if (opts.command === 'compare') {
    const [basePath, candPath] = opts.compareFiles;
    if (!basePath || !candPath) {
      throw new Error('Usage: harness-eval compare <baseline.json> <candidate.json> [--fail-on-regression]');
    }
    const [baseRaw, candRaw] = await Promise.all([readFile(basePath, 'utf8'), readFile(candPath, 'utf8')]);
    const baseline = JSON.parse(baseRaw) as ComparableReportInput;
    const candidate = JSON.parse(candRaw) as ComparableReportInput;
    if (!Array.isArray(baseline?.records) || !Array.isArray(candidate?.records)) {
      throw new Error('Both baseline and candidate JSON files must contain a `records` array.');
    }
    const comparison = compareEvalReports(baseline, candidate, {
      harness: opts.compareHarness,
      ...(opts.maxPassRateDrop !== undefined && Number.isFinite(opts.maxPassRateDrop)
        ? { maxPassRateDrop: opts.maxPassRateDrop }
        : {}),
      ...(opts.maxTokenRegressionPct !== undefined && Number.isFinite(opts.maxTokenRegressionPct)
        ? { maxTokenRegressionPct: opts.maxTokenRegressionPct }
        : {}),
      failOnNewP0Findings: !opts.allowNewP0,
    });
    const markdown = renderComparisonMarkdown(comparison);
    if (opts.outMd) {
      await mkdir(dirname(opts.outMd), { recursive: true });
      await writeFile(opts.outMd, markdown, 'utf8');
    }
    console.log(opts.json ? JSON.stringify(comparison, null, 2) : markdown);
    if (opts.failOnRegression && !comparison.gate.passed) {
      process.exitCode = 1;
    }
    return;
  }

  if (opts.command === 'swebench') {
    const sub = opts.subcommand ?? 'pool';
    if (sub === 'pool') {
      const grouped = new Map<string, typeof SWEBENCH_POOL[number][]>();
      for (const entry of SWEBENCH_POOL) {
        const list = grouped.get(entry.category) ?? [];
        list.push(entry);
        grouped.set(entry.category, list);
      }
      console.log(`SWE-bench Curated Pool (${SWEBENCH_POOL.length} real instances across ${grouped.size} categories):`);
      for (const [cat, list] of grouped) {
        console.log(`\n[${cat}] (${list.length})`);
        for (const item of list) {
          console.log(`  ${item.instanceId.padEnd(32)} | ${item.repo.padEnd(22)} | ${item.difficulty.padEnd(16)} | ${item.summary}`);
        }
      }
      return;
    }

    const sampled = sampleSweBenchPool({
      pool: SWEBENCH_POOL,
      count: opts.sampleCount,
      seed: opts.seed,
      categories: opts.categories.length ? opts.categories : undefined,
      ids: opts.ids.length ? opts.ids : undefined,
      stratified: opts.stratified,
    });

    if (sub === 'sample' || !opts.execute) {
      const adapters = buildAdapters(opts);
      console.log(`SWE-BENCH ${sub === 'sample' ? 'SAMPLE' : 'DRY-RUN PLAN'} (0 tokens spent) | seed=${sampled.seed} | count=${sampled.selected.length}`);
      if (sub !== 'sample') console.log('Pass --execute (and --seed ' + sampled.seed + ' to replay this exact draw) to run.');
      for (const item of sampled.selected) {
        console.log(`  [${item.category.padEnd(11)}] ${item.instanceId.padEnd(32)} | ${item.repo.padEnd(22)} | ${item.dataset}`);
      }
      if (sub !== 'sample') {
        console.log(`Harnesses (${adapters.length}): ${adapters.map(a => `${a.label}(${a.model})`).join(', ')} -> ${sampled.selected.length * adapters.length} total run(s).`);
      }
      return;
    }

    const adapters = buildAdapters(opts);
    for (const adapter of adapters) {
      const avail = await adapter.checkAvailable();
      if (!avail.ok) throw new Error(`Harness "${adapter.label}" is not ready: ${avail.reason}`);
    }

    const cacheRoot = resolve(opts.outDir, 'swebench-cache');
    console.log(`[swebench] seed=${sampled.seed} | instances=${sampled.selected.map(s => s.instanceId).join(',')}`);
    const instances = await loadSweBenchInstances(sampled.selected, {
      cacheRoot,
      localDatasetFile: opts.datasetFile,
      onProgress: line => console.log(line),
    });

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const runOutDir = resolve(opts.outDir, `swebench-seed${sampled.seed}-${stamp}`);
    const out = await runSweBenchSuite({
      instances,
      adapters,
      concurrency: opts.concurrency,
      budget: {
        maxTasks: opts.maxTasks,
        maxTotalTokens: opts.maxTokens,
        maxTotalUsd: opts.maxUsd,
        defaultTaskTimeoutMs: Math.max(opts.timeoutMs, 360_000),
      },
      cacheRoot,
      outDir: runOutDir,
      cache: createDiskCache(opts.outDir),
      useCache: opts.useCache,
      onProgress: line => console.log(line),
    });

    const report = buildEvalReport(out.records);
    const markdown = renderMarkdownReport(report);
    const mdPath = resolve(runOutDir, 'report.md');
    const jsonPath = resolve(runOutDir, 'report.json');
    await mkdir(dirname(mdPath), { recursive: true });
    await Promise.all([
      writeFile(mdPath, markdown, 'utf8'),
      writeFile(jsonPath, JSON.stringify({ seed: sampled.seed, ...report }, null, 2), 'utf8'),
    ]);

    console.log('\n' + markdown);
    console.log(`Saved SWE-bench run (seed=${sampled.seed}):`);
    console.log(`  Markdown: ${mdPath}`);
    console.log(`  JSON:     ${jsonPath}`);
    for (const [label, predPath] of Object.entries(out.predictionFiles)) {
      console.log(`  Predictions (${label}): ${predPath}`);
    }
    if (out.skippedByBudget > 0) {
      console.log(`Stopped early due to budget guard: ${out.skippedByBudget} run(s) skipped.`);
    }
    return;
  }

  const tasks = selectTasks({ tier: opts.tier, ids: opts.tasks });
  if (tasks.length === 0) {
    throw new Error('No tasks matched the given --tier / --tasks filter.');
  }
  const adapters = buildAdapters(opts);
  const cache = createDiskCache(opts.outDir);
  const budget: BudgetLimits = {
    maxTasks: opts.maxTasks,
    maxTotalTokens: opts.maxTokens,
    maxTotalUsd: opts.maxUsd,
    defaultTaskTimeoutMs: opts.timeoutMs,
  };

  if (!opts.execute) {
    const planOut = await runEvalSuite({
      tasks,
      adapters,
      trials: opts.trials,
      budget,
      cache,
      useCache: opts.useCache,
      dryRun: true,
    });
    const uncached = planOut.plan.filter(p => !p.cached).length;
    console.log(`DRY-RUN PLAN (0 tokens spent). Pass --execute to run.`);
    console.log(`Total matrix: ${planOut.plan.length} run(s) (${uncached} uncached, ${planOut.plan.length - uncached} cached).`);
    for (const item of planOut.plan) {
      console.log(
        `  [${item.cached ? 'CACHED' : 'RUN   '}] ${item.taskId.padEnd(26)} | ${item.adapter.padEnd(12)} | ${item.model} | trial=${item.trial} | fixture=${item.fixtureBytes}B`,
      );
    }
    return;
  }

  for (const adapter of adapters) {
    const avail = await adapter.checkAvailable();
    if (!avail.ok) {
      throw new Error(`Harness "${adapter.label}" is not ready: ${avail.reason}`);
    }
  }

  const out = await runEvalSuite({
    tasks,
    adapters,
    trials: opts.trials,
    concurrency: opts.concurrency,
    budget,
    cache,
    useCache: opts.useCache,
    dryRun: false,
    onProgress: line => console.log(line),
  });

  const report = buildEvalReport(out.records);
  const markdown = renderMarkdownReport(report);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const mdPath = resolve(opts.outDir, `report-${stamp}.md`);
  const jsonPath = resolve(opts.outDir, `report-${stamp}.json`);
  await mkdir(dirname(mdPath), { recursive: true });
  await Promise.all([
    writeFile(mdPath, markdown, 'utf8'),
    writeFile(jsonPath, JSON.stringify(report, null, 2), 'utf8'),
  ]);

  console.log('\n' + markdown);
  console.log(`Saved report:\n  Markdown: ${mdPath}\n  JSON:     ${jsonPath}`);
  if (out.skippedByBudget > 0) {
    console.log(`Stopped early due to budget guard: ${out.skippedByBudget} run(s) skipped.`);
  }
}

main().catch(error => {
  console.error(`harness-eval error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
