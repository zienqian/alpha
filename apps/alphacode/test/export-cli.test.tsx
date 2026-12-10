import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createI18n, type Translate } from "../src/i18n/instance";
import { isImmediateLocalCommand, matchingCommands, parseLocalCommand } from "../src/ui/commands";
import { parseExportCommandArgs, writeSessionExportFile } from "../src/ui/local-export";

describe("CLI /export command & file exporter", () => {
  test("parses /export command and matches slash autocomplete", () => {
    const i18n = createI18n("en");
    const t = i18n.getFixedT("en") as Translate;
    const matches = matchingCommands("/exp", [], t);
    expect(matches.some(item => item.name === "/export")).toBe(true);

    expect(parseLocalCommand("/export")).toEqual({ kind: "export", arg: "" });
    expect(parseLocalCommand("/export docs/review.md --no-outputs")).toEqual({
      kind: "export",
      arg: "docs/review.md --no-outputs",
    });
    expect(isImmediateLocalCommand("/export")).toBe(true);
  });

  test("parseExportCommandArgs infers format, handles flags, quotes, and rejects bad flags", () => {
    expect(parseExportCommandArgs("")).toEqual({
      ok: true,
      value: {
        format: "markdown",
        includeTools: true,
        includeToolOutputs: true,
        redactSecrets: true,
      },
    });

    expect(parseExportCommandArgs("notes/session.json")).toEqual({
      ok: true,
      value: {
        path: "notes/session.json",
        format: "json",
        includeTools: true,
        includeToolOutputs: true,
        redactSecrets: true,
      },
    });

    expect(parseExportCommandArgs('"my dir/transcript.md" --json --no-tools --no-redact')).toEqual({
      ok: true,
      value: {
        path: "my dir/transcript.md",
        format: "json",
        includeTools: false,
        includeToolOutputs: false,
        redactSecrets: false,
      },
    });

    expect(parseExportCommandArgs("--bogus")).toEqual({
      ok: false,
      reason: "unknownFlag",
      flag: "--bogus",
    });

    expect(parseExportCommandArgs("a.md b.md")).toEqual({
      ok: false,
      reason: "tooManyPaths",
    });
  });

  test("writeSessionExportFile creates parent directories and writes UTF-8 content atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "alphacode-export-cli-"));
    try {
      const written = await writeSessionExportFile(dir, "exports/nested/session.md", "# Exported\n\nHello\n");
      expect(written.absolutePath).toBe(join(dir, "exports", "nested", "session.md"));
      expect(written.displayPath.replaceAll("\\", "/")).toBe("exports/nested/session.md");
      expect(await readFile(written.absolutePath, "utf8")).toBe("# Exported\n\nHello\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
