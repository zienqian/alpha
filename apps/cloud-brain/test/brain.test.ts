import { describe, expect, test } from 'bun:test';
import type { GenerateInput, GenerateResult, LanguageModel, StreamEvent } from '@alpha/provider';
import type { BrainEvent } from '../src/contracts';
import { startBrainServer } from '../src/server';

function createMockModel(turns: readonly GenerateResult[]): LanguageModel {
  let idx = 0;
  return {
    provider: 'mock',
    modelId: 'mock-model',
    async generate(_input: GenerateInput): Promise<GenerateResult> {
      const next = turns[Math.min(idx++, turns.length - 1)];
      return next;
    },
    async *stream(_input: GenerateInput): AsyncGenerator<StreamEvent> {
      const next = turns[Math.min(idx++, turns.length - 1)];
      if (next.text) {
        yield { type: 'text-delta', text: next.text };
      }
      for (const tc of next.toolCalls) {
        yield { type: 'tool-call', toolCall: tc };
      }
      yield { type: 'finish', result: next };
    },
  };
}

async function readNDJSON(resp: Response, onEvent?: (event: BrainEvent) => Promise<void> | void): Promise<BrainEvent[]> {
  const events: BrainEvent[] = [];
  const reader = resp.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const evt = JSON.parse(line) as BrainEvent;
        events.push(evt);
        await onEvent?.(evt);
      }
      nl = buf.indexOf('\n');
    }
  }
  return events;
}

describe('cloud-brain server', () => {
  test('rejects missing or wrong internal token', async () => {
    const srv = startBrainServer({
      port: 0,
      internalToken: 'secret-token',
      handsGatewayUrl: 'http://127.0.0.1:9',
      modelFactory: () => createMockModel([]),
    });
    try {
      const resp = await fetch(`${srv.url}/internal/healthz`);
      expect(resp.status).toBe(401);

      const ok = await fetch(`${srv.url}/internal/healthz`, {
        headers: { 'X-Internal-Token': 'secret-token' },
      });
      expect(ok.status).toBe(200);
    } finally {
      srv.stop();
    }
  });

  test('executes pure cloud chat without workspace and returns new_messages', async () => {
    const srv = startBrainServer({
      port: 0,
      internalToken: 'secret-token',
      handsGatewayUrl: 'http://127.0.0.1:9',
      modelFactory: () => createMockModel([
        {
          outcome: 'completed',
          text: 'Hello from cloud brain!',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 12, outputTokens: 6 },
        },
      ]),
    });

    try {
      const resp = await fetch(`${srv.url}/internal/runs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Token': 'secret-token',
        },
        body: JSON.stringify({
          runId: 'run-chat-1',
          sessionId: 'sess-1',
          requestId: 'req-1',
          model: 'mock-model',
          input: 'Say hi',
        }),
      });
      expect(resp.status).toBe(200);

      const events = await readNDJSON(resp);
      expect(events.some(e => e.type === 'run.started')).toBe(true);
      expect(events.some(e => e.type === 'model.delta' && e.text === 'Hello from cloud brain!')).toBe(true);
      const completed = events.find(e => e.type === 'run.completed');
      expect(completed).toBeDefined();
      if (completed && completed.type === 'run.completed') {
        expect(completed.text).toBe('Hello from cloud brain!');
        expect(completed.new_messages.length).toBe(2);
        expect(completed.usage?.inputTokens).toBe(12);
        expect(completed.usage?.outputTokens).toBe(6);
      }
    } finally {
      srv.stop();
    }
  });

  test('runs remote Hands tools with approval pause/resume and streaming command output', async () => {
    const token = 'secret-token';
    // Fake Go HandsGateway server
    const fakeGateway = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req: Request): Promise<Response> {
        const url = new URL(req.url);
        if (url.pathname === '/internal/hands/rpc') {
          const body = (await req.json()) as { method: string; params: { path?: string } };
          if (body.method === 'fs.read' && body.params.path === 'README.md') {
            return new Response(JSON.stringify({
              ok: true,
              result: { path: 'README.md', content: '# Alpha\n', revision: 'rev-1', size: 8 },
            }), { headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({ ok: false, error: { code: 'FILE_NOT_FOUND', message: 'not found' } }));
        }
        if (url.pathname === '/internal/hands/exec') {
          const ndjson = [
            JSON.stringify({ type: 'stream', channel: 'stdout', data: 'all tests passed\n' }),
            JSON.stringify({ type: 'result', ok: true, result: { exit_code: 0, stdout: 'all tests passed\n', stderr: '', truncated: false, output_incomplete: false } }),
          ].join('\n') + '\n';
          return new Response(ndjson, { headers: { 'Content-Type': 'application/x-ndjson' } });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const brain = startBrainServer({
      port: 0,
      internalToken: token,
      handsGatewayUrl: `http://127.0.0.1:${fakeGateway.port}`,
      modelFactory: () => createMockModel([
        {
          outcome: 'tool_calls',
          text: '',
          toolCalls: [{ id: 'call-read-1', name: 'read_file', arguments: { path: 'README.md' } }],
          finishReason: 'tool_calls',
          usage: { inputTokens: 10, outputTokens: 5 },
        },
        {
          outcome: 'tool_calls',
          text: '',
          toolCalls: [{ id: 'call-exec-1', name: 'run_command', arguments: { command: 'go test ./...', description: 'Run tests' } }],
          finishReason: 'tool_calls',
          usage: { inputTokens: 20, outputTokens: 8 },
        },
        {
          outcome: 'completed',
          text: 'Verified README and tests passed.',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 30, outputTokens: 10 },
        },
      ]),
    });

    try {
      const resp = await fetch(`${brain.url}/internal/runs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Token': token,
        },
        body: JSON.stringify({
          runId: 'run-tools-1',
          sessionId: 'sess-2',
          requestId: 'req-2',
          model: 'mock-model',
          input: 'Inspect README and run tests',
          workspace: {
            nodeId: 'node-1',
            workspaceId: 'alpha',
            alias: 'alpha',
            readOnly: false,
            permissionMode: 'ask',
            os: 'windows',
          },
        }),
      });
      expect(resp.status).toBe(200);

      let sawApproval = false;
      const events = await readNDJSON(resp, async evt => {
        if (evt.type === 'approval.required') {
          sawApproval = true;
          const approveResp = await fetch(`${brain.url}/internal/runs/${evt.run_id}/approvals/${evt.call_id}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Internal-Token': token,
            },
            body: JSON.stringify({ allow: true }),
          });
          expect(approveResp.status).toBe(200);
        }
      });

      expect(sawApproval).toBe(true);
      expect(events.some(e => e.type === 'approval.resolved' && e.allow)).toBe(true);
      expect(events.some(e => e.type === 'tool.output' && e.text.includes('all tests passed'))).toBe(true);
      const completed = events.find(e => e.type === 'run.completed');
      expect(completed).toBeDefined();
      if (completed && completed.type === 'run.completed') {
        expect(completed.text).toBe('Verified README and tests passed.');
        expect(completed.new_messages.length).toBeGreaterThanOrEqual(4);
      }
    } finally {
      brain.stop();
      void fakeGateway.stop(true);
    }
  });
});
