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


---

## 2026-12-09 23:53 (Asia/Shanghai) — Observability & Trace Telemetry: Prompt Cache, TTFT, Retry Tracking & Trace Inspector Upgrade

- **Direction / Category**: Observability, Telemetry & Trace Inspector UX (`@alpha/adk-trace`, `@alpha/alphacode-app-server`, `@alpha/alphacode-web`) — rotated away from Agent Harness (`@alpha/coding-agent`) and Context Engineering (`/compact` & context meter).
- **External Inspiration (X / Trending Open-Source Agents)**:
  - **"If you aren't tracing, you are flying blind" / Prompt Cache & Trajectory Observability (Laminar / Langfuse / OpenCode OTLP / Coding Agent Index)**: Surfacing prompt cache hit rates, time-to-first-token (TTFT), and model retry behavior directly inside execution traces rather than hiding behind raw token sums.
  - **Claude DevTools / OpenCode Trace Inspection**: One-click error isolation, structured per-step model metrics, keyboard step navigation, and portable Markdown/JSON trace export for debugging and sharing agent trajectories.
- **Bundled Changes**:
  - **ADK Trace Telemetry & Bugfix** ([`packages/adk-trace/src/sanitize.ts`](../packages/adk-trace/src/sanitize.ts), [`packages/adk-trace/src/reducer.ts`](../packages/adk-trace/src/reducer.ts), [`packages/adk-trace/src/contracts.ts`](../packages/adk-trace/src/contracts.ts)):
    - Fixed `sanitizeEvent` stripping `cacheReadTokens` and `cacheWriteTokens` from `telemetry.usage` before reaching the trace reducer (validating finite non-negative numbers).
    - Whitelisted and reduced `model.retry` events (`attempt`, `maxAttempts`, `delayMs`, `status`, `errorCode`) into `TraceSpan.retryCount` / `errorCode` and `TraceSummary.retryCount`.
    - Extended contracts with `TraceRunMetrics`, `TraceModelStepMetrics`, and optional `firstTextMs` / `retryCount` step fields while preserving `schemaVersion: 1` compatibility.
  - **App Server Trace View & Detail** ([`apps/alphacode-app-server/src/server/trace-view.ts`](../apps/alphacode-app-server/src/server/trace-view.ts)):
    - Computed run-level `metrics` (`cacheHitRate`, `avgFirstTextMs`, `retryCount`, `errorSteps`) in `buildTraceView`.
    - Included retried model spans in `steps` with retry/error summaries and exposed structured `metrics` (including `cacheReadTokens`, `cacheWriteTokens`, `firstTextMs`, `retryCount`, `durationMs`) in `buildTraceDetail`.
  - **Web Trace Dialog, Inspector & i18n** ([`apps/alphacode-web/src/features/traces/trace-dialog.tsx`](../apps/alphacode-web/src/features/traces/trace-dialog.tsx), [`apps/alphacode-web/src/features/traces/step-inspector.tsx`](../apps/alphacode-web/src/features/traces/step-inspector.tsx), [`apps/alphacode-web/src/features/traces/transcript-rows.tsx`](../apps/alphacode-web/src/features/traces/transcript-rows.tsx), [`apps/alphacode-web/src/features/traces/format.ts`](../apps/alphacode-web/src/features/traces/format.ts), [`apps/alphacode-web/src/features/traces/icons.tsx`](../apps/alphacode-web/src/features/traces/icons.tsx), [`apps/alphacode-web/src/features/traces/trace.css`](../apps/alphacode-web/src/features/traces/trace.css)):
    - Added cache-hit pill (`Zap` icon + percentage) in the header usage chip and expanded `Run details` popover with model calls, cache read/write, cache hit rate, average TTFT, and retry count.
    - Added one-click `Errors only` toolbar toggle, retry badge on retried model steps, structured metrics grid in `StepInspector`, localized `Export Markdown` / `Export JSON` actions, `ArrowUp`/`ArrowDown` step navigation, and layered `Escape` handling (closes `StepInspector` first, then dialog).
    - Updated `en` & `zh-CN` `traces.json` catalogs and regenerated `resources.d.ts` & `review.json`.
  - **Tests**: Extended [`packages/adk-trace/test/trace.test.ts`](../packages/adk-trace/test/trace.test.ts), [`apps/alphacode-app-server/test/traces.test.ts`](../apps/alphacode-app-server/test/traces.test.ts), and [`apps/alphacode-web/test/traces.test.tsx`](../apps/alphacode-web/test/traces.test.tsx).
- **Verification**:
  - `bun run i18n:check` — PASS (0 errors)
  - `bun --bun run nx run-many -t build,typecheck,lint -p @alpha/adk-trace @alpha/alphacode-app-server @alpha/alphacode-web` — PASS (16/16 tasks)
  - `bun --bun run nx run-many -t typecheck -p @alpha/alphacode @alpha/alphacode-app alphacode-vscode @alpha/cloud-brain @alpha/harness-eval @alpha/coding-agent` — PASS (16/16 tasks)
  - `bun --bun run nx run @alpha/adk-trace:test` — PASS (7/7 tests)
  - `bun --bun run --cwd apps/alphacode-app-server test` — PASS (171/171 tests across 33 files)
  - `bun --bun run --cwd apps/alphacode-web vitest run test/traces.test.tsx test/app.test.tsx test/session-chat.test.tsx` — PASS (41/41 tests across 3 files)
  - `bun --bun run --cwd apps/alphacode-web vitest run test/traces.test.tsx test/i18n.test.tsx` — PASS (9/9 tests across 2 files)

---

## 2026-12-10 00:37 (Asia/Shanghai) — Provider Layer & Transport Resilience: Prompt Caching Controls, Streaming Usage, Retry-After / 529 Recovery & Session Cache Persistence Fix

- **Direction / Category**: Provider Layer, Model Transport Resilience & Session Usage Persistence (`@alpha/provider`, `@alpha/adk`, `@alpha/adk-session`, `@alpha/alphacode-app-server`) — rotated away from Agent Harness (`@alpha/coding-agent`), Context Engineering (`/compact`), and Observability/Trace Inspector.
- **External Inspiration (X / Trending Open-Source Agents)**:
  - **Prompt Cache Stability & Extended TTL (Claude Code / OpenCode / Codex X discussions)**: Long-running and multi-worktree coding agent sessions suffer cache expiration/misses without Anthropic `1h` prompt-cache TTL (`extended-cache-ttl-2025-04-11`) and OpenAI session-scoped `prompt_cache_key` routing.
  - **Production LLM Transport Hardening (Claude Code / OpenCode / Cline)**: Handling Anthropic HTTP `529` (`overloaded_error`), edge gateway `520`/`522`/`524` errors, `Retry-After` / `retry-after-ms` rate-limit headers, SSE idle stall timeouts, and OpenAI-compatible `stream_options: { include_usage: true }` (plus DeepSeek/proxy cache token fields) so autonomous runs recover reliably and report accurate usage & cache hit rates.
- **Bundled Changes**:
  - **Provider Transport, Streaming Usage & Prompt-Cache Controls** ([`packages/provider/src/http.ts`](../packages/provider/src/http.ts), [`packages/provider/src/sse.ts`](../packages/provider/src/sse.ts), [`packages/provider/src/errors.ts`](../packages/provider/src/errors.ts), [`packages/provider/src/types.ts`](../packages/provider/src/types.ts), [`packages/provider/src/builtin-options.ts`](../packages/provider/src/builtin-options.ts), [`packages/provider/src/builtins.ts`](../packages/provider/src/builtins.ts), [`packages/provider/src/protocols/anthropic.ts`](../packages/provider/src/protocols/anthropic.ts), [`packages/provider/src/protocols/completions.ts`](../packages/provider/src/protocols/completions.ts), [`packages/provider/src/protocols/shared.ts`](../packages/provider/src/protocols/shared.ts), [`packages/provider/src/protocols/official-types.ts`](../packages/provider/src/protocols/official-types.ts), [`packages/provider/src/stream-codecs.ts`](../packages/provider/src/stream-codecs.ts), [`packages/provider/src/index.ts`](../packages/provider/src/index.ts)):
    - Parsed `retry-after-ms`, numeric `retry-after` seconds, and HTTP-date `retry-after` plus sanitized `x-request-id` / `request-id` / `anthropic-request-id` onto `ProviderError` without leaking response body prose.
    - Added configurable `streamIdleTimeoutMs` to all built-in adapters and `readSse(...)` to abort stalled SSE streams cleanly into retryable `REQUEST_FAILED` errors while resetting on incoming chunks and SSE keepalives.
    - Enabled `stream_options: { include_usage: true }` by default for `openai-completions` streaming (opt-out via `streamIncludeUsage: false`), accepted trailing usage-only chunks with omitted `choices`, and decoded DeepSeek (`prompt_cache_hit_tokens`) and proxy cache-write (`cache_write_tokens` / `cache_creation_input_tokens`) fields.
    - Added Anthropic `promptCacheTtl?: '5m' | '1h'` (setting `ttl: '1h'` on cache breakpoints and merging `extended-cache-ttl-2025-04-11` into `anthropic-beta`) and OpenAI `promptCacheKey` (option + per-request override on `completions` / `responses` / `codex-responses`).
  - **ADK Model Retry Policy** ([`packages/adk/src/core/internal/model-retry.ts`](../packages/adk/src/core/internal/model-retry.ts), [`packages/adk/src/core/internal/model-gateway.ts`](../packages/adk/src/core/internal/model-gateway.ts)):
    - Expanded retryable transient HTTP status codes to include Anthropic `529` and Cloudflare `520`/`522`/`524`.
    - Added `computeRetryDelayMs` honoring `ProviderError.retryAfterMs` when larger than exponential backoff, safely clamped to `60_000ms` while preserving exact default backoff `[1000, 2000, 4000, 8000, 16000]`.
  - **ADK Session Persistence Bugfix & App Server Wiring** ([`packages/adk-session/src/internal/codec.ts`](../packages/adk-session/src/internal/codec.ts), [`apps/alphacode-app-server/src/chat/contracts.ts`](../apps/alphacode-app-server/src/chat/contracts.ts), [`apps/alphacode-app-server/src/runtime/create-runtime.ts`](../apps/alphacode-app-server/src/runtime/create-runtime.ts), [`apps/alphacode-app-server/src/personal/router.ts`](../apps/alphacode-app-server/src/personal/router.ts)):
    - Fixed `adk-session` codec rejecting `cacheReadTokens` and `cacheWriteTokens` in `turn.run.usage` and assistant `message.usage` with `SESSION_FORMAT_INVALID`, which previously broke session persistence whenever providers reported cached token counts.
    - Accumulated optional `cacheReadTokens` and `cacheWriteTokens` on `SessionUsage` in `sumSessionUsage`.
    - Configured `streamIdleTimeoutMs: 120_000` across coding-agent and Alfi runtimes, and wired session-scoped `promptCacheKey` (`alphacode:<sessionId>`) for `openai-responses` and official `api.openai.com` `openai-completions` endpoints.
  - **Tests**: Extended [`packages/provider/test/provider.test.js`](../packages/provider/test/provider.test.js), [`packages/provider/test/types.ts`](../packages/provider/test/types.ts), [`packages/adk/test/model-retry.test.js`](../packages/adk/test/model-retry.test.js), [`packages/adk-session/test/session.test.js`](../packages/adk-session/test/session.test.js), and [`apps/alphacode-app-server/test/providers.test.ts`](../apps/alphacode-app-server/test/providers.test.ts).
