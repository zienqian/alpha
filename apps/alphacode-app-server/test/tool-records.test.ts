import { expect, test } from "bun:test";
import { createApplication } from "../src/application";
import type { ChatState } from "../src/chat/contracts";
import { applyChatEvent, applyApproval, settlePendingTools } from "../src/chat/messages";
import { completeToolRecord, createToolRecord } from "../src/runtime/tool-records";
import { controlledStream, fixture, textResponse, toolResponse, waitFor } from "./helpers";

const command = (args: Record<string, unknown> = {}) => createToolRecord("assistant", {
  id: "call", name: "run_command", arguments: { command: "bun test", ...args },
});
const initial = (): ChatState => ({ sessionTitle: "New session", messages: [], busy: true, canSend: false, closing: false, status: "Generating…", phase: "thinking", permissionMode: "ask", settingsSaving: false });

test("display metadata is bounded plain text without changing the command or using another assistant's text", () => {
  const args = { command: "echo one\necho two", description: "\x1b[31m验证测试\x1b[0m\n完成前检查\x07" };
  const tool = command(args);
  expect(tool.description).toBe("验证测试 完成前检查");
  expect(tool.descriptionSource).toBe("model");
  expect(tool.command).toBe("echo one echo two");
  expect(args.command).toBe("echo one\necho two");
  expect(command().description).toBe("Run command: bun test");
  expect(command().descriptionSource).toBe("fallback");
  expect(createToolRecord("other-assistant", { id: "call", name: "run_command", arguments: {} }).id).not.toBe(tool.id);
});

test("known coding results distinguish transport success, business failure, nonzero exit and unconfirmed outcomes", () => {
  const failed = completeToolRecord(command(), { execution: "succeeded", content: JSON.stringify({ ok: false, code: "COMMAND_EXIT_NONZERO", detail: { exitCode: 7, stdout: "partial", stderr: "test failed", outputIncomplete: true } }) });
  expect(failed.status).toBe("failed");
  expect(failed.exitCode).toBe(7);
  expect(failed.output).toContain("stderr:\ntest failed");
  expect(failed.outputIncomplete).toBe(true);
  expect(completeToolRecord(command(), { execution: "succeeded", content: JSON.stringify({ ok: true, data: { exitCode: 9 } }) }).status).toBe("failed");
  expect(completeToolRecord(command(), { execution: "succeeded", content: "invalid" }).status).toBe("outcome_unknown");
  expect(completeToolRecord(command(), { execution: "succeeded", content: '{"ok":true,"data":{}}' }).status).toBe("outcome_unknown");
  const backgrounded = completeToolRecord(command(), {
    execution: "succeeded",
    content: JSON.stringify({ ok: true, data: { background: true, autoBackgrounded: true, taskId: "bg_1", timeoutMs: 120000, stdout: "compiling..." } }),
  });
  expect(backgrounded.status).toBe("succeeded");
  expect(backgrounded.output).toContain("Moved to background (bg_1) after 120s");
  expect(backgrounded.output).toContain("compiling...");
  const bgCheck = completeToolRecord(createToolRecord("a", { id: "t1", name: "task_output", arguments: { taskId: "bg_1" } }), {
    execution: "succeeded",
    content: JSON.stringify({ ok: true, data: { taskId: "bg_1", status: "completed", exitCode: 0, stdout: "all green" } }),
  });
  expect(bgCheck.status).toBe("succeeded");
  expect(bgCheck.output).toContain("bg_1: completed, exitCode=0");
  expect(bgCheck.output).toContain("all green");
  const bgStop = completeToolRecord(createToolRecord("a", { id: "t2", name: "task_stop", arguments: { taskId: "bg_1" } }), {
    execution: "succeeded",
    content: JSON.stringify({ ok: true, data: { taskId: "bg_1", status: "killed", alreadyExited: false } }),
  });
  expect(bgStop.status).toBe("succeeded");
  expect(bgStop.output).toContain("bg_1: stopped (killed)");
  const monStart = completeToolRecord(createToolRecord("a", { id: "t3", name: "monitor", arguments: { command: "tail -f app.log", description: "watch app errors" } }), {
    execution: "succeeded",
    content: JSON.stringify({ ok: true, data: { taskId: "bg_2", kind: "monitor", status: "monitoring", description: "watch app errors", timeoutMs: 300000, outputPath: "/tmp/bg_2.log" } }),
  });
  expect(monStart.status).toBe("succeeded");
  expect(monStart.target).toBe("watch app errors");
  expect(monStart.output).toContain("Monitoring (bg_2): watch app errors (deadline 300s)");
  expect(monStart.output).toContain("log: /tmp/bg_2.log");
  expect(completeToolRecord(command(), { execution: "outcome_unknown", content: "may have executed" }).status).toBe("outcome_unknown");
  expect(completeToolRecord(command(), { execution: "denied", content: "denied" }).status).toBe("denied");
  const custom = createToolRecord("a", { id: "c", name: "custom", arguments: {} });
  expect(completeToolRecord(custom, { execution: "succeeded", content: '{"ok":false}' }).status).toBe("succeeded");
});

