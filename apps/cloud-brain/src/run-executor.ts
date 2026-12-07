import { createAgent, type Agent, type AgentEvent, type Message } from '@alpha/adk/core';
import { createCodingAgent, type CodingAction, type CodingPolicy } from '@alpha/coding-agent';
import type { BrainEvent, BrainRunRequest, WorkspacePermissionMode } from './contracts';
import type { ModelFactory } from './model-factory';
import { createRemoteHandsBackend } from './remote-hands';

interface ActiveRun {
  readonly controller: AbortController;
  readonly approvals: Map<string, (allow: boolean) => void>;
  agent?: Agent<unknown>;
}

export interface RunExecutorOptions {
  readonly modelFactory: ModelFactory;
  readonly defaultHandsGatewayUrl: string;
  readonly internalToken: string;
  readonly fetch?: typeof globalThis.fetch;
}

function createPermissionPolicy(mode: WorkspacePermissionMode): CodingPolicy {
  return {
    decide(action: CodingAction) {
      if (action.kind === 'read' || action.kind === 'search') return 'allow';
      if (mode === 'full') return action.kind === 'custom' ? 'deny' : 'allow';
      if (mode === 'auto') {
        if (action.kind === 'edit' || action.kind === 'create') return 'allow';
        if (action.kind === 'command') return 'ask';
        return 'deny';
      }
      // mode === 'ask' (default): writes and commands both require approval.
      if (action.kind === 'edit' || action.kind === 'create' || action.kind === 'command') return 'ask';
      return 'deny';
    },
  };
}

export class RunExecutor {
  private readonly active = new Map<string, ActiveRun>();
  private readonly options: RunExecutorOptions;

  constructor(options: RunExecutorOptions) {
    this.options = options;
  }

  cancel(runId: string): boolean {
    const entry = this.active.get(runId);
    if (!entry) return false;
    entry.controller.abort('cancelled');
    for (const resolve of entry.approvals.values()) resolve(false);
    entry.approvals.clear();
    entry.agent?.abort('cancelled');
    return true;
  }

  resolveApproval(runId: string, callId: string, allow: boolean): boolean {
    const entry = this.active.get(runId);
    if (!entry) return false;
    const resolver = entry.approvals.get(callId);
    if (!resolver) return false;
    entry.approvals.delete(callId);
    resolver(allow);
    return true;
  }

  async steer(runId: string, input: string): Promise<boolean> {
    const entry = this.active.get(runId);
    if (!entry?.agent) return false;
    return entry.agent.steer(input);
  }

  async execute(req: BrainRunRequest, emit: (event: BrainEvent) => void, requestSignal?: AbortSignal): Promise<void> {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(requestSignal?.reason ?? 'client_disconnected');
    requestSignal?.addEventListener('abort', onParentAbort, { once: true });

    const entry: ActiveRun = {
      controller,
      approvals: new Map(),
    };
    this.active.set(req.runId, entry);

    const historyMessages: readonly Message[] = req.historyMessages ?? [];
    const baseCount = historyMessages.length;

    let agent: Agent<unknown> | undefined;
    try {
      const model = this.options.modelFactory(req.model);
      const maxSteps = req.maxSteps && req.maxSteps > 0 ? req.maxSteps : 24;

      if (req.workspace) {
        const ws = req.workspace;
        const hands = createRemoteHandsBackend({
          gatewayUrl: req.handsGatewayUrl ?? this.options.defaultHandsGatewayUrl,
          internalToken: this.options.internalToken,
          nodeId: ws.nodeId,
          workspaceId: ws.workspaceId,
          os: ws.os,
          readOnly: ws.readOnly,
          fetch: this.options.fetch,
        });

        agent = (await createCodingAgent({
          model,
          cwd: ws.alias,
          hands,
          instructions: req.systemPrompt,
          projectInstructions: false,
          limits: { maxModelCalls: maxSteps, maxToolCalls: maxSteps * 3 },
          policy: createPermissionPolicy(ws.permissionMode),
          approve: async (action, callCtx) => {
            if (callCtx.signal.aborted) return 'deny';
            emit({
              type: 'approval.required',
              run_id: req.runId,
              call_id: callCtx.callId,
              name: action.call.name,
              preview: action.preview,
              digest: action.digest,
            });

            const allow = await new Promise<boolean>(resolve => {
              const onAbort = () => {
                entry.approvals.delete(callCtx.callId);
                resolve(false);
              };
              callCtx.signal.addEventListener('abort', onAbort, { once: true });
              entry.approvals.set(callCtx.callId, (decision: boolean) => {
                callCtx.signal.removeEventListener('abort', onAbort);
                resolve(decision);
              });
            });

            emit({
              type: 'approval.resolved',
              run_id: req.runId,
              call_id: callCtx.callId,
              allow,
            });
            return allow ? 'allow' : 'deny';
          },
          onEvent: codingEvent => {
            if (codingEvent.type === 'command.output') {
              emit({
                type: 'tool.output',
                run_id: req.runId,
                call_id: codingEvent.callId,
                channel: codingEvent.channel,
                text: codingEvent.text,
              });
            }
          },
        })) as unknown as Agent<unknown>;
      } else {
        agent = await createAgent({
          model,
          instructions: req.systemPrompt || 'You are a helpful cloud AI assistant.',
          limits: { maxModelCalls: maxSteps, maxToolCalls: 0 },
        });
      }

      entry.agent = agent;
      if (historyMessages.length > 0) {
        agent.replaceMessages(historyMessages);
      }

      emit({
        type: 'run.started',
        run_id: req.runId,
        session_id: req.sessionId,
        model: req.model,
      });

      const unsubscribe = agent.subscribe((event: AgentEvent) => {
        switch (event.type) {
          case 'model.delta':
            emit({ type: 'model.delta', run_id: req.runId, text: event.text });
            break;
          case 'tool.start':
            emit({ type: 'tool.started', run_id: req.runId, call_id: event.callId, name: event.name });
            break;
          case 'tool.end':
            emit({ type: 'tool.completed', run_id: req.runId, call_id: event.callId, status: event.execution });
            break;
        }
      });

      try {
        const result = await agent.prompt(req.input, {
          signal: controller.signal,
          requestId: req.requestId,
        });

        const newMessages = agent.state.messages.slice(baseCount);

        if (result.status === 'cancelled') {
          emit({
            type: 'run.cancelled',
            run_id: req.runId,
            text: result.text,
            new_messages: newMessages,
            usage: result.usage,
          });
        } else if (result.status === 'failed') {
          emit({
            type: 'run.failed',
            run_id: req.runId,
            error_code: result.error.code,
            message: result.error.message,
            new_messages: newMessages,
            usage: result.usage,
          });
        } else {
          emit({
            type: 'run.completed',
            run_id: req.runId,
            text: result.text,
            new_messages: newMessages,
            usage: result.usage,
          });
        }
      } finally {
        unsubscribe();
      }
    } catch (cause) {
      const code = (cause as { code?: string })?.code ?? 'BRAIN_EXECUTION_ERROR';
      const message = cause instanceof Error ? cause.message : String(cause);
      const newMessages = agent ? agent.state.messages.slice(baseCount) : [];
      emit({
        type: 'run.failed',
        run_id: req.runId,
        error_code: code,
        message,
        new_messages: newMessages,
      });
    } finally {
      requestSignal?.removeEventListener('abort', onParentAbort);
      for (const resolve of entry.approvals.values()) resolve(false);
      entry.approvals.clear();
      this.active.delete(req.runId);
      if (agent) {
        try { await agent.close(); } catch { /* ignore cleanup errors */ }
      }
    }
  }
}
