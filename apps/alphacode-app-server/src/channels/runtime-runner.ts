import { mkdir } from "node:fs/promises";
import type { ChannelAgentRecord, ChannelAgentRuntime, DetectedChannelRuntime } from "./contracts";

export interface LocalCliTurnInput {
  readonly agent: ChannelAgentRecord;
  readonly cwd: string;
  readonly prompt: string;
  readonly systemPrompt: string;
  readonly timeoutMs?: number;
}

export interface LocalCliTurnOutput {
  readonly ok: boolean;
  readonly replyText: string;
  readonly error?: string;
}

let cachedRuntimes: { readonly detectedAt: number; readonly items: readonly DetectedChannelRuntime[] } | undefined;

export function detectAvailableRuntimes(options?: { readonly force?: boolean }): readonly DetectedChannelRuntime[] {
  const now = Date.now();
  if (!options?.force && cachedRuntimes && now - cachedRuntimes.detectedAt < 30_000) {
    return cachedRuntimes.items;
  }

  const claudePath = Bun.which("claude") ?? undefined;
  const codexPath = Bun.which("codex") ?? undefined;
  const opencodePath = Bun.which("opencode") ?? undefined;

  const items: DetectedChannelRuntime[] = [
    {
      id: "alphacode",
      label: "AlphaCode",
      description: "开箱即用，复用当前 Provider 与模型配置",
      available: true,
      isDefault: true,
    },
    {
      id: "claude-code",
      label: "Claude Code",
      description: "本机 Claude Code CLI 引擎（服务端自动拉起）",
      available: Boolean(claudePath),
      ...(claudePath ? { binaryPath: claudePath } : {}),
      installHint: "npm i -g @anthropic-ai/claude-code",
    },
    {
      id: "codex",
      label: "Codex",
      description: "本机 OpenAI Codex CLI 引擎（服务端自动拉起）",
      available: Boolean(codexPath),
      ...(codexPath ? { binaryPath: codexPath } : {}),
      installHint: "npm i -g @openai/codex",
    },
    {
      id: "opencode",
      label: "OpenCode",
      description: "本机 OpenCode CLI 引擎（服务端自动拉起）",
      available: Boolean(opencodePath),
      ...(opencodePath ? { binaryPath: opencodePath } : {}),
      installHint: "npm i -g opencode-ai",
    },
    {
      id: "external",
      label: "External Agent",
      description: "外部独立程序凭 Token 接入（高级）",
      available: true,
      advanced: true,
    },
  ];

  cachedRuntimes = { detectedAt: now, items };
  return items;
}

function buildCliArgs(runtime: ChannelAgentRuntime, prompt: string, model?: string): string[] | undefined {
  if (runtime === "claude-code") {
    return [
      "claude",
      "-p",
      prompt,
      "--output-format",
      "text",
      ...(model ? ["--model", model] : []),
    ];
  }
  if (runtime === "codex") {
    return [
      "codex",
      "exec",
      ...(model ? ["--model", model] : []),
      prompt,
    ];
  }
  if (runtime === "opencode") {
    return [
      "opencode",
      "run",
      ...(model ? ["--model", model] : []),
      prompt,
    ];
  }
  return undefined;
}

export async function runLocalCliAgentTurn(input: LocalCliTurnInput): Promise<LocalCliTurnOutput> {
  const fullPrompt = `${input.systemPrompt}\n\n---\n\n${input.prompt}`;
  const cmd = buildCliArgs(input.agent.runtime, fullPrompt, input.agent.model);
  if (!cmd) {
    return { ok: false, replyText: "", error: `UNSUPPORTED_LOCAL_RUNTIME:${input.agent.runtime}` };
  }

  const bin = Bun.which(cmd[0]!);
  if (!bin) {
    return {
      ok: false,
      replyText: "",
      error: `本机未检测到 ${cmd[0]} CLI，请先安装或在 Agent 档案切换到 AlphaCode 运行时。`,
    };
  }

  await mkdir(input.cwd, { recursive: true });
  const timeoutMs = input.timeoutMs ?? 180_000;

  try {
    const proc = Bun.spawn([bin, ...cmd.slice(1)], {
      cwd: input.cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        ALPHACODE_AGENT_ID: input.agent.id,
        ALPHACODE_AGENT_HANDLE: input.agent.handle,
        ...(input.agent.workspaceDir ? { ALPHACODE_AGENT_WORKSPACE: input.agent.workspaceDir } : {}),
      },
    });

    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* ignore */ }
    }, timeoutMs);

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);

    if (exitCode !== 0) {
      return {
        ok: false,
        replyText: stdout.trim(),
        error: stderr.trim() || `${cmd[0]} 退出码 ${exitCode}`,
      };
    }

    return { ok: true, replyText: stdout.trim() };
  } catch (err) {
    return {
      ok: false,
      replyText: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
