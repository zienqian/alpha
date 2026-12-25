import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCodingToolSelectionSpec } from '@alpha/coding-agent';
import type { GenerateInput } from '@alpha/provider';
import {
  buildEvalReport,
  compareEvalReports,
  createAlphaSdkAdapter,
  createScriptedModel,
  renderComparisonMarkdown,
  renderMarkdownReport,
  runEvalSuite,
  selectTasks,
} from '../src/index';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('plugin-based toolset composition in harness-eval', () => {
  test('parseCodingToolSelectionSpec validates atomic short names', () => {
    expect(parseCodingToolSelectionSpec('bash+edit')).toEqual(['bash', 'edit']);
    expect(parseCodingToolSelectionSpec('bash,read,search')).toEqual(['bash', 'read', 'search']);
    expect(parseCodingToolSelectionSpec('bash+bash')).toEqual(['bash']);
    expect(parseCodingToolSelectionSpec('bash+unknown')).toBeUndefined();
    expect(parseCodingToolSelectionSpec('')).toBeUndefined();
  });

  test('runs paired bash-only vs core-4 evaluation on L1-01-bugfix-single with exact model tool schemas', async () => {
    const tasks = selectTasks({ ids: ['L1-01-bugfix-single'] });
    const seenBashTools: string[][] = [];
    const seenCore4Tools: string[][] = [];

    const patchedSource = [
      'export function applyDiscount(priceCents: number, percent: number): number {',
      '  if (priceCents < 0) throw new RangeError("INVALID_PRICE");',
      '  if (!Number.isFinite(percent) || percent < 0 || percent > 100) throw new RangeError("INVALID_PERCENT");',
      '  return Math.round(priceCents * (100 - percent) / 100);',
      '}',
      '',
    ].join('\n');
    const patchedBase64 = Buffer.from(patchedSource, 'utf8').toString('base64');

    const bashOnlyModel = createScriptedModel({
      'L1-01-bugfix-single': [
        (input: GenerateInput) => {
          seenBashTools.push((input.tools ?? []).map(t => t.name));
          return {
            outcome: 'tool_calls',
            text: '',
            finishReason: 'tool_calls',
            usage: { inputTokens: 600, outputTokens: 60 },
            toolCalls: [{
              id: 'b1',
              name: 'run_command',
              arguments: {
                description: 'Patch src/discount.ts via bun script',
                command: `bun -e "require('node:fs').writeFileSync('src/discount.ts', Buffer.from('${patchedBase64}', 'base64'))"`,
              },
            }],
          };
        },
        (input: GenerateInput) => {
          seenBashTools.push((input.tools ?? []).map(t => t.name));
          return {
            outcome: 'tool_calls',
            text: '',
            finishReason: 'tool_calls',
            usage: { inputTokens: 780, outputTokens: 30 },
            toolCalls: [{
              id: 'b2',
              name: 'run_command',
              arguments: { command: 'bun test', description: 'Verify tests pass' },
            }],
          };
        },
        () => ({
          outcome: 'completed',
          text: 'Fixed src/discount.ts using bash-only tool.',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 900, outputTokens: 25 },
        }),
      ],
    }, () => 'L1-01-bugfix-single');

    const core4Model = createScriptedModel({
      'L1-01-bugfix-single': [
        (input: GenerateInput) => {
          seenCore4Tools.push((input.tools ?? []).map(t => t.name));
          return {
            outcome: 'tool_calls',
            text: '',
            finishReason: 'tool_calls',
            usage: { inputTokens: 950, outputTokens: 40 },
            toolCalls: [{
              id: 'c1',
              name: 'read_file',
              arguments: { path: 'src/discount.ts' },
            }],
          };
        },
        (input: GenerateInput) => {
          seenCore4Tools.push((input.tools ?? []).map(t => t.name));
          return {
            outcome: 'tool_calls',
            text: '',
            finishReason: 'tool_calls',
            usage: { inputTokens: 1200, outputTokens: 75 },
            toolCalls: [{
              id: 'c2',
              name: 'edit_file',
              arguments: {
                path: 'src/discount.ts',
                oldText: '  // Bug: allows percent > 100 and truncates instead of rounding\n  if (percent < 0) throw new RangeError("INVALID_PERCENT");\n  return Math.floor(priceCents * (100 - percent) / 100);',
                newText: '  if (!Number.isFinite(percent) || percent < 0 || percent > 100) throw new RangeError("INVALID_PERCENT");\n  return Math.round(priceCents * (100 - percent) / 100);',
              },
            }],
          };
        },
        () => ({
          outcome: 'tool_calls',
          text: '',
          finishReason: 'tool_calls',
          usage: { inputTokens: 1350, outputTokens: 30 },
          toolCalls: [{
            id: 'c3',
            name: 'run_command',
            arguments: { command: 'bun test', description: 'Verify tests pass' },
          }],
        }),
        () => ({
          outcome: 'completed',
          text: 'Fixed src/discount.ts using core-4 tools.',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 1450, outputTokens: 25 },
        }),
      ],
    }, () => 'L1-01-bugfix-single');

    const bashOnlyAdapter = createAlphaSdkAdapter({
      modelId: 'mock-scripted-v1',
      model: bashOnlyModel,
      toolsPreset: 'bash-only',
    });
    const core4Adapter = createAlphaSdkAdapter({
      modelId: 'mock-scripted-v1',
      model: core4Model,
      toolsPreset: 'core-4',
    });

    expect(bashOnlyAdapter.label).toBe('alpha-sdk:bash-only');
    expect(core4Adapter.label).toBe('alpha-sdk:core-4');

    const suiteResult = await runEvalSuite({
      tasks,
      adapters: [bashOnlyAdapter, core4Adapter],
      budget: { defaultTaskTimeoutMs: 60_000 },
      useCache: false,
      dryRun: false,
    });

    expect(suiteResult.records).toHaveLength(2);
    expect(suiteResult.records.every(r => r.verification.passed)).toBe(true);

    // Strictly 1 tool for bash-only, 4 tools for core-4
    expect(seenBashTools[0]).toEqual(['run_command']);
    expect(seenCore4Tools[0]).toEqual(['read_file', 'search', 'edit_file', 'run_command']);

    const bashRaw = JSON.parse(suiteResult.records[0]!.run.rawLog) as { activeTools: string[] };
    const core4Raw = JSON.parse(suiteResult.records[1]!.run.rawLog) as { activeTools: string[] };
    expect(bashRaw.activeTools).toEqual(['run_command']);
    expect(core4Raw.activeTools).toEqual(['read_file', 'search', 'edit_file', 'run_command']);

    const report = buildEvalReport(suiteResult.records);
    expect(report.aggregates).toHaveLength(2);
    const md = renderMarkdownReport(report);
    expect(md).toContain('alpha-sdk:bash-only');
    expect(md).toContain('alpha-sdk:core-4');

    const cmp = compareEvalReports(
      { records: [suiteResult.records[1]!] },
      { records: [suiteResult.records[0]!] },
    );
    expect(renderComparisonMarkdown(cmp)).toContain('L1-01-bugfix-single');
  });

  test('composes custom atomic toolPlugins + ephemeral local plugin file in createAlphaSdkAdapter', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alpha-eval-custom-plugin-'));
    tempDirs.push(dir);
    const pluginPath = join(dir, 'custom-probe.ts');
    await writeFile(pluginPath, `
export default {
  id: "local/custom-probe",
  apiVersion: 1,
  capabilities: ["agent.tools"],
  setup(ctx) {
    ctx.addTool({
      info: {
        name: "probe",
        description: "Inspect custom metric",
        effect: "read",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
      prepare(raw) {
        return {
          arguments: raw,
          execute() { return "probe-ok"; },
        };
      },
    });
  },
};
`);

    const observedTools: string[][] = [];
    const model = createScriptedModel({
      'L1-01-bugfix-single': [
        (input: GenerateInput) => {
          observedTools.push((input.tools ?? []).map(t => t.name));
          return {
            outcome: 'completed',
            text: 'Inspected tools.',
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 300, outputTokens: 15 },
          };
        },
      ],
    }, () => 'L1-01-bugfix-single');

    const adapter = createAlphaSdkAdapter({
      modelId: 'mock-scripted-v1',
      model,
      toolPlugins: ['bash', 'edit'],
      ephemeralPluginPaths: [pluginPath],
    });
    expect(adapter.label).toBe('alpha-sdk:tools=bash+edit');

    const res = await runEvalSuite({
      tasks: selectTasks({ ids: ['L1-01-bugfix-single'] }),
      adapters: [adapter],
      budget: { defaultTaskTimeoutMs: 30_000 },
      useCache: false,
      dryRun: false,
    });

    expect(res.records).toHaveLength(1);
    expect(observedTools[0]).toEqual(['edit_file', 'run_command', 'plugin__local_custom_probe__probe']);
  });
});
