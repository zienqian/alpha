import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createApplication } from "../src/application";
import { controlledStream, fixture, textResponse, toolResponse, waitFor } from "./helpers";
import { join } from "node:path";

test("partial file generation updates activity without exposing content or writing early", async () => {
  const stream = controlledStream();
  const app = await fixture((_body, index) => index === 1 ? stream.response : textResponse("done"));
  try {
    await app.chat.setPermissionMode("full");
    const run = app.chat.send("create a file");
    await waitFor(() => app.requests.length === 1);
    expect(app.chat.state.modelActivity?.kind).toBe("waiting");
    stream.reasoning("private reasoning must not appear");
    await waitFor(() => app.chat.state.modelActivity?.kind === "reasoning");
    expect(JSON.stringify(app.chat.state)).not.toContain("private reasoning");
    stream.text("Preparing a file.");
    stream.toolDelta('{"path":"generated.txt","content":"', "edit_file");
    await waitFor(() => app.chat.state.modelActivity?.kind === "tool-input");
    const initial = app.chat.state.modelActivity;
    if (!initial) throw new Error("Missing model activity");
    expect(initial.toolName).toBe("edit_file");
    expect(app.chat.state.messages.some(message => message.tool)).toBe(false);
    expect(await Bun.file(join(app.config.workspaceRoot, "generated.txt")).exists()).toBe(false);
    await Bun.sleep(275);
    stream.toolDelta("你".repeat(1000));
    await waitFor(() => (app.chat.state.modelActivity?.bytes ?? 0) > 3000);
    expect(app.chat.state.modelActivity?.updatedAt).toBeGreaterThan(initial.updatedAt);
    expect(JSON.stringify(app.chat.state)).not.toContain("你你");
    stream.toolDelta('"}');
    stream.end("tool_calls");
    await run;
    expect(await Bun.file(join(app.config.workspaceRoot, "generated.txt")).text()).toBe("你".repeat(1000));
    expect(app.chat.state.modelActivity).toBeUndefined();
    expect(app.chat.state.lastRunStatus).toBe("completed");
  } finally { stream.end(); await app.dispose(); }
});

for (const ending of ["cancel", "fail", "steer"] as const) test(`${ending} clears partial tool activity without executing it`, async () => {
  const stream = controlledStream();
  const app = await fixture((_body, index) => index === 1 ? stream.response : textResponse("recovered"));
  try {
    const run = app.chat.send("create a file");
    await waitFor(() => app.requests.length === 1);
    stream.toolDelta('{"path":"never.txt","content":"', "edit_file");
    await waitFor(() => app.chat.state.modelActivity?.kind === "tool-input");
    if (ending === "cancel") app.chat.cancel();
    else if (ending === "fail") stream.fail();
    else expect(await app.chat.steer?.("change direction")).toBe(true);
    await run;
    expect(app.chat.state.modelActivity).toBeUndefined();
    expect(app.chat.state.messages.some(message => message.tool)).toBe(false);
    expect(await Bun.file(join(app.config.workspaceRoot, "never.txt")).exists()).toBe(false);
    if (ending !== "steer") await app.chat.send("continue");
    expect(app.chat.state.messages.at(-1)?.text).toBe("recovered");
  } finally { stream.end(); await app.dispose(); }
});

test("steering before the first text leaves no empty replies and saves a single continued turn", async () => {
  const stream = controlledStream();
  const app = await fixture((_body, index) => index === 1 ? stream.response : textResponse("guided result"));
  try {
    const running = app.chat.send("original");
    await waitFor(() => app.requests.length === 1 && Boolean(app.chat.canSteer));
    expect(await app.chat.steer?.("new direction")).toBe(true);
    await running;
    expect(app.chat.state.messages.map(message => message.text)).toEqual(["original", "new direction", "guided result"]);
    expect(app.chat.state.lastRunStatus).toBe("completed");
    expect(app.chat.state.error).toBeUndefined();
    await app.chat.close();
    const db = new Database(app.config.databasePath, { readonly: true });
    try {
      const row = db.query("SELECT body FROM sessions WHERE id = ?").get(app.chat.sessionId) as { body: string };
      const saved = JSON.parse(row.body);
      expect(saved.turns).toHaveLength(1);
      expect(saved.turns[0].messages.map((message: { content?: string; text?: string }) => message.content ?? message.text))
        .toEqual(["original", "new direction", "guided result"]);
    } finally { db.close(); }
  } finally { stream.end(); await app.dispose(); }
});

