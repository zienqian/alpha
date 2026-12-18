import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  inspectProjectInstructions,
  type ProjectInstructionsSnapshot,
} from "@alpha/coding-agent";
import type { AppConfig } from "../config";
import { globalConfigDirectory } from "../global-config";
import { displayText } from "./tool-records";

export interface GlobalInstructionsInfo {
  readonly path: string;
  readonly exists: boolean;
  readonly bytes: number;
  readonly content?: string;
}

export interface RuntimeInstructionsInfo {
  readonly global: GlobalInstructionsInfo;
  readonly project?: ProjectInstructionsSnapshot;
}

export async function inspectGlobalInstructions(configDirectory?: string): Promise<GlobalInstructionsInfo> {
  const path = join(configDirectory ?? globalConfigDirectory(), "AGENTS.md");
  try {
    const info = await stat(path);
    if (!info.isFile()) return { path, exists: false, bytes: 0, content: "" };
    const content = await readFile(path, "utf8").catch(() => "");
    return { path, exists: true, bytes: info.size, content };
  } catch {
    return { path, exists: false, bytes: 0, content: "" };
  }
}

export async function loadRuntimeInstructionsInfo(
  config: Pick<AppConfig, "configDirectory" | "globalInstructionsPath">,
  cwd?: string,
): Promise<RuntimeInstructionsInfo> {
  const explicitGlobalPath = config.globalInstructionsPath;
  const global: GlobalInstructionsInfo = explicitGlobalPath
    ? await (async (): Promise<GlobalInstructionsInfo> => {
        try {
          const info = await stat(explicitGlobalPath);
          if (!info.isFile()) return { path: explicitGlobalPath, exists: false, bytes: 0, content: "" };
          const content = await readFile(explicitGlobalPath, "utf8").catch(() => "");
          return { path: explicitGlobalPath, exists: true, bytes: info.size, content };
        } catch {
          return { path: explicitGlobalPath, exists: false, bytes: 0, content: "" };
        }
      })()
    : await inspectGlobalInstructions(config.configDirectory);

  const project = cwd
    ? await inspectProjectInstructions({ cwd }).catch((): ProjectInstructionsSnapshot => ({
        cwd,
        sources: [],
        diagnostics: [],
        totalActiveBytes: 0,
        maxBytes: 32768,
        maxDynamicBytes: 24576,
      }))
    : undefined;

  return { global, ...(project ? { project } : {}) };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function formatInstructionsStatus(input: {
  readonly globalPath: string;
  readonly globalBytes: number;
  readonly globalExists: boolean;
  readonly snapshot: ProjectInstructionsSnapshot;
}): string {
  const { globalPath, globalBytes, globalExists, snapshot } = input;
  const lines: string[] = ["Project instructions & rules"];

  const globalStatus = !globalExists
    ? "not found"
    : globalBytes === 0
      ? "empty"
      : `${formatBytes(globalBytes)} (active)`;
  lines.push(`Global: ${displayText(globalPath, 512)} — ${globalStatus}`);

  const rootAndLocal = snapshot.sources.filter(s => s.kind === "root" || s.kind === "local");
  const imports = snapshot.sources.filter(s => s.kind === "import");
  const alwaysRules = snapshot.sources.filter(s => s.kind === "rule" && !s.paths?.length);
  const scopedRules = snapshot.sources.filter(s => s.kind === "rule" && Boolean(s.paths?.length));
  const nested = snapshot.sources.filter(s => s.kind === "nested");

  if (snapshot.sources.length === 0) {
    lines.push("Project: No project instructions or modular rules found in this workspace.");
  } else {
    if (rootAndLocal.length > 0) {
      lines.push("");
      lines.push("Root & local instructions:");
      for (const source of rootAndLocal) {
        const tag = source.kind === "local" ? "local override" : "root";
        lines.push(`  - ${displayText(source.path, 256)} [${tag}, ${formatBytes(source.bytes)}]`);
      }
    }

    if (imports.length > 0) {
      lines.push("");
      lines.push(`Resolved @imports (${imports.length}):`);
      for (const source of imports) {
        const from = source.importedFrom ? ` ← ${displayText(source.importedFrom, 160)}` : "";
        lines.push(`  - ${displayText(source.path, 256)} [${formatBytes(source.bytes)}]${from}`);
      }
    }

    if (alwaysRules.length > 0) {
      lines.push("");
      lines.push(`Always-active rules (${alwaysRules.length}):`);
      for (const source of alwaysRules) {
        const desc = source.description ? ` — ${displayText(source.description, 160)}` : "";
        lines.push(`  - ${displayText(source.path, 256)} [${formatBytes(source.bytes)}]${desc}`);
      }
    }

    if (scopedRules.length > 0) {
      const activeCount = scopedRules.filter(s => s.active).length;
      lines.push("");
      lines.push(`Path-scoped rules (${activeCount}/${scopedRules.length} active):`);
      for (const source of scopedRules) {
        const state = source.active
          ? `active${source.activatedBy ? ` via ${displayText(source.activatedBy, 120)}` : ""}`
          : "on-demand";
        const globs = source.paths?.length ? ` (${source.paths.map(p => displayText(p, 80)).join(", ")})` : "";
        lines.push(`  - ${displayText(source.path, 256)} [${state}, ${formatBytes(source.bytes)}]${globs}`);
      }
    }

    if (nested.length > 0) {
      lines.push("");
      lines.push(`Directory-scoped instructions (${nested.length} activated):`);
      for (const source of nested) {
        const via = source.activatedBy ? ` via ${displayText(source.activatedBy, 120)}` : "";
        lines.push(`  - ${displayText(source.path, 256)} [${formatBytes(source.bytes)}]${via}`);
      }
    }
  }

  lines.push("");
  const approxTokens = Math.ceil((snapshot.totalActiveBytes + (globalExists ? globalBytes : 0)) / 4);
  lines.push(
    `Active instruction budget: ${formatBytes(snapshot.totalActiveBytes)} project / ${formatBytes(snapshot.maxBytes)} static cap (~${approxTokens} tokens incl. global).`,
  );

  if (snapshot.diagnostics.length > 0) {
    lines.push("");
    lines.push(`Diagnostics (${snapshot.diagnostics.length}):`);
    for (const diagnostic of snapshot.diagnostics) {
      lines.push(
        `  - ${diagnostic.severity}: ${diagnostic.code} — ${displayText(diagnostic.path, 256)}${diagnostic.detail ? ` (${displayText(diagnostic.detail, 240)})` : ""}`,
      );
    }
  }

  lines.push("");
  lines.push("Tip: Run /init to generate AGENTS.md, use @path/to/doc.md imports, or add path-scoped rules under .alphacode/rules/*.md.");
  return lines.join("\n");
}
