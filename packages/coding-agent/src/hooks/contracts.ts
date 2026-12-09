export type LifecycleHookEvent = 'PreToolUse' | 'PostToolUse' | 'Stop';

export type LifecycleHookSource = 'user' | 'project';

export interface LifecycleHookRule {
  readonly id?: string;
  readonly event: LifecycleHookEvent;
  /** Optional tool name filter for PreToolUse / PostToolUse (e.g. "*", "edit_file|create_file", "*_file", "/^edit_/"). */
  readonly matcher?: string;
  readonly command: string;
  /** Maximum runtime in milliseconds. Default: 15000 (max 120000). */
  readonly timeoutMs?: number;
  /** For PreToolUse: if true, unexpected hook errors or timeouts also block the tool call. Default: false. */
  readonly failClosed?: boolean;
  readonly source?: LifecycleHookSource;
}

export interface HookSourceRoot {
  readonly path: string;
  readonly source: LifecycleHookSource;
  readonly trusted: boolean;
}

export interface HookDiagnostic {
  readonly severity: 'warning' | 'error';
  readonly code: string;
  readonly path: string;
  readonly detail?: string;
}

export interface HookSourceSummary {
  readonly path: string;
  readonly source: LifecycleHookSource;
  readonly trusted: boolean;
  readonly exists: boolean;
  readonly loaded: number;
}

export interface LoadHooksOptions {
  readonly roots: readonly HookSourceRoot[];
  readonly maxBytes?: number;
}

export interface LoadHooksResult {
  readonly hooks: readonly LifecycleHookRule[];
  readonly diagnostics: readonly HookDiagnostic[];
  readonly sources: readonly HookSourceSummary[];
}

export type LifecycleHookOutcome = 'allow' | 'block' | 'feedback' | 'error' | 'timeout';

export interface LifecycleHookExecution {
  readonly event: LifecycleHookEvent;
  readonly hookId: string;
  readonly command: string;
  readonly source?: LifecycleHookSource;
  readonly runId: string;
  readonly toolName?: string;
  readonly callId?: string;
  readonly durationMs: number;
  readonly outcome: LifecycleHookOutcome;
  readonly exitCode?: number;
  readonly reason?: string;
  readonly additionalContext?: string;
}

export interface LifecycleHooksOptions {
  readonly hooks: readonly LifecycleHookRule[];
  readonly cwd: string;
  /** Host-selected executable, false disables hooks; omitted selects a supported shell. */
  readonly shell?: string | false;
  /** Default per-hook timeout in ms. Default: 15000. */
  readonly defaultTimeoutMs?: number;
  /** Max stdout/stderr bytes captured per hook execution. Default: 16384. */
  readonly maxOutputBytes?: number;
  /** Observation callback for telemetry/UI. Exceptions are swallowed and never alter execution. */
  readonly onHookEvent?: (execution: LifecycleHookExecution) => void;
}
