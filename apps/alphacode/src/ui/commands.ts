import type { Translate } from "../i18n/instance";
import type { ChatSkill } from "@alpha/alphacode-app-server/contracts";

export const commands = [
  { name: "/new", description: "chat:commands.new", allowWhileBusy: true },
  { name: "/resume", description: "chat:commands.resume", argumentHintKey: "chat:commands.argQuery", allowWhileBusy: true },
  { name: "/model", description: "chat:commands.model", aliases: ["/models"], argumentHintKey: "chat:commands.argModel", allowWhileBusy: true },
  { name: "/permission", description: "chat:commands.permission", allowWhileBusy: true },
  { name: "/permissions", description: "chat:commands.permissions", argumentHintKey: "chat:commands.argPermissions", allowWhileBusy: false },
  { name: "/plan", description: "chat:commands.plan", argumentHintKey: "chat:commands.argPlan", allowWhileBusy: false },
  { name: "/status", description: "chat:commands.status", allowWhileBusy: true },
  { name: "/diff", description: "chat:commands.diff", argumentHintKey: "chat:commands.argFull", allowWhileBusy: true },
  { name: "/compact", description: "chat:commands.compact", argumentHintKey: "chat:commands.argCompactFocus", allowWhileBusy: false },
  { name: "/help", description: "chat:commands.help", allowWhileBusy: true },
  { name: "/providers", description: "chat:commands.providers", aliases: ["/connect"], allowWhileBusy: true },
  { name: "/effort", description: "chat:commands.effort", argumentHintKey: "chat:commands.argEffort", allowWhileBusy: false },
  { name: "/fork", description: "chat:commands.fork", allowWhileBusy: false },
  { name: "/rewind", description: "chat:commands.rewind", aliases: ["/undo"], allowWhileBusy: true },
  { name: "/review", description: "chat:commands.review", argumentHintKey: "chat:commands.argScope", allowWhileBusy: false },
  { name: "/init", description: "chat:commands.init", allowWhileBusy: false },
  { name: "/rename", description: "chat:commands.rename", argumentHintKey: "chat:commands.argTitle", requiresArgument: true, allowWhileBusy: false },
  { name: "/copy", description: "chat:commands.copy", allowWhileBusy: true },
  { name: "/export", description: "chat:commands.export", argumentHintKey: "chat:commands.argExport", allowWhileBusy: true },
  { name: "/attach", description: "chat:commands.attach", argumentHintKey: "chat:commands.argAttach", requiresArgument: true, allowWhileBusy: true },
  { name: "/memory", description: "chat:commands.memory", argumentHintKey: "chat:commands.argMemory", allowWhileBusy: false },
  { name: "/remember", description: "chat:commands.remember", argumentHintKey: "chat:commands.argNote", requiresArgument: true, allowWhileBusy: false },
  { name: "/skills", description: "chat:commands.skills", allowWhileBusy: false },
  { name: "/plugin", description: "chat:commands.plugin", aliases: ["/plugins"], allowWhileBusy: false },
  { name: "/hooks", description: "chat:commands.hooks", allowWhileBusy: false },
  { name: "/instructions", description: "chat:commands.instructions", allowWhileBusy: false },
  { name: "/mcp", description: "chat:commands.mcp", argumentHintKey: "chat:commands.argMcp", allowWhileBusy: false },
  { name: "/cost", description: "chat:commands.cost", allowWhileBusy: false },
  { name: "/loop", description: "chat:commands.loop", argumentHintKey: "chat:commands.argLoop", allowWhileBusy: false },
  { name: "/web", description: "chat:commands.web", allowWhileBusy: true },
  { name: "/exit", description: "chat:commands.exit", aliases: ["/quit"], allowWhileBusy: true },
] as const;

export const permissionOptions = [
  { value: "ask", name: "permissions:ask.name", description: "permissions:ask.description" },
  { value: "auto", name: "permissions:auto.name", description: "permissions:auto.description" },
  { value: "full", name: "permissions:full.name", description: "permissions:full.description" },
] as const;

export interface CommandSuggestion {
  readonly name: string;
  readonly description: string;
  readonly aliases?: readonly string[];
  readonly requiresArgument?: boolean;
  readonly hasArguments?: boolean;
  readonly allowWhileBusy?: boolean;
}

export function matchingCommands(text: string, skills: readonly ChatSkill[] = [], t?: Translate): CommandSuggestion[] {
  const query = text.trim().toLowerCase();
  const invocableSkills = skills.filter(skill => skill.userInvocable);
  const skillNames = new Set(invocableSkills.map(skill => `/${skill.name.toLowerCase()}`));
  const builtins: CommandSuggestion[] = commands
    .filter(command => !skillNames.has(command.name.toLowerCase()))
    .map(command => {
      const desc = t ? t(command.description) : command.description;
      const hint = "argumentHintKey" in command ? (t ? t(command.argumentHintKey) : command.argumentHintKey) : undefined;
      return {
        name: command.name,
        description: hint ? `${desc} · ${hint}` : desc,
        aliases: "aliases" in command ? command.aliases : undefined,
        requiresArgument: "requiresArgument" in command ? command.requiresArgument : undefined,
        hasArguments: Boolean(hint),
        allowWhileBusy: command.allowWhileBusy,
      };
    });
  const skillEntries: CommandSuggestion[] = invocableSkills.map(skill => ({
    name: `/${skill.name}`,
    description: `${skill.description}${skill.argumentHint ? ` · ${skill.argumentHint}` : ""}`,
  }));
  const all = [...builtins, ...skillEntries];
  if (!query || query === "/") return all;
  const bare = query.startsWith("/") ? query.slice(1) : query;
  const prefixMatches: CommandSuggestion[] = [];
  const aliasMatches: CommandSuggestion[] = [];
  const fuzzyMatches: CommandSuggestion[] = [];
  for (const command of all) {
    const lowerName = command.name.toLowerCase();
    if (lowerName.startsWith(query)) {
      prefixMatches.push(command);
    } else if (command.aliases?.some(alias => alias.toLowerCase().startsWith(query))) {
      aliasMatches.push(command);
    } else if (bare && (lowerName.includes(bare) || command.description.toLowerCase().includes(bare))) {
      fuzzyMatches.push(command);
    }
  }
  return [...prefixMatches, ...aliasMatches, ...fuzzyMatches];
}

