import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../src/config";
import { runGit } from "../src/personal/worktree";
import { createRegistry } from "../src/server/storage";
import { createTeamsService, type TeamChannelNotice } from "../src/teams/coordinator";
import { qaBlockReason, type QaEvidence } from "../src/teams/delivery";
import { createGhBridge } from "../src/teams/gh-bridge";
import { textResponse, toolResponse, waitFor, type RequestBody } from "./helpers";

const passing: QaEvidence = { text: "[PASS] bun test result.test.ts：1 pass，0 fail。", status: "completed",
  checks: [{ name: "run_command", status: "succeeded", exitCode: 0 }] };

for (const text of ["阻塞：研发仅承诺调查，未执行，QA 未测。", "[REJECT] 需求尚未实现。", "", "看起来可以。", "[PASS] 测试未执行。", "[PASS] blocked: cannot verify"]) {
  test(`QA 不把阻塞或含糊回复判成功：${text || "空回复"}`, () => {
    expect(qaBlockReason({ ...passing, text }, true)).toBeDefined();
  });
}

for (const status of ["refused", "incomplete", "unknown", "limited", "cancelled", "failed"] as const) {
  test(`QA 执行 ${status} 不能成功`, () => expect(qaBlockReason({ ...passing, status }, true)).toBeDefined());
}

test("QA 通过须有实际执行证据，拒绝/失败调用不得通过", () => {
  expect(qaBlockReason(passing, true)).toBeUndefined();
  expect(qaBlockReason({ ...passing, checks: [] }, true)).toBeDefined();
  for (const status of ["failed", "denied", "not_executed", "outcome_unknown"] as const) {
    expect(qaBlockReason({ ...passing, checks: [{ name: "run_command", status, exitCode: 1 }] }, true)).toBeDefined();
  }
  const docQa = { ...passing, checks: [{ name: "read_file", status: "succeeded" as const }] };
  expect(qaBlockReason(docQa, false)).toBeUndefined();
  expect(qaBlockReason(docQa, true)).toBeDefined();
});

async function deliveryFixture(input: { change: boolean; qa: "blocked" | "pass" | "claim"; document?: boolean; noQa?: boolean }) {
  const root = await mkdtemp(join(tmpdir(), "alpha-delivery-"));
  const workspaceRoot = join(root, "repo");
  const directory = join(root, "server");
  await mkdir(workspaceRoot);
  await mkdir(directory);
  for (const args of [["init"], ["config", "user.email", "fixture@example.invalid"], ["config", "user.name", "Fixture"]]) {
    const result = await runGit(workspaceRoot, args);
    if (result.exitCode !== 0) throw new Error(result.stderr);
  }
  await writeFile(join(workspaceRoot, "README.md"), "# Fixture\n");
  for (const args of [["add", "."], ["commit", "-m", "fixture"]]) {
    const result = await runGit(workspaceRoot, args);
    if (result.exitCode !== 0) throw new Error(result.stderr);
  }
  const config: AppConfig = { workspaceRoot, configDirectory: join(root, "config"), databasePath: join(root, "sessions.db"),
    modelId: "fixture", baseURL: "https://offline.invalid/v1", apiKeyEnv: "UNUSED", noAuth: true,
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] } };
  const registry = await createRegistry(config.databasePath, directory);
  const projectId = await registry.register(config);
  const notices: TeamChannelNotice[] = [];
  let qaCalls = 0;
  const service = createTeamsService({ instanceId: "fixture", databasePath: config.databasePath, directory,
    configDirectory: config.configDirectory, registry,
    ghBridge: createGhBridge({ runner: async () => ({ exitCode: 1, stdout: "", stderr: "offline fixture" }) }),
    onChannelNotice: notice => notices.push(notice),
    providerOverride: () => ({ fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as RequestBody;
      if (!body.stream) return Response.json({ choices: [{ message: { content: "Fixture" } }] });
      const prompt = [...body.messages].reverse().find(message => message.role === "user")?.content ?? "";
      if (prompt.includes("极简方案与验收清单")) return textResponse("交付目标：实现 answer() 返回 42，验收 result.test.ts；方案任务则交付需求边界和可执行验收清单。");
      const toolResults = body.messages.filter(message => message.role === "tool").length;
      if (prompt.includes("请严格按照")) {
        if (input.change && toolResults === 0) return toolResponse("create_file", { path: "result.ts", content: "export const answer = () => 42;\n" });
        if (input.change && toolResults === 1) return toolResponse("create_file", { path: "result.test.ts", content: "import { expect, test } from 'bun:test';\nimport { answer } from './result';\ntest('answer', () => expect(answer()).toBe(42));\n" });
        return textResponse(input.change ? "已实现 answer 并提供回归测试。" : "我会先调查，后续再实现。尚无改动。");
      }
      if (prompt.includes("请独立") || prompt.includes("请按原始需求验收文档")) {
        qaCalls++;
        if (input.qa === "blocked") return textResponse("阻塞：仅有 PM spec，研发承诺调查，没有实际实现；QA 未测，不能交付。");
        if (input.qa === "claim") return textResponse("[PASS] 已通过，准备交付。");
        if (toolResults === 0) {
          if (input.document) {
            const path = /产物：([^\n]+)/.exec(prompt)?.[1]?.trim();
            return toolResponse("read_file", { path, startLine: 1, lineCount: 80 });
          }
          return toolResponse("run_command", { command: "bun test result.test.ts", description: "Verify delivered implementation" });
        }
        return textResponse(input.document ? "[PASS] 已读取 spec.md，逐项核对任务范围、交付目标与验收清单，通过。" : "[PASS] bun test result.test.ts：1 pass，0 fail，answer() 返回 42。");
      }
      return textResponse("本次未执行新的交付。");
    } }),
  });
  if (input.noQa) service.store.updateEmployee("qa", { status: "dormant" });
  return { service, notices, projectId, qaCalls: () => qaCalls,
    async dispose() {
      await service.close();
      await registry.store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } };
}

