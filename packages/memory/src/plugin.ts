/** Pure Claude Code style auto-memory ADK plugin (zero extra tools, native file read/edit). */
import type { Plugin } from "@alpha/adk/core";
import type { MemoryPluginHandle, MemoryPluginOptions, MemoryScope } from "./contracts";
import { defaultMaxIndexBytes, defaultMaxIndexLines, truncateIndexMarkdown } from "./frontmatter";

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function isPathInsideDir(filePath: string, dirPath: string): boolean {
  const file = normalizePath(filePath);
  const dir = normalizePath(dirPath);
  return file === dir || file.startsWith(`${dir}/`);
}

function formatScopeLabel(scope: MemoryScope): string {
  if (scope.type === "user") return "user (global preferences & feedback)";
  if (scope.type === "bot") return `bot (${scope.id})`;
  return `project (${scope.id})`;
}

function extractWrittenPathFromToolResult(rawContent: string): string | undefined {
  if (!rawContent || rawContent[0] !== "{") return undefined;
  try {
    const parsed = JSON.parse(rawContent) as { ok?: unknown; data?: { path?: unknown } };
    if (parsed.ok === true && typeof parsed.data?.path === "string" && parsed.data.path.trim()) {
      return parsed.data.path.trim();
    }
  } catch {
    // Non-JSON tool output; ignore.
  }
  return undefined;
}

function buildInjectedMemoryBlock(input: {
  readonly readEntries: readonly {
    readonly scope: MemoryScope;
    readonly dir: string;
    readonly content?: string;
    readonly truncated: boolean;
  }[];
  readonly writableDirs: readonly { readonly scope: MemoryScope; readonly dir: string }[];
  readonly writeMode: MemoryPluginOptions["writeMode"];
  readonly maxTotalBytes: number;
}): string {
  const lines: string[] = [
    "<auto_memory>",
    "You have a persistent, file-based auto-memory system (frozen at session start for prompt-cache stability).",
    "Use your normal file tools (`read_file`, `search`, `edit_file`) directly on these directories — no special memory tool is needed.",
    "",
    "Memory directories:",
    ...input.readEntries.map(entry => `- ${formatScopeLabel(entry.scope)}: ${entry.dir}`),
    "",
  ];

  if (input.writeMode === "direct" && input.writableDirs.length > 0) {
    const primaryDir = input.writableDirs[0]?.dir ?? "";
    lines.push(
      "How to save memories (two-step process):",
      `1. Write a concise Markdown topic file (e.g. \`${primaryDir}/<slug>.md\`) using \`edit_file\` with YAML frontmatter:`,
      "   ```markdown",
      "   ---",
      "   name: Short title",
      "   description: One-line hook used to decide relevance in future sessions",
      "   type: user | feedback | project | reference",
      "   ---",
      "   Concise durable fact (for feedback/project, include **Why** and **How to apply**).",
      "   ```",
      `2. Add or update a one-line pointer in \`${primaryDir}/MEMORY.md\`: \`- [Short title](<slug>.md) — one-line hook\`. Keep \`MEMORY.md\` under 200 lines.`,
      "",
      "Types: `user` (role, preferences), `feedback` (behavioral corrections & confirmed rules), `project` (non-derivable decisions, deadlines, context), `reference` (external links/trackers).",
      "Do NOT save code structure, file paths, git history, debugging steps, or secrets/credentials.",
    );
  } else {
    lines.push("Memory is READ-ONLY in this session. Use `read_file` or `search` on the directories above to inspect linked topic files on demand.");
  }

  lines.push(
    "IMPORTANT: Memory can drift. ALWAYS verify remembered file paths, symbols, and behavior against the current codebase before acting on them.",
  );

  const populated = input.readEntries.filter((entry): entry is typeof entry & { readonly content: string } => Boolean(entry.content?.trim()));
  if (!populated.length) {
    lines.push("", "(No MEMORY.md entries saved yet.)", "</auto_memory>");
    return lines.join("\n");
  }

  const encoder = new TextEncoder();
  const header = lines.join("\n");
  const parts: string[] = [header];
  let totalBytes = encoder.encode(header).length + 32;

  for (const entry of populated) {
    const sectionHead = `\n\n### ${formatScopeLabel(entry.scope)} — ${entry.dir}/MEMORY.md\n`;
    const headBytes = encoder.encode(sectionHead).length;
    const remaining = input.maxTotalBytes - totalBytes - headBytes;
    if (remaining <= 64) break;
    const clipped = truncateIndexMarkdown(entry.content, defaultMaxIndexLines, remaining);
    const suffix = clipped.truncated || entry.truncated
      ? `\n<!-- ... truncated to budget; use read_file or search under ${entry.dir} for more -->`
      : "";
    const chunk = `${sectionHead}${clipped.content}${suffix}`;
    parts.push(chunk);
    totalBytes += encoder.encode(chunk).length;
  }

  parts.push("\n</auto_memory>");
  return parts.join("");
}

