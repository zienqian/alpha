import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppProviders } from "@/components/providers";
import { SessionApproval } from "@/features/sessions/session-approval";

describe("SessionApproval", () => {
  it("renders a session prefix approval action when suggestedRule is provided and passes scope + rule", () => {
    const onAnswer = vi.fn();
    const onAllowAuto = vi.fn();

    render(
      <AppProviders>
        <SessionApproval
          approval={{
            name: "run_command",
            suggestedRule: "run_command(bun test *)",
            preview: {
              type: "command",
              shell: "pwsh",
              cwd: "/repo",
              command: "bun test packages/adk",
            },
          }}
          disabled={false}
          onAnswer={onAnswer}
          onAllowAuto={onAllowAuto}
        />
      </AppProviders>,
    );

    const sessionButton = screen.getByRole("button", { name: /bun test \*/ });
    expect(sessionButton).toBeTruthy();
    expect(sessionButton.getAttribute("title")).toContain("run_command(bun test *)");

    fireEvent.click(sessionButton);
    expect(onAnswer).toHaveBeenCalledWith(true, {
      scope: "session",
      rule: "run_command(bun test *)",
    });

    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    expect(onAnswer).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onAnswer).toHaveBeenCalledWith(false);
  });

  it("omits the session rule action when no safe suggestedRule is available", () => {
    const onAnswer = vi.fn();

    render(
      <AppProviders>
        <SessionApproval
          approval={{
            name: "run_command",
            preview: {
              type: "command",
              shell: "sh",
              cwd: "/repo",
              command: "bun test && rm -rf tmp",
            },
          }}
          disabled={false}
          onAnswer={onAnswer}
        />
      </AppProviders>,
    );

    expect(screen.queryByRole("button", { name: /本次会话允许/ })).toBeNull();
    expect(screen.getByRole("button", { name: "允许一次" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeTruthy();
  });
});
