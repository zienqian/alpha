import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Chat, ChatState } from "@alpha/alphacode-app-server/contracts";
import { parseCliArgs, parseMaxBudgetUsd } from "../src/cli-args";
import { loadConfig } from "../src/config";
import { runExec, type ExecJsonReport } from "../src/exec";
import { createI18n, type Translate } from "../src/i18n/instance";
import { presentLocalResult, presentNotice } from "../src/i18n/presentation";
import { matchingCommands } from "../src/ui/commands";
import { buildStatusCard } from "../src/ui/local-cards";

function createMockChat(initial: Partial<ChatState> = {}): {
  chat: Chat;
  emit: (patch: Partial<ChatState>) => void;
} {
  let state: ChatState = {
    sessionTitle: "Cost CLI Test",
    messages: [],
    busy: false,
    closing: false,
    canSend: true,
    status: "Ready",
    phase: "idle",
    permissionMode: "auto",
    interactionMode: "default",
    settingsSaving: false,
    ...initial,
  };
  const listeners = new Set<(next: ChatState) => void>();
  const emit = (patch: Partial<ChatState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener(state);
  };
  const chat: Chat = {
    get state() { return state; },
    modelId: "gpt-4.1",
    workspaceRoot: process.cwd(),
    sessionId: "sess-cost-1",
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async send() {
      emit({
        busy: true,
        phase: "running",
        status: "Running…",
      });
      emit({
        busy: false,
        phase: "idle",
        status: "Run limit reached",
        lastRunStatus: "limited",
        error: "BUDGET_EXCEEDED",
        sessionUsage: {
          inputTokens: 100_000,
          outputTokens: 10_000,
          totalTokens: 110_000,
          turns: 1,
          cacheReadTokens: 60_000,
          costUsd: 0.19,
          cacheSavingsUsd: 0.09,
          pricingSource: "builtin",
        },
      });
    },
    cancel() { return undefined; },
    answerApproval() { return undefined; },
    async setPermissionMode() { return true; },
    async close() { return undefined; },
  };
  return { chat, emit };
}

describe("CLI cost governance & --max-budget-usd", () => {
  test("parses --max-budget-usd and rejects invalid amounts", () => {
    expect(parseMaxBudgetUsd("0.50")).toBe(0.5);
    expect(parseMaxBudgetUsd("$2.25")).toBe(2.25);
    expect(parseCliArgs(["exec", "--max-budget-usd", "1.5", "Fix tests"]).maxBudgetUsd).toBe(1.5);
    expect(parseCliArgs(["--max-budget-usd=0.25"]).maxBudgetUsd).toBe(0.25);
    expect(() => parseMaxBudgetUsd("0")).toThrow(/--max-budget-usd/);
    expect(() => parseMaxBudgetUsd("-1")).toThrow(/--max-budget-usd/);
    expect(() => parseMaxBudgetUsd("abc")).toThrow(/--max-budget-usd/);
    expect(() => parseMaxBudgetUsd("99999")).toThrow(/--max-budget-usd/);
  });

  test("loadConfig resolves ALPHACODE_MAX_BUDGET_USD and CLI override precedence", async () => {
    const dir = await mkdtemp(join(tmpdir(), "alphacode-cli-budget-"));
    try {
      const fromEnv = await loadConfig(
        { ADK_MODEL: "gpt-4.1", ADK_AUTH: "none", ALPHACODE_HOME: dir, ALPHACODE_MAX_BUDGET_USD: "2.5" },
        [],
        dir,
      );
      expect(fromEnv.maxBudgetUsd).toBe(2.5);

      const fromFlag = await loadConfig(
        { ADK_MODEL: "gpt-4.1", ADK_AUTH: "none", ALPHACODE_HOME: dir, ALPHACODE_MAX_BUDGET_USD: "2.5" },
        ["--max-budget-usd", "0.75"],
        dir,
      );
      expect(fromFlag.maxBudgetUsd).toBe(0.75);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runExec surfaces costUsd, cacheSavingsUsd, and budgetExceeded in json report", async () => {
    const { chat } = createMockChat();
    let stdout = "";
    const result = await runExec(chat, "Run task", {
      outputFormat: "json",
      installSignals: false,
      stdout: chunk => { stdout += chunk; },
      stderr: () => undefined,
    });
    expect(result.exitCode).toBe(1);
    expect(result.budgetExceeded).toBe(true);
    expect(result.costUsd).toBeCloseTo(0.19, 6);
    expect(result.usage?.cacheSavingsUsd).toBeCloseTo(0.09, 6);

    const parsed = JSON.parse(stdout) as ExecJsonReport;
    expect(parsed.budgetExceeded).toBe(true);
    expect(parsed.costUsd).toBeCloseTo(0.19, 6);
    expect(parsed.error).toBe("BUDGET_EXCEEDED");
  });

  test("surfaces /cost command, /status cost row, and localized /cost presentation", () => {
    const i18n = createI18n("en");
    const t = i18n.t as unknown as Translate;
    const matches = matchingCommands("/co", [], t);
    expect(matches.some(m => m.name === "/cost")).toBe(true);

    const { chat } = createMockChat({
      sessionUsage: {
        inputTokens: 100_000,
        outputTokens: 10_000,
        totalTokens: 110_000,
        turns: 2,
        cacheReadTokens: 60_000,
        costUsd: 0.19,
        cacheSavingsUsd: 0.09,
        pricingSource: "builtin",
      },
    });
    const card = buildStatusCard("status-1", t, chat, chat.state);
    expect(card.kind).toBe("card");
    if (card.kind === "card") {
      const costRow = card.rows?.find(row => row.label === "Cost");
      expect(costRow?.value).toBe("$0.19 (saved $0.090 via cache)");
    }

    const formatted = presentLocalResult(t, {
      kind: "cost",
      cost: {
        modelId: "gpt-4.1",
        inputTokens: 100_000,
        outputTokens: 10_000,
        totalTokens: 110_000,
        turns: 2,
        uncachedInputTokens: 40_000,
        cacheReadTokens: 60_000,
        totalUsd: 0.19,
        inputUsd: 0.08,
        outputUsd: 0.08,
        cacheReadUsd: 0.03,
        cacheSavingsUsd: 0.09,
        pricingSource: "builtin",
      },
    });
    expect(formatted).toContain("Session cost (gpt-4.1)");
    expect(formatted).toContain("Estimated spend: $0.19 (built-in pricing)");
    expect(presentNotice(t, { code: "BUDGET_EXCEEDED" })).toContain("budget cap");
  });
});
