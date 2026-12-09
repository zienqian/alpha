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

---

## 2026-12-09 23:25 (Asia/Shanghai) — Context Engineering & UX: Focus-Guided `/compact`, Compaction Token Telemetry & Tiered Meter

- **Direction / Category**: Context Engineering, Session Runtime & Web/CLI UX (`@alpha/adk`, `@alpha/adk-context`, `@alpha/alphacode-app-server`, `@alpha/alphacode-web`, `@alpha/alphacode`) — rotated away from `@alpha/coding-agent` harness guard.
- **External Inspiration (X / Trending Open-Source Agents)**:
  - **Claude Code `/compact [focus]` & `claude-devtools`**: Supporting user-guided compaction focus instructions (`/compact keep failing test names`) and surfacing exact before/after token compaction deltas so lossy compression is transparent and controllable.
  - **OpenCode Context Fill Tiers & In-Popover Compaction**: Tiered context fill meter (`normal < 75%`, `warning 75%–89%`, `critical >= 90%`) paired with icons/status badges (never color alone) plus a one-click compaction trigger directly in the Context meter popover.
- **Bundled Changes**:
  - **ADK & Context Manager** ([`packages/adk/src/core/contracts.ts`](../packages/adk/src/core/contracts.ts), [`packages/adk/src/core/internal/agent.ts`](../packages/adk/src/core/internal/agent.ts), [`packages/adk/src/core/internal/prepare-context.ts`](../packages/adk/src/core/internal/prepare-context.ts), [`packages/adk-context/src/index.ts`](../packages/adk-context/src/index.ts)):
    - Added optional validated `focus?: string` to `Agent.compact(...)` and `ModelContextRequest`, safely serialized as topic priority guidance in the compaction prompt.
  - **App Server Runtime & Contracts** ([`apps/alphacode-app-server/src/chat/contracts.ts`](../apps/alphacode-app-server/src/chat/contracts.ts), [`apps/alphacode-app-server/src/runtime/context-usage.ts`](../apps/alphacode-app-server/src/runtime/context-usage.ts), [`apps/alphacode-app-server/src/runtime/create-runtime.ts`](../apps/alphacode-app-server/src/runtime/create-runtime.ts)):
    - Preserved `before`, `after`, and `reason` on `contextUsage.compaction` across live `ContextEvent`s and `restoreContext` metadata persistence.
    - Enabled `/compact [focus]` arguments, forwarding `focus` to `agent.compact(...)` and returning structured `CompactLocalResult` (`before`, `after`, `focus`) alongside informative fallback `localText`.
  - **Web Context Meter & Slash Palette** ([`apps/alphacode-web/src/features/sessions/context-usage.tsx`](../apps/alphacode-web/src/features/sessions/context-usage.tsx), [`apps/alphacode-web/src/components/ai-elements/prompt-input.tsx`](../apps/alphacode-web/src/components/ai-elements/prompt-input.tsx), [`apps/alphacode-web/src/features/sessions/session-pane.tsx`](../apps/alphacode-web/src/features/sessions/session-pane.tsx), [`apps/alphacode-web/src/features/sessions/slash-command-palette.tsx`](../apps/alphacode-web/src/features/sessions/slash-command-palette.tsx), [`apps/alphacode-web/src/i18n/presentation.ts`](../apps/alphacode-web/src/i18n/presentation.ts)):
    - Added warning (`>= 75%`) and critical (`>= 90%`) visual+icon+text tiers, last compaction delta (`before → after`, `-N%`) & failure notices, and a one-click `Compact context` action inside the popover.
    - Added `[focus]` argument hint and `Tab`-completion (`/compact `) in the slash palette, plus localized delta+focus rendering in `presentLocalResult`.
  - **CLI Status & Compact Presentation** ([`apps/alphacode/src/ui/commands.ts`](../apps/alphacode/src/ui/commands.ts), [`apps/alphacode/src/ui/local-cards.ts`](../apps/alphacode/src/ui/local-cards.ts), [`apps/alphacode/src/i18n/presentation.ts`](../apps/alphacode/src/i18n/presentation.ts)):
    - Added `/compact [focus]` argument hint, compaction savings row in `/status`, and localized delta+focus `/compact` result formatting (`en` & `zh-CN` locales + regenerated `resources.d.ts` and `review.json`).
  - **Tests**: Extended [`packages/adk-context/test/context.test.js`](../packages/adk-context/test/context.test.js), [`apps/alphacode-app-server/test/context-management.test.ts`](../apps/alphacode-app-server/test/context-management.test.ts), [`apps/alphacode-app-server/test/context-usage.test.ts`](../apps/alphacode-app-server/test/context-usage.test.ts), [`apps/alphacode-web/test/context-usage.test.tsx`](../apps/alphacode-web/test/context-usage.test.tsx), [`apps/alphacode/test/i18n.test.tsx`](../apps/alphacode/test/i18n.test.tsx), and [`apps/alphacode/test/status-bar.test.tsx`](../apps/alphacode/test/status-bar.test.tsx).
- **Verification**:
  - `bun run i18n:check` — PASS
  - `bun --bun run nx run-many -t build,typecheck,lint -p @alpha/adk @alpha/adk-context @alpha/alphacode-app-server @alpha/alphacode-web @alpha/alphacode @alpha/coding-agent @alpha/cloud-brain @alpha/alphacode-app` — PASS (29/29 tasks)
  - `bun --bun run nx run alphacode-vscode:typecheck` — PASS
  - `bun --bun run nx run @alpha/adk:test` & `@alpha/adk-context:test` — PASS
  - `bun --bun run nx run @alpha/alphacode-app-server:test` — PASS (170/170 tests across 32 files)
  - `bun --bun run --cwd apps/alphacode-web vitest run test/context-usage.test.tsx test/slash-palette.test.tsx test/session-chat.test.tsx test/session-phase2.test.tsx test/app.test.tsx` — PASS (49/49 tests across 5 files; full suite has 13 pre-existing failures in `prompt-input.test.tsx` and sidebar draft assertions unrelated to this change)
  - `bun --bun run --cwd apps/alphacode test ...` — 73/74 tests pass across 24 files (only pre-existing `launcher.test.ts` fails under Windows `zh-CN` locale expecting `"Set ADK_MODEL"`)
