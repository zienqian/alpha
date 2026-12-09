import { test, expect } from 'bun:test';
import { createAgent, estimateContextTokens } from '@alpha/adk/core';
import { createMemoryArtifactStore } from '@alpha/adk-artifact';
import { createContextManager, createContextReader, summarizeToolResultPreview } from '../src/index';

const answer = text => ({ outcome: 'completed', text, toolCalls: [], finishReason: 'stop' });
const summaryState = JSON.stringify({
  objective: ['Inspect repository'],
  constraints: [],
  decisions: [],
  completed: ['Read files'],
  inProgress: [],
  failures: [],
  validation: [],
  nextSteps: ['Continue'],
  evidence: [],
});

function makeToolTurn(index, body, toolName = 'read_file', path = `src/file-${index}.ts`) {
  const assistantId = `a${index}`;
  const callId = `c${index}`;
  const resultId = `r${index}`;
  const content = typeof body === 'string' ? body : JSON.stringify(body);
  return [
    { id: `u${index}`, role: 'user', content: `Inspect item ${index}` },
    {
      id: assistantId,
      role: 'assistant',
      outcome: 'tool_calls',
      text: '',
      finishReason: 'tool_calls',
      toolCalls: [{ id: callId, name: toolName, arguments: { path } }],
    },
    {
      id: resultId,
      role: 'toolResult',
      assistantId,
      callId,
      execution: 'succeeded',
      content,
    },
    { id: `f${index}`, role: 'assistant', ...answer(`Checked ${path}`) },
  ];
}

function fakeModel(generate = async () => answer(summaryState), stream) {
  const inputs = [];
  const summaries = [];
  return {
    provider: 'fake',
    modelId: 'test',
    inputs,
    summaries,
    async generate(input) {
      summaries.push(input);
      return generate(input);
    },
    async *stream(input) {
      inputs.push(input);
      if (stream) yield* stream(input);
      else yield { type: 'finish', result: answer('done') };
    },
  };
}

test('summarizeToolResultPreview extracts safe metadata for AlphaCode JSON and plain text results', () => {
  const readMsg = {
    id: 'r1', role: 'toolResult', assistantId: 'a1', callId: 'c1', execution: 'succeeded',
    content: JSON.stringify({ ok: true, data: { path: 'src/app.ts', content: 'x'.repeat(2400), artifact: { reference: 'context://a' } } }),
  };
  expect(summarizeToolResultPreview(readMsg, 'read_file')).toContain('read_file, src/app.ts');
  expect(summarizeToolResultPreview(readMsg, 'read_file')).toContain('artifact saved');

  const cmdErr = {
    id: 'r2', role: 'toolResult', assistantId: 'a2', callId: 'c2', execution: 'failed',
    content: JSON.stringify({ ok: false, error: { code: 'COMMAND_FAILED', message: 'boom\nstack' } }),
  };
  expect(summarizeToolResultPreview(cmdErr, 'run_command')).toContain('run_command error=COMMAND_FAILED');

  const plain = {
    id: 'r3', role: 'toolResult', assistantId: 'a3', callId: 'c3', execution: 'succeeded',
    content: 'line 1\nline 2\nline 3\n' + 'z'.repeat(2000),
  };
  const plainSummary = summarizeToolResultPreview(plain, 'custom\ntool');
  expect(plainSummary).not.toContain('\n');
  expect(plainSummary).toContain('custom tool');
  expect(plainSummary).toContain('4 lines');
});

