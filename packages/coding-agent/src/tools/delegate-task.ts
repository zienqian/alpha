import { createTool, type Agent, type ToolContext } from '@alpha/adk/core';
import type { LanguageModel } from '@alpha/provider';
import { z } from 'zod';
import type {
  CodingApproval,
  CodingContext,
  CodingEvent,
  CodingPolicy,
  SubagentOptions,
  SubagentProfile,
  SubagentRunInput,
  SubagentRunResult,
  SubagentRunner,
  SubagentStats,
  SubagentStatus,
  SubagentUsage,
} from '../contracts';
import { checkSignal, clip } from '../internal';
import { result, type Prepare } from './shared';

const SUBAGENT_PROFILES = ['explore', 'general'] as const;
const MAX_DESCRIPTION_CHARS = 160;
const MAX_PROMPT_CHARS = 12_000;
const MAX_SUMMARY_CHARS = 12_000;
const DEFAULT_EXPLORE_MAX_MODEL_CALLS = 8;
const DEFAULT_GENERAL_MAX_MODEL_CALLS = 12;
const DEFAULT_MAX_MODEL_CALLS_LIMIT = 20;
const DEFAULT_MAX_TOOL_CALLS = 40;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CONCURRENT = 4;

function sanitizeSingleLine(value: string, maxChars: number): string {
  // eslint-disable-next-line no-control-regex -- Strip terminal/control characters from subagent labels.
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  return clip(cleaned, maxChars);
}

function clampPositiveInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function extractSubagentSummary(text: string, agent: Agent<CodingContext<unknown>>): string {
  const trimmed = text.trim();
  if (trimmed) return clip(trimmed, MAX_SUMMARY_CHARS);
  for (let i = agent.state.messages.length - 1; i >= 0; i--) {
    const message = agent.state.messages[i];
    if (message?.role === 'assistant' && message.text.trim()) {
      return clip(message.text.trim(), MAX_SUMMARY_CHARS);
    }
  }
  return '';
}

function normalizeUsage(raw: {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
} | undefined): SubagentUsage | undefined {
  if (!raw) return undefined;
  const inputTokens = typeof raw.inputTokens === 'number' && Number.isFinite(raw.inputTokens) ? Math.max(0, raw.inputTokens) : 0;
  const outputTokens = typeof raw.outputTokens === 'number' && Number.isFinite(raw.outputTokens) ? Math.max(0, raw.outputTokens) : 0;
  const totalTokens = typeof raw.totalTokens === 'number' && Number.isFinite(raw.totalTokens)
    ? Math.max(0, raw.totalTokens)
    : inputTokens + outputTokens;
  const cacheReadTokens = typeof raw.cacheReadTokens === 'number' && Number.isFinite(raw.cacheReadTokens) && raw.cacheReadTokens > 0
    ? raw.cacheReadTokens
    : undefined;
  const cacheWriteTokens = typeof raw.cacheWriteTokens === 'number' && Number.isFinite(raw.cacheWriteTokens) && raw.cacheWriteTokens > 0
    ? raw.cacheWriteTokens
    : undefined;
  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0 && cacheReadTokens === undefined && cacheWriteTokens === undefined) {
    return undefined;
  }
  return Object.freeze({
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  });
}

export function buildSubagentInstructions(profile: SubagentProfile): string {
  if (profile === 'explore') {
    return [
      'You are a focused read-only research subagent running in an isolated context window.',
      'Your parent agent cannot see your intermediate tool calls—only your final response.',
      'Investigate thoroughly using the available read-only tools, verify claims directly against files, and return a concise, structured summary with exact file paths, symbol names, and line numbers where relevant.',
      'Do not suggest edits you did not verify; report any gaps or unanswered questions clearly.',
    ].join('\n');
  }
  return [
    'You are a focused coding subagent running in an isolated context window.',
    'Your parent agent cannot see your intermediate tool calls—only your final response.',
    'Complete the assigned subtask cleanly within the requested scope, run targeted verification if appropriate, and return a concise summary listing files modified, checks run (passed/failed/skipped), and any remaining caveats.',
  ].join('\n');
}

export interface SpawnChildAgentParams {
  readonly profile: SubagentProfile;
  readonly model: LanguageModel;
  readonly maxModelCalls: number;
  readonly maxToolCalls: number;
  readonly timeoutMs?: number;
  readonly policy: CodingPolicy;
  readonly approve?: CodingApproval;
  readonly onEvent: (event: CodingEvent) => void;
  readonly instructions: string;
}

