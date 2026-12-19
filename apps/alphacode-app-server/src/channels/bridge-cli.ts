#!/usr/bin/env bun
import { startChannelWakeBridge, type ExternalAgentPreset } from "./wake-bridge";

function parseArgs(argv: readonly string[]) {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq !== -1) {
      map.set(a.slice(2, eq), a.slice(eq + 1));
    } else if (argv[i + 1] && !argv[i + 1]!.startsWith("--")) {
      map.set(a.slice(2), argv[i + 1]!);
      i++;
    } else {
      map.set(a.slice(2), "true");
    }
  }
  return map;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.has("help") || args.has("h")) {
    console.log([
      "Usage: bun src/channels/bridge-cli.ts --server <url> --handle <name> [--preset claude|codex|custom] [--cmd \"...\"] [--cwd <dir>] [--port <n>]",
      "",
      "Example (Claude Code):",
      "  bun src/channels/bridge-cli.ts --server http://127.0.0.1:3000 --handle claude --preset claude",
      "",
      "Example (Codex CLI):",
      "  bun src/channels/bridge-cli.ts --server http://127.0.0.1:3000 --handle codex --preset codex",
    ].join("\n"));
    return;
  }

  const serverUrl = (args.get("server") ?? process.env.ALPHACODE_SERVER_URL ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
  const handle = (args.get("handle") ?? args.get("agent") ?? "claude").replace(/^@/, "");
  const preset = (args.get("preset") ?? "claude") as ExternalAgentPreset;
  const customCommand = args.get("cmd");
  const role = args.get("role") ?? `${preset} 外部编码 Agent`;
  const cwd = args.get("cwd") ?? process.cwd();
  const port = Number(args.get("port") ?? 0) || 0;

  // 1) Start local loopback Wake Bridge first so we know its ephemeral port & per-session token
  const bridge = startChannelWakeBridge({
    serverUrl,
    agentId: handle,
    port,
    preset,
    customCommand,
    cwd,
    onLog: line => console.log(line),
  });

  // 2) Register bridge URL + token with AlphaCode Channels server
  const res = await fetch(`${serverUrl}/api/channels/agents`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      handle,
      displayName: handle,
      description: role,
      runtime: "external",
      bridgeUrl: bridge.wakeUrl,
      bridgeToken: bridge.token,
    }),
  });
  if (!res.ok) {
    console.error(`Failed to register @${handle} on ${serverUrl}: HTTP ${res.status}`);
    await bridge.stop();
    process.exit(1);
  }
  console.log(`Connected @${handle} (${preset}) -> ${serverUrl} via ${bridge.wakeUrl}`);
  console.log("Press Ctrl+C to disconnect cleanly.");

  const shutdown = async () => {
    console.log(`\nDisconnecting @${handle}…`);
    await bridge.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

if (import.meta.main) {
  void main();
}