test('micro-pruning clears old large tool results without invoking LLM summarization and supports exact read_context recovery', async () => {
  const scope = { namespace: 'project', sessionId: 'micro-1' };
  const events = [];
  const m = fakeModel();
  const manager = createContextManager({
    ...scope,
    contextWindow: 20000,
    maxOutputTokens: 1024,
    onEvent: e => events.push(e),
  });
  const agent = await createAgent({
    model: m,
    instructions: 'System instructions.',
    plugins: [manager.plugin()],
    limits: { maxModelCalls: 10, maxHistoryBytes: null, maxHistoryMessages: null },
  });
  try {
    const bigPayload = i => JSON.stringify({
      ok: true,
      data: { path: `src/mod-${i}.ts`, content: `export const mod${i} = "${'payload-'.repeat(700)}";` },
    });
    const source = [
      ...makeToolTurn(0, bigPayload(0)),
      ...makeToolTurn(1, bigPayload(1)),
      ...makeToolTurn(2, bigPayload(2)),
      ...makeToolTurn(3, bigPayload(3)),
      ...makeToolTurn(4, bigPayload(4)),
      ...makeToolTurn(5, bigPayload(5)),
    ];
    const savedSource = structuredClone(source);
    agent.replaceMessages(source);

    const run = await agent.prompt('summarize next step');
    expect(run.status).toBe('completed');
    // Zero LLM compaction calls: micro-pruning alone brought context back into the safe band.
    expect(m.summaries).toHaveLength(0);
    expect(manager.checkpoint).toBeUndefined();

    // Canonical history is completely untouched.
    expect(agent.state.messages.slice(0, source.length)).toEqual(savedSource);

    // Oldest tool results were pruned into context:// pointers; newest 4 remain verbatim.
    const toolMessages = m.inputs[0].messages.filter(msg => msg.role === 'tool');
    expect(toolMessages).toHaveLength(6);
    expect(toolMessages[0].content).toContain('[Cleared tool result (');
    expect(toolMessages[0].content).toContain('read_file, src/mod-0.ts');
    expect(toolMessages[1].content).toContain('[Cleared tool result (');
    expect(toolMessages[2].content).toContain('export const mod2');
    expect(toolMessages[5].content).toContain('export const mod5');

    // Recover the exact canonical message via createContextReader using the emitted context:// reference.
    const refMatch = /context:\/\/[a-f0-9]{64}\/message\/[^\s"<>\\/?#]+\?sha256=[a-f0-9]{64}/.exec(toolMessages[0].content);
    expect(refMatch).not.toBeNull();
    const reader = createContextReader({
      scope,
      artifacts: createMemoryArtifactStore(),
      messages: () => agent.state.messages,
    });
    const page = await reader({ reference: refMatch[0], offset: 0, maxBytes: 4096 });
    expect(page.content).toContain('src/mod-0.ts');
    expect(page.totalBytes).toBeGreaterThan(5000);

    // Microcompact telemetry event emitted with positive token savings.
    const microEvent = events.find(e => e.type === 'microcompact');
    expect(microEvent).toBeDefined();
    expect(microEvent.before).toBeGreaterThan(microEvent.after);
    expect(microEvent.prunedCount).toBeGreaterThanOrEqual(2);
    expect(events.some(e => e.type === 'usage' && e.prunedCount >= 2)).toBe(true);
  } finally {
    await agent.close();
  }
});

test('sticky micro-pruning keeps previously pruned prefix stable across subsequent turns for prompt caching', async () => {
  const m = fakeModel();
  const manager = createContextManager({
    namespace: 'project',
    sessionId: 'sticky-1',
    contextWindow: 20000,
    maxOutputTokens: 1024,
    microPrune: { triggerRatio: 0.5, targetRatio: 0.4, keepRecentToolResults: 2 },
  });
  const agent = await createAgent({
    model: m,
    instructions: 'System.',
    plugins: [manager.plugin()],
    limits: { maxModelCalls: 10, maxHistoryBytes: null, maxHistoryMessages: null },
  });
  try {
    const big = i => 'DATA-'.repeat(1600) + i;
    agent.replaceMessages([
      ...makeToolTurn(0, big(0)),
      ...makeToolTurn(1, big(1)),
      ...makeToolTurn(2, big(2)),
      ...makeToolTurn(3, big(3)),
    ]);
    expect((await agent.prompt('turn one')).status).toBe('completed');
    const firstTurnTool0 = m.inputs[0].messages.find(msg => msg.role === 'tool' && msg.toolCallId === 'c0');
    expect(firstTurnTool0.content).toContain('[Cleared tool result');

    expect((await agent.prompt('turn two')).status).toBe('completed');
    const secondTurnTool0 = m.inputs[1].messages.find(msg => msg.role === 'tool' && msg.toolCallId === 'c0');
    // Identical placeholder across turns preserves prompt cache prefix.
    expect(secondTurnTool0.content).toBe(firstTurnTool0.content);
    expect(m.summaries).toHaveLength(0);
  } finally {
    await agent.close();
  }
});

test('emergency CONTEXT_LENGTH_EXCEEDED recovers via zero-cost micro-pruning before falling back to summarization', async () => {
  const events = [];
  let failedOnce = false;
  const m = fakeModel(undefined, async function* () {
    if (!failedOnce) {
      failedOnce = true;
      throw Object.assign(new Error('prompt too long'), { code: 'CONTEXT_LENGTH_EXCEEDED' });
    }
    yield { type: 'finish', result: answer('recovered') };
  });
  const manager = createContextManager({
    namespace: 'project',
    sessionId: 'emergency-1',
    contextWindow: 40000,
    maxOutputTokens: 1024,
    microPrune: { triggerRatio: 0.9, targetRatio: 0.5, keepRecentToolResults: 4 },
    onEvent: e => events.push(e),
  });
  const agent = await createAgent({
    model: m,
    instructions: 'System.',
    plugins: [manager.plugin()],
    limits: { maxModelCalls: 10, maxHistoryBytes: null, maxHistoryMessages: null },
  });
  try {
    const big = i => 'LARGE-OUTPUT-'.repeat(600) + i;
    agent.replaceMessages([
      ...makeToolTurn(0, big(0)),
      ...makeToolTurn(1, big(1)),
      ...makeToolTurn(2, big(2)),
    ]);
    const run = await agent.prompt('recover please');
    expect(run.status).toBe('completed');
    expect(run.text).toBe('recovered');
    // First attempt failed with CONTEXT_LENGTH_EXCEEDED; emergency micro-pruning shrank payload and succeeded without LLM summarize.
    expect(m.inputs).toHaveLength(2);
    expect(m.summaries).toHaveLength(0);
    expect(estimateContextTokens(m.inputs[1])).toBeLessThan(estimateContextTokens(m.inputs[0]));
    expect(events.some(e => e.type === 'microcompact' && e.reason === 'emergency_tool_result_pruned')).toBe(true);
    // Latest batch (c2) is kernel-protected and must remain verbatim.
    const secondAttemptTools = m.inputs[1].messages.filter(msg => msg.role === 'tool');
    expect(secondAttemptTools[0].content).toContain('[Cleared tool result');
    expect(secondAttemptTools[2].content).toContain('LARGE-OUTPUT-');
  } finally {
    await agent.close();
  }
});

test('microPrune: false disables pruning and invalid microPrune options throw CONTEXT_CONFIG_INVALID', async () => {
  expect(() => createContextManager({ namespace: 'p', sessionId: 's', microPrune: { triggerRatio: 0 } })).toThrow(/CONTEXT_CONFIG_INVALID/);
  expect(() => createContextManager({ namespace: 'p', sessionId: 's', microPrune: { triggerRatio: 0.5, targetRatio: 0.8 } })).toThrow(/CONTEXT_CONFIG_INVALID/);
  expect(() => createContextManager({ namespace: 'p', sessionId: 's', microPrune: { minBytes: 0 } })).toThrow(/CONTEXT_CONFIG_INVALID/);

  const m = fakeModel();
  const manager = createContextManager({
    namespace: 'project',
    sessionId: 'disabled-1',
    contextWindow: 20000,
    maxOutputTokens: 1024,
    microPrune: false,
  });
  const agent = await createAgent({
    model: m,
    instructions: 'System.',
    plugins: [manager.plugin()],
    limits: { maxModelCalls: 10, maxHistoryBytes: null, maxHistoryMessages: null },
  });
  try {
    const big = i => 'KEEP-VERBATIM-'.repeat(450) + i;
    agent.replaceMessages([
      ...makeToolTurn(0, big(0)),
      ...makeToolTurn(1, big(1)),
      ...makeToolTurn(2, big(2)),
      ...makeToolTurn(3, big(3)),
      ...makeToolTurn(4, big(4)),
    ]);
    await agent.prompt('go');
    // Without micro-pruning, full summarization ran instead.
    expect(m.summaries.length).toBeGreaterThan(0);
  } finally {
    await agent.close();
  }
});
