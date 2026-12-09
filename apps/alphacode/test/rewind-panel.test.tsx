import { expect, test } from "bun:test";
import type { ChatMessage, RewindMode, SessionCheckpointsSummary } from "@alpha/alphacode-app-server/contracts";
import { filesAffectedFromTurn, RewindPanel, type RewindTurnItem } from "../src/ui/components/rewind-panel";
import { testRender } from "./render";

const sampleMessages: ChatMessage[] = [
  { id: "m1", sourceId: "s1", role: "user", text: "Add helper function" },
  { id: "m2", role: "assistant", text: "Done" },
  { id: "m3", sourceId: "s3", role: "user", text: "Refactor styles" },
  { id: "m4", role: "assistant", text: "Done" },
];

const sampleCheckpoints: SessionCheckpointsSummary = {
  totalCheckpointedFiles: 2,
  turns: [
    { turnIndex: 0, files: ["src/helper.ts"], fileCount: 1, editCount: 1, updatedAt: "2026-12-10T04:00:00.000Z" },
    { turnIndex: 1, files: ["src/styles.css", "src/helper.ts"], fileCount: 2, editCount: 2, updatedAt: "2026-12-10T04:01:00.000Z" },
  ],
};

test("filesAffectedFromTurn returns deduplicated sorted files from turnIndex onward", () => {
  expect(filesAffectedFromTurn(sampleCheckpoints.turns, 0)).toEqual(["src/helper.ts", "src/styles.css"]);
  expect(filesAffectedFromTurn(sampleCheckpoints.turns, 1)).toEqual(["src/helper.ts", "src/styles.css"]);
  expect(filesAffectedFromTurn(sampleCheckpoints.turns, 2)).toEqual([]);
});

test("RewindPanel displays checkpoint file counts and handles Enter (conversation), B (both), and C (code)", async () => {
  const calls: Array<{ turnIndex: number; mode: RewindMode | undefined }> = [];
  const rendered = await testRender(
    <RewindPanel
      messages={sampleMessages}
      checkpoints={sampleCheckpoints}
      busy={false}
      working={false}
      onRewind={(turn: RewindTurnItem, mode?: RewindMode) => {
        calls.push({ turnIndex: turn.turnIndex, mode });
      }}
      onClose={() => undefined}
    />,
    { width: 100, height: 18 },
  );
  try {
    await rendered.renderOnce();
    const frame = rendered.captureCharFrame();
    expect(frame).toContain("[2 files]");
    expect(frame).toContain("src/helper.ts, src/styles.css");
    expect(frame).toContain("B Chat+Files");
    expect(frame).toContain("C Files");

    // Selected turn is newest turn (#2 -> turnIndex 1)
    rendered.mockInput.pressKey("b");
    await rendered.renderOnce();
    rendered.mockInput.pressKey("c");
    await rendered.renderOnce();
    rendered.mockInput.pressEnter();
    await rendered.renderOnce();

    expect(calls).toEqual([
      { turnIndex: 1, mode: "both" },
      { turnIndex: 1, mode: "code" },
      { turnIndex: 1, mode: "conversation" },
    ]);
  } finally {
    await rendered.dispose();
  }
});

test("RewindPanel ignores B and C shortcuts when no file checkpoints exist", async () => {
  const calls: Array<{ turnIndex: number; mode: RewindMode | undefined }> = [];
  const rendered = await testRender(
    <RewindPanel
      messages={sampleMessages}
      checkpoints={{ turns: [], totalCheckpointedFiles: 0 }}
      busy={false}
      working={false}
      onRewind={(turn: RewindTurnItem, mode?: RewindMode) => {
        calls.push({ turnIndex: turn.turnIndex, mode });
      }}
      onClose={() => undefined}
    />,
    { width: 100, height: 18 },
  );
  try {
    await rendered.renderOnce();
    const frame = rendered.captureCharFrame();
    expect(frame).not.toContain("B Chat+Files");

    rendered.mockInput.pressKey("b");
    rendered.mockInput.pressKey("c");
    await rendered.renderOnce();
    expect(calls).toEqual([]);

    rendered.mockInput.pressEnter();
    await rendered.renderOnce();
    expect(calls).toEqual([{ turnIndex: 1, mode: "conversation" }]);
  } finally {
    await rendered.dispose();
  }
});
