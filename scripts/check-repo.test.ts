import { describe, expect, test } from "bun:test";
import {
  checkGitignoreContent,
  checkPaths,
  findLocalMachinePaths,
} from "./check-repo";

describe("scripts/check-repo", () => {
  test("blocks AI review screenshots, design-qa reports, and temp scratch files", () => {
    const violations = checkPaths([
      "tmp-home.png",
      "apps/alphacode-web/.impeccable/review/search/desktop.png",
      "design-qa.md",
      "apps/alphacode-web/design-qa.md",
      ".claude/settings.local.json",
      ".tmp/debug.txt",
      "notes.local.md",
      "debug.log",
    ]);

    expect(violations.map((v) => v.rule)).toEqual([
      "forbidden-artifact",
      "forbidden-artifact",
      "forbidden-artifact",
      "forbidden-artifact",
      "forbidden-artifact",
      "forbidden-artifact",
      "forbidden-artifact",
      "forbidden-artifact",
    ]);
  });

  test("blocks unexpected root files and scattered binaries while allowing approved paths", () => {
    const bad = checkPaths([
      "scratch-script.ts",
      "apps/alphacode-web/screenshot.png",
    ]);
    expect(bad.map((v) => v.rule)).toEqual([
      "root-allowlist",
      "unexpected-binary",
    ]);

    const good = checkPaths([
      "AGENTS.md",
      "CLAUDE.md",
      "LESSONS.md",
      "docs/assets/architecture.jpg",
      "docs/brand/alphacode-pet/spritesheet.png",
      "apps/alphacode-app/assets/icon.png",
      "apps/alphacode-web/public/icons/alphacode-32.png",
      "site/public/images/micro-prune-eval/micro-prune-pipeline.jpg",
      "packages/adk/test/fixtures/sample.png",
    ]);
    expect(good).toEqual([]);
  });

  test("rejects hardcoded local user paths while allowing placeholders and test files", () => {
    const bad = findLocalMachinePaths(
      "docs/notes.md",
      "Captured from C:/Users/alice123/AppData/Local/Temp/clip.png and /Users/ziyang/project/alpha",
    );
    expect(bad).toHaveLength(2);
    expect(bad.every((v) => v.rule === "local-machine-path")).toBe(true);

    const placeholders = findLocalMachinePaths(
      "docs/code-standards.md",
      "Never commit C:/Users/... or /Users/<name>/... or C:/Users/<user>/repo",
    );
    expect(placeholders).toEqual([]);

    const testFile = findLocalMachinePaths(
      "packages/coding-agent/test/path.test.ts",
      'const p = "C:/Users/ziyang/project/alpha";',
    );
    expect(testFile).toEqual([]);
  });

  test("verifies required recursive .gitignore anchors", () => {
    const missing = checkGitignoreContent("node_modules/\n.impeccable/review/\n");
    expect(missing.some((v) => v.message.includes("**/.impeccable/review/"))).toBe(
      true,
    );

    const valid = checkGitignoreContent(
      [
        ".tmp/",
        "tmp-*",
        "**/.impeccable/review/",
        "**/design-qa.md",
        ".agents/",
        ".claude/",
        ".codex/",
      ].join("\n"),
    );
    expect(valid).toEqual([]);
  });
});