test("Provider → ADK → coding tools → streaming reply → SQLite; subsequent prompts retain context", async () => {
  const stream = controlledStream();
  const app = await fixture((_body, index) => index === 1
    ? toolResponse("read_file", { path: "hello.txt" })
    : index === 2 ? stream.response : textResponse("第二轮回复"));
  try {
    const running = app.chat.send("读取 hello.txt，再用 Markdown 回答。");
    await waitFor(() => app.requests.length === 2);
    expect(app.requests[0]?.tools.map(tool => tool.function.name).sort()).toEqual([
      "delegate_task", "edit_file", "readSkill", "read_file", "run_command", "search",
    ]);
    expect(JSON.stringify(app.requests[0])).toContain("Project fixture instruction");
    expect(JSON.stringify(app.requests[1])).toContain("hello-from-workspace");
    stream.text("# 回复\n\n第一段");
    await waitFor(() => app.chat.state.messages.some(message => message.text.includes("第一段")));
    expect(app.chat.state.busy).toBe(true);
    expect(app.chat.state.messages.at(-1)?.streaming).toBe(true);
    await app.chat.send("不应并发发送");
    expect(app.requests).toHaveLength(2);
    stream.text("\n\n- 列表\n\n```ts\nconst answer = 42;\n```\n");
    stream.end();
    await running;
    expect(app.chat.state.messages.at(-1)?.streaming).toBe(false);
    expect(app.chat.state.canSend).toBe(true);
    expect(app.chat.state.error).toBeUndefined();
    const completion = app.chat.state.messages.at(-1)?.completion;
    expect(completion?.status).toBe("completed");
    expect(app.chat.state.activeRunStartedAt).toBeUndefined();
    expect(app.chat.state.messages.some(message => message.role === "tool")).toBe(true);
    const nextRun = app.chat.send("继续");
    expect(app.chat.state.busy).toBe(true);
    expect(app.chat.state.messages.some(message => message.completion)).toBe(false);
    expect(app.chat.state.messages.filter(message => message.role === "tool")).toHaveLength(1);
    expect(app.chat.state.messages.find(message => message.tool)?.tool?.output).toContain("hello-from-workspace");
    expect(app.chat.state.messages.some(message => message.text.includes("const answer = 42"))).toBe(true);
    await nextRun;
    const completedTurns = app.chat.state.messages.filter(message => message.completion);
    expect(completedTurns).toHaveLength(1);
    expect(completedTurns[0]?.text).toBe("第二轮回复");
    expect(completedTurns[0]?.completion).not.toBe(completion);
    expect(JSON.stringify(app.requests[2])).toContain("const answer = 42");
    expect(JSON.stringify(app.requests[2])).toContain("hello-from-workspace");
    await app.chat.close();
    const db = new Database(app.config.databasePath, { readonly: true });
    try {
      const row = db.query("SELECT body FROM sessions WHERE id = ?").get(app.chat.sessionId) as { body: string };
      const saved = JSON.parse(row.body);
      expect(saved.pending).toBeNull();
      expect(saved.turns).toHaveLength(2);
      expect(saved.turns[0].run.status).toBe("completed");
      expect(saved.turns[1].run.text).toBe("第二轮回复");
    } finally { db.close(); }
    const restored = await createApplication({ ...app.config, sessionId: app.chat.sessionId }, { provider: { fetch: async () => textResponse("restored") } });
    try {
      expect(restored.state.messages.filter(message => message.role === "tool")).toHaveLength(1);
      expect(restored.state.messages.find(message => message.tool)?.tool?.output).toContain("hello-from-workspace");
      expect(restored.state.messages.filter(message => message.completion)).toHaveLength(1);
      expect(restored.state.messages.at(-1)?.completion).toEqual(completedTurns[0]?.completion);
      expect(restored.state.messages.some(message => message.text.includes("const answer = 42"))).toBe(true);
    } finally { await restored.close(); }
  } finally { await app.dispose(); }
});

