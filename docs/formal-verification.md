# Formal verification specification

Natural-language rules (`AGENTS.md`, `docs/code-standards.md`) state *what*
contributors and coding agents should follow; **formal verification
specifications** mechanically *prove* that critical invariants hold across
every reachable state and adversarial input.

`alpha` uses a layered verification architecture—combining fast executable
invariant guards, exhaustive finite-state model checking, and property-based
testing against real production code—so core safety and liveness guarantees are
checked on every push and PR with zero external runtime friction.

---

## The four-layer verification pyramid

| Layer | Technique | What it proves | Tooling in `alpha` | Runs in CI? |
| --- | --- | --- | --- | --- |
| **L1 — Static & structural invariants** | Type system, module DAG, AST/lint rules, repo hygiene | Illegal module edges, stray AI artifacts, missing i18n keys, bad imports | `bun run check:repo`, `bun run typecheck`, `bun run lint`, `bun run i18n:check` | Yes (every push/PR) |
| **L2 — Exhaustive finite-state model checking** | BFS state-space exploration over abstract transition systems | Safety invariants & absence of invalid transitions across **100% of reachable states** (with shortest counterexample trace) | [`scripts/formal/model-checker.ts`](../scripts/formal/model-checker.ts) + `bun run verify:formal` | Yes (every push/PR) |
| **L3 — Property-based & differential invariant verification** | Deterministic combinatorial + seeded randomized testing against **real production code** | Real implementation conforms to formal invariants on boundary, adversarial, and interleaved inputs (prevents model-code drift) | [`scripts/formal/invariants.test.ts`](../scripts/formal/invariants.test.ts) + `bun run verify:formal` | Yes (every push/PR) |
| **L4 — External provers (opt-in graduation)** | TLA+ (TLC), Quint, or Lean 4 | Distributed multi-node protocols (e.g. Raft/channel causal convergence, multi-worktree recovery) or mathematical proofs over unbounded domains | Optional external tools under `docs/specs/*.tla` (must pair with an L2/L3 executable mirror) | Optional / dedicated workflow |

---

## Guarded subsystems and formal invariants

Any change touching a subsystem below **must** keep its formal invariants green
(`bun run verify:formal`). Weakening an invariant requires explicit owner
approval and a documented rationale in the commit body.

### 1. Permission Policy Lattice (`apps/alphacode-app-server/src/runtime/permission-policy.ts`)

| ID | Formal invariant |
| --- | --- |
| **PERM-1 (Deny Dominance)** | $\forall m, i, a, R$: if any rule in $R.\text{deny}$ matches $a$, then $\text{eval}(m, a, i, R).\text{decision} = \text{deny}$, regardless of `full` / `plan` mode or matching `allow` / `ask` rules. |
| **PERM-2 (Plan Read-Only Confinement)** | $\forall m, a, R$: when $i = \text{plan}$ and $a$ is a mutating action (`write`, `edit`, arbitrary `command`, non-read `custom`), $\text{eval}(m, a, \text{plan}, R).\text{decision} = \text{deny}$. |
| **PERM-3 (Control-Char Non-Bypass)** | For any shell command $c$ containing ASCII control characters ($\text{code} < 32$ or $= 127$), routine-command auto-approval is strictly `false` (prevents newline/escape smuggling). |
| **PERM-4 (Total Precedence Order)** | Precedence strictly satisfies $\text{deny} \succ \text{plan} \succ \text{ask} \succ \text{allow} \succ \text{mode}$, and within any bucket $\text{session} \succ \text{project} \succ \text{user}$. |
| **PERM-5 (Fail-Closed Unknown Custom Tool)** | When $m \neq \text{full}$ and $a$ is an unrecognized non-MCP custom tool without an explicit `allow`/`ask` rule, $\text{eval}(m, a, i, R).\text{decision} = \text{deny}$. |

### 2. Single-Use Approval State Machine (`apps/alphacode-app-server/src/chat/approval.ts`)

| ID | Formal invariant |
| --- | --- |
| **APPR-1 (Mutual Exclusion / Single-Use)** | At most one approval request is `pending` at any instant; a concurrent `request()` while another is pending resolves `false` immediately and never mutates the active `pending` request. |
| **APPR-2 (Abort Dominance)** | If `signal.aborted` is true before or during `request()`, the promise resolves `false` and `pending` clears to `undefined`. |
| **APPR-3 (Idempotent Settlement)** | Any sequence of `answer(true)`, `answer(false)`, and `abort()` settles an approval at most once and always leaves `pending === undefined`. |
| **APPR-4 (Observer Coherence)** | Every listener notification equals the live `approvals.pending` value; no dangling pending state remains after settlement. |

