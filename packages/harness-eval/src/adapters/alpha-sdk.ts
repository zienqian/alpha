import { randomUUID } from 'node:crypto';
import type { Message } from '@alpha/adk/core';
import { createMemoryArtifactStore } from '@alpha/adk-artifact';
import { createContextManager, createContextReader, type ContextEvent, type MicroPruneOptions } from '@alpha/adk-context';
import { createMemoryTraceStore, createTracePlugin, createTraceService } from '@alpha/adk-trace';
import {
  createCodingAgent,
  createFileTool,
  editFileTool,
  readContextTool,
  readFileTool,
  runCommandTool,
  type CodingContext,
  type LoopGuardIntervention,
  type LoopGuardOptions,
} from '@alpha/coding-agent';
import { createProvider, estimateUsageCost, type Credential, type LanguageModel, type ThinkingLevel } from '@alpha/provider';
import type {
  ContextManagementTelemetry,
  HarnessAdapter,
  HarnessRunContext,
  HarnessRunOutput,
  LoopGuardTelemetry,
  NormalizedToolEvent,
  NormalizedToolKind,
} from '../contracts';

export type AlphaProviderAdapterKind = 'openai-responses' | 'openai-completions' | 'anthropic-messages';

export type AlphaToolsPreset = 'default' | 'bash-only' | 'bash-edit';

export interface AlphaSdkAdapterOptions {
  readonly label?: string;
  readonly variant?: string;
  readonly toolsPreset?: AlphaToolsPreset;
  readonly modelId: string;
  /** Either supply a pre-built LanguageModel (useful for mock/testing) or provider connection options. */
  readonly model?: LanguageModel;
  readonly adapter?: AlphaProviderAdapterKind;
  readonly baseURL?: string;
  readonly apiKeyEnv?: string;
  readonly apiKeyValue?: string;
  readonly noAuth?: boolean;
  /** Context window size in tokens when model metadata does not specify one (default: undefined unless task overrides). */
  readonly contextWindow?: number;
  /** Enable/disable or configure zero-cost tool-result microcompaction. Defaults to true. */
  readonly microPrune?: boolean | MicroPruneOptions;
  readonly maxOutputTokens?: number;
  readonly thinkingLevel?: ThinkingLevel;
  readonly maxModelCalls?: number | null;
  readonly maxToolCalls?: number | null;
  readonly loopGuard?: false | LoopGuardOptions;
}

function mapAlphaToolKind(name: string): NormalizedToolKind {
  switch (name) {
    case 'read_file': return 'read';
    case 'edit_file': return 'edit';
    case 'create_file': return 'create';
    case 'search': return 'search';
    case 'list_files': return 'list';
    case 'run_command': return 'command';
    case 'read_context': return 'context';
    default: return 'other';
  }
}

export function extractAlphaToolEvents(messages: readonly Message[], durationByCallId?: ReadonlyMap<string, number>): NormalizedToolEvent[] {
  const resultsByKey = new Map<string, { content: string; execution: string }>();
  for (const msg of messages) {
    if (msg.role === 'toolResult') {
      resultsByKey.set(`${msg.assistantId}:${msg.callId}`, { content: msg.content, execution: msg.execution });
    }
  }

  const events: NormalizedToolEvent[] = [];
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue;
    for (const call of msg.toolCalls) {
      const res = resultsByKey.get(`${msg.id}:${call.id}`);
      const args = call.arguments as Record<string, unknown>;
      const targetPath = typeof args.path === 'string' ? args.path : undefined;
      const command = typeof args.command === 'string' ? args.command : undefined;
      const startLine = typeof args.startLine === 'number' ? args.startLine : 1;
      const lineCount = typeof args.lineCount === 'number' ? args.lineCount : 200;
      const readRange = call.name === 'read_file'
        ? { startLine, endLine: startLine + lineCount - 1 }
        : undefined;

      let status: NormalizedToolEvent['status'] = 'unknown';
      let errorCode: string | undefined;

      if (res) {
        if (res.execution === 'denied') {
          status = 'denied';
          errorCode = 'DENIED';
          try {
            const parsed = JSON.parse(res.content) as { ok?: boolean; code?: string };
            if (parsed && typeof parsed === 'object' && parsed.ok === false && typeof parsed.code === 'string') {
              errorCode = parsed.code;
            }
          } catch {
            // Keep default DENIED code when content is not structured JSON.
          }
        } else if (res.execution === 'failed' || res.execution === 'outcome_unknown') {
          status = 'error';
          errorCode = res.execution.toUpperCase();
        } else if (res.execution === 'succeeded') {
          try {
            const parsed = JSON.parse(res.content) as { ok?: boolean; code?: string };
            if (parsed && typeof parsed === 'object' && parsed.ok === false) {
              status = 'error';
              errorCode = typeof parsed.code === 'string' ? parsed.code : 'TOOL_ERROR';
            } else {
              status = 'ok';
            }
          } catch {
            status = 'ok';
          }
        }
      }

      events.push({
        index: events.length,
        rawName: call.name,
        kind: mapAlphaToolKind(call.name),
        targetPath,
        ...(readRange ? { readRange } : {}),
        command,
        status,
        errorCode,
        durationMs: durationByCallId?.get(call.id),
        outputBytes: res ? new TextEncoder().encode(res.content).length : undefined,
      });
    }
  }
  return events;
}

