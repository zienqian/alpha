import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { AppProviders } from "@/components/providers";
import { languageStorageKey } from "@/i18n/provider";
import { ToolMessage } from "@/features/sessions/tool-message";
import type { SessionMessage } from "@/features/sessions/types";

describe("ToolMessage status and output notices", () => {
  beforeEach(() => {
    window.localStorage.setItem(languageStorageKey, "zh-CN");
  });

  it("renders nothing below the output block for structured tool calls (no duplicate status or footer truncation text)", () => {
    const message: SessionMessage = {
      id: "a1:s1",
      role: "tool",
      content: "readSkill",
      note: "Completed",
      noteCode: "succeeded",
      tool: {
        name: "readSkill",
        description: "Read skill: ui-research",
        descriptionSource: "fallback",
        target: "ui-research",
        path: "C:\\work\\alpha\\.agents\\skills\\ui-research\\SKILL.md",
        status: "succeeded",
        output: "# Researching UI\n\nFollow the guide.",
        outputLines: ["# Researching UI", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7"],
        truncated: true,
        outputIncomplete: true,
        omittedLines: 12,
      },
    };
    const { container } = render(
      <AppProviders>
        <ToolMessage message={message} />
      </AppProviders>,
    );

    // Status appears only once in the summary header.
    expect(screen.getAllByText("已完成")).toHaveLength(1);
    // Omitted line indicator remains inline inside the code block itself.
    expect(screen.getByText(/… 省略 12 行 …/)).toBeTruthy();
    // No extra footer paragraphs are rendered below the code block.
    expect(container.querySelectorAll("details > div > p")).toHaveLength(0);
    expect(screen.queryByText(/输出不完整/)).toBeNull();
  });

  it("still renders message.note for fallback tool messages without structured tool metadata", () => {
    const fallbackMessage: SessionMessage = {
      id: "a1:legacy",
      role: "tool",
      content: "custom_tool",
      note: "Legacy status note",
    };
    render(
      <AppProviders>
        <ToolMessage message={fallbackMessage} />
      </AppProviders>,
    );

    expect(screen.getByText("Legacy status note")).toBeTruthy();
  });
});
