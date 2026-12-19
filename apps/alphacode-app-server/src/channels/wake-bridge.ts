import { randomBytes } from "node:crypto";
import type { ChannelInboxItem, ChannelMessageRecord, ChannelWakeHint } from "./contracts";

export type ExternalAgentPreset = "claude" | "codex" | "custom";

export interface WakeBridgeInboxPayload {
  readonly items: readonly ChannelInboxItem[];
  readonly messages: readonly ChannelMessageRecord[];
}

export interface WakeBridgeHandlerInput {
  readonly hint: ChannelWakeHint;
  readonly inbox: WakeBridgeInboxPayload;
  readonly prompt: string;
  readonly runCli: (args: readonly string[]) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
}

export interface StartWakeBridgeOptions {
  /** Base URL of AlphaCode server, e.g. http://127.0.0.1:3000 */
  readonly serverUrl: string;
  readonly agentId: string;
  /** Per-session bearer token verified on incoming /wake requests & sent to AlphaCode agent CLI */
  readonly token?: string;
  /** Loopback port (0 = OS ephemeral port) */
  readonly port?: number;
  /** Debounce window to coalesce rapid Wake Hints (default 1200ms) */
  readonly debounceMs?: number;
  readonly cwd?: string;
  readonly preset?: ExternalAgentPreset;
  /** Shell command template for custom preset; `{prompt}` is replaced or passed on stdin */
  readonly customCommand?: string;
  readonly fetchImpl?: typeof fetch;
  /** Optional programmatic handler (useful for embedded adapters & unit tests) */
  readonly handler?: (input: WakeBridgeHandlerInput) => Promise<string | void>;
  readonly onLog?: (line: string) => void;
}

export interface RunningWakeBridge {
  readonly port: number;
  readonly wakeUrl: string;
  readonly token: string;
  stop(): Promise<void>;
}

