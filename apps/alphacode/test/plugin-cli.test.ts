import { describe, expect, test } from "bun:test";
import { parseCliArgs } from "../src/cli-args";
import { readConfig } from "../src/config";
import { matchingCommands } from "../src/ui/commands";

describe("CLI plugin integration", () => {
  test("parses repeatable --plugin flags and forwards them to AppConfig", () => {
    const parsed = parseCliArgs(["--plugin", "./a.ts", "--plugin=./b-dir", "hello"]);
    expect(parsed.ephemeralPlugins).toEqual(["./a.ts", "./b-dir"]);
    expect(parsed.positional).toEqual(["hello"]);

    const cfg = readConfig(
      { ADK_MODEL: "test-model" },
      ["--plugin", "./a.ts"],
      process.cwd(),
      {},
    );
    expect(cfg.ephemeralPlugins).toEqual(["./a.ts"]);
  });

  test("exposes /plugin and /plugins in slash command autocomplete", () => {
    const hits = matchingCommands("/plug");
    expect(hits.some(cmd => cmd.name === "/plugin")).toBe(true);
    const aliasHits = matchingCommands("/plugins");
    expect(aliasHits.some(cmd => cmd.name === "/plugin")).toBe(true);
  });
});
