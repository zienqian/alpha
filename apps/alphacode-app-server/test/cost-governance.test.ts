import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fetch } from "@alpha/provider";
import type { AppConfig } from "../src/config";
import { readGlobalDefaults } from "../src/global-config";
import { buildCostLocalResult, enrichSessionUsageWithCost, extractCustomPricingMap } from "../src/runtime/cost";
import { createRuntime } from "../src/runtime/create-runtime";
import { startServer } from "../src/server/server";

function sseWithUsage(options: {
  text?: string;
  tool?: { name: string; args: object };
  usage: { prompt_tokens: number; completion_tokens: number; cached_tokens?: number };
}): Response {
  const chunks: string[] = [];
  if (options.text) {
    chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: options.text }, finish_reason: null }] })}\n\n`);
    chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  } else if (options.tool) {
    chunks.push(`data: ${JSON.stringify({
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: options.tool.name, arguments: JSON.stringify(options.tool.args) } }],
        },
        finish_reason: null,
      }],
    })}\n\n`);
    chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
  }
  chunks.push(`data: ${JSON.stringify({
    choices: [],
    usage: {
      prompt_tokens: options.usage.prompt_tokens,
      completion_tokens: options.usage.completion_tokens,
      ...(options.usage.cached_tokens !== undefined
        ? { prompt_tokens_details: { cached_tokens: options.usage.cached_tokens } }
        : {}),
    },
  })}\n\n`);
  chunks.push("data: [DONE]\n\n");
  return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
}

test("global-config parses and validates custom models[].cost pricing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-cost-config-"));
  try {
    await writeFile(join(dir, "config.yaml"), [
      "models:",
      "  - id: my-internal-coder",
      "    label: Internal Coder",
      "    cost:",
      "      input: 1.5",
      "      output: 6.0",
      "      cacheRead: 0.15",
      "      cacheWrite: 1.8",
    ].join("\n"));
    const defaults = await readGlobalDefaults(dir);
    expect(defaults.models).toHaveLength(1);
    expect(defaults.models?.[0]?.cost).toEqual({
      input: 1.5,
      output: 6,
      cacheRead: 0.15,
      cacheWrite: 1.8,
    });
    const map = extractCustomPricingMap(defaults.models);
    const enriched = enrichSessionUsageWithCost(
      { inputTokens: 1_000_000, outputTokens: 100_000, totalTokens: 1_100_000, turns: 1, cacheReadTokens: 500_000 },
      "my-internal-coder",
      map,
    );
    expect(enriched.pricingSource).toBe("custom");
    // 500k uncached ($0.75) + 500k cache read ($0.075) + 100k output ($0.60) = $1.425
    expect(enriched.costUsd).toBeCloseTo(1.425, 6);
    // 500k cache read saved ($1.5 - $0.15) / 1M = $0.675
    expect(enriched.cacheSavingsUsd).toBeCloseTo(0.675, 6);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("/cost reports live estimated spend and prompt-cache savings, and maxBudgetUsd guards both mid-run and pre-turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-cost-rt-"));
  const workspace = join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "readme.txt"), "hello world\n");

  let streamCalls = 0;
  const fetch: Fetch = async (_url, init) => {
    init?.signal?.throwIfAborted();
    const body = JSON.parse(String(init?.body)) as { stream?: boolean };
    if (!body.stream) {
      return Response.json({ choices: [{ message: { content: "Cost test" }, finish_reason: "stop" }] });
    }
    streamCalls++;
    if (streamCalls === 1) {
      // GPT-4.1: input $2/M, output $8/M, cacheRead $0.5/M
      // 100k input (60k cached -> 40k uncached = $0.08; 60k cached = $0.03) + 10k output ($0.08) = $0.19
      // Cache savings = 60k * ($2 - $0.5) / 1M = $0.09
      return sseWithUsage({
        text: "First answer.",
        usage: { prompt_tokens: 100_000, completion_tokens: 10_000, cached_tokens: 60_000 },
      });
    }
    return sseWithUsage({
      text: "Should never run past budget.",
      usage: { prompt_tokens: 10_000, completion_tokens: 1_000 },
    });
  };

  const config: AppConfig = {
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
    workspaceRoot: workspace,
    databasePath: join(dir, "sessions.db"),
    modelId: "gpt-4.1",
    baseURL: "https://offline.invalid/v1",
    apiKeyEnv: "UNUSED_KEY",
    noAuth: true,
    maxBudgetUsd: 0.15,
  };
  const runtime = await createRuntime(config, { provider: { fetch } });

  try {
    const first = await runtime.send("Hello");
    expect(first.status).toBe("completed");
    expect(runtime.sessionUsage?.costUsd).toBeCloseTo(0.19, 6);
    expect(runtime.sessionUsage?.cacheSavingsUsd).toBeCloseTo(0.09, 6);
    expect(runtime.sessionUsage?.pricingSource).toBe("builtin");

    const costCmd = await runtime.send("/cost");
    expect(costCmd.status).toBe("completed");
    expect(costCmd.localResult?.kind).toBe("cost");
    expect(costCmd.localResult?.cost?.totalUsd).toBeCloseTo(0.19, 6);
    expect(costCmd.localResult?.cost?.cacheSavingsUsd).toBeCloseTo(0.09, 6);
    expect(costCmd.localResult?.cost?.maxBudgetUsd).toBe(0.15);
    expect(costCmd.localText).toContain("Estimated spend: $0.19");
    expect(costCmd.localText).toContain("Prompt cache savings: $0.09");
    expect(costCmd.localText).toContain("Budget cap: $0.15");

    // Next turn must be blocked immediately before calling the model again.
    const second = await runtime.send("Another prompt");
    expect(second.status).toBe("limited");
    expect(second.error).toBe("BUDGET_EXCEEDED");
    expect(streamCalls).toBe(1);
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maxBudgetUsd aborts mid-turn before a second model step when step 1 already exceeds the cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-cost-midturn-"));
  const workspace = join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "note.txt"), "hello\n");

  let streamCalls = 0;
  const fetch: Fetch = async (_url, init) => {
    init?.signal?.throwIfAborted();
    const body = JSON.parse(String(init?.body)) as { stream?: boolean };
    if (!body.stream) {
      return Response.json({ choices: [{ message: { content: "Budget mid-turn" }, finish_reason: "stop" }] });
    }
    streamCalls++;
    if (streamCalls === 1) {
      // Tool call step costing $0.20 (100k uncached input on gpt-4.1) -> exceeds $0.10 budget
      return sseWithUsage({
        tool: { name: "read_file", args: { path: "note.txt" } },
        usage: { prompt_tokens: 100_000, completion_tokens: 0 },
      });
    }
    return sseWithUsage({
      text: "Unreachable step 2",
      usage: { prompt_tokens: 10_000, completion_tokens: 1_000 },
    });
  };

  const config: AppConfig = {
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
    workspaceRoot: workspace,
    databasePath: join(dir, "sessions.db"),
    modelId: "gpt-4.1",
    baseURL: "https://offline.invalid/v1",
    apiKeyEnv: "UNUSED_KEY",
    noAuth: true,
    maxBudgetUsd: 0.1,
  };
  const runtime = await createRuntime(config, { provider: { fetch } });
  try {
    const result = await runtime.send("Read note.txt");
    expect(result.status).toBe("limited");
    expect(result.error).toBe("BUDGET_EXCEEDED");
    expect(streamCalls).toBe(1);
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("server POST /api/connect validates maxBudgetUsd bounds and buildCostLocalResult handles unknown models", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-cost-srv-"));
  const workspace = join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  const server = await startServer({
    directory: join(dir, "server"),
    databasePath: join(dir, "sessions.db"),
    port: 0,
    configDirectory: join(dir, "config"),
  });
  try {
    const res = await fetch(`${server.origin}/api/connect`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${server.token}`,
      },
      body: JSON.stringify({
        config: {
          workspaceRoot: workspace,
          databasePath: join(dir, "sessions.db"),
          modelId: "gpt-4.1",
          baseURL: "https://offline.invalid/v1",
          apiKeyEnv: "UNUSED_KEY",
          noAuth: true,
          maxBudgetUsd: -5,
        },
      }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { code?: string };
    expect(body.code).toBe("INVALID_CONFIG");

    const unknown = buildCostLocalResult("unknown-custom-llm", {
      inputTokens: 1000,
      outputTokens: 500,
      totalTokens: 1500,
      turns: 1,
    });
    expect(unknown.localResult.kind).toBe("cost");
    expect(unknown.localResult.cost?.totalUsd).toBeUndefined();
    expect(unknown.localText).toContain("Pricing unavailable");
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
