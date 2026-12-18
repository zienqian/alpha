import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "./render";
import { ChatMessage } from "@/components/ai-elements/message";
import { PromptInput } from "@/components/ai-elements/prompt-input";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { DraftAttachment, SessionDraft } from "@/features/sessions/use-session-workspace";

class MockClipboardItem {
  readonly items: Record<string, Blob | Promise<Blob>>;
  constructor(items: Record<string, Blob | Promise<Blob>>) {
    this.items = items;
  }
  get types(): string[] {
    return Object.keys(this.items);
  }
  async getType(type: string): Promise<Blob> {
    const entry = this.items[type];
    if (!entry) throw new Error(`Missing type ${type}`);
    return await entry;
  }
}

interface CapturedClipboard {
  readonly writeText: ReturnType<typeof vi.fn>;
  readonly write: ReturnType<typeof vi.fn>;
  readonly lastEntries: () => Promise<Record<string, Blob>>;
}

function stubClipboard(value: Record<string, unknown>) {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value,
  });
}

function stubRichClipboard(): CapturedClipboard {
  let lastItem: MockClipboardItem | undefined;
  const writeText = vi.fn().mockResolvedValue(undefined);
  const write = vi.fn().mockImplementation(async (items: MockClipboardItem[]) => {
    const captured = items[0];
    lastItem = captured;
    if (captured) {
      // Simulate browser resolving every promised blob inside ClipboardItem.
      await Promise.all(captured.types.map(type => captured.getType(type)));
    }
  });
  vi.stubGlobal("ClipboardItem", MockClipboardItem);
  stubClipboard({ writeText, write });
  return {
    writeText,
    write,
    async lastEntries() {
      const resolved: Record<string, Blob> = {};
      if (!lastItem) return resolved;
      for (const type of lastItem.types) {
        resolved[type] = await lastItem.getType(type);
      }
      return resolved;
    },
  };
}

async function readBlobBytes(blob: Blob | undefined): Promise<Uint8Array> {
  if (!blob) return new Uint8Array();
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsArrayBuffer(blob);
  });
}

async function readBlobText(blob: Blob | undefined): Promise<string> {
  if (!blob) return "";
  return new TextDecoder().decode(await readBlobBytes(blob));
}

const PNG_A = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PNG_B = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8, 9]);

