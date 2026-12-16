import { timingSafeEqual } from 'node:crypto';
import {
  consolidateMemoryDream,
  discoverModels,
  generateTitle,
  runAlfiTurn,
  runTeamEmployeeTurn,
  runTestMcpServer,
  type AlfiTurnRequest,
  type DiscoverModelsRequest,
  type MemoryDreamRequest,
  type TeamTurnRequest,
  type TestMCPRequest,
  type TitleRequest,
} from './auxiliary';
import type { BrainEvent, BrainRunRequest } from './contracts';
import type { ModelFactory } from './model-factory';
import { RunExecutor, type ApprovalDecision } from './run-executor';

export interface BrainServerOptions {
  readonly hostname?: string;
  readonly port?: number;
  readonly internalToken: string;
  readonly handsGatewayUrl: string;
  readonly modelFactory: ModelFactory;
  readonly fetch?: typeof globalThis.fetch;
}

export interface BrainServerHandle {
  readonly url: string;
  readonly port: number;
  stop(): void;
}

function tokenMatches(provided: string | null, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function startBrainServer(options: BrainServerOptions): BrainServerHandle {
  const executor = new RunExecutor({
    modelFactory: options.modelFactory,
    defaultHandsGatewayUrl: options.handsGatewayUrl,
    internalToken: options.internalToken,
    fetch: options.fetch,
  });

  const server = Bun.serve({
    hostname: options.hostname ?? '127.0.0.1',
    port: options.port ?? 8081,
    idleTimeout: 0,
    async fetch(req: Request): Promise<Response> {
      if (!tokenMatches(req.headers.get('X-Internal-Token'), options.internalToken)) {
        return jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'invalid internal token' } }, 401);
      }

      const url = new URL(req.url);
      const path = url.pathname;

      if (req.method === 'GET' && path === '/internal/healthz') {
        return jsonResponse({ status: 'ok', service: 'cloud-brain' });
      }

      if (req.method === 'POST' && path === '/internal/runs') {
        let payload: BrainRunRequest;
        try {
          payload = (await req.json()) as BrainRunRequest;
        } catch {
          return jsonResponse({ error: { code: 'INVALID_ARGUMENT', message: 'invalid json body' } }, 400);
        }
        if (!payload.runId || !payload.sessionId || !payload.model || !payload.input) {
          return jsonResponse({ error: { code: 'INVALID_ARGUMENT', message: 'runId, sessionId, model, and input are required' } }, 400);
        }

        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const emit = (event: BrainEvent) => {
              try {
                controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
              } catch {
                // Stream already closed by caller.
              }
            };
            void executor.execute(payload, emit, req.signal).finally(() => {
              try { controller.close(); } catch { /* ignore */ }
            });
          },
          cancel() {
            executor.cancel(payload.runId);
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'application/x-ndjson',
            'Cache-Control': 'no-cache',
            'X-Accel-Buffering': 'no',
          },
        });
      }

      const cancelMatch = /^\/internal\/runs\/([^/]+)\/cancel$/.exec(path);
      if (req.method === 'POST' && cancelMatch) {
        const cancelled = executor.cancel(decodeURIComponent(cancelMatch[1]));
        return jsonResponse({ ok: true, cancelled });
      }

      const approvalMatch = /^\/internal\/runs\/([^/]+)\/approvals\/([^/]+)$/.exec(path);
      if (req.method === 'POST' && approvalMatch) {
        const body = (await req.json().catch(() => ({}))) as Partial<ApprovalDecision>;
        if (typeof body.allow !== 'boolean') {
          return jsonResponse({ error: { code: 'INVALID_ARGUMENT', message: 'allow boolean is required' } }, 400);
        }
        const resolved = executor.resolveApproval(
          decodeURIComponent(approvalMatch[1]),
          decodeURIComponent(approvalMatch[2]),
          { allow: body.allow, scope: body.scope, rule: body.rule },
        );
        return jsonResponse({ ok: true, resolved }, resolved ? 200 : 404);
      }

      const steerMatch = /^\/internal\/runs\/([^/]+)\/steer$/.exec(path);
      if (req.method === 'POST' && steerMatch) {
        const body = (await req.json().catch(() => ({}))) as { input?: string };
        if (!body.input) {
          return jsonResponse({ error: { code: 'INVALID_ARGUMENT', message: 'input is required' } }, 400);
        }
        const accepted = await executor.steer(decodeURIComponent(steerMatch[1]), body.input);
        return jsonResponse({ ok: true, accepted });
      }

      if (req.method === 'POST' && path === '/internal/title') {
        const body = (await req.json().catch(() => ({}))) as TitleRequest;
        if (!body.model || !body.input) {
          return jsonResponse({ error: { code: 'INVALID_ARGUMENT', message: 'model and input are required' } }, 400);
        }
        const title = await generateTitle(options.modelFactory, body);
        return jsonResponse({ title });
      }

      if (req.method === 'POST' && path === '/internal/providers/discover') {
        const body = (await req.json().catch(() => ({}))) as DiscoverModelsRequest;
        if (!body.baseURL) {
          return jsonResponse({ error: { code: 'INVALID_ARGUMENT', message: 'baseURL is required' } }, 400);
        }
        const models = await discoverModels(body, options.fetch);
        return jsonResponse({ models });
      }

      if (req.method === 'POST' && path === '/internal/mcp/test') {
        const body = (await req.json().catch(() => ({}))) as TestMCPRequest;
        if (!body.name || !body.url) {
          return jsonResponse({ error: { code: 'INVALID_ARGUMENT', message: 'name and url are required' } }, 400);
        }
        try {
          const status = await runTestMcpServer(body);
          return jsonResponse({ status });
        } catch (err) {
          return jsonResponse({
            status: {
              name: body.name,
              transport: 'http',
              state: 'error',
              error: err instanceof Error ? err.message : String(err),
              tools: [],
            },
          });
        }
      }

      if (req.method === 'POST' && path === '/internal/alfi/run') {
        const body = (await req.json().catch(() => ({}))) as AlfiTurnRequest;
        if (!body.model || !body.input) {
          return jsonResponse({ error: { code: 'INVALID_ARGUMENT', message: 'model and input are required' } }, 400);
        }
        try {
          const res = await runAlfiTurn(options.modelFactory, body);
          return jsonResponse(res);
        } catch (err) {
          return jsonResponse({ error: { code: 'ALFI_ERROR', message: err instanceof Error ? err.message : String(err) } }, 500);
        }
      }

      if (req.method === 'POST' && path === '/internal/teams/turn') {
        const body = (await req.json().catch(() => ({}))) as Omit<TeamTurnRequest, 'internalToken'>;
        if (!body.model || !body.employee || !body.directive) {
          return jsonResponse({ error: { code: 'INVALID_ARGUMENT', message: 'model, employee, and directive are required' } }, 400);
        }
        try {
          const res = await runTeamEmployeeTurn(
            options.modelFactory,
            {
              ...body,
              handsGatewayUrl: body.handsGatewayUrl ?? options.handsGatewayUrl,
              internalToken: options.internalToken,
            },
            options.fetch,
          );
          return jsonResponse(res);
        } catch (err) {
          return jsonResponse({ error: { code: 'TEAMS_ERROR', message: err instanceof Error ? err.message : String(err) } }, 500);
        }
      }

      if (req.method === 'POST' && path === '/internal/memory/dream') {
        const body = (await req.json().catch(() => ({}))) as MemoryDreamRequest;
        if (!body.model) {
          return jsonResponse({ error: { code: 'INVALID_ARGUMENT', message: 'model is required' } }, 400);
        }
        try {
          const topics = await consolidateMemoryDream(options.modelFactory, body);
          return jsonResponse({ topics });
        } catch (err) {
          return jsonResponse({ error: { code: 'DREAM_ERROR', message: err instanceof Error ? err.message : String(err) } }, 500);
        }
      }

      return jsonResponse({ error: { code: 'NOT_FOUND', message: 'route not found' } }, 404);
    },
  });

  const boundPort = server.port ?? options.port ?? 8081;
  return {
    url: `http://${options.hostname ?? '127.0.0.1'}:${boundPort}`,
    port: boundPort,
    stop() {
      void server.stop(true);
    },
  };
}
