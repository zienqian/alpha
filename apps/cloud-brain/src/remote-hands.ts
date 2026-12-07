import type {
  CommandInput,
  CommandOutcome,
  FileSnapshot,
  FileWrite,
  FileWriteOutcome,
  HandsBackend,
  HandsCommandOptions,
  ListFilesInput,
  ListFilesOutcome,
  SearchFilesInput,
  SearchFilesOutcome,
  Shell,
} from '@alpha/coding-agent';

export interface RemoteHandsOptions {
  readonly gatewayUrl: string;
  readonly internalToken: string;
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly os?: string;
  readonly readOnly?: boolean;
  readonly fetch?: typeof globalThis.fetch;
}

interface GatewayRPCError {
  readonly code: string;
  readonly message: string;
}

interface GatewayRPCResponse<T> {
  readonly ok: boolean;
  readonly result?: T;
  readonly error?: GatewayRPCError;
}

function codedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function remoteShellForOS(osName?: string): Shell {
  if (osName?.toLowerCase() === 'windows') {
    return { family: 'cmd', path: 'cmd.exe' };
  }
  return { family: 'posix', path: 'bash' };
}

export function createRemoteHandsBackend(options: RemoteHandsOptions): HandsBackend {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const base = options.gatewayUrl.replace(/\/+$/, '');
  const shell = options.readOnly ? null : remoteShellForOS(options.os);

  async function callRPC<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const resp = await fetchImpl(`${base}/internal/hands/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Token': options.internalToken,
      },
      body: JSON.stringify({
        node_id: options.nodeId,
        workspace_id: options.workspaceId,
        method,
        params,
      }),
      signal,
    });

    const payload = (await resp.json()) as GatewayRPCResponse<T>;
    if (!resp.ok || !payload.ok) {
      const code = payload.error?.code ?? 'HANDS_RPC_FAILED';
      const msg = payload.error?.message ?? `hands rpc ${method} failed (${resp.status})`;
      throw codedError(code, msg);
    }
    return payload.result as T;
  }

  return {
    shell,

    async readFile(path: string, signal?: AbortSignal, maxBytes?: number): Promise<FileSnapshot | undefined> {
      try {
        const res = await callRPC<{ path: string; content: string; revision: string }>(
          'fs.read',
          { path, ...(maxBytes ? { max_bytes: maxBytes } : {}) },
          signal,
        );
        return { path: res.path, content: res.content, revision: res.revision };
      } catch (cause) {
        const code = (cause as { code?: string })?.code;
        if (code === 'FILE_NOT_FOUND') return undefined;
        throw cause;
      }
    },

    async writeFile(write: FileWrite, signal?: AbortSignal): Promise<FileWriteOutcome> {
      try {
        const res = await callRPC<{ status: 'applied' | 'rejected'; revision?: string; code?: string }>(
          'fs.write',
          {
            path: write.path,
            content: write.content,
            expected_revision: write.expectedRevision,
          },
          signal,
        );
        if (res.status === 'applied' && res.revision) {
          return { status: 'applied', revision: res.revision };
        }
        const mappedCode = res.code === 'FILE_ALREADY_EXISTS' ? 'FILE_EXISTS'
          : res.code === 'REVISION_CONFLICT' ? 'FILE_CONFLICT'
            : (res.code ?? 'WRITE_REJECTED');
        return { status: 'rejected', code: mappedCode };
      } catch (cause) {
        const code = (cause as { code?: string })?.code ?? 'WRITE_UNKNOWN';
        if (code === 'OUTCOME_UNKNOWN') return { status: 'unknown', code: 'OUTCOME_UNKNOWN' };
        if (code === 'WORKSPACE_READ_ONLY' || code === 'PATH_OUTSIDE_WORKSPACE' || code === 'LINK_NOT_ALLOWED') {
          return { status: 'rejected', code };
        }
        return { status: 'unknown', code };
      }
    },

    async listFiles(input: ListFilesInput, signal?: AbortSignal): Promise<ListFilesOutcome> {
      const res = await callRPC<{ entries: { path: string; is_dir: boolean }[]; truncated?: boolean }>(
        'fs.list',
        {
          ...(input.path ? { path: input.path } : {}),
          ...(input.limit ? { max_entries: input.limit } : {}),
        },
        signal,
      );
      const paths = res.entries.filter(e => !e.is_dir).map(e => e.path);
      return { paths, truncated: Boolean(res.truncated) };
    },

    async searchFiles(input: SearchFilesInput, signal?: AbortSignal): Promise<SearchFilesOutcome> {
      const res = await callRPC<{ matches: { path: string; line: number; text: string }[]; truncated?: boolean }>(
        'fs.search',
        {
          query: input.query,
          ...(input.path ? { path: input.path } : {}),
          ...(input.limit ? { max_matches: Math.min(input.limit, 200) } : {}),
        },
        signal,
      );
      return { matches: res.matches ?? [], truncated: Boolean(res.truncated) };
    },

    async runCommand(input: CommandInput, cmdOptions: HandsCommandOptions): Promise<CommandOutcome> {
      if (cmdOptions.signal?.aborted) {
        return { status: 'not_started', code: 'CANCELLED' };
      }
      let resp: Response;
      try {
        resp = await fetchImpl(`${base}/internal/hands/exec`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Token': options.internalToken,
          },
          body: JSON.stringify({
            node_id: options.nodeId,
            workspace_id: options.workspaceId,
            params: {
              command: input.command,
              ...(input.cwd ? { cwd: input.cwd } : {}),
              ...(input.timeoutMs !== undefined ? { timeout_ms: input.timeoutMs } : cmdOptions.timeoutMs ? { timeout_ms: cmdOptions.timeoutMs } : {}),
            },
          }),
          signal: cmdOptions.signal,
        });
      } catch (cause) {
        if (cmdOptions.signal?.aborted) return { status: 'unknown', code: 'COMMAND_CANCELLED' };
        return { status: 'not_started', code: (cause as { code?: string })?.code ?? 'HANDS_UNREACHABLE' };
      }

      if (!resp.ok || !resp.body) {
        return { status: 'not_started', code: `HANDS_HTTP_${resp.status}` };
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let finalOutcome: CommandOutcome | undefined;

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let newlineIdx = buffer.indexOf('\n');
          while (newlineIdx >= 0) {
            const line = buffer.slice(0, newlineIdx).trim();
            buffer = buffer.slice(newlineIdx + 1);
            if (line) {
              const event = JSON.parse(line) as
                | { type: 'stream'; channel: 'stdout' | 'stderr'; data: string }
                | { type: 'result'; ok: boolean; result?: { exit_code: number; stdout: string; stderr: string; truncated?: boolean; output_incomplete?: boolean }; error?: GatewayRPCError };

              if (event.type === 'stream') {
                cmdOptions.captureOutput?.(event.channel, event.data);
                cmdOptions.onOutput?.(event.channel, event.data);
              } else if (event.type === 'result') {
                if (event.ok && event.result) {
                  finalOutcome = {
                    status: 'exited',
                    exitCode: event.result.exit_code,
                    stdout: event.result.stdout,
                    stderr: event.result.stderr,
                    truncated: Boolean(event.result.truncated),
                    outputIncomplete: Boolean(event.result.output_incomplete),
                  };
                } else {
                  const code = event.error?.code ?? 'EXEC_FAILED';
                  if (code === 'NODE_OFFLINE' || code === 'NODE_PAUSED' || code === 'WORKSPACE_READ_ONLY') {
                    finalOutcome = { status: 'not_started', code };
                  } else {
                    finalOutcome = { status: 'unknown', code };
                  }
                }
              }
            }
            newlineIdx = buffer.indexOf('\n');
          }
        }
      } catch {
        if (cmdOptions.signal?.aborted) {
          return { status: 'unknown', code: 'COMMAND_CANCELLED' };
        }
        return { status: 'unknown', code: 'OUTCOME_UNKNOWN' };
      } finally {
        reader.releaseLock();
      }

      return finalOutcome ?? { status: 'unknown', code: 'OUTCOME_UNKNOWN' };
    },
  };
}