export interface CreateSubagentRunnerOptions {
  readonly parentModel: LanguageModel;
  readonly options?: SubagentOptions;
  readonly parentPolicy?: CodingPolicy;
  readonly parentApprove?: CodingApproval;
  readonly emitParentEvent: (event: CodingEvent) => void;
  readonly spawnChild: (params: SpawnChildAgentParams) => Promise<Agent<CodingContext<unknown>>>;
}

export function createSubagentRunner(config: CreateSubagentRunnerOptions): SubagentRunner {
  const opts = config.options ?? {};
  const maxModelCallsLimit = clampPositiveInt(opts.maxModelCallsLimit, DEFAULT_MAX_MODEL_CALLS_LIMIT, 1, 30);
  const exploreDefault = clampPositiveInt(opts.exploreMaxModelCalls, DEFAULT_EXPLORE_MAX_MODEL_CALLS, 1, maxModelCallsLimit);
  const generalDefault = clampPositiveInt(opts.generalMaxModelCalls, DEFAULT_GENERAL_MAX_MODEL_CALLS, 1, maxModelCallsLimit);
  const maxToolCalls = clampPositiveInt(opts.maxToolCalls, DEFAULT_MAX_TOOL_CALLS, 1, 200);
  const maxConcurrent = clampPositiveInt(opts.maxConcurrent, DEFAULT_MAX_CONCURRENT, 1, 16);
  const timeoutMs = opts.timeoutMs === null
    ? undefined
    : clampPositiveInt(opts.timeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 1_800_000);

  let activeCount = 0;
  let bgSeq = 0;
  const bgControllers = new Set<AbortController>();
  // Serialize interactive approvals across concurrent general subagents so prompts never collide.
  let approvalQueue: Promise<unknown> = Promise.resolve();
  const parentApprove = config.parentApprove;
  const serializedApprove: CodingApproval | undefined = parentApprove
    ? (action, callContext) => {
      const run = () => Promise.resolve(parentApprove(action, callContext));
      const queued = approvalQueue.then(run, run);
      approvalQueue = queued.then(() => undefined, () => undefined);
      return queued;
    }
    : undefined;

  async function executeSubagent(
    input: SubagentRunInput,
    callContext: Parameters<SubagentRunner>[1],
    effectiveSignal: AbortSignal,
  ): Promise<SubagentRunResult> {
    const startedAt = Date.now();
    activeCount++;
    const defaultBudget = input.profile === 'explore' ? exploreDefault : generalDefault;
    const maxModelCalls = clampPositiveInt(input.maxTurns, defaultBudget, 1, maxModelCallsLimit);
    const chosenModel = input.profile === 'explore'
      ? (opts.exploreModel ?? opts.model ?? config.parentModel)
      : (opts.model ?? config.parentModel);

    let modelCalls = 0;
    let toolCalls = 0;
    let filesChanged = 0;
    let currentTool: string | undefined;

    config.emitParentEvent({
      type: 'subagent.start',
      runId: callContext.runId,
      assistantId: callContext.assistantId,
      callId: callContext.callId,
      profile: input.profile,
      description: input.description,
    });

    const emitProgress = () => {
      config.emitParentEvent({
        type: 'subagent.progress',
        runId: callContext.runId,
        assistantId: callContext.assistantId,
        callId: callContext.callId,
        profile: input.profile,
        description: input.description,
        ...(currentTool ? { currentTool } : {}),
        modelCalls,
        toolCalls,
        filesChanged,
      });
    };

    const childPolicy: CodingPolicy = {
      async decide(action, childCtx) {
        if (input.profile === 'explore' && action.kind !== 'read' && action.kind !== 'search') {
          return 'deny';
        }
        if (config.parentPolicy) {
          return config.parentPolicy.decide(action, childCtx);
        }
        return action.kind === 'command' ? 'ask' : action.kind === 'custom' ? 'deny' : 'allow';
      },
    };

    let child: Agent<CodingContext<unknown>> | undefined;
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutController = timeoutMs !== undefined ? new AbortController() : undefined;

    try {
      child = await config.spawnChild({
        profile: input.profile,
        model: chosenModel,
        maxModelCalls,
        maxToolCalls,
        timeoutMs,
        policy: childPolicy,
        approve: input.profile === 'general' ? serializedApprove : undefined,
        instructions: buildSubagentInstructions(input.profile),
        onEvent(event) {
          if (event.type === 'file.changed') {
            filesChanged++;
            // Forward child file edits to the parent so turn-level file checkpoints capture them.
            config.emitParentEvent({
              ...event,
              runId: callContext.runId,
              callId: callContext.callId,
            });
            emitProgress();
          }
        },
      });

      unsubscribe = child.subscribe(event => {
        if (event.type === 'model.start') {
          modelCalls++;
          currentTool = undefined;
          emitProgress();
        } else if (event.type === 'tool.start') {
          toolCalls++;
          currentTool = event.name;
          emitProgress();
        } else if (event.type === 'tool.end') {
          currentTool = undefined;
          emitProgress();
        }
      });

      if (timeoutController && timeoutMs !== undefined) {
        timer = setTimeout(() => timeoutController.abort(), timeoutMs);
      }
      const combinedSignal = timeoutController
        ? AbortSignal.any([effectiveSignal, timeoutController.signal])
        : effectiveSignal;

      const runResult = await child.prompt(input.prompt, { signal: combinedSignal });
      const durationMs = Math.max(0, Date.now() - startedAt);
      const usage = normalizeUsage(runResult.usage);
      const stats: SubagentStats = Object.freeze({
        durationMs,
        modelCalls,
        toolCalls,
        filesChanged,
        ...(usage ? { usage } : {}),
      });
      const summary = extractSubagentSummary(runResult.text, child);
      const status: SubagentStatus = runResult.status;

      config.emitParentEvent({
        type: 'subagent.end',
        runId: callContext.runId,
        assistantId: callContext.assistantId,
        callId: callContext.callId,
        profile: input.profile,
        description: input.description,
        status,
        stats,
      });

      if (status === 'completed') {
        return { ok: true, status, summary: summary || 'Subagent completed without text output.', stats };
      }
      if (status === 'limited') {
        return {
          ok: true,
          status,
          summary: summary || 'Subagent reached its turn limit before producing a final summary.',
          warning: `Subagent reached its ${maxModelCalls}-turn limit; summary may be partial.`,
          stats,
        };
      }
      const timedOut = Boolean(timeoutController?.signal.aborted && !effectiveSignal.aborted);
      return {
        ok: false,
        code: timedOut ? 'SUBAGENT_TIMEOUT' : status === 'cancelled' ? 'SUBAGENT_CANCELLED' : 'SUBAGENT_FAILED',
        status,
        summary,
        stats,
      };
    } catch (cause) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const timedOut = Boolean(timeoutController?.signal.aborted && !effectiveSignal.aborted);
      const cancelled = effectiveSignal.aborted || timedOut;
      const status: SubagentStatus = cancelled ? 'cancelled' : 'failed';
      const stats: SubagentStats = Object.freeze({
        durationMs,
        modelCalls,
        toolCalls,
        filesChanged,
      });
      config.emitParentEvent({
        type: 'subagent.end',
        runId: callContext.runId,
        assistantId: callContext.assistantId,
        callId: callContext.callId,
        profile: input.profile,
        description: input.description,
        status,
        stats,
      });
      return {
        ok: false,
        code: timedOut ? 'SUBAGENT_TIMEOUT' : cancelled ? 'SUBAGENT_CANCELLED' : 'SUBAGENT_FAILED',
        status,
        summary: cause instanceof Error ? clip(cause.message, 400) : '',
        stats,
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe?.();
      activeCount = Math.max(0, activeCount - 1);
      if (child) {
        try { await child.close(); } catch { /* Best-effort cleanup of child agent resources. */ }
      }
    }
  }

  const runner: SubagentRunner = async (input: SubagentRunInput, callContext): Promise<SubagentRunResult> => {
    if (activeCount >= maxConcurrent) {
      return {
        ok: false,
        code: 'SUBAGENT_CONCURRENCY_LIMIT',
        status: 'failed',
        summary: `Maximum concurrent subagents (${maxConcurrent}) reached. Wait for active subagents to finish before delegating more tasks.`,
        stats: { durationMs: 0, modelCalls: 0, toolCalls: 0, filesChanged: 0 },
      };
    }

    if (input.runInBackground) {
      const taskId = `sub_${++bgSeq}`;
      const controller = new AbortController();
      bgControllers.add(controller);
      void executeSubagent(input, callContext, controller.signal)
        .then(outcome => {
          config.emitParentEvent({
            type: 'subagent.background.end',
            taskId,
            profile: input.profile,
            description: input.description,
            result: outcome,
          });
        })
        .finally(() => {
          bgControllers.delete(controller);
        });
      return {
        ok: true,
        background: true,
        taskId,
        status: 'completed',
        summary: `Subagent "${input.description}" started in the background (taskId: ${taskId}). The system will notify you automatically when it finishes—do not poll.`,
        stats: { durationMs: 0, modelCalls: 0, toolCalls: 0, filesChanged: 0 },
      };
    }

    return executeSubagent(input, callContext, callContext.signal);
  };

  return Object.assign(runner, {
    dispose() {
      for (const controller of bgControllers) controller.abort();
      bgControllers.clear();
    },
  });
}

