import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { AppProviders } from "@/components/providers";
import { languageStorageKey } from "@/i18n/provider";
import { ToolMessage } from "@/features/sessions/tool-message";
import type { SessionMessage } from "@/features/sessions/types";

describe("ToolMessage subagent cards", () => {
  beforeEach(() => {
    window.localStorage.setItem(languageStorageKey, "en");
  });

  it("renders live running explore subagent badge, active tool, and tool counter", () => {
    const message: SessionMessage = {
      id: "a1:c1",
      role: "tool",
      content: "delegate_task",
      tool: {
        name: "delegate_task",
        description: "Trace authentication middleware",
        descriptionSource: "model",
        target: "Trace authentication middleware",
        status: "running",
        subagent: {
          profile: "explore",
          status: "running",
          currentTool: "search",
          modelCalls: 1,
          toolCalls: 3,
        },
      },
    };
    render(
      <AppProviders>
        <ToolMessage message={message} active />
      </AppProviders>,
    );

    expect(screen.getByText("Explore")).toBeTruthy();
    expect(screen.getByText("Trace authentication middleware")).toBeTruthy();
    expect(screen.getByText("search · 3 tools")).toBeTruthy();
  });

  it("renders completed general subagent metrics including files edited, duration, tokens, limited warning, and clean summary", () => {
    const message: SessionMessage = {
      id: "a1:c2",
      role: "tool",
      content: "delegate_task",
      tool: {
        name: "delegate_task",
        description: "Refactor retry helper",
        descriptionSource: "model",
        target: "Refactor retry helper",
        status: "succeeded",
        output: "Updated packages/provider/src/http.ts and verified unit tests.",
        subagent: {
          profile: "general",
          status: "limited",
          modelCalls: 4,
          toolCalls: 7,
          filesChanged: 2,
          durationMs: 2400,
          totalTokens: 1850,
        },
      },
    };
    render(
      <AppProviders>
        <ToolMessage message={message} />
      </AppProviders>,
    );

    expect(screen.getByText("General")).toBeTruthy();
    expect(screen.getByText("Refactor retry helper")).toBeTruthy();
    expect(screen.getByText("7 tools · 2.4s · Turn limit reached")).toBeTruthy();
    expect(screen.getByText("4 turns")).toBeTruthy();
    expect(screen.getByText("2 files edited")).toBeTruthy();
    expect(screen.getByText("1.9K tokens")).toBeTruthy();
    expect(screen.getByText("Updated packages/provider/src/http.ts and verified unit tests.")).toBeTruthy();
  });

  it("renders localized Chinese subagent profile and metrics", () => {
    window.localStorage.setItem(languageStorageKey, "zh-CN");
    const message: SessionMessage = {
      id: "a1:c3",
      role: "tool",
      content: "delegate_task",
      tool: {
        name: "delegate_task",
        description: "排查路由权限",
        descriptionSource: "model",
        target: "排查路由权限",
        status: "succeeded",
        output: "已定位到权限拦截逻辑。",
        subagent: {
          profile: "explore",
          status: "completed",
          modelCalls: 2,
          toolCalls: 4,
          durationMs: 1200,
        },
      },
    };
    render(
      <AppProviders>
        <ToolMessage message={message} />
      </AppProviders>,
    );

    expect(screen.getByText("只读探索")).toBeTruthy();
    expect(screen.getByText("4 次工具 · 1.2s")).toBeTruthy();
    expect(screen.getByText("2 轮模型")).toBeTruthy();
  });
});
