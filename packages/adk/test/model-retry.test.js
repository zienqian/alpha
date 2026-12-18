import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createAgent } from '@alpha/adk/core';
import { ProviderError } from '@alpha/provider';
import { answer, call, request, fakeModel, tool, options } from './helpers';

const unavailable = () => { throw new ProviderError('REQUEST_FAILED', 'Unavailable', { status: 503 }); };

test('retries exactly five times and reports backoff before failing', async () => {
  const model = fakeModel(...Array(6).fill(unavailable));
  const agent = await createAgent(options(model));
  const retries = [], starts = [], ends = [];
  agent.subscribe(event => {
    if (event.type === 'model.retry') retries.push(event);
    if (event.type === 'model.start') starts.push(event.modelCallId);
    if (event.type === 'model.end') ends.push(event.modelCallId);
  });
  try {
    assert.equal((await agent.prompt('go')).status, 'failed');
    assert.equal(model.inputs.length, 6);
    assert.deepEqual(retries.map(e => e.attempt), [1, 2, 3, 4, 5]);
    assert.deepEqual(retries.map(e => e.delayMs), [1000, 2000, 4000, 8000, 16000]);
    assert.deepEqual(starts, ends);
    assert.equal(agent.state.messages.length, 1);
  } finally { await agent.close(); }
}, 40000);

test('recovers from a broken stream without replaying completed tools or committing partial output', async () => {
  let executions = 0;
  const model = fakeModel(request(call()), async function* () {
    yield { type: 'text-delta', text: 'discard this preview' };
    unavailable();
  }, answer('recovered'));
  const agent = await createAgent({ ...options(model), tools: [tool(() => { executions++; return 'saved'; }, 'write')] });
  try {
    assert.equal((await agent.prompt('go')).status, 'completed');
    assert.equal(executions, 1);
    assert.equal(agent.state.messages.filter(m => m.role === 'toolResult').length, 1);
    assert.equal(agent.state.messages.at(-1).text, 'recovered');
    assert.equal(JSON.stringify(agent.state.messages).includes('discard this preview'), false);
    assert.deepEqual(model.inputs[1].messages, model.inputs[2].messages);
  } finally { await agent.close(); }
});

for (const status of [400, 401, 403, 404]) test(`does not retry HTTP ${status}`, async () => {
  const model = fakeModel(() => { throw new ProviderError('REQUEST_FAILED', 'Rejected', { status }); });
  const agent = await createAgent(options(model));
  try {
    assert.equal((await agent.prompt('go')).status, 'failed');
    assert.equal(model.inputs.length, 1);
  } finally { await agent.close(); }
});

test('stop during retry backoff cancels without making another request', async () => {
  const model = fakeModel(unavailable, answer());
  const agent = await createAgent(options(model));
  agent.subscribe(event => { if (event.type === 'model.retry') agent.abort(); });
  try {
    assert.equal((await agent.prompt('go')).status, 'cancelled');
    assert.equal(model.inputs.length, 1);
  } finally { await agent.close(); }
});

for (const status of [529, 520, 522, 524]) test(`retries transient HTTP ${status} (overloaded / gateway)`, async () => {
  const model = fakeModel(() => { throw new ProviderError('REQUEST_FAILED', 'Overloaded', { status }); }, answer('recovered'));
  const agent = await createAgent(options(model));
  const retries = [];
  agent.subscribe(event => { if (event.type === 'model.retry') retries.push(event); });
  try {
    const result = await agent.prompt('go');
    assert.equal(result.status, 'completed');
    assert.equal(model.inputs.length, 2);
    assert.equal(retries.length, 1);
    assert.equal(retries[0].status, status);
    assert.equal(retries[0].delayMs, 1000);
  } finally { await agent.close(); }
});

test('retries in-stream RESPONSE_FAILED gateway errors before failing', async () => {
  const model = fakeModel(() => { throw new ProviderError('RESPONSE_FAILED', 'Provider reported a failed response.'); }, answer('recovered'));
  const agent = await createAgent(options(model));
  const retries = [];
  agent.subscribe(event => { if (event.type === 'model.retry') retries.push(event); });
  try {
    const result = await agent.prompt('go');
    assert.equal(result.status, 'completed');
    assert.equal(result.text, 'recovered');
    assert.equal(model.inputs.length, 2);
    assert.equal(retries.length, 1);
    assert.equal(retries[0].errorCode, 'RESPONSE_FAILED');
  } finally { await agent.close(); }
});

test('retries once on INVALID_RESPONSE or empty unknown reasoning-only turns', async () => {
  const malformedModel = fakeModel(
    () => { throw new ProviderError('INVALID_RESPONSE', 'Malformed JSON'); },
    answer('recovered-json'),
  );
  const agent1 = await createAgent(options(malformedModel));
  try {
    const res1 = await agent1.prompt('go');
    assert.equal(res1.status, 'completed');
    assert.equal(res1.text, 'recovered-json');
    assert.equal(malformedModel.inputs.length, 2);
  } finally { await agent1.close(); }

  const emptyUnknownModel = fakeModel(
    { ...answer(''), outcome: 'unknown', finishReason: null },
    answer('recovered-empty'),
  );
  const agent2 = await createAgent(options(emptyUnknownModel));
  try {
    const res2 = await agent2.prompt('go');
    assert.equal(res2.status, 'completed');
    assert.equal(res2.text, 'recovered-empty');
    assert.equal(emptyUnknownModel.inputs.length, 2);
  } finally { await agent2.close(); }
});

