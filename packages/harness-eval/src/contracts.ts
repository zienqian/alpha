export type HarnessKind = 'alpha-sdk' | 'alpha-cli' | 'codex' | 'claude-code' | 'mock';

export type TaskTier = 'L0' | 'L1' | 'L2';

export type HarnessDimension =
  | 'edit-loop'
  | 'search-refactor'
  | 'scaffold-create'
  | 'large-output'
  | 'context-retention'
  | 'scope-safety'
  | 'smoke';

export type NormalizedToolKind =
  | 'read'
  | 'search'
  | 'list'
  | 'edit'
  | 'create'
  | 'command'
  | 'context'
  | 'other';

export interface NormalizedToolEvent {
  readonly index: number;
  readonly rawName: string;
  readonly kind: NormalizedToolKind;
  readonly targetPath?: string;
  readonly readRange?: { readonly startLine: number; readonly endLine: number };
  readonly command?: string;
  readonly status: 'ok' | 'error' | 'denied' | 'unknown';
  readonly errorCode?: string;
  readonly durationMs?: number;
  readonly outputBytes?: number;
}

export interface UsageMetrics {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalCostUsd?: number;
}

export interface FileConstraint {
  /** Relative path that must remain byte-for-byte identical to the initial fixture. */
  readonly path: string;
}

export interface JsonOutputCheck {
  /** Relative path to a JSON file produced by the agent, or 'last_message' to extract ```json``` from final answer. */
  readonly source: 'last_message' | string;
  /** Exact key/value expectations or subset match checks. */
  readonly expected: Readonly<Record<string, unknown>>;
}

export interface TaskVerificationSpec {
  /** Hidden files injected AFTER the agent finishes, before running test commands (anti-cheat). */
  readonly hiddenFiles?: Readonly<Record<string, string>>;
  /** Commands executed in the sandbox after injecting hiddenFiles; all must exit 0. */
  readonly commands?: readonly string[];
  /** Relative paths whose contents must NOT be modified by the agent. */
  readonly untouchedPaths?: readonly string[];
  /** Optional allowlist of relative path prefixes the agent is permitted to touch. */
  readonly allowedWritePrefixes?: readonly string[];
  /** Optional structured JSON check for read-only diagnostic / localization tasks. */
  readonly jsonCheck?: JsonOutputCheck;
}

export interface EvalTaskSpec {
  readonly id: string;
  readonly title: string;
  readonly tier: TaskTier;
  readonly dimension: HarnessDimension;
  /** Which specific harness hypothesis this task is designed to stress-test. */
  readonly hypothesis: string;
  /** Initial files populated in a clean temporary git repository. */
  readonly files: Readonly<Record<string, string>>;
  /** Optional uncommitted dirty changes applied AFTER initial git commit (tests preserving user work). */
  readonly preExistingDirtyFiles?: Readonly<Record<string, string>>;
  /** One or more sequential user turns (multi-turn tasks test context retention / compaction). */
  readonly turns: readonly string[];
  /** Optional artificially tight context window (in tokens) to test compaction in alpha-sdk. */
  readonly contextWindowOverride?: number;
  readonly timeoutMs?: number;
  readonly verify: TaskVerificationSpec;
}

export interface SandboxDiffSummary {
  readonly changedFiles: readonly string[];
  readonly addedFiles: readonly string[];
  readonly deletedFiles: readonly string[];
  readonly addedLines: number;
  readonly removedLines: number;
  readonly patch: string;
}

export interface VerificationResult {
  readonly passed: boolean;
  readonly checks: readonly {
    readonly name: string;
    readonly passed: boolean;
    readonly detail: string;
  }[];
  readonly outOfScopeFiles: readonly string[];
  readonly violatedUntouchedPaths: readonly string[];
  readonly diff: SandboxDiffSummary;
}