function buildLanguageModel(options: AlphaSdkAdapterOptions): LanguageModel {
  if (options.model) return options.model;
  const adapter = options.adapter ?? 'openai-responses';
  const apiKey: Credential = options.apiKeyValue
    ? { value: options.apiKeyValue }
    : options.noAuth
      ? { none: true }
      : { env: options.apiKeyEnv ?? (adapter === 'anthropic-messages' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY') };

  const baseModel = adapter === 'anthropic-messages'
    ? createProvider({
      providers: {
        main: {
          adapter: 'anthropic-messages',
          options: {
            ...(options.baseURL ? { baseURL: options.baseURL } : {}),
            apiKey: 'none' in apiKey ? { env: 'ANTHROPIC_API_KEY' } : apiKey,
            maxOutputTokens: options.maxOutputTokens ?? 8192,
          },
          models: { eval: { id: options.modelId } },
        },
      },
    }).use('main', 'eval')
    : adapter === 'openai-completions'
      ? createProvider({
        providers: {
          main: {
            adapter: 'openai-completions',
            options: { ...(options.baseURL ? { baseURL: options.baseURL } : {}), apiKey },
            models: { eval: { id: options.modelId } },
          },
        },
      }).use('main', 'eval')
      : createProvider({
        providers: {
          main: {
            adapter: 'openai-responses',
            options: { ...(options.baseURL ? { baseURL: options.baseURL } : {}), apiKey },
            models: { eval: { id: options.modelId } },
          },
        },
      }).use('main', 'eval');

  if (!options.thinkingLevel) return baseModel;
  const level = options.thinkingLevel;
  return {
    get provider() { return baseModel.provider; },
    get modelId() { return baseModel.modelId; },
    get metadata() { return baseModel.metadata; },
    generate: input => baseModel.generate(input.thinkingLevel === undefined ? { ...input, thinkingLevel: level } : input),
    stream: input => baseModel.stream(input.thinkingLevel === undefined ? { ...input, thinkingLevel: level } : input),
  };
}

export function createAlphaSdkAdapter(options: AlphaSdkAdapterOptions): HarnessAdapter {
  const preset = options.toolsPreset ?? 'default';
  const variant = options.variant ?? (preset !== 'default' ? preset : undefined);
  const label = options.label ?? (variant ? `alpha-sdk:${variant}` : 'alpha-sdk');
  const selectedTools = preset === 'bash-only'
    ? [runCommandTool, readContextTool]
    : preset === 'bash-edit'
      ? [runCommandTool, readFileTool, editFileTool, createFileTool, readContextTool]
      : undefined;
  return {
    kind: 'alpha-sdk',
    label,
    model: options.modelId,
    variant,
    async checkAvailable() {
      if (options.model) return { ok: true, version: 'injected-model' };
      if (!options.noAuth && !options.apiKeyValue) {
        const envName = options.apiKeyEnv ?? (options.adapter === 'anthropic-messages' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY');
        if (!process.env[envName]) {
          return { ok: false, reason: `Missing API key environment variable: ${envName}` };
        }
      }
      if (!Bun.which('rg')) {
        return { ok: false, reason: 'ripgrep (rg) is required by @alpha/coding-agent search/list_files tools' };
      }
      return { ok: true, version: 'workspace-sdk' };
    },
    async run(ctx: HarnessRunContext): Promise<HarnessRunOutput> {
      const startedAt = Date.now();
      const namespace = `eval:${ctx.task.id}`;
      const sessionId = randomUUID();
      const scope = { namespace, sessionId };
      const artifacts = createMemoryArtifactStore();
      const traceStore = createMemoryTraceStore();
      const traceService = createTraceService({ store: traceStore, flushIntervalMs: 50 });

      const agentHolder: { current?: { state: { messages: readonly Message[] } } } = {};
      const readContext = createContextReader({
        scope,
        artifacts,
        messages: () => agentHolder.current?.state.messages ?? [],
      });
      const contextEvents: ContextEvent[] = [];
      let microcompactEvents = 0;
      let maxPrunedToolResults = 0;
      let microPruneTokensSaved = 0;
      let llmCompactionCount = 0;
      let llmCompactionFailedCount = 0;
      let peakContextTokens = 0;
      let observedInputBudget: number | undefined;
      const microPruneEnabled = options.microPrune === false
        ? false
        : typeof options.microPrune === 'object' && options.microPrune !== null
          ? options.microPrune.enabled !== false
          : true;

      const contextManager = createContextManager({
        namespace,
        sessionId,
        contextWindow: ctx.task.contextWindowOverride ?? options.contextWindow,
        maxOutputTokens: options.maxOutputTokens,
        auto: true,
        microPrune: options.microPrune,
        onEvent(event) {
          contextEvents.push(event);
          if (event.type === 'microcompact') {
            microcompactEvents++;
            if (typeof event.prunedCount === 'number' && event.prunedCount > maxPrunedToolResults) {
              maxPrunedToolResults = event.prunedCount;
            }
            if (typeof event.before === 'number' && typeof event.after === 'number' && event.before > event.after) {
              microPruneTokensSaved += event.before - event.after;
            }
          } else if (event.type === 'end') {
            llmCompactionCount++;
          } else if (event.type === 'failed') {
            llmCompactionFailedCount++;
          } else if (event.type === 'usage') {
            if (typeof event.inputBudget === 'number') observedInputBudget = event.inputBudget;
            if (typeof event.prunedCount === 'number' && event.prunedCount > maxPrunedToolResults) {
              maxPrunedToolResults = event.prunedCount;
            }
            if (event.tokens && event.tokens.total > peakContextTokens) {
              peakContextTokens = event.tokens.total;
            }
          }
        },
      });

      const loopGuardInterventions: LoopGuardIntervention[] = [];
      let repeatedCallNudges = 0;
      let repeatedCallBlocks = 0;
      let errorStreakNudges = 0;
      let budgetWarnings = 0;
      const userLoopGuard = options.loopGuard;

      const model = buildLanguageModel(options);
      const agent = await createCodingAgent({
        model,
        cwd: ctx.cwd,
        ...(selectedTools ? { tools: selectedTools } : {}),
        fileAccess: 'workspace',
        commandTimeoutMs: 30_000,
        projectInstructions: false,
        artifacts: { store: artifacts, scope },
        readContext,
        limits: {
          timeoutMs: ctx.timeoutMs,
          maxModelCalls: options.maxModelCalls ?? 32,
          maxToolCalls: options.maxToolCalls ?? 80,
        },
        loopGuard: userLoopGuard === false
          ? false
          : {
            ...userLoopGuard,
            onIntervention(event) {
              loopGuardInterventions.push(event);
              if (event.kind === 'repeated_call_nudge') repeatedCallNudges++;
              else if (event.kind === 'repeated_call_blocked') repeatedCallBlocks++;
              else if (event.kind === 'error_streak_nudge') errorStreakNudges++;
              else if (event.kind === 'budget_warning') budgetWarnings++;
              try { userLoopGuard?.onIntervention?.(event); } catch { /* observer error */ }
            },
          },
        policy: { decide: () => 'allow' },
        plugins: [
          contextManager.plugin<CodingContext<undefined>>(),
          createTracePlugin<CodingContext<undefined>>({ service: traceService, scope }),
        ],
      });
      agentHolder.current = agent;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ctx.timeoutMs);
      const onOuterAbort = () => controller.abort();
      ctx.signal.addEventListener('abort', onOuterAbort, { once: true });

      let status: HarnessRunOutput['status'] = 'completed';
      let errorText: string | undefined;
      let finalMessage = '';
      let totalInput = 0;
      let totalOutput = 0;
      let totalCacheRead = 0;
      let totalCacheWrite = 0;
      let totalModelCalls = 0;
      let hasUsage = false;
      let hasCacheRead = false;
      let hasCacheWrite = false;
      const durationByCallId = new Map<string, number>();

      try {
        for (const prompt of ctx.task.turns) {
          const result = await agent.prompt(prompt, { signal: controller.signal });
          finalMessage = result.text;
          if (result.usage?.inputTokens !== undefined || result.usage?.outputTokens !== undefined) {
            hasUsage = true;
            totalInput += result.usage.inputTokens ?? 0;
            totalOutput += result.usage.outputTokens ?? 0;
          }
          if (result.usage?.cacheReadTokens !== undefined) {
            hasCacheRead = true;
            totalCacheRead += result.usage.cacheReadTokens;
          }
          if (result.usage?.cacheWriteTokens !== undefined) {
            hasCacheWrite = true;
            totalCacheWrite += result.usage.cacheWriteTokens;
          }
          if (result.status !== 'completed') {
            status = controller.signal.aborted
              ? 'timeout'
              : result.status === 'limited'
                ? 'budget_exceeded'
                : 'failed';
            errorText = result.status === 'failed'
              ? `${result.error.code}: ${result.error.message}`
              : `${result.status}${result.reason ? `: ${result.reason}` : ''}`;
            break;
          }
        }
      } catch (error) {
        status = controller.signal.aborted ? 'timeout' : 'failed';
        errorText = error instanceof Error ? error.message : String(error);
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onOuterAbort);
        await traceService.flush();
      }

      const page = await traceStore.list(scope, { limit: 100 });
      const traceSnapshots = [];
      let totalRetries = 0;
      const firstTextSamples: number[] = [];
      for (const item of page.items) {
        const snap = await traceStore.read(scope, item.traceId);
        if (!snap) continue;
        traceSnapshots.push(snap);
        totalModelCalls += snap.summary.totalModelCalls;
        const spanRetries = snap.spans.reduce((acc, s) => acc + (s.retryCount ?? 0), 0);
        totalRetries += snap.summary.retryCount ?? spanRetries;
        for (const span of snap.spans) {
          if (span.kind === 'tool' && span.callId && span.durationMs !== null) {
            durationByCallId.set(span.callId, span.durationMs);
          }
          if (span.kind === 'model' && typeof span.firstTextMs === 'number') {
            firstTextSamples.push(span.firstTextMs);
          }
        }
      }

      const avgFirstTextMs = firstTextSamples.length > 0
        ? Math.round(firstTextSamples.reduce((a, b) => a + b, 0) / firstTextSamples.length)
        : null;
      const cacheHitRate = hasCacheRead && totalInput > 0
        ? Math.min(1, Math.max(0, totalCacheRead / totalInput))
        : null;
      const loopGuard: LoopGuardTelemetry = {
        repeatedCallNudges,
        repeatedCallBlocks,
        errorStreakNudges,
        budgetWarnings,
      };

      const contextManagement: ContextManagementTelemetry = {
        microPruneEnabled,
        microcompactEvents,
        maxPrunedToolResults,
        microPruneTokensSaved,
        llmCompactionCount,
        llmCompactionFailedCount,
        peakContextTokens,
        ...(observedInputBudget !== undefined ? { inputBudget: observedInputBudget } : {}),
      };

      const toolEvents = extractAlphaToolEvents(agent.state.messages, durationByCallId);
      const rawLog = JSON.stringify({
        messages: agent.state.messages,
        traces: traceSnapshots.map(s => s.summary),
        ...(loopGuardInterventions.length > 0 ? { loopGuardInterventions } : {}),
        ...(contextEvents.length > 0 ? { contextEvents } : {}),
      }, null, 2);

      await agent.close();
      await traceService.close();

      const usageSummary = hasUsage
        ? {
          inputTokens: totalInput,
          outputTokens: totalOutput,
          ...(hasCacheRead ? { cacheReadTokens: totalCacheRead } : {}),
          ...(hasCacheWrite ? { cacheWriteTokens: totalCacheWrite } : {}),
        }
        : undefined;
      const estimatedCost = usageSummary ? estimateUsageCost(options.modelId, usageSummary) : undefined;

      return {
        harness: 'alpha-sdk',
        model: options.modelId,
        adapterVariant: variant,
        status,
        error: errorText,
        wallClockMs: Date.now() - startedAt,
        modelCalls: totalModelCalls,
        usage: usageSummary
          ? {
            ...usageSummary,
            ...(estimatedCost ? { totalCostUsd: estimatedCost.totalUsd } : {}),
          }
          : {},
        telemetry: {
          retryCount: totalRetries,
          avgFirstTextMs,
          cacheHitRate,
          loopGuard,
          contextManagement,
        },
        toolEvents,
        finalMessage,
        rawLog,
      };
    },
  };
}
