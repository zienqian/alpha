import { act, fireEvent, render, screen, within } from "./render";
import { describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { AppProviders } from "@/components/providers";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionContent } from "@/features/sessions/session-content";
import { SessionWorkspaceProvider, useSharedWorkspace } from "@/features/sessions/workspace-state";
import type { Session, SessionMessage } from "@/features/sessions/types";

const user: SessionMessage = { id: "user", role: "user", content: "检查构建" };
const tool = (status: string): SessionMessage => ({
  id: "build", role: "tool", content: "run_command",
  tool: { name: "run_command", description: "构建项目", status, command: "bun run build", output: "构建输出" },
});
const session = (...messages: SessionMessage[]): Session => ({ id: "session", title: "测试", description: "", messages });

const progress = () => within(screen.getByRole("list", { name: "会话消息" }));

describe("reply activity", () => {
  it("shows file input progress after prose, reports silence and clears stale progress on transitions", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const activity = { id: "model", kind: "tool-input" as const, toolName: "create_file", bytes: 49152,
      startedAt: Date.now(), updatedAt: Date.now() };
    const conversation = session(user, { id: "reply", role: "assistant", content: "准备写文件。", streaming: true });
    const view = render(<SessionContent session={conversation} busy phase="thinking" modelActivity={activity} />, { wrapper: TooltipProvider });
    try {
      expect(progress().getByRole("status").textContent).toBe("正在生成文件内容");
      expect(screen.getByText(/已接收 48 KB/)).toBeTruthy();
      act(() => vi.advanceTimersByTime(31000));
      expect(screen.getByText(/模型已 31 秒没有新输出/)).toBeTruthy();
      expect(progress().getAllByRole("status")).toHaveLength(1);
      view.rerender(<SessionContent session={conversation} busy phase="thinking" modelActivity={{ ...activity, bytes: 65536, updatedAt: Date.now() }} />);
      expect(screen.queryByText(/没有新输出/)).toBeNull();
      expect(screen.getByText(/已接收 64 KB/)).toBeTruthy();
      view.rerender(<SessionContent session={conversation} busy phase="thinking" modelActivity={{ ...activity, kind: "reasoning", toolName: undefined }} />);
      expect(progress().getByRole("status").textContent).toBe("正在思考");
      expect(screen.queryByText(/KB/)).toBeNull();
      view.rerender(<SessionContent session={conversation} busy phase="thinking" modelActivity={{ ...activity, id: "next-model", kind: "waiting", bytes: 0, startedAt: Date.now(), updatedAt: Date.now() }} />);
      expect(progress().getByRole("status").textContent).toBe("等待模型响应");
      expect(screen.queryByText(/没有新输出/)).toBeNull();
      for (const props of [{ phase: "stopping" }, { phase: "saving" }, { connected: false }]) {
        view.rerender(<SessionContent session={conversation} busy modelActivity={activity} {...props} />);
        expect(screen.queryByText(/KB|没有新输出/)).toBeNull();
      }
      view.rerender(<SessionContent session={conversation} busy={false} modelActivity={activity} />);
      expect(progress().queryByRole("status")).toBeNull();
    } finally { view.unmount(); vi.useRealTimers(); }
  });

  it("uses generic tool-input progress without exposing raw tool names or arguments", () => {
    render(<SessionContent session={session(user)} busy phase="thinking" modelActivity={{
      id: "model", kind: "tool-input", toolName: "<custom>".repeat(20), bytes: 1024,
      startedAt: Date.now(), updatedAt: Date.now(),
    }} />, { wrapper: TooltipProvider });
    const status = progress().getByRole("status");
    expect(status.textContent).toBe("正在生成工具输入");
    expect(status.querySelector('[data-swap-key="generatingTool"][data-visible="true"] [data-slot="animated-tool-icon"]')?.getAttribute("data-active")).toBe("true");
    expect(screen.getByText(/已接收 1 KB/)).toBeTruthy();
    expect(screen.queryByText(/<custom>/)).toBeNull();
  });

  it("only offers copying on the last non-empty assistant block of each completed turn", () => {
    render(<SessionContent session={session(
      user,
      { id: "plan", role: "assistant", content: "先检查项目配置。" },
      tool("succeeded"),
      { id: "answer", role: "assistant", content: "配置检查完成。" },
      { id: "next-user", role: "user", content: "继续检查构建" },
      { id: "next-plan", role: "assistant", content: "接下来运行构建。" },
      { ...tool("succeeded"), id: "next-tool" },
      { id: "next-answer", role: "assistant", content: "构建通过。" },
      { id: "empty", role: "assistant", content: " \n " },
    )} />, { wrapper: TooltipProvider });
    const replies = screen.getAllByRole("article", { name: "AlphaCode 的回复" });
    expect(replies.filter(reply => within(reply).queryByRole("button", { name: "复制回复" }))
      .map(reply => reply.textContent)).toEqual(["配置检查完成。", "构建通过。"]);
    expect(screen.getAllByRole("button", { name: "复制你的消息" })).toHaveLength(2);
    const traces=screen.getAllByRole('button',{name:'执行记录'});
    expect(traces).toHaveLength(2);
    for(const action of traces)expect(within(action.closest('[data-slot="message-footer"]') as HTMLElement).getByRole('button',{name:'复制回复'})).toBeTruthy();
  });

  it("keeps intermediate blocks without copy actions while tools or final prose are running", () => {
    const previous = { id: "previous", role: "assistant", content: "上一轮已完成。" } as const;
    const plan = { id: "plan", role: "assistant", content: "先运行构建。" } as const;
    const final = { id: "final", role: "assistant", content: "构建通过。", streaming: true } as const;
    const view = render(<SessionContent session={session(previous, user, plan, tool("running"))} busy phase="running" />, { wrapper: TooltipProvider });
    expect(screen.getAllByRole("button", { name: "复制回复" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "复制回复" }).closest("article")?.textContent).toBe("上一轮已完成。");
    view.rerender(<SessionContent session={session(previous, user, plan, tool("succeeded"), final)} busy phase="thinking" />);
    expect(screen.getAllByRole("button", { name: "复制回复" })).toHaveLength(1);
    view.rerender(<SessionContent session={session(previous, user, plan, tool("succeeded"), final)} phase="idle" />);
    expect(screen.getAllByRole("button", { name: "复制回复" }).map(button => button.closest("article")?.textContent))
      .toEqual(["上一轮已完成。", "构建通过。"]);
  });

  it("keeps one trailing indicator through first-token, streaming, saving and stopping transitions", () => {
    const view = render(<SessionContent session={session(user)} busy phase="thinking" />, { wrapper: TooltipProvider });
    const status = progress().getByRole("status");
    const expectTrailingStatus = (label: string) => {
      expect(progress().getAllByRole("status")).toHaveLength(1);
      expect(progress().getByRole("status")).toBe(status);
      expect(status.textContent).toBe(label);
      const items = within(screen.getByRole("list", { name: "会话消息" })).getAllByRole("listitem");
      expect(items.at(-1)?.contains(status)).toBe(true);
      expect(status.closest("article")).toBeNull();
    };
    expectTrailingStatus("正在思考");
    expect(status.querySelector('[data-swap-key="thinking"][data-visible="true"] [data-slot="animated-tool-icon"]')?.getAttribute("data-active")).toBe("true");
    expect(screen.queryByRole("button", { name: "复制回复" })).toBeNull();

    const reply: SessionMessage = { id: "reply", role: "assistant", content: "构建结果", streaming: true };
    view.rerender(<SessionContent session={session(user, { ...reply, content: " \n " })} busy phase="thinking" />);
    expectTrailingStatus("正在思考");
    expect(screen.queryByRole("article", { name: "AlphaCode 的回复" })).toBeNull();

    view.rerender(<SessionContent session={session(user, reply)} busy phase="thinking" />);
    expectTrailingStatus("正在回复");
    expect(status.querySelector('[data-swap-key="replying"][data-visible="true"] [data-slot="animated-tool-icon"]')?.getAttribute("data-active")).toBe("true");
    const article = screen.getByRole("article", { name: "AlphaCode 的回复" });
    expect(article.textContent).toBe("构建结果");
    expect(within(article).queryByRole("button", { name: "复制回复" })).toBeNull();

    view.rerender(<SessionContent session={session(user, { ...reply, content: "构建结果：全部通过。", note: "正在记录结果" })} busy phase="thinking" />);
    expectTrailingStatus("正在回复");
    expect(screen.getByText("正在记录结果").compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    view.rerender(<SessionContent session={session(user, { ...reply, streaming: false })} busy phase="saving" />);
    expectTrailingStatus("正在保存会话");
    view.rerender(<SessionContent session={session(user, reply)} busy connected={false} phase="thinking" />);
    expectTrailingStatus("等待重新连接");
    view.rerender(<SessionContent session={session(user, reply)} busy phase="stopping" />);
    expectTrailingStatus("正在停止");
    // A cached streaming flag must not resurrect an indicator after the run ends.
    view.rerender(<SessionContent session={session(user, reply)} busy={false} phase="idle" />);
    expect(progress().queryByRole("status")).toBeNull();
    expect(screen.getByText("构建结果")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制回复" })).toBeTruthy();
    view.rerender(<SessionContent session={session(user, { ...reply, content: "" })} phase="idle" />);
    expect(screen.queryByRole("article", { name: "AlphaCode 的回复" })).toBeNull();
  });

  it("folds all intermediate prose and tool calls into one quiet duration trigger with hover timestamp and only the final answer exposed", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 19, 30, 0));
    try {
      const todayAt1913 = new Date(2026, 11, 18, 19, 13, 0).getTime();
      const yesterdayAt0905 = new Date(2026, 11, 17, 9, 5, 0).getTime();
      render(<SessionContent session={session(
        user,
        { id: "step-1", role: "assistant", content: "先看一下 git 提交记录。" },
        { id: "t1", role: "tool", content: "run_command", tool: { name: "run_command", description: "查看提交记录", status: "failed", command: "git log -n 5", output: "err" } },
        { id: "step-2", role: "assistant", content: "再读取一下变更日志。" },
        { id: "t2", role: "tool", content: "read_file", tool: { name: "read_file", description: "读取 CHANGELOG.md", path: "CHANGELOG.md", status: "succeeded", output: "v1.0" } },
        { id: "final", role: "assistant", content: "这是最终的功能总结。", turnDurationMs: (14 * 60 + 6) * 1000, turnCompletedAt: todayAt1913 },
        { id: "u2", role: "user", content: "昨天的记录" },
        { id: "t3", role: "tool", content: "read_file", tool: { name: "read_file", description: "读取旧日志", status: "succeeded" } },
        { id: "final-2", role: "assistant", content: "昨天的总结。", turnDurationMs: 12_000, turnCompletedAt: yesterdayAt0905 },
      )} />, { wrapper: TooltipProvider });

      // Only user messages, collapsed process items, and final answers are exposed.
      const articles = within(screen.getByRole("list", { name: "会话消息" })).getAllByRole("article");
      expect(articles.map(article => article.getAttribute("aria-label"))).toEqual([
        "你的消息", "工具活动", "AlphaCode 的回复",
        "你的消息", "工具活动", "AlphaCode 的回复",
      ]);

      // Collapsed trigger shows natural worked duration + hover-only timestamp + bottom hairline, never failure counts.
      const trigger = screen.getByRole("button", { name: /工作了 14 分 6 秒/ });
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(trigger.getAttribute("data-divider")).toBe("true");
      expect(trigger.closest('[data-slot="trace"]')?.getAttribute("data-surface")).toBe("inline");
      expect(trigger.querySelector('[data-slot="trace-icon"]')).toBeNull();
      expect(trigger.textContent).not.toContain("已失败");
      const todayTime = trigger.querySelector("time");
      expect(todayTime?.textContent).toBe("19:13");
      expect(todayTime?.className).toContain("opacity-0");
      expect(todayTime?.className).toContain("group-hover/trace-collapsible-trigger:opacity-100");

      // Non-today timestamp includes year, month, day, hour and minute.
      const olderTrigger = screen.getByRole("button", { name: /工作了 12 秒/ });
      const olderTime = olderTrigger.querySelector("time");
      expect(olderTime?.textContent).toMatch(/2026.*12.*17.*09:05/);

      // Intermediate prose is hidden until expanded; final answers are directly visible with copy buttons.
      expect(screen.queryByText("先看一下 git 提交记录。")).toBeNull();
      expect(screen.queryByText("再读取一下变更日志。")).toBeNull();
      expect(screen.getByText("这是最终的功能总结。")).toBeTruthy();
      expect(screen.getAllByRole("button", { name: "复制回复" })).toHaveLength(2);

      // Expanding shows intermediate prose and tool records in order, without any copy buttons on intermediate text.
      fireEvent.click(trigger);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByText("先看一下 git 提交记录。")).toBeTruthy();
      expect(screen.getByText("查看提交记录")).toBeTruthy();
      expect(screen.getByText("再读取一下变更日志。")).toBeTruthy();
      expect(screen.getByText("读取 CHANGELOG.md")).toBeTruthy();
      expect(screen.getAllByRole("button", { name: "复制回复" })).toHaveLength(2);
      expect(screen.getAllByRole("button", { name: "执行记录" })).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes feedback below tools and the next reply without empty assistant placeholders", () => {
    const plan: SessionMessage = { id: "plan", role: "assistant", content: "先检查构建。", streaming: true };
    const reply: SessionMessage = { id: "reply", role: "assistant", content: "", streaming: true };
    const view = render(<SessionContent session={session(user, plan)} busy phase="thinking" />, { wrapper: TooltipProvider });
    view.rerender(<SessionContent session={session(user, { ...plan, streaming: false }, tool("running"))} busy phase="running" />);
    expect(progress().queryByRole("status")).toBeNull();
    view.rerender(<SessionContent session={session(user, plan, tool("succeeded"), reply)} busy phase="thinking" />);
    const status = progress().getByRole("status");
    expect(status.textContent).toBe("正在思考");
    expect(screen.queryByRole("article", { name: "AlphaCode 的回复" })).toBeNull();
    expect(screen.getByRole("article", { name: "工具活动" }).compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    view.rerender(<SessionContent session={session(user, plan, tool("succeeded"), { ...reply, content: "构建通过。" })} busy phase="thinking" />);
    expect(progress().getAllByRole("status")).toHaveLength(1);
    expect(progress().getByRole("status")).toBe(status);
    expect(status.textContent).toBe("正在回复");
    expect(screen.getAllByRole("article", { name: "AlphaCode 的回复" })).toHaveLength(1);
    expect(screen.getByText("构建通过。").compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(status.closest("article")).toBeNull();
  });

  it("defaults live tool steps to collapsed and preserves manual expansion when the reply starts", () => {
    const view = render(<SessionContent session={session(user, tool("running"))} busy phase="running" />, { wrapper: TooltipProvider });
    const trigger = screen.getByRole("button", { name: /执行 1 条命令/ });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("构建项目")).toBeNull();
    expect(screen.queryByText("正在思考")).toBeNull();
    view.rerender(<SessionContent session={session(user, tool("succeeded"))} busy phase="thinking" />);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    view.rerender(<SessionContent session={session(user, tool("running"))} busy phase="running" />);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    fireEvent.click(screen.getByText("构建项目"));
    expect(screen.getByText("bun run build")).toBeTruthy();
    expect(screen.getByText("构建输出").closest("details")?.open).toBe(true);
    view.rerender(<SessionContent session={session(user, tool("succeeded"), { id: "reply", role: "assistant", content: "构建通过", streaming: true })} busy phase="thinking" />);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("构建输出").closest("details")?.open).toBe(true);
    expect(progress().getByRole("status").textContent).toBe("正在回复");
  });

  it("respects manual collapse across live snapshots and distinguishes approval from an executing tool inline", () => {
    const view = render(<SessionContent session={session(user, tool("awaiting_approval"))} busy phase="running" />, { wrapper: TooltipProvider });
    const trigger = screen.getByRole("button", { name: /执行 1 条命令/ });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.closest('[data-slot="trace"]')?.getAttribute("data-surface")).toBe("inline");
    expect(trigger.querySelector('[data-status="warning"]')).toBeTruthy();
    expect(trigger.textContent).toContain("1 项待审批");
    expect(screen.queryByText("正在思考")).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByText("等待审批")).toBeTruthy();
    fireEvent.click(trigger);
    view.rerender(<SessionContent session={session(user, tool("running"))} busy phase="running" />);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.closest('[data-slot="trace"]')?.getAttribute("data-surface")).toBe("inline");
    expect(trigger.textContent).toContain("1 项执行中");
    view.rerender(<SessionContent session={session(user, tool("failed"))} phase="idle" />);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.textContent).not.toContain("已失败");
  });

  it("shows a disconnected state instead of continuing the live thinking animation", () => {
    const view = render(<SessionContent session={session(user)} busy connected={false} phase="thinking" />, { wrapper: TooltipProvider });
    const status = progress().getByRole("status");
    expect(status.textContent).toBe("等待重新连接");
    expect(status.querySelector('[data-status="running"]')).toBeNull();
    expect(status.querySelector('[data-swap-key="paused"][data-visible="true"] [data-slot="morphing-spinner"]')?.getAttribute("data-active")).toBe("false");
    view.rerender(<SessionContent session={session(user)} busy phase="thinking" />);
    expect(progress().getByRole("status").textContent).toBe("正在思考");
  });

  it("follows the running tool semantic icon while active and settles to a clean iconless trigger while marking failed steps inside", () => {
    const view = render(<SessionContent session={session(user, tool("running"))} busy phase="running" />, { wrapper: TooltipProvider });
    const trigger = screen.getByRole("button", { name: /执行 1 条命令/ });
    expect(trigger.querySelector('[data-swap-key="tool:run_command"][data-visible="true"] [data-tool-icon="run_command"]')?.getAttribute("data-active")).toBe("true");

    fireEvent.click(trigger);
    const toolRow = screen.getByText("构建项目").closest("summary");
    expect(toolRow?.querySelector('[data-swap-key="tool"][data-visible="true"] [data-tool-icon="run_command"]')?.getAttribute("data-active")).toBe("true");

    view.rerender(<SessionContent session={session(user, tool("succeeded"))} busy={false} phase="idle" />);
    expect(trigger.querySelector('[data-slot="trace-icon"]')).toBeNull();
    expect(toolRow?.querySelector('[data-swap-key="tool"][data-visible="true"] [data-tool-icon="run_command"]')?.getAttribute("data-active")).toBe("false");

    view.rerender(<SessionContent session={session(user, tool("failed"))} busy={false} phase="idle" />);
    expect(trigger.querySelector('[data-status="error"]')).toBeNull();
    expect(trigger.textContent).not.toContain("已失败");
    expect(toolRow?.querySelector('[data-swap-key="error"][data-visible="true"] [data-variant="error"]')).toBeTruthy();
  });

  it("maps agent-browser commands to the animated browser Globe icon while running and on ToolMessage", () => {
    const browserTool = (status: string): SessionMessage => ({
      id: "browse",
      role: "tool",
      content: "run_command",
      tool: {
        name: "run_command",
        description: "打开页面",
        status,
        command: "agent-browser open http://localhost:3000",
        output: "Opened",
      },
    });
    const view = render(<SessionContent session={session(user, browserTool("running"))} busy phase="running" />, { wrapper: TooltipProvider });
    const trigger = screen.getByRole("button", { name: /浏览器操作 1 步 · localhost:3000/ });
    expect(trigger.querySelector('[data-swap-key="tool:browser"][data-visible="true"] [data-tool-icon="browser"]')?.getAttribute("data-active")).toBe("true");

    fireEvent.click(trigger);
    const toolRow = screen.getByText("打开页面").closest("summary");
    expect(toolRow?.querySelector('[data-swap-key="tool"][data-visible="true"] [data-tool-icon="browser"]')?.getAttribute("data-active")).toBe("true");

    view.rerender(<SessionContent session={session(user, browserTool("succeeded"))} busy={false} phase="idle" />);
    expect(trigger.querySelector('[data-slot="trace-icon"]')).toBeNull();
    expect(toolRow?.querySelector('[data-swap-key="tool"][data-visible="true"] [data-tool-icon="browser"]')?.getAttribute("data-active")).toBe("false");
  });

  it("shows approval shield for awaiting_approval tools and maps MCP/read_context tools semantically", () => {
    const mcpTool: SessionMessage = {
      id: "mcp-1",
      role: "tool",
      content: "mcp__github__list_issues",
      tool: {
        name: "mcp__github__list_issues",
        description: "MCP (github): list_issues",
        status: "running",
      },
    };
    const view = render(<SessionContent session={session(user, mcpTool)} busy phase="running" />, { wrapper: TooltipProvider });
    const trigger = screen.getByRole("button", { name: /调用 1 次 MCP/ });
    expect(trigger.querySelector('[data-swap-key="tool:mcp"][data-visible="true"] [data-tool-icon="mcp"]')?.getAttribute("data-active")).toBe("true");

    view.rerender(<SessionContent session={session(user, tool("awaiting_approval"))} busy phase="running" />);
    const approvalTrigger = screen.getByRole("button", { name: /执行 1 条命令/ });
    expect(approvalTrigger.querySelector('[data-swap-key="approval"][data-visible="true"] [data-variant="approval"]')).toBeTruthy();
    expect(approvalTrigger.querySelector('[data-status="running"]')).toBeNull();
  });

  it("keeps both passive reads and file edits on a quiet inline surface without card chrome or collapsed file chips", () => {
    const passiveMessages: SessionMessage[] = [
      user,
      { id: "r1", role: "tool", content: "read_file", tool: { name: "read_file", description: "读取 prompt-input.tsx", path: "src/prompt-input.tsx", status: "succeeded" } },
      { id: "s1", role: "tool", content: "search", tool: { name: "search", description: "搜索 PromptInput", status: "succeeded" } },
    ];
    const view = render(<SessionContent session={session(...passiveMessages)} />, { wrapper: TooltipProvider });
    const passiveTrigger = screen.getByRole("button", { name: "查看 1 个文件 · 搜索 1 次" });
    expect(passiveTrigger.closest('[data-slot="trace"]')?.getAttribute("data-surface")).toBe("inline");

    const editMessages: SessionMessage[] = [
      user,
      {
        id: "e1",
        role: "tool",
        content: "edit_file",
        tool: {
          name: "edit_file",
          description: "编辑 prompt-input.tsx",
          path: "apps/alphacode-web/src/components/ai-elements/prompt-input.tsx",
          status: "succeeded",
          diff: { added: 24, removed: 8, lines: [{ kind: "add", text: "+const rail = true;" }] },
        },
      },
      tool("succeeded"),
    ];
    view.rerender(<SessionContent session={session(...editMessages)} />);
    const editTrigger = screen.getByRole("button", { name: "修改 1 个文件 · 执行 1 条命令" });
    expect(editTrigger.closest('[data-slot="trace"]')?.getAttribute("data-surface")).toBe("inline");
    expect(screen.queryByText("prompt-input.tsx")).toBeNull();
    fireEvent.click(editTrigger);
    expect(screen.getByText("编辑 prompt-input.tsx")).toBeTruthy();
    expect(screen.getByText("+24")).toBeTruthy();
    expect(screen.getByText("-8")).toBeTruthy();
  });

  it("keeps previous tool steps in their original place when the next reply streams", () => {
    const previous = [user, tool("succeeded"), { id: "answer", role: "assistant", content: "上一轮已完成。" } as const];
    const view = render(<SessionContent session={session(...previous)} />, { wrapper: TooltipProvider });
    const trigger = screen.getByRole("button", { name: /执行 1 条命令/ });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByText("构建项目"));
    view.rerender(<SessionContent session={session(...previous,
      { id: "next", role: "user", content: "继续检查" },
      { id: "reply", role: "assistant", content: "继续回复", streaming: true },
    )} busy phase="thinking" />);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("构建输出").closest("details")?.open).toBe(true);
    const articles = within(screen.getByRole("list", { name: "会话消息" })).getAllByRole("article");
    expect(articles.map(article => article.getAttribute("aria-label"))).toEqual([
      "你的消息", "工具活动", "AlphaCode 的回复", "你的消息", "AlphaCode 的回复",
    ]);
  });

  it("opens the Diff sidebar from an expanded edit_file step inside TurnProcess", () => {
    function DiffProbe() {
      const shared = useSharedWorkspace();
      return (
        <output data-testid="diff-probe">
          {JSON.stringify({
            diffOpen: shared.diffSheetOpen,
            browserOpen: shared.browserSheetOpen,
            selectedPath: shared.diffSelectedPath,
          })}
        </output>
      );
    }

    const editMessages: SessionMessage[] = [
      user,
      {
        id: "e1",
        role: "tool",
        content: "edit_file",
        tool: {
          name: "edit_file",
          description: "编辑 app.tsx",
          path: "/repo/alpha/src/app.tsx",
          status: "succeeded",
          diff: { added: 4, removed: 1, lines: [{ kind: "add", text: "+const ok = true;" }] },
        },
      },
    ];

    render(
      <MemoryRouter>
        <AppProviders>
          <SessionWorkspaceProvider>
            <TooltipProvider>
              <SessionContent session={session(...editMessages)} />
              <DiffProbe />
            </TooltipProvider>
          </SessionWorkspaceProvider>
        </AppProviders>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: /修改 1 个文件/ }));
    fireEvent.click(screen.getByText("编辑 app.tsx"));
    fireEvent.click(screen.getByRole("button", { name: "查看变更" }));

    const state = JSON.parse(screen.getByTestId("diff-probe").textContent ?? "{}") as {
      diffOpen: boolean;
      browserOpen: boolean;
      selectedPath: string | null;
    };
    expect(state).toEqual({
      diffOpen: true,
      browserOpen: false,
      selectedPath: "/repo/alpha/src/app.tsx",
    });
  });

  it("renders turn errors inline below the failed turn and drops empty incomplete-preview placeholders", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 19, 44, 0));
    try {
      const failedAt = new Date(2026, 11, 18, 19, 44, 0).getTime();
      render(
        <SessionContent
          session={session(
            user,
            { id: "a1", role: "assistant", content: "第一轮回复。" },
            { id: "u2", role: "user", content: "没事", turnCompletedAt: failedAt },
            { id: "ghost", role: "assistant", content: "", note: "Incomplete preview", noteCode: "INCOMPLETE_PREVIEW" },
          )}
          error="MODEL_FAILED"
          notice={{ code: "MODEL_FAILED" }}
        />,
        { wrapper: TooltipProvider },
      );

      // Empty incomplete-preview ghost text is dropped.
      expect(screen.queryByText(/^(不完整预览|回复已中断|Incomplete preview)$/)).toBeNull();

      // Error renders inline as the last listitem inside the conversation list.
      const list = screen.getByRole("list", { name: "会话消息" });
      const items = within(list).getAllByRole("listitem");
      const alert = within(list).getByRole("alert");
      expect(items.at(-1)?.contains(alert)).toBe(true);
      expect(alert.textContent).toContain("模型请求失败");
      expect(alert.textContent).toContain("模型服务返回异常");
      expect(alert.querySelector("time")?.textContent).toBe("19:44");
      expect(alert.querySelector("time")?.className).toContain("opacity-0");
    } finally {
      vi.useRealTimers();
    }
  });
});