function InteractiveComposer({ onDraftChange }: { onDraftChange?: (draft: SessionDraft) => void }) {
  const [draft, setDraft] = useState<SessionDraft>({ text: "", attachments: [] });
  let seq = 0;
  return (
    <PromptInput
      draft={draft}
      onChange={patch => setDraft(previous => {
        const next = { ...previous, ...patch };
        onDraftChange?.(next);
        return next;
      })}
      onAddFiles={files => {
        const added: DraftAttachment[] = files.map(file => ({
          id: `draft-${++seq}-${file.name.replace(/[^a-zA-Z0-9]/g, "")}`,
          file,
          status: "idle",
        }));
        setDraft(previous => {
          const next = { ...previous, attachments: [...previous.attachments, ...added] };
          onDraftChange?.(next);
          return next;
        });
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

describe("rich message copy & paste with images and attachments", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows Copy button on an image-only message and writes image/png + text/html", async () => {
    const clipboard = stubRichClipboard();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(PNG_A, {
      status: 200,
      headers: { "Content-Type": "image/png" },
    })));

    render(
      <ChatMessage
        role="user"
        content="![diagram.png](attachment:img-1)"
        attachments={[
          { id: "img-1", name: "diagram.png", mediaType: "image/png", size: PNG_A.byteLength, url: "/api/sessions/s1/uploads/img-1" },
        ]}
      />,
      { wrapper: TooltipProvider },
    );

    const copyButton = screen.getByRole("button", { name: "复制你的消息" });
    fireEvent.click(copyButton);
    expect(await screen.findByRole("button", { name: "已复制" })).toBeTruthy();

    expect(clipboard.write).toHaveBeenCalledTimes(1);
    expect(clipboard.writeText).not.toHaveBeenCalled();

    const entries = await clipboard.lastEntries();
    expect(Object.keys(entries).sort()).toEqual(["image/png", "text/html"]);
    expect(entries["image/png"]?.type).toBe("image/png");
    expect(await readBlobBytes(entries["image/png"])).toEqual(PNG_A);

    const html = await readBlobText(entries["text/html"]);
    expect(html).toContain('data-alphacode-clipboard="1"');
    expect(html).toContain('data-alphacode-attachment-name="diagram.png"');
    expect(html).toContain("data:image/png;base64,");
  });

  it("copies mixed text + multiple images as text/plain + text/html and restores everything on paste into the composer", async () => {
    const clipboard = stubRichClipboard();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (input: string) => {
      if (input.includes("/uploads/img-a")) {
        return new Response(PNG_A, { status: 200, headers: { "Content-Type": "image/png" } });
      }
      if (input.includes("/uploads/img-b")) {
        return new Response(PNG_B, { status: 200, headers: { "Content-Type": "image/png" } });
      }
      return new Response("not found", { status: 404 });
    }));

    let latestDraft: SessionDraft = { text: "", attachments: [] };
    const { container } = render(
      <div>
        <ChatMessage
          role="user"
          content="先看 ![before.png](attachment:img-a) 再看 ![after.png](attachment:img-b) 帮我对比"
          attachments={[
            { id: "img-a", name: "before.png", mediaType: "image/png", size: PNG_A.byteLength, url: "/api/sessions/s1/uploads/img-a" },
            { id: "img-b", name: "after.png", mediaType: "image/png", size: PNG_B.byteLength, url: "/api/sessions/s1/uploads/img-b" },
          ]}
        />
        <InteractiveComposer onDraftChange={next => { latestDraft = next; }} />
      </div>,
      { wrapper: TooltipProvider },
    );

    fireEvent.click(screen.getByRole("button", { name: "复制你的消息" }));
    expect(await screen.findByRole("button", { name: "已复制" })).toBeTruthy();

    const entries = await clipboard.lastEntries();
    expect(Object.keys(entries).sort()).toEqual(["text/html", "text/plain"]);
    const plain = await readBlobText(entries["text/plain"]);
    const html = await readBlobText(entries["text/html"]);
    expect(plain).toBe("先看 [before.png] 再看 [after.png] 帮我对比");
    expect(html).toContain('data-alphacode-attachment-name="before.png"');
    expect(html).toContain('data-alphacode-attachment-name="after.png"');

    // Paste the copied rich payload into the composer.
    const editor = screen.getByRole("textbox", { name: "消息草稿" });
    fireEvent.paste(editor, {
      clipboardData: {
        files: [],
        items: [],
        getData: (type: string) => (type === "text/html" ? html : type === "text/plain" ? plain : ""),
      },
    });

    await waitFor(() => {
      const inlineChips = Array.from(editor.querySelectorAll("[data-attachment-ref]"));
      expect(inlineChips).toHaveLength(2);
      expect(latestDraft.attachments).toHaveLength(2);
    });

    expect(latestDraft.attachments.map(item => item.file.name)).toEqual(["before.png", "after.png"]);
    expect(await readBlobBytes(latestDraft.attachments[0]?.file)).toEqual(PNG_A);
    expect(await readBlobBytes(latestDraft.attachments[1]?.file)).toEqual(PNG_B);

    const [newA, newB] = latestDraft.attachments;
    expect(newA).toBeTruthy();
    expect(newB).toBeTruthy();
    expect(latestDraft.text).toContain(`![before.png](attachment:${newA?.id ?? ""})`);
    expect(latestDraft.text).toContain(`![after.png](attachment:${newB?.id ?? ""})`);
    expect(latestDraft.text).toContain("先看");
    expect(latestDraft.text).toContain("帮我对比");
    expect(container.querySelectorAll('[data-slot="attachment"]')).toHaveLength(2);
  });

  it("copies text + non-image file attachments and restores the file on paste into the composer", async () => {
    const clipboard = stubRichClipboard();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("# Spec content", {
      status: 200,
      headers: { "Content-Type": "text/markdown" },
    })));

    let latestDraft: SessionDraft = { text: "", attachments: [] };
    render(
      <div>
        <ChatMessage
          role="user"
          content="请总结这份文档"
          attachments={[
            { id: "file-1", name: "spec.md", mediaType: "text/markdown", size: 14, url: "/api/sessions/s1/uploads/file-1" },
          ]}
        />
        <InteractiveComposer onDraftChange={next => { latestDraft = next; }} />
      </div>,
      { wrapper: TooltipProvider },
    );

    fireEvent.click(screen.getByRole("button", { name: "复制你的消息" }));
    expect(await screen.findByRole("button", { name: "已复制" })).toBeTruthy();

    const entries = await clipboard.lastEntries();
    const plain = await readBlobText(entries["text/plain"]);
    const html = await readBlobText(entries["text/html"]);
    expect(plain).toBe("请总结这份文档");
    expect(html).toContain("spec.md");

    const editor = screen.getByRole("textbox", { name: "消息草稿" });
    fireEvent.paste(editor, {
      clipboardData: {
        files: [],
        items: [],
        getData: (type: string) => (type === "text/html" ? html : type === "text/plain" ? plain : ""),
      },
    });

    await waitFor(() => {
      expect(latestDraft.attachments).toHaveLength(1);
      expect(latestDraft.text).toContain("请总结这份文档");
    });
    expect(latestDraft.attachments[0]?.file.name).toBe("spec.md");
    expect(await readBlobText(latestDraft.attachments[0]?.file)).toBe("# Spec content");
  });

  it("inlines assistant markdown images in text/html while keeping raw markdown in text/plain", async () => {
    const clipboard = stubRichClipboard();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(PNG_A, {
      status: 200,
      headers: { "Content-Type": "image/png" },
    })));

    const markdown = "生成的架构图：\n\n![架构图](/api/sessions/s1/files?path=arch.png&mode=open)";
    render(<ChatMessage role="assistant" content={markdown} />, { wrapper: TooltipProvider });

    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
    expect(await screen.findByRole("button", { name: "已复制" })).toBeTruthy();

    const entries = await clipboard.lastEntries();
    expect(await readBlobText(entries["text/plain"])).toBe(markdown);
    const html = await readBlobText(entries["text/html"]);
    expect(html).toContain("生成的架构图：");
    expect(html).toContain('src="data:image/png;base64,');
    expect(html).toContain('alt="架构图"');
  });

  it("copies an image from the image preview dialog", async () => {
    const clipboard = stubRichClipboard();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(PNG_A, {
      status: 200,
      headers: { "Content-Type": "image/png" },
    })));

    render(
      <ChatMessage
        role="user"
        content="看看这张图"
        attachments={[
          { id: "img-preview", name: "preview.png", mediaType: "image/png", size: PNG_A.byteLength, url: "/api/sessions/s1/uploads/img-preview" },
        ]}
      />,
      { wrapper: TooltipProvider },
    );

    fireEvent.click(screen.getByRole("button", { name: "预览图片 preview.png" }));
    const copyImageButton = await screen.findByRole("button", { name: "复制图片" });
    fireEvent.click(copyImageButton);

    expect(await screen.findByRole("button", { name: "已复制" })).toBeTruthy();
    const entries = await clipboard.lastEntries();
    expect(entries["image/png"]?.type).toBe("image/png");
    expect(await readBlobBytes(entries["image/png"])).toEqual(PNG_A);
  });

  it("falls back to writeText when ClipboardItem is unavailable", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("ClipboardItem", undefined);
    stubClipboard({ writeText });

    render(
      <ChatMessage
        role="user"
        content="请看 ![shot.png](attachment:img-1)"
        attachments={[
          { id: "img-1", name: "shot.png", mediaType: "image/png", size: 1200, url: "/api/sessions/s1/uploads/img-1" },
        ]}
      />,
      { wrapper: TooltipProvider },
    );

    fireEvent.click(screen.getByRole("button", { name: "复制你的消息" }));
    expect(await screen.findByRole("button", { name: "已复制" })).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith("请看 [shot.png]");
  });

  it("extracts embedded data:image tags when pasting external rich HTML into the composer", async () => {
    let latestDraft: SessionDraft = { text: "", attachments: [] };
    render(<InteractiveComposer onDraftChange={next => { latestDraft = next; }} />, { wrapper: TooltipProvider });

    const base64 = btoa(String.fromCharCode(...PNG_A));
    const externalHtml = `<p>来自外部文档的截图</p><img src="data:image/png;base64,${base64}" alt="ext.png" />`;
    const editor = screen.getByRole("textbox", { name: "消息草稿" });

    fireEvent.paste(editor, {
      clipboardData: {
        files: [],
        items: [],
        getData: (type: string) => (type === "text/html" ? externalHtml : type === "text/plain" ? "来自外部文档的截图" : ""),
      },
    });

    await waitFor(() => {
      expect(latestDraft.attachments).toHaveLength(1);
      expect(latestDraft.text).toContain("来自外部文档的截图");
    });
    expect(latestDraft.attachments[0]?.file.name).toBe("ext.png");
    expect(await readBlobBytes(latestDraft.attachments[0]?.file)).toEqual(PNG_A);
  });
});
