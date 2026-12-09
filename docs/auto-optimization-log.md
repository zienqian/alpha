# AlphaCode Auto-Optimization Log

Records each scheduled optimization pass so subsequent runs avoid duplication and rotate across full-stack directions (Agent Harness, UI/UX, Context/Memory/Session/Trace, Provider, Multi-Agent Teams, Eval, CLI/Web/Desktop/VSCode/Server, performance & reliability).

---

## 2026-12-09 23:06 (Asia/Shanghai) — Agent Harness: Runtime Doom-Loop Guard & Turn-Budget Meter

- **Direction / Category**: Agent Harness & Reliability (`@alpha/coding-agent`, automatically inherited by `alphacode-app-server`, `cloud-brain`, CLI/Web/Desktop/VSCode, and `harness-eval`)
- **External Inspiration (X / Trending Open-Source Agents)**:
  - **Doom-Loop Mitigation (OpenCode / OpenHands / Cline / Meta-Harness)**: Runtime tool-call fingerprinting, graduated hypothesis-pivot nudges, and hard circuit-breakers to stop agents from burning tokens repeating identical failing edits/commands ("gravitational pull of failure").
  - **Harness Meter (Microsoft Research Freehand)**: Lightweight turn-budget awareness so frontier models wrap up verification and report cleanly instead of abruptly hitting `maxModelCalls`.
- **Bundled Changes**:
  - Added [`packages/coding-agent/src/loop-guard-plugin.ts`](../packages/coding-agent/src/loop-guard-plugin.ts) exporting `createLoopGuardPlugin`:
    - Canonical argument fingerprinting (sorted JSON keys; ignores display-only `run_command.description` and trims `command`).
    - Graduated 3-layer protection: transient `beforeModel` hypothesis-pivot nudges (never persisted in `agent.state.messages`), hard `authorizeTool` circuit breaker (`LOOP_GUARD_BLOCKED` JSON via `mapToolResult`, short-circuiting before approval prompts), and consecutive `error_streak_nudge` recovery.
    - TDD-aware `mutationEpoch` tracking so legitimate `edit -> failing test -> edit -> failing test` cycles are never falsely blocked, while blind retries without intervening edits are caught.
    - Turn-budget awareness warnings at configurable `budgetWarningRatio` (default 80%) and final remaining turn (`minBudgetForWarning: 5`).
    - Safe `onIntervention` telemetry callback for UI/eval observers and clean per-run state resets.
  - Integrated `createLoopGuardPlugin` by default in [`packages/coding-agent/src/create-coding-agent.ts`](../packages/coding-agent/src/create-coding-agent.ts) (with `loopGuard?: false | LoopGuardOptions` in `contracts.ts` and public exports in `index.ts`).
  - Added comprehensive test suite in [`packages/coding-agent/test/loop-guard.test.js`](../packages/coding-agent/test/loop-guard.test.js) and updated `boundary.test.js` & `types.ts`.
- **Verification**:
  - `bun --bun run nx run @alpha/coding-agent:build` — PASS
  - `bun --bun run nx run @alpha/coding-agent:typecheck` — PASS
  - `bun --bun run nx run @alpha/coding-agent:lint` — PASS
  - `bun --bun run nx run @alpha/coding-agent:test` — PASS (90/90 tests across 9 files)
  - `bun --bun run nx run @alpha/harness-eval:test` — PASS (13/13 tests across 2 files)
  - `bun --bun run nx run-many -t typecheck -p @alpha/coding-agent @alpha/harness-eval alphacode-app-server cloud-brain` — PASS