- **Verification**:
  - `bun --bun run nx run-many -t build,typecheck,lint -p @alpha/provider @alpha/adk @alpha/adk-session @alpha/alphacode-app-server` — PASS
  - `bun --bun run nx run-many -t typecheck -p @alpha/coding-agent @alpha/adk-context @alpha/adk-memory @alpha/adk-trace @alpha/alphacode @alpha/alphacode-web @alpha/alphacode-app alphacode-vscode @alpha/cloud-brain` — PASS (19/19 tasks)
  - `bun --bun run nx run @alpha/provider:test` — PASS (35/35 tests)
  - `bun --bun run nx run @alpha/adk:test` — PASS (117/117 tests across 12 files)
  - `bun --cwd packages/adk-session test` — PASS (54/54 tests across 7 files)
  - `bun --cwd apps/alphacode-app-server test` — PASS (172/172 tests across 33 files)

---

## 2026-12-10 00:29 (Asia/Shanghai) — Eval: Loop-Guard / Cache-Hit / TTFT Telemetry & Baseline-vs-Candidate Regression Gate

- **Direction / Category**: Eval & Benchmarking (`@alpha/harness-eval`) — rotated away from `@alpha/coding-agent` (Run 1), `@alpha/adk-context` / Web & CLI UX (Run 2), and `@alpha/adk-trace` / Trace Inspector (Run 3).
- **External Inspiration (X / Trending Open-Source Agents)**:
  - **Meta-Harness / Harbor / SWE-bench CI Regression Gates**: Automated baseline-vs-candidate comparison (`compareEvalReports` + `harness-eval compare --fail-on-regression`) to catch `PASS -> FAIL` regressions, token blowups, and new P0 findings before shipping harness or prompt edits.
  - **Doom-Loop & Trajectory Efficiency Grading (OpenCode / Cline / Laminar / Freehand)**: Grading not only final test pass/fail, but also runtime `loopGuard` interventions, consecutive repeated failing tool calls, model retry overhead, TTFT (`avgFirstTextMs`), and prompt-cache hit rates.
- **Bundled Changes**:
  - **Contracts & Friction Grader** ([`packages/harness-eval/src/contracts.ts`](../packages/harness-eval/src/contracts.ts), [`packages/harness-eval/src/graders/friction.ts`](../packages/harness-eval/src/graders/friction.ts)):
    - Added `LoopGuardTelemetry`, `RunTelemetry` (`retryCount`, `avgFirstTextMs`, `cacheHitRate`, `loopGuard`), and comparison report contracts (`EvalComparisonReport`, `CompareReportsOptions`, `HarnessComparisonDelta`, `TaskComparisonEntry`).
    - Extended `FrictionMetrics` and `analyzeFriction` with `loopGuardBlocks` (`LOOP_GUARD_BLOCKED`) and cross-harness `repeatedFailingCalls` (consecutive identical failing tool calls).
  - **Alpha SDK Adapter Telemetry & Bugfix** ([`packages/harness-eval/src/adapters/alpha-sdk.ts`](../packages/harness-eval/src/adapters/alpha-sdk.ts)):
    - Wired `createCodingAgent`'s `loopGuard.onIntervention` into `alpha-sdk` telemetry (`repeatedCallNudges`, `repeatedCallBlocks`, `errorStreakNudges`, `budgetWarnings`) and exported `loopGuardInterventions` in `rawLog`.
    - Extracted `retryCount`, `avgFirstTextMs`, and `cacheHitRate` from `@alpha/adk-trace` snapshots.
    - Fixed `extractAlphaToolEvents` overriding `LOOP_GUARD_BLOCKED` with `'DENIED'` on `execution === 'denied'`, and mapped ADK `result.status === 'limited'` accurately to `'budget_exceeded'`.
  - **Diagnostics & Markdown Reporting** ([`packages/harness-eval/src/report/diagnose.ts`](../packages/harness-eval/src/report/diagnose.ts), [`packages/harness-eval/src/report/markdown.ts`](../packages/harness-eval/src/report/markdown.ts)):
    - Extended `HarnessAggregate` with `budgetExceededRuns`, `avgCacheHitRate`, `totalRetries`, `avgFirstTextMs`, `totalLoopGuardBlocks`, and `totalRepeatedFailingCalls`.
    - Added `ALPHA-DOOM-LOOP`, `ALPHA-MODEL-RETRIES`, and `ALPHA-LOW-CACHE-HIT` findings and surfaced Cache Hit %, Retries, TTFT, and Loop/Repeat-Fail columns in `renderMarkdownReport`.
  - **Baseline-vs-Candidate Comparison & CLI** ([`packages/harness-eval/src/report/compare.ts`](../packages/harness-eval/src/report/compare.ts), [`packages/harness-eval/src/cli.ts`](../packages/harness-eval/src/cli.ts), [`packages/harness-eval/src/index.ts`](../packages/harness-eval/src/index.ts)):
    - Added `compareEvalReports`, `renderComparisonMarkdown`, and the `harness-eval compare <baseline.json> <candidate.json>` CLI command (`--fail-on-regression`, `--max-pass-rate-drop`, `--max-token-regression`, `--allow-new-p0`, `--harness`, `--out-md`, `--json`).
  - **Tests**: Added [`packages/harness-eval/test/compare.test.ts`](../packages/harness-eval/test/compare.test.ts) and extended [`packages/harness-eval/test/eval.test.ts`](../packages/harness-eval/test/eval.test.ts).
- **Verification**:
  - `bun --bun run nx run-many -t build,typecheck,lint,test -p @alpha/harness-eval --skip-nx-cache` — PASS (11/11 tasks)
  - `bun --bun run --cwd packages/harness-eval lint` — PASS (0 errors, 0 warnings)
  - `bun --bun run --cwd packages/harness-eval test ./test --timeout 30000` — PASS (19/19 tests, 116 assertions across 3 files)
  - `bun --no-env-file --conditions=alpha-source packages/harness-eval/src/cli.ts mock-demo` — PASS (1/1 PASS, 70% cache hit, 0/0 loop/repeat-fail)
  - `bun --bun run nx run-many -t typecheck -p @alpha/harness-eval @alpha/coding-agent @alpha/adk-trace` — PASS (10/10 tasks)


---

## 2026-12-10 01:01 (Asia/Shanghai) — Memory Engine & Governance: Field-Weighted Recall, Temporal Recency Decay, Proposal Workflow & `/memory` Subcommands

- **Direction / Category**: Persistent Memory Retrieval & Governance (`@alpha/adk-memory`, `@alpha/alphacode-app-server`, plus Web/CLI `/memory` slash palette hints) — rotated away from Agent Harness (`@alpha/coding-agent`), Context Engineering (`/compact`), Observability/Trace Inspector, Eval (`@alpha/harness-eval`), and Provider Transport.
- **External Inspiration (X / Trending Open-Source Agents)**:
  - **Temporal Recency Decay & Contextual Hybrid Recall (Mem0 / Zep / Anthropic Contextual Retrieval)**: Combining field-weighted BM25 (title/description prioritized over body), multi-term coverage, bounded exponential recency decay, and matched body excerpts (`snippet`) + `updatedAt` timestamps so coding agents prefer fresh decisions over stale ones while keeping unique historical facts retrievable.
  - **Worker Memory Firewall & Managed Review Loop (Claude Code Managed Memory / Multi-Agent Shared Memory)**: Completing the `pending/` quarantine lifecycle (`readProposal` / `approveProposal` / `rejectProposal`) and interactive `/memory list|search|pending|approve|reject` commands so worker-proposed learnings can be audited and promoted directly from chat.
