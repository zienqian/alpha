import { fireEvent, render as renderUI, screen, waitFor } from "./render";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Markdown } from "@/components/markdown";
import { splitMarkdownAndUiBlocks } from "@/components/intelligent-ui/split-iui-blocks";
import { isAllowedIuiUrl } from "@/components/intelligent-ui/intelligent-ui-renderer";
import { SessionContent } from "@/features/sessions/session-content";
import type { SessionMessage } from "@/features/sessions/types";

const render = (ui: ReactElement) => renderUI(ui, { wrapper: TooltipProvider });

describe("splitMarkdownAndUiBlocks", () => {
  it("returns a single markdown segment when no ```iui fence is present", () => {
    const md = "Hello\n\n```ts\nconst x = 1;\n```\n\n```html\n<div>hi</div>\n```";
    expect(splitMarkdownAndUiBlocks(md)).toEqual([{ type: "markdown", content: md }]);
  });

  it("splits closed ```iui blocks while preserving surrounding prose and other code fences", () => {
    const md = [
      "Before text.",
      "",
      "```iui",
      "<state count={1} />",
      "<card><text>{count}</text></card>",
      "```",
      "",
      "```ts",
      "const keep = true;",
      "```",
      "",
      "```iui",
      "<badge>Second</badge>",
      "```",
    ].join("\n");

    const segments = splitMarkdownAndUiBlocks(md);
    expect(segments).toHaveLength(4);
    expect(segments[0]).toEqual({ type: "markdown", content: "Before text.\n" });
    expect(segments[1]).toEqual({
      type: "iui",
      content: "<state count={1} />\n<card><text>{count}</text></card>",
      closed: true,
      blockIndex: 0,
    });
    expect(segments[2]?.type).toBe("markdown");
    expect(segments[2]?.content).toContain("const keep = true;");
    expect(segments[3]).toEqual({
      type: "iui",
      content: "<badge>Second</badge>",
      closed: true,
      blockIndex: 1,
    });
  });

  it("recognizes an unclosed trailing ```iui fence while streaming", () => {
    const partial = "Streaming intro:\n\n```iui\n<state n={5} />\n<card><text>Value: {n}</text>";
    const segments = splitMarkdownAndUiBlocks(partial);
    expect(segments).toEqual([
      { type: "markdown", content: "Streaming intro:\n" },
      {
        type: "iui",
        content: "<state n={5} />\n<card><text>Value: {n}</text>",
        closed: false,
        blockIndex: 0,
      },
    ]);
  });
});

describe("isAllowedIuiUrl", () => {
  it("permits safe links and media while blocking script protocols", () => {
    expect(isAllowedIuiUrl("https://example.com/docs", "link")).toBe(true);
    expect(isAllowedIuiUrl("src/app.ts", "link")).toBe(true);
    expect(isAllowedIuiUrl("javascript:alert(1)", "link")).toBe(false);
    expect(isAllowedIuiUrl("data:text/html,<script>1</script>", "media")).toBe(false);
    expect(isAllowedIuiUrl("data:image/png;base64,AAAA", "media")).toBe(true);
  });
});

describe("Inline Intelligent UI rendering", () => {
  it("renders ```iui blocks natively inside assistant replies, updates local state, and dispatches send() to SessionContent", async () => {
    const onSendMessage = vi.fn();
    const onPrefillMessage = vi.fn();
    const messages: SessionMessage[] = [
      { id: "u1", role: "user", content: "```iui\n<badge>User raw code</badge>\n```" },
      {
        id: "a1",
        role: "assistant",
        content: [
          "Here is an interactive counter:",
          "",
          "```iui",
          "<state count={2} />",
          "<card padding={4} gap={2}>",
          "  <text>Current count: {count}</text>",
          "  <row gap={2}>",
          "    <Button on:click={count += 1}>Increment</Button>",
          "    <Button variant=\"solid\" on:click={send(\"Use count \" + count)}>Apply count</Button>",
          "  </row>",
          "</card>",
          "```",
        ].join("\n"),
      },
    ];

    const { container } = render(
      <SessionContent
        session={{ id: "sess-iui", title: "IUI Demo", description: "", messages }}
        onSendMessage={onSendMessage}
        onPrefillMessage={onPrefillMessage}
      />,
    );

    // Assistant block renders natively (no iframe) and user message does NOT execute ```iui.
    await waitFor(() => {
      expect(screen.getByText("Current count: 2")).toBeTruthy();
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelectorAll('[data-slot="intelligent-ui-block"]')).toHaveLength(1);

    // Interactive local state update without round-trip to LLM.
    fireEvent.click(await screen.findByRole("button", { name: "Increment" }));
    await waitFor(() => {
      expect(screen.getByText("Current count: 3")).toBeTruthy();
    });

    // Action handback sends the updated state back to the conversation.
    fireEvent.click(await screen.findByRole("button", { name: "Apply count" }));
    await waitFor(() => {
      expect(onSendMessage).toHaveBeenCalledWith("Use count 3");
    });
  });

  it("prefills instead of sending when session is busy, and supports viewing raw IUI source", async () => {
    const onSendMessage = vi.fn();
    const onPrefillMessage = vi.fn();
    const messages: SessionMessage[] = [
      {
        id: "a1",
        role: "assistant",
        content: "```iui\n<card><Button on:click={send(\"Next step\")}>Run next</Button></card>\n```",
      },
    ];

    render(
      <SessionContent
        session={{ id: "sess-busy", title: "Busy Demo", description: "", messages }}
        busy
        onSendMessage={onSendMessage}
        onPrefillMessage={onPrefillMessage}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Run next" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Run next" }));
    expect(onSendMessage).not.toHaveBeenCalled();
    expect(onPrefillMessage).toHaveBeenCalledWith("Next step");

    // Toggle to source viewer.
    fireEvent.click(screen.getByRole("button", { name: /source|源码/i }));
    await waitFor(() => {
      expect(screen.getByText("IUI")).toBeTruthy();
    });
  });

  it("renders unclosed streaming ```iui blocks progressively without throwing", async () => {
    const { rerender } = render(
      <Markdown streaming enableIntelligentUi>
        {"Intro\n\n```iui\n<state v={10} />\n<card><text>Live value: {v}</text>"}
      </Markdown>,
    );

    await waitFor(() => {
      expect(screen.getByText("Live value: 10")).toBeTruthy();
    });

    rerender(
      <Markdown streaming={false} enableIntelligentUi>
        {"Intro\n\n```iui\n<state v={10} />\n<card><text>Live value: {v}</text><badge>Done</badge></card>\n```"}
      </Markdown>,
    );

    await waitFor(() => {
      expect(screen.getByText("Done")).toBeTruthy();
    });
  });
});
