import type { HarnessAdapter, HarnessRunContext, HarnessRunOutput, NormalizedToolEvent, NormalizedToolKind, UsageMetrics } from '../contracts';

export interface ClaudeCliAdapterOptions {
  readonly label?: string;
  readonly modelId: string;
  readonly binary?: string;
  readonly extraArgs?: readonly string[];
}

function mapClaudeToolKind(name: string): NormalizedToolKind {
  switch (name) {
    case 'Read': return 'read';
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': return 'edit';
    case 'Write': return 'create';
    case 'Grep': return 'search';
    case 'Glob':
    case 'LS': return 'list';
    case 'Bash': return 'command';
    default: return 'other';
  }
}

export function parseClaudeStreamJson(jsonl: string): {
  sessionId?: string;
  toolEvents: NormalizedToolEvent[];
  usage: UsageMetrics;
  modelCalls: number;
  finalMessage: string;
  error?: string;
} {
  let sessionId: string | undefined;
  const pendingCalls = new Map<string, { rawName: string; kind: NormalizedToolKind; targetPath?: string; command?: string }>();
  const toolEvents: NormalizedToolEvent[] = [];
  let modelCalls = 0;
  let finalMessage = '';
  let error: string | undefined;
  let usage: UsageMetrics = {};

  for (const rawLine of jsonl.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (typeof ev.session_id === 'string' && !sessionId) {
      sessionId = ev.session_id;
    }

    if (ev.type === 'assistant' && ev.message && typeof ev.message === 'object') {
      modelCalls += 1;
      const msg = ev.message as { content?: Array<Record<string, unknown>> };
      for (const block of msg.content ?? []) {
        if (block.type === 'text' && typeof block.text === 'string') {
          finalMessage = block.text;
        } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
          const input = (block.input && typeof block.input === 'object') ? block.input as Record<string, unknown> : {};
          const targetPath = typeof input.file_path === 'string'
            ? input.file_path
            : typeof input.path === 'string'
              ? input.path
              : undefined;
          const command = typeof input.command === 'string' ? input.command : undefined;
          pendingCalls.set(block.id, {
            rawName: block.name,
            kind: mapClaudeToolKind(block.name),
            targetPath,
            command,
          });
        }
      }
    } else if (ev.type === 'user' && ev.message && typeof ev.message === 'object') {
      const msg = ev.message as { content?: Array<Record<string, unknown>> };
      for (const block of msg.content ?? []) {
        if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          const call = pendingCalls.get(block.tool_use_id);
          if (!call) continue;
          pendingCalls.delete(block.tool_use_id);
          const isError = block.is_error === true;
          const contentText = typeof block.content === 'string'
            ? block.content
            : JSON.stringify(block.content ?? '');
          toolEvents.push({
            index: toolEvents.length,
            rawName: call.rawName,
            kind: call.kind,
            targetPath: call.targetPath,
            command: call.command,
            status: isError ? 'error' : 'ok',
            errorCode: isError ? 'CLAUDE_TOOL_ERROR' : undefined,
            outputBytes: new TextEncoder().encode(contentText).length,
          });
        }
      }
    } else if (ev.type === 'result') {
      if (typeof ev.result === 'string' && ev.result) finalMessage = ev.result;
      if (ev.is_error === true) {
        error = typeof ev.result === 'string' ? ev.result : 'claude result error';
      }
      if (typeof ev.num_turns === 'number' && ev.num_turns > modelCalls) {
        modelCalls = ev.num_turns;
      }
      const rawUsage = ev.usage as {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      } | undefined;
      usage = {
        ...(rawUsage?.input_tokens !== undefined ? { inputTokens: rawUsage.input_tokens } : {}),
        ...(rawUsage?.output_tokens !== undefined ? { outputTokens: rawUsage.output_tokens } : {}),
        ...(rawUsage?.cache_read_input_tokens !== undefined ? { cacheReadTokens: rawUsage.cache_read_input_tokens } : {}),
        ...(rawUsage?.cache_creation_input_tokens !== undefined ? { cacheWriteTokens: rawUsage.cache_creation_input_tokens } : {}),
        ...(typeof ev.total_cost_usd === 'number' ? { totalCostUsd: ev.total_cost_usd } : {}),
      };
    }
  }

  for (const call of pendingCalls.values()) {
    toolEvents.push({
      index: toolEvents.length,
      rawName: call.rawName,
      kind: call.kind,
      targetPath: call.targetPath,
      command: call.command,
      status: 'unknown',
    });
  }

  return { sessionId, toolEvents, usage, modelCalls, finalMessage, error };
}

