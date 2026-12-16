import { afterEach, describe, expect, test } from 'bun:test';
import type { LanguageModel } from '@alpha/provider';
import { startBrainServer, type BrainServerHandle } from '../src/server';
import type { BrainEvent } from '../src/contracts';

const TOKEN = 'test-parity-token';

function createScriptedModel(textResponse: string): LanguageModel {
  return {
    provider: 'mock',
    modelId: 'mock-parity-1',
    async generate() {
      return {
        outcome: 'completed',
        text: textResponse,
        toolCalls: [],
        finishReason: 'stop',
        usage: { inputTokens: 12, outputTokens: 8 },
      };
    },
    async *stream() {
      yield { type: 'text-delta', text: textResponse };
      yield {
        type: 'finish',
        result: {
          outcome: 'completed',
          text: textResponse,
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 12, outputTokens: 8 },
        },
      };
    },
  };
}

async function collectNDJSON(resp: Response): Promise<BrainEvent[]> {
  const raw = await resp.text();
  return raw
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => JSON.parse(l) as BrainEvent);
}

describe('cloud-brain local-parity capabilities', () => {
  const handles: BrainServerHandle[] = [];
  afterEach(() => {
    while (handles.length > 0) handles.pop()?.stop();
  });

  test('handles slash commands (/skills, /cost, /remember, /permissions) locally without LLM call', async () => {
    let modelCalled = false;
    const server = startBrainServer({
      port: 0,
      internalToken: TOKEN,
      handsGatewayUrl: 'http://127.0.0.1:1',
      modelFactory: () => ({
        ...createScriptedModel('should-not-run'),
        async *stream() {
          modelCalled = true;
          yield { type: 'text-delta', text: 'unexpected' };
        },
      }),
    });
    handles.push(server);

    const resp = await fetch(`${server.url}/internal/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': TOKEN },
      body: JSON.stringify({
        runId: 'run-slash-1',
        sessionId: 'sess-1',
        requestId: 'req-1',
        model: 'gpt-4o',
        input: '/remember global: Always use PostgreSQL for cloud persistence',
        skills: [{ name: 'plan', description: 'Plan checklist', content: 'Plan instructions' }],
      }),
    });

    expect(resp.status).toBe(200);
    const events = await collectNDJSON(resp);
    expect(modelCalled).toBe(false);
    expect(events.some(e => e.type === 'memory.action' && e.action === 'remember' && e.scope_type === 'user')).toBe(true);
    expect(events.some(e => e.type === 'local.result' && e.kind === 'memory')).toBe(true);
    expect(events.some(e => e.type === 'run.completed')).toBe(true);
  });

  test('emits trace.snapshot and supports /internal/title, /internal/alfi/run, /internal/teams/turn', async () => {
    const server = startBrainServer({
      port: 0,
      internalToken: TOKEN,
      handsGatewayUrl: 'http://127.0.0.1:1',
      modelFactory: () => createScriptedModel('First bubble\n---\nSecond bubble'),
    });
    handles.push(server);

    // 1. Run emits trace.snapshot
    const runResp = await fetch(`${server.url}/internal/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': TOKEN },
      body: JSON.stringify({
        runId: 'run-trace-1',
        sessionId: 'sess-trace',
        requestId: 'req-trace',
        model: 'gpt-4o',
        input: 'Say hi',
      }),
    });
    const events = await collectNDJSON(runResp);
    expect(events.some(e => e.type === 'trace.snapshot')).toBe(true);
    expect(events.some(e => e.type === 'run.completed')).toBe(true);

    // 2. Title generation
    const titleResp = await fetch(`${server.url}/internal/title`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': TOKEN },
      body: JSON.stringify({ model: 'gpt-4o', input: 'Build a PostgreSQL cloud agent' }),
    });
    expect(titleResp.status).toBe(200);
    const titleBody = (await titleResp.json()) as { title: string };
    expect(titleBody.title.length).toBeGreaterThan(0);

    // 3. Alfi multi-bubble turn
    const alfiResp = await fetch(`${server.url}/internal/alfi/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': TOKEN },
      body: JSON.stringify({ model: 'gpt-4o', input: 'Hello Alfi' }),
    });
    expect(alfiResp.status).toBe(200);
    const alfiBody = (await alfiResp.json()) as { bubbles: string[] };
    expect(alfiBody.bubbles).toEqual(['First bubble', 'Second bubble']);

    // 4. Teams employee turn
    const teamResp = await fetch(`${server.url}/internal/teams/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': TOKEN },
      body: JSON.stringify({
        model: 'gpt-4o',
        employee: { slug: 'pm', name: '林策', role: 'Product Manager', bio: 'PM', toolPolicy: 'readonly_doc' },
        roomTitle: 'Cloud Migration',
        roomGoal: 'Migrate all features to PostgreSQL',
        history: [],
        directive: 'Draft the spec',
      }),
    });
    expect(teamResp.status).toBe(200);
    const teamBody = (await teamResp.json()) as { content: string; traceSummary: string };
    expect(teamBody.content).toContain('First bubble');
  });
});
