import { expect, test } from "bun:test";
import { ApprovalPanel, type ApprovalDecision } from "../src/ui/components/approval-panel";
import { matchingCommands } from "../src/ui/commands";
import { testRender } from "./render";

test("matchingCommands exposes /permissions with argument hint", () => {
  const matches = matchingCommands("/perm");
  expect(matches.some(item => item.name === "/permissions")).toBe(true);
  const perms = matches.find(item => item.name === "/permissions");
  expect(perms?.hasArguments).toBe(true);
});

test("ApprovalPanel offers [s] session prefix option when suggestedRule is present and handles 's' shortcut", async () => {
  const decisions: ApprovalDecision[] = [];
  const rendered = await testRender(
    <ApprovalPanel
      request={{
        name: "run_command",
        suggestedRule: "run_command(bun test *)",
        preview: {
          type: "command",
          shell: "pwsh",
          cwd: "/project",
          command: "bun test packages/adk",
        },
      }}
      maxHeight={12}
      onDecide={decision => decisions.push(decision)}
    />,
    { width: 90, height: 16 },
  );
  try {
    await rendered.renderOnce();
    const frame = rendered.captureCharFrame();
    expect(frame).toContain('Allow "bun test *" for this session');
    expect(frame).toContain("[s]");

    rendered.mockInput.pressKey("s");
    await rendered.renderOnce();
    expect(decisions).toEqual(["allow-session"]);
  } finally {
    await rendered.dispose();
  }
});

test("ApprovalPanel hides [s] session prefix option when suggestedRule is absent", async () => {
  const decisions: ApprovalDecision[] = [];
  const rendered = await testRender(
    <ApprovalPanel
      request={{
        name: "run_command",
        preview: {
          type: "command",
          shell: "sh",
          cwd: "/project",
          command: "bun test && rm -rf tmp",
        },
      }}
      maxHeight={12}
      onDecide={decision => decisions.push(decision)}
    />,
    { width: 90, height: 16 },
  );
  try {
    await rendered.renderOnce();
    const frame = rendered.captureCharFrame();
    expect(frame).not.toContain("[s]");

    rendered.mockInput.pressKey("s");
    await rendered.renderOnce();
    expect(decisions).toEqual([]);
  } finally {
    await rendered.dispose();
  }
});
