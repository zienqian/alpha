import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { CommandInterceptor, CommandOutcome } from "@alpha/coding-agent";
import {
  assertSafeRelativeMemoryPath,
  defaultMaxIndexBytes,
  defaultMaxIndexLines,
  memoryScopeKey,
  memorySearchKinds,
  memoryTypes,
  sanitizeMemoryText,
  slugifyTopic,
  type MemoryHistorySearcher,
  type MemoryScope,
  type MemoryScopeType,
  type MemorySearchKind,
  type MemoryStore,
  type MemoryType,
  type MemoryWriteMode,
} from "@alpha/adk-memory";
import { createFsMemoryStore } from "@alpha/adk-memory/fs";
import { createSqliteSessionStore } from "@alpha/adk-session/sqlite";
import { parseBuiltinCliCommand } from "./builtin-cli-parse";
import { globalConfigDirectory, memoryDirectoryPath, readGlobalDefaults } from "./global-config";
import { createSessionHistorySearcher } from "./memory/history-search";
import { sessionNamespace } from "./runtime/create-runtime";

const maxReadBytes = 16 * 1024;
const maxTopicBodyChars = 8000;
const maxNameChars = 120;
const maxDescChars = 240;
const maxHistorySnippetChars = 400;

export interface MemoryCliContext {
  readonly store: MemoryStore;
  readonly readScopes: readonly MemoryScope[];
  readonly writeScope?: MemoryScope;
  readonly writableScopes?: readonly MemoryScope[];
  readonly writeMode: MemoryWriteMode;
  readonly maxIndexLines?: number;
  readonly maxIndexBytes?: number;
  readonly proposedBy?: string;
  readonly historySearcher?: MemoryHistorySearcher;
  readonly onWrite?: () => void;
  readonly signal?: AbortSignal;
}

export interface MemoryCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function parseMemoryCliCommand(rawCommand: string): string[] | undefined {
  return parseBuiltinCliCommand(rawCommand, "memory");
}

export function isReadOnlyMemoryCommand(rawCommand: string): boolean {
  const args = parseMemoryCliCommand(rawCommand);
  if (!args) return false;
  const sub = args[0];
  return sub === undefined
    || sub === "list"
    || sub === "ls"
    || sub === "read"
    || sub === "search"
    || sub === "history"
    || sub === "--help"
    || sub === "-h"
    || sub === "help";
}

const HELP_TEXT = [
  "Usage: alphacode memory <command> [options]",
  "",
  "Commands:",
  "  list [--scope user|project|bot]                 List saved memory topics",
  "  read <path> [--scope user|project|bot]          Read MEMORY.md, topics/<slug>.md, or rollouts/<slug>.md",
  "  search <query> [options]                        Search persistent memory topics & rollouts",
  "  history <query> [--limit N]                     Search archived past sessions",
  "  write --slug <s> --name <n> --description <d> --type <t> --body <b> [--scope user|project|bot]",
  "  propose --slug <s> --name <n> --description <d> --type <t> --body <b>",
  "  delete <slug> [--scope user|project|bot]        Delete a topic memory",
  "",
  "Options:",
  "  --scope <user|project|bot>                      Target memory scope",
  "  --type <user|feedback|project|reference>        Memory category",
  "  --kind <topic|rollout>                          Search entry kind filter",
  "  --limit <1..20>                                 Max search results (default: 8)",
  "  --json                                          Output raw JSON",
].join("\n");

interface ParsedMemoryFlags {
  readonly positionals: string[];
  readonly scope?: string;
  readonly slug?: string;
  readonly name?: string;
  readonly description?: string;
  readonly type?: string;
  readonly kind?: string;
  readonly body?: string;
  readonly limit?: number;
  readonly json: boolean;
}