### 3. ADK Run Lifecycle & History Capacity (`packages/adk/src/core/internal/run-controller.ts`, `history.ts`)

| ID | Formal invariant |
| --- | --- |
| **RUN-1 (Absorbing Stop Intent)** | Once `intent` is set (`cancelled` / `limited` / `failed`), `intent` never changes to another status/reason and `context.signal.aborted === true`. |
| **RUN-2 (Budget Soundness)** | `reserveModel()` succeeds at most `limits.maxModelCalls` times; `reserveTool()` succeeds at most `limits.maxToolCalls` times. Exceeding either sets `intent.status === 'limited'`. |
| **RUN-3 (Operation Mutual Exclusion)** | At most one `operate()` promise is active at a time; overlapping calls fail the run with `RUN_OPERATION_BUSY`. |
| **RUN-4 (Clean Finalization & Pending Drain)** | After `finish()`, `history.pending.length === 0`, `completed.size === 0`, `assistants.size === 0`, and event `seq` numbers are strictly increasing (`1, 2, ...`). |
| **HIST-1 (Capacity Reservation Soundness)** | `history.commitAssistant()` reserves worst-case placeholder bytes for every tool call so `history.commitTool()` never exceeds `maxHistoryMessages` or `maxHistoryBytes` even on oversized tool results. |

### 4. Context Micro-Prune Algebra (`packages/context/src/micro-prune.ts`)

| ID | Formal invariant |
| --- | --- |
| **PRUNE-1 (Protected Set Immutability)** | $\forall id \in \text{protectedIds}$: $id \notin \text{references}$ and $id \notin \text{nextSticky}$, even in `emergency` mode. |
| **PRUNE-2 (Prefix Cache Monotonicity)** | Previously sticky-pruned non-protected, non-recent, unchanged-content tool results are preserved monotonically in `references` and `nextSticky`. |
| **PRUNE-3 (Strict Byte Shrink)** | Every newly pruned tool result has $\text{originalBytes} \ge \text{minBytes}$ and $\text{placeholderBytes} < \text{originalBytes}$. |
| **PRUNE-4 (Auto Recent-Window Preservation)** | In `auto` mode, none of the most recent `keepRecentToolResults` tool results are pruned. |
| **PRUNE-5 (Fixed-Point Idempotence)** | Re-running `selectMicroPrunedToolResults` with its own `nextSticky` on unchanged history in `auto` mode produces `newlyPrunedCount === 0` and identical `references`. |

### 5. Plugin Host Trust, Slot, DAG, Capability & Disposal (`packages/plugin-host/src/resolver.ts`, `runtime-host.ts`, `trust.ts`)

| ID | Formal invariant |
| --- | --- |
| **PLUG-1 (Trust Gate Dominance)** | Any plugin with `source === 'project'` never enters `active` / `loadOrder` unless `projectTrusted === true` AND `expectedDigest === currentDigest`. |
| **PLUG-2 (Singleton Slot Exclusivity)** | For every singleton slot (`kernel.runBoundary`, `kernel.modelContext`), at most one active plugin owns the slot; conflicting non-official contenders fail closed without silent override. |
| **PLUG-3 (Acyclic Topological Soundness)** | Every `requires` service provider runs strictly before its consumer; missing/failed providers skip downstream dependents, and dependency cycles reject all cycle members. |
| **PLUG-4 (Capability Enforcement)** | Any registration call without its declared manifest capability throws `PLUGIN_CAPABILITY_DENIED` and rolls back all staged side-effects for that plugin. |
| **PLUG-5 (Registration Window Closure)** | After `setup(ctx)` resolves or throws, any subsequent call to `ctx.add*` / `ctx.provide*` throws `PLUGIN_REGISTRATION_CLOSED` without mutating the frozen snapshot. |
| **PLUG-6 (Reverse Reversible Disposal)** | `dispose()` invokes cleanups in strict reverse activation order; an exception in one plugin's disposer never prevents remaining plugins from disposing. |

### 6. Swarm Plugin DAG, Atomic Claim, Protocol Settlement & Confinement (`packages/swarm/src/store.ts`, `coordinator.ts`)

