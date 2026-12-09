import { test, expect } from 'bun:test';
import { createAgent, projectContextHistory, projectContextMessages } from '@alpha/adk/core';

const assistant = {
  id: 'a1',
  role: 'assistant',
  outcome: 'tool_calls',
  text: 'Reading file',
  finishReason: 'tool_calls',
  toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'src/big.ts' } }],
};
const result = {
  id: 'r1',
  role: 'toolResult',
  assistantId: 'a1',
  callId: 'c1',
  execution: 'succeeded',
  content: 'const x = 1;\n'.repeat(200),
};
const resultRef = {
  messageId: 'r1',
  reference: 'context://scope/message/r1?sha256=' + 'a'.repeat(64),
  preview: 'read_file src/big.ts, 2.6 KB',
};

test('tool result references project only model view and keep canonical history untouched', () => {
  const history = [assistant, result];
  const saved = structuredClone(history);
  const projected = projectContextMessages(history, [], [resultRef]);
  expect(projected[0]).toEqual({ role: 'assistant', content: 'Reading file', toolCalls: assistant.toolCalls });
  expect(projected[1]).toEqual({
    role: 'tool',
    toolCallId: 'c1',
    content: `[Cleared tool result (${resultRef.preview}). Use read_context with ${resultRef.reference} to inspect exact content.]`,
  });
  expect(projected[1].content).toContain('read_file src/big.ts, 2.6 KB');
  expect(projected[1].content).toContain(resultRef.reference);
  expect(history).toEqual(saved);
});

test('tool result references work alongside Anthropic assistant continuation without mutating it', () => {
  const withContinuation = {
    ...assistant,
    continuation: { protocol: 'anthropic-messages', content: [{ type: 'thinking', thinking: 'plan' }] },
  };
  const projected = projectContextMessages([withContinuation, result], [], [{ messageId: 'r1', reference: resultRef.reference }]);
  expect(projected[0].continuation).toEqual(withContinuation.continuation);
  expect(projected[1].content).toBe(`[Cleared tool result: ${resultRef.reference}]`);
});

test('tool result reference projection rejects missing, non-toolResult, duplicate, or invalid entries', () => {
  expect(() => projectContextHistory([assistant], [], [resultRef])).toThrow();
  expect(() => projectContextHistory([assistant, result], [], [{ ...resultRef, messageId: 'a1' }])).toThrow();
  expect(() => projectContextHistory([assistant, result], [], [resultRef, resultRef])).toThrow();
  expect(() => projectContextHistory([assistant, result], [], [{ ...resultRef, reference: 'bad ref' }])).toThrow();
  expect(() => projectContextHistory([assistant, result], [], [{ ...resultRef, preview: 'line1\nline2' }])).toThrow();
  expect(() => projectContextHistory([assistant, result], [], [{ ...resultRef, preview: 'x'.repeat(513) }])).toThrow();
});

test('prepareContext rejects toolResultReferences targeting protected latest tool batch', async () => {
  const model = {
    provider: 'fake',
    modelId: 'test',
    async generate() { throw new Error('unused'); },
    async *stream() { yield { type: 'finish', result: { outcome: 'completed', text: 'ok', toolCalls: [], finishReason: 'stop' } }; },
  };
  const plugin = {
    id: 'bad-context',
    apiVersion: 1,
    setup(api) {
      api.provideModelContext({
        prepare(request) {
          return {
            messageIds: request.messages.map(m => m.id),
            maxOutputTokens: 256,
            toolResultReferences: [resultRef],
          };
        },
      });
    },
  };
  const agent = await createAgent({ model, instructions: 'sys', plugins: [plugin] });
  try {
    agent.replaceMessages([
      { id: 'u1', role: 'user', content: 'read it' },
      assistant,
      result,
    ]);
    const run = await agent.prompt('continue');
    expect(run.status).toBe('failed');
    expect(run.error.code).toBe('MODEL_PROTOCOL');
  } finally {
    await agent.close();
  }
});
