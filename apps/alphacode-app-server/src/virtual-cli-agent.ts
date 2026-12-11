import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { JsonObject, Tool } from "@alpha/adk/core";
import { parseBuiltinCliCommand } from "./builtin-cli-parse";
import { builtinSkillRoot } from "./runtime/skills";

export interface VirtualCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type VirtualCliHandler = (args: readonly string[], signal: AbortSignal) => Promise<VirtualCliResult> | VirtualCliResult;

export interface BuiltinSkillDoc {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}

function parseSkillMarkdown(raw: string, fallbackName: string): BuiltinSkillDoc {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { name: fallbackName, description: "", body: normalized.trim() };
  }
  const end = normalized.indexOf("\n---\n", 4);
  if (end === -1) {
    return { name: fallbackName, description: "", body: normalized.trim() };
  }
  const header = normalized.slice(4, end);
  const body = normalized.slice(end + 5).trim();
  let name = fallbackName;
  let description = "";
  for (const line of header.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    if (key === "name" && val) name = val;
    if (key === "description" && val) description = val;
  }
  return { name, description, body };
}

const skillCache = new Map<string, BuiltinSkillDoc>();

export async function loadBuiltinSkillDoc(name: string): Promise<BuiltinSkillDoc | undefined> {
  const cached = skillCache.get(name);
  if (cached) return cached;
  if (!/^[a-z0-9-]+$/.test(name)) return undefined;
  try {
    const root = await builtinSkillRoot();
    if (!root) return undefined;
    const filePath = join(root.path, name, "SKILL.md");
    const raw = await readFile(filePath, "utf8");
    const doc = parseSkillMarkdown(raw, name);
    skillCache.set(name, doc);
    return doc;
  } catch {
    return undefined;
  }
}

export async function formatBuiltinSkillCatalog(names: readonly string[]): Promise<string> {
  const entries: string[] = [];
  for (const name of names) {
    const doc = await loadBuiltinSkillDoc(name);
    if (doc) entries.push(`- ${doc.name}: ${doc.description}`);
  }
  if (!entries.length) return "";
  return [
    "可用内置 Skills（需要查看具体子命令和参数时调用 readSkill，随后用 run_cli 执行 `alphacode <namespace> ...`）：",
    ...entries,
  ].join("\n");
}

function asTrimmedString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

/**
 * Builds the unified 2-tool set (`readSkill` + virtual `run_cli`) for non-shell router agents
 * (Alfi, HR). Never spawns an OS shell — strictly parses and dispatches whitelisted
 * `alphacode <namespace> ...` commands in-process.
 */
export function createVirtualCliTools(options: {
  readonly allowedSkills: readonly string[];
  readonly handlers: Readonly<Record<string, VirtualCliHandler>>;
  readonly onCommandStart?: (command: string, namespace: string) => void;
}): readonly Tool<undefined>[] {
  const allowedSet = new Set(options.allowedSkills);
  const namespaces = Object.keys(options.handlers);

  const readSkillTool: Tool<undefined> = {
    info: {
      name: "readSkill",
      description: `读取内置 Skill 使用手册以查看完整命令与参数。可用技能：${options.allowedSkills.join(", ")}。`,
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: `技能名（${options.allowedSkills.join(" | ")}）` },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
    prepare(raw) {
      const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
      const name = asTrimmedString(args.name, 64);
      if (!name) throw Object.assign(new Error("TOOL_INPUT_INVALID"), { code: "TOOL_INPUT_INVALID" });
      return {
        arguments: { name },
        async execute() {
          if (!allowedSet.has(name)) {
            return JSON.stringify({
              ok: false,
              code: "SKILL_NOT_FOUND",
              available: options.allowedSkills,
            });
          }
          const doc = await loadBuiltinSkillDoc(name);
          if (!doc) {
            return JSON.stringify({ ok: false, code: "SKILL_NOT_FOUND", available: options.allowedSkills });
          }
          return doc.body;
        },
      };
    },
  };

  const runCliTool: Tool<undefined> = {
    info: {
      name: "run_cli",
      description: `在受控虚拟 CLI 中执行单条 \`alphacode <namespace> ...\` 命令（不启动系统 Shell，不支持管道/拼接）。可用命名空间：${namespaces.join(", ")}。不确定的参数可先调用 readSkill 查看手册。`,
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "单条完整的 alphacode CLI 命令，例如 alphacode task list" },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
    prepare(raw) {
      const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
      const command = asTrimmedString(args.command, 16000);
      if (!command) throw Object.assign(new Error("TOOL_INPUT_INVALID"), { code: "TOOL_INPUT_INVALID" });
      return {
        arguments: { command },
        async execute(ctx) {
          for (const ns of namespaces) {
            const parsed = parseBuiltinCliCommand(command, ns);
            if (!parsed) continue;
            const handler = options.handlers[ns];
            if (!handler) continue;
            options.onCommandStart?.(command, ns);
            try {
              const res = await handler(parsed, ctx.signal);
              if (res.exitCode !== 0) {
                return res.stderr.trim() || res.stdout.trim() || JSON.stringify({ ok: false, exitCode: res.exitCode });
              }
              return res.stdout.trim() || JSON.stringify({ ok: true });
            } catch (error) {
              return JSON.stringify({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          return JSON.stringify({
            ok: false,
            code: "INVALID_CLI_COMMAND",
            hint: `命令必须以 "alphacode <${namespaces.join("|")}> ..." 开头，且不可包含未加引号的 shell 拼接/管道/重定向字符。`,
          });
        },
      };
    },
  };

  return [readSkillTool, runCliTool];
}
