import { randomUUID } from "node:crypto";
import type { TeamRoomArtifact, TeamRoomRecord } from "./contracts";
import type { HrService } from "./hr";
import type { TeamsStore } from "./store";

const MAX_CULTURE_LINES = 80;

const PM_COMMENT_KEYWORDS = [
  "需求",
  "方案",
  "设计",
  "范围",
  "文案",
  "交互",
  "验收",
  "产品",
  "spec",
  "scope",
  "requirement",
  "copy",
  "ux",
  "product",
  "design",
];

export function classifyPrReviewComment(body: string): "pm" | "coder" {
  const lower = body.toLowerCase();
  const pmHits = PM_COMMENT_KEYWORDS.filter(k => lower.includes(k)).length;
  const codeSignals = /(?:bug|fix|test|type|lint|error|crash|null|undefined|import|export|function|class|sql|git|diff|报错|单测|类型|空指针|边界|逻辑)/i.test(body);
  if (pmHits > 0 && !codeSignals) return "pm";
  return "coder";
}

function normalizeCultureLines(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  const seenBullets = new Set<string>();
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("- ")) {
      const key = trimmed.slice(2).trim().toLowerCase();
      if (!key || seenBullets.has(key)) continue;
      seenBullets.add(key);
    }
    out.push(raw);
  }
  if (out.length <= MAX_CULTURE_LINES) {
    return out.join("\n").trim();
  }
  // Keep header (first 6 lines) + newest bullets within 80-line cap.
  const head = out.slice(0, 6);
  const tail = out.slice(-(MAX_CULTURE_LINES - head.length));
  return [...head, ...tail].join("\n").trim();
}

interface CultureInput {
  readonly store: TeamsStore;
  readonly outcome: "merged" | "closed";
  readonly room: TeamRoomRecord;
  readonly feedback?: string;
  readonly askModel?: (prompt: string) => Promise<string | undefined>;
}

export function fallbackCultureRule(input: Pick<CultureInput, "outcome" | "room" | "feedback">): string | undefined {
  const feedback = input.feedback?.trim().replace(/\s+/g, " ");
  return input.outcome === "closed" && feedback
    ? `避免方向（源自关闭「${input.room.title.replace(/\s+/g, " ")}」）：${feedback.slice(0, 80)}` : undefined;
}

export async function generateCultureRule(input: CultureInput): Promise<string | undefined> {
  const current = input.store.readCulture();
  const feedback = input.feedback?.trim() ?? "";

  let candidateRule: string | undefined;
  if (input.askModel && (feedback || input.outcome === "closed")) {
    const prompt = [
      "你是团队品味蒸馏器。请根据本次任务结果，判断是否存在值得长期复用的通用工程/产品品味原则。",
      `任务标题：${input.room.title}`,
      `任务目标：${input.room.goal ?? input.room.title}`,
      `最终裁决：${input.outcome === "merged" ? "用户合入上线 (MERGED)" : "用户关闭放弃 (CLOSED)"}`,
      feedback ? `用户评论/原因：${feedback}` : "",
      `当前 culture.md：\n${current}`,
      "",
      "要求：仅在能提炼出可泛化的新原则且未与现有条目重复时，输出 1 条不超过 45 字的中文原则（不要编号、不要前缀）；否则严格输出 NONE。",
    ].filter(Boolean).join("\n");
    const raw = (await input.askModel(prompt).catch(() => undefined))?.trim();
    if (raw && !/^NONE\b/i.test(raw)) {
      const cleaned = raw.split(/\r?\n/)[0]?.replace(/^[-\s*•\d.]+/, "").trim();
      if (cleaned && cleaned.length >= 6 && cleaned.length <= 120) {
        candidateRule = cleaned;
      }
    }
  }

  return candidateRule ?? fallbackCultureRule(input);
}

export function applyCultureRule(store: TeamsStore, rule: string | undefined): { updated: boolean; rule?: string; culture: string } {
  // Read after generation has finished: another channel or a human may have
  // updated this shared file while we awaited the model. No await during apply.
  const current = store.readCulture();
  if (!rule) {
    return { updated: false, culture: current };
  }

  const normalized = normalizeCultureLines(`${current.trim()}\n- ${rule}`);
  if (normalized === current.trim()) {
    return { updated: false, culture: current };
  }
  store.writeCulture(normalized);
  return { updated: true, rule, culture: store.readCulture() };
}

export async function distillCultureFromOutcome(input: CultureInput): Promise<{ updated: boolean; rule?: string; culture: string }> {
  return applyCultureRule(input.store, await generateCultureRule(input));
}

function slugifySkillName(raw: string): string {
  const ascii = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return ascii.length >= 3 ? ascii.slice(0, 36) : `team-lesson-${randomUUID().slice(0, 6)}`;
}

export async function distillSkillFromRecovery(input: {
  readonly hr: HrService;
  readonly employeeId: string;
  readonly room: TeamRoomRecord;
  readonly rejectionNote: string;
  readonly fixSummary: string;
  readonly askModel?: (prompt: string) => Promise<string | undefined>;
}): Promise<{ skillName: string; artifact: TeamRoomArtifact }> {
  let name = "";
  let description = "";
  let body = "";

  if (input.askModel) {
    const prompt = [
      "你是团队技能沉淀助手。研发刚踩了一个被 QA 拦截的坑并成功修复，请将其提炼为一个可复用的 SKILL.md。",
      `任务：${input.room.title}`,
      `QA 发现的问题：${input.rejectionNote.slice(0, 600)}`,
      `研发修复方案：${input.fixSummary.slice(0, 600)}`,
      "",
      '请严格输出 JSON：{"name":"kebab-case-english-name","description":"一句话适用场景（中文）","body":"Markdown 正文（含根因、检查清单、防回归做法，不超过 300 字）"}',
    ].join("\n");
    const raw = (await input.askModel(prompt).catch(() => undefined))?.trim();
    if (raw) {
      const jsonMatch = /\{[\s\S]*\}/.exec(raw);
      if (jsonMatch?.[0]) {
        try {
          const parsed = JSON.parse(jsonMatch[0]) as { name?: string; description?: string; body?: string };
          if (typeof parsed.name === "string") name = parsed.name;
          if (typeof parsed.description === "string") description = parsed.description;
          if (typeof parsed.body === "string") body = parsed.body;
        } catch {
          // Fall back to deterministic extraction.
        }
      }
    }
  }

  const safeName = slugifySkillName(name || `${input.room.title}-fix`);
  const safeDesc = description.trim() || `在「${input.room.title}」中沉淀的防回归经验`;
  const safeBody = body.trim() || [
    `# ${safeName}`,
    "",
    "## 触发场景",
    `当开发或测试与「${input.room.title}」类似的改动时，提前核查此清单。`,
    "",
    "## 踩坑与问题",
    input.rejectionNote.slice(0, 400),
    "",
    "## 修复与防回归做法",
    input.fixSummary.slice(0, 400),
  ].join("\n");

  const result = input.hr.distillSkill(input.employeeId, {
    name: safeName,
    description: safeDesc,
    body: safeBody,
  });

  const artifact: TeamRoomArtifact = {
    id: `skill-${randomUUID().slice(0, 6)}`,
    kind: "skill",
    title: `${safeName}/SKILL.md`,
    meta: `自沉淀技能 · ${safeDesc.slice(0, 42)}`,
    path: result.path,
    createdAt: new Date().toISOString(),
  };

  return { skillName: safeName, artifact };
}
