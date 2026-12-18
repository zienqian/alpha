import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ErrorBoundary, isChunkLoadError } from "@/components/error-boundary";
import { loadHighlighter } from "@/lib/highlighter";
import { stepIcon } from "@/features/traces/format";
import { TraceIcon } from "@/features/traces/icons";
import { formatBucketShortDate, formatBucketTableDate } from "@/features/usage/api";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function ExplodingChild({ shouldThrow, message = "Boom" }: { shouldThrow: boolean; message?: string }) {
  if (shouldThrow) {
    throw new Error(message);
  }
  return <div>Healthy content</div>;
}

describe("ErrorBoundary", () => {
  it("catches render errors and recovers via Retry", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let broken = true;
    function DynamicChild() {
      if (broken) throw new Error("Boom");
      return <div>Healthy content</div>;
    }

    render(
      <ErrorBoundary variant="page" scope="test-page">
        <DynamicChild />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByText("Healthy content")).toBeNull();

    broken = false;
    fireEvent.click(screen.getByRole("button", { name: /Try again|重试/i }));
    expect(screen.getByText("Healthy content")).toBeTruthy();
  });

  it("resets automatically when resetKeys change", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { rerender } = render(
      <ErrorBoundary variant="page" scope="route" resetKeys={["/broken"]}>
        <ExplodingChild shouldThrow />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();

    rerender(
      <ErrorBoundary variant="page" scope="route" resetKeys={["/healthy"]}>
        <ExplodingChild shouldThrow={false} />
      </ErrorBoundary>,
    );
    expect(screen.getByText("Healthy content")).toBeTruthy();
  });

  it("shows chunk-update recovery for failed dynamic imports and supports onGoHome", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const goHome = vi.fn();
    render(
      <ErrorBoundary variant="page" scope="lazy-route" onGoHome={goHome}>
        <ExplodingChild shouldThrow message="Failed to fetch dynamically imported module: /assets/settings.js" />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toMatch(/update|资源更新/i);
    fireEvent.click(screen.getByRole("button", { name: /Back to home|返回首页/i }));
    expect(goHome).toHaveBeenCalledTimes(1);
  });

  it("detects lazy chunk load errors accurately", () => {
    expect(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module"))).toBe(true);
    expect(isChunkLoadError(new Error("Importing a module script failed."))).toBe(true);
    expect(isChunkLoadError(new Error("Regular render error"))).toBe(false);
  });
});

describe("render-crash regressions", () => {
  it("ignores Object.prototype keys in Shiki highlighter language lookup", async () => {
    await expect(loadHighlighter("constructor")).resolves.toBeNull();
    await expect(loadHighlighter("toString")).resolves.toBeNull();
    await expect(loadHighlighter("__proto__")).resolves.toBeNull();
  });

  it("falls back safely when TraceIcon or stepIcon receives an unknown shape/name", () => {
    const iconName = stepIcon({
      kind: "call",
      stepId: "s1",
      label: "custom",
      offsetMs: 0,
      shape: "unknown-shape" as never,
    } as never);
    expect(iconName).toBe("Wrench");
    const { container } = render(<TraceIcon name={"nonexistent" as never} />);
    expect(container.querySelector("svg")).toBeTruthy();
  });

  it("guards usage bucket date formatters against NaN timestamps", () => {
    expect(formatBucketShortDate(Number.NaN, "day", "en")).toBe("--");
    expect(formatBucketShortDate(Number.POSITIVE_INFINITY, "hour", "zh-CN")).toBe("--");
    expect(formatBucketTableDate(Number.NaN, "day", "en")).toBe("--");
    expect(formatBucketTableDate(Number.NaN, "hour", "zh-CN")).toBe("--");
  });
});