| ID | Formal invariant |
| --- | --- |
| **SWARM-1 (DAG Acyclicity & Blocking Soundness)** | Cyclic `blockedBy` edges are always rejected; no task with any incomplete prerequisite can be claimed or transitioned to `in_progress` / `completed`. |
| **SWARM-2 (Atomic Single-Owner Claim)** | Each task is claimed by at most one worker across any concurrent or interleaved claim sequence; non-`pending` tasks cannot be reclaimed. |
| **SWARM-3 (Protocol Single-Settlement)** | Every `shutdown_request` / `plan_approval_request` settles at most once (`pending -> approved | rejected | cancelled`), and unauthorized responders are rejected without mutating state. |
| **SWARM-4 (Plan Gate Confinement)** | A worker with `requirePlanApproval === true` and `planApproved === false` is denied all mutating non-swarm tools until Lead approves its plan. |
| **SWARM-5 (Lead Delegate Confinement)** | While an active swarm has `leadMode === 'delegate'`, Lead is denied all mutating non-swarm tools. |
| **SWARM-6 (Bounded Concurrency & Clean Teardown)** | Active workers never exceed `maxWorkers`; closing or disposing a swarm transitions all active workers to terminal states, cancels pending protocols, leaves zero live handles, and rejects subsequent spawns. |

### 7. Monitor Event Stream, Quota, Dual-Path Dedup & Permission Parity (`packages/coding-agent/src/process/background-commands.ts`, `packages/coding-agent/src/tools/monitor.ts`, `apps/alphacode-app-server/src/runtime/permission-rules.ts`)

| ID | Formal invariant |
| --- | --- |
| **MON-1 (Bounded Lifetime & Quota)** | Every monitor watch satisfies `expiresAt - startedAt <= monitorMaxTimeoutMs` and emits at most `maxEvents` `monitor_lines` batches before transitioning to a terminal state. |
| **MON-2 (At-Most-Once Dual-Path Delivery)** | Across interleaved `beforeModel.consumeNotifications()` and `SessionWakeupManager.flushBuffered()` calls, each `(taskId, seq)` notification is delivered at most once and `ackedSeq <= eventSeq`. |
| **MON-3 (Terminal Absorbing)** | Once a monitor enters a terminal state (`completed` / `failed` / `killed` / `timed_out`) or is explicitly stopped, no further `monitor_lines` events are emitted from late chunks or timers. |
| **MON-4 (Permission Parity)** | `monitor` actions always carry `kind === 'command'` and obey `PERM-1..5` (including `run_command(...)` deny/ask rules and `plan` read-only confinement). |

### 8. Desktop App Updater State Machine (`apps/alphacode-app/src/updater.ts`)

| ID | Formal invariant |
| --- | --- |
| **UPD-1 (Single In-Flight Mutual Exclusion)** | At most one release check and at most one archive download run concurrently (`activeChecks <= 1`, `activeDownloads <= 1`), and an active download is never preempted by a background check. |
| **UPD-2 (Silent Background Failure)** | A failed automatic background check (`manual === false`) never transitions the updater into `status === 'error'`. |
| **UPD-3 (Fail-Closed Integrity)** | Whenever a release publishes `SHA256SUMS`, `status === 'downloaded'` is reachable only with `checksumVerified === true` and zero leftover `.part` files; any mismatch deletes `.part` and transitions to `errorCode === 'CHECKSUM_MISMATCH'`. |
| **UPD-4 (Disposed Absorbing & Clean Teardown)** | Once `dispose()` runs, timers and in-flight requests abort, temporary `.part` files are cleaned up, and zero subsequent observer notifications are emitted. |

### 9. Raft Channels Freshness Gate, Threading, Chain Depth & Durable Inbox (`apps/alphacode-app-server/src/channels/store.ts`)

| ID | Formal invariant |
| --- | --- |
| **CH-1 (Single-Layer Thread Normalization)** | Replying to any thread reply normalizes `threadRootId` to the top-level root message; nested thread depth never exceeds `1`. |
| **CH-2 (Freshness Gate Write-Skew Protection)** | When `authorKind === 'agent'`, `!forceAnyway`, `agentReadSeq > 0`, and another actor has posted `seq > agentReadSeq`, `postMessage` rejects with `{ ok: false, stale: true, draftId, unseenMessages }`, holds a single-use draft, advances `agentReadSeq`, and commits zero stale rows to `ch_messages`. |
| **CH-3 (Causal Chain-Depth Circuit Breaker)** | Any agent message with `chainDepth >= maxChainDepth` persists cleanly yet enqueues zero downstream `ch_agent_inbox` wakeups (prevents infinite agent-to-agent loops). |
| **CH-4 (At-Most-Once Durable Inbox & Idempotent Ack)** | A message wakes each distinct non-author agent at most once (zero self-wakes), and `checkInbox({ ack: true })` / `ackInbox()` transitions inbox rows monotonically to `acked` with zero redelivery on subsequent polls. |

