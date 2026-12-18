import { fireEvent, render, screen } from "./render";
import { describe, expect, it, vi } from "vitest";
import { CopyButton } from "@/components/copy-button";
import { TooltipProvider } from "@/components/ui/tooltip";

describe("CopyButton", () => {
  it("copies the source text and reports success", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render(<CopyButton value={"const a = 1;\nconst b = 2;"} />, { wrapper: TooltipProvider });
    fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
    expect(await screen.findByRole("button", { name: "已复制" })).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith("const a = 1;\nconst b = 2;");
  });

  it("ignores unavailable clipboard access without claiming success", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Denied"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render(<CopyButton value="hello" />, { wrapper: TooltipProvider });
    fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith("hello");
    expect(screen.getByRole("button", { name: "复制消息" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "已复制" })).toBeNull();
  });

  it("supports custom async onCopy handlers and honors false returns", async () => {
    const onCopy = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<CopyButton value="fallback" onCopy={onCopy} />, { wrapper: TooltipProvider });
    fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
    await Promise.resolve();
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "已复制" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
    expect(await screen.findByRole("button", { name: "已复制" })).toBeTruthy();
    expect(onCopy).toHaveBeenCalledTimes(2);
  });
});
