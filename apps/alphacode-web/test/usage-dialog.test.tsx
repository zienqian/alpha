import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createI18n } from "@/i18n/instance";
import { UsageDialog } from "@/features/usage/usage-dialog";
import type { UsageSummaryResponse } from "@/features/usage/api";

const SAMPLE_SUMMARY: UsageSummaryResponse = {
  range: "30d",
  bucketKind: "day",
  fromMs: Date.parse("2026-11-19T00:00:00.000Z"),
  toMs: Date.parse("2026-12-18T12:00:00.000Z"),
  generatedAt: "2026-12-18T12:00:00.000Z",
  filters: {},
  availableProjects: [{ id: "proj-alpha", name: "alpha" }],
  availableProviders: [
    { id: "antigravity", name: "Antigravity" },
    { id: "codex", name: "Codex" },
  ],
  totals: {
    sessions: 155,
    calls: 620,
    totalTokens: 1_800_000_000,
    inputTokens: 1_788_500_000,
    uncachedInputTokens: 66_100_000,
    cacheReadTokens: 1_720_000_000,
    cacheWriteTokens: 2_400_000,
    outputTokens: 11_500_000,
    totalUsd: 746.47,
    inputUsd: 216.45,
    cacheReadUsd: 341.02,
    cacheWriteUsd: 0,
    outputUsd: 189.01,
    cacheSavingsUsd: 5458.4,
    unpricedTokens: 0,
    unpricedCalls: 0,
  },
  providers: [
    {
      id: "antigravity",
      name: "Antigravity",
      sessions: 127,
      calls: 500,
      totalTokens: 1_690_000_000,
      inputTokens: 1_680_000_000,
      uncachedInputTokens: 50_000_000,
      cacheReadTokens: 1_630_000_000,
      cacheWriteTokens: 0,
      outputTokens: 10_000_000,
      totalUsd: 581.25,
      cacheSavingsUsd: 4800,
      shareOfCost: 0.7787,
      shareOfTokens: 0.9389,
    },
    {
      id: "codex",
      name: "Codex",
      sessions: 28,
      calls: 120,
      totalTokens: 110_000_000,
      inputTokens: 108_500_000,
      uncachedInputTokens: 16_100_000,
      cacheReadTokens: 90_000_000,
      cacheWriteTokens: 2_400_000,
      outputTokens: 1_500_000,
      totalUsd: 165.22,
      cacheSavingsUsd: 658.4,
      shareOfCost: 0.2213,
      shareOfTokens: 0.0611,
    },
  ],
  series: [
    {
      key: "2026-12-17",
      startMs: Date.parse("2026-12-17T00:00:00.000Z"),
      totalUsd: 400,
      totalTokens: 1_000_000_000,
      inputTokens: 995_000_000,
      uncachedInputTokens: 35_000_000,
      cacheReadTokens: 960_000_000,
      cacheWriteTokens: 0,
      outputTokens: 5_000_000,
      cacheSavingsUsd: 3000,
      sessions: 80,
      calls: 310,
      byProvider: {
        antigravity: { usd: 310, tokens: 940_000_000 },
        codex: { usd: 90, tokens: 60_000_000 },
      },
    },
    {
      key: "2026-12-18",
      startMs: Date.parse("2026-12-18T00:00:00.000Z"),
      totalUsd: 346.47,
      totalTokens: 800_000_000,
      inputTokens: 793_500_000,
      uncachedInputTokens: 31_100_000,
      cacheReadTokens: 760_000_000,
      cacheWriteTokens: 2_400_000,
      outputTokens: 6_500_000,
      cacheSavingsUsd: 2458.4,
      sessions: 75,
      calls: 310,
      byProvider: {
        antigravity: { usd: 271.25, tokens: 750_000_000 },
        codex: { usd: 75.22, tokens: 50_000_000 },
      },
    },
  ],
  models: [
    {
      modelId: "gemini-4-neon",
      rawModelId: "antigravity/gemini-4-neon",
      providerId: "antigravity",
      providerName: "Antigravity",
      sessions: 120,
      calls: 480,
      totalTokens: 1_650_000_000,
      inputTokens: 1_640_000_000,
      uncachedInputTokens: 48_000_000,
      cacheReadTokens: 1_592_000_000,
      cacheWriteTokens: 0,
      outputTokens: 10_000_000,
      totalUsd: 574.22,
      cacheSavingsUsd: 4700,
      shareOfCost: 0.7692,
      shareOfTokens: 0.9167,
      pricingSource: "builtin",
    },
    {
      modelId: "gpt-6-astra",
      rawModelId: "codex/gpt-6-astra",
      providerId: "codex",
      providerName: "Codex",
      sessions: 28,
      calls: 120,
      totalTokens: 110_000_000,
      inputTokens: 108_500_000,
      uncachedInputTokens: 16_100_000,
      cacheReadTokens: 90_000_000,
      cacheWriteTokens: 2_400_000,
      outputTokens: 1_500_000,
      totalUsd: 165.22,
      cacheSavingsUsd: 658.4,
      shareOfCost: 0.2213,
      shareOfTokens: 0.0611,
      pricingSource: "builtin",
    },
  ],
  days: [
    {
      key: "2026-12-18",
      startMs: Date.parse("2026-12-18T00:00:00.000Z"),
      sessions: 75,
      calls: 310,
      totalTokens: 800_000_000,
      inputTokens: 793_500_000,
      uncachedInputTokens: 31_100_000,
      cacheReadTokens: 760_000_000,
      cacheWriteTokens: 2_400_000,
      outputTokens: 6_500_000,
      totalUsd: 346.47,
      cacheSavingsUsd: 2458.4,
      shareOfCost: 0.4641,
      shareOfTokens: 0.4444,
    },
  ],
};

function renderDialog() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const i18n = createI18n("zh-CN");
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <UsageDialog open={true} onOpenChange={() => undefined} />
        </TooltipProvider>
      </I18nextProvider>
    </QueryClientProvider>,
  );
}

describe("UsageDialog", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/api/usage")) {
          return new Response(JSON.stringify(SAMPLE_SUMMARY), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders cost summary, provider breakdown, KPI totals, and switches to token and day views", async () => {
    renderDialog();

    await waitFor(() => {
      expect(screen.getByText("US$746.47")).toBeTruthy();
    });

    expect(screen.getByText("Antigravity")).toBeTruthy();
    expect(screen.getByText("Codex")).toBeTruthy();
    expect(screen.getByText("gemini-4-neon")).toBeTruthy();
    expect(screen.getByText("gpt-6-astra")).toBeTruthy();
    expect(screen.getByText("US$5,458.40")).toBeTruthy();

    // Switch to token tab
    fireEvent.click(screen.getByRole("tab", { name: "token" }));
    expect(screen.getAllByText("1.8B").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("每天 token")).toBeTruthy();

    // Switch breakdown table to day view
    fireEvent.click(screen.getByRole("tab", { name: "天" }));
    expect(screen.getByText("US$346.47")).toBeTruthy();
  });
});
