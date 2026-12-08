import { readFile } from "node:fs/promises";
import type { ChatRunStatus, ToolRecord } from "../chat/contracts";
import type { TeamRoomArtifact } from "./contracts";

export interface QaEvidence {
  readonly text: string;
  readonly status: ChatRunStatus;
  readonly checks: readonly Pick<ToolRecord, "name" | "status" | "exitCode">[];
}

export const QA_ACCEPTANCE_INSTRUCTIONS = "请实际读取交付产物并执行适用的验收（代码改动须运行相关测试，方案任务须逐项核对需求与验收清单）。仅在实际验收全部通过时以 [PASS] 开头，列明检查对象、执行内容和结果；存在阻塞、未执行或未通过时以 [REJECT] 或 [BLOCKED] 开头，说明具体原因。承诺后续检查不算通过。";

export function qaBlockReason(evidence: QaEvidence, requireCommand: boolean): string | undefined {
  if (evidence.status !== "completed") return `QA 执行状态为 ${evidence.status}`;
  if (!/^\s*\[PASS\]\s*\S/i.test(evidence.text)) return "缺少 QA 明确通过结论 [PASS] 与验收说明";
  const text = evidence.text.replace(/(?:无|没有)阻塞/g, "");
  if (/\[(?:REJECT|BLOCKED)\]|阻塞|未(?:执行|测|验证|验收|通过)|拒绝|尚未|待(?:执行|测|验证)|\b(?:blocked|rejected|not (?:run|tested|executed|verified)|cannot verify)\b/i.test(text)) {
    return "QA 结论仍包含阻塞、拒绝或未验收信息";
  }
  if (evidence.checks.some(check => check.status !== "succeeded" || (check.exitCode !== undefined && check.exitCode !== 0))) {
    return "QA 验收包含失败、拒绝或未执行的工具调用";
  }
  const checks = evidence.checks.filter(check => requireCommand
    ? check.name === "run_command" && check.exitCode === 0
    : ["read_file", "search", "list_files", "run_command"].includes(check.name));
  if (!checks.length) return requireCommand ? "缺少 QA 实际运行成功的验收命令" : "缺少 QA 实际检查交付产物的记录";
  return undefined;
}

export async function verifiedDocumentArtifacts(artifacts: readonly TeamRoomArtifact[]): Promise<TeamRoomArtifact[]> {
  const verified: TeamRoomArtifact[] = [];
  for (const artifact of artifacts) {
    if (artifact.kind !== "doc" || !artifact.path) continue;
    const text = await readFile(artifact.path, "utf8").catch(() => "");
    const body = text.split(/\r?\n/).filter(line => line.trim() && !line.startsWith("#")).join("\n");
    if (body.trim()) verified.push(artifact);
  }
  return verified;
}