test("a failed stream exposes retry progress and replaces its preview after automatic recovery", async () => {
  const stream = controlledStream();
  const app = await fixture((_body, index) => index === 1 ? stream.response : textResponse("恢复后的回复"));
  try {
    const running = app.chat.send("first");
    await waitFor(() => app.requests.length === 1);
    stream.text("暂存中的半句");
    await waitFor(() => app.chat.state.messages.at(-1)?.text === "暂存中的半句");
    stream.fail();
    await waitFor(() => Boolean(app.chat.state.modelActivity?.retry));
    expect(app.chat.state.busy).toBe(true);
    expect(app.chat.state.modelActivity?.retry?.attempt).toBe(1);
    expect(app.chat.state.modelActivity?.retry?.maxAttempts).toBe(5);
    expect(app.chat.state.messages.some(message => message.text === "暂存中的半句")).toBe(false);
    await running;
    expect(app.requests).toHaveLength(2);
    expect(app.chat.state.lastRunStatus).toBe("completed");
    expect(app.chat.state.modelActivity).toBeUndefined();
    expect(app.chat.state.messages.filter(message => message.text === "恢复后的回复")).toHaveLength(1);
    expect(app.chat.state.messages.some(message => message.note === "Incomplete preview")).toBe(false);
    expect(JSON.stringify(app.chat.state)).not.toContain("private upstream");
    expect(app.chat.state.error).toBeUndefined();
  } finally { await app.dispose(); }
});

test("cancelling a response stops streaming and allows another prompt", async () => {
  const stream = controlledStream();
  const app = await fixture((_body, index) => index === 1 ? stream.response : textResponse("继续成功"));
  try {
    await app.chat.send("  ");
    expect(app.requests).toHaveLength(0);
    const running = app.chat.send("cancel this");
    await waitFor(() => app.requests.length === 1);
    stream.text("还在生成");
    await waitFor(() => app.chat.state.messages.at(-1)?.text === "还在生成");
    app.chat.cancel();
    await running;
    expect(app.chat.state.status).toBe("Stopped");
    expect(app.chat.state.busy).toBe(false);
    expect(app.chat.state.messages.at(-1)?.streaming).toBe(false);
    await app.chat.send("continue");
    expect(app.chat.state.messages.at(-1)?.text).toBe("继续成功");
  } finally { await app.dispose(); }
});

test("commands require a one-shot decision; denial, approval, and closing a pending approval settle", async () => {
  const app = await fixture((_body, index) => index % 2 === 1
    ? toolResponse("run_command", { command: "echo alphacode-approved" })
    : textResponse("命令已处理"));
  try {
    const denied = app.chat.send("command one");
    await waitFor(() => Boolean(app.chat.state.approval));
    expect(app.chat.state.approval?.preview.type).toBe("command");
    expect(app.requests).toHaveLength(1);
    app.chat.answerApproval(false);
    await denied;
    expect(app.chat.state.messages.find(message => message.role === "tool")?.note).toBe("denied");
    const allowed = app.chat.send("command two");
    await waitFor(() => Boolean(app.chat.state.approval));
    app.chat.answerApproval(true);
    await allowed;
    expect(JSON.stringify(app.requests[3])).toContain("alphacode-approved");
    const pending = app.chat.send("command three");
    await waitFor(() => Boolean(app.chat.state.approval));
    await app.chat.close();
    await pending;
    expect(app.chat.state.approval).toBeUndefined();
    expect(app.requests).toHaveLength(5);
  } finally { await app.dispose(); }
});

