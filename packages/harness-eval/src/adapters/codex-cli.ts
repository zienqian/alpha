import type { HarnessAdapter, HarnessRunContext, HarnessRunOutput, NormalizedToolEvent, UsageMetrics } from '../contracts';

export interface CodexCliAdapterOptions {
  readonly label?: string;
  readonly modelId: string;
  readonly binary?: string;
  readonly reasoningEffort?: string;
  /** Keep $CODEX_HOME/config.toml (needed when using custom openai_base_url / local proxies). */
  readonly keepUserConfig?: boolean;
  /** Disable user MCP servers & plugins via -c overrides for clean, fast benchmark isolation. */
  readonly cleanMcp?: boolean;
  readonly extraArgs?: readonly string[];
}

export function parseCodexJsonl(jsonl: string): {
  threadId?: string;
  toolEvents: NormalizedToolEvent[];
  usage: UsageMetrics;
  modelCalls: number;
  finalMessage: string;
  error?: string;
} {
  let threadId: string | undefined;
  const toolEvents: NormalizedToolEvent[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let hasUsage = false;
  let hasCacheUsage = false;
  let finalMessage = '';
  let error: string | undefined;

  for (const rawLine of jsonl.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
      threadId = ev.thread_id;
    } else if (ev.type === 'error' && typeof ev.message === 'string') {
      error = ev.message;
    } else if (ev.type === 'turn.failed') {
      const errObj = ev.error as { message?: string } | undefined;
      error = errObj?.message ?? 'turn.failed';
    } else if (ev.type === 'turn.completed') {
      const usage = ev.usage as { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number } | undefined;
      if (usage) {
        hasUsage = true;
        inputTokens += usage.input_tokens ?? 0;
        outputTokens += usage.output_tokens ?? 0;
        if (usage.cached_input_tokens !== undefined) {
          hasCacheUsage = true;
          cacheReadTokens += usage.cached_input_tokens;
        }
      }
    } else if (ev.type === 'item.completed' && ev.item && typeof ev.item === 'object') {
      const item = ev.item as Record<string, unknown>;
      const itemType = item.type;
      if (itemType === 'agent_message' && typeof item.text === 'string') {
        finalMessage = item.text;
      } else if (itemType === 'command_execution') {
        const command = typeof item.command === 'string' ? item.command : undefined;
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : 0;
        const status = item.status === 'failed' || exitCode !== 0 ? 'error' : 'ok';
        const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
        toolEvents.push({
          index: toolEvents.length,
          rawName: 'command_execution',
          kind: 'command',
          command,
          status,
          errorCode: status === 'error' ? `EXIT_${exitCode}` : undefined,
          outputBytes: new TextEncoder().encode(output).length,
        });
      } else if (itemType === 'file_change') {
        const changes = Array.isArray(item.changes) ? item.changes as Array<{ path?: string; kind?: string }> : [];
        const status = item.status === 'failed' ? 'error' : 'ok';
        if (changes.length === 0) {
          toolEvents.push({
            index: toolEvents.length,
            rawName: 'file_change',
            kind: 'edit',
            status,
          });
        } else {
          for (const change of changes) {
            toolEvents.push({
              index: toolEvents.length,
              rawName: `file_change:${change.kind ?? 'update'}`,
              kind: change.kind === 'add' ? 'create' : 'edit',
              targetPath: typeof change.path === 'string' ? change.path : undefined,
              status,
            });
          }
        }
      } else if (itemType === 'mcp_tool_call') {
        toolEvents.push({
          index: toolEvents.length,
          rawName: typeof item.tool === 'string' ? item.tool : 'mcp_tool_call',
          kind: 'other',
          status: item.status === 'failed' ? 'error' : 'ok',
        });
      }
    }
  }

  return {
    threadId,
    toolEvents,
    usage: hasUsage
      ? {
        inputTokens,
        outputTokens,
        ...(hasCacheUsage ? { cacheReadTokens } : {}),
      }
      : {},
    // Codex exec --json only emits turn.completed once per user prompt, not per internal LLM step.
    // Leave modelCalls as 0 (unmetered) so head-to-head comparisons do not compare 1 user turn against N internal model calls.
    modelCalls: 0,
    finalMessage,
    error,
  };
}