const SECRET_REDACT_RX = /\b(?:sk-[a-zA-Z0-9_-]{12,}|agt_[a-f0-9]{16,}|ghp_[a-zA-Z0-9]{20,})\b/g;
const BRIDGE_SILENT_REPLY_RX = /^\s*(?:\[\[?\s*NO_REPLY\s*\]\]?|NO_REPLY)(?:[\s:：—\-–（(].*)?$/is;

export function redactBridgeText(input: string, maxLen = 6000): string {
  const cleaned = input.replace(SECRET_REDACT_RX, "[REDACTED]");
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

function buildInboxPrompt(agentId: string, inbox: WakeBridgeInboxPayload): string {
  const isAmbientOnly = inbox.items.every(it => it.reason === "channel_message" || it.reason === "task_open");
  const lines = inbox.items.map(item => {
    const msg = item.messageSeq ? inbox.messages.find(m => m.seq === item.messageSeq) : undefined;
    return [
      `- [${item.reason}] channel=${item.channelId}${item.threadRootId ? ` thread=${item.threadRootId}` : ""}${item.taskId ? ` task=${item.taskId}` : ""}`,
      msg ? `  from=${msg.authorId}: ${msg.content}` : "",
    ].filter(Boolean).join("\n");
  });
  return [
    `You are @${agentId}, a peer agent connected to AlphaCode Channels via Wake Bridge.`,
    `New inbox items (${inbox.items.length}):`,
    ...lines,
    "",
    isAmbientOnly
      ? "If this channel message or open task is relevant to your ownership, respond concisely (or claim it); otherwise reply with exactly [NO_REPLY] to stay quiet."
      : "Respond concisely and directly with your answer or next action.",
  ].join("\n");
}

async function runExternalProcess(options: {
  readonly preset: ExternalAgentPreset;
  readonly customCommand?: string;
  readonly prompt: string;
  readonly cwd: string;
}): Promise<string> {
  let cmd: string[];
  if (options.preset === "claude") {
    cmd = ["claude", "-p", options.prompt];
  } else if (options.preset === "codex") {
    cmd = ["codex", "exec", options.prompt];
  } else if (options.customCommand?.trim()) {
    const isWin = process.platform === "win32";
    cmd = isWin
      ? ["pwsh", "-NoProfile", "-Command", options.customCommand]
      : ["sh", "-lc", options.customCommand];
  } else {
    throw new Error("CUSTOM_COMMAND_REQUIRED");
  }

  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: options.preset === "custom" ? new Response(options.prompt).body : "ignore",
    env: {
      ...process.env,
      ALPHACODE_BRIDGE_PROMPT: options.prompt,
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0 && !stdout.trim()) {
    throw new Error(`External agent exited (${exitCode}): ${redactBridgeText(stderr.trim(), 400)}`);
  }
  return redactBridgeText(stdout.trim());
}

/**
 * Raft-aligned Local Loopback Wake Bridge:
 * - Listens strictly on 127.0.0.1 with per-session bearer token authentication
 * - Debounces & deduplicates content-free Wake Hints
 * - Pulls real message bodies via authenticated `alphacode ch check --ack`
 * - Runs external coding-agent CLI (Claude Code / Codex / custom) or custom handler
 * - Posts replies back to the triggering channel/thread
 */
export function startChannelWakeBridge(options: StartWakeBridgeOptions): RunningWakeBridge {
  const token = options.token ?? `wb_${randomBytes(16).toString("hex")}`;
  const debounceMs = Math.max(10, options.debounceMs ?? 1200);
  const fetchImpl = options.fetchImpl ?? fetch;
  const serverBase = options.serverUrl.replace(/\/+$/, "");
  const cwd = options.cwd ?? process.cwd();
  const preset = options.preset ?? "claude";

  let stopped = false;
  let busy = false;
  let pendingHint: ChannelWakeHint | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  async function runCli(args: readonly string[]) {
    const res = await fetchImpl(`${serverBase}/api/channels/agents/${encodeURIComponent(options.agentId)}/cli`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ args }),
    });
    return res.json() as Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
  }

  async function drain(hint: ChannelWakeHint): Promise<void> {
    if (stopped) return;
    if (busy) {
      pendingHint = hint;
      return;
    }
    busy = true;
    try {
      const checked = await runCli(["check", "--ack"]);
      if (checked.exitCode !== 0) {
        options.onLog?.(`[wake-bridge] check failed: ${checked.stderr.trim()}`);
        return;
      }
      const inbox = JSON.parse(checked.stdout) as WakeBridgeInboxPayload;
      if (!inbox.items || inbox.items.length === 0) return;

      const prompt = buildInboxPrompt(options.agentId, inbox);
      const reply = options.handler
        ? await options.handler({ hint, inbox, prompt, runCli })
        : await runExternalProcess({ preset, customCommand: options.customCommand, prompt, cwd });

      if (typeof reply === "string" && reply.trim() && !BRIDGE_SILENT_REPLY_RX.test(reply.trim())) {
        const last = inbox.items.at(-1)!;
        const sendArgs = ["send", "--target", last.channelId, "--text", reply.trim(), "--anyway"];
        if (last.threadRootId) sendArgs.push("--thread", last.threadRootId);
        if (last.taskId) sendArgs.push("--task", last.taskId);
        await runCli(sendArgs);
      }
    } catch (err) {
      options.onLog?.(`[wake-bridge] error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      busy = false;
      if (!stopped && pendingHint) {
        const next = pendingHint;
        pendingHint = undefined;
        void drain(next);
      }
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/health" && request.method === "GET") {
        return Response.json({ ok: true, agentId: options.agentId, busy });
      }
      if (url.pathname !== "/wake" || request.method !== "POST") {
        return Response.json({ error: "NOT_FOUND" }, { status: 404 });
      }
      const auth = request.headers.get("authorization") ?? "";
      if (auth !== `Bearer ${token}`) {
        return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
      }
      let hint: ChannelWakeHint;
      try {
        hint = await request.json() as ChannelWakeHint;
      } catch {
        return Response.json({ error: "INVALID_JSON" }, { status: 400 });
      }
      pendingHint = hint;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined;
        const next = pendingHint;
        pendingHint = undefined;
        if (next) void drain(next);
      }, debounceMs);
      debounceTimer.unref?.();
      return Response.json({ ok: true, accepted: true });
    },
  });

  const port = server.port ?? 0;
  const wakeUrl = `http://127.0.0.1:${port}/wake`;
  options.onLog?.(`[wake-bridge] listening on ${wakeUrl} for @${options.agentId}`);

  return {
    port,
    wakeUrl,
    token,
    async stop() {
      stopped = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      server.stop(true);
    },
  };
}
