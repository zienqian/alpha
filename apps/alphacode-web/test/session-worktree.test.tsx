import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProviders } from "@/components/providers";
import { SessionWorktreeBar } from "@/features/sessions/session-worktree-bar";
import { groupSessions } from "@/features/sessions/types";

const baseWorktree = {
  path: "/tmp/worktrees/proj/feat-auth",
  branch: "alphacode/feat-auth",
  baseBranch: "main",
  baseCommit: "abc1234",
  repoRoot: "/repo/alpha",
  createdAt: "2026-12-10T06:00:00.000Z",
};

describe("SessionWorktreeBar & worktree session grouping", () => {
  beforeEach(() => {
    localStorage.setItem("alphacode-language-v1", "en");
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["en-US"] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves parent project path in groupSessions when sessions use isolated worktree paths", () => {
    const folders = groupSessions(
      [
        {
          id: "s-wt",
          projectId: "proj-1",
          workspaceRoot: "/tmp/worktrees/proj/feat-auth",
          title: "Auth refactor",
          updatedAt: "2026-12-10T06:05:00.000Z",
          status: "ready",
          worktree: baseWorktree,
        },
      ],
      [
        {
          projectId: "proj-1",
          workspaceRoot: "/repo/alpha",
          name: "alpha",
        },
      ],
    );

    expect(folders).toHaveLength(1);
    expect(folders[0]?.path).toBe("/repo/alpha");
    expect(folders[0]?.sessions[0]?.worktree?.branch).toBe("alphacode/feat-auth");
  });

  it("shows live worktree status, triggers diff review, and merges with cleanup confirmation", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/sessions/s-wt/worktree") && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            worktree: baseWorktree,
            status: {
              exists: true,
              branch: "alphacode/feat-auth",
              baseBranch: "main",
              repoBranch: "main",
              dirtyFiles: 2,
              aheadCount: 1,
              merged: false,
              cleanedUp: false,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/sessions/s-wt/worktree/merge") && init?.method === "POST") {
        const updatedWorktree = {
          ...baseWorktree,
          mergedAt: "2026-12-10T06:10:00.000Z",
          cleanedUpAt: "2026-12-10T06:10:00.000Z",
        };
        return new Response(
          JSON.stringify({
            worktree: updatedWorktree,
            status: {
              exists: false,
              branch: "alphacode/feat-auth",
              baseBranch: "main",
              repoBranch: "main",
              dirtyFiles: 0,
              aheadCount: 0,
              merged: true,
              cleanedUp: true,
            },
            result: {
              merged: true,
              alreadyUpToDate: false,
              autoCommitted: true,
              cleanedUp: true,
              targetBranch: "main",
              mergeCommit: "def5678",
            },
            view: {
              instanceId: "inst-1",
              sequence: 2,
              modelId: "test-model",
              skills: [],
              session: {
                id: "s-wt",
                projectId: "proj-1",
                workspaceRoot: "/repo/alpha",
                title: "Auth refactor",
                updatedAt: "2026-12-10T06:10:00.000Z",
                status: "ready",
                worktree: updatedWorktree,
              },
              state: {
                sessionTitle: "Auth refactor",
                messages: [],
                busy: false,
                closing: false,
                canSend: true,
                status: "Ready",
                phase: "idle",
                permissionMode: "ask",
                settingsSaving: false,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const onOpenDiff = vi.fn();
    render(
      <AppProviders>
        <SessionWorktreeBar
          sessionId="s-wt"
          worktree={baseWorktree}
          busy={false}
          onOpenDiff={onOpenDiff}
        />
      </AppProviders>,
    );

    await waitFor(() => {
      expect(screen.getByText("2 dirty")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /alphacode\/feat-auth/i }));

    await waitFor(() => {
      expect(screen.getByText("2 uncommitted files")).toBeTruthy();
      expect(screen.getByText("1 commit ahead")).toBeTruthy();
    });

    // Review diff action opens diff sidebar
    fireEvent.click(screen.getByRole("button", { name: "Review diff" }));
    expect(onOpenDiff).toHaveBeenCalledTimes(1);

    // Reopen popover and perform two-step merge
    fireEvent.click(screen.getByRole("button", { name: /alphacode\/feat-auth/i }));
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    expect(screen.getByRole("checkbox")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Merge changes" }));

    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("Merged alphacode/feat-auth into main.");
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/sessions/s-wt/worktree/merge",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("displays actionable error alert when merge fails due to dirty target checkout", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/sessions/s-wt2/worktree") && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            worktree: baseWorktree,
            status: {
              exists: true,
              branch: "alphacode/feat-auth",
              baseBranch: "main",
              repoBranch: "main",
              dirtyFiles: 1,
              aheadCount: 0,
              merged: false,
              cleanedUp: false,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/sessions/s-wt2/worktree/merge") && init?.method === "POST") {
        return new Response(
          JSON.stringify({ code: "WORKTREE_TARGET_DIRTY" }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    });

    render(
      <AppProviders>
        <SessionWorktreeBar
          sessionId="s-wt2"
          worktree={baseWorktree}
          busy={false}
          onOpenDiff={() => undefined}
        />
      </AppProviders>,
    );

    fireEvent.click(screen.getByRole("button", { name: /alphacode\/feat-auth/i }));
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    fireEvent.click(screen.getByRole("button", { name: "Merge changes" }));

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("uncommitted tracked changes");
    });
  });
});
