import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProviders } from "@/components/providers";
import { TooltipProvider } from "@/components/ui/tooltip";
import { detectSessionBrowserActivity, detectSessionDevServerUrls } from "@/features/sessions/browser-api";
import { WorkspaceBrowserSidebar } from "@/features/sessions/workspace-browser-sidebar";
import { SessionWorkspaceProvider, useWorkspaceDrafts } from "@/features/sessions/workspace-state";
import { BrowserRouter } from "react-router";

const tinyJpegBase64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

function DraftProbe({ sessionId }: { sessionId: string }) {
  const { drafts } = useWorkspaceDrafts(sessionId);
  const current = drafts[sessionId];
  return (
    <output data-testid="draft-probe">
      {JSON.stringify({
        text: current?.text ?? "",
        attachmentCount: current?.attachments.length ?? 0,
      })}
    </output>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Live browser side panel", () => {
  it("detects active, running, and closed agent-browser tool activity cleanly", () => {
    expect(detectSessionBrowserActivity([]).hasActivity).toBe(false);
    expect(detectSessionBrowserActivity([
      {
        id: "m1",
        role: "tool",
        text: "",
        tool: {
          name: "run_command",
          target: "agent-browser --version",
          description: "Check version",
          command: "agent-browser --version",
          status: "succeeded",
        },
      },
    ]).hasActivity).toBe(false);

    const running = detectSessionBrowserActivity([
      {
        id: "m2",
        role: "tool",
        text: "",
        tool: {
          name: "run_command",
          target: "agent-browser open http://localhost:3000",
          description: "Open dev server",
          command: "agent-browser open http://localhost:3000",
          status: "running",
        },
      },
    ]);
    expect(running.hasActivity).toBe(true);
    expect(running.active).toBe(true);
    expect(running.runningCommand).toBe("agent-browser open http://localhost:3000");

    const closed = detectSessionBrowserActivity([
      {
        id: "m3",
        role: "tool",
        text: "",
        tool: {
          name: "run_command",
          target: "agent-browser close",
          description: "Close browser",
          command: "agent-browser close",
          status: "succeeded",
        },
      },
    ]);
    expect(closed.hasActivity).toBe(true);
    expect(closed.active).toBe(false);
  });

  it("streams live frames, forwards input, opens inline element comments, captures screenshots, and inspects console errors", async () => {
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    const encoder = new TextEncoder();

    const baseStatus = {
      sessionId: "s-live",
      browserSessionName: "alphacode-s-live",
      streamPort: 19223,
      active: true,
      state: "live",
      url: "http://localhost:3000/home",
      title: "Demo App",
      lastCommand: "click @e4",
      viewport: { width: 1280, height: 720 },
      hasFrame: true,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      requests.push({ url, method, body });

      if (url.endsWith("/browser/stream")) {
        const event = {
          type: "frame",
          frame: {
            data: tinyJpegBase64,
            seq: 1,
            metadata: { deviceWidth: 1280, deviceHeight: 720 },
          },
          status: baseStatus,
        };
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      }

      if (url.endsWith("/browser/action")) {
        if (body?.action === "inspect") {
          return Response.json({
            ...baseStatus,
            inspected: {
              tag: "button",
              id: "cta",
              text: "Increment Counter",
              selector: "#cta",
              url: "http://localhost:3000/home",
              rect: { x: 200, y: 140, width: 180, height: 40 },
              styles: { fontSize: "14px", backgroundColor: "rgb(15, 23, 42)" },
            },
          });
        }
        if (body?.action === "console") {
          return Response.json({
            ...baseStatus,
            consoleEntries: [
              { level: "error", text: "ReferenceError: foo is not defined", source: "pageerror" },
              { level: "log", text: "Mounted dashboard", source: "console" },
            ],
          });
        }
        return Response.json({
          ...baseStatus,
          url: "http://localhost:5173/",
          title: "Preview",
        });
      }

      return Response.json({ ok: true });
    });

    const onClose = vi.fn();
    render(
      <BrowserRouter>
        <AppProviders>
          <TooltipProvider>
            <SessionWorkspaceProvider>
              <WorkspaceBrowserSidebar open sessionId="s-live" onClose={onClose} />
              <DraftProbe sessionId="s-live" />
            </SessionWorkspaceProvider>
          </TooltipProvider>
        </AppProviders>
      </BrowserRouter>,
    );

    const img = await screen.findByRole("img", { name: "Demo App" });
    expect(img.getAttribute("src")).toContain("data:image/jpeg;base64,");

    // Compact URL displayed inside the single-row Codex address bar
    const urlInput = screen.getByRole("textbox", { name: "地址栏" });
    expect((urlInput as HTMLInputElement).value).toBe("localhost:3000/home");
    fireEvent.focus(urlInput);
    fireEvent.change(urlInput, { target: { value: "localhost:5173" } });
    const form = urlInput.closest("form");
    expect(form).toBeTruthy();
    if (form) fireEvent.submit(form);

    await waitFor(() => {
      expect(requests.some(req => req.url.endsWith("/browser/action") && (req.body as { action?: string })?.action === "navigate")).toBe(true);
    });

    // Direct mouse interaction forwards scaled coordinates immediately
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      right: 640,
      bottom: 360,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.mouseDown(img, { clientX: 320, clientY: 180, button: 0 });
    await waitFor(() => {
      expect(requests.some(req =>
        req.url.endsWith("/browser/input")
        && (req.body as { type?: string; x?: number; y?: number })?.type === "input_mouse"
        && (req.body as { x?: number }).x === 640
        && (req.body as { y?: number }).y === 360,
      )).toBe(true);
    });

    // Codex inline visual comment flow: activate Comment Mode -> click element -> type note -> send to chat
    fireEvent.click(screen.getByRole("button", { name: "批注页面元素" }));
    expect(screen.getByText("点击页面任意元素添加批注")).toBeTruthy();
    fireEvent.mouseDown(img, { clientX: 160, clientY: 90, button: 0 });

    const commentBox = await screen.findByPlaceholderText("输入想要修改的地方…");
    fireEvent.change(commentBox, { target: { value: "Make this button green" } });
    fireEvent.click(screen.getByRole("button", { name: "发到对话" }));

    await waitFor(() => {
      const probe = JSON.parse(screen.getByTestId("draft-probe").textContent ?? "{}") as { text: string; attachmentCount: number };
      expect(probe.text).toContain("#cta");
      expect(probe.text).toContain("Make this button green");
      expect(probe.attachmentCount).toBe(1);
    });

    // Console drawer loads real console/page errors and allows sending them to chat
    fireEvent.click(screen.getByRole("button", { name: "切换控制台" }));
    expect(await screen.findByText("ReferenceError: foo is not defined")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "发送错误到对话" }));

    await waitFor(() => {
      const probe = JSON.parse(screen.getByTestId("draft-probe").textContent ?? "{}") as { text: string };
      expect(probe.text).toContain("ReferenceError: foo is not defined");
    });
  });

  it("discovers session dev-server URLs and exposes Takeover / Resume Agent handoff controls", async () => {
    const detected = detectSessionDevServerUrls([
      {
        id: "cmd-1",
        role: "tool",
        text: "",
        tool: {
          name: "run_command",
          description: "Start dev server",
          command: "bun run dev",
          output: "  ➜  Local:   http://localhost:5173/\n  ➜  API:     http://127.0.0.1:4000/api",
          status: "succeeded",
        },
      },
      {
        id: "cmd-2",
        role: "tool",
        text: "",
        tool: {
          name: "run_command",
          description: "Duplicate & high port",
          command: "curl http://localhost:5173/ http://localhost:29999/ignore",
          status: "succeeded",
        },
      },
    ]);
    expect(detected).toEqual(["localhost:5173", "localhost:4000/api"]);

    // Mock browser status & SSE so empty state renders detected dev-server chips,
    // then a live status switches to live mode where Resume Agent is offered.
    let liveMode = false;
    const encoder = new TextEncoder();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/browser/stream")) {
        return new Response(new ReadableStream({
          start(controller) {
            const payload = liveMode
              ? {
                type: "status",
                status: {
                  sessionId: "s-handoff",
                  state: "live",
                  url: "http://localhost:5173/login",
                  title: "Login",
                  viewport: { width: 1280, height: 720 },
                  consoleErrorCount: 0,
                },
              }
              : {
                type: "status",
                status: {
                  sessionId: "s-handoff",
                  state: "idle",
                  viewport: { width: 1280, height: 720 },
                  consoleErrorCount: 0,
                },
              };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          },
        }), { headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.endsWith("/browser/status")) {
        return Response.json({
          sessionId: "s-handoff",
          state: liveMode ? "live" : "idle",
          ...(liveMode ? { url: "http://localhost:5173/login", title: "Login" } : {}),
          viewport: { width: 1280, height: 720 },
          consoleErrorCount: 0,
        });
      }
      return Response.json({ ok: true });
    });

    const onCancelRun = vi.fn();
    const onResumeAgent = vi.fn();
    const devCmd = {
      id: "cmd-dev",
      role: "tool" as const,
      text: "",
      tool: {
        name: "run_command",
        description: "Start Vite",
        command: "bun run dev",
        output: "Local: http://localhost:5173/",
        status: "succeeded",
      },
    };
    const browseCmd = {
      id: "cmd-browse",
      role: "tool" as const,
      text: "",
      tool: {
        name: "run_command",
        description: "Open page",
        command: "agent-browser open http://localhost:5173",
        status: "running",
      },
    };

    const view = render(
      <BrowserRouter>
        <AppProviders>
          <TooltipProvider>
            <SessionWorkspaceProvider>
              <WorkspaceBrowserSidebar
                open
                sessionId="s-handoff"
                onClose={vi.fn()}
                messages={[devCmd, browseCmd]}
                busy
                onCancelRun={onCancelRun}
                canCancelRun
                onResumeAgent={onResumeAgent}
                canResumeAgent={false}
              />
            </SessionWorkspaceProvider>
          </TooltipProvider>
        </AppProviders>
      </BrowserRouter>,
    );

    // Detected session server URL appears in empty state
    expect(await screen.findByText("检测到的本会话服务")).toBeTruthy();
    expect(screen.getByRole("button", { name: "localhost:5173" })).toBeTruthy();

    // While agent controls browser, Takeover button pauses/cancels the run
    const takeoverBtn = screen.getByRole("button", { name: "暂停接管" });
    fireEvent.click(takeoverBtn);
    expect(onCancelRun).toHaveBeenCalledTimes(1);

    // Once browser is live and agent is idle, Resume button hands back to agent with current URL
    liveMode = true;
    view.rerender(
      <BrowserRouter>
        <AppProviders>
          <TooltipProvider>
            <SessionWorkspaceProvider>
              <WorkspaceBrowserSidebar
                open
                sessionId="s-handoff-live"
                onClose={vi.fn()}
                messages={[devCmd, { ...browseCmd, tool: { ...browseCmd.tool, status: "succeeded" } }]}
                busy={false}
                onCancelRun={onCancelRun}
                canCancelRun={false}
                onResumeAgent={onResumeAgent}
                canResumeAgent
              />
            </SessionWorkspaceProvider>
          </TooltipProvider>
        </AppProviders>
      </BrowserRouter>,
    );

    const resumeBtn = await screen.findByRole("button", { name: "已完成，交还继续" });
    fireEvent.click(resumeBtn);
    expect(onResumeAgent).toHaveBeenCalledTimes(1);
    expect(onResumeAgent.mock.calls[0]?.[0]).toContain("localhost:5173/login");
  });
});
