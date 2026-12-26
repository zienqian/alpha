/** Public contracts for @alpha/memory (zero runtime dependencies). */
import type { Message, Plugin } from "@alpha/adk/core";

export type MemoryScopeType = "user" | "project" | "bot";
export type MemoryType = "user" | "feedback" | "project" | "reference";
export type MemoryWriteMode = "direct" | "readonly";

export const memoryScopeTypes: readonly MemoryScopeType[] = Object.freeze(["user", "project", "bot"]);
export const memoryTypes: readonly MemoryType[] = Object.freeze(["user", "feedback", "project", "reference"]);

export interface MemoryScope {
  readonly type: MemoryScopeType;
  readonly id: string;
}

export function memoryScopeKey(scope: MemoryScope): string {
  return `${scope.type}:${scope.id}`;
}

export interface MemoryTopicMeta {
  readonly scope: MemoryScope;
  readonly slug: string;
  readonly path: string;
  readonly name: string;
  readonly description: string;
  readonly type: MemoryType;
  readonly updatedAt: string;
}

export interface MemoryTopic extends MemoryTopicMeta {
  readonly body: string;
}

export interface MemoryTopicInput {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly type: MemoryType;
  readonly body: string;
  readonly updatedAt?: string;
}

export interface MemoryDreamState {
  readonly lastDreamAt?: string;
  readonly sessionsSinceDream: number;
  readonly lastSessionRevisionByKey?: Readonly<Record<string, number>>;
}

export interface MemoryStore {
  readonly rootDir: string;
  scopeDir(scope: MemoryScope): string;
  ensureScopeDir(scope: MemoryScope): Promise<string>;
  readIndex(scope: MemoryScope): Promise<string | undefined>;
  writeIndex(scope: MemoryScope, content: string): Promise<void>;
  listTopics(scope: MemoryScope): Promise<readonly MemoryTopicMeta[]>;
  readTopic(scope: MemoryScope, slug: string): Promise<MemoryTopic | undefined>;
  writeTopic(scope: MemoryScope, input: MemoryTopicInput): Promise<MemoryTopic>;
  deleteTopic(scope: MemoryScope, slug: string): Promise<boolean>;
  rebuildIndex(scope: MemoryScope, options?: { readonly maxLines?: number; readonly maxBytes?: number }): Promise<string>;
  readDreamState(scope: MemoryScope): Promise<MemoryDreamState>;
  writeDreamState(scope: MemoryScope, state: MemoryDreamState): Promise<void>;
  acquireDreamLock(scope: MemoryScope, owner: string, ttlMs: number, nowMs?: number): Promise<boolean>;
  releaseDreamLock(scope: MemoryScope, owner: string): Promise<void>;
}

export type MemoryModelRunner = (
  prompt: string,
  options: { readonly maxOutputTokens: number; readonly signal: AbortSignal },
) => Promise<string>;

export interface MemoryPluginOptions {
  readonly store: MemoryStore;
  readonly readScopes: readonly MemoryScope[];
  readonly writeScope?: MemoryScope;
  readonly writableScopes?: readonly MemoryScope[];
  readonly writeMode: MemoryWriteMode;
  readonly maxIndexLines?: number;
  readonly maxIndexBytes?: number;
}

export interface MemoryPluginHandle<C = undefined> {
  readonly plugin: Plugin<C>;
  readonly wroteInLastRun: () => boolean;
  readonly markWritten: () => void;
  readonly resetRunFlag: () => void;
}

export interface AutoExtractInput {
  readonly store: MemoryStore;
  readonly scope: MemoryScope;
  readonly sessionKey: string;
  readonly sessionRevision: number;
  readonly messages: readonly Message[];
  readonly runModel: MemoryModelRunner;
  readonly alreadyWroteInRun?: boolean;
  readonly maxIndexLines?: number;
  readonly maxIndexBytes?: number;
  readonly signal: AbortSignal;
  readonly nowIso?: string;
}

export interface AutoExtractResult {
  readonly status: "extracted" | "skipped" | "failed";
  readonly reason?: string;
  readonly upsertedTopics: readonly string[];
  readonly deletedTopics: readonly string[];
}

export interface AutoDreamInput {
  readonly store: MemoryStore;
  readonly scope: MemoryScope;
  readonly leaseOwner: string;
  readonly runModel: MemoryModelRunner;
  readonly force?: boolean;
  readonly minIntervalHours?: number;
  readonly minSessions?: number;
  readonly maxIndexLines?: number;
  readonly maxIndexBytes?: number;
  readonly signal: AbortSignal;
  readonly nowIso?: string;
}

export interface AutoDreamResult {
  readonly status: "completed" | "skipped" | "busy" | "failed";
  readonly reason?: string;
  readonly sessionsConsolidated: number;
  readonly upsertedTopics: readonly string[];
  readonly deletedTopics: readonly string[];
}
