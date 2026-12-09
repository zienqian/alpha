import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor } from "./render";
import { ContextUsageIndicator } from "@/features/sessions/context-usage";
import type { ContextUsage } from "@/features/sessions/api";

const usage: ContextUsage = { modelId: "codex/gpt-6.1-sol", contextWindow: 500_000, windowSource: "codex",
  tokens: { system: 1500, tools: 7600, messages: 3400, total: 12500 } };

describe("context usage indicator", () => {
  it("shows summary tokens, the output reservation and active compaction", () => {
    render(<ContextUsageIndicator usage={{ ...usage, inputBudget: 466808, maxOutputTokens: 8192,
      tokens: { system: 1500, tools: 7600, summary: 1000, messages: 2400, total: 12500 }, compaction: { status: 'start' } }} />);
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('会话摘要')).toBeTruthy();
    expect(screen.getByText('~1K')).toBeTruthy();
    expect(screen.getByText('正在压缩较早的上下文…')).toBeTruthy();
    expect(screen.getByText('输入预算：466.8K · 输出预留：8.2K')).toBeTruthy();
  });
  it("opens the breakdown and closes with Escape without losing keyboard focus", async () => {
    render(<ContextUsageIndicator usage={usage} />);
    const button = screen.getByRole("button", { name: "查看上下文用量：3%" });
    button.focus();
    fireEvent.click(button);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("~12.5K / 500K")).toBeTruthy();
    expect(screen.getByText("系统提示词")).toBeTruthy();
    expect(screen.getByText("~7.6K")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(button);
  });

  it("does not invent usage or a window for missing metadata", () => {
    render(<ContextUsageIndicator />);
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("— / —")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("shows small usage and clamps only the bar when exceeding capacity", () => {
    const { rerender } = render(<ContextUsageIndicator usage={{ ...usage, contextWindow: 1_050_000,
      tokens: { system: 10, tools: 20, messages: 30, total: 60 } }} />);
    fireEvent.click(screen.getByRole("button", { name: "查看上下文用量：0%" }));
    expect(screen.getByText("~60 / 1.05M")).toBeTruthy();
    rerender(<ContextUsageIndicator usage={{ ...usage, contextWindow: 10_000 }} />);
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("100");
    expect(screen.getByRole("button", { name: "查看上下文用量：125%" })).toBeTruthy();
  });

  it("updates an open breakdown when a new request snapshot arrives", () => {
    const { rerender } = render(<ContextUsageIndicator usage={usage} />);
    fireEvent.click(screen.getByRole("button"));
    rerender(<ContextUsageIndicator usage={{ ...usage, tokens: { system: 1500, tools: 7600, messages: 10900, total: 20000 } }} />);
    expect(screen.getByText("~20K / 500K")).toBeTruthy();
    expect(screen.getByText("~10.9K")).toBeTruthy();
  });

  it("shows warning tier, compaction token delta, failure notice, and triggers compact action", () => {
    const calls: number[] = [];
    const { rerender } = render(
      <ContextUsageIndicator
        usage={{
          ...usage,
          contextWindow: 100_000,
          tokens: { system: 1500, tools: 7600, messages: 70900, total: 80000 },
          compaction: { status: "end", before: 90_000, after: 45_000 },
        }}
        canCompact
        onCompact={() => calls.push(1)}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "查看上下文用量：80%" }));
    expect(screen.getByText("接近上限")).toBeTruthy();
    expect(screen.getByText("上次压缩：90K → 45K（减少 50%）")).toBeTruthy();
    const compactBtn = screen.getByRole("button", { name: "压缩上下文" });
    fireEvent.click(compactBtn);
    expect(calls).toHaveLength(1);

    rerender(
      <ContextUsageIndicator
        usage={{
          ...usage,
          contextWindow: 100_000,
          tokens: { system: 1500, tools: 7600, messages: 85900, total: 95000 },
          compaction: { status: "failed", reason: "compaction_failed" },
        }}
        canCompact={false}
        onCompact={() => calls.push(1)}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "查看上下文用量：95%" }));
    expect(screen.getByText("即将满载")).toBeTruthy();
    expect(screen.getByText("压缩失败，已保留上一个可用检查点。")).toBeTruthy();
    expect((screen.getByRole("button", { name: "压缩上下文" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("displays microcompaction pruned tool outputs and saved tokens in the popover", () => {
    render(
      <ContextUsageIndicator
        usage={{
          ...usage,
          contextWindow: 100_000,
          tokens: { system: 1500, tools: 7600, messages: 40900, total: 50000 },
          microcompaction: { prunedCount: 4, savedTokens: 12_400, before: 62_400, after: 50_000 },
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "查看上下文用量：50%" }));
    expect(screen.getByText("已折叠 4 条旧工具输出（节省 ~12.4K tokens）")).toBeTruthy();
  });
});
