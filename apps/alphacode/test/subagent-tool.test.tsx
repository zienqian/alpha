import { expect, test } from "bun:test";
import { ToolRecordView } from "../src/ui/components/tool-record";
import { testRender } from "./render";

test("ToolRecordView renders running explore subagent profile and live tool activity", async () => {
  const rendered = await testRender(
    <ToolRecordView
      tool={{
        id: "a1:c1",
        assistantId: "a1",
        callId: "c1",
        name: "delegate_task",
        description: "Scan router hooks",
        descriptionSource: "model",
        target: "Scan router hooks",
        status: "running",
        subagent: {
          profile: "explore",
          status: "running",
          currentTool: "search",
          modelCalls: 1,
          toolCalls: 2,
        },
      }}
    />,
    { width: 96, height: 8 },
  );
  try {
    await rendered.renderOnce();
    const frame = rendered.captureCharFrame();
    expect(frame).toContain("[Explore]");
    expect(frame).toContain("Scan router hooks");
    expect(frame).toContain("search");
    expect(frame).toContain("2 tools");
  } finally {
    await rendered.dispose();
  }
});

test("ToolRecordView renders completed general subagent metrics footer and clean summary", async () => {
  const rendered = await testRender(
    <ToolRecordView
      tool={{
        id: "a1:c2",
        assistantId: "a1",
        callId: "c2",
        name: "delegate_task",
        description: "Update API client",
        descriptionSource: "model",
        target: "Update API client",
        status: "succeeded",
        output: "Updated src/client.ts and ran tests.",
        subagent: {
          profile: "general",
          status: "completed",
          modelCalls: 3,
          toolCalls: 5,
          filesChanged: 1,
          durationMs: 1600,
          totalTokens: 1200,
        },
      }}
    />,
    { width: 100, height: 10 },
  );
  try {
    await rendered.renderOnce();
    const frame = rendered.captureCharFrame();
    expect(frame).toContain("Delegated");
    expect(frame).toContain("[General]");
    expect(frame).toContain("Update API client");
    expect(frame).toContain("Updated src/client.ts and ran tests.");
    expect(frame).toContain("5 tools");
    expect(frame).toContain("3 turns");
    expect(frame).toContain("1 file edited");
    expect(frame).toContain("1.2K tokens");
  } finally {
    await rendered.dispose();
  }
});
