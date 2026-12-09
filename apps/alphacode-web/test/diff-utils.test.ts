import { describe, expect, it } from "vitest";
import { countGitFileBuckets, filterChangedFiles, parseUnifiedDiff, statusBadgeLetter } from "@/features/sessions/diff-utils";
import type { GitChangedFile } from "@/features/sessions/git-api";

describe("diff-utils", () => {
  it("parses unified diff hunks into accurate old/new line numbers and syntax highlights known languages", () => {
    const diff = [
      "diff --git a/src/example.ts b/src/example.ts",
      "index 1111111..2222222 100644",
      "--- a/src/example.ts",
      "+++ b/src/example.ts",
      "@@ -10,4 +10,5 @@ export function demo() {",
      " const keep = 1;",
      "-const oldVal = 'a';",
      "+const newVal = 'b';",
      "+return keep + newVal.length;",
      " }",
    ].join("\n");

    const lines = parseUnifiedDiff(diff, "src/example.ts");
    expect(lines.map(line => [line.kind, line.oldLine, line.newLine, line.raw])).toEqual([
      ["hunk", null, null, "@@ -10,4 +10,5 @@ export function demo() {"],
      ["context", 10, 10, " const keep = 1;"],
      ["del", 11, null, "-const oldVal = 'a';"],
      ["add", null, 11, "+const newVal = 'b';"],
      ["add", null, 12, "+return keep + newVal.length;"],
      ["context", 12, 13, " }"],
    ]);

    expect(lines[1]?.highlightedHtml).toContain("hljs-keyword");
    expect(lines[2]?.highlightedHtml).toContain("hljs-string");
    expect(lines[3]?.highlightedHtml).toContain("hljs-string");
  });

  it("strips repeated diff headers when staged and unstaged patches are concatenated", () => {
    const combined = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,2 +1,2 @@",
      "-const x = 1;",
      "+const x = 2;",
      "diff --git a/src/app.ts b/src/app.ts",
      "index 2222222..3333333 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -5,1 +5,2 @@",
      " export const y = true;",
      "+export const z = false;",
    ].join("\n");

    const lines = parseUnifiedDiff(combined, "src/app.ts");
    expect(lines.some(line => line.raw.startsWith("diff --git"))).toBe(false);
    expect(lines.some(line => line.raw.startsWith("index "))).toBe(false);
    expect(lines.filter(line => line.kind === "hunk")).toHaveLength(2);
    expect(lines.at(-1)).toMatchObject({ kind: "add", oldLine: null, newLine: 6, raw: "+export const z = false;" });
  });

  it("filters changed files by bucket and search query and computes counts", () => {
    const files: GitChangedFile[] = [
      { path: "src/app.tsx", status: "modified", staged: true, unstaged: false, additions: 3, deletions: 1, diff: "" },
      { path: "src/git-api.ts", status: "untracked", staged: false, unstaged: true, additions: 5, deletions: 0, diff: "" },
      { path: "src/both.ts", status: "modified", staged: true, unstaged: true, additions: 2, deletions: 2, diff: "" },
    ];

    expect(countGitFileBuckets(files)).toEqual({ all: 3, staged: 2, unstaged: 2 });
    expect(filterChangedFiles(files, "staged", "").map(f => f.path)).toEqual(["src/app.tsx", "src/both.ts"]);
    expect(filterChangedFiles(files, "unstaged", "git").map(f => f.path)).toEqual(["src/git-api.ts"]);
    expect(statusBadgeLetter("untracked")).toBe("U");
    expect(statusBadgeLetter("deleted")).toBe("D");
    expect(statusBadgeLetter("renamed")).toBe("R");
  });
});