test("an incomplete model result remains labelled with specific diagnostics after a later successful turn", async () => {
  const truncatedResponse = (chunk: string) => {
    const stream = controlledStream();
    stream.text(chunk);
    stream.end("length");
    return stream.response;
  };
  const app = await fixture((_body, index) => {
    if (index === 1) return truncatedResponse("达到输出上限");
    if (index === 2) return truncatedResponse("·续1");
    if (index === 3) return truncatedResponse("·续2");
    return textResponse("继续完成");
  });
  try {
    await app.chat.send("first");
    expect(app.chat.state.status).toBe("Response incomplete");
    expect(app.chat.state.notice?.code).toBe("RESPONSE_TRUNCATED_LENGTH");
    await app.chat.send("continue");
    const truncated = app.chat.state.messages.find(message => message.text === "达到输出上限·续1·续2");
    expect(truncated?.noteCode).toBe("RESPONSE_TRUNCATED_LENGTH");
    expect(truncated?.note).toContain("output token limit");
  } finally { await app.dispose(); }
});

test("single-hit output length truncation auto-continues seamlessly within the same turn", async () => {
  const first = controlledStream();
  first.text("第一段，");
  first.end("length");
  const app = await fixture((_body, index) => index === 1 ? first.response : textResponse("第二段完成。"));
  try {
    await app.chat.send("write long reply");
    expect(app.chat.state.status).toBe("Ready");
    expect(app.chat.state.notice).toBeUndefined();
    expect(app.chat.state.messages.findLast(message => message.role === "assistant")?.text).toBe("第一段，第二段完成。");
  } finally { await app.dispose(); }
});

test("a failed SQLite save blocks sending; shutdown retries only persistence", async () => {
  const stream = controlledStream();
  const app = await fixture(() => stream.response);
  const lock = new Database(app.config.databasePath);
  try {
    const running = app.chat.send("save this");
    await waitFor(() => app.requests.length === 1);
    lock.exec("BEGIN IMMEDIATE");
    stream.text("需要保存的结果");
    stream.end();
    await running;
    expect(app.chat.state.error).toContain("Session not saved");
    expect(app.chat.state.canSend).toBe(false);
    await app.chat.send("must not run");
    expect(app.requests).toHaveLength(1);
    lock.exec("ROLLBACK");
    await app.chat.close();
    const row = lock.query("SELECT body FROM sessions WHERE id = ?").get(app.chat.sessionId) as { body: string };
    const saved = JSON.parse(row.body);
    expect(saved.pending).toBeNull();
    expect(saved.turns[0].run.text).toBe("需要保存的结果");
    expect(app.requests).toHaveLength(1);
  } finally {
    if (lock.inTransaction) lock.exec("ROLLBACK");
    lock.close();
    await app.dispose();
  }
});

test("a rejected tool argument is fed back to the model instead of ending the turn", async () => {
  const app = await fixture((_body, index) => index === 1
    ? toolResponse("search", { pattern: "Settings", glob: "**/*.ts" })
    : index === 2 ? toolResponse("search", { query: "Settings", glob: "**/*.ts" }) : textResponse("recovered"));
  try {
    await app.chat.setPermissionMode("full");
    await app.chat.send("找出设置页");
    expect(app.chat.state.lastRunStatus).toBe("completed");
    expect(app.chat.state.error).toBeUndefined();
    expect(app.chat.state.notice).toBeUndefined();
    const state = JSON.stringify(app.chat.state.messages);
    expect(state).toContain("unknown argument");
    expect(state).toContain("pattern");    expect(app.requests[1] && JSON.stringify(app.requests[1])).toContain("unknown argument");
  } finally { await app.dispose(); }
});
