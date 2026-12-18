import { act, fireEvent, render, screen, within } from "./render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionContent } from "@/features/sessions/session-content";
import { buildSessionHistory } from "@/features/sessions/domain/history";
import {
  buildSessionOutline,
  extractOutlineParts,
  readSessionBookmarks,
  SESSION_BOOKMARKS_STORAGE_KEY,
  toggleSessionBookmark,
} from "@/features/sessions/domain/outline";
import type { Session } from "@/features/sessions/types";

const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  if (originalScrollTo) Object.defineProperty(HTMLElement.prototype, "scrollTo", originalScrollTo);
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
});

describe("session outline domain", () => {
  it("strips markdown syntax into clean headline and preview text", () => {
    const parts = extractOutlineParts(
      "### **知乎原文目前无法直接读取**。方便把文章正文贴给我吗？\n\nChrome 中已经打开了[这篇文章](https://example.com)，但工具返回了 `URL_ERROR`。",
    );
    expect(parts.headline).toBe("知乎原文目前无法直接读取。方便把文章正文贴给我吗？");
    expect(parts.rest).toBe("Chrome 中已经打开了这篇文章，但工具返回了 URL_ERROR。");
  });

  it("groups each turn with its tools and final assistant reply while skipping intermediate preambles", () => {
    const { items, finalReplyIds } = buildSessionHistory([
      { id: "u1", sourceId: "srv-u1", role: "user", content: "检查登录状态" },
      { id: "a1-pre", role: "assistant", content: "先看一下代码" },
      { id: "t1", role: "tool", content: "", tool: { name: "read_file", description: "auth.ts", status: "completed" } },
      { id: "a1-final", role: "assistant", content: "**已完成检查**\n\n未发现异常，token 刷新逻辑正常。" },
      {
        id: "u2",
        role: "user",
        content: "",
        attachments: [{ id: "att-1", name: "screen.png", mediaType: "image/png", size: 1024 }],
      },
      { id: "a2-final", role: "assistant", content: "已查看截图。" },
    ], false);

    const entries = buildSessionOutline(items, finalReplyIds, {
      messageText: message => message.content,
      userFallback: "你的消息",
      assistantFallback: "AlphaCode 的回复",
      attachmentSummary: count => `${count} 个附件`,
    });

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      id: "u1",
      bookmarkKey: "srv-u1",
      memberIds: ["u1", "process:a1-pre", "a1-final"],
      index: 1,
      title: "检查登录状态",
      preview: "已完成检查 未发现异常，token 刷新逻辑正常。",
    });
    expect(entries[1]).toMatchObject({
      id: "u2",
      bookmarkKey: "u2",
      index: 2,
      title: "screen.png",
      preview: "已查看截图。",
    });
  });

  it("persists and isolates bookmarks per session", () => {
    expect([...readSessionBookmarks("s1")]).toEqual([]);
    toggleSessionBookmark("s1", "m1");
    toggleSessionBookmark("s1", "m2");
    toggleSessionBookmark("s2", "m9");

    expect([...readSessionBookmarks("s1")]).toEqual(["m1", "m2"]);
    expect([...readSessionBookmarks("s2")]).toEqual(["m9"]);

    toggleSessionBookmark("s1", "m1");
    expect([...readSessionBookmarks("s1")]).toEqual(["m2"]);
    toggleSessionBookmark("s1", "m2");
    expect([...readSessionBookmarks("s1")]).toEqual([]);
    expect([...readSessionBookmarks("s2")]).toEqual(["m9"]);

    const stored = JSON.parse(localStorage.getItem(SESSION_BOOKMARKS_STORAGE_KEY) ?? "{}") as Record<string, string[]>;
    expect(stored.s1).toBeUndefined();
    expect(stored.s2).toEqual(["m9"]);
  });
});

