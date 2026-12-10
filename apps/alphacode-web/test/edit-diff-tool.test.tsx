import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { AppProviders } from "@/components/providers";
import { languageStorageKey } from "@/i18n/provider";
import { ToolMessage } from "@/features/sessions/tool-message";
import type { SessionMessage } from "@/features/sessions/types";

describe("ToolMessage inline edit diff preview", () => {
  beforeEach(() => {
    window.localStorage.setItem(languageStorageKey, "en");
  });

  it("renders inline diff stats, multi-edit badge, adaptive match badge, and color+sign diff lines", () => {
    const message: SessionMessage = {
      id: "a1:e1",
      role: "tool",
      content: "edit_file",
      tool: {
        name: "edit_file",
        description: "Edit file: src/app.ts",
        descriptionSource: "fallback",
        target: "src/app.ts",
        path: "src/app.ts",
        status: "succeeded",
        summaryCode: "FILE_UPDATED",
        output: "File updated (2 edits, indent-flexible).",
        diff: {
          added: 3,
          removed: 2,
          edits: 2,
          matchStrategy: "indent-flexible",
          truncated: true,
          lines: [
            { kind: "remove", text: "import { a } from './a';" },
            { kind: "add", text: "import { b } from './b';" },
            { kind: "context", text: "…" },
            { kind: "remove", text: "return a();" },
            { kind: "add", text: "const next = b();" },
            { kind: "add", text: "return next;" },
          ],
        },
      },
    };
    render(
      <AppProviders>
        <ToolMessage message={message} />
      </AppProviders>,
    );

    expect(screen.getByText("Edit file: src/app.ts")).toBeTruthy();
    expect(screen.getByText("+3")).toBeTruthy();
    expect(screen.getByText("-2")).toBeTruthy();
    expect(screen.getByText("2 edits")).toBeTruthy();
    expect(screen.getByText("Indentation-matched")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Diff preview" })).toBeTruthy();
    expect(screen.getByText("const next = b();")).toBeTruthy();
    expect(screen.getByText("Diff preview truncated.")).toBeTruthy();
    // Redundant generic "File updated." output block is omitted when rich diff preview is shown.
    expect(screen.queryByText("File updated.")).toBeNull();
  });

  it("renders structured failure diagnostics on failed edit_file calls", () => {
    const message: SessionMessage = {
      id: "a1:e2",
      role: "tool",
      content: "edit_file",
      tool: {
        name: "edit_file",
        description: "Edit file: src/app.ts",
        descriptionSource: "fallback",
        target: "src/app.ts",
        path: "src/app.ts",
        status: "failed",
        errorCode: "TEXT_NOT_UNIQUE",
        error: "TEXT_NOT_UNIQUE",
        output: "Matched 2 times (lines 10, 24)\nInclude more surrounding lines.",
        diff: {
          added: 1,
          removed: 1,
          lines: [
            { kind: "remove", text: "return value;" },
            { kind: "add", text: "return next;" },
          ],
        },
      },
    };
    render(
      <AppProviders>
        <ToolMessage message={message} />
      </AppProviders>,
    );

    expect(screen.getByText(/Matched 2 times \(lines 10, 24\)/)).toBeTruthy();
    expect(screen.getByText("TEXT_NOT_UNIQUE")).toBeTruthy();
  });

  it("renders localized Chinese multi-edit and adaptive match labels", () => {
    window.localStorage.setItem(languageStorageKey, "zh-CN");
    const message: SessionMessage = {
      id: "a1:e3",
      role: "tool",
      content: "edit_file",
      tool: {
        name: "edit_file",
        description: "Edit file: src/app.ts",
        descriptionSource: "fallback",
        target: "src/app.ts",
        path: "src/app.ts",
        status: "succeeded",
        summaryCode: "FILE_UPDATED",
        diff: {
          added: 2,
          removed: 1,
          edits: 3,
          matchStrategy: "line-trimmed",
          lines: [
            { kind: "remove", text: "old()" },
            { kind: "add", text: "next()" },
          ],
        },
      },
    };
    render(
      <AppProviders>
        <ToolMessage message={message} />
      </AppProviders>,
    );

    expect(screen.getByText("3 处修改")).toBeTruthy();
    expect(screen.getByText("空白自适应匹配")).toBeTruthy();
    expect(screen.getByRole("region", { name: "变更预览" })).toBeTruthy();
  });
});