export type ParsedLocalCommand =
  | { readonly kind: "new" }
  | { readonly kind: "resume"; readonly query: string; readonly all: boolean }
  | { readonly kind: "model"; readonly modelId: string }
  | { readonly kind: "providers" }
  | { readonly kind: "plan"; readonly mode?: "default" | "plan" }
  | { readonly kind: "effort"; readonly effort: string }
  | { readonly kind: "fork" }
  | { readonly kind: "rewind" }
  | { readonly kind: "rename"; readonly title: string }
  | { readonly kind: "status" }
  | { readonly kind: "diff"; readonly full: boolean }
  | { readonly kind: "review"; readonly scope: string }
  | { readonly kind: "init" }
  | { readonly kind: "memoryToggle"; readonly enabled: boolean }
  | { readonly kind: "attach"; readonly path: string }
  | { readonly kind: "attachClear" }
  | { readonly kind: "copy" }
  | { readonly kind: "export"; readonly arg: string }
  | { readonly kind: "shell"; readonly command: string }
  | { readonly kind: "help" }
  | { readonly kind: "exit" };

export function parseLocalCommand(input: string): ParsedLocalCommand | undefined {
  const trimmed = input.trim();
  if (trimmed.startsWith("!") && !trimmed.startsWith("!!")) {
    const command = trimmed.slice(1).trim();
    if (command) return { kind: "shell", command };
    return undefined;
  }
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return undefined;
  const match = /^(\/[^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match?.[1]) return undefined;
  const name = match[1].toLowerCase();
  const arg = (match[2] ?? "").trim();
  switch (name) {
    case "/new":
      return arg ? undefined : { kind: "new" };
    case "/resume": {
      if (arg === "--all" || arg.toLowerCase() === "all") return { kind: "resume", query: "", all: true };
      if (arg.startsWith("--all ")) return { kind: "resume", query: arg.slice(6).trim(), all: true };
      return { kind: "resume", query: arg, all: false };
    }
    case "/model":
    case "/models":
      return { kind: "model", modelId: arg };
    case "/providers":
    case "/connect":
      return arg ? undefined : { kind: "providers" };
    case "/plan": {
      const lower = arg.toLowerCase();
      if (!lower) return { kind: "plan" };
      if (lower === "on" || lower === "plan") return { kind: "plan", mode: "plan" };
      if (lower === "off" || lower === "build" || lower === "default") return { kind: "plan", mode: "default" };
      return undefined;
    }
    case "/effort":
      return { kind: "effort", effort: arg.toLowerCase() };
    case "/fork":
      return arg ? undefined : { kind: "fork" };
    case "/rewind":
    case "/undo":
      return arg ? undefined : { kind: "rewind" };
    case "/rename":
      return { kind: "rename", title: arg };
    case "/status":
      return arg ? undefined : { kind: "status" };
    case "/diff":
      return !arg ? { kind: "diff", full: false } : arg.toLowerCase() === "full" ? { kind: "diff", full: true } : undefined;
    case "/review":
      return { kind: "review", scope: arg };
    case "/init":
      return arg ? undefined : { kind: "init" };
    case "/memory": {
      const lower = arg.toLowerCase();
      if (lower === "on" || lower === "enable") return { kind: "memoryToggle", enabled: true };
      if (lower === "off" || lower === "disable") return { kind: "memoryToggle", enabled: false };
      return undefined;
    }
    case "/copy":
      return arg ? undefined : { kind: "copy" };
    case "/export":
      return { kind: "export", arg };
    case "/attach":
      if (!arg) return { kind: "attach", path: "" };
      if (arg.toLowerCase() === "clear") return { kind: "attachClear" };
      return { kind: "attach", path: arg.replace(/^["']|["']$/g, "") };
    case "/help":
      return arg ? undefined : { kind: "help" };
    case "/exit":
    case "/quit":
      return arg ? undefined : { kind: "exit" };
    default:
      return undefined;
  }
}

export function isImmediateLocalCommand(input: string): boolean {
  const trimmed = input.trim();
  if (trimmed === "/web" || trimmed === "/permission") return true;
  const parsed = parseLocalCommand(trimmed);
  return parsed !== undefined
    && parsed.kind !== "rename"
    && (parsed.kind !== "model" || !parsed.modelId)
    && parsed.kind !== "plan"
    && parsed.kind !== "effort"
    && parsed.kind !== "fork"
    && parsed.kind !== "review"
    && parsed.kind !== "init";
}