export function createMemoryPlugin<C = undefined>(options: MemoryPluginOptions): MemoryPluginHandle<C> {
  const maxLines = options.maxIndexLines ?? defaultMaxIndexLines;
  const maxBytes = options.maxIndexBytes ?? defaultMaxIndexBytes;
  const readScopes = [...options.readScopes];
  const writableScopes = options.writeMode === "direct"
    ? (options.writableScopes?.length
      ? [...options.writableScopes]
      : options.writeScope
        ? [options.writeScope]
        : [])
    : [];
  const writableDirs = writableScopes.map(scope => ({ scope, dir: options.store.scopeDir(scope) }));
  const messageId = `memory-index:${globalThis.crypto.randomUUID()}`;

  // Frozen at session start so LLM KV Prompt Cache & @alpha/context checkpoint fingerprint never churn mid-session.
  let frozenContent: string | undefined;
  let loaded = false;
  let wroteInRun = false;
  let used = false;

  async function ensureLoaded(): Promise<string> {
    if (loaded) return frozenContent ?? "";
    loaded = true;

    for (const scope of writableScopes) {
      await options.store.ensureScopeDir(scope).catch(() => undefined);
    }

    const readEntries: { scope: MemoryScope; dir: string; content?: string; truncated: boolean }[] = [];
    for (const scope of readScopes) {
      const dir = options.store.scopeDir(scope);
      const raw = await options.store.readIndex(scope).catch(() => undefined);
      if (raw && raw.trim()) {
        const clipped = truncateIndexMarkdown(raw, maxLines, maxBytes);
        readEntries.push({
          scope,
          dir,
          content: clipped.content.trim() ? clipped.content : undefined,
          truncated: clipped.truncated,
        });
      } else {
        readEntries.push({ scope, dir, truncated: false });
      }
    }

    frozenContent = buildInjectedMemoryBlock({
      readEntries,
      writableDirs,
      writeMode: options.writeMode,
      maxTotalBytes: maxBytes,
    });
    return frozenContent;
  }

  const plugin: Plugin<C> = {
    id: "adk/memory",
    apiVersion: 1,
    setup(api) {
      if (used) throw Object.assign(new Error("PLUGIN_ALREADY_USED"), { code: "PLUGIN_ALREADY_USED" });
      used = true;
      const pendingWriteCalls = new Set<string>();
      api.observe(event => {
        if (event.type === "run.start") {
          wroteInRun = false;
          pendingWriteCalls.clear();
          return;
        }
        if (
          event.type === "tool.start"
          && writableDirs.length > 0
          && (event.name === "edit_file" || event.name === "create_file")
        ) {
          pendingWriteCalls.add(`${event.assistantId}:${event.callId}`);
        } else if (event.type === "tool.end" && event.execution !== "succeeded") {
          pendingWriteCalls.delete(`${event.assistantId}:${event.callId}`);
        }
      });
      api.hook("mapToolResult", result => {
        const key = `${result.assistantId}:${result.callId}`;
        if (result.execution === "succeeded" && pendingWriteCalls.delete(key)) {
          const writtenPath = extractWrittenPathFromToolResult(result.content);
          if (writtenPath && writableDirs.some(entry => isPathInsideDir(writtenPath, entry.dir))) {
            wroteInRun = true;
          }
        }
        return result.content;
      });
      api.hook("beforeModel", async messages => {
        const content = await ensureLoaded();
        if (!content) return messages;
        return [{ id: messageId, role: "user", content }, ...messages];
      });
    },
    async start() {
      await ensureLoaded();
    },
    dispose() {
      frozenContent = undefined;
      loaded = false;
    },
  };

  return {
    plugin,
    wroteInLastRun: () => wroteInRun,
    markWritten: () => { wroteInRun = true; },
    resetRunFlag: () => { wroteInRun = false; },
  };
}
