# Subsystem design references

These entries map each subsystem's responsibilities, source of truth, existing
documentation, and boundary rules. Start with the subsystem relevant to your
task and verify the linked source before editing.

| Subsystem | Source of truth | Reference docs |
| --- | --- | --- |
| ADK microkernel (loop, tools, plugins) | `packages/adk` (`@alpha/adk/core`) | [packages/adk/README.md](../../packages/adk/README.md) |
| Plugin SDK contracts & helpers | `packages/plugin-sdk` (`@alpha/plugin-sdk`) | [packages/plugin-sdk/README.md](../../packages/plugin-sdk/README.md), [plugin-architecture-design.md](../plugin-architecture-design.md) |
| Plugin Host (manifest, trust, slots, DAG, installer) | `packages/plugin-host` (`@alpha/plugin-host`) | [packages/plugin-host/README.md](../../packages/plugin-host/README.md), [plugin-architecture-design.md](../plugin-architecture-design.md) |
| Swarm Orchestrator plugin (Task DAG, mailbox, actors) | `packages/swarm` (`@alpha/swarm`) | [packages/swarm/README.md](../../packages/swarm/README.md), [swarm-technical-design.md](../swarm-technical-design.md) |
| Model provider adapters | `packages/provider` | [packages/provider/README.md](../../packages/provider/README.md) |
| Coding agent tools & shell | `packages/coding-agent` | [packages/coding-agent/README.md](../../packages/coding-agent/README.md) |
| Session persistence & SQLite archive | `packages/session` | [packages/session/README.md](../../packages/session/README.md) |
| Cross-session long-term memory | `packages/memory` | [packages/memory/README.md](../../packages/memory/README.md) |
| Context budgeting & micro-prune | `packages/context` | [packages/context/README.md](../../packages/context/README.md), [context-management-design.md](../context-management-design.md) |
| Immutable session artifacts | `packages/artifact` | [packages/artifact/README.md](../../packages/artifact/README.md) |
| Execution trace (fail-open) | `packages/trace` | [packages/trace/README.md](../../packages/trace/README.md), [trace-implementation.md](../trace-implementation.md) |
| App Server (HTTP/SSE, runtime, worktrees, skills, schedules) | `apps/alphacode-app-server` | [apps/alphacode-app-server/README.md](../../apps/alphacode-app-server/README.md) |
| AlphaCode CLI (OpenTUI + React) | `apps/alphacode` | [apps/alphacode/README.md](../../apps/alphacode/README.md) |
| AlphaCode Web workspace (React + Vite) | `apps/alphacode-web` | [apps/alphacode-web/README.md](../../apps/alphacode-web/README.md) |
| AlphaCode Desktop (Electron packaging & bundled runtime) | `apps/alphacode-app` | [apps/alphacode-app/README.md](../../apps/alphacode-app/README.md) |
| Harness evaluation suite | `packages/harness-eval` | [harness-eval-design.md](../harness-eval-design.md) |
| Workspace & release engineering | `scripts/`, `eslint.config.js`, `.github/workflows/` | [development.md](../development.md), [code-standards.md](../code-standards.md) |

## Maintain a reference

Update the owning reference in the same PR when a change alters a documented
responsibility, public contract, storage format, runtime path, or failure
behavior. Internal refactors that preserve contracts do not require prose
changes. Keep each fact in one place and link to source files/symbols rather
than copying volatile implementation details.

## Describe a PR's semantic changes

For each affected subsystem, explain:
1. **Trigger & observable behavior:** what changed before vs. after.
2. **Contracts & compatibility:** any API, storage, config, or i18n changes.
3. **Verification evidence:** which test fails without the change and which
   commands ran (`check:repo`, `typecheck`, `lint`, `test`, `i18n:check`).

## Review a change

1. Identify every affected subsystem and check boundary rules in `eslint.config.js`.
2. Compare claimed before/after behavior with the diff and trace all callers and siblings.
3. Verify zero scratch artifacts or unintended files entered the diff (`bun run check:repo`).
4. Confirm cited tests actually exercise the claimed behavior; flag checks not run.