export function createClaudeCliAdapter(options: ClaudeCliAdapterOptions): HarnessAdapter {
  const binary = options.binary ?? 'claude';
  return {
    kind: 'claude-code',
    label: options.label ?? 'claude-code',
    model: options.modelId,
    async checkAvailable() {
      const resolved = Bun.which(binary);
      if (!resolved) return { ok: false, reason: `${binary} CLI not found in PATH` };
      try {
        const proc = Bun.spawn([resolved, '--version'], { stdout: 'pipe', stderr: 'pipe' });
        const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        if (exitCode !== 0) return { ok: false, reason: `${binary} --version exited with ${exitCode}` };
        return { ok: true, version: stdout.trim() };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
    async run(ctx: HarnessRunContext): Promise<HarnessRunOutput> {
      const resolved = Bun.which(binary);
      if (!resolved) {
        return {
          harness: 'claude-code',
          model: options.modelId,
          status: 'unavailable',
          error: `${binary} CLI not found in PATH`,
          wallClockMs: 0,
          modelCalls: 0,
          usage: {},
          toolEvents: [],
          finalMessage: '',
          rawLog: '',
        };
      }

      const startedAt = Date.now();
      const rawLogs: string[] = [];
      const allTools: NormalizedToolEvent[] = [];
      let totalInput = 0;
      let totalOutput = 0;
      let totalCacheRead = 0;
      let totalCacheWrite = 0;
      let totalCost = 0;
      let hasUsage = false;
      let hasCacheRead = false;
      let hasCacheWrite = false;
      let hasCost = false;
      let totalCalls = 0;
      let finalMessage = '';
      let sessionId: string | undefined;
      let status: HarnessRunOutput['status'] = 'completed';
      let errorText: string | undefined;

      for (let i = 0; i < ctx.task.turns.length; i++) {
        const prompt = ctx.task.turns[i] ?? '';
        const multiTurn = ctx.task.turns.length > 1;
        const args = [
          resolved,
          '-p',
          '--output-format', 'stream-json',
          '--verbose',
          '--dangerously-skip-permissions',
          '--model', options.modelId,
          ...(multiTurn ? (i > 0 && sessionId ? ['--resume', sessionId] : []) : ['--no-session-persistence']),
          ...(options.extraArgs ?? []),
        ];

        const proc = Bun.spawn(args, {
          cwd: ctx.cwd,
          stdin: new Response(prompt),
          stdout: 'pipe',
          stderr: 'pipe',
        });
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          try { proc.kill(); } catch { /* ignore */ }
        }, ctx.timeoutMs);
        const onAbort = () => { try { proc.kill(); } catch { /* ignore */ } };
        ctx.signal.addEventListener('abort', onAbort, { once: true });

        try {
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          rawLogs.push(stdout + (stderr ? `\n[stderr]\n${stderr}` : ''));
          const parsed = parseClaudeStreamJson(stdout);
          sessionId = parsed.sessionId ?? sessionId;
          finalMessage = parsed.finalMessage || finalMessage;
          totalCalls += parsed.modelCalls;
          if (parsed.usage.inputTokens !== undefined || parsed.usage.outputTokens !== undefined) {
            hasUsage = true;
            totalInput += parsed.usage.inputTokens ?? 0;
            totalOutput += parsed.usage.outputTokens ?? 0;
          }
          if (parsed.usage.cacheReadTokens !== undefined) {
            hasCacheRead = true;
            totalCacheRead += parsed.usage.cacheReadTokens;
          }
          if (parsed.usage.cacheWriteTokens !== undefined) {
            hasCacheWrite = true;
            totalCacheWrite += parsed.usage.cacheWriteTokens;
          }
          if (parsed.usage.totalCostUsd !== undefined) {
            hasCost = true;
            totalCost += parsed.usage.totalCostUsd;
          }
          for (const ev of parsed.toolEvents) {
            allTools.push({ ...ev, index: allTools.length });
          }

          if (timedOut) {
            status = 'timeout';
            errorText = `claude-code timed out after ${ctx.timeoutMs}ms`;
            break;
          }
          if (exitCode !== 0 || parsed.error) {
            status = 'failed';
            errorText = parsed.error ?? (stderr.trim() || `exit ${exitCode}`);
            break;
          }
        } finally {
          clearTimeout(timer);
          ctx.signal.removeEventListener('abort', onAbort);
        }
      }

      return {
        harness: 'claude-code',
        model: options.modelId,
        status,
        error: errorText,
        wallClockMs: Date.now() - startedAt,
        modelCalls: totalCalls,
        usage: hasUsage
          ? {
            inputTokens: totalInput,
            outputTokens: totalOutput,
            ...(hasCacheRead ? { cacheReadTokens: totalCacheRead } : {}),
            ...(hasCacheWrite ? { cacheWriteTokens: totalCacheWrite } : {}),
            ...(hasCost ? { totalCostUsd: totalCost } : {}),
          }
          : {},
        toolEvents: allTools,
        finalMessage,
        rawLog: rawLogs.join('\n--- TURN ---\n'),
      };
    },
  };
}
