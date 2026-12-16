import { createAgent, type Agent, type AgentEvent, type Json, type Message, type Plugin } from '@alpha/adk/core';
import { createContextManager, type ContextCheckpoint } from '@alpha/adk-context';
import { createMemoryTraceStore, createTracePlugin, createTraceService } from '@alpha/adk-trace';
import {
  connectMcpServers,
  createCodingAgent,
  updatePlanTool,
  type CodingAction,
  type CodingContext,
  type McpHttpServerConfig,
  type McpSessionManager,
  type SessionPlan,
} from '@alpha/coding-agent';
import { estimateUsageCost } from '@alpha/provider';
import type { BrainEvent, BrainRunRequest, BrainUsage } from './contracts';
import { wrapModelWithRuntimeOptions, type ModelFactory } from './model-factory';
import { createCloudPermissionPolicy, suggestRuleForAction } from './permissions';
import { createRemoteHandsBackend } from './remote-hands';
import { handleSlashCommand } from './slash-commands';

export interface ApprovalDecision {
  readonly allow: boolean;
  readonly scope?: 'once' | 'session' | 'always';
  readonly rule?: string;
}

interface ActiveRun {
  readonly controller: AbortController;
  readonly approvals: Map<string, (decision: ApprovalDecision) => void>;
  readonly sessionAllows: Set<string>;
  agent?: Agent<unknown>;
}

export interface RunExecutorOptions {
  readonly modelFactory: ModelFactory;
  readonly defaultHandsGatewayUrl: string;
  readonly internalToken: string;
  readonly fetch?: typeof globalThis.fetch;
}

function buildSystemInstructions(req: BrainRunRequest): string {
  const sections: string[] = [];
  if (req.systemPrompt?.trim()) {
    sections.push(req.systemPrompt.trim());
  }
  if (req.globalInstructions?.trim()) {
    sections.push(`# User Global Instructions\n${req.globalInstructions.trim()}`);
  }
  if (req.memoryEnabled && req.memoryEntries && req.memoryEntries.length > 0) {
    const memLines = req.memoryEntries.slice(0, 40).map(
      m => `- [${m.scopeType}/${m.slug}] **${m.name || m.slug}**: ${m.description || m.body.slice(0, 200)}`,
    );
    sections.push(`# Long-Term Memory Index\n${memLines.join('\n')}`);
  }
  if (req.skills && req.skills.length > 0) {
    const modelSkills = req.skills.filter(s => !s.disableModelInvocation);
    if (modelSkills.length > 0) {
      const skillLines = modelSkills.map(s => `- **${s.name}**: ${s.description}`);
      sections.push(`# Available Skills\nYou can follow these enabled skills when relevant:\n${skillLines.join('\n')}`);
    }
  }
  return sections.join('\n\n');
}

