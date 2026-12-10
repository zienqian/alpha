import { expect, test } from "bun:test";
import { ToolRecordView } from "../src/ui/components/tool-record";
import { testRender } from "./render";

test("ToolRecordView renders multi-hunk edit count, diff lines, and adaptive match strategy", async () => {
  const rendered = await testRender(
    <ToolRecordView
      tool={{
        id: "a1:e1",
        assistantId: "a1",
        callId: "e1",
        name: "edit_file",
        description: "Edit file: src/app.ts",
        descriptionSource: "fallback",
        target: "src/app.ts",
        path: "src/app.ts",
        status: "succeeded",
        summaryCode: "FILE_UPDATED",
        diff: {
          added: 3,
          removed: 2,
          edits: 2,
          matchStrategy: "indent-flexible",
          lines: [
            { kind: "remove", text: "const oldVal = 1;" },
            { kind: "add", text: "const newVal = 2;" },
            { kind: "context", text: "…" },
            { kind: "add", text: "return newVal;" },
          ],
        },
      }}
    />,
    { width: 100, height: 12 },
  );
  try {
    await rendered.renderOnce();
    const frame = rendered.captureCharFrame();
    expect(frame).toContain("Edited");
    expect(frame).toContain("src/app.ts");
    expect(frame).toContain("2 edits");
    expect(frame).toContain("+3 -2");
    expect(frame).toContain("Indentation-matched");
    expect(frame).toContain("- const oldVal = 1;");
    expect(frame).toContain("+ const newVal = 2;");
  } finally {
    await rendered.dispose();
  }
});
