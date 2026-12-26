# @alpha/swarm

Official first-class AlphaCode Runtime Plugin for session-scoped multi-agent Swarm orchestration.

Replaces the legacy `delegate_task` subagent tool with a unified event-driven Actor + Mailbox + Task DAG engine that covers both N=1 lightweight exploration (`readOnly: true, autoShutdown: true`) and concurrent multi-worker collaboration (`workspace: "inherit" | "worktree"`, peer-to-peer messaging, plan approval gating, graceful shutdown handshakes, and Lead delegate mode confinement).

## Host service requirements

`@alpha/swarm` has zero direct dependency on `apps/alphacode-app-server` or `@alpha/coding-agent`. It consumes three generic host services via `@alpha/plugin-sdk`:

- `@alpha/plugin-host#wakeup` (required) — reactive low-priority Lead wakeup with coalescing.
- `@alpha/plugin-host#agentFactory` (required) — spawns managed child agents under host credentials, permission policy, and serialized approvals.
- `@alpha/plugin-host#worktree` (optional) — isolated git worktree allocation, ordered merge, and cleanup.

## Formal invariants

Guarded by `SWARM-1` through `SWARM-6` in `bun run verify:formal`. See [docs/swarm-technical-design.md](../../docs/swarm-technical-design.md).
