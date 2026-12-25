import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ToolContext } from "@alpha/adk/core";
import type { CodingAction, CodingContext } from "@alpha/coding-agent";
import { checkMarkup } from "@open-intelligent-ui/core/check";
import { createIntelligentUiTools } from "../src/runtime/intelligent-ui-tools";
import { evaluatePermissionPolicy } from "../src/runtime/permission-policy";
import { completeToolRecord, createToolRecord } from "../src/runtime/tool-records";

const fakeCtx = {
  runId: "run-1",
  assistantId: "asst-1",
  callId: "call-1",
  signal: new AbortController().signal,
  app: {} as CodingContext<undefined>,
} as ToolContext<CodingContext<undefined>>;

test("every ```iui example in builtin-skills/intelligent-ui/SKILL.md passes checkMarkup with zero errors", async () => {
  const skillPath = resolve(import.meta.dir, "../src/builtin-skills/intelligent-ui/SKILL.md");
  const content = await readFile(skillPath, "utf8");
  expect(content).toContain("name: intelligent-ui");

  const blocks = Array.from(content.matchAll(/```iui\r?\n([\s\S]*?)\r?\n```/g)).map(m => m[1] ?? "");
  expect(blocks.length).toBeGreaterThanOrEqual(3);

  for (const [index, block] of blocks.entries()) {
    const result = checkMarkup(block);
    if (!result.ok || result.issues.length > 0) {
      throw new Error(`SKILL.md example #${index + 1} failed checkMarkup: ${JSON.stringify(result.issues, null, 2)}`);
    }
    expect(result.ok).toBe(true);
    expect(result.errors).toBe(0);
  }
});

test("ui_component_docs returns component documentation and handles unknown names", async () => {
  const tools = createIntelligentUiTools();
  const docsTool = tools.find(t => t.info.name === "ui_component_docs");
  expect(docsTool).toBeDefined();
  if (!docsTool) throw new Error("ui_component_docs missing");

  const validPrepared = await docsTool.prepare({ name: "Tabs" }, fakeCtx.signal);
  const validResult = JSON.parse(await validPrepared.execute(fakeCtx)) as { ok: boolean; data?: { docs: string } };
  expect(validResult.ok).toBe(true);
  expect(validResult.data?.docs).toContain("Tabs");
  expect(validResult.data?.docs).toContain("TabsList");

  const missingPrepared = await docsTool.prepare({ name: "NonExistentWidgetXyz" }, fakeCtx.signal);
  const missingResult = JSON.parse(await missingPrepared.execute(fakeCtx)) as { ok: boolean; code?: string };
  expect(missingResult.ok).toBe(false);
  expect(missingResult.code).toBe("COMPONENT_NOT_FOUND");
});

test("ui_check validates valid markup and returns repairHint for broken markup", async () => {
  const tools = createIntelligentUiTools();
  const checkTool = tools.find(t => t.info.name === "ui_check");
  expect(checkTool).toBeDefined();
  if (!checkTool) throw new Error("ui_check missing");

  const okPrepared = await checkTool.prepare(
    { markup: "```iui\n<state n={1} />\n<card padding={4}><text>{n}</text></card>\n```" },
    fakeCtx.signal,
  );
  const okParsed = JSON.parse(await okPrepared.execute(fakeCtx)) as { ok: boolean; data?: { valid: boolean; errors: number } };
  expect(okParsed.ok).toBe(true);
  expect(okParsed.data?.valid).toBe(true);
  expect(okParsed.data?.errors).toBe(0);

  const badPrepared = await checkTool.prepare(
    { markup: "<TabsTab value=\"a\">Orphan tab</TabsTab>" },
    fakeCtx.signal,
  );
  const badParsed = JSON.parse(await badPrepared.execute(fakeCtx)) as {
    ok: boolean;
    data?: { valid: boolean; errors: number; repairHint?: string };
  };
  expect(badParsed.ok).toBe(true);
  expect(badParsed.data?.valid).toBe(false);
  expect(badParsed.data?.errors).toBeGreaterThan(0);
  expect(badParsed.data?.repairHint).toBeTruthy();

  const record = createToolRecord("asst-1", { id: "c1", name: "ui_check", arguments: { markup: "<card />" } });
  const completed = completeToolRecord(record, { execution: "succeeded", content: JSON.stringify(okParsed) });
  expect(completed.status).toBe("succeeded");
  expect(completed.output).toBe("valid");
});

test("permission policy allows ui_check and ui_component_docs across modes and plan mode unless explicitly denied", () => {
  const makeAction = (name: string): CodingAction => ({
    kind: "custom",
    cwd: "/workspace",
    call: { name, effect: "read", assistantId: "a1", callId: "c1", arguments: {} },
    preview: { type: "custom", description: name },
    digest: `${name}-digest`,
  });

  for (const name of ["ui_check", "ui_component_docs"]) {
    const action = makeAction(name);
    expect(evaluatePermissionPolicy("ask", action, "default").decision).toBe("allow");
    expect(evaluatePermissionPolicy("auto", action, "default").decision).toBe("allow");
    expect(evaluatePermissionPolicy("ask", action, "plan").decision).toBe("allow");
    expect(
      evaluatePermissionPolicy("full", action, "default", {
        session: { allow: [], ask: [], deny: [name] },
      }).decision,
    ).toBe("deny");
  }
});
