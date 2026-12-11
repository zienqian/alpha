const UNSAFE_SHELL_UNQUOTED = /[;&|<>`$()\r\n]/;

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