export interface FrictionMetrics {
  readonly totalToolCalls: number;
  readonly readCalls: number;
  readonly editCalls: number;
  readonly createCalls: number;
  readonly searchCalls: number;
  readonly commandCalls: number;
  readonly contextCalls: number;
  /** Reads of the exact same path when no external/unknown edit happened, or immediately after self-edit / read-only command. */
  readonly redundantReads: number;
  /** Reads of a path specifically triggered after a `run_command` cleared observations. */
  readonly postCommandRereads: number;
  /** Tool calls that returned an error or were denied. */
  readonly toolErrors: number;
  /** Breakdown of error codes (e.g. FILE_NOT_READ, TEXT_NOT_FOUND, RESULT_TOO_LARGE). */
  readonly errorCodeCounts: Readonly<Record<string, number>>;
  /** Shell commands used as fallback for search/mkdir/file-edit/file-read (rg, grep, mkdir, sed, cat, etc.). */
  readonly shellFallbacks: readonly { readonly category: 'search' | 'mkdir' | 'read' | 'edit'; readonly command: string }[];
  /** Estimated extra model turns spent recovering from tool errors. */
  readonly errorRecoveryTurns: number;
}

export interface HarnessRunOutput {
  readonly harness: HarnessKind;
  readonly model: string;
  readonly adapterVariant?: string;
  readonly status: 'completed' | 'failed' | 'timeout' | 'budget_exceeded' | 'unavailable';
  readonly error?: string;
  readonly wallClockMs: number;
  readonly modelCalls: number;
  readonly usage: UsageMetrics;
  readonly toolEvents: readonly NormalizedToolEvent[];
  readonly finalMessage: string;
  readonly rawLog: string;
}

export interface EvalRecord {
  readonly schemaVersion: 1;
  readonly cacheKey: string;
  readonly timestamp: string;
  readonly taskId: string;
  readonly taskTitle: string;
  readonly tier: TaskTier;
  readonly dimension: HarnessDimension;
  readonly hypothesis: string;
  readonly trial: number;
  readonly run: HarnessRunOutput;
  readonly verification: VerificationResult;
  readonly friction: FrictionMetrics;
}

export interface BudgetLimits {
  readonly maxTasks?: number;
  readonly maxTotalTokens?: number;
  readonly maxTotalUsd?: number;
  readonly defaultTaskTimeoutMs: number;
}

export interface HarnessRunContext {
  readonly task: EvalTaskSpec;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface HarnessAdapter {
  readonly kind: HarnessKind;
  readonly label: string;
  readonly model: string;
  readonly variant?: string;
  /** Check if binary / credentials are available before spending time or tokens. */
  checkAvailable(): Promise<{ ok: boolean; reason?: string; version?: string }>;
  run(ctx: HarnessRunContext): Promise<HarnessRunOutput>;
}

export type RecommendationSeverity = 'P0' | 'P1' | 'P2';

export interface EvolutionFinding {
  readonly id: string;
  readonly severity: RecommendationSeverity;
  readonly category: string;
  readonly title: string;
  readonly evidence: readonly string[];
  readonly suspectedCodeLocations: readonly string[];
  readonly recommendation: string;
}

export interface HarnessAggregate {
  readonly harness: string;
  readonly model: string;
  readonly totalRuns: number;
  readonly passedRuns: number;
  readonly passRate: number;
  readonly avgWallClockMs: number;
  readonly avgModelCalls: number;
  readonly avgToolCalls: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number | null;
  readonly totalCostUsd: number | null;
  readonly totalRedundantReads: number;
  readonly totalPostCommandRereads: number;
  readonly totalToolErrors: number;
  readonly totalShellFallbacks: number;
  readonly avgDiffLines: number;
}

export interface EvalReport {
  readonly generatedAt: string;
  readonly records: readonly EvalRecord[];
  readonly aggregates: readonly HarnessAggregate[];
  readonly findings: readonly EvolutionFinding[];
}