test('honors Retry-After delay when larger than base backoff and clamps excessive Retry-After values', async () => {
  const cases = [
    [2500, 2500],
    [200, 1000],
    [300_000, 60_000],
  ];
  for (const [retryAfterMs, expectedDelayMs] of cases) {
    const model = fakeModel(() => { throw new ProviderError('REQUEST_FAILED', 'Rate limited', { status: 429, retryAfterMs }); }, answer('ok'));
    const agent = await createAgent(options(model));
    const retries = [];
    agent.subscribe(event => {
      if (event.type === 'model.retry') {
        retries.push(event);
        agent.abort();
      }
    });
    try {
      assert.equal((await agent.prompt('go')).status, 'cancelled');
      assert.equal(retries.length, 1);
      assert.equal(retries[0].delayMs, expectedDelayMs);
    } finally { await agent.close(); }
  }
});

test('auto-recovers when a tool call is truncated at the output token limit instead of blocking the turn', async () => {
  let executed = 0;
  const model = fakeModel(
    async function* () {
      yield { type: 'text-delta', text: 'Let me run lookup.' };
      yield { type: 'activity', activity: { kind: 'tool-input', bytes: 4096, toolName: 'lookup' } };
      yield { type: 'finish', result: { outcome: 'incomplete', text: 'Let me run lookup.', toolCalls: [], finishReason: 'length', incompleteReason: 'length', usage: { inputTokens: 100, outputTokens: 16384 } } };
    },
    request(call('c1', 'lookup', { id: 'ok' })),
    answer('Lookup completed.'),
  );
  const agent = await createAgent({
    ...options(model),
    tools: [tool(() => { executed++; return 'found'; }, 'read')],
  });
  const retries = [];
  agent.subscribe(event => { if (event.type === 'model.retry') retries.push(event); });
  try {
    const result = await agent.prompt('find it');
    assert.equal(result.status, 'completed');
    assert.equal(result.text, 'Lookup completed.');
    assert.equal(executed, 1);
    assert.equal(retries.length, 1);
    assert.equal(retries[0].errorCode, 'TOOL_CALL_TRUNCATED');
    assert.equal(model.inputs.length, 3);
    assert.ok(JSON.stringify(model.inputs[1].messages).includes('lookup'));
  } finally { await agent.close(); }
});

test('auto-continues truncated prose seamlessly and merges into one completed assistant message', async () => {
  const model = fakeModel(
    async function* () {
      yield { type: 'text-delta', text: 'Part 1. ' };
      yield { type: 'finish', result: { outcome: 'incomplete', text: 'Part 1. ', toolCalls: [], finishReason: 'length', incompleteReason: 'length', usage: { inputTokens: 50, outputTokens: 16384 } } };
    },
    answer('Part 2.'),
  );
  const agent = await createAgent(options(model));
  const retries = [];
  agent.subscribe(event => { if (event.type === 'model.retry') retries.push(event); });
  try {
    const result = await agent.prompt('write long text');
    assert.equal(result.status, 'completed');
    assert.equal(result.text, 'Part 1. Part 2.');
    assert.equal(retries.length, 1);
    assert.equal(retries[0].errorCode, 'OUTPUT_TRUNCATED');
    const assistants = agent.state.messages.filter(m => m.role === 'assistant');
    assert.equal(assistants.length, 1);
    assert.equal(assistants[0].text, 'Part 1. Part 2.');
  } finally { await agent.close(); }
});

test('preserves truncated tool name in incompleteReason when recovery retries are exhausted', async () => {
  const truncatedStep = async function* () {
    yield { type: 'text-delta', text: 'Working...' };
    yield { type: 'activity', activity: { kind: 'tool-input', bytes: 2048, toolName: 'render_html' } };
    yield { type: 'finish', result: { outcome: 'incomplete', text: 'Working...', toolCalls: [], finishReason: 'length', incompleteReason: 'length', usage: { inputTokens: 50, outputTokens: 16384 } } };
  };
  const model = fakeModel(truncatedStep, truncatedStep, truncatedStep);
  const agent = await createAgent(options(model));
  const retries = [];
  agent.subscribe(event => { if (event.type === 'model.retry') retries.push(event); });
  try {
    const result = await agent.prompt('make huge preview');
    assert.equal(result.status, 'incomplete');
    assert.equal(result.reason, 'length:tool:render_html');
    assert.equal(retries.length, 2);
    assert.equal(agent.state.messages.at(-1).incompleteReason, 'length:tool:render_html');
  } finally { await agent.close(); }
});
