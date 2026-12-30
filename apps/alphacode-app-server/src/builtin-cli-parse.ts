import type { CommandOutcome } from "@alpha/coding-agent";

const UNSAFE_SHELL_UNQUOTED = /[;&|<>`$()\r\n]/;

/**
 * Built-in virtual CLI namespaces that only exist in-process inside an AlphaCode
 * agent runtime (never as standalone `alphacode <ns>` terminal subcommands).
 * If any of these ever fell through to the OS shell, the real `alphacode` binary
 * would treat `<ns> ...` as a chat prompt and launch an interactive TUI session.
 */
export const VIRTUAL_ONLY_BUILTIN_CLI_NAMESPACES = [
  "bg",
  "loop",
  "plan",
  "ch",
  "team",
  "swarm",
] as const;

const ALPHACODE_BIN_TOKEN = /^(?:.*[/\\])?alphacode(?:\.exe)?$/i;

function splitUnquotedShellSegments(rawCommand: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < rawCommand.length; i++) {
    const ch = rawCommand[i];
    if (ch === undefined) continue;
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === "\\" && i + 1 < rawCommand.length) {
        current += rawCommand[i + 1] ?? "";
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < rawCommand.length) {
      current += ch + (rawCommand[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\r" || ch === "\n") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      if ((ch === "&" || ch === "|") && rawCommand[i + 1] === ch) i++;
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function readFirstTwoTokens(segment: string): [string, string] | undefined {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < segment.length && tokens.length < 2; i++) {
    const ch = segment[i];
    if (ch === undefined) continue;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < segment.length) {
        current += segment[i + 1] ?? "";
        i++;
      } else current += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "<" || ch === ">") break;
    current += ch;
    inToken = true;
  }
  if (inToken && tokens.length < 2) tokens.push(current);
  // Handle PowerShell call operator `& alphacode <ns>` when `splitUnquotedShellSegments`
  // split on the leading `&`, or when callers pass a segment directly.
  const [first, second] = tokens;
  if (first === undefined || second === undefined) return undefined;
  return [first, second];
}

/**
 * Detects whether any top-level (unquoted) shell command segment invokes
 * `alphacode <namespace>` (or `alphacode.exe <namespace>`) in command position.
 * Ignores occurrences inside quoted strings or arguments (e.g. `rg "alphacode bg list"`).
 */
export function detectBuiltinCliNamespaceInCommand(
  rawCommand: string,
  namespaces: readonly string[] = VIRTUAL_ONLY_BUILTIN_CLI_NAMESPACES,
): string | undefined {
  const trimmed = rawCommand.trim();
  if (!trimmed || trimmed.length > 32_768) return undefined;
  const targetSet = new Set(namespaces.map(ns => ns.toLowerCase()));
  if (targetSet.size === 0) return undefined;

  for (const segment of splitUnquotedShellSegments(trimmed)) {
    const pair = readFirstTwoTokens(segment);
    if (!pair) continue;
    const [bin, ns] = pair;
    if (!ALPHACODE_BIN_TOKEN.test(bin)) continue;
    const normalizedNs = ns.toLowerCase();
    if (targetSet.has(normalizedNs)) return normalizedNs;
  }
  return undefined;
}

export function malformedBuiltinCliOutcome(namespace: string): CommandOutcome {
  return {
    status: "exited",
    exitCode: 1,
    stdout: "",
    stderr: `Built-in \`alphacode ${namespace}\` commands must be invoked directly as a single standalone command without shell operators (\`;\`, \`&&\`, \`|\`, redirections, newlines, or \`; exit $LASTEXITCODE\`). Call \`alphacode ${namespace} ...\` directly.\n`,
    truncated: false,
    outputIncomplete: false,
  };
}

/**
 * Strictly tokenizes a pure `alphacode <namespace> ...` command string without
 * allowing shell chaining, pipes, redirections, subshells, or variable expansion.
 * Returns the argv slice after `alphacode <namespace>`, or undefined if the
 * command is not a pure built-in invocation.
 */
export function parseBuiltinCliCommand(rawCommand: string, namespace: string): string[] | undefined {
  const command = rawCommand.trim();
  if (!command || command.length > 16384) return undefined;
  for (let i = 0; i < command.length; i++) {
    const code = command.charCodeAt(i);
    if (code < 32 || code === 127) return undefined;
  }

  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === undefined) continue;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "`") return undefined;
      if (ch === "$" && (command[i + 1] === "(" || command[i + 1] === "{")) return undefined;
      if (ch === "\\") {
        const next = command[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i++;
          continue;
        }
        if (next === "n") {
          current += "\n";
          i++;
          continue;
        }
      }
      current += ch;
      continue;
    }

    if (UNSAFE_SHELL_UNQUOTED.test(ch)) return undefined;
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\") {
      const next = command[i + 1];
      if (next === undefined) return undefined;
      current += next;
      inToken = true;
      i++;
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) return undefined;
  if (inToken) tokens.push(current);
  if (tokens.length < 2) return undefined;
  if (tokens[0] !== "alphacode" || tokens[1] !== namespace) return undefined;
  return tokens.slice(2);
}
