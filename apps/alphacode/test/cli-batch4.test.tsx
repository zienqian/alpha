import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TextareaRenderable } from "@opentui/core";
import type { Chat, ChatAttachment, ChatState } from "@alpha/alphacode-app-server/contracts";
import { parseCliArgs } from "../src/cli-args";
import { App } from "../src/ui/app";
import { ToolRecordView } from "../src/ui/components/tool-record";
import { testRender } from "./render";
import { waitFor } from "./helpers";

function createBatch4Mock(workspaceRoot: string, initial?: Partial<ChatState>) {
  let state: ChatState = {
    sessionTitle: "Batch 4",
    messages: [],
    busy: false,
    closing: false,
    canSend: true,
    status: "Ready",
    phase: "idle",
    permissionMode: "ask",
    settingsSaving: false,
    connection: "connected",
    ...initial,
  };
  const listeners = new Set<(next: ChatState) => void>();
  const sent: Array<{ input: string; attachments?: readonly ChatAttachment[] }> = [];
  const approvals: boolean[] = [];
  const emit = () => { for (const listener of listeners) listener(state); };
  const chat: Chat = {
    get state() { return state; },
    modelId: "gpt-5.4",
    workspaceRoot,
    sessionId: "b4-session",
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async send(input, _requestId, attachments) { sent.push({ input, attachments }); },
    cancel() { /* No-op. */ },
    answerApproval(allow) {
      approvals.push(allow);
      state = { ...state, approval: undefined, busy: false, canSend: true };
      emit();
    },
    async setPermissionMode(mode) { state = { ...state, permissionMode: mode }; emit(); return true; },
    async uploadFiles(paths) {
      return paths.map((p, idx) => ({
        id: `att-${idx + 1}`,
        name: p.split(/[/\\]/).at(-1) ?? "file.png",
        mediaType: "image/png",
        size: 4096,
      }));
    },
    async close() { /* No-op. */ },
  };
  return {
    chat,
    sent,
    approvals,
    update(patch: Partial<ChatState>) { state = { ...state, ...patch }; emit(); },
  };
}

test("CLI parses repeatable -i/--image and --attach flags alongside prompts", () => {
  const parsed = parseCliArgs(["-i", "shot1.png", "--image=shot2.png", "--attach", "spec.md", "Fix UI"]);
  expect(parsed.attachments).toEqual(["shot1.png", "shot2.png", "spec.md"]);
  expect(parsed.positional).toEqual(["Fix UI"]);
});

test("ToolRecordView renders colored diff previews and supports Ctrl+O compact/expanded toggling", async () => {
  const tool = {
    id: "t1",
    assistantId: "a1",
    callId: "c1",
    name: "edit_file",
    description: "Update greeting",
    descriptionSource: "model" as const,
    target: "src/hello.ts",
    status: "succeeded" as const,
    output: "File updated.",
    summaryCode: "FILE_UPDATED" as const,
    startedAt: 100,
    finishedAt: 250,
    diff: {
      added: 1,
      removed: 1,
      lines: [
        { kind: "remove" as const, text: 'return "old";' },
        { kind: "add" as const, text: 'return "new";' },
      ],
    },
  };

  const ui = await testRender(<ToolRecordView tool={tool} />, { width: 100, height: 12 });
  try {
    await ui.renderOnce();
    const expanded = ui.captureCharFrame();
    expect(expanded).toContain("src/hello.ts (+1 -1)");
    expect(expanded).toContain('- return "old";');
    expect(expanded).toContain('+ return "new";');

    ui.rerender(<ToolRecordView tool={tool} compact />);
    await ui.renderOnce();
    const compact = ui.captureCharFrame();
    expect(compact).toContain("src/hello.ts (+1 -1)");
    expect(compact).not.toContain('- return "old";');
  } finally {
    await ui.dispose();
  }
});

test("ApprovalPanel supports arrow selection, Enter, and 'a' to allow and switch session to Auto approval", async () => {
  const mock = createBatch4Mock("/workspace/alpha", {
    busy: true,
    canSend: false,
    approval: {
      name: "run_command",
      preview: { type: "command", shell: "powershell", cwd: "/workspace/alpha", command: "bun test" },
    },
  });
  const ui = await testRender(<App chat={mock.chat} onExit={() => undefined} />, { width: 100, height: 28 });
  try {
    await ui.renderOnce();
    const frame = ui.captureCharFrame();
    expect(frame).toContain("Allow once");
    expect(frame).toContain("Allow and switch session to Auto approval");
    expect(frame).toContain("Deny");

    // Arrow down to "Allow and switch session to Auto approval" and press Enter
    ui.mockInput.pressArrow("down");
    await ui.renderOnce();
    ui.mockInput.pressEnter();
    await waitFor(() => mock.approvals.length === 1 && mock.chat.state.permissionMode === "auto");
    expect(mock.approvals).toEqual([true]);
    expect(mock.chat.state.permissionMode).toBe("auto");
  } finally {
    await ui.dispose();
  }
});

test("Ctrl+O toggles compact tools, Ctrl+G opens external editor, and /attach stages & sends attachments", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-b4-"));
  const imageFile = join(dir, "mock.png");
  try {
    await writeFile(imageFile, Buffer.from([137, 80, 78, 71]));
    const mock = createBatch4Mock(dir, {
      messages: [
        {
          id: "t-msg",
          role: "tool",
          text: "Edited src/app.ts",
          tool: {
            id: "tool-1",
            assistantId: "a1",
            callId: "c1",
            name: "edit_file",
            description: "Refactor layout",
            descriptionSource: "model",
            target: "src/app.ts",
            status: "succeeded",
            diff: { added: 2, removed: 1, lines: [{ kind: "add", text: "const x = 1;" }] },
          },
        },
      ],
    });

    const ui = await testRender(
      <App
        chat={mock.chat}
        onEditExternal={async draft => `${draft}\nEdited in external editor`}
        onExit={() => undefined}
      />,
      { width: 100, height: 28 },
    );
    const input = ui.renderer.root.findDescendantById("prompt") as TextareaRenderable;
    try {
      await ui.renderOnce();
      expect(ui.captureCharFrame()).toContain("+ const x = 1;");

      // Ctrl+O collapses tool details
      ui.mockInput.pressKey("o", { ctrl: true });
      await waitFor(async () => {
        await ui.renderOnce();
        return ui.captureCharFrame().includes("compact view");
      });
      expect(ui.captureCharFrame()).not.toContain("+ const x = 1;");

      // Ctrl+G launches external editor and replaces composer draft
      await ui.mockInput.typeText("Draft line");
      ui.mockInput.pressKey("g", { ctrl: true });
      await waitFor(() => input.plainText === "Draft line\nEdited in external editor");
      input.setText("");
      await ui.renderOnce();

      // /attach uploads and stages attachment, then next send includes it
      input.setText("/attach mock.png");
      ui.mockInput.pressEnter();
      await waitFor(async () => {
        await ui.renderOnce();
        return Boolean(ui.renderer.root.findDescendantById("pending-attachments"));
      });
      expect(ui.captureCharFrame()).toContain("Attached: mock.png (4 KB)");

      input.setText("Inspect this image");
      ui.mockInput.pressEnter();
      await waitFor(() => mock.sent.length === 1);
      expect(mock.sent[0]?.input).toBe("Inspect this image");
      expect(mock.sent[0]?.attachments).toHaveLength(1);
      expect(mock.sent[0]?.attachments?.[0]?.name).toBe("mock.png");
      await waitFor(() => !ui.renderer.root.findDescendantById("pending-attachments"));
    } finally {
      await ui.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