test("large output keeps a bounded head and tail, strips terminal controls and preserves truncation facts", () => {
  const stdout = Array.from({ length: 100 }, (_, index) => `line ${index}`).join("\n");
  const tool = completeToolRecord(command(), { execution: "succeeded", content: JSON.stringify({ ok: true, data: { exitCode: 0, stdout: `\x1b[2J${stdout}`, truncated: true } }) });
  expect(tool.output?.split("\n")).toHaveLength(8);
  expect(tool.output).toContain("line 0");
  expect(tool.output).toContain("line 99");
  expect(tool.output).not.toContain("\x1b");
  expect(tool.omittedLines).toBe(93);
  expect(tool.truncated).toBe(true);
});

test("context reads display lookup failures and preserve paging versus incomplete-capture flags", () => {
  const tool = createToolRecord('assistant', { id: 'read', name: 'read_context', arguments: { reference: 'context://example' } });
  const failed = completeToolRecord(tool, { execution: 'succeeded', content: JSON.stringify({ ok: false, code: 'CONTEXT_NOT_FOUND' }) });
  expect(failed).toMatchObject({ status: 'failed', errorCode: 'CONTEXT_NOT_FOUND' });
  const page = completeToolRecord(tool, { execution: 'succeeded', content: JSON.stringify({ ok: true, data: {
    content: 'exact evidence', hasMore: true, complete: true,
  } }) });
  expect(page).toMatchObject({ status: 'succeeded', output: 'exact evidence', truncated: true, outputIncomplete: false });
  const incomplete = completeToolRecord(tool, { execution: 'succeeded', content: JSON.stringify({ ok: true, data: {
    content: 'partial capture', hasMore: false, complete: false,
  } }) });
  expect(incomplete).toMatchObject({ status: 'succeeded', truncated: false, outputIncomplete: true });
});

test("committed calls appear before approval; denial without a start and repeated updates do not duplicate records", () => {
  let state = applyChatEvent(initial(), { type: "assistant.start", id: "model" });
  const tool = command({ description: "运行相关测试" });
  state = applyChatEvent(state, { type: "assistant.commit", id: "model", text: "先检查测试。", tools: [tool] });
  const approval = { name: "run_command", assistantId: tool.assistantId, callId: tool.callId, preview: { type: "tool" as const } };
  state = { ...state, ...applyApproval(state, approval) };
  expect(state.messages[1]?.tool?.status).toBe("awaiting_approval");
  expect(state.messages[0]?.text).toBe("先检查测试。");
  state = { ...state, ...applyApproval(state, undefined) };
  const denied = completeToolRecord(tool, { execution: "denied", content: "Denied" });
  state = applyChatEvent(state, { type: "tool.end", tool: denied });
  state = applyChatEvent(state, { type: "tool.end", tool: denied });
  const before = state;
  state = applyChatEvent(state, { type: "tool.start", tool: { ...tool, status: "running" } });
  expect(state).toBe(before);
  expect(state.messages).toHaveLength(2);
  expect(state.messages[1]?.tool?.status).toBe("denied");
});

test("run settlement preserves results and distinguishes a never-started tool from an uncertain running command", () => {
  const done = completeToolRecord(command(), { execution: "succeeded", content: '{"ok":true,"data":{"exitCode":0}}' });
  const messages = [done, { ...command(), id: "queued" }, { ...command(), id: "running", status: "running" as const }]
    .map(tool => ({ id: tool.id, role: "tool" as const, text: tool.name, tool }));
  expect(settlePendingTools(messages).map(message => message.tool?.status)).toEqual(["succeeded", "not_executed", "outcome_unknown"]);
});

