import { fireEvent, render as renderUI, screen, waitFor } from "./render";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Markdown } from "@/components/markdown";
import { SessionContent } from "@/features/sessions/session-content";
import { buildSessionHistory } from "@/features/sessions/domain/history";
import { buildSessionOutline } from "@/features/sessions/domain/outline";
import type { SessionMessage } from "@/features/sessions/types";

const render = (ui: ReactElement) => renderUI(ui, { wrapper: TooltipProvider });

const ARTIFACT_REF = `context://${"a".repeat(64)}/artifact/prev1?sha256=${"b".repeat(64)}`;

describe("Inline HTML Preview", () => {
  it("promotes completed render_html tool records between TurnProcess and the final assistant reply", () => {
    const messages: SessionMessage[] = [
      { id: "u1", role: "user", content: "给我看一个 splash 动画效果" },
      {
        id: "t1",
        role: "tool",
        content: "render_html",
        tool: {
          name: "render_html",
          description: "Render preview: Splash animation",
          status: "succeeded",
          preview: {
            artifactRef: ARTIFACT_REF,
            title: "Splash animation",
            height: 360,
          },
        },
      },
      { id: "a1", role: "assistant", content: "已经渲染好了，可以点击上方控件切换状态。" },
    ];

    const history = buildSessionHistory(messages, false);
    expect(history.items.map(item => item.type)).toEqual(["message", "process", "preview", "message"]);
    const previewItem = history.items[2];
    expect(previewItem?.type).toBe("preview");
    if (previewItem?.type === "preview") {
      expect(previewItem.preview.title).toBe("Splash animation");
      expect(previewItem.preview.artifactRef).toBe(ARTIFACT_REF);
    }

    const outline = buildSessionOutline(history.items, history.finalReplyIds, {
      messageText: message => message.content,
      userFallback: "User",
      assistantFallback: "Assistant",
      attachmentSummary: count => `${count} files`,
    });
    expect(outline).toHaveLength(1);
    expect(outline[0]?.memberIds).toContain("preview:t1");
  });

  it("renders a sandboxed iframe inline in SessionContent and updates height via postMessage", async () => {
    const messages: SessionMessage[] = [
      { id: "u1", role: "user", content: "展示交互预览" },
      {
        id: "t1",
        role: "tool",
        content: "render_html",
        tool: {
          name: "render_html",
          description: "Render preview: Interactive cards",
          status: "succeeded",
          preview: {
            artifactRef: ARTIFACT_REF,
            title: "Interactive cards",
            height: 300,
          },
        },
      },
      { id: "a1", role: "assistant", content: "点击卡片即可切换右侧实时效果。" },
    ];

    const { container } = render(
      <SessionContent session={{ id: "sess-1", title: "Demo", description: "", messages }} />,
    );

    const iframe = container.querySelector('iframe[title="Interactive cards"]') as HTMLIFrameElement | null;
    expect(iframe).toBeTruthy();
    if (!iframe) throw new Error("Expected preview iframe to render");
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    const src = new URL(iframe.getAttribute("src") ?? "", "http://localhost");
    expect(src.pathname).toBe("/api/sessions/sess-1/artifacts");
    expect(src.searchParams.get("mode")).toBe("embed");
    expect(src.searchParams.get("reference")).toBe(ARTIFACT_REF);
    expect(iframe.style.height).toBe("300px");

    const frameId = src.searchParams.get("frameId");
    expect(frameId).toBeTruthy();

    // Simulate resize event coming from the iframe window.
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        data: { type: "alphacode:preview:ready", frameId, height: 486 },
      }),
    );

    await waitFor(() => {
      expect(iframe.style.height).toBe("486px");
    });

    // Simulate a runtime script error notification.
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        data: { type: "alphacode:preview:error", frameId, message: "ReferenceError: foo is not defined" },
      }),
    );

    await waitFor(() => {
      expect(screen.getByText(/ReferenceError: foo is not defined/)).toBeTruthy();
    });
  });

  it("offers a Preview toggle on fenced html Markdown blocks backed by /api/html-preview", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "tok_12345678", url: "/api/html-preview/tok_12345678" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(
      <Markdown>{"```html\n<button>Click me</button>\n```"}</Markdown>,
    );

    // Code block renders text by default (no iframe until user clicks Preview).
    expect(container.querySelector("iframe")).toBeNull();
    const previewButton = screen.getByRole("button", { name: /preview|预览/i });
    fireEvent.click(previewButton);

    await waitFor(() => {
      const iframe = container.querySelector("iframe") as HTMLIFrameElement | null;
      expect(iframe).toBeTruthy();
      expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
      expect(iframe?.getAttribute("src")).toContain("/api/html-preview/tok_12345678");
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/html-preview",
      expect.objectContaining({ method: "POST" }),
    );
  });
});
