import { describe, expect, test } from "bun:test";
import {
  classifyContextTier,
  filterSlashCommands,
  formatCompactTokens,
  formatDiagnosticChipLabel,
  formatDiagnosticsPromptBlock,
  formatPromptWithContext,
  sortAndCapDiagnostics,
} from "../src/shared/ide-helpers";
import type { DiagnosticItem, IdeContextState } from "../src/shared/protocol";

const SAMPLE_DIAGNOSTICS: readonly DiagnosticItem[] = [
  {
    fsPath: "/repo/src/b.ts",
    relativePath: "src/b.ts",
    fileName: "b.ts",
    line: 14,
    column: 5,
    severity: "warning",
    message: "Unused variable 'tmp'",
    source: "eslint",
    code: "no-unused-vars",
  },
  {
    fsPath: "/repo/src/a.ts",
    relativePath: "src/a.ts",
    fileName: "a.ts",
    line: 30,
    column: 2,
    severity: "error",
    message: "Type 'string' is not assignable\n  to type 'number'.",
    source: "ts",
    code: "2322",
  },
  {
    fsPath: "/repo/src/a.ts",
    relativePath: "src/a.ts",
    fileName: "a.ts",
    line: 8,
    column: 11,
    severity: "error",
    message: "Cannot find name 'foo'",
    source: "ts",
    code: "2304",
  },
];

describe("diagnostics helpers", () => {
  test("sorts errors before warnings and orders by path, line, and column", () => {
    const sorted = sortAndCapDiagnostics(SAMPLE_DIAGNOSTICS);
    expect(sorted.map(d => `${d.severity}:${d.relativePath}:${d.line}`)).toEqual([
      "error:src/a.ts:8",
      "error:src/a.ts:30",
      "warning:src/b.ts:14",
    ]);
  });

  test("formats structured diagnostic prompt block and marks omitted entries when capped", () => {
    const block = formatDiagnosticsPromptBlock(SAMPLE_DIAGNOSTICS, 2);
    expect(block).toBeDefined();
    expect(block).toContain("Editor diagnostics:");
    expect(block).toContain("- ERROR `src/a.ts:8:11` [ts 2304]: Cannot find name 'foo'");
    expect(block).toContain("- ERROR `src/a.ts:30:2` [ts 2322]: Type 'string' is not assignable to type 'number'.");
    expect(block).toContain("…(1 more diagnostics omitted)");
    expect(formatDiagnosticsPromptBlock([])).toBeUndefined();
  });

  test("formats singular and plural diagnostic chip labels", () => {
    expect(formatDiagnosticChipLabel(1, 0)).toBe("1 error");
    expect(formatDiagnosticChipLabel(3, 1)).toBe("3 errors, 1 warning");
    expect(formatDiagnosticChipLabel(0, 2)).toBe("2 warnings");
  });
});

describe("formatPromptWithContext", () => {
  const ideContext: IdeContextState = {
    workspaceRoot: "/repo",
    workspaceName: "repo",
    activeEditor: {
      fsPath: "/repo/src/a.ts",
      relativePath: "src/a.ts",
      fileName: "a.ts",
      languageId: "typescript",
      selectionStartLine: 8,
      selectionEndLine: 10,
      selectedText: "const x: number = foo;",
    },
    diagnostics: {
      activeFile: SAMPLE_DIAGNOSTICS.slice(1),
      totalActiveErrors: 2,
      totalActiveWarnings: 0,
      workspaceErrorCount: 2,
      workspaceWarningCount: 1,
    },
  };

  test("returns raw prompt when no context attachments are enabled", () => {
    expect(
      formatPromptWithContext("Explain this", ideContext, {
        includeActiveEditor: false,
        includeDiagnostics: false,
        snippets: [],
      }),
    ).toBe("Explain this");
  });

  test("combines active selection, diagnostics, and snippets in deterministic order", () => {
    const out = formatPromptWithContext("Fix the type error", ideContext, {
      includeActiveEditor: true,
      includeDiagnostics: true,
      snippets: [
        {
          id: "s1",
          fsPath: "/repo/src/types.ts",
          relativePath: "src/types.ts",
          fileName: "types.ts",
        },
      ],
    });
    const idxSelection = out.indexOf("Context from `src/a.ts:8-10`:");
    const idxDiag = out.indexOf("Editor diagnostics:");
    const idxSnippet = out.indexOf("Referenced file: `src/types.ts`");
    const idxPrompt = out.indexOf("Fix the type error");
    expect(idxSelection).toBeGreaterThanOrEqual(0);
    expect(idxDiag).toBeGreaterThan(idxSelection);
    expect(idxSnippet).toBeGreaterThan(idxDiag);
    expect(idxPrompt).toBeGreaterThan(idxSnippet);
  });
});

describe("classifyContextTier", () => {
  test("classifies normal, warning (>=75%), and critical (>=90%) tiers", () => {
    expect(classifyContextTier({
      modelId: "claude-sonnet",
      contextWindow: 200_000,
      windowSource: "model",
      tokens: { system: 2_000, tools: 4_000, messages: 94_000, total: 100_000 },
    })).toEqual({
      percent: 50,
      tier: "normal",
      usedLabel: "100k",
      windowLabel: "200k",
      compactionDelta: undefined,
    });

    expect(classifyContextTier({
      modelId: "claude-sonnet",
      contextWindow: 200_000,
      windowSource: "model",
      tokens: { system: 2_000, tools: 4_000, messages: 150_000, total: 156_000 },
    }).tier).toBe("warning");

    const critical = classifyContextTier({
      modelId: "claude-sonnet",
      contextWindow: 200_000,
      windowSource: "model",
      tokens: { system: 2_000, tools: 4_000, messages: 180_000, total: 186_000 },
      compaction: {
        status: "compacted",
        before: 160_000,
        after: 40_000,
      },
    });
    expect(critical.tier).toBe("critical");
    expect(critical.percent).toBe(93);
    expect(critical.compactionDelta).toBe("160k → 40.0k (-75%)");
  });

  test("formats compact token counts across scales", () => {
    expect(formatCompactTokens(420)).toBe("420");
    expect(formatCompactTokens(12_500)).toBe("12.5k");
    expect(formatCompactTokens(128_000)).toBe("128k");
    expect(formatCompactTokens(1_250_000)).toBe("1.3M");
  });
});

describe("filterSlashCommands", () => {
  test("filters commands by prefix and active session availability", () => {
    const withoutSession = filterSlashCommands("/", false).map(c => c.name);
    expect(withoutSession).toEqual(["plan", "build", "clear"]);

    const withSession = filterSlashCommands("/", true).map(c => c.name);
    expect(withSession).toEqual(["compact", "fork", "plan", "build", "memory", "status", "clear"]);

    expect(filterSlashCommands("/co", true).map(c => c.name)).toEqual(["compact"]);
    expect(filterSlashCommands("/compact keep tests", true)).toEqual([]);
    expect(filterSlashCommands("hello", true)).toEqual([]);
  });
});