for (const change of [false, true]) {
  test(`RSI 回放：${change ? "有改动但 QA 阻塞" : "仅 PM spec 和研发调查承诺"}不报告 completed 或 waiting_pr`, async () => {
    const fx = await deliveryFixture({ change, qa: "blocked" });
    try {
      const room = await fx.service.launchChannel({ title: "Alpha RSI", goal: "交付可验证实现与回归测试，不能只给方案", projectId: fx.projectId });
      await waitFor(() => fx.service.store.getRoom(room.id)?.status === "failed", 20000);
      expect(fx.notices.some(notice => notice.kind === "completed" || notice.kind === "pr_opened")).toBe(false);
      expect(fx.notices.at(-1)?.kind).toBe("failed");
      expect(fx.service.store.getRoom(room.id)?.writeLockOwner).toBeUndefined();
      expect(fx.service.store.listMessages(room.id).some(message => message.content.includes("交付被阻塞"))).toBe(true);
    } finally { await fx.dispose(); }
  }, 30000);
}

test("仅 QA 声称 PASS、没有实际验收执行也不能成功", async () => {
  const fx = await deliveryFixture({ change: true, qa: "claim" });
  try {
    const room = await fx.service.launchChannel({ title: "未执行验收", goal: "实现 answer 并跑测试", projectId: fx.projectId });
    await waitFor(() => fx.service.store.getRoom(room.id)?.status === "failed", 20000);
    expect(fx.notices.some(notice => notice.kind === "completed")).toBe(false);
  } finally { await fx.dispose(); }
}, 30000);

test("真实代码交付和 QA 实际测试通过可离线进入待审并报告完成", async () => {
  const fx = await deliveryFixture({ change: true, qa: "pass" });
  try {
    const room = await fx.service.launchChannel({ title: "有效交付", goal: "实现 answer 并跑测试", projectId: fx.projectId });
    await waitFor(() => fx.service.store.getRoom(room.id)?.status !== "running", 20000);
    const delivered = fx.service.store.getRoom(room.id)!;
    expect(fx.service.store.listMessages(room.id).map(message => message.content).join("\n")).not.toContain("交付被阻塞");
    expect(delivered.status).toBe("waiting_pr");
    expect(delivered.artifacts.some(artifact => artifact.kind === "preview")).toBe(true);
    expect(fx.notices.at(-1)?.kind).toBe("completed");
  } finally { await fx.dispose(); }
}, 30000);

test("方案型任务：可读取文档和 QA 明确验收通过，无代码或 PR 也能正常交付", async () => {
  const fx = await deliveryFixture({ change: false, qa: "pass", document: true });
  try {
    const room = await fx.service.launchChannel({ title: "方案文档", goal: "仅交付方案、边界和验收清单，无需实现代码" });
    await waitFor(() => fx.service.store.getRoom(room.id)?.status !== "running", 20000);
    expect(fx.service.store.getRoom(room.id)?.status).toBe("waiting_pr");
    expect(fx.service.store.getRoom(room.id)?.ghPrNumber).toBeUndefined();
    expect(fx.qaCalls()).toBeGreaterThan(0);
    expect(fx.notices.at(-1)?.kind).toBe("completed");
  } finally { await fx.dispose(); }
}, 30000);