function parseFlags(args: readonly string[]): { ok: true; value: ParsedMemoryFlags } | { ok: false; error: string } {
  const positionals: string[] = [];
  let scope: string | undefined;
  let slug: string | undefined;
  let name: string | undefined;
  let description: string | undefined;
  let type: string | undefined;
  let kind: string | undefined;
  let body: string | undefined;
  let limit: number | undefined;
  let json = false;

  const takeValue = (index: number, flag: string): { value: string; nextIndex: number } | { error: string } => {
    const eq = flag.indexOf("=");
    if (eq !== -1) return { value: flag.slice(eq + 1), nextIndex: index };
    const next = args[index + 1];
    if (next === undefined) return { error: `Option ${flag} requires a value.` };
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--json") { json = true; continue; }
    if (arg === "--scope" || arg.startsWith("--scope=")) {
      const res = takeValue(i, arg); if ("error" in res) return { ok: false, error: res.error };
      scope = res.value; i = res.nextIndex; continue;
    }
    if (arg === "--slug" || arg.startsWith("--slug=")) {
      const res = takeValue(i, arg); if ("error" in res) return { ok: false, error: res.error };
      slug = res.value; i = res.nextIndex; continue;
    }
    if (arg === "--name" || arg.startsWith("--name=")) {
      const res = takeValue(i, arg); if ("error" in res) return { ok: false, error: res.error };
      name = res.value; i = res.nextIndex; continue;
    }
    if (arg === "--description" || arg.startsWith("--description=") || arg === "--desc" || arg.startsWith("--desc=")) {
      const res = takeValue(i, arg); if ("error" in res) return { ok: false, error: res.error };
      description = res.value; i = res.nextIndex; continue;
    }
    if (arg === "--type" || arg.startsWith("--type=")) {
      const res = takeValue(i, arg); if ("error" in res) return { ok: false, error: res.error };
      type = res.value; i = res.nextIndex; continue;
    }
    if (arg === "--kind" || arg.startsWith("--kind=")) {
      const res = takeValue(i, arg); if ("error" in res) return { ok: false, error: res.error };
      kind = res.value; i = res.nextIndex; continue;
    }
    if (arg === "--body" || arg.startsWith("--body=") || arg === "--content" || arg.startsWith("--content=")) {
      const res = takeValue(i, arg); if ("error" in res) return { ok: false, error: res.error };
      body = res.value; i = res.nextIndex; continue;
    }
    if (arg === "--limit" || arg.startsWith("--limit=")) {
      const res = takeValue(i, arg); if ("error" in res) return { ok: false, error: res.error };
      const parsed = Number(res.value);
      if (!Number.isFinite(parsed) || parsed < 1) return { ok: false, error: "--limit must be a positive integer." };
      limit = Math.min(20, Math.floor(parsed));
      i = res.nextIndex; continue;
    }
    if (arg.startsWith("-")) return { ok: false, error: `Unknown option: ${arg}` };
    positionals.push(arg);
  }

  return { ok: true, value: { positionals, scope, slug, name, description, type, kind, body, limit, json } };
}

function findScope(scopes: readonly MemoryScope[], requestedType?: string): MemoryScope | undefined {
  if (!scopes.length) return undefined;
  if (!requestedType) return scopes[0];
  return scopes.find(s => s.type === (requestedType as MemoryScopeType));
}