export const prepareDelegateTask: Prepare = async (_context, args) => {
  const profile: SubagentProfile = args.profile === 'general' ? 'general' : 'explore';
  const description = typeof args.description === 'string'
    ? sanitizeSingleLine(args.description, MAX_DESCRIPTION_CHARS)
    : '';
  return {
    // explore is strictly read-only (allowed in plan mode, zero approval friction);
    // general may edit files or run commands (blocked in plan mode, child calls obey parent policy/approvals).
    kind: profile === 'explore' ? 'read' : 'edit',
    args,
    preview: {
      type: 'custom',
      description: description ? `[${profile}] ${description}` : `Delegate ${profile} subagent`,
    },
  };
};

export const delegateTaskTool = createTool({
  name: 'delegate_task',
  effect: 'read',
  description: 'Delegate a focused, self-contained subtask to an isolated subagent with its own clean context window. Use profile="explore" (default, read-only) for codebase search, architecture tracing, or parallel investigation without bloating the main context. Use profile="general" for isolated multi-step edits or verification. Provide complete context in prompt—subagents do not see prior conversation history.',
  input: z.strictObject({
    description: z.string().trim().min(1).max(MAX_DESCRIPTION_CHARS),
    prompt: z.string().trim().min(1).max(MAX_PROMPT_CHARS),
    profile: z.enum(SUBAGENT_PROFILES).optional(),
    maxTurns: z.number().int().min(1).max(30).optional(),
    runInBackground: z.boolean().optional().describe('Set to true to run this subagent asynchronously in the background. When it finishes, the system notifies you automatically; end your turn or continue independent work instead of polling.'),
  }),
  async execute(args, ctx: ToolContext<CodingContext>) {
    checkSignal(ctx.signal);
    const runner = ctx.app.subagentRunner;
    if (!runner) {
      return result(ctx, {
        ok: false,
        code: 'SUBAGENT_DISABLED',
        detail: { reason: 'Subagent delegation is not enabled in this agent context.' },
      });
    }
    const profile: SubagentProfile = args.profile ?? 'explore';
    const description = sanitizeSingleLine(args.description, MAX_DESCRIPTION_CHARS) || `${profile} task`;
    const outcome = await runner(
      {
        profile,
        description,
        prompt: args.prompt.trim(),
        ...(args.maxTurns !== undefined ? { maxTurns: args.maxTurns } : {}),
        ...(args.runInBackground ? { runInBackground: true } : {}),
      },
      {
        agentId: ctx.agentId,
        runId: ctx.runId,
        assistantId: ctx.assistantId,
        callId: ctx.callId,
        signal: ctx.signal,
      },
    );
    if (outcome.background) {
      return result(ctx, {
        ok: true,
        data: {
          background: true,
          taskId: outcome.taskId ?? 'sub_bg',
          profile,
          description,
          status: 'running',
          hint: outcome.summary,
        },
      });
    }
    const usagePayload = outcome.stats.usage
      ? {
        inputTokens: outcome.stats.usage.inputTokens,
        outputTokens: outcome.stats.usage.outputTokens,
        totalTokens: outcome.stats.usage.totalTokens,
        ...(outcome.stats.usage.cacheReadTokens !== undefined ? { cacheReadTokens: outcome.stats.usage.cacheReadTokens } : {}),
        ...(outcome.stats.usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: outcome.stats.usage.cacheWriteTokens } : {}),
      }
      : undefined;
    const statsPayload = {
      durationMs: outcome.stats.durationMs,
      modelCalls: outcome.stats.modelCalls,
      toolCalls: outcome.stats.toolCalls,
      filesChanged: outcome.stats.filesChanged,
      ...(usagePayload ? { usage: usagePayload } : {}),
    };
    if (!outcome.ok) {
      return result(ctx, {
        ok: false,
        code: outcome.code ?? 'SUBAGENT_FAILED',
        detail: {
          profile,
          description,
          status: outcome.status,
          ...(outcome.summary ? { summary: outcome.summary } : {}),
          stats: statsPayload,
        },
      });
    }
    return result(ctx, {
      ok: true,
      data: {
        profile,
        description,
        status: outcome.status,
        summary: outcome.summary,
        ...(outcome.warning ? { warning: outcome.warning } : {}),
        stats: statsPayload,
      },
    });
  },
});