- **Bundled Changes**:
  - **Shared Recall Utilities & Contracts** ([`packages/adk-memory/src/contracts.ts`](../packages/adk-memory/src/contracts.ts), [`packages/adk-memory/src/search-utils.ts`](../packages/adk-memory/src/search-utils.ts), [`packages/adk-memory/src/index.ts`](../packages/adk-memory/src/index.ts)):
    - Added `MemorySearchOptions` (`limit`, `types`, `kinds`, `recencyHalfLifeDays`, `nowMs`), `MemorySearchKind`, and optional `updatedAt` on `MemorySearchHit`, while preserving backward-compatible `number | MemorySearchOptions` signatures.
    - Implemented `computeRecencyMultiplier` (bounded `[0.5, 1.0]` exponential decay with 45-day default half-life), `computeTermCoverageBonus`, `extractMatchSnippet` (contextual secret-scrubbed body excerpt around best match), and `tokenizeQueryTerms`.
    - Added `readProposal`, `approveProposal`, and `rejectProposal` to `MemoryStore`.
  - **SQLite FTS5 & FS Store Upgrades** ([`packages/adk-memory/src/sqlite/index.ts`](../packages/adk-memory/src/sqlite/index.ts), [`packages/adk-memory/src/fs/index.ts`](../packages/adk-memory/src/fs/index.ts)):
    - Upgraded derived `memory_files` (added `body` column) and `memory_files_fts` (split `title_lex`/`title_cjk` vs `tokens_lex`/`tokens_cjk` with 4× title/description BM25 weighting) with non-destructive automatic migration for existing SQLite databases.
    - Fixed SQLite `bm25()` score inversion (negative BM25 ranks now map monotonically to positive relevance scores), combined with term coverage, recency decay, user-lock priority boost, `types`/`kinds` SQL filtering, and matched body snippets.
    - Upgraded pure-filesystem search fallback to parity (identifier splitting, CJK bigrams, field weights, coverage, recency decay, filtering, contextual snippets) and implemented `readProposal`, `approveProposal` (promotes to `topics/`, deletes `pending/`, rebuilds `MEMORY.md`), and `rejectProposal`.
  - **ADK Memory Plugin & History Search Fixes** ([`packages/adk-memory/src/plugin.ts`](../packages/adk-memory/src/plugin.ts), [`apps/alphacode-app-server/src/memory/history-search.ts`](../apps/alphacode-app-server/src/memory/history-search.ts)):
    - Extended `memory_search` tool schema with optional `type` (`user|feedback|project|reference`) and `kind` (`topic|rollout`) filters and returned `updatedAt` + `score` per hit.
    - Fixed CJK bigram bug in `createSessionHistorySearcher` (`tokenizeCjkBigrams(phrase)` string was previously spread into characters instead of whitespace-split), added `tokenizeLexical` identifier matching, and applied 60-day recency decay to past session hits.
  - **Runtime `/memory` Subcommands & Slash Hints** ([`apps/alphacode-app-server/src/runtime/create-runtime.ts`](../apps/alphacode-app-server/src/runtime/create-runtime.ts), [`apps/alphacode-web/src/i18n/locales/en/sessions.json`](../apps/alphacode-web/src/i18n/locales/en/sessions.json), [`apps/alphacode-web/src/i18n/locales/zh-CN/sessions.json`](../apps/alphacode-web/src/i18n/locales/zh-CN/sessions.json), [`apps/alphacode/src/i18n/locales/en/chat.json`](../apps/alphacode/src/i18n/locales/en/chat.json), [`apps/alphacode/src/i18n/locales/zh-CN/chat.json`](../apps/alphacode/src/i18n/locales/zh-CN/chat.json)):
    - Added `/memory list [user|project]`, `/memory search <query>`, `/memory pending`, `/memory approve <slug>`, and `/memory reject <slug>`, and surfaced pending proposal counts in `/memory` status.
    - Updated Web/CLI slash palette hints (`en` & `zh-CN`) and regenerated `resources.d.ts` + `review.json`.
  - **Tests**: Extended [`packages/adk-memory/test/memory.test.ts`](../packages/adk-memory/test/memory.test.ts) and [`apps/alphacode-app-server/test/memory.test.ts`](../apps/alphacode-app-server/test/memory.test.ts).
- **Verification**:
  - `bun run i18n:check` — PASS (0 errors)
  - `bun --bun run nx run-many -t build,typecheck,lint,test -p @alpha/adk-memory --skip-nx-cache` — PASS (6/6 tasks; 12/12 tests, 103 assertions)
  - `bun --bun run nx run-many -t build,typecheck,lint -p @alpha/alphacode-app-server @alpha/alphacode-web @alpha/alphacode --skip-nx-cache` — PASS (17/17 tasks)
  - `bun --bun run nx run-many -t typecheck -p @alpha/alphacode-app alphacode-vscode @alpha/cloud-brain @alpha/coding-agent @alpha/harness-eval` — PASS (15/15 tasks)
  - `bun --cwd apps/alphacode-app-server test` — PASS (174/174 tests, 1599 assertions across 32 files)
  - `bun --bun run --cwd apps/alphacode-web vitest run test/slash-palette.test.tsx test/i18n.test.tsx` — PASS (7/7 tests across 2 files)
  - `bun --cwd apps/alphacode test` — 73/74 pass across 19 files (only pre-existing `launcher.test.ts` fails under Windows `zh-CN` locale expecting `"Set ADK_MODEL"`)


---

## 2026-12-10 01:32 (Asia/Shanghai) — Workspace Code Review UX & Git Actions: Interactive Diff Review Workbench

- **Direction / Category**: Workspace Code Review UX & Git File Actions (`@alpha/alphacode-app-server`, `@alpha/alphacode-web`, i18n) — rotated away from Agent Harness (`@alpha/coding-agent`), Context Engineering (`/compact`), Observability/Trace Inspector, Eval (`@alpha/harness-eval`), Provider Transport, and Memory Engine (`@alpha/adk-memory`).
- **External Inspiration (X / Trending Open-Source Agents)**:
  - **"Implementation Sandwich" Right-Side Review Loop (Cursor / Codex App / Claude Code Diff Sidebar)**: Shifting human review from read-only raw patches to an actionable review workbench where developers filter changed files, inspect dual-column line numbers and status semantics, stage/unstage or safely discard individual files, and send a specific file back into chat for targeted fixes.
  - **Safe Destructive Confirmation & Accessibility Polish (`better-ui`, `better-accessibility`, `better-writing`)**: Non-nested semantic `<article>` file cards, color+glyph+badge status indicators (WCAG 1.4.1), inline explicit confirmation before discarding uncommitted edits or deleting untracked files, and persistent `role="status"` live announcements.
- **Bundled Changes**:
  - **Server Git File Actions & Path Safety** ([`apps/alphacode-app-server/src/server/git.ts`](../apps/alphacode-app-server/src/server/git.ts), [`apps/alphacode-app-server/src/server/server.ts`](../apps/alphacode-app-server/src/server/server.ts)):
    - Added `GitFileAction` (`stage` | `unstage` | `discard`), `GitActionError`, strict relative path validation (blocking path traversal, absolute paths, NUL/newlines, `.git/**`, and non-repo roots), and `applyWorkspaceGitFileAction` returning the refreshed `WorkspaceGitSnapshot`.
    - Handled edge cases across tracked modifications, staged-new files (`git rm -f`), initial repositories without `HEAD` (`git rm --cached`), and untracked files (safe `lstat` non-directory check before removal).
    - Exposed `POST /api/projects/:id/git/action` and `POST /api/sessions/:id/git/action` with existing project-busy and scope checks.
  - **Unified Diff Parser & Syntax Highlighting** ([`apps/alphacode-web/src/features/sessions/diff-utils.ts`](../apps/alphacode-web/src/features/sessions/diff-utils.ts), [`apps/alphacode-web/src/features/sessions/workspace-diff.css`](../apps/alphacode-web/src/features/sessions/workspace-diff.css), [`apps/alphacode-web/src/features/sessions/git-api.ts`](../apps/alphacode-web/src/features/sessions/git-api.ts)):
    - Added `parseUnifiedDiff` computing exact old/new line numbers per hunk, cleanly stripping repeated `diff --git` headers when staged and unstaged diffs are concatenated, and applying `lowlight` syntax highlighting for context lines via shared OKLCH token styles.
    - Added `filterChangedFiles`, `countGitFileBuckets`, `statusBadgeLetter`, and client API `applyWorkspaceGitFileAction`.
  - **Interactive Web Diff Review Workbench & i18n** ([`apps/alphacode-web/src/features/sessions/workspace-diff-sheet.tsx`](../apps/alphacode-web/src/features/sessions/workspace-diff-sheet.tsx), [`apps/alphacode-web/src/i18n/locales/en/sessions.json`](../apps/alphacode-web/src/i18n/locales/en/sessions.json), [`apps/alphacode-web/src/i18n/locales/zh-CN/sessions.json`](../apps/alphacode-web/src/i18n/locales/zh-CN/sessions.json), [`apps/alphacode-web/src/i18n/resources.d.ts`](../apps/alphacode-web/src/i18n/resources.d.ts), [`apps/alphacode-web/src/i18n/review.json`](../apps/alphacode-web/src/i18n/review.json)):
    - Added file path search filter with empty-filter recovery, `All / Staged / Unstaged` bucket tabs with counts, and header `Expand all / Collapse all` toggle.
    - Upgraded file diff cards to semantic `<article aria-label={path}>` regions with status letters (`M`/`A`/`D`/`R`/`U`), `Staged` badges, dual-column `tabular-nums` line-number gutters, per-file `Stage` / `Unstage`, `Ask AlphaCode` (injects file reference into current session draft and focuses composer), `Copy path`, and inline two-step `Discard` confirmation (`Escape` to cancel).
    - Fixed stale `notGitRepoHint` copy in both `en` and `zh-CN` catalogs to accurately reference `/init`.
  - **Tests**: Extended [`apps/alphacode-app-server/test/git-snapshot.test.ts`](../apps/alphacode-app-server/test/git-snapshot.test.ts), [`apps/alphacode-web/test/fixtures/session-api.ts`](../apps/alphacode-web/test/fixtures/session-api.ts), and [`apps/alphacode-web/test/workspace-diff-sheet.test.tsx`](../apps/alphacode-web/test/workspace-diff-sheet.test.tsx), and added [`apps/alphacode-web/test/diff-utils.test.ts`](../apps/alphacode-web/test/diff-utils.test.ts).
- **Verification**:
  - `bun run i18n:check` — PASS (0 errors)
  - `bun --bun run nx run-many -t build,typecheck,lint -p @alpha/alphacode-app-server @alpha/alphacode-web --skip-nx-cache` — PASS (14/14 tasks)
  - `bun --bun run nx run-many -t typecheck -p @alpha/alphacode-app alphacode-vscode @alpha/alphacode` — PASS (13/13 tasks)
  - `bun test apps/alphacode-app-server/test/git-snapshot.test.ts` — PASS (4/4 tests, 39 assertions; full `alphacode-app-server` suite 175/175 other tests passed alongside)
  - `bun --bun run --cwd apps/alphacode-web vitest run test/diff-utils.test.ts test/workspace-diff-sheet.test.tsx test/i18n.test.tsx test/app.test.tsx test/session-chat.test.tsx` — PASS (46/46 tests across 5 files)


---

## 2026-12-10 02:02 (Asia/Shanghai) — VS Code Extension IDE-Native Workflow: Live Diagnostics & Quick Fix, Native Diff Review, Slash Palette, Reasoning Effort & Session Fork/Rewind

- **Direction / Category**: IDE Integration & VS Code Extension UX (`alphacode-vscode`) — rotated to an untouched client surface away from Agent Harness (`@alpha/coding-agent`), Context Engineering (`/compact`), Observability/Trace Inspector, Eval (`@alpha/harness-eval`), Provider Transport, Memory Engine (`@alpha/adk-memory`), and Web Git Diff Workbench.
- **External Inspiration (X / Trending Open-Source & IDE Coding Agents)**:
  - **Tight IDE Diagnostics Feedback Loop (Cursor "Fix with AI" / Claude Code IDE Diagnostics / Codex IDE)**: Feeding live `vscode.languages.getDiagnostics()` problems directly into the agent composer via a toggleable diagnostics chip and a non-intrusive Quick Fix lightbulb CodeAction (`Fix with AlphaCode`), removing manual error copy-pasting.
  - **Session Steering & Native Diff Parity (Claude Code `/rewind` & `/fork`, OpenCode Context Tiers & Slash Commands)**: Bringing session branching (`forkSession`), turn rewinding with prompt restoration (`rewindSession`), reasoning effort control, keyboard-navigable `/` slash commands, tiered context meters with one-click `/compact`, and native VS Code diff inspection (`git.openChange`) directly into the sidebar, alongside WCAG 2.2 keyboard/focus polish (`better-accessibility`, `better-ui`, `better-writing`).
