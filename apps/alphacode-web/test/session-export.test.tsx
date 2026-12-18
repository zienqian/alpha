import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProviders } from "@/components/providers";
import { SessionExportDialog } from "@/features/sessions/session-export-dialog";
import { useSlashCommandPalette, type SlashPaletteAction } from "@/features/sessions/slash-command-palette";

function SlashPaletteProbe({ isLocal, onExecute }: { isLocal: boolean; onExecute: (action: SlashPaletteAction) => void }) {
  const palette = useSlashCommandPalette({
    draftText: "/exp",
    isLocal,
    busy: false,
    canSendCommand: true,
    canChangeSettings: true,
    canMutateHistory: true,
    interactionMode: "default",
    onExecute,
    onReplaceDraft: vi.fn(),
  });
  return (
    <div>
      {palette.items.map(item => (
        <button
          key={item.id}
          type="button"
          disabled={item.disabled}
          onClick={() => palette.selectItem(item)}
        >
          {item.name}
        </button>
      ))}
    </div>
  );
}

describe("SessionExportDialog & /export slash command", () => {
  beforeEach(() => {
    localStorage.setItem("alphacode-language-v1", "en");
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["en-US"] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads preview, switches format & toggles, copies transcript, and triggers download", async () => {
    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      const isJson = url.includes("format=json");
      const content = isJson
        ? JSON.stringify({ schemaVersion: 1, title: "Auth fix" }, null, 2)
        : "# Auth fix\n\n### User\n\nFix [REDACTED_API_KEY]";
      return new Response(content, {
        status: 200,
        headers: {
          "content-type": isJson ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8",
          "x-export-filename": isJson ? "auth-fix-2026-12-10.json" : "auth-fix-2026-12-10.md",
          "x-export-redacted": url.includes("redactSecrets=false") ? "0" : "2",
          "x-export-user-messages": "1",
          "x-export-assistant-messages": "1",
          "x-export-tool-calls": url.includes("includeTools=false") ? "0" : "3",
        },
      });
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:export-test");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    render(
      <AppProviders>
        <SessionExportDialog
          sessionId="sess-1"
          sessionTitle="Auth fix"
          onOpenChange={vi.fn()}
        />
      </AppProviders>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Export transcript preview").textContent).toContain("# Auth fix");
    });
    expect(screen.getByText("2 secrets redacted")).toBeTruthy();
    expect(screen.getByText("2 messages")).toBeTruthy();
    expect(screen.getByText("3 tools")).toBeTruthy();

    // Switch to JSON format
    fireEvent.click(screen.getByLabelText(/JSON \(\.json\)/));
    await waitFor(() => {
      expect(screen.getByLabelText("Export transcript preview").textContent).toContain('"schemaVersion": 1');
    });
    expect(requestedUrls.some(url => url.includes("format=json"))).toBe(true);

    // Turning off Include tool calls disables Include tool outputs
    const toolsSwitch = screen.getByRole("switch", { name: /Include tool calls/ });
    const outputsSwitch = screen.getByRole("switch", { name: /Include tool outputs/ });
    fireEvent.click(toolsSwitch);
    await waitFor(() => {
      expect(outputsSwitch.hasAttribute("disabled")).toBe(true);
      expect(screen.getByRole("button", { name: "Copy transcript" }).hasAttribute("disabled")).toBe(false);
    });
    expect(requestedUrls.some(url => url.includes("includeTools=false"))).toBe(true);

    // Copy to clipboard announces status
    fireEvent.click(screen.getByRole("button", { name: "Copy transcript" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("status").textContent).toContain("auth-fix-2026-12-10.json");

    // Download triggers blob link
    fireEvent.click(screen.getByRole("button", { name: "Download file" }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status").textContent).toContain("Downloaded auth-fix-2026-12-10.json.");
  });

  it("shows actionable retry alert when export fetch fails", async () => {
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ code: "INTERNAL_ERROR" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("# Recovered", {
        status: 200,
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "x-export-filename": "recovered.md",
        },
      });
    });

    render(
      <AppProviders>
        <SessionExportDialog sessionId="sess-err" onOpenChange={vi.fn()} />
      </AppProviders>,
    );

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Unable to generate export");
    });

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.getByLabelText("Export transcript preview").textContent).toContain("# Recovered");
    });
  });

  it("exposes /export in slash palette for saved sessions and disables it for local drafts", () => {
    const onExecute = vi.fn();
    const { rerender } = render(
      <AppProviders>
        <SlashPaletteProbe isLocal={true} onExecute={onExecute} />
      </AppProviders>,
    );

    const localBtn = screen.getByRole("button", { name: "export" });
    expect(localBtn.hasAttribute("disabled")).toBe(true);

    rerender(
      <AppProviders>
        <SlashPaletteProbe isLocal={false} onExecute={onExecute} />
      </AppProviders>,
    );

    const savedBtn = screen.getByRole("button", { name: "export" });
    expect(savedBtn.hasAttribute("disabled")).toBe(false);
    fireEvent.click(savedBtn);
    expect(onExecute).toHaveBeenCalledWith({ kind: "export" });
  });
});