function createPlanModePlugin(active: boolean): Plugin<CodingContext<undefined>> {
  return {
    id: 'cloud-brain/plan-mode',
    apiVersion: 1,
    setup(api) {
      if (!active) return;
      api.hook('beforeModel', messages => [
        {
          id: `cloud-plan-mode:${crypto.randomUUID()}`,
          role: 'user',
          content:
            'System directive: Plan mode (read-only) is currently active. Do NOT modify files, create files, or run mutating commands. Explore and inspect the codebase using read-only tools (including delegate_task with profile="explore"), maintain a structured plan via update_plan when helpful, analyze trade-offs, and present a clear step-by-step plan for user approval before switching to Build mode.',
        },
        ...messages,
      ]);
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
    for (const resolve of entry.approvals.values()) resolve({ allow: false });
    entry.approvals.clear();
    entry.agent?.abort('cancelled');
    return true;
  }

  resolveApproval(runId: string, callId: string, decision: boolean | ApprovalDecision): boolean {
    const entry = this.active.get(runId);
    if (!entry) return false;
    const resolver = entry.approvals.get(callId);
    if (!resolver) return false;
    entry.approvals.delete(callId);
    const normalized: ApprovalDecision = typeof decision === 'boolean' ? { allow: decision } : decision;
    if (normalized.allow && (normalized.scope === 'session' || normalized.scope === 'always') && normalized.rule) {
      entry.sessionAllows.add(normalized.rule);
    }
    resolver(normalized);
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
      sessionAllows: new Set<string>(),
    };
    this.active.set(req.runId, entry);

    const historyMessages: readonly Message[] = req.historyMessages ?? [];
    const baseCount = historyMessages.length;
    const turnIndex = req.turnIndex ?? 1;

    let agent: Agent<unknown> | undefined;
    let mcpSession: McpSessionManager<undefined> | undefined;
    const traceService = createTraceService({ store: createMemoryTraceStore() });
    const traceScope = { namespace: req.workspace?.workspaceId ?? 'cloud', sessionId: req.sessionId };

    try {
      // 1. Handle local-parity slash commands before invoking the LLM.
      let effectiveInput = req.input;
      const isCompactCmd = req.input.trim().toLowerCase() === '/compact' || req.input.trim().toLowerCase().startsWith('/compact ');
      if (!isCompactCmd) {
        const slash = handleSlashCommand(req, emit);
        if (slash.handled && !slash.expandedPrompt) {
          emit({
            type: 'run.started',
            run_id: req.runId,
            session_id: req.sessionId,
            model: req.model,
          });
          emit({ type: 'model.delta', run_id: req.runId, text: slash.text });
          const userMsg: Message = { id: crypto.randomUUID(), role: 'user', content: req.input };
          const assistantMsg: Message = {
            id: crypto.randomUUID(),
            role: 'assistant',
            text: slash.text,
            toolCalls: [],
            outcome: 'completed',
            finishReason: 'stop',
          };
          emit({
            type: 'run.completed',
            run_id: req.runId,
            text: slash.text,
            new_messages: [userMsg, assistantMsg],
          });
          return;
        }
        if (slash.handled && slash.expandedPrompt) {
          effectiveInput = slash.expandedPrompt;
        }
      }

      const rawModel = this.options.modelFactory(req.model, req.provider);
      const model = wrapModelWithRuntimeOptions(rawModel, {
        reasoningEffort: req.reasoningEffort,
        attachments: req.attachments,
      });
      const maxSteps = req.maxSteps && req.maxSteps > 0 ? req.maxSteps : 24;
      const instructions = buildSystemInstructions(req);

      // 2. Context manager (tracks token budgets & supports /compact + auto-compaction).
      let storedCheckpoint: ContextCheckpoint | undefined;
      if (req.contextCheckpointJson) {
        try {
          storedCheckpoint = JSON.parse(req.contextCheckpointJson) as ContextCheckpoint;
        } catch {
          storedCheckpoint = undefined;
        }
      }
      const contextManager = createContextManager({
        namespace: traceScope.namespace,
        sessionId: req.sessionId,
        contextWindow: req.provider?.contextWindow ?? model.metadata?.contextWindow,
        maxOutputTokens: req.provider?.maxOutputTokens ?? model.metadata?.maxTokens,
        auto: true,
        store: {
          async read() {
            return storedCheckpoint;
          },
          async write(value) {
            storedCheckpoint = value;
            emit({
              type: 'context.checkpoint',
              run_id: req.runId,
              payload_json: JSON.stringify(value),
            });
            return true;
          },
        },
        onEvent(ctxEvt) {
          emit({
            type: 'context.usage',
            run_id: req.runId,
            usage: ctxEvt as unknown as Json,
          });
        },
        onBeforeCompact(ev) {
          if (req.memoryEnabled && ev.messages.length > 0) {
            const snippet = ev.messages
              .slice(-8)
              .map(m => {
                if (m.role === 'user') return `user: ${m.content.slice(0, 300)}`;
                if (m.role === 'assistant') return `assistant: ${m.text.slice(0, 300)}`;
                return `${m.role}`;
              })
              .join('\n');
            emit({
              type: 'memory.action',
              run_id: req.runId,
              action: 'rollout',
              scope_type: req.workspace ? 'project' : 'user',
              content: snippet,
            });
          }
        },
      });
      await contextManager.load();

      // 3. Connect enabled HTTP MCP servers (fail-open so a broken MCP never blocks coding).
      const httpMcpConfigs: McpHttpServerConfig[] = (req.mcpServers ?? [])
        .filter(s => s.transport === 'http' && Boolean(s.url))
        .map(s => {
          const headers = s.headers ?? {};
          return {
            name: s.name,
            transport: 'http' as const,
            url: s.url!,
            headers,
            headerKeys: Object.keys(headers),
            scope: 'user' as const,
            sourcePath: 'cloud-postgres',
          };
        });
      if (httpMcpConfigs.length > 0) {
        try {
          mcpSession = await connectMcpServers(httpMcpConfigs, {
            cwd: req.workspace?.alias ?? '.',
            signal: controller.signal,
          });
        } catch {
          // Fail-open on MCP connection issues.
        }
      }

      const tracePlugin = createTracePlugin<CodingContext<undefined>>({ service: traceService, scope: traceScope });
      const contextPlugin = contextManager.plugin<CodingContext<undefined>>();

      // 4. Budget guard plugin (enforces per-run maxBudgetUsd via model usage observation).
      let cumulativeUsd = 0;
      const guardedModel = req.maxBudgetUsd && req.maxBudgetUsd > 0
        ? {
            provider: model.provider,
            modelId: model.modelId,
            metadata: model.metadata,
            async generate(input: Parameters<typeof model.generate>[0]) {
              const res = await model.generate(input);
              if (res.usage) {
                const est = estimateUsageCost(req.model, {
                  inputTokens: res.usage.inputTokens ?? 0,
                  outputTokens: res.usage.outputTokens ?? 0,
                });
                if (est) {
                  cumulativeUsd += est.totalUsd;
                  if (cumulativeUsd > req.maxBudgetUsd!) controller.abort('BUDGET_EXCEEDED');
                }
              }
              return res;
            },
            async *stream(input: Parameters<typeof model.stream>[0]) {
              for await (const chunk of model.stream(input)) {
                if (chunk.type === 'finish' && chunk.result.usage) {
                  const est = estimateUsageCost(req.model, {
                    inputTokens: chunk.result.usage.inputTokens ?? 0,
                    outputTokens: chunk.result.usage.outputTokens ?? 0,
                  });
                  if (est) {
                    cumulativeUsd += est.totalUsd;
                    if (cumulativeUsd > req.maxBudgetUsd!) controller.abort('BUDGET_EXCEEDED');
                  }
                }
                yield chunk;
              }
            },
          }
        : model;

      const permissionMode = req.permissionMode ?? req.workspace?.permissionMode ?? 'ask';
      const interactionMode = req.interactionMode ?? 'default';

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

        // Read remote AGENTS.md / CLAUDE.md via RemoteHands for project-level instructions parity.
        let projectInstructionsBlock = '';
        for (const candidate of ['AGENTS.md', 'CLAUDE.md']) {
          try {
            const snap = await hands.readFile(candidate, controller.signal, 32_768);
            if (snap?.content?.trim()) {
              projectInstructionsBlock = `\n\n# Project Instructions (${candidate})\n${snap.content.trim()}`;
              break;
            }
          } catch {
            // Optional file.
          }
        }

        const extraTools = [
          updatePlanTool as never,
          ...(mcpSession ? (mcpSession.tools as never[]) : []),
        ];

        agent = (await createCodingAgent({
          model: guardedModel,
          cwd: ws.alias,
          hands,
          instructions: instructions + projectInstructionsBlock,
          projectInstructions: false,
          initialPlan: req.initialPlan ?? null,
          subagents: req.subagents !== false,
          extraTools,
          plugins: [
            createPlanModePlugin(interactionMode === 'plan'),
            tracePlugin,
            contextPlugin,
          ],
          limits: { maxModelCalls: maxSteps, maxToolCalls: maxSteps * 4 },
          policy: createCloudPermissionPolicy({
            mode: permissionMode,
            interactionMode,
            rules: req.permissionRules,
            sessionAllows: entry.sessionAllows,
          }),
          approve: async (action: CodingAction, callCtx) => {
            if (callCtx.signal.aborted) return 'deny';
            const suggestedRule = suggestRuleForAction(action);
            emit({
              type: 'approval.required',
              run_id: req.runId,
              call_id: callCtx.callId,
              name: action.call.name,
              preview: action.preview,
              digest: action.digest,
              ...(suggestedRule ? { suggested_rule: suggestedRule } : {}),
            });

            const decision = await new Promise<ApprovalDecision>(resolve => {
              const onAbort = () => {
                entry.approvals.delete(callCtx.callId);
                resolve({ allow: false });
              };
              callCtx.signal.addEventListener('abort', onAbort, { once: true });
              entry.approvals.set(callCtx.callId, (dec: ApprovalDecision) => {
                callCtx.signal.removeEventListener('abort', onAbort);
                resolve(dec);
              });
            });

            emit({
              type: 'approval.resolved',
              run_id: req.runId,
              call_id: callCtx.callId,
              allow: decision.allow,
              ...(decision.scope ? { scope: decision.scope } : {}),
              ...(decision.rule ? { rule: decision.rule } : {}),
            });
            return decision.allow ? 'allow' : 'deny';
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
            } else if (codingEvent.type === 'file.changed') {
              emit({
                type: 'file.changed',
                run_id: req.runId,
                call_id: codingEvent.callId,
                turn_index: turnIndex,
                path: codingEvent.path,
                before_revision: codingEvent.beforeRevision,
                after_revision: codingEvent.afterRevision,
                before_content: codingEvent.beforeContent,
                after_content: codingEvent.afterContent,
              });
            } else if (codingEvent.type === 'plan.updated') {
              emit({
                type: 'plan.updated',
                run_id: req.runId,
                plan: codingEvent.plan as SessionPlan,
              });
            } else if (codingEvent.type === 'subagent.start') {
              emit({
                type: 'tool.subagent',
                run_id: req.runId,
                call_id: codingEvent.callId,
                subagent: {
                  profile: codingEvent.profile,
                  status: 'running',
                  description: codingEvent.description,
                  modelCalls: 0,
                  toolCalls: 0,
                },
              });
            } else if (codingEvent.type === 'subagent.progress') {
              emit({
                type: 'tool.subagent',
                run_id: req.runId,
                call_id: codingEvent.callId,
                subagent: {
                  profile: codingEvent.profile,
                  status: 'running',
                  description: codingEvent.description,
                  currentTool: codingEvent.currentTool,
                  modelCalls: codingEvent.modelCalls,
                  toolCalls: codingEvent.toolCalls,
                  filesChanged: codingEvent.filesChanged,
                },
              });
            } else if (codingEvent.type === 'subagent.end') {
              emit({
                type: 'tool.subagent',
                run_id: req.runId,
                call_id: codingEvent.callId,
                subagent: {
                  profile: codingEvent.profile,
                  status: codingEvent.status,
                  description: codingEvent.description,
                  modelCalls: codingEvent.stats.modelCalls,
                  toolCalls: codingEvent.stats.toolCalls,
                  filesChanged: codingEvent.stats.filesChanged,
                  durationMs: codingEvent.stats.durationMs,
                  totalTokens: codingEvent.stats.usage?.totalTokens,
                  stats: codingEvent.stats,
                },
              });
            }
          },
        })) as unknown as Agent<unknown>;
      } else {
        agent = await createAgent({
          model: guardedModel,
          instructions: instructions || 'You are AlphaCode Cloud AI Assistant.',
          limits: { maxModelCalls: maxSteps, maxToolCalls: mcpSession ? maxSteps * 3 : 0 },
          ...(mcpSession ? { tools: mcpSession.tools as never[] } : {}),
          plugins: [
            createTracePlugin<undefined>({ service: traceService, scope: traceScope }),
            contextManager.plugin<undefined>(),
          ],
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

      // Handle manual /compact command via agent context compaction.
      if (isCompactCmd) {
        const focus = req.input.trim().slice('/compact'.length).trim() || undefined;
        let compactMsg = 'Context compacted successfully.';
        try {
          const maybeCompact = (agent as unknown as { compact?: (opts?: { focus?: string; signal?: AbortSignal }) => Promise<void> }).compact;
          if (typeof maybeCompact === 'function') {
            await maybeCompact({ focus, signal: controller.signal });
          } else {
            compactMsg = 'Context compaction requested (history already within budget).';
          }
        } catch (err) {
          compactMsg = `Context compaction skipped: ${err instanceof Error ? err.message : String(err)}`;
        }
        emit({ type: 'local.result', run_id: req.runId, kind: 'compact', text: compactMsg });
        emit({ type: 'model.delta', run_id: req.runId, text: compactMsg });
        emit({
          type: 'run.completed',
          run_id: req.runId,
          text: compactMsg,
          new_messages: [],
        });
        return;
      }

      const unsubscribe = agent.subscribe((event: AgentEvent) => {
        switch (event.type) {
          case 'model.delta':
            emit({ type: 'model.delta', run_id: req.runId, text: event.text });
            break;
          case 'model.activity':
            emit({
              type: 'model.activity',
              run_id: req.runId,
              kind: event.kind,
              bytes: event.bytes,
              ...(event.toolName ? { tool_name: event.toolName } : {}),
            });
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
        const result = await agent.prompt(effectiveInput, {
          signal: controller.signal,
          requestId: req.requestId,
        });

        const newMessages = agent.state.messages.slice(baseCount);
        await contextManager.persist(agent.state.messages);

        // Compute cost enrichment from @alpha/provider pricing table.
        let enrichedUsage: BrainUsage | undefined;
        if (result.usage) {
          const est = estimateUsageCost(req.model, {
            inputTokens: result.usage.inputTokens,
            outputTokens: result.usage.outputTokens,
          });
          enrichedUsage = {
            ...result.usage,
            ...(est ? { costUsd: est.totalUsd, cacheSavingsUsd: est.cacheSavingsUsd } : {}),
          };
        }

        // Flush and emit full @alpha/adk-trace snapshot for PostgreSQL persistence.
        try {
          await traceService.flush();
          const traceList = await traceService.list(traceScope, { limit: 1 });
          if (traceList.items.length > 0) {
            const latest = traceList.items[0];
            const snap = await traceService.get(traceScope, latest.traceId);
            if (snap) {
              const traceStatus = (snap.summary as { runStatus?: string; status?: string }).runStatus
                ?? (snap.summary as { status?: string }).status
                ?? 'completed';
              emit({
                type: 'trace.snapshot',
                run_id: req.runId,
                trace_id: snap.summary.traceId,
                status: traceStatus,
                summary: snap.summary as unknown as Json,
                body: snap as unknown as Json,
                spans: (snap.spans ?? []) as unknown as Json,
              });
            }
          }
        } catch {
          // Traces are fail-open.
        }

        if (result.status === 'cancelled') {
          emit({
            type: 'run.cancelled',
            run_id: req.runId,
            text: result.text,
            new_messages: newMessages,
            usage: enrichedUsage,
          });
        } else if (result.status === 'failed') {
          emit({
            type: 'run.failed',
            run_id: req.runId,
            error_code: result.error.code,
            message: result.error.message,
            new_messages: newMessages,
            usage: enrichedUsage,
          });
        } else {
          emit({
            type: 'run.completed',
            run_id: req.runId,
            text: result.text,
            new_messages: newMessages,
            usage: enrichedUsage,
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
      for (const resolve of entry.approvals.values()) resolve({ allow: false });
      entry.approvals.clear();
      this.active.delete(req.runId);
      if (mcpSession) {
        try { await mcpSession.close(); } catch { /* ignore */ }
      }
      if (agent) {
        try { await agent.close(); } catch { /* ignore cleanup errors */ }
      }
      try { await traceService.close(); } catch { /* ignore */ }
    }
  }
}
