import { useState, type ComponentProps } from "react";
import { MemoryRouter } from "react-router";
import { fireEvent, render, screen, waitFor, within } from "./render";
import { describe, expect, it, vi } from "vitest";
import { AppProviders } from "@/components/providers";
import { PromptInput } from "@/components/ai-elements/prompt-input";
import type { SessionDraft } from "@/features/sessions/use-session-workspace";
import { replaceDraft } from "./fixtures/draft-editor";

function Composer(props: Partial<ComponentProps<typeof PromptInput>>) {
  const [draft, setDraft] = useState<SessionDraft>({ text: "", attachments: [] });
  return <PromptInput draft={draft} onChange={patch => setDraft(previous => ({ ...previous, ...patch }))}
    onSend={() => undefined} canSend={Boolean(draft.text.trim())} busy={false} onCancel={() => undefined}
    canCancel={false} status="" onPermissionChange={() => undefined} canChangePermission={false} permissionSaving={false}
    {...props} />;
}

const input = () => screen.getByRole("textbox", { name: "消息草稿" });

describe("Markdown rich-text composer", () => {
  it("renders pasted Markdown in the editable field and serializes it for sending", () => {
    const changed = vi.fn();
    render(<Composer onChange={changed} />);
    const source = ["# 任务", "**加粗**和 `code`", "- 第一项\n- 第二项", "- [x] 完成", "| 名称 | 状态 |\n| --- | --- |\n| 文档 | 就绪 |", "```ts\nconst ready = true;\n```"].join("\n\n");
    replaceDraft(input(), source);
    expect(input().getAttribute("contenteditable")).toBe("true");
    expect(within(input()).getByRole("heading", { name: "任务" })).toBeTruthy();
    expect(input().querySelector("strong")?.textContent).toBe("加粗");
    expect(within(input()).getByRole("cell", { name: "就绪" })).toBeTruthy();
    expect(input().querySelector("pre code")?.textContent).toBe("const ready = true;");
    expect((within(input()).getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
    const markdown = changed.mock.lastCall?.[0].text as string;
    expect(markdown).toContain("# 任务");
    expect(markdown).toContain("**加粗**");
    expect(markdown).toContain("- [x] 完成");
    expect(markdown).toContain("```ts\nconst ready = true;\n```");
    expect(screen.queryByRole("button", { name: "预览 Markdown" })).toBeNull();
  });

  it("preserves pasted HTML as safe text and disallows executable links", () => {
    render(<Composer />);
    replaceDraft(input(), '<script>alert(1)</script>\n\n未发送 <draft>\n\n<strong>HTML 源码</strong>\n\n[unsafe](javascript:alert%281%29)');
    expect(input().querySelector("script")).toBeNull();
    expect(input().textContent).toContain("未发送 <draft>");
    expect(input().textContent).toContain("<strong>HTML 源码</strong>");
    expect(input().querySelector("strong")).toBeNull();
    expect(input().querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it("annotates pasted external links with brand icons while preserving the full URL", () => {
    const figmaUrl = "https://www.figma.com/design/qwb7fIw4lSvbvrXwwx2KPS/%F0%9F%94%A5-Forge2?node-id=6458-130061";
    const changed = vi.fn();
    render(<Composer onChange={changed} />);
    replaceDraft(input(), `${figmaUrl} 试试`);
    const link = input().querySelector("a");
    expect(link?.getAttribute("href")).toBe(figmaUrl);
    expect(link?.getAttribute("data-link-icon")).toBe("figma");
    expect(link?.textContent).toBe(figmaUrl);
    expect(changed.mock.lastCall?.[0].text).toContain(figmaUrl);
  });

  it("sends on Enter while Shift+Enter continues a list and IME confirmation does not send", () => {
    const send = vi.fn();
    render(<Composer onSend={send} />);
    replaceDraft(input(), "- 第一项");
    fireEvent.keyDown(input(), { key: "Enter", shiftKey: true });
    expect(input().querySelectorAll("li")).toHaveLength(2);
    const beforeComposition = input().innerHTML;
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 });
    expect(input().innerHTML).toBe(beforeComposition);
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(send).toHaveBeenCalledOnce();
  });

  it("keeps code pastes literal, and Shift+Enter inserts a code newline", () => {
    const changed = vi.fn();
    render(<Composer onChange={changed} />);
    replaceDraft(input(), "```ts\nconst ready = true;\n```");
    fireEvent.paste(input(), { clipboardData: { getData: () => "**literal**" } });
    expect(input().querySelector("strong")).toBeNull();
    expect(input().querySelector("pre")?.textContent).toContain("**literal**");
    fireEvent.keyDown(input(), { key: "Enter", shiftKey: true });
    expect(input().querySelector("pre")?.textContent).toContain("\n");
  });

  it("preserves formatting when pasting a selection copied from the rich editor", () => {
    render(<Composer />);
    fireEvent.paste(input(), { clipboardData: { getData: (type: string) => type === "text/html"
      ? '<p data-pm-slice="1 1 []"><strong>保留样式</strong></p>' : type === "text/plain" ? "保留样式" : "" } });
    expect(input().querySelector("strong")?.textContent).toBe("保留样式");
  });

  it("preserves selection and undo on parent rerenders, but clears history after an accepted send", () => {
    const { rerender } = render(<Composer />);
    replaceDraft(input(), "保留内容");
    const selection = window.getSelection();
    const anchor = selection?.anchorNode;
    const offset = selection?.anchorOffset;
    expect(anchor).toBeTruthy();
    rerender(<Composer status="正在连接" />);
    expect(selection?.anchorNode).toBe(anchor);
    expect(selection?.anchorOffset).toBe(offset);
    fireEvent.keyDown(input(), { key: "z", ctrlKey: true });
    expect(input().textContent).toBe("");
    replaceDraft(input(), "发送的内容");
    rerender(<Composer draft={{ text: "", attachments: [] }} />);
    expect(input().textContent).toBe("");
    fireEvent.keyDown(input(), { key: "z", ctrlKey: true });
    expect(input().textContent).toBe("");
  });

  it("restores formatted drafts and honors explicit focus requests", async () => {
    const { rerender } = render(<Composer draft={{ text: "# 已保存的草稿", attachments: [] }} />);
    expect(within(input()).getByRole("heading", { name: "已保存的草稿" })).toBeTruthy();
    rerender(<Composer draft={{ text: "**切换后的草稿**", attachments: [] }} focusRequest={1} />);
    await waitFor(() => expect(document.activeElement).toBe(input()));
    expect(input().querySelector("strong")?.textContent).toBe("切换后的草稿");
  });

  it("supports attaching files via file picker, drag-and-drop, and clipboard paste", () => {
    const added: File[] = [];
    const { container } = render(
      <Composer
        onAddFiles={files => { added.push(...files); }}
        draft={{ text: "", attachments: [{ id: "att-1", file: new File(["hello"], "notes.md", { type: "text/markdown" }) }] }}
      />,
    );
    expect(screen.getByRole("button", { name: "添加附件" })).toBeTruthy();
    expect(screen.getByText("notes.md")).toBeTruthy();

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();
    const picked = new File(["const a = 1;"], "app.ts", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [picked] } });
    expect(added).toEqual([picked]);

    const dropped = new File(["col1,col2"], "data.csv", { type: "text/csv" });
    const composerGroup = container.querySelector('[data-slot="input-group"]') as HTMLElement;
    fireEvent.dragEnter(composerGroup, { dataTransfer: { types: ["Files"] } });
    expect(screen.getByText("松开以添加文件")).toBeTruthy();
    fireEvent.drop(composerGroup, { dataTransfer: { types: ["Files"], files: [dropped] } });
    expect(screen.queryByText("松开以添加文件")).toBeNull();
    expect(added).toEqual([picked, dropped]);

    const pasted = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "screenshot.png", { type: "image/png" });
    fireEvent.paste(input(), {
      clipboardData: {
        files: [pasted],
        items: [],
        getData: () => "",
      },
    });
    expect(added).toEqual([picked, dropped, pasted]);
  });

  it("splits prompt actions from session status rail, nests permissions inside model picker, and supports roving-tabindex toolbar navigation", () => {
    const { container, rerender } = render(
      <AppProviders>
        <MemoryRouter>
          <Composer
            onAddFiles={() => undefined}
            onMentionFile={() => undefined}
            onModelChange={() => undefined}
            onReasoningEffortChange={() => undefined}
            modelId="gpt-5.4"
            canChangePermission
            permissionMode="full"
            folder={{ name: "alpha", path: "C:\\work\\alpha" }}
            status="正在重连…"
          />
        </MemoryRouter>
      </AppProviders>,
    );

    const inputGroup = container.querySelector('[data-slot="input-group"]') as HTMLElement;
    const actionsToolbar = screen.getByRole("toolbar", { name: "消息输入操作" });
    const statusToolbar = screen.getByRole("toolbar", { name: "会话环境与状态" });

    expect(inputGroup.contains(actionsToolbar)).toBe(true);
    expect(inputGroup.contains(statusToolbar)).toBe(false);
    expect(within(statusToolbar).getByText("alpha")).toBeTruthy();
    expect(within(statusToolbar).queryByText("完全访问")).toBeNull();
    expect(within(statusToolbar).queryByRole("button", { name: /查看上下文用量/ })).toBeNull();
    expect(within(statusToolbar).getByRole("status").textContent).toBe("正在重连…");

    // Permissions now live inside the model picker popover footer.
    fireEvent.click(within(actionsToolbar).getByRole("button", { name: /切换模型：gpt-5\.4/ }));
    expect(screen.getByRole("button", { name: "切换审批模式：完全访问" })).toBeTruthy();

    // Roving tabindex across actions toolbar buttons: one tab stop, ArrowRight/Left/Home/End move focus.
    const insertMenuBtn = within(actionsToolbar).getByRole("button", { name: "添加附件或引用文件" });
    const attachBtn = within(actionsToolbar).getByRole("button", { name: "添加附件" });
    const mentionBtn = within(actionsToolbar).getByRole("button", { name: "引用工作区文件" });
    const modelBtn = within(actionsToolbar).getByRole("button", { name: /切换模型：gpt-5\.4/ });
    expect(insertMenuBtn.tabIndex).toBe(0);
    expect(attachBtn.tabIndex).toBe(-1);
    expect(mentionBtn.tabIndex).toBe(-1);

    insertMenuBtn.focus();
    fireEvent.keyDown(insertMenuBtn, { key: "ArrowRight" });
    expect(document.activeElement).toBe(attachBtn);
    expect(attachBtn.tabIndex).toBe(0);
    expect(insertMenuBtn.tabIndex).toBe(-1);

    fireEvent.keyDown(attachBtn, { key: "End" });
    expect(document.activeElement).toBe(modelBtn);
    fireEvent.keyDown(modelBtn, { key: "Home" });
    expect(document.activeElement).toBe(insertMenuBtn);

    // Status rail disappears cleanly when there is no project/folder or transient status.
    rerender(<AppProviders><MemoryRouter><Composer onAddFiles={() => undefined} status="" /></MemoryRouter></AppProviders>);
    expect(screen.queryByRole("toolbar", { name: "会话环境与状态" })).toBeNull();
  });

  it("inserts pasted images inline at the cursor, keeps subsequent pasted text on the same line, syncs thumbnail order & hover, and supports undo", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let seq = 0;

    function InteractiveComposer() {
      const [draft, setDraft] = useState<SessionDraft>({ text: "", attachments: [] });
      return (
        <PromptInput
          draft={draft}
          onChange={patch => setDraft(previous => ({ ...previous, ...patch }))}
          onAddFiles={files => {
            const added = files.map(file => ({ id: `img-${++seq}`, file, status: "idle" as const }));
            setDraft(previous => ({ ...previous, attachments: [...previous.attachments, ...added] }));
            return added;
          }}
          onSend={() => undefined}
          canSend={Boolean(draft.text.trim() || draft.attachments.length)}
          busy={false}
          onCancel={() => undefined}
          canCancel={false}
          status=""
          onPermissionChange={() => undefined}
          canChangePermission={false}
          permissionSaving={false}
        />
      );
    }

    const { container } = render(<InteractiveComposer />);
    const firstImg = new File([pngBytes], "image.png", { type: "image/png" });
    fireEvent.paste(input(), {
      clipboardData: { files: [firstImg], items: [], getData: () => "" },
    });

    // Pasting single-paragraph text (including soft line breaks) right after an image stays on the same paragraph.
    fireEvent.paste(input(), {
      clipboardData: {
        files: [],
        items: [],
        getData: (type: string) => (type === "text/plain" ? "我想替换一下 icon。\n你能不能给我看下？" : ""),
      },
    });
    expect(input().querySelectorAll("p")).toHaveLength(1);
    expect(input().textContent).toContain("我想替换一下 icon。");

    // Single image shows NO order badge on either inline chip or top thumbnail.
    await waitFor(() => {
      expect(input().querySelectorAll('[data-attachment-ref]')).toHaveLength(1);
      expect(container.querySelectorAll('[data-slot="attachment-order-badge"]')).toHaveLength(0);
    });

    const secondImg = new File([pngBytes, pngBytes], "image.png", { type: "image/png" });
    fireEvent.paste(input(), {
      clipboardData: { files: [secondImg], items: [], getData: () => "" },
    });

    // Multiple images display clean numeric order badges (1, 2 — no # prefix).
    await waitFor(() => {
      const inlineChips = Array.from(input().querySelectorAll('[data-attachment-ref]'));
      expect(inlineChips.map(el => el.getAttribute("data-attachment-ref"))).toEqual(["img-1", "img-2"]);
      expect(inlineChips.map(el => el.getAttribute("data-attachment-order"))).toEqual(["1", "2"]);
      expect(inlineChips.map(el => el.querySelector('[data-slot="attachment-order-badge"]')?.textContent)).toEqual(["1", "2"]);
      expect(inlineChips[0]?.textContent).not.toContain("#1");
    });

    const trayTiles = Array.from(container.querySelectorAll('[data-slot="attachment"]'));
    expect(trayTiles).toHaveLength(2);
    expect(trayTiles.map(el => el.getAttribute("data-attachment-id"))).toEqual(["img-1", "img-2"]);
    expect(trayTiles.map(el => el.getAttribute("data-attachment-order"))).toEqual(["1", "2"]);

    // Hovering an inline chip highlights its matching top thumbnail tile.
    const firstInlineChip = input().querySelector('[data-attachment-ref="img-1"] [data-slot="inline-attachment-chip"]') as HTMLElement;
    fireEvent.mouseEnter(firstInlineChip);
    expect(container.querySelector('[data-slot="attachment"][data-attachment-id="img-1"]')?.getAttribute("data-hovered")).toBe("true");
    fireEvent.mouseLeave(firstInlineChip);

    // Reordering inline references in the text updates the top thumbnail order and badges automatically.
    replaceDraft(input(), "先看 ![image.png](attachment:img-2) 再看 ![image.png](attachment:img-1)");
    await waitFor(() => {
      const reorderedInline = Array.from(input().querySelectorAll('[data-attachment-ref]'));
      expect(reorderedInline.map(el => el.getAttribute("data-attachment-ref"))).toEqual(["img-2", "img-1"]);
      expect(reorderedInline.map(el => el.getAttribute("data-attachment-order"))).toEqual(["1", "2"]);
    });

    const reorderedTray = Array.from(container.querySelectorAll('[data-slot="attachment"]'));
    expect(reorderedTray.map(el => el.getAttribute("data-attachment-id"))).toEqual(["img-2", "img-1"]);
    expect(reorderedTray.map(el => el.getAttribute("data-attachment-order"))).toEqual(["1", "2"]);

    // Deleting down to a single image removes order badges again.
    const firstInlineEl = input().querySelector('[data-attachment-ref="img-2"]') as HTMLElement;
    const firstInlineRemove = within(firstInlineEl).getByRole("button", { name: "移除附件 image.png" });
    fireEvent.click(firstInlineRemove);
    await waitFor(() => {
      expect(input().querySelectorAll('[data-attachment-ref]')).toHaveLength(1);
      expect(input().querySelector('[data-attachment-ref]')?.getAttribute("data-attachment-ref")).toBe("img-1");
      expect(container.querySelectorAll('[data-slot="attachment"]')).toHaveLength(1);
      expect(container.querySelectorAll('[data-slot="attachment-order-badge"]')).toHaveLength(0);
    });

    // Undo restores both the inline chip and its draft attachment.
    fireEvent.keyDown(input(), { key: "z", ctrlKey: true });
    await waitFor(() => {
      expect(input().querySelectorAll('[data-attachment-ref]')).toHaveLength(2);
      expect(container.querySelectorAll('[data-slot="attachment"]')).toHaveLength(2);
    });

    // Removing from the top thumbnail strip removes the matching inline chip from the editor as well.
    const trayRemoveButtons = Array.from(container.querySelectorAll('[data-slot="attachment"] button[aria-label="移除附件 image.png"]'));
    fireEvent.click(trayRemoveButtons[0] as HTMLElement);
    await waitFor(() => {
      expect(container.querySelectorAll('[data-slot="attachment"]')).toHaveLength(1);
      expect(input().querySelectorAll('[data-attachment-ref]')).toHaveLength(1);
    });
  });
});