export async function executeMemoryCli(args: readonly string[], ctx: MemoryCliContext): Promise<MemoryCliResult> {
  const subcommand = args[0];
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    return { exitCode: 0, stdout: `${HELP_TEXT}\n`, stderr: "" };
  }

  const parsed = parseFlags(args.slice(1));
  if (!parsed.ok) return { exitCode: 1, stdout: "", stderr: `${parsed.error}\n` };
  const flags = parsed.value;

  const writableScopes = ctx.writableScopes?.length
    ? ctx.writableScopes
    : ctx.writeScope ? [ctx.writeScope] : [];
  const defaultWriteScope = ctx.writeScope ?? writableScopes[0];
  const maxLines = ctx.maxIndexLines ?? defaultMaxIndexLines;
  const maxBytes = ctx.maxIndexBytes ?? defaultMaxIndexBytes;

  try {
    if (subcommand === "list" || subcommand === "ls") {
      const scopes = flags.scope
        ? ctx.readScopes.filter(s => s.type === flags.scope)
        : ctx.readScopes;
      const items: { scope: string; path: string; type: string; name: string; description: string; owner: string }[] = [];
      for (const scope of scopes) {
        const topics = await ctx.store.listTopics(scope);
        for (const topic of topics) {
          items.push({
            scope: scope.type,
            path: topic.path,
            type: topic.type,
            name: topic.name,
            description: topic.description,
            owner: topic.owner,
          });
        }
      }
      if (flags.json) return { exitCode: 0, stdout: `${JSON.stringify({ topics: items }, null, 2)}\n`, stderr: "" };
      if (!items.length) return { exitCode: 0, stdout: "No persistent memory topics saved.\n", stderr: "" };
      const lines = items.map(item => `[${item.scope}/${item.type}] ${item.path} — ${item.name}: ${item.description}`);
      return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
    }

    if (subcommand === "read") {
      const rawPath = flags.positionals[0]?.trim();
      if (!rawPath) return { exitCode: 1, stdout: "", stderr: "read requires <path> (e.g. MEMORY.md or topics/<slug>.md).\n" };
      const safePath = assertSafeRelativeMemoryPath(rawPath);
      const candidateScopes = flags.scope
        ? ctx.readScopes.filter(s => s.type === flags.scope)
        : [
            ...(defaultWriteScope && ctx.readScopes.some(s => memoryScopeKey(s) === memoryScopeKey(defaultWriteScope))
              ? [defaultWriteScope]
              : []),
            ...ctx.readScopes.filter(s => !defaultWriteScope || memoryScopeKey(s) !== memoryScopeKey(defaultWriteScope)),
          ];
      if (!candidateScopes.length) {
        return { exitCode: 1, stdout: "", stderr: `Memory scope "${flags.scope ?? "default"}" is not readable.\n` };
      }
      let matchedScope: MemoryScope | undefined;
      let file: Awaited<ReturnType<MemoryStore["readFile"]>> | undefined;
      for (const candidate of candidateScopes) {
        const hit = await ctx.store.readFile(candidate, safePath, maxReadBytes);
        if (hit) {
          matchedScope = candidate;
          file = hit;
          break;
        }
      }
      if (!file || !matchedScope) {
        const firstScope = candidateScopes[0];
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Memory file not found: ${firstScope ? `${memoryScopeKey(firstScope)}/` : ""}${safePath}\n`,
        };
      }
      if (flags.json) {
        return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, scope: memoryScopeKey(matchedScope), ...file }, null, 2)}\n`, stderr: "" };
      }
      const suffix = file.truncated ? "\n[truncated]" : "";
      return { exitCode: 0, stdout: `${file.content}${suffix}\n`, stderr: "" };
    }

    if (subcommand === "search") {
      const query = flags.positionals.join(" ").trim();
      if (!query) return { exitCode: 1, stdout: "", stderr: "search requires <query>.\n" };
      const scopes = flags.scope
        ? ctx.readScopes.filter(s => s.type === flags.scope)
        : ctx.readScopes;
      if (flags.type && !memoryTypes.includes(flags.type as MemoryType)) {
        return { exitCode: 1, stdout: "", stderr: `Invalid --type "${flags.type}". Use: ${memoryTypes.join(", ")}.\n` };
      }
      if (flags.kind && !memorySearchKinds.includes(flags.kind as MemorySearchKind)) {
        return { exitCode: 1, stdout: "", stderr: `Invalid --kind "${flags.kind}". Use: ${memorySearchKinds.join(", ")}.\n` };
      }
      const hits = scopes.length
        ? await ctx.store.search(query, scopes, {
          limit: flags.limit ?? 8,
          ...(flags.type ? { types: [flags.type as MemoryType] } : {}),
          ...(flags.kind ? { kinds: [flags.kind as MemorySearchKind] } : {}),
        })
        : [];
      if (flags.json) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({
            ok: true,
            hits: hits.map(hit => ({
              scope: hit.scope.type,
              path: hit.path,
              kind: hit.kind,
              type: hit.memType,
              owner: hit.owner,
              name: hit.name,
              description: hit.description,
              snippet: hit.snippet,
              ...(hit.updatedAt ? { updatedAt: hit.updatedAt } : {}),
              score: Number(hit.score.toFixed(3)),
            })),
          }, null, 2)}\n`,
          stderr: "",
        };
      }
      if (!hits.length) return { exitCode: 0, stdout: "No matching memory entries.\n", stderr: "" };
      const lines = hits.map(hit => `[${hit.scope.type}/${hit.memType}] ${hit.path} (${hit.name}) — ${hit.snippet}`);
      return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
    }

    if (subcommand === "history") {
      const query = flags.positionals.join(" ").trim();
      if (!query) return { exitCode: 1, stdout: "", stderr: "history requires <query>.\n" };
      if (!ctx.historySearcher) {
        return { exitCode: 1, stdout: "", stderr: "Session history search is unavailable in this mode.\n" };
      }
      const limit = flags.limit ?? 8;
      const hits = await ctx.historySearcher(query, {
        limit,
        signal: ctx.signal ?? new AbortController().signal,
      });
      const formatted = hits.slice(0, limit).map(hit => {
        const cleanTitle = sanitizeMemoryText(hit.title).text.trim().slice(0, 120);
        const cleanSnippet = sanitizeMemoryText(hit.snippet).text.trim();
        const snippet = cleanSnippet.length > maxHistorySnippetChars
          ? `${cleanSnippet.slice(0, maxHistorySnippetChars - 1)}…`
          : cleanSnippet;
        return {
          sessionId: hit.sessionId,
          title: cleanTitle,
          role: hit.role,
          ...(hit.messageId ? { messageId: hit.messageId } : {}),
          snippet,
          updatedAt: hit.updatedAt,
        };
      });
      if (flags.json) {
        return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, hits: formatted }, null, 2)}\n`, stderr: "" };
      }
      if (!formatted.length) return { exitCode: 0, stdout: "No matching archived session messages.\n", stderr: "" };
      const lines = formatted.map(hit => `[${hit.sessionId}] ${hit.title || "Untitled"} (${hit.role}): ${hit.snippet}`);
      return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
    }

    if (subcommand === "write") {
      if (ctx.writeMode !== "direct" || !defaultWriteScope) {
        return { exitCode: 1, stdout: "", stderr: "Direct memory write is not allowed in this session (writeMode is not direct).\n" };
      }
      const targetScope = findScope(writableScopes, flags.scope) ?? defaultWriteScope;
      if (flags.scope && targetScope.type !== flags.scope) {
        return { exitCode: 1, stdout: "", stderr: `Memory scope "${flags.scope}" is not writable.\n` };
      }
      const rawSlug = (flags.slug ?? flags.positionals[0])?.trim();
      const name = flags.name?.trim();
      const description = flags.description?.trim();
      const memType = flags.type?.trim();
      const body = flags.body?.trim();
      if (!rawSlug || !name || !description || !memType || !body) {
        return { exitCode: 1, stdout: "", stderr: "write requires --slug, --name, --description, --type, and --body.\n" };
      }
      if (!memoryTypes.includes(memType as MemoryType)) {
        return { exitCode: 1, stdout: "", stderr: `Invalid --type "${memType}". Use: ${memoryTypes.join(", ")}.\n` };
      }
      const slug = slugifyTopic(rawSlug.slice(0, 120));
      const cleanName = sanitizeMemoryText(name.slice(0, maxNameChars));
      const cleanDesc = sanitizeMemoryText(description.slice(0, maxDescChars));
      const cleanBody = sanitizeMemoryText(body.slice(0, maxTopicBodyChars));
      const redactedSecrets = cleanName.redactedCount + cleanDesc.redactedCount + cleanBody.redactedCount;
      const saved = await ctx.store.writeTopic(targetScope, {
        slug,
        name: cleanName.text,
        description: cleanDesc.text,
        type: memType as MemoryType,
        owner: "agent",
        body: cleanBody.text,
      }, { actor: "agent" });
      await ctx.store.rebuildIndex(targetScope, { maxLines, maxBytes });
      ctx.onWrite?.();
      if (flags.json) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ ok: true, action: "upsert", scope: memoryScopeKey(targetScope), path: saved.path, redactedSecrets }, null, 2)}\n`,
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: `Saved memory: [${targetScope.type}] ${saved.path}${redactedSecrets ? ` (redacted ${redactedSecrets} secret(s))` : ""}\n`,
        stderr: "",
      };
    }

    if (subcommand === "delete" || subcommand === "rm" || subcommand === "remove") {
      if (ctx.writeMode !== "direct" || !defaultWriteScope) {
        return { exitCode: 1, stdout: "", stderr: "Direct memory delete is not allowed in this session.\n" };
      }
      const targetScope = findScope(writableScopes, flags.scope) ?? defaultWriteScope;
      if (flags.scope && targetScope.type !== flags.scope) {
        return { exitCode: 1, stdout: "", stderr: `Memory scope "${flags.scope}" is not writable.\n` };
      }
      const rawSlug = (flags.slug ?? flags.positionals[0])?.trim();
      if (!rawSlug) return { exitCode: 1, stdout: "", stderr: "delete requires <slug>.\n" };
      const slug = slugifyTopic(rawSlug.slice(0, 120));
      const deleted = await ctx.store.deleteTopic(targetScope, slug, { actor: "agent" });
      if (!deleted) return { exitCode: 1, stdout: "", stderr: `Memory topic not found: ${slug}\n` };
      await ctx.store.rebuildIndex(targetScope, { maxLines, maxBytes });
      ctx.onWrite?.();
      if (flags.json) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ ok: true, action: "delete", scope: memoryScopeKey(targetScope), path: `topics/${slug}.md` }, null, 2)}\n`,
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: `Deleted memory: [${targetScope.type}] topics/${slug}.md\n`, stderr: "" };
    }

    if (subcommand === "propose") {
      if (ctx.writeMode !== "propose_only" || !defaultWriteScope) {
        return { exitCode: 1, stdout: "", stderr: "propose is only available in propose_only memory mode.\n" };
      }
      const rawSlug = (flags.slug ?? flags.positionals[0])?.trim();
      const name = flags.name?.trim();
      const description = flags.description?.trim();
      const memType = flags.type?.trim();
      const body = flags.body?.trim();
      if (!rawSlug || !name || !description || !memType || !body) {
        return { exitCode: 1, stdout: "", stderr: "propose requires --slug, --name, --description, --type, and --body.\n" };
      }
      if (!memoryTypes.includes(memType as MemoryType)) {
        return { exitCode: 1, stdout: "", stderr: `Invalid --type "${memType}". Use: ${memoryTypes.join(", ")}.\n` };
      }
      const slug = slugifyTopic(rawSlug.slice(0, 120));
      const cleanName = sanitizeMemoryText(name.slice(0, maxNameChars));
      const cleanDesc = sanitizeMemoryText(description.slice(0, maxDescChars));
      const cleanBody = sanitizeMemoryText(body.slice(0, maxTopicBodyChars));
      const saved = await ctx.store.writeProposal(defaultWriteScope, {
        slug,
        name: cleanName.text,
        description: cleanDesc.text,
        type: memType as MemoryType,
        owner: "agent",
        proposedBy: ctx.proposedBy ?? "worker",
        body: cleanBody.text,
      });
      ctx.onWrite?.();
      if (flags.json) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ ok: true, status: "proposed", scope: memoryScopeKey(defaultWriteScope), path: saved.path }, null, 2)}\n`,
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: `Proposed memory for review: [${defaultWriteScope.type}] ${saved.path}\n`, stderr: "" };
    }

    return {
      exitCode: 1,
      stdout: "",
      stderr: `Unknown memory subcommand "${subcommand}". Run "alphacode memory --help" for usage.\n`,
    };
  } catch (error) {
    const code = (error as { code?: string } | undefined)?.code;
    if (code === "MEMORY_LOCKED_BY_USER") {
      return { exitCode: 1, stdout: "", stderr: "This memory is locked by the user and cannot be modified by the agent.\n" };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, stdout: "", stderr: `${message}\n` };
  }
}

export function createRuntimeMemoryCommandInterceptor(
  getContext: () => MemoryCliContext | undefined,
): CommandInterceptor {
  return async (input, cmdOptions): Promise<CommandOutcome | undefined> => {
    const argv = parseMemoryCliCommand(input.command);
    if (!argv) return undefined;
    if (cmdOptions.signal?.aborted) {
      return { status: "not_started", code: "COMMAND_CANCELLED" };
    }
    const ctx = getContext();
    if (!ctx) {
      const stderr = "Persistent memory is currently disabled for this session.\n";
      cmdOptions.captureOutput?.("stderr", stderr);
      cmdOptions.onOutput?.("stderr", stderr);
      return { status: "exited", exitCode: 1, stdout: "", stderr, truncated: false, outputIncomplete: false };
    }
    const res = await executeMemoryCli(argv, { ...ctx, signal: cmdOptions.signal });
    if (res.stdout) {
      cmdOptions.captureOutput?.("stdout", res.stdout);
      cmdOptions.onOutput?.("stdout", res.stdout);
    }
    if (res.stderr) {
      cmdOptions.captureOutput?.("stderr", res.stderr);
      cmdOptions.onOutput?.("stderr", res.stderr);
    }
    return {
      status: "exited",
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      truncated: false,
      outputIncomplete: false,
    };
  };
}

/**
 * Standalone terminal CLI runner for `alphacode memory ...`.
 * Reads/writes the local file-backed MemoryStore directly without requiring a daemon.
 */
export async function runMemoryCli(
  args: readonly string[],
  options?: { readonly configDirectory?: string; readonly databasePath?: string; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string },
): Promise<MemoryCliResult> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    return { exitCode: 0, stdout: `${HELP_TEXT}\n`, stderr: "" };
  }
  const cwd = options?.cwd ?? process.cwd();
  const canonicalCwd = await realpath(cwd).catch(() => resolve(cwd));
  const configDir = options?.configDirectory ?? globalConfigDirectory(options?.env, canonicalCwd);
  const defaults = await readGlobalDefaults(configDir).catch(() => ({ databasePath: undefined, memory: undefined }));
  const store = createFsMemoryStore(memoryDirectoryPath(configDir));
  const namespace = sessionNamespace(canonicalCwd);
  const projectScope: MemoryScope = { type: "project", id: namespace };
  const userScope: MemoryScope = { type: "user", id: "default" };

  let sessionStore: Awaited<ReturnType<typeof createSqliteSessionStore>> | undefined;
  let historySearcher: MemoryHistorySearcher | undefined;
  if (sub === "history") {
    const dbPath = options?.databasePath
      ?? (defaults.databasePath ? resolve(configDir, defaults.databasePath) : join(configDir, "sessions.db"));
    try {
      sessionStore = await createSqliteSessionStore({ filename: dbPath });
      historySearcher = createSessionHistorySearcher({ store: sessionStore, namespaces: [namespace] });
    } catch {
      // History search gracefully reports unavailable when DB cannot be opened.
    }
  }

  try {
    return await executeMemoryCli(args, {
      store,
      readScopes: [projectScope, userScope],
      writeScope: projectScope,
      writableScopes: [projectScope, userScope],
      writeMode: "direct",
      maxIndexLines: defaults.memory?.maxIndexLines,
      maxIndexBytes: defaults.memory?.maxIndexBytes,
      historySearcher,
    });
  } finally {
    await sessionStore?.close().catch(() => undefined);
  }
}