test("a model description is visible before execution and survives a failed command, follow-up generation and SQLite restore", async () => {
  const followup = controlledStream();
  const app = await fixture((_body, index) => index === 1 ? toolResponse("run_command", {
    command: "Write-Output 'description-result'; exit 7", description: "验证命令描述与失败状态",
  }) : followup.response);
  try {
    const run = app.chat.send("run test");
    await waitFor(() => Boolean(app.chat.state.approval));
    const pending = app.chat.state.messages.find(message => message.tool)?.tool;
    expect(pending?.status).toBe("awaiting_approval");
    expect(pending?.description).toBe("验证命令描述与失败状态");
    expect(pending?.output).toBeUndefined();
    expect(pending?.startedAt).toBeUndefined();
    expect(app.requests).toHaveLength(1);
    app.chat.answerApproval(true);
    await waitFor(() => app.requests.length === 2);
    const result = app.chat.state.messages.find(message => message.tool)?.tool;
    expect(result?.status).toBe("failed");
    expect(result?.exitCode).toBe(7);
    expect(result?.output).toContain("description-result");
    expect(app.chat.state.busy).toBe(true);
    expect(app.chat.state.phase).toBe("thinking");
    followup.text("检查结束，命令失败。");
    followup.end();
    await run;
    expect(app.chat.state.messages.find(message => message.tool)?.tool?.status).toBe("failed");
    const completed = app.chat.state.messages.at(-1)?.completion;
    await app.chat.close();
    const restored = await createApplication({ ...app.config, sessionId: app.chat.sessionId }, { provider: { fetch: async () => textResponse("restored") } });
    try {
      const saved = restored.state.messages.find(message => message.tool)?.tool;
      expect(saved?.id).toBe(result?.id);
      expect(saved?.description).toBe(result?.description);
      expect(saved?.descriptionSource).toBe("model");
      expect(saved?.exitCode).toBe(7);
      expect(saved?.status).toBe("failed");
      expect(saved?.output).toBe(result?.output);
      expect(saved?.startedAt).toBeUndefined();
      const completion = restored.state.messages.at(-1)?.completion;
      expect(completion).toEqual(completed);
      expect(completion?.durationMs).toBeGreaterThanOrEqual(0);
      expect(completion?.completedAt).toBeLessThanOrEqual(Date.now());
      expect(completion?.status).toBe("completed");
    } finally { await restored.close(); }
  } finally { await app.dispose(); }
});

test("edit_file tool records build multi-hunk diffs, track matchStrategy, and format structured failures", () => {
  const multi = createToolRecord("assistant", {
    id: "edit-multi",
    name: "edit_file",
    arguments: {
      path: "src/app.ts",
      edits: [
        { oldText: "import { a } from './a';", newText: "import { b } from './b';" },
        { oldText: "return a();\n}", newText: "const next = b();\nreturn next;\n}" },
      ],
    },
  });
  expect(multi.diff).toBeDefined();
  expect(multi.diff?.edits).toBe(2);
  expect(multi.diff?.added).toBe(3);
  expect(multi.diff?.removed).toBe(2);
  expect(multi.diff?.lines.some(line => line.kind === "context" && line.text === "…")).toBe(true);

  const succeeded = completeToolRecord(multi, {
    execution: "succeeded",
    content: JSON.stringify({
      ok: true,
      data: { path: "src/app.ts", changed: true, editsApplied: 2, replacements: 2, matchStrategy: "indent-flexible" },
    }),
  });
  expect(succeeded.status).toBe("succeeded");
  expect(succeeded.summaryCode).toBe("FILE_UPDATED");
  expect(succeeded.diff?.edits).toBe(2);
  expect(succeeded.diff?.matchStrategy).toBe("indent-flexible");

  const failedUnique = completeToolRecord(multi, {
    execution: "succeeded",
    content: JSON.stringify({
      ok: false,
      code: "TEXT_NOT_UNIQUE",
      detail: { editIndex: 1, editsTotal: 2, matchCount: 3, lineNumbers: [10, 24, 38], hint: "Include more surrounding lines." },
    }),
  });
  expect(failedUnique.status).toBe("failed");
  expect(failedUnique.errorCode).toBe("TEXT_NOT_UNIQUE");
  expect(failedUnique.output).toContain("Edit #2/2");
  expect(failedUnique.output).toContain("Matched 3 times (lines 10, 24, 38)");

  const failedNotFound = completeToolRecord(multi, {
    execution: "succeeded",
    content: JSON.stringify({
      ok: false,
      code: "TEXT_NOT_FOUND",
      detail: {
        nearestMatches: [{ startLine: 14, endLine: 16, score: 0.78, preview: "export function compute()" }],
        hint: "Re-read around line 14.",
      },
    }),
  });
  expect(failedNotFound.status).toBe("failed");
  expect(failedNotFound.output).toContain("Nearest lines 14-16 (78%): export function compute()");
  expect(failedNotFound.output).toContain("Re-read around line 14.");
});

test("readSkill tool records display readable skill content and filePath without false outputIncomplete", () => {
  const skillCall = createToolRecord("assistant", { id: "skill-1", name: "readSkill", arguments: { name: "ui-research" } });
  const completed = completeToolRecord(skillCall, {
    execution: "succeeded",
    content: JSON.stringify({
      ok: true,
      data: {
        name: "ui-research",
        filePath: "C:\\work\\alpha\\.agents\\skills\\ui-research\\SKILL.md",
        baseDir: "C:\\work\\alpha\\.agents\\skills\\ui-research",
        revision: "abc123",
        content: "# Researching UI\r\n\r\nLine 1\r\nLine 2\r\n",
      },
    }),
  });
  expect(completed.status).toBe("succeeded");
  expect(completed.path).toBe("C:\\work\\alpha\\.agents\\skills\\ui-research\\SKILL.md");
  expect(completed.output).toBe("# Researching UI\n\nLine 1\nLine 2");
  expect(completed.truncated).toBe(false);
  expect(completed.outputIncomplete).toBe(false);
  expect(completed.omittedLines).toBe(0);
});
