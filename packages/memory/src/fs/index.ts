/** Minimal local filesystem Markdown store for ~/.alphacode/memory/{user,projects/<id>,bots/<id>}/. */
import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  MemoryDreamState,
  MemoryScope,
  MemoryStore,
  MemoryTopic,
  MemoryTopicInput,
  MemoryTopicMeta,
} from "../contracts";
import {
  buildIndexMarkdown,
  defaultMaxIndexBytes,
  defaultMaxIndexLines,
  parseTopicMarkdown,
  serializeTopicMarkdown,
  slugifyTopic,
} from "../frontmatter";
import { sanitizeMemoryText, sanitizeScopeSegment } from "../sanitizer";

const dreamStateFileName = ".dream.json";
const dreamLockFileName = ".dream.lock";

function scopeRelativeDir(scope: MemoryScope): string {
  if (scope.type === "user") return "user";
  const segment = sanitizeScopeSegment(scope.id);
  return scope.type === "bot" ? join("bots", segment) : join("projects", segment);
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
  await rename(tempPath, filePath);
}

async function readIfExists(filePath: string): Promise<{ readonly content: string; readonly mtimeMs: number } | undefined> {
  try {
    const [content, info] = await Promise.all([readFile(filePath, "utf8"), stat(filePath)]);
    if (!info.isFile()) return undefined;
    return { content, mtimeMs: Math.floor(info.mtimeMs) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter(entry => entry.isFile() && entry.name.endsWith(".md") && !entry.name.startsWith("."))
      .map(entry => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function createFsMemoryStore(rootDir: string): MemoryStore {
  const resolvedRoot = resolve(rootDir);

  function resolveScopeDir(scope: MemoryScope): string {
    return resolve(resolvedRoot, scopeRelativeDir(scope));
  }

  async function readTopicFromPath(scope: MemoryScope, slug: string, relPath: string, absPath: string): Promise<MemoryTopic | undefined> {
    const loaded = await readIfExists(absPath);
    if (!loaded) return undefined;
    return parseTopicMarkdown(loaded.content, {
      scope,
      slug,
      path: relPath,
      updatedAt: new Date(loaded.mtimeMs).toISOString().slice(0, 10),
    });
  }

  return {
    rootDir: resolvedRoot,

    scopeDir(scope) {
      return resolveScopeDir(scope);
    },

    async ensureScopeDir(scope) {
      const dir = resolveScopeDir(scope);
      await mkdir(dir, { recursive: true });
      return dir;
    },

    async readIndex(scope) {
      const loaded = await readIfExists(join(resolveScopeDir(scope), "MEMORY.md"));
      return loaded?.content;
    },

    async writeIndex(scope, content) {
      await atomicWrite(join(resolveScopeDir(scope), "MEMORY.md"), content);
    },

    async listTopics(scope) {
      const dir = resolveScopeDir(scope);
      const seen = new Set<string>();
      const items: MemoryTopicMeta[] = [];

      // Primary flat Claude Code layout: <scopeDir>/<slug>.md (excluding MEMORY.md).
      const rootFiles = await listMarkdownFiles(dir);
      for (const fileName of rootFiles) {
        if (fileName.toLowerCase() === "memory.md") continue;
        const slug = fileName.slice(0, -3);
        const topic = await readTopicFromPath(scope, slug, fileName, join(dir, fileName));
        if (!topic) continue;
        seen.add(slug);
        const { body: _ignored, ...meta } = topic;
        void _ignored;
        items.push(meta);
      }

      // Backwards-compatible read of pre-existing topics/<slug>.md files.
      const legacyDir = join(dir, "topics");
      const legacyFiles = await listMarkdownFiles(legacyDir);
      for (const fileName of legacyFiles) {
        const slug = fileName.slice(0, -3);
        if (seen.has(slug)) continue;
        const topic = await readTopicFromPath(scope, slug, `topics/${fileName}`, join(legacyDir, fileName));
        if (!topic) continue;
        seen.add(slug);
        const { body: _ignored, ...meta } = topic;
        void _ignored;
        items.push(meta);
      }

      return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.slug.localeCompare(b.slug));
    },

    async readTopic(scope, slug) {
      const safeSlug = slugifyTopic(slug);
      const dir = resolveScopeDir(scope);
      const flat = await readTopicFromPath(scope, safeSlug, `${safeSlug}.md`, join(dir, `${safeSlug}.md`));
      if (flat) return flat;
      return readTopicFromPath(scope, safeSlug, `topics/${safeSlug}.md`, join(dir, "topics", `${safeSlug}.md`));
    },

    async writeTopic(scope, input: MemoryTopicInput) {
      const safeSlug = slugifyTopic(input.slug);
      const rel = `${safeSlug}.md`;
      const dir = resolveScopeDir(scope);
      const abs = join(dir, rel);
      const updatedAt = input.updatedAt ?? new Date().toISOString().slice(0, 10);
      const cleanName = sanitizeMemoryText(input.name).text.trim();
      const cleanDesc = sanitizeMemoryText(input.description).text.trim();
      const cleanBody = sanitizeMemoryText(input.body).text.trim();
      const markdown = serializeTopicMarkdown({
        name: cleanName,
        description: cleanDesc,
        type: input.type,
        body: cleanBody,
      });
      await atomicWrite(abs, markdown);
      // Remove legacy topics/<slug>.md copy if migrating an older topic.
      await rm(join(dir, "topics", `${safeSlug}.md`), { force: true }).catch(() => undefined);
      return {
        scope,
        slug: safeSlug,
        path: rel,
        name: cleanName,
        description: cleanDesc,
        type: input.type,
        updatedAt,
        body: cleanBody,
      };
    },

    async deleteTopic(scope, slug) {
      const safeSlug = slugifyTopic(slug);
      const dir = resolveScopeDir(scope);
      const flatPath = join(dir, `${safeSlug}.md`);
      const legacyPath = join(dir, "topics", `${safeSlug}.md`);
      let removed = false;
      for (const candidate of [flatPath, legacyPath]) {
        const existing = await readIfExists(candidate);
        if (!existing) continue;
        await rm(candidate, { force: true });
        removed = true;
      }
      return removed;
    },

    async rebuildIndex(scope, rebuildOptions) {
      const topics = await this.listTopics(scope);
      const content = buildIndexMarkdown(scope, topics, {
        maxLines: rebuildOptions?.maxLines ?? defaultMaxIndexLines,
        maxBytes: rebuildOptions?.maxBytes ?? defaultMaxIndexBytes,
      });
      await atomicWrite(join(resolveScopeDir(scope), "MEMORY.md"), content);
      return content;
    },

    async readDreamState(scope): Promise<MemoryDreamState> {
      const loaded = await readIfExists(join(resolveScopeDir(scope), dreamStateFileName));
      if (!loaded) return { sessionsSinceDream: 0 };
      try {
        const parsed = JSON.parse(loaded.content) as Record<string, unknown>;
        const sessionsSinceDream = typeof parsed.sessionsSinceDream === "number" && Number.isFinite(parsed.sessionsSinceDream) && parsed.sessionsSinceDream >= 0
          ? Math.floor(parsed.sessionsSinceDream)
          : 0;
        const lastDreamAt = typeof parsed.lastDreamAt === "string" ? parsed.lastDreamAt : undefined;
        const rawMap = parsed.lastSessionRevisionByKey;
        const lastSessionRevisionByKey: Record<string, number> = {};
        if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
          for (const [key, val] of Object.entries(rawMap as Record<string, unknown>)) {
            if (typeof val === "number" && Number.isFinite(val)) lastSessionRevisionByKey[key] = val;
          }
        }
        return {
          ...(lastDreamAt ? { lastDreamAt } : {}),
          sessionsSinceDream,
          ...(Object.keys(lastSessionRevisionByKey).length ? { lastSessionRevisionByKey } : {}),
        };
      } catch {
        return { sessionsSinceDream: 0 };
      }
    },

    async writeDreamState(scope, state) {
      await atomicWrite(join(resolveScopeDir(scope), dreamStateFileName), `${JSON.stringify(state, null, 2)}\n`);
    },

    async acquireDreamLock(scope, owner, ttlMs, nowMs = Date.now()) {
      const dir = resolveScopeDir(scope);
      const lockPath = join(dir, dreamLockFileName);
      await mkdir(dir, { recursive: true });
      const payload = JSON.stringify({ owner, expiresAtMs: nowMs + Math.max(1000, ttlMs) });

      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const handle = await open(lockPath, "wx", 0o600);
          try {
            await handle.writeFile(payload, "utf8");
          } finally {
            await handle.close();
          }
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const existing = await readIfExists(lockPath);
          if (!existing) continue;
          try {
            const parsed = JSON.parse(existing.content) as { owner?: string; expiresAtMs?: number };
            if (parsed.owner === owner) {
              await atomicWrite(lockPath, payload);
              return true;
            }
            if (typeof parsed.expiresAtMs === "number" && parsed.expiresAtMs > nowMs) {
              return false;
            }
          } catch {
            // Corrupt lockfile -> reclaim.
          }
          await rm(lockPath, { force: true }).catch(() => undefined);
        }
      }
      return false;
    },

    async releaseDreamLock(scope, owner) {
      const lockPath = join(resolveScopeDir(scope), dreamLockFileName);
      const existing = await readIfExists(lockPath);
      if (!existing) return;
      try {
        const parsed = JSON.parse(existing.content) as { owner?: string };
        if (parsed.owner && parsed.owner !== owner) return;
      } catch {
        // Corrupt lockfile -> remove.
      }
      await rm(lockPath, { force: true }).catch(() => undefined);
    },
  };
}
