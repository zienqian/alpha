/** Pure Claude Code 4-phase Auto-Dream consolidation (Orient -> Gather -> Consolidate -> Prune). */
import {
  memoryTypes,
  type AutoDreamInput,
  type AutoDreamResult,
  type MemoryTopic,
  type MemoryType,
} from "./contracts";
import { defaultMaxIndexBytes, defaultMaxIndexLines, slugifyTopic } from "./frontmatter";
import { sanitizeMemoryText } from "./sanitizer";

const dreamLockTtlMs = 3 * 60 * 1000;
const defaultMinIntervalHours = 24;
const defaultMinSessions = 5;

interface DreamPlan {
  readonly upserts: readonly {
    readonly slug: string;
    readonly name: string;
    readonly description: string;
    readonly type: MemoryType;
    readonly body: string;
  }[];
  readonly deletes: readonly string[];
}

function buildDreamPrompt(existingTopics: readonly MemoryTopic[], nowIso: string): string {
  const existingView = existingTopics.map(topic => ({
    slug: topic.slug,
    name: topic.name,
    description: topic.description,
    type: topic.type,
    updatedAt: topic.updatedAt,
    body: topic.body.slice(0, 1600),
  }));

  return [
    `You are running Claude Code 4-phase Auto-Dream memory consolidation at ${nowIso}.`,
    "Follow the 4 phases (Orient -> Gather -> Consolidate -> Prune):",
    "1. Merge duplicate or overlapping topic files into crisp, non-redundant Markdown topics.",
    "2. Resolve contradictions in favor of newer facts; convert relative dates ('yesterday', 'last week') into absolute ISO dates.",
    "3. Prune stale, transient debugging steps, derivable codebase facts, and secrets.",
    "4. Only include topics that need creating/updating in `upserts`, and slugs to remove in `deletes`.",
    "Return ONLY valid JSON:",
    '  { "upserts": [{ "slug": "kebab-case", "name": "Title", "description": "1-line pointer", "type": "user|feedback|project|reference", "body": "Markdown content" }], "deletes": ["obsolete-slug"] }',
    "",
    `Existing topics (${existingView.length}):`,
    JSON.stringify(existingView),
  ].join("\n");
}

function parseDreamPlan(raw: string): DreamPlan | undefined {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = (fenced?.[1] ?? raw).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const rawUpserts = Array.isArray(parsed.upserts) ? parsed.upserts : [];
    const upserts = rawUpserts
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
      .map(item => ({
        slug: typeof item.slug === "string" ? slugifyTopic(item.slug) : "",
        name: typeof item.name === "string" ? sanitizeMemoryText(item.name).text.trim().slice(0, 120) : "",
        description: typeof item.description === "string" ? sanitizeMemoryText(item.description).text.trim().slice(0, 240) : "",
        type: memoryTypes.includes(item.type as MemoryType) ? (item.type as MemoryType) : ("project" as const),
        body: typeof item.body === "string" ? sanitizeMemoryText(item.body).text.trim().slice(0, 8000) : "",
      }))
      .filter(item => item.slug && item.name && item.description && item.body)
      .slice(0, 40);

    const rawDeletes = Array.isArray(parsed.deletes) ? parsed.deletes : [];
    const deletes = rawDeletes
      .filter((slug): slug is string => typeof slug === "string" && slug.trim().length > 0)
      .map(slug => slugifyTopic(slug))
      .slice(0, 40);

    return { upserts, deletes };
  } catch {
    return undefined;
  }
}

export async function runAutoDream(input: AutoDreamInput): Promise<AutoDreamResult> {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const minIntervalHours = input.minIntervalHours ?? defaultMinIntervalHours;
  const minSessions = input.minSessions ?? defaultMinSessions;

  // Gate 1 & 2: Claude Code Auto-Dream thresholds (accumulated sessions + elapsed hours).
  const state = await input.store.readDreamState(input.scope);
  if (!input.force) {
    if (state.sessionsSinceDream < minSessions) {
      return { status: "skipped", reason: "below_session_threshold", sessionsConsolidated: 0, upsertedTopics: [], deletedTopics: [] };
    }
    if (state.lastDreamAt) {
      const elapsedHours = (nowMs - Date.parse(state.lastDreamAt)) / (1000 * 60 * 60);
      if (elapsedHours < minIntervalHours) {
        return { status: "skipped", reason: "cooldown_active", sessionsConsolidated: 0, upsertedTopics: [], deletedTopics: [] };
      }
    }
  }

  // Gate 3: lightweight filesystem lockfile with TTL expiry.
  const acquired = await input.store.acquireDreamLock(input.scope, input.leaseOwner, dreamLockTtlMs, nowMs);
  if (!acquired) {
    return { status: "busy", reason: "lock_held", sessionsConsolidated: 0, upsertedTopics: [], deletedTopics: [] };
  }

  try {
    input.signal.throwIfAborted();

    // Phase 1 & 2: Orient & Gather existing topics.
    const topicMetas = await input.store.listTopics(input.scope);
    const existingTopics: MemoryTopic[] = [];
    for (const meta of topicMetas) {
      const topic = await input.store.readTopic(input.scope, meta.slug);
      if (topic) existingTopics.push(topic);
    }

    if (existingTopics.length <= 1) {
      await input.store.rebuildIndex(input.scope, {
        maxLines: input.maxIndexLines ?? defaultMaxIndexLines,
        maxBytes: input.maxIndexBytes ?? defaultMaxIndexBytes,
      });
      await input.store.writeDreamState(input.scope, {
        ...state,
        lastDreamAt: nowIso,
        sessionsSinceDream: 0,
      });
      return { status: "completed", sessionsConsolidated: state.sessionsSinceDream, upsertedTopics: [], deletedTopics: [] };
    }

    // Phase 3: Consolidate via LLM.
    const rawPlan = await input.runModel(buildDreamPrompt(existingTopics, nowIso), {
      maxOutputTokens: 4096,
      signal: input.signal,
    });
    const plan = parseDreamPlan(rawPlan);
    if (!plan) {
      return { status: "failed", reason: "DREAM_INVALID_JSON", sessionsConsolidated: 0, upsertedTopics: [], deletedTopics: [] };
    }

    const upsertedTopics: string[] = [];
    const deletedTopics: string[] = [];

    for (const item of plan.upserts) {
      await input.store.writeTopic(input.scope, {
        slug: item.slug,
        name: item.name,
        description: item.description,
        type: item.type,
        body: item.body,
        updatedAt: nowIso.slice(0, 10),
      });
      upsertedTopics.push(item.slug);
    }

    for (const slug of plan.deletes) {
      const deleted = await input.store.deleteTopic(input.scope, slug);
      if (deleted) deletedTopics.push(slug);
    }

    // Phase 4: Prune & rebuild compact MEMORY.md (<= 200 lines / 12 KiB).
    await input.store.rebuildIndex(input.scope, {
      maxLines: input.maxIndexLines ?? defaultMaxIndexLines,
      maxBytes: input.maxIndexBytes ?? defaultMaxIndexBytes,
    });
    await input.store.writeDreamState(input.scope, {
      ...state,
      lastDreamAt: nowIso,
      sessionsSinceDream: 0,
    });
    return {
      status: "completed",
      sessionsConsolidated: state.sessionsSinceDream,
      upsertedTopics,
      deletedTopics,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: "failed", reason: message, sessionsConsolidated: 0, upsertedTopics: [], deletedTopics: [] };
  } finally {
    await input.store.releaseDreamLock(input.scope, input.leaseOwner).catch(() => undefined);
  }
}