### 10. Worktree Merge Recovery & Checkout Reconciliation (`apps/alphacode-app-server/src/personal/merge-recovery.ts`, `apps/alphacode-app-server/src/runtime/session-worktree.ts`)

| ID | Formal invariant |
| --- | --- |
| **WT-1 (Fail-Closed Invalid Merge Journal)** | Any malformed `MergeCheckpoint` (invalid `phase`, non-`refs/heads/*` ref, non-SHA commit hash, or empty `repoRoot`) throws `INVALID_MERGE_JOURNAL` without mutating Git. |
| **WT-2 (Non-Destructive Prepared-Merge Classification)** | `inspectMergeCheckpoint` never mutates Git or removes lock/merge markers; for `phase === 'prepared'`, it returns `'merged'` iff both `sourceHead` and `targetHead` are ancestors of `targetRef`, `'retry'` only when `targetRef === targetHead` with zero in-progress Git markers (`MERGE_HEAD`, `index.lock`, etc.), and fails closed to `'uncertain'` otherwise. |
| **WT-3 (Dirty Primary Checkout Protection)** | `mergeSessionWorktree` rejects with `WORKTREE_TARGET_DIRTY` whenever the primary checkout has tracked staged/unstaged modifications, leaving primary `HEAD` untouched. |
| **WT-4 (Read-Only Worktree Recovery Verification)** | `recoverSessionWorktree` returns the worktree only when `diagnoseSessionWorktree === 'verified'`; detached, deleted, mismatched, or unregistered checkouts fail closed to `undefined`. |

### 11. Web SessionCommands Admission Lock, Retry Identity & Snapshot Monotonicity (`apps/alphacode-web/src/features/sessions/domain/request.ts`, `application/session-commands.ts`)

| ID | Formal invariant |
| --- | --- |
| **WEB-1 (Same-Instance Snapshot Monotonicity & Restart Reset)** | `latestSnapshot(prev, next)` never regresses `sequence` within the same `instanceId`, while allowing sequence reset whenever `instanceId` changes. |
| **WEB-2 (Per-Session Admission Mutual Exclusion)** | At most one in-flight `send()` or `control()` executes per session at any instant; duplicate sends on the same session are dropped without extra gateway calls, while distinct sessions remain independent. |
| **WEB-3 (Uncertain Submission Identity Preservation)** | An uncertain submission failure preserves `pending.status === 'uncertain'` with the exact original `requestId`, `input`, and `attachmentIds`, and `retry()` reuses that exact `requestId` verbatim. |
| **WEB-4 (Receipt-Only Draft Clear & Sequence-Gated Settlement)** | `onAccepted` fires only on non-interrupted admission receipts, and an `accepted` pending request clears only once an observed snapshot satisfies `hasAdvanced(view, request)`. |

---

## Agent protocol for formal changes

1. **Before modifying** any guarded subsystem above, read its invariant table
   here and the corresponding checks in [`scripts/formal/invariants.test.ts`](../scripts/formal/invariants.test.ts).
2. **When adding a new state machine, security boundary, or concurrency protocol**
   (e.g. Raft channels, multi-worktree merge recovery, session wakeup/queue),
   add a BFS model check (L2) and a real-code property/differential test (L3) in
   the same PR.
3. **Never weaken a failing invariant** to make a test pass. When `model-checker`
   prints a counterexample trace (`init -> a1 -> a2 -> VIOLATION`), fix the code
   or prove why the specification itself was wrong.
4. **Verify before merge:** run `bun run verify:formal`.

## When to graduate to L4 (TLA+ / Quint / Lean 4)

Graduate a subsystem to an external specification under `docs/specs/<name>.tla`
(or `.qnt` / `.lean`) only when **at least one** of these holds:
- Multiple asynchronous processes or nodes interact over unreliable storage/IPC
  with liveness/fairness requirements (e.g., distributed channel replication or
  crash-restart recovery across processes).
- Unbounded-domain mathematical proof is required (e.g., cryptographic
  redaction non-interference).

Every L4 spec **must** link to a corresponding L2/L3 test in
`scripts/formal/invariants.test.ts` so the implementation cannot drift from the
formal model.
