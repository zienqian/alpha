import type { HarnessAdapter, HarnessRunContext, HarnessRunOutput, NormalizedToolEvent, NormalizedToolKind } from '../contracts';

export interface AlphaCliAdapterOptions {
  readonly label?: string;
  readonly modelId: string;
  readonly cliEntry?: string;
  readonly profile?: string;
  readonly reasoningEffort?: string;
  readonly env?: Readonly<Record<string, string>>;
}

function mapKind(name: string): NormalizedToolKind {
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

export function parseAlphaCliJsonl(jsonl: string): {
  toolEvents: NormalizedToolEvent[];
  finalMessage: string;
  status: 'completed' | 'failed';
  error?: string;
  sessionId?: string;
} {
  const started = new Map<string, { name: string; target?: string; description?: string }>();
  const toolEvents: NormalizedToolEvent[] = [];
  let finalMessage = '';
  let status: 'completed' | 'failed' = 'completed';
  let error: string | undefined;
  let sessionId: string | undefined;

  for (const rawLine of jsonl.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (ev.type === 'session.started' && typeof ev.sessionId === 'string') {
      sessionId = ev.sessionId;
    } else if (ev.type === 'tool.start' && typeof ev.id === 'string' && typeof ev.name === 'string') {
      started.set(ev.id, {
        name: ev.name,
        target: typeof ev.target === 'string' ? ev.target : undefined,
        description: typeof ev.description === 'string' ? ev.description : undefined,
      });
    } else if (ev.type === 'tool.end' && typeof ev.name === 'string') {
      const id = typeof ev.id === 'string' ? ev.id : '';
      const start = started.get(id);
      const kind = mapKind(ev.name);
      const target = typeof ev.target === 'string' ? ev.target : start?.target;
      const toolStatus = ev.status === 'succeeded'
        ? 'ok'
        : ev.status === 'denied'
          ? 'denied'
          : 'error';
      toolEvents.push({
        index: toolEvents.length,
        rawName: ev.name,
        kind,
        targetPath: kind === 'command' ? undefined : target,
        command: kind === 'command' ? target : undefined,
        status: toolStatus,
        errorCode: typeof ev.error === 'string' ? ev.error : undefined,
      });
    } else if (ev.type === 'turn.completed') {
      if (typeof ev.lastMessage === 'string') finalMessage = ev.lastMessage;
      if (ev.status !== 'completed') status = 'failed';
      if (typeof ev.error === 'string') error = ev.error;
    }
  }

  return { toolEvents, finalMessage, status, error, sessionId };
}

export function createAlphaCliAdapter(options: AlphaCliAdapterOptions): HarnessAdapter {
  const cliEntry = options.cliEntry ?? 'apps/alphacode/bin/alphacode.ts';
  return {
    kind: 'alpha-cli',
    label: options.label ?? 'alpha-cli',
    model: options.modelId,
    async checkAvailable() {
      const bun = Bun.which('bun');
      if (!bun) return { ok: false, reason: 'bun binary not found in PATH' };
      return { ok: true, version: 'local-cli' };
    },
    async run(ctx: HarnessRunContext): Promise<HarnessRunOutput> {
      const startedAt = Date.now();
      const rawLogs: string[] = [];
      const allTools: NormalizedToolEvent[] = [];
      let finalMessage = '';
      let sessionId: string | undefined;
      let status: HarnessRunOutput['status'] = 'completed';
      let errorText: string | undefined;

      for (const prompt of ctx.task.turns) {
        const args = [
          'bun', '--no-env-file', '--conditions=alpha-source', cliEntry,
          'exec', '--json', '--yolo',
          '-C', ctx.cwd,
          '-m', options.modelId,
          ...(options.profile ? ['--profile', options.profile] : []),
          ...(options.reasoningEffort ? ['--effort', options.reasoningEffort] : []),
          ...(sessionId ? ['--session', sessionId] : []),
          '-',
        ];
        const proc = Bun.spawn(args, {
          stdin: new Response(prompt),
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, ...options.env },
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
          const parsed = parseAlphaCliJsonl(stdout);
          sessionId = parsed.sessionId ?? sessionId;
          finalMessage = parsed.finalMessage || finalMessage;
          for (const ev of parsed.toolEvents) {
            allTools.push({ ...ev, index: allTools.length });
          }
          if (timedOut) {
            status = 'timeout';
            errorText = `alpha-cli timed out after ${ctx.timeoutMs}ms`;
            break;
          }
          if (exitCode !== 0 || parsed.status !== 'completed') {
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
        harness: 'alpha-cli',
        model: options.modelId,
        status,
        error: errorText,
        wallClockMs: Date.now() - startedAt,
        modelCalls: 0, // Note: apps/alphacode exec --json does not yet emit modelCalls or token usage.
        usage: {},
        toolEvents: allTools,
        finalMessage,
        rawLog: rawLogs.join('\n--- TURN ---\n'),
      };
    },
  };
}