export function createCodexCliAdapter(options: CodexCliAdapterOptions): HarnessAdapter {
  const binary = options.binary ?? 'codex';
  return {
    kind: 'codex',
    label: options.label ?? 'codex',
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
          harness: 'codex',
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
      let hasUsage = false;
      let hasCache = false;
      let totalCalls = 0;
      let finalMessage = '';
      let threadId: string | undefined;
      let status: HarnessRunOutput['status'] = 'completed';
      let errorText: string | undefined;

      const cleanConfigArgs = options.cleanMcp
        ? ['-c', 'mcp_servers={}', '-c', 'plugins={}']
        : [];
      const multiTurn = ctx.task.turns.length > 1;

      for (let i = 0; i < ctx.task.turns.length; i++) {
        const prompt = ctx.task.turns[i] ?? '';
        const baseArgs = i === 0 || !threadId
          ? [
            resolved, 'exec',
            '--json',
            ...(multiTurn ? [] : ['--ephemeral']),
            ...(options.keepUserConfig ? [] : ['--ignore-user-config']),
            '--ignore-rules',
            '--skip-git-repo-check',
            '--dangerously-bypass-approvals-and-sandbox',
            '-C', ctx.cwd,
            '-m', options.modelId,
            ...(options.reasoningEffort ? ['-c', `model_reasoning_effort=${options.reasoningEffort}`] : []),
            ...cleanConfigArgs,
            ...(options.extraArgs ?? []),
            '-',
          ]
          : [
            resolved, 'exec', 'resume', threadId,
            '--json',
            '--dangerously-bypass-approvals-and-sandbox',
            '-m', options.modelId,
            ...(options.reasoningEffort ? ['-c', `model_reasoning_effort=${options.reasoningEffort}`] : []),
            ...cleanConfigArgs,
            ...(options.extraArgs ?? []),
            '-',
          ];

        const proc = Bun.spawn(baseArgs, {
          cwd: ctx.cwd,
          stdin: new Response(prompt),
          stdout: 'pipe',
          stderr: 'pipe',
        });
        let timedOut = false;
        const killTree = () => {
          try {
            if (process.platform === 'win32' && proc.pid) {
              Bun.spawn(['taskkill', '/PID', String(proc.pid), '/T', '/F'], { stdout: 'ignore', stderr: 'ignore' });
            } else {
              proc.kill();
            }
          } catch { /* ignore */ }
        };
        const timer = setTimeout(() => {
          timedOut = true;
          killTree();
        }, ctx.timeoutMs);
        const onAbort = () => { killTree(); };
        ctx.signal.addEventListener('abort', onAbort, { once: true });

        try {
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          rawLogs.push(stdout + (stderr ? `\n[stderr]\n${stderr}` : ''));
          const parsed = parseCodexJsonl(stdout);
          threadId = parsed.threadId ?? threadId;
          finalMessage = parsed.finalMessage || finalMessage;
          totalCalls += parsed.modelCalls;
          if (parsed.usage.inputTokens !== undefined || parsed.usage.outputTokens !== undefined) {
            hasUsage = true;
            totalInput += parsed.usage.inputTokens ?? 0;
            totalOutput += parsed.usage.outputTokens ?? 0;
          }
          if (parsed.usage.cacheReadTokens !== undefined) {
            hasCache = true;
            totalCacheRead += parsed.usage.cacheReadTokens;
          }
          for (const ev of parsed.toolEvents) {
            allTools.push({ ...ev, index: allTools.length });
          }

          if (timedOut && !(exitCode === 0 && parsed.finalMessage && !parsed.error)) {
            status = 'timeout';
            errorText = `codex timed out after ${ctx.timeoutMs}ms`;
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
        harness: 'codex',
        model: options.modelId,
        status,
        error: errorText,
        wallClockMs: Date.now() - startedAt,
        modelCalls: totalCalls,
        usage: hasUsage
          ? {
            inputTokens: totalInput,
            outputTokens: totalOutput,
            ...(hasCache ? { cacheReadTokens: totalCacheRead } : {}),
          }
          : {},
        toolEvents: allTools,
        finalMessage,
        rawLog: rawLogs.join('\n--- TURN ---\n'),
      };
    },
  };
}
