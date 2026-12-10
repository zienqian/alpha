import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { Chat, ChatState } from "@alpha/alphacode-app-server/contracts";

export type SessionExportFormat = "markdown" | "json";

export interface ParsedExportArgs {
  readonly path?: string;
  readonly format: SessionExportFormat;
  readonly includeTools: boolean;
  readonly includeToolOutputs: boolean;
  readonly redactSecrets: boolean;
}

export interface SessionExportOutput {
  readonly filename: string;
  readonly content: string;
  readonly stats: {
    readonly redactedCount: number;
    readonly bytes: number;
  };
}

export type FormatSessionExport = (
  chat: Chat,
  state: ChatState,
  options: ParsedExportArgs,
) => SessionExportOutput;

export type ParseExportArgsResult =
  | { readonly ok: true; readonly value: ParsedExportArgs }
  | { readonly ok: false; readonly reason: "unknownFlag"; readonly flag: string }
  | { readonly ok: false; readonly reason: "tooManyPaths" };

function tokenizeArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "\"" | "'" | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charAt(i);
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

export function parseExportCommandArgs(arg: string): ParseExportArgsResult {
  const tokens = tokenizeArgs(arg.trim());
  let explicitFormat: SessionExportFormat | undefined;
  let includeTools = true;
  let includeToolOutputs = true;
  let redactSecrets = true;
  let targetPath: string | undefined;

  for (const token of tokens) {
    if (token.startsWith("--")) {
      switch (token.toLowerCase()) {
        case "--json":
          explicitFormat = "json";
          break;
        case "--md":
        case "--markdown":
          explicitFormat = "markdown";
          break;
        case "--no-tools":
          includeTools = false;
          break;
        case "--no-outputs":
          includeToolOutputs = false;
          break;
        case "--no-redact":
          redactSecrets = false;
          break;
        default:
          return { ok: false, reason: "unknownFlag", flag: token };
      }
      continue;
    }
    if (targetPath !== undefined) {
      return { ok: false, reason: "tooManyPaths" };
    }
    targetPath = token;
  }

  const inferredFormat: SessionExportFormat = explicitFormat
    ?? (targetPath && /\.json$/i.test(targetPath) ? "json" : "markdown");

  return {
    ok: true,
    value: {
      ...(targetPath ? { path: targetPath } : {}),
      format: inferredFormat,
      includeTools,
      includeToolOutputs: includeTools && includeToolOutputs,
      redactSecrets,
    },
  };
}

function expandTargetPath(workspaceRoot: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(workspaceRoot, trimmed);
}

export async function writeSessionExportFile(
  workspaceRoot: string,
  targetPath: string,
  content: string,
): Promise<{ readonly absolutePath: string; readonly displayPath: string }> {
  const absolutePath = expandTargetPath(workspaceRoot, targetPath);
  await mkdir(dirname(absolutePath), { recursive: true });
  const tempPath = `${absolutePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, absolutePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  const rel = relative(workspaceRoot, absolutePath);
  const displayPath = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : absolutePath;
  return { absolutePath, displayPath };
}