- **Bundled Changes**:
  - **Shared Protocol & Pure Helpers** ([`apps/alphacode-vscode/src/shared/protocol.ts`](../apps/alphacode-vscode/src/shared/protocol.ts), [`apps/alphacode-vscode/src/shared/ide-helpers.ts`](../apps/alphacode-vscode/src/shared/ide-helpers.ts)):
    - Extended protocol with `DiagnosticItem`, `IdeDiagnosticsSummary`, `ForkSessionOptions`, `RewindSessionOptions`, `RewindSessionResult`, `PrefillPromptPayload`, `compaction` / `cacheReadTokens` / `cacheWriteTokens` telemetry fields, `forkSession` / `rewindSession` RPC methods, and `ide:prefillPrompt` host message.
    - Added pure, unit-tested helpers `sortAndCapDiagnostics`, `formatDiagnosticsPromptBlock`, `formatPromptWithContext`, `classifyContextTier` (`normal < 75%`, `warning 75%–89%`, `critical >= 90%` + compaction savings delta), `filterSlashCommands`, `formatCompactTokens`, and `formatDiagnosticChipLabel`.
  - **VS Code Extension Host & Quick Fix Provider** ([`apps/alphacode-vscode/src/extension/ide-context.ts`](../apps/alphacode-vscode/src/extension/ide-context.ts), [`apps/alphacode-vscode/src/extension/code-actions.ts`](../apps/alphacode-vscode/src/extension/code-actions.ts), [`apps/alphacode-vscode/src/extension/sidebar-provider.ts`](../apps/alphacode-vscode/src/extension/sidebar-provider.ts), [`apps/alphacode-vscode/src/extension/extension.ts`](../apps/alphacode-vscode/src/extension/extension.ts), [`apps/alphacode-vscode/package.json`](../apps/alphacode-vscode/package.json)):
    - Tracked debounced `vscode.languages.onDidChangeDiagnostics` for the active file and workspace counts, plus range-snippet & document diagnostic collectors.
    - Registered `AlphaCodeQuickFixProvider` (`CodeActionKind.QuickFix`, non-preferred so it never hijacks language quick fixes) plus `alphacode.addDiagnosticsToChat` (editor context menu & command palette) and `alphacode.fixDiagnosticAtRange`.
    - Wired `forkSession` (`POST /api/sessions/:id/fork`), `rewindSession` (`POST /api/sessions/:id/rewind`), `sendPromptToChat`, and guarded `ide:openDiff` handling in `AlphaCodeSidebarProvider`.
  - **Webview Sidebar UX & Accessibility Polish** ([`apps/alphacode-vscode/webview/src/App.tsx`](../apps/alphacode-vscode/webview/src/App.tsx), [`apps/alphacode-vscode/webview/src/components/Composer.tsx`](../apps/alphacode-vscode/webview/src/components/Composer.tsx), [`apps/alphacode-vscode/webview/src/components/MessageList.tsx`](../apps/alphacode-vscode/webview/src/components/MessageList.tsx), [`apps/alphacode-vscode/webview/src/components/ToolRow.tsx`](../apps/alphacode-vscode/webview/src/components/ToolRow.tsx), [`apps/alphacode-vscode/webview/src/components/TopBar.tsx`](../apps/alphacode-vscode/webview/src/components/TopBar.tsx), [`apps/alphacode-vscode/webview/src/styles.css`](../apps/alphacode-vscode/webview/src/styles.css)):
    - Added active-file diagnostics toggle chip, keyboard-navigable `/` slash command palette (`/compact`, `/fork`, `/plan`, `/build`, `/memory`, `/status`, `/clear`), Reasoning Effort selector pill (`Off`–`Extra high`), and tiered Context Usage popover with token breakdown, compaction delta, and one-click `Compact context`.
    - Added `View diff` button in `ToolRow` for edit/diff tool calls (opening VS Code's native `git.openChange` diff view), per-turn `Fork` & inline-confirmed `Rewind` actions in `MessageList` (restoring rewound prompt into composer), and thread `Fork` buttons in `TopBar`.
    - Fixed WCAG 2.4.7 missing `:focus-visible` outlines, replaced nested `<div role="button">` thread items with semantic buttons, paired status colors with icons/text, added persistent `role="status"` live announcements, and honored `@media (prefers-reduced-motion: reduce)`.
  - **Tests**: Added [`apps/alphacode-vscode/test/ide-helpers.test.ts`](../apps/alphacode-vscode/test/ide-helpers.test.ts).
- **Verification**:
  - `bun --bun run nx run-many -t build,typecheck,lint,test -p alphacode-vscode --skip-nx-cache` — PASS (4/4 tasks; 21/21 tests, 53 assertions across 3 files)
  - `bun --bun run nx run-many -t typecheck -p @alpha/alphacode-app-server @alpha/alphacode-web @alpha/alphacode-app alphacode-vscode` — PASS (14/14 tasks)


---

## 2026-12-10 02:34 (Asia/Shanghai) — Multi-Agent Teams Control Plane: Live Activity Telemetry, Turn-Budget Enforcement, Pause/Resume Controls, Worktree Diff Preview & Channel UX Polish

- **Direction / Category**: Multi-Agent Teams Orchestration, Observability & Web Channel UX (`@alpha/alphacode-app-server`, `@alpha/alphacode-web`, i18n) — rotated to an untouched full-stack domain away from Agent Harness (`@alpha/coding-agent`), Context Engineering (`/compact`), Observability/Trace Inspector, Eval (`@alpha/harness-eval`), Provider Transport, Memory Engine (`@alpha/adk-memory`), Web Git Diff Workbench, and VS Code Extension (`alphacode-vscode`).
- **External Inspiration (X / Trending Multi-Agent Coding Systems)**:
  - **Claude Code Agent Teams & Step-Budget / Handoff Governance**: Enforcing hard turn-budget limits (`maxTurns`) with clean human-escalation pauses instead of runaway loops, surfacing which teammate holds the worktree write lock and what tool they are currently running, and persisting per-turn execution telemetry (`traceSummary`) directly onto channel messages.
  - **Codex / Cursor Background Agents & OpenCode Multi-Agent Control Plane**: Turning autonomous team channels into steerable workflows with non-destructive `Stop` / `Resume` controls (preserving isolated git worktrees), live in-channel worktree diff previews, keyboard-navigable `@mention` filtering, safe inline delete confirmation (`better-accessibility`, `better-ui`, `better-writing`), and SPA deep-link routing for `/teams/*`.
- **Bundled Changes**:
  - **Server Contracts, Live Activity Telemetry & Turn-Budget Guard** ([`apps/alphacode-app-server/src/teams/contracts.ts`](../apps/alphacode-app-server/src/teams/contracts.ts), [`apps/alphacode-app-server/src/teams/coordinator.ts`](../apps/alphacode-app-server/src/teams/coordinator.ts)):
    - Added `TeamChannelStage` and `TeamActiveActivity` (`employeeId`, `stage`, `toolName`, `toolDetail`, `toolCount`, `startedAt`) exposed on `TeamRoomView.activeActivity`, wired into `runEmployeeTurn` and `runOneShotTextModel` via `tool.start`/`tool.end` runtime events.
    - Exported `hasTurnBudget`, `formatTraceSummary`, and `summarizeToolDetail`; enforced `maxTurns` before each channel lifecycle turn (cleanly pausing to `waiting_pr` with an informative system notice and releasing `writeLockOwner`) and persisted per-turn `traceSummary` onto employee messages.
    - Added `cancelChannel` (non-destructively aborts active turns, immediately clears `activeRuntimes` with identity-safe `finally` cleanup to prevent cancel→resume races, preserves the worktree branch) and `resumeChannel` (auto-expands `maxTurns` by `+8` when exhausted and relaunches the lifecycle with an optional directive).
    - Upgraded `readChannelArtifact` to support `kind === "preview"` worktree artifacts, returning live `git diff --stat`, `git status --short`, and capped unified diff against `baseCommit`.
  - **Server HTTP Routes & SPA Deep-Link Fix** ([`apps/alphacode-app-server/src/server/teams.ts`](../apps/alphacode-app-server/src/server/teams.ts), [`apps/alphacode-app-server/src/server/server.ts`](../apps/alphacode-app-server/src/server/server.ts)):
    - Exposed `POST /api/teams/channels/:id/cancel` and `POST /api/teams/channels/:id/resume`.
    - Fixed SPA route fallback in `server.ts` so refreshing `/teams/channels/:id` and `/teams/employees/:id` serves `index.html` instead of `404`.
  - **Web Channel Workbench, Helpers & i18n** ([`apps/alphacode-web/src/features/teams/api.ts`](../apps/alphacode-web/src/features/teams/api.ts), [`apps/alphacode-web/src/features/teams/channel-helpers.ts`](../apps/alphacode-web/src/features/teams/channel-helpers.ts), [`apps/alphacode-web/src/features/teams/channel-page.tsx`](../apps/alphacode-web/src/features/teams/channel-page.tsx), [`apps/alphacode-web/src/i18n/locales/en/workspace.json`](../apps/alphacode-web/src/i18n/locales/en/workspace.json), [`apps/alphacode-web/src/i18n/locales/zh-CN/workspace.json`](../apps/alphacode-web/src/i18n/locales/zh-CN/workspace.json), [`apps/alphacode-web/src/i18n/resources.d.ts`](../apps/alphacode-web/src/i18n/resources.d.ts), [`apps/alphacode-web/src/i18n/review.json`](../apps/alphacode-web/src/i18n/review.json)):
    - Added header turn-budget pill (`turnsUsed/maxTurns` with warning/exhausted icon+color tiers), `Stop run` / `Resume run` actions, and inline two-step `Delete channel` confirmation (`Escape` cancels; fixes accidental one-click deletion and misleading `common:close` aria-label).
    - Upgraded the busy indicator with active stage badge, live tool name/detail, tool count, and ticking elapsed timer (`motion-safe:animate-pulse`), rendered per-message `traceSummary` pills, added a persistent `role="status"` live announcement region, enabled clickable worktree diff preview artifacts and `writeLockOwner` member badges in the Assets drawer, and upgraded `@mention` to a keyboard-navigable filtered listbox (`ArrowUp`/`ArrowDown`/`Enter`/`Tab`/`Escape`).
  - **Tests**: Extended [`apps/alphacode-app-server/test/teams.test.ts`](../apps/alphacode-app-server/test/teams.test.ts) and [`apps/alphacode-web/test/teams.test.tsx`](../apps/alphacode-web/test/teams.test.tsx), and added [`apps/alphacode-web/test/channel-helpers.test.ts`](../apps/alphacode-web/test/channel-helpers.test.ts).
- **Verification**:
  - `bun run i18n:check` — PASS (0 errors)
  - `bun --bun run nx run-many -t build,typecheck,lint -p @alpha/alphacode-app-server @alpha/alphacode-web --skip-nx-cache` — PASS (14/14 tasks)
  - `bun --bun run nx run-many -t typecheck -p @alpha/alphacode-app alphacode-vscode @alpha/alphacode` — PASS (13/13 tasks)
  - `bun --cwd apps/alphacode-app-server test` — PASS (178/178 tests, 1637 assertions across 32 files, including 16/16 in `teams.test.ts`)
  - `bun --bun run --cwd apps/alphacode-web vitest run test/channel-helpers.test.ts test/teams.test.tsx test/i18n.test.tsx test/app.test.tsx test/session-chat.test.tsx` — PASS (50/50 tests across 5 files)


---

## 2026-12-10 03:03 (Asia/Shanghai) — Deterministic Agent Lifecycle Hooks (`PreToolUse` / `PostToolUse` / `Stop`), Trusted Config Loader & CLI `/hooks` + `doctor` Governance

- **Direction / Category**: Agent Extensibility, Deterministic Safety Hooks & CLI/Runtime Governance (`@alpha/coding-agent`, `@alpha/alphacode-app-server`, `@alpha/alphacode`, `@alpha/alphacode-web`, i18n) — rotated away from Multi-Agent Teams Control Plane (Run 9), VS Code Extension (Run 8), Web Git Diff Workbench (Run 7), Memory Engine (Run 6), Provider Transport (Run 5), Eval (Run 4), Trace Inspector (Run 3), and Context Engineering (Run 2).
- **External Inspiration (X / Trending Open-Source Coding Agents)**:
  - **Claude Code Deterministic Lifecycle Hooks (`PreToolUse` / `PostToolUse` / `Stop`)**: Shifting mechanical engineering invariants (blocking edits to `.env`/secrets, blocking destructive commands, auto-formatting/linting edited files, or triggering stop notifications) out of probabilistic prompts into deterministic shell hooks with JSON stdin payloads, exit-code `2` / JSON `{ decision: "block" }` gating, and bounded `PostToolUse` feedback.
  - **Trust-Gated Project Hook Governance (Claude Code / OpenCode / Codex CLI Security Boundary)**: Supporting Claude Code-compatible grouped config and flat array schemas in `~/.alphacode/hooks.json` and `<workspace>/.alphacode/hooks.json`, while strictly refusing to load or execute project-level hooks unless the workspace is explicitly listed in `skills.trustedProjects` (emitting actionable diagnostics in `/hooks` and `alphacode doctor`).
- **Bundled Changes**:
  - **Core Lifecycle Hooks Engine & Process Stdin** ([`packages/coding-agent/src/process/run-command.ts`](../packages/coding-agent/src/process/run-command.ts), [`packages/coding-agent/src/hooks/contracts.ts`](../packages/coding-agent/src/hooks/contracts.ts), [`packages/coding-agent/src/hooks/load.ts`](../packages/coding-agent/src/hooks/load.ts), [`packages/coding-agent/src/hooks/plugin.ts`](../packages/coding-agent/src/hooks/plugin.ts), [`packages/coding-agent/src/hooks/index.ts`](../packages/coding-agent/src/hooks/index.ts), [`packages/coding-agent/src/contracts.ts`](../packages/coding-agent/src/contracts.ts), [`packages/coding-agent/src/create-coding-agent.ts`](../packages/coding-agent/src/create-coding-agent.ts), [`packages/coding-agent/src/index.ts`](../packages/coding-agent/src/index.ts)):
    - Added optional UTF-8 `stdin` piping (with safe `EPIPE` handling) to `runProcess` while keeping `stdio[0] = 'ignore'` unchanged for normal commands.
    - Implemented `matchesHookTool` (exact, `*`, pipe-separated lists, `*` globs, `/regex/`), `parseHooksConfig` (Claude Code grouped format + flat array format with non-fatal diagnostics), and trust-gated `loadHooks` (detecting untrusted project hooks with `HOOK_UNTRUSTED_PROJECT` without executing them).
    - Implemented `createLifecycleHooksPlugin` supporting `PreToolUse` (short-circuiting before approval prompts on exit code `2` or JSON `{ decision: "block" }` into structured `HOOK_BLOCKED` JSON, optional `failClosed`, transient `additionalContext` notes), `PostToolUse` (injecting bounded `hookFeedback` onto JSON tool results without breaking `ok`/`data` contracts, plus exit-2 corrective notes), and `Stop` (bounded async `run.end` execution with clean Windows-safe `dispose()` draining).
    - Fixed Windows PowerShell (`pwsh -Command`) exit-code collapse by explicitly propagating `$LASTEXITCODE` / `$?` so exit code `2` works identically across Windows, macOS, and Linux.
    - Wired explicit opt-in `lifecycleHooks` in `createCodingAgent` (ordered after `loopGuard` and before `createCodingPlugin` approval prompts, respecting the no-untrusted-auto-discovery invariant).
  - **App Server Trusted Runtime Loading, `/hooks` Command & Tool Card Polish** ([`apps/alphacode-app-server/src/runtime/hooks.ts`](../apps/alphacode-app-server/src/runtime/hooks.ts), [`apps/alphacode-app-server/src/runtime/create-runtime.ts`](../apps/alphacode-app-server/src/runtime/create-runtime.ts), [`apps/alphacode-app-server/src/runtime/tool-records.ts`](../apps/alphacode-app-server/src/runtime/tool-records.ts), [`apps/alphacode-app-server/src/runtime/skills.ts`](../apps/alphacode-app-server/src/runtime/skills.ts), [`apps/alphacode-app-server/package.json`](../apps/alphacode-app-server/package.json)):
    - Added `runtimeHookRoots`, `loadRuntimeHooks`, `formatHooksStatus`, and per-session hook telemetry (`HookSessionStats`), exported via `@alpha/alphacode-app-server/hooks`.
    - Wired trusted runtime hooks into `createRuntime`, added `/hooks` local command (reporting configured rules, trust status, diagnostics, and live session activity), and reserved `"hooks"` in `RESERVED_SKILL_NAMES`.
    - Enhanced `completeToolRecord` to surface `HOOK_BLOCKED` / `LOOP_GUARD_BLOCKED` reasons cleanly on denied tool cards and append `hook:` feedback lines on succeeded coding tool calls.
  - **CLI `doctor` Check, CLI/Web `/hooks` Slash Palette & i18n** ([`apps/alphacode/src/doctor.ts`](../apps/alphacode/src/doctor.ts), [`apps/alphacode/src/ui/commands.ts`](../apps/alphacode/src/ui/commands.ts), [`apps/alphacode-web/src/features/sessions/slash-command-palette.tsx`](../apps/alphacode-web/src/features/sessions/slash-command-palette.tsx), [`apps/alphacode-web/src/features/sessions/session-pane.tsx`](../apps/alphacode-web/src/features/sessions/session-pane.tsx), plus `en`/`zh-CN` catalogs, `resources.d.ts`, and `review.json`):
    - Added `hooks` health check to `alphacode doctor` (reporting active `PreToolUse`/`PostToolUse`/`Stop` counts or warning on untrusted/invalid hook configs).
    - Exposed `/hooks` in both CLI TUI and Web composer slash command palettes with localized `en` & `zh-CN` copy.
  - **Tests**: Added [`packages/coding-agent/test/lifecycle-hooks.test.js`](../packages/coding-agent/test/lifecycle-hooks.test.js), [`apps/alphacode-app-server/test/hooks.test.ts`](../apps/alphacode-app-server/test/hooks.test.ts), and [`apps/alphacode/test/hooks-doctor.test.ts`](../apps/alphacode/test/hooks-doctor.test.ts); updated [`packages/coding-agent/test/boundary.test.js`](../packages/coding-agent/test/boundary.test.js), [`packages/coding-agent/test/types.ts`](../packages/coding-agent/test/types.ts), [`apps/alphacode/test/cli-batch1.test.tsx`](../apps/alphacode/test/cli-batch1.test.tsx), and [`apps/alphacode-web/test/slash-palette.test.tsx`](../apps/alphacode-web/test/slash-palette.test.tsx).
- **Verification**:
  - `bun run i18n:check` — PASS (0 errors)
  - `bun --bun run nx run-many -t build,typecheck,lint,test -p @alpha/coding-agent --skip-nx-cache` — PASS (8/8 tasks; 96/96 tests across 10 files)
  - `bun --bun run nx run-many -t build,typecheck,lint -p @alpha/alphacode-app-server @alpha/alphacode @alpha/alphacode-web` — PASS (17/17 tasks)
  - `bun --bun run nx run-many -t typecheck -p @alpha/harness-eval @alpha/cloud-brain @alpha/alphacode-app alphacode-vscode` — PASS (14/14 tasks)
  - `bun --cwd apps/alphacode-app-server test` — PASS (181/181 tests, 1658 assertions across 37 files)
  - `bun test apps/alphacode/test/cli-batch1.test.tsx apps/alphacode/test/hooks-doctor.test.ts apps/alphacode/test/i18n.test.tsx apps/alphacode/test/architecture.test.ts` — PASS (14/14 tests, 99 assertions across 4 files)
  - `bun --bun run --cwd apps/alphacode-web vitest run test/slash-palette.test.tsx test/i18n.test.tsx` — PASS (7/7 tests across 2 files)


---

## 2026-12-10 03:35 (Asia/Shanghai) — Headless CLI Automation & CI Runner (`alphacode exec` & `alphacode review`)

- **Direction / Category**: CLI Headless Automation, CI/CD Integration & Non-Interactive Ergonomics (`@alpha/alphacode`, `@alpha/alphacode-app-server`, i18n) — rotated to an untouched surface away from Lifecycle Hooks (Run 10), Multi-Agent Teams Control Plane (Run 9), VS Code Extension (Run 8), Web Git Diff Workbench (Run 7), Memory Engine (Run 6), Provider Transport (Run 5), Eval (Run 4), Trace Inspector (Run 3), Context Engineering (Run 2), and Loop Guard (Run 1).
- **External Inspiration (X / Trending Open-Source Coding Agents)**:
  - **Claude Code Headless Print Mode (`-p --output-format text|json|stream-json --max-turns`) & Unix Stdin Composition**: Supporting single-document machine-parseable `--output-format json` alongside streaming NDJSON (`--output-format stream-json` / `--json`), composing piped `stdin` together with prompt arguments (`git diff | alphacode exec "summarize risks"`), and enforcing deterministic `--max-turns` budgets.
  - **Codex CLI `codex exec` & Automated PR Review Workflows**: Adding non-interactive execution timeout guards (`--timeout 30s|5m|90` exiting with POSIX code `124`), chained headless session continuation (`-c` / `--continue`), quiet stderr mode (`-q` / `--quiet`), and read-only-by-default `alphacode review` with `--base`, `--commit`, and `--staged` target selectors.
- **Bundled Changes**:
  - **Server & Runtime Turn-Budget Support** ([`apps/alphacode-app-server/src/config.ts`](../apps/alphacode-app-server/src/config.ts), [`apps/alphacode-app-server/src/runtime/create-runtime.ts`](../apps/alphacode-app-server/src/runtime/create-runtime.ts), [`apps/alphacode-app-server/src/server/server.ts`](../apps/alphacode-app-server/src/server/server.ts)):
    - Added optional `maxModelCalls?: number` to `AppConfig` and wired it into `createCodingAgent`'s `limits.maxModelCalls`.
    - Validated `config.maxModelCalls` (`1..1000` positive safe integer) in `POST /api/connect` and passed it as a per-session runtime override without persisting it into `projects.json`.
  - **CLI Flag Parsing, Config & Review Prompts** ([`apps/alphacode/src/cli-args.ts`](../apps/alphacode/src/cli-args.ts), [`apps/alphacode/src/config.ts`](../apps/alphacode/src/config.ts), [`apps/alphacode/src/prompts.ts`](../apps/alphacode/src/prompts.ts)):
    - Added `ExecOutputFormat` (`text | json | stream-json`), `parseDurationMs` (`ms`/`s`/`m`/`h`/bare seconds, bounded `1ms..24h`), `parseMaxTurns` (`1..1000`), `--output-format`, `--timeout`, `--max-turns` (plus `ALPHACODE_MAX_TURNS`), `-q`/`--quiet`, `-c`/`--continue`, and review target selectors `--commit <sha>` & `--staged` with conflict validation (`--continue` vs `--session`, `--base`/`--commit`/`--staged`, `--json` vs `--output-format`).
    - Defaulted `alphacode review` to read-only `plan` interaction mode unless `--yolo` / `--permission full` is explicitly requested, and expanded `buildReviewPrompt` to support `--base`, `--commit`, `--staged`, and `scope`.
  - **Headless Runner, Stdin Composition & Telemetry** ([`apps/alphacode/src/exec.ts`](../apps/alphacode/src/exec.ts), [`apps/alphacode/src/index.tsx`](../apps/alphacode/src/index.tsx)):
    - Added `composeExecPrompt` and wired non-TTY stdin reading in `exec` so piped input composes cleanly with prompt arguments instead of being dropped.
    - Wired `-c`/`--continue` in `exec` / `review` to resume the latest workspace session cleanly via `manager.listSessions()` + `manager.openSession(...)`.
    - Upgraded `runExec` with single-document `ExecJsonReport` (`outputFormat: "json"`), enriched `stream-json` `turn.completed` telemetry (`durationMs`, `timedOut`, `toolSummary`, `approvalsDenied`, `usage` delta), `--timeout` cancellation with grace fallback and exit code `124`, `--quiet` stderr suppression, ordered `tool.start` -> `tool.end` emission for fast single-snapshot terminal tools, and clean `\n\n` separation between consecutive assistant messages in `text` mode.
  - **Bilingual CLI i18n & Help** ([`apps/alphacode/src/i18n/bootstrap.ts`](../apps/alphacode/src/i18n/bootstrap.ts), [`apps/alphacode/src/i18n/locales/en/cli.json`](../apps/alphacode/src/i18n/locales/en/cli.json), [`apps/alphacode/src/i18n/locales/zh-CN/cli.json`](../apps/alphacode/src/i18n/locales/zh-CN/cli.json), [`apps/alphacode/src/i18n/hard-string-exceptions.json`](../apps/alphacode/src/i18n/hard-string-exceptions.json), [`apps/alphacode/src/i18n/resources.d.ts`](../apps/alphacode/src/i18n/resources.d.ts), [`apps/alphacode/src/i18n/review.json`](../apps/alphacode/src/i18n/review.json)):
    - Localized all new error codes and updated `en` / `zh-CN` CLI help documentation, regenerated i18n types, and recorded catalog review hashes.
  - **Tests**: Added [`apps/alphacode/test/exec-automation.test.ts`](../apps/alphacode/test/exec-automation.test.ts) and extended [`apps/alphacode-app-server/test/server.test.ts`](../apps/alphacode-app-server/test/server.test.ts).
- **Verification**:
  - `bun run i18n:check` — PASS (0 errors)
  - `bun --bun run nx run-many -t build,typecheck,lint -p @alpha/alphacode-app-server @alpha/alphacode --skip-nx-cache` — PASS (14/14 tasks)
  - `bun --bun run nx run-many -t typecheck -p @alpha/alphacode-web @alpha/alphacode-app alphacode-vscode @alpha/cloud-brain @alpha/harness-eval` — PASS (15/15 tasks)
  - `bun test apps/alphacode/test/exec-automation.test.ts apps/alphacode/test/cli-batch1.test.tsx ... apps/alphacode/test/hooks-doctor.test.ts` — PASS (49/49 tests, 402 assertions across 11 files, including 10/10 in `exec-automation.test.ts`)
  - `bun --cwd apps/alphacode-app-server test` — PASS (182/182 tests, 1667 assertions across 33 files)


---

## 2026-12-10 04:05 (Asia/Shanghai) — ADK Context Pipeline: Zero-Cost Tool-Result Microcompaction, Recoverable `context://` Pointers & Telemetry

- **Direction / Category**: ADK Core Microkernel & Context Pipeline (`@alpha/adk`, `@alpha/adk-context`, `@alpha/alphacode-app-server`, `@alpha/alphacode-web`, `@alpha/alphacode`, i18n) — rotated away from Headless CLI Automation (Run 11), Lifecycle Hooks (Run 10), Multi-Agent Teams Control Plane (Run 9), VS Code Extension (Run 8), Web Git Diff Workbench (Run 7), Memory Engine (Run 6), Provider Transport (Run 5), and Eval (Run 4).
- **External Inspiration (X / Trending Open-Source Coding Agents)**:
  - **Claude Code Multi-Tier Context Pipeline & Microcompaction**: Pruning stale, oversized historical tool results (`read_file`, `run_command`, `search_files`) with zero LLM cost before invoking lossy full-session summarization, preserving recent working memory and avoiding premature context amnesia / context rot.
  - **Prompt-Cache Prefix Stability & Lossless `context://` Offloading (OpenCode / Anthropic Context Engineering)**: Applying read-only, oldest-first, monotonically sticky tool-result projections with SHA-256-verified `context://.../message/<id>?sha256=...` pointers and structured single-line metadata previews so prompt-cache prefixes stay byte-stable and the agent can always recover exact content via `read_context`.
- **Bundled Changes**:
  - **ADK Core Read-Only Tool-Result Projection** ([`packages/adk/src/core/contracts.ts`](../packages/adk/src/core/contracts.ts), [`packages/adk/src/core/index.ts`](../packages/adk/src/core/index.ts), [`packages/adk/src/core/model-context.ts`](../packages/adk/src/core/model-context.ts), [`packages/adk/src/core/internal/prepare-context.ts`](../packages/adk/src/core/internal/prepare-context.ts)):
    - Added `ModelToolResultReference` (`messageId`, `reference`, bounded single-line `preview`) and optional `ModelContextPlan.toolResultReferences` without expanding `@alpha/adk/core`'s runtime export surface.
    - Extended `projectContextHistory` and `projectContextMessages` with strict kernel validation (verifying `toolResult` role, unique `messageId`, safe `reference` and control-char-free `preview`) while preserving canonical history and Anthropic `assistant.continuation` blocks untouched.
    - Enforced in `prepareContext` that `toolResultReferences` can never prune kernel-protected messages (`protectedIds`, including the latest complete tool batch).
  - **ADK Context Two-Stage Micro-Prune-First Pipeline** ([`packages/adk-context/src/micro-prune.ts`](../packages/adk-context/src/micro-prune.ts), [`packages/adk-context/src/index.ts`](../packages/adk-context/src/index.ts)):
    - Implemented `MicroPruneOptions` (default enabled when `auto !== false`), `resolveMicroPruneConfig`, `summarizeToolResultPreview` (extracting safe single-line metadata for AlphaCode JSON tool envelopes and plain text), and `selectMicroPrunedToolResults`.
    - Added prefix-stable sticky pruning (`triggerRatio: 0.6`, `targetRatio: 0.5`, `minBytes: 1024`, `keepRecentToolResults: 4`) committed strictly inside `plan.accept()`, generating recoverable `context://` message references verified against SHA-256.
    - Upgraded `createContextManager` to run zero-cost micro-pruning before LLM summarization (skipping LLM summarization when context returns to the safe band) and added emergency `CONTEXT_LENGTH_EXCEEDED` lossless micro-prune recovery targeting a meaningful payload reduction before falling back to summarization.
    - Emitted structured `microcompact` (`before`, `after`, `prunedCount`, `reason`) and `usage.prunedCount` events.
  - **App Server Telemetry, Persistence & Web/CLI UX** ([`apps/alphacode-app-server/src/chat/contracts.ts`](../apps/alphacode-app-server/src/chat/contracts.ts), [`apps/alphacode-app-server/src/runtime/context-usage.ts`](../apps/alphacode-app-server/src/runtime/context-usage.ts), [`apps/alphacode-app-server/src/runtime/create-runtime.ts`](../apps/alphacode-app-server/src/runtime/create-runtime.ts), [`apps/alphacode-web/src/features/sessions/api.ts`](../apps/alphacode-web/src/features/sessions/api.ts), [`apps/alphacode-web/src/features/sessions/context-usage.tsx`](../apps/alphacode-web/src/features/sessions/context-usage.tsx), [`apps/alphacode/src/ui/local-cards.ts`](../apps/alphacode/src/ui/local-cards.ts), plus `en`/`zh-CN` catalogs, `resources.d.ts`, and `review.json`):
    - Added `ContextUsage.microcompaction` (`prunedCount`, `savedTokens`, `before`, `after`), wired live event accumulation and `prunedCount` sync in `createRuntime`, and validated/restored it in `restoreContext`.
    - Surfaced pruned tool output count and saved tokens in the Web Context Meter popover and CLI `/status` card with bilingual `en` & `zh-CN` pluralized copy.
  - **Tests**: Added [`packages/adk/test/result-references.test.js`](../packages/adk/test/result-references.test.js) and [`packages/adk-context/test/micro-prune.test.js`](../packages/adk-context/test/micro-prune.test.js); extended [`apps/alphacode-app-server/test/context-management.test.ts`](../apps/alphacode-app-server/test/context-management.test.ts), [`apps/alphacode-app-server/test/context-usage.test.ts`](../apps/alphacode-app-server/test/context-usage.test.ts), [`apps/alphacode-web/test/context-usage.test.tsx`](../apps/alphacode-web/test/context-usage.test.tsx), and [`apps/alphacode/test/status-bar.test.tsx`](../apps/alphacode/test/status-bar.test.tsx).
- **Verification**:
  - `bun run i18n:check` — PASS (0 errors)
  - `bun --bun run nx run-many -t build,typecheck,lint -p @alpha/adk @alpha/adk-context @alpha/alphacode-app-server @alpha/alphacode-web @alpha/alphacode --skip-nx-cache` — PASS (21/21 tasks)
  - `bun --bun run nx run-many -t typecheck -p @alpha/coding-agent @alpha/harness-eval @alpha/cloud-brain @alpha/alphacode-app alphacode-vscode` — PASS (15/15 tasks)
  - `bun --bun run nx run @alpha/adk:test --skip-nx-cache` — PASS (121/121 tests across 13 files)
  - `bun --bun run nx run @alpha/adk-context:test --skip-nx-cache` — PASS (22/22 tests, 130 assertions across 3 files)
  - `bun --cwd apps/alphacode-app-server test` — PASS (183/183 tests, 1676 assertions across 33 files)
  - `bun --bun run --cwd apps/alphacode-web vitest run test/context-usage.test.tsx test/i18n.test.tsx test/app.test.tsx test/session-chat.test.tsx` — PASS (47/47 tests across 4 files)
  - `bun test apps/alphacode/test/status-bar.test.tsx apps/alphacode/test/i18n.test.tsx apps/alphacode/test/cli-batch1.test.tsx` — PASS (13/13 tests, 146 assertions across 3 files)


---

## 2026-12-10 04:36 (Asia/Shanghai) — Permission Governance & Smart Approval Rules: `allow`/`ask`/`deny` Rule Engine, Session Prefix Approvals & `/permissions` Workbench

- **Direction / Category**: Permission Governance, Security Policy & Approval UX (`@alpha/alphacode-app-server`, `@alpha/alphacode-web`, `@alpha/alphacode`, i18n) — rotated to an untouched full-stack domain away from ADK Context Microcompaction (Run 12), Headless CLI Automation (Run 11), Lifecycle Hooks (Run 10), Multi-Agent Teams Control Plane (Run 9), VS Code Extension (Run 8), Web Git Diff Workbench (Run 7), Memory Engine (Run 6), Provider Transport (Run 5), and Eval (Run 4).
- **External Inspiration (X / Trending Open-Source Coding Agents)**:
  - **Claude Code Granular Permission Rules (`allow` / `ask` / `deny`, Deny-Overrides-Allow, `Bash(cmd *)` / `Edit(glob)` & `/permissions`)**: Replacing coarse all-or-nothing modes (`ask` / `auto` / `full`) with deterministic, auditable rule precedence (`deny > plan mode > ask > allow > permissionMode`), where explicit `deny` rules protect sensitive files (`.env*`, `**/*.pem`) and block dangerous commands (`rm -rf *`, `git push --force *`) even in `full` mode and across compound shell chains (`&&`, `||`, `;`, `|`).
  - **Claude Code / Codex / OpenCode "Always Allow Prefix for Session" Approval UX**: Deriving safe, shell-metacharacter-free prefix rules (`run_command(bun test *)`, `run_command(git diff *)`, `run_command(npm run lint *)`) directly on command approval prompts so users can approve safe recurring dev commands for the current session in one click (Web button) or one keystroke (CLI `[s]`), while strictly refusing to suggest or auto-allow compound, redirected, or dangerous shell commands.
- **Bundled Changes**:
  - **Permission Rules Engine, Precedence Policy & Config Persistence** ([`apps/alphacode-app-server/src/runtime/permission-rules.ts`](../apps/alphacode-app-server/src/runtime/permission-rules.ts), [`apps/alphacode-app-server/src/runtime/permission-policy.ts`](../apps/alphacode-app-server/src/runtime/permission-policy.ts), [`apps/alphacode-app-server/src/global-config.ts`](../apps/alphacode-app-server/src/global-config.ts), [`apps/alphacode-app-server/src/config.ts`](../apps/alphacode-app-server/src/config.ts), [`apps/alphacode-app-server/src/server/projects.ts`](../apps/alphacode-app-server/src/server/projects.ts), [`apps/alphacode-app-server/src/server/storage.ts`](../apps/alphacode-app-server/src/server/storage.ts), [`apps/alphacode-app-server/package.json`](../apps/alphacode-app-server/package.json), [`apps/alphacode/src/config.ts`](../apps/alphacode/src/config.ts)):
    - Implemented canonical rule parsing & alias normalization (`Bash`/`shell`/`command` -> `run_command`, `write` -> `edit_file`/`create_file`, linear-time glob matching for file paths/basenames, quote-aware `isSimpleShellCommand` guard for allow rules, and `splitShellSegments` inspection so compound commands cannot bypass deny/ask rules).
    - Implemented `suggestCommandApprovalRule` (supporting safe dev/test/build CLIs and script-scoped `bun|npm|pnpm|yarn run <script> *`, while blocking shells, `rm`, `curl`, `node`, `git push/reset/clean`, and compound commands) and trust-gated `loadRuntimePermissionRules` for optional `<workspace>/.alphacode/permissions.json` (requiring explicit `skills.trustedProjects`).
    - Upgraded `evaluatePermissionPolicy` / `permissionDecision` with deterministic precedence (`deny > plan mode > ask > allow > mode`) and added `permissions: { allow, ask, deny }` YAML parsing and atomic `updatePermissionsSettings` persistence to `~/.alphacode/config.yaml`.
  - **Runtime Approval Scoping, Deny-Rule Telemetry & `/permissions` Command** ([`apps/alphacode-app-server/src/chat/contracts.ts`](../apps/alphacode-app-server/src/chat/contracts.ts), [`apps/alphacode-app-server/src/chat/controller.ts`](../apps/alphacode-app-server/src/chat/controller.ts), [`apps/alphacode-app-server/src/runtime/create-runtime.ts`](../apps/alphacode-app-server/src/runtime/create-runtime.ts), [`apps/alphacode-app-server/src/runtime/skills.ts`](../apps/alphacode-app-server/src/runtime/skills.ts), [`apps/alphacode-app-server/src/server/server.ts`](../apps/alphacode-app-server/src/server/server.ts), [`apps/alphacode-app-server/src/server/client.ts`](../apps/alphacode-app-server/src/server/client.ts)):
    - Added optional `suggestedRule` on `ApprovalRequest`, optional `ApprovalAnswerOptions` (`scope: "once" | "session" | "always"`, `rule`) on `answerApproval` and `POST /api/sessions/:id/approval`, and race-free `rememberApprovalRule` registration before resolving the pending approval.
    - Added `alphacode/permission-denials` `mapToolResult` enrichment so actions blocked by explicit `deny` rules return structured `PERMISSION_RULE_DENIED` JSON with the matched rule and origin to both the model and Web/CLI tool cards.
    - Added `/permissions` local slash command (`status`, `allow|ask|deny <rule> [--global]`, `remove <rule> [--global]`, `clear`, `test <tool> [arg]`) and reserved `"permissions"` in `RESERVED_SKILL_NAMES`.
  - **Web & CLI Approval UX, Slash Palettes & Bilingual i18n** ([`apps/alphacode-web/src/features/sessions/api.ts`](../apps/alphacode-web/src/features/sessions/api.ts), [`apps/alphacode-web/src/features/sessions/application/session-gateway.ts`](../apps/alphacode-web/src/features/sessions/application/session-gateway.ts), [`apps/alphacode-web/src/features/sessions/application/session-commands.ts`](../apps/alphacode-web/src/features/sessions/application/session-commands.ts), [`apps/alphacode-web/src/features/sessions/use-session-actions.ts`](../apps/alphacode-web/src/features/sessions/use-session-actions.ts), [`apps/alphacode-web/src/features/sessions/session-approval.tsx`](../apps/alphacode-web/src/features/sessions/session-approval.tsx), [`apps/alphacode-web/src/features/sessions/session-pane.tsx`](../apps/alphacode-web/src/features/sessions/session-pane.tsx), [`apps/alphacode-web/src/features/sessions/slash-command-palette.tsx`](../apps/alphacode-web/src/features/sessions/slash-command-palette.tsx), [`apps/alphacode/src/ui/components/approval-panel.tsx`](../apps/alphacode/src/ui/components/approval-panel.tsx), [`apps/alphacode/src/ui/app.tsx`](../apps/alphacode/src/ui/app.tsx), [`apps/alphacode/src/ui/commands.ts`](../apps/alphacode/src/ui/commands.ts), plus `en` & `zh-CN` catalogs, `resources.d.ts`, and `review.json`):
    - Upgraded Web `SessionApproval` with an explicit, verb-first `Allow <pattern> for session` button (with tooltip showing the full canonical rule) whenever `suggestedRule` is present, and exposed `/permissions` in the Web composer slash palette.
    - Upgraded CLI `ApprovalPanel` with `[s] Allow "<pattern>" for this session` (accessible via `s` key and arrow/Enter selection) and exposed `/permissions` in CLI command suggestions.
  - **Tests**: Added [`apps/alphacode-app-server/test/permission-rules.test.ts`](../apps/alphacode-app-server/test/permission-rules.test.ts), [`apps/alphacode-web/test/session-approval.test.tsx`](../apps/alphacode-web/test/session-approval.test.tsx), and [`apps/alphacode/test/permissions-ui.test.tsx`](../apps/alphacode/test/permissions-ui.test.tsx); extended [`apps/alphacode-web/test/session-commands.test.ts`](../apps/alphacode-web/test/session-commands.test.ts) and [`apps/alphacode-web/test/slash-palette.test.tsx`](../apps/alphacode-web/test/slash-palette.test.tsx).
- **Verification**:
  - `bun run i18n:check` — PASS (0 errors)
  - `bun --bun run nx run-many -t build,typecheck,lint -p @alpha/alphacode-app-server @alpha/alphacode-web @alpha/alphacode` — PASS (17/17 tasks)
  - `bun --bun run nx run-many -t typecheck -p @alpha/alphacode-app alphacode-vscode @alpha/cloud-brain @alpha/harness-eval` — PASS (14/14 tasks)
  - `bun test apps/alphacode-app-server/test/permission-rules.test.ts apps/alphacode-app-server/test/permissions.test.ts apps/alphacode-app-server/test/server.test.ts` — PASS (48/48 tests, 535 assertions across 3 files)
  - `bun --cwd apps/alphacode-app-server test` — PASS (189/189 tests, 1766 assertions across 34 files)
  - `bun --bun run --cwd apps/alphacode-web vitest run test/session-approval.test.tsx test/session-commands.test.ts test/slash-palette.test.tsx test/i18n.test.tsx test/app.test.tsx test/session-chat.test.tsx` — PASS (59/59 tests across 6 files)
  - `bun test apps/alphacode/test/permissions-ui.test.tsx apps/alphacode/test/cli-batch1.test.tsx apps/alphacode/test/cli-batch4.test.tsx apps/alphacode/test/i18n.test.tsx apps/alphacode/test/architecture.test.ts` — PASS (19/19 tests, 115 assertions across 5 files)
  - `bun --bun run nx run alphacode-vscode:test` — PASS (21/21 tests across 3 files)
  - `bun --bun run nx run @alpha/alphacode-app:test` — PASS (17 pass, 2 skip, 0 fail across 5 files)


---

## 2026-12-10 05:05 (Asia/Shanghai) — Turn-Level File Checkpoints & Three-Mode Code/Conversation Rewind

- **Direction / Category**: Session Checkpointing, Workspace File Rollback & Rewind UX (`@alpha/coding-agent`, `@alpha/alphacode-app-server`, `@alpha/alphacode-web`, `@alpha/alphacode`, i18n) — rotated away from Permission Governance (Run 13), ADK Context Microcompaction (Run 12), Headless CLI Automation (Run 11), Lifecycle Hooks (Run 10), Multi-Agent Teams (Run 9), VS Code Extension (Run 8), Web Git Diff Workbench (Run 7), Memory Engine (Run 6), Provider Transport (Run 5), and Eval (Run 4).
- **External Inspiration (X / Trending Open-Source Coding Agents)**:
  - **Claude Code `/rewind` & Automatic Turn File Checkpointing**: Automatically capturing pre-turn file snapshots whenever the agent edits or creates workspace files so users can preview every affected file before rewinding and independently restore **Conversation + files (`both`)**, **Conversation only (`conversation`)**, or **Files only (`code`)**.
  - **OpenCode `/undo` & Safe Workspace Rollback**: Content-hashed (SHA-256) snapshot verification that flags files modified externally since the agent's last edit, refuses symlink/path-escape/protected-`.git` targets, writes atomically via temp-file rename, and cleanly removes agent-created files without touching manual work outside the workspace.
- **Bundled Changes**:
  - **Coding Agent Write Event Snapshots** ([`packages/coding-agent/src/contracts.ts`](../packages/coding-agent/src/contracts.ts), [`packages/coding-agent/src/tools/edit-file.ts`](../packages/coding-agent/src/tools/edit-file.ts), [`packages/coding-agent/src/tools/create-file.ts`](../packages/coding-agent/src/tools/create-file.ts), [`packages/coding-agent/src/tools/shared.ts`](../packages/coding-agent/src/tools/shared.ts)):
    - Added optional `beforeContent?: string | null` and `afterContent?: string` to `CodingEvent` (`file.changed`) and `beforeContent` to `CodingPlan`, preserving the exact pre-write file state (`null` for newly created files) without exposing raw content to model outputs or changing the package's public export surface.
  - **SQLite File Checkpoint Store & Three-Mode Rewind API** ([`apps/alphacode-app-server/src/runtime/file-checkpoints.ts`](../apps/alphacode-app-server/src/runtime/file-checkpoints.ts), [`apps/alphacode-app-server/src/chat/contracts.ts`](../apps/alphacode-app-server/src/chat/contracts.ts), [`apps/alphacode-app-server/src/runtime/create-runtime.ts`](../apps/alphacode-app-server/src/runtime/create-runtime.ts), [`apps/alphacode-app-server/src/server/server.ts`](../apps/alphacode-app-server/src/server/server.ts), [`apps/alphacode-app-server/src/server/client.ts`](../apps/alphacode-app-server/src/server/client.ts)):
    - Implemented `createSqliteFileCheckpointStore` (`${databasePath}.checkpoints.db`, WAL mode, 2 MB/file & 32 MB/session caps, workspace-only POSIX normalization rejecting `..`/`.git`/symlinks), preserving the earliest pre-turn snapshot across multiple edits within a turn and advancing `after_sha256` + `edit_count`.
    - Implemented `previewRewind` (classifying `restore` vs `delete`, `alreadyAtTarget`, and SHA-256 `externallyModified` detection) and atomic `restoreToBeforeTurn` (temp-file + rename restores, verified regular-file unlink for created files, safe `skipped` reporting).
    - Wired best-effort `file.changed` capture into `createRuntime` bound to each turn's `activeTurnIndex` with clean `close()` disposal.
    - Added `GET /api/sessions/:id/checkpoints` (session turn summaries + optional per-turn preview) and upgraded `POST /api/sessions/:id/rewind` to support `mode: "conversation" | "code" | "both"` (ordering archive CAS before disk mutation on `"both"`, reopening the runtime on `"code"` so file observations stay fresh, and cleaning up checkpoints on rewind and session deletion).
  - **Web Checkpoint Rewind Dialog & Accessibility Polish** ([`apps/alphacode-web/src/features/sessions/api.ts`](../apps/alphacode-web/src/features/sessions/api.ts), [`apps/alphacode-web/src/features/sessions/application/session-gateway.ts`](../apps/alphacode-web/src/features/sessions/application/session-gateway.ts), [`apps/alphacode-web/src/features/sessions/infrastructure/http-session-gateway.ts`](../apps/alphacode-web/src/features/sessions/infrastructure/http-session-gateway.ts), [`apps/alphacode-web/src/features/sessions/use-session-workspace.ts`](../apps/alphacode-web/src/features/sessions/use-session-workspace.ts), [`apps/alphacode-web/src/features/sessions/session-pane.tsx`](../apps/alphacode-web/src/features/sessions/session-pane.tsx), [`apps/alphacode-web/src/features/sessions/session-content.tsx`](../apps/alphacode-web/src/features/sessions/session-content.tsx)):
    - Upgraded the Rewind `AlertDialog` to load live checkpoint previews, default to `both` when checkpointed files exist (or `conversation` with disabled file options when none), present a native `<fieldset>` radio group with `:focus-visible` rings, render a scroll-contained (`overscroll-contain`) file list with icon+badge status cues (`Restore` / `Delete` / `Modified externally` / `Already at target`), verb-first confirm labels, a persistent polite `role="status"` live region, and automatic `["workspace-git"]` query invalidation after file restore.
  - **CLI Checkpoint-Aware `/rewind` Panel & Bilingual i18n** ([`apps/alphacode/src/ui/components/rewind-panel.tsx`](../apps/alphacode/src/ui/components/rewind-panel.tsx), [`apps/alphacode/src/ui/app.tsx`](../apps/alphacode/src/ui/app.tsx), plus `en` & `zh-CN` catalogs, `resources.d.ts`, and `review.json`):
    - Added `filesAffectedFromTurn`, per-turn cumulative `[N files]` badges, inline affected-file preview bar, and `Enter` (`conversation`), `B` (`both`), `C` (`code`), `F`/`Tab` (`fork`) shortcuts with localized restore count notices.
  - **Tests**: Added [`apps/alphacode-app-server/test/file-checkpoints.test.ts`](../apps/alphacode-app-server/test/file-checkpoints.test.ts), [`apps/alphacode-web/test/session-rewind.test.tsx`](../apps/alphacode-web/test/session-rewind.test.tsx), and [`apps/alphacode/test/rewind-panel.test.tsx`](../apps/alphacode/test/rewind-panel.test.tsx); extended [`packages/coding-agent/test/plugin.test.js`](../packages/coding-agent/test/plugin.test.js).
- **Verification**:
  - `bun run i18n:check` — PASS (0 errors)
  - `bun --bun run nx run-many -t build,typecheck,lint -p @alpha/coding-agent @alpha/alphacode-app-server @alpha/alphacode-web @alpha/alphacode --skip-nx-cache` — PASS
  - `bun --bun run nx run-many -t typecheck,lint -p @alpha/alphacode-web @alpha/alphacode-app alphacode-vscode @alpha/cloud-brain @alpha/harness-eval --skip-nx-cache` — PASS (20/20 tasks)
  - `bun --bun run nx run @alpha/coding-agent:test --skip-nx-cache` — PASS (97/97 tests across 10 files)
  - `bun --cwd apps/alphacode-app-server test` — PASS (192/192 tests, 1821 assertions across 35 files)
  - `bun --bun run --cwd apps/alphacode-web vitest run test/session-rewind.test.tsx test/session-chat.test.tsx test/session-phase2.test.tsx test/app.test.tsx test/i18n.test.tsx` — PASS (46/46 tests across 5 files)
  - `bun test apps/alphacode/test/rewind-panel.test.tsx apps/alphacode/test/cli-batch5.test.tsx apps/alphacode/test/i18n.test.tsx apps/alphacode/test/architecture.test.ts` — PASS (15/15 tests, 111 assertions across 4 files)