describe("SessionOutline component", () => {
  const sampleSession: Session = {
    id: "outline-session",
    title: "大纲测试",
    description: "",
    local: true,
    messages: [
      { id: "u1", sourceId: "turn-1", role: "user", content: "第一个问题：为什么构建变慢了？" },
      { id: "a1", role: "assistant", content: "检查发现是重复扫描了 `node_modules` 目录导致耗时增加。" },
      { id: "u2", sourceId: "turn-2", role: "user", content: "第二个问题：顺便优化一下缓存策略" },
      { id: "a2", role: "assistant", content: "**已经启用增量缓存**，二次构建时间从 18s 降到了 2.4s。" },
    ],
  };

  it("shows preview card on hover, toggles bookmarks persistently, and jumps to clicked turn", () => {
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, writable: true, value: scrollTo });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.slot === "message-scroller-viewport" ? 800 : 200;
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const viewport = document.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
      if (this.hasAttribute("data-message-id")) {
        const items = [...(this.parentElement?.querySelectorAll<HTMLElement>(":scope > [data-message-id]") ?? [])];
        const index = items.indexOf(this);
        return new DOMRect(0, index * 200 - (viewport?.scrollTop ?? 0), 744, 180);
      }
      return new DOMRect(0, 0, 1000, 400);
    });

    render(<SessionContent session={sampleSession} />, { wrapper: TooltipProvider });
    const viewport = screen.getByRole("region", { name: "会话记录" });
    viewport.scrollTop = 500;

    const nav = screen.getByRole("navigation", { name: "对话大纲" });
    const bars = within(nav).getAllByRole("button");
    expect(bars).toHaveLength(2);
    const [firstBar, secondBar] = bars;
    if (!firstBar || !secondBar) throw new Error("Expected two outline bars");
    expect(firstBar.getAttribute("aria-label")).toContain("第一个问题");
    expect(secondBar.getAttribute("aria-label")).toContain("第二个问题");

    // Hover first bar to reveal preview card
    fireEvent.pointerEnter(firstBar);
    const popover = document.querySelector<HTMLElement>('[data-slot="session-outline-popover"]');
    if (!popover) throw new Error("Expected outline preview popover");
    expect(within(popover).getByText("第一个问题：为什么构建变慢了？")).toBeTruthy();
    expect(within(popover).getByText("检查发现是重复扫描了 node_modules 目录导致耗时增加。")).toBeTruthy();

    // Bookmark the turn without jumping
    scrollTo.mockClear();
    const bookmarkBtn = within(popover).getByRole("button", { name: "添加书签" });
    expect(bookmarkBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(bookmarkBtn);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(within(popover).getByRole("button", { name: "取消书签" }).getAttribute("aria-pressed")).toBe("true");
    expect(firstBar.getAttribute("data-bookmarked")).toBe("true");
    expect([...readSessionBookmarks("outline-session")]).toEqual(["turn-1"]);

    // Clicking the bar scrolls to that turn and marks it active
    fireEvent.click(firstBar);
    expect(scrollTo).toHaveBeenCalled();
    expect(firstBar.getAttribute("aria-current")).toBe("true");
  });

  it("supports keyboard navigation across outline bars and Escape to dismiss preview", () => {
    render(<SessionContent session={sampleSession} />, { wrapper: TooltipProvider });

    const nav = screen.getByRole("navigation", { name: "对话大纲" });
    const bars = within(nav).getAllByRole("button");
    const [firstBar, secondBar] = bars;
    if (!firstBar || !secondBar) throw new Error("Expected two outline bars");

    act(() => {
      firstBar.focus();
    });
    expect(document.querySelector('[data-slot="session-outline-popover"]')).toBeTruthy();

    fireEvent.keyDown(firstBar, { key: "ArrowDown" });
    expect(document.activeElement).toBe(secondBar);
    expect(screen.getByText("已经启用增量缓存，二次构建时间从 18s 降到了 2.4s。", { selector: "p" })).toBeTruthy();

    fireEvent.keyDown(secondBar, { key: "Escape" });
    expect(document.querySelector('[data-slot="session-outline-popover"]')).toBeNull();
  });

  it("hides SessionOutline on single-turn conversations to avoid a stray lone bar", () => {
    const singleTurnSession: Session = {
      id: "single-turn",
      title: "单轮测试",
      description: "",
      local: true,
      messages: [
        { id: "u1", sourceId: "turn-1", role: "user", content: "你好" },
        { id: "a1", role: "assistant", content: "你好！有什么可以帮你？" },
      ],
    };
    render(<SessionContent session={singleTurnSession} />, { wrapper: TooltipProvider });
    expect(screen.queryByRole("navigation", { name: "对话大纲" })).toBeNull();
  });
});
