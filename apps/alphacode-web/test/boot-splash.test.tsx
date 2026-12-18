import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BootSplashGate } from "@/components/boot-splash";
import type { DesktopBackendStatus } from "@/components/desktop-titlebar";
import { AppProviders } from "@/components/providers";

function mountSplashElement() {
  const splash = document.createElement("div");
  splash.id = "app-boot-splash";
  splash.dataset.state = "visible";
  const caption = document.createElement("div");
  caption.id = "app-boot-caption";
  splash.append(caption);
  document.body.append(splash);
  return splash;
}

describe("BootSplashGate", () => {
  const originalDesktop = window.alphacodeDesktop;

  beforeEach(() => {
    document.getElementById("app-boot-splash")?.remove();
    window.alphacodeDesktop = undefined;
  });

  afterEach(() => {
    document.getElementById("app-boot-splash")?.remove();
    window.alphacodeDesktop = originalDesktop;
  });

  it("keeps the splash visible until desktop backend and initial workspace queries are ready", async () => {
    const splash = mountSplashElement();
    let listener: ((status: DesktopBackendStatus) => void) | undefined;
    window.alphacodeDesktop = {
      platform: "win32",
      setAppearance: vi.fn(),
      getBackendStatus: vi.fn().mockResolvedValue({ state: "starting" }),
      onBackendStatus: fn => {
        listener = fn;
        return () => { listener = undefined; };
      },
    };

    const { rerender } = render(
      <AppProviders>
        <BootSplashGate ready={false} />
      </AppProviders>,
    );

    expect(splash.dataset.state).toBe("visible");

    // Backend ready alone does not dismiss while initial queries are still pending.
    listener?.({ state: "ready" });
    await waitFor(() => expect(window.alphacodeDesktop?.getBackendStatus).toHaveBeenCalledTimes(1));
    expect(splash.dataset.state).toBe("visible");

    // Once initial queries settle, the splash transitions to hidden.
    rerender(
      <AppProviders>
        <BootSplashGate ready={true} />
      </AppProviders>,
    );
    await waitFor(() => expect(splash.dataset.state).toBe("hidden"));
  });

  it("renders an in-window error recovery overlay and recovers on retry", async () => {
    const splash = mountSplashElement();
    const retryBackend = vi.fn().mockResolvedValue({ state: "ready" } satisfies DesktopBackendStatus);
    const quit = vi.fn();
    window.alphacodeDesktop = {
      platform: "win32",
      setAppearance: vi.fn(),
      getBackendStatus: vi.fn().mockResolvedValue({ state: "error", code: "SERVER_START_FAILED" }),
      onBackendStatus: () => () => undefined,
      retryBackend,
      quit,
    };

    render(
      <AppProviders>
        <BootSplashGate ready={true} />
      </AppProviders>,
    );

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("无法启动本地工作区")).toBeTruthy();
    expect(splash.dataset.state).toBe("visible");

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(retryBackend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await waitFor(() => expect(splash.dataset.state).toBe("hidden"));
  });
});
