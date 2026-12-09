import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppProviders } from "@/components/providers";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionContent } from "@/features/sessions/session-content";
import type { Session } from "@/features/sessions/types";

function makeSession(): Session {
  return {
    id: "sess-rewind",
    title: "Rewind Test",
    description: "",
    status: "ready",
    historyLoaded: true,
    messages: [
      { id: "u1", sourceId: "src-u1", role: "user", content: "First prompt" },
      { id: "a1", sourceId: "src-a1", role: "assistant", content: "First reply" },
      { id: "u2", sourceId: "src-u2", role: "user", content: "Second prompt" },
      { id: "a2", sourceId: "src-a2", role: "assistant", content: "Second reply" },
    ],
  };
}

describe("SessionContent file checkpoint rewind dialog", () => {
  it("loads checkpoint preview, defaults to both when files exist, shows badges, and submits selected mode", async () => {
    const onLoadRewindPreview = vi.fn().mockResolvedValue({
      turns: [{ turnIndex: 1, files: ["src/app.ts", "src/new.ts"], fileCount: 2, editCount: 2, updatedAt: "2026-12-10T04:00:00.000Z" }],
      totalCheckpointedFiles: 2,
      preview: {
        targetTurnIndex: 1,
        totalFiles: 2,
        externallyModifiedCount: 1,
        files: [
          { path: "src/app.ts", action: "restore", editCount: 1, externallyModified: true, alreadyAtTarget: false },
          { path: "src/new.ts", action: "delete", editCount: 1, externallyModified: false, alreadyAtTarget: false },
        ],
      },
    });
    const onRewindAtMessage = vi.fn().mockResolvedValue({
      view: {} as never,
      rewoundPrompt: "",
      mode: "code",
      fileRestore: { restored: ["src/app.ts"], deleted: ["src/new.ts"], unchanged: [], skipped: [] },
    });

    render(
      <AppProviders>
        <TooltipProvider>
          <SessionContent
            session={makeSession()}
            canMutateHistory
            onLoadRewindPreview={onLoadRewindPreview}
            onRewindAtMessage={onRewindAtMessage}
          />
        </TooltipProvider>
      </AppProviders>,
    );

    const rewindButtons = screen.getAllByRole("button", { name: "回退并重新编辑" });
    fireEvent.click(rewindButtons[1]!);

    await waitFor(() => {
      expect(screen.getByText("src/app.ts")).toBeTruthy();
      expect(screen.getByText("src/new.ts")).toBeTruthy();
    });

    expect(onLoadRewindPreview).toHaveBeenCalledWith("src-u2", 1, expect.any(AbortSignal));
    expect(screen.getByText("已在外部修改")).toBeTruthy();
    expect(screen.getByText("还原")).toBeTruthy();
    expect(screen.getByText("删除新建")).toBeTruthy();

    // Defaults to "both" when checkpointed files exist
    const bothRadio = screen.getByRole("radio", { name: /对话与文件一起回退/ }) as HTMLInputElement;
    const codeRadio = screen.getByRole("radio", { name: /仅恢复文件/ }) as HTMLInputElement;
    expect(bothRadio.checked).toBe(true);
    expect(screen.getByRole("button", { name: "回退并恢复文件" })).toBeTruthy();

    // Switch to code-only restore
    fireEvent.click(codeRadio);
    expect(codeRadio.checked).toBe(true);
    const confirmCodeButton = screen.getByRole("button", { name: "仅恢复文件" });
    fireEvent.click(confirmCodeButton);

    await waitFor(() => {
      expect(onRewindAtMessage).toHaveBeenCalledWith("src-u2", 1, "code");
    });

    // Polite live status region announces restore summary
    expect(screen.getByRole("status").textContent).toContain("已还原 1 个文件");
  });

  it("disables code restore modes and defaults to conversation when no file checkpoints exist", async () => {
    const onLoadRewindPreview = vi.fn().mockResolvedValue({
      turns: [],
      totalCheckpointedFiles: 0,
      preview: { targetTurnIndex: 0, totalFiles: 0, externallyModifiedCount: 0, files: [] },
    });
    const onRewindAtMessage = vi.fn().mockResolvedValue({
      view: {} as never,
      rewoundPrompt: "First prompt",
      mode: "conversation",
    });

    render(
      <AppProviders>
        <TooltipProvider>
          <SessionContent
            session={makeSession()}
            canMutateHistory
            onLoadRewindPreview={onLoadRewindPreview}
            onRewindAtMessage={onRewindAtMessage}
          />
        </TooltipProvider>
      </AppProviders>,
    );

    const rewindButtons = screen.getAllByRole("button", { name: "回退并重新编辑" });
    fireEvent.click(rewindButtons[0]!);

    await waitFor(() => {
      expect(screen.getByText("此节点之后没有记录到 AlphaCode 文件编辑。")).toBeTruthy();
    });

    const bothRadio = screen.getByRole("radio", { name: /对话与文件一起回退/ }) as HTMLInputElement;
    const convRadio = screen.getByRole("radio", { name: /仅回退对话/ }) as HTMLInputElement;
    const codeRadio = screen.getByRole("radio", { name: /仅恢复文件/ }) as HTMLInputElement;
    expect(bothRadio.disabled).toBe(true);
    expect(codeRadio.disabled).toBe(true);
    expect(convRadio.checked).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "回退并编辑" }));
    await waitFor(() => {
      expect(onRewindAtMessage).toHaveBeenCalledWith("src-u1", 0, "conversation");
    });
  });
});
