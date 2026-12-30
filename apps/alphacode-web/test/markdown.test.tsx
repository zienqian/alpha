import { fireEvent, render as renderUI, screen } from "./render";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown";
import { ChatMessage } from "@/components/ai-elements/message";
import { TooltipProvider } from "@/components/ui/tooltip";
import { LocalFileLinks } from "@/components/local-file-links";
import { formatCompactExternalUrl } from "@/lib/file-links";
import { SessionContent } from "@/features/sessions/session-content";

const render = (ui: ReactElement) => renderUI(ui, { wrapper: TooltipProvider });

describe("Markdown", () => {
  it('opens artifact and versioned path links in a new browser tab without a preview or prefetch', () => {
    const reference = `context://${'a'.repeat(64)}/artifact/document?sha256=${'b'.repeat(64)}`;
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { container } = render(<LocalFileLinks sessionId="session" replyId="original-reply"><Markdown>{`[Artifact](${reference}#section) [Path](report.html#section)`}</Markdown></LocalFileLinks>);
    for (const name of ['Artifact', 'Path']) {
      const link = screen.getByRole('link', { name });
      const url = new URL(link.getAttribute('href') ?? '', 'http://localhost');
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toContain('noopener');
      expect(url.searchParams.get('mode')).toBe('open');
      expect(url.hash).toBe('#section');
      expect(url.pathname).toBe(`/api/sessions/session/${name === 'Artifact' ? 'artifacts' : 'files'}`);
      if (name === 'Artifact') expect(url.searchParams.get('reference')).toBe(reference);
      else expect(url.searchParams.get('replyId')).toBe('original-reply');
      expect(fireEvent.click(link)).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
  });

  it("renders headings, nested lists, tables, tasks and fenced code", () => {
    const source = [
      "# 标题",
      "1. 第一项\n   - 子项\n2. 第二项",
      "| 名称 | 状态 |\n| --- | --- |\n| Session | 就绪 |",
      "- [x] 完成\n- [ ] 待办",
      "```ts\nconst ready = true;\n```",
      "> 引用",
      "**加粗**与~~删除~~",
    ].join("\n\n");
    const { container } = render(<Markdown>{source}</Markdown>);
    expect(screen.getByRole("heading", { name: "标题" })).toBeTruthy();
    expect(container.querySelector("ol li ul li")?.textContent).toBe("子项");
    expect(screen.getByRole("cell", { name: "就绪" })).toBeTruthy();
    const checkboxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(checkboxes.map((checkbox) => checkbox.checked)).toEqual([true, false]);
    expect(checkboxes.every((checkbox) => checkbox.disabled)).toBe(true);
    expect(container.querySelector("pre code")?.textContent).toContain("const ready = true;");
    expect(container.querySelector("blockquote")?.textContent).toContain("引用");
    expect(container.querySelector("del")?.textContent).toBe("删除");
  });

  it("does not render raw HTML or executable links", () => {
    const { container } = render(
      <Markdown>{'<script>alert(1)</script>\n\n<img src="x" onerror="alert(1)">\n\n[unsafe](javascript:alert%281%29)'}</Markdown>,
    );
    expect(container.querySelector("script, img")).toBeNull();
    expect(screen.getByText("unsafe").closest("a")).toBeNull();
  });

  it("preserves Windows and encoded local links instead of navigating to the current chat", () => {
    const paths = ["C:/Users/test/docs/design.html", "file:///C:/Users/test/my%20doc.html", "docs/design.html", "/workspace/docs/design.html", "./docs/方案%20设计.html"];
    render(<LocalFileLinks sessionId="session"><Markdown>{paths.map((path, index) => `[file${index}](${path})`).join("\n\n")}</Markdown></LocalFileLinks>);
    for (const [index, path] of paths.entries()) {
      const href = screen.getByRole("link", { name: `file${index}` }).getAttribute("href") ?? "";
      const url = new URL(href, "http://localhost");
      expect(url.pathname).toBe("/api/sessions/session/files");
      expect(decodeURIComponent(url.searchParams.get("path") ?? "")).toBe(decodeURIComponent(path));
      expect(url.searchParams.get("mode")).toBe("open");
    }
  });

  it('uses the canonical reply ID when opening a document from a live or restored conversation', () => {
    render(<SessionContent session={{ id: 'history', title: '历史', description: '', messages: [
      { id: 'temporary-model-id', sourceId: 'saved-reply', role: 'assistant', content: '[打开方案](C:/project/docs/design.html)' },
    ] }} />);
    const link = screen.getByRole('link', { name: '打开方案' });
    const url = new URL(link.getAttribute('href') ?? '', 'http://localhost');
    expect(url.pathname).toBe('/api/sessions/history/files');
    expect(url.searchParams.get('path')).toBe('C:/project/docs/design.html');
    expect(url.searchParams.get('replyId')).toBe('saved-reply');
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it("never makes unsupported schemes or context-free local paths navigate the app", () => {
    render(<Markdown>{"[local](C:/doc.html) [unsafe](vbscript:run) [fragment](#section) [external](//example.com/docs)"}</Markdown>);
    expect(screen.getByText("local").closest("a")).toBeNull();
    expect(screen.getByText("unsafe").closest("a")).toBeNull();
    expect(screen.getByRole("link", { name: "fragment" }).getAttribute("href")).toBe("#section");
    expect(screen.getByRole("link", { name: "external" }).getAttribute("target")).toBe("_blank");
  });

  it("renders HTML in fenced code as text rather than markup", () => {
    const { container } = render(<Markdown>{'```html\n<script>alert(1)</script>\n```'}</Markdown>);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("code")?.textContent).toContain("<script>alert(1)</script>");
  });

  it("opens external links safely and keeps horizontal overflow local to content", () => {
    const { container } = render(<Markdown>{'[文档](https://ui.shadcn.com)\n\n| 标题 |\n| --- |\n| 内容 |\n\n```text\nlong code\n```'}</Markdown>);
    const link = screen.getByRole("link", { name: "文档" });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(link.getAttribute("title")).toBe("https://ui.shadcn.com");
    expect(link.getAttribute("data-link-chip")).toBeNull();
    expect(screen.getByRole("table").parentElement?.classList.contains("overflow-x-auto")).toBe(true);
    expect(container.querySelector("pre")?.tabIndex).toBe(0);
  });

  it("compacts long bare external URLs into single-line chips while keeping short and named links inline", () => {
    const figmaUrl = "https://www.figma.com/design/qwb7fIw4lSvbvrXwwx2KPS/%F0%9F%94%A5-Forge2?node-id=6458-130061&sublayer-id=I6458-130061%3B10-70330&t=DUg0mVH4x4C0V1To-4";
    const shortUrl = "http://localhost:5173";
    const { container } = render(
      <ChatMessage
        role="user"
        content={`${figmaUrl} 试试 ${shortUrl} [查看设计稿](${figmaUrl})`}
      />,
    );

    const links = Array.from(container.querySelectorAll("a"));
    expect(links).toHaveLength(3);

    const [figmaChip, shortLink, namedLink] = links;
    expect(figmaChip?.getAttribute("data-link-chip")).toBe("true");
    expect(figmaChip?.getAttribute("href")).toBe(figmaUrl);
    expect(figmaChip?.getAttribute("title")).toBe(figmaUrl);
    expect(figmaChip?.getAttribute("target")).toBe("_blank");
    expect(figmaChip?.getAttribute("rel")).toContain("noopener");
    expect(figmaChip?.textContent).toBe("figma.com/design/…/🔥-Forge2");

    expect(shortLink?.getAttribute("data-link-chip")).toBeNull();
    expect(shortLink?.getAttribute("href")).toBe(shortUrl);
    expect(shortLink?.textContent).toBe(shortUrl);

    expect(namedLink?.getAttribute("data-link-chip")).toBeNull();
    expect(namedLink?.getAttribute("href")).toBe(figmaUrl);
    expect(namedLink?.textContent).toBe("查看设计稿");
  });

  it("formats compact external URLs cleanly across path shapes and malformed encodings", () => {
    expect(formatCompactExternalUrl(
      "https://github.com/zienqian/alpha/blob/main/apps/alphacode-web/src/components/markdown.tsx",
      "https://github.com/zienqian/alpha/blob/main/apps/alphacode-web/src/components/markdown.tsx",
    )).toBe("github.com/zienqian/…/markdown.tsx");

    expect(formatCompactExternalUrl(
      "https://www.google.com/search?q=codex+markdown+links&sourceid=chrome&ie=UTF-8",
      "https://www.google.com/search?q=codex+markdown+links&sourceid=chrome&ie=UTF-8",
    )).toBe("google.com/search?q=codex+markdown+links&sourceid=chrome&ie=UTF-8");

    expect(formatCompactExternalUrl(
      "https://www.notion.so/team/Design-System-2026-abcdef1234567890?pvs=4",
      "https://www.notion.so/team/Design-System-2026-abcdef1234567890?pvs=4",
    )).toBe("notion.so/team/Design-System-2026-abcdef1234567890");

    expect(formatCompactExternalUrl(
      "https://example.com/path/with/%ZZ/bad-encoding/and-more-segments-to-trigger-compaction",
      "https://example.com/path/with/%ZZ/bad-encoding/and-more-segments-to-trigger-compaction",
    )).toBe("example.com/path/…/and-more-segments-to-trigger-compaction");

    expect(formatCompactExternalUrl("https://github.com/zienqian/alpha", "https://github.com/zienqian/alpha")).toBeNull();
    expect(formatCompactExternalUrl("https://www.figma.com/design/abc/file?node-id=12345678901234567890", "Custom label")).toBeNull();
    expect(formatCompactExternalUrl("mailto:test@example.com", "mailto:test@example.com")).toBeNull();
  });

  it("renders inline image pills in document order inside user bubbles, hover-links previews, and opens preview on click", () => {
    // Single image shows NO order badge on inline pill or preview.
    const { container: singleContainer } = render(
      <ChatMessage
        role="user"
        content="看看 ![image.png](attachment:img-only) 这张图"
        attachments={[
          { id: "img-only", name: "image.png", mediaType: "image/png", size: 2300, url: "/api/sessions/s1/uploads/img-only" },
        ]}
      />,
    );
    expect(singleContainer.querySelectorAll('[data-slot="attachment-order-badge"]')).toHaveLength(0);

    // Multiple images display clean numeric badges (1, 2) without # prefix.
    const { container } = render(
      <ChatMessage
        role="user"
        content="先看 ![image.png](attachment:img-b) 再看 ![image.png](attachment:img-a)"
        attachments={[
          { id: "img-a", name: "image.png", mediaType: "image/png", size: 9600, url: "/api/sessions/s1/uploads/img-a" },
          { id: "img-b", name: "image.png", mediaType: "image/png", size: 27648, url: "/api/sessions/s1/uploads/img-b" },
        ]}
      />,
    );

    const inlinePills = Array.from(container.querySelectorAll('[data-slot="inline-message-attachment"]'));
    expect(inlinePills).toHaveLength(2);
    expect(inlinePills.map(el => el.getAttribute("data-attachment-ref"))).toEqual(["img-b", "img-a"]);
    expect(inlinePills.map(el => el.querySelector('[data-slot="attachment-order-badge"]')?.textContent)).toEqual(["1", "2"]);
    expect(inlinePills[0]?.textContent).not.toContain("#1");

    const previewButtons = Array.from(container.querySelectorAll('button[data-attachment-id]'));
    expect(previewButtons.map(el => el.getAttribute("data-attachment-id"))).toEqual(["img-b", "img-a"]);
    expect(previewButtons.map(el => el.querySelector('[data-slot="attachment-order-badge"]')?.textContent)).toEqual(["1", "2"]);

    // Hovering an inline pill highlights its corresponding top preview thumbnail.
    fireEvent.mouseEnter(inlinePills[0] as HTMLElement);
    expect(previewButtons[0]?.getAttribute("data-hovered")).toBe("true");
    fireEvent.mouseLeave(inlinePills[0] as HTMLElement);

    // Clicking an inline pill opens the full-size image preview dialog.
    fireEvent.click(inlinePills[0] as HTMLElement);
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Unknown attachment refs never render raw attachment: img src URLs.
    const { container: orphanContainer } = render(<Markdown>{"参考 ![missing.png](attachment:nonexistent-id)"}</Markdown>);
    expect(orphanContainer.querySelector('img[src^="attachment:"]')).toBeNull();
    expect(orphanContainer.querySelector('[data-slot="inline-message-attachment"]')?.textContent).toContain("missing.png");
  });
});
