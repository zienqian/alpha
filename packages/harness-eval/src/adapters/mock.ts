import type { GenerateInput, GenerateResult, LanguageModel, StreamEvent } from '@alpha/provider';
import type { HarnessAdapter, HarnessRunContext, HarnessRunOutput } from '../contracts';
import { createAlphaSdkAdapter } from './alpha-sdk';

export type MockStep = (input: GenerateInput, stepIndex: number) => GenerateResult;

/** Creates a zero-token LanguageModel that replays scripted model responses against the REAL @alpha/coding-agent harness. */
export function createScriptedModel(
  stepsByTask: Readonly<Record<string, readonly MockStep[]>>,
  activeTaskId: () => string,
): LanguageModel {
  const cursors = new Map<string, number>();

  const nextResult = (input: GenerateInput): GenerateResult => {
    const taskId = activeTaskId();
    const steps = stepsByTask[taskId];
    const index = cursors.get(taskId) ?? 0;
    cursors.set(taskId, index + 1);
    const step = steps?.[index];
    if (!step) {
      return {
        outcome: 'completed',
        text: `Mock completed task ${taskId}.`,
        toolCalls: [],
        finishReason: 'stop',
        usage: { inputTokens: 120, outputTokens: 20 },
      };
    }
    return step(input, index);
  };

  return {
    provider: 'mock',
    modelId: 'mock-scripted-v1',
    metadata: { contextWindow: 32_000, maxTokens: 4096 },
    async generate(input) {
      return nextResult(input);
    },
    async *stream(input): AsyncIterable<StreamEvent> {
      const result = nextResult(input);
      if (result.text) yield { type: 'text-delta', text: result.text };
      for (const toolCall of result.toolCalls) yield { type: 'tool-call', toolCall };
      yield { type: 'finish', result };
    },
  };
}

/**
 * Zero-token adapter that drives the REAL AlphaCode SDK harness with scripted tool calls,
 * exercising real file reads, edit_file observation invalidation, create_file parent-dir checks,
 * search, run_command, and adk-trace without spending any API tokens.
 */
export function createAlphaMockAdapter(
  stepsByTask: Readonly<Record<string, readonly MockStep[]>>,
  label = 'alpha-sdk(mock)',
): HarnessAdapter {
  let currentTaskId = '';
  return {
    kind: 'mock',
    label,
    model: 'mock-scripted-v1',
    variant: 'real-alpha-harness',
    async checkAvailable() {
      return { ok: true, version: 'mock-0-token' };
    },
    async run(ctx: HarnessRunContext): Promise<HarnessRunOutput> {
      currentTaskId = ctx.task.id;
      const model = createScriptedModel(stepsByTask, () => currentTaskId);
      const inner = createAlphaSdkAdapter({
        label,
        modelId: 'mock-scripted-v1',
        model,
        variant: 'real-alpha-harness',
      });
      const out = await inner.run(ctx);
      return {
        ...out,
        harness: 'mock',
      };
    },
  };
}
