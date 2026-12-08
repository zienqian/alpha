import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../config";
import { skillCatalog } from "../server/skills";
import { unpackSkills } from "../server/skill-archive";
import { downloadSkill, skillLink } from "../server/skill-download";
import { writeFile } from "node:fs/promises";
import type {
  TeamEmployeeRecord,
  TeamEmployeeSkill,
  TeamModelTier,
  TeamToolPolicy,
} from "./contracts";
import type { TeamsStore } from "./store";

export interface SkillSearchMatch {
  readonly name: string;
  readonly source: "learned" | "local" | "find_skills";
  readonly description: string;
  readonly fromEmployeeId?: string;
  readonly installUrl?: string;
}

export interface HireEmployeeInput {
  readonly name: string;
  readonly role: string;
  readonly bio: string;
  readonly modelTier?: TeamModelTier;
  readonly toolPolicy?: TeamToolPolicy;
  readonly avatarTone?: TeamEmployeeRecord["avatarTone"];
  readonly skillQuery?: string;
  readonly mountedSkills?: readonly string[];
}

export interface HrService {
  searchSkills(query: string, workspaceRoot?: string): Promise<SkillSearchMatch[]>;
  equipSkill(employeeId: string, input: {
    readonly name?: string;
    readonly url?: string;
    readonly fromEmployeeId?: string;
  }): Promise<{ ok: boolean; message: string; skillName?: string }>;
  hireOrRecallEmployee(input: HireEmployeeInput, workspaceRoot?: string): Promise<{
    readonly employee: TeamEmployeeRecord;
    readonly recalled: boolean;
    readonly equippedSkills: readonly string[];
  }>;
  shareSkill(fromEmployeeId: string, toEmployeeId: string, skillName: string): { ok: boolean; message: string };
  distillSkill(employeeId: string, skill: { readonly name: string; readonly description: string; readonly body: string }): { ok: boolean; path: string };
  archiveIdleEmployees(idleDays?: number): readonly TeamEmployeeRecord[];
  updateCulture(note: string): string;
  getEmployeeSkills(employeeId: string, workspaceRoot?: string): Promise<TeamEmployeeSkill[]>;
}

const AVATAR_TONES: readonly TeamEmployeeRecord["avatarTone"][] = ["amber", "rose", "violet", "sky", "emerald"];

function slugifyId(text: string): string {
  const ascii = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const suffix = randomUUID().replace(/-/g, "").slice(0, 6);
  return ascii ? `${ascii.slice(0, 14)}-${suffix}` : `emp-${suffix}`;
}

export function createHrService(options: {
  readonly store: TeamsStore;
  readonly configDirectory: string;
  readonly getBaseConfig?: () => Pick<AppConfig, "configDirectory" | "skills">;
  readonly onChanged?: () => void;
}): HrService {
  async function searchSkills(query: string, workspaceRoot?: string): Promise<SkillSearchMatch[]> {
    const tokens = query.toLowerCase().split(/[\s,，、/]+/).filter(Boolean);
    const matches: SkillSearchMatch[] = [];
    const seen = new Set<string>();

    const matchesQuery = (text: string) => {
      if (tokens.length === 0) return true;
      const lower = text.toLowerCase();
      return tokens.some(tok => lower.includes(tok));
    };

    // 1) Internal employee-distilled skills first (organization SOPs take priority).
    for (const emp of options.store.listEmployees({ includeDormant: true })) {
      for (const sk of options.store.listEmployeeDistilledSkills(emp.id)) {
        if (seen.has(sk.name)) continue;
        if (!matchesQuery(`${sk.name} ${sk.description ?? ""} ${emp.role}`)) continue;
        seen.add(sk.name);
        matches.push({
          name: sk.name,
          source: "learned",
          description: sk.description ?? `来自内部员工「${emp.name}」的沉淀技能`,
          fromEmployeeId: emp.id,
        });
      }
    }

    // 2) Local installed skills catalog (~/.alphacode/skills, .agents/skills, etc.).
    const baseCfg = options.getBaseConfig?.() ?? { configDirectory: options.configDirectory };
    const catalog = await skillCatalog({ ...baseCfg, workspaceRoot }).catch(() => ({ skills: [] }));
    for (const sk of catalog.skills) {
      if (sk.status !== "available" || seen.has(sk.name)) continue;
      if (!matchesQuery(`${sk.name} ${sk.description}`)) continue;
      seen.add(sk.name);
      matches.push({
        name: sk.name,
        source: "local",
        description: sk.description,
      });
    }

    return matches.slice(0, 12);
  }

  async function equipSkill(employeeId: string, input: {
    readonly name?: string;
    readonly url?: string;
    readonly fromEmployeeId?: string;
  }): Promise<{ ok: boolean; message: string; skillName?: string }> {
    const emp = options.store.getEmployee(employeeId);
    if (!emp) return { ok: false, message: `未找到员工 ${employeeId}` };

    if (input.fromEmployeeId && input.name) {
      const shared = shareSkill(input.fromEmployeeId, employeeId, input.name);
      return { ok: shared.ok, message: shared.message, ...(shared.ok ? { skillName: input.name } : {}) };
    }

    if (input.url) {
      try {
        const parsed = skillLink(input.url);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);
        let bytes: Buffer;
        try {
          bytes = await downloadSkill(parsed.url, controller.signal);
        } finally {
          clearTimeout(timer);
        }
        const files = await unpackSkills(bytes);
        const manifests = files.filter(file => /(?:^|\/)SKILL\.md$/i.test(file.path));
        const folderPrefix = parsed.folder ? `${parsed.folder.replace(/^\/+|\/+$/g, "")}/` : "";
        const chosenManifest = manifests.find(file => {
          if (folderPrefix && !file.path.includes(folderPrefix)) return false;
          if (parsed.name && !file.path.toLowerCase().includes(`/${parsed.name.toLowerCase()}/`)) return false;
          return true;
        }) ?? manifests[0];
        if (!chosenManifest) return { ok: false, message: "链接中未找到有效的 SKILL.md 技能包" };
        const basePrefix = chosenManifest.path.slice(0, chosenManifest.path.length - "SKILL.md".length);
        const derivedName = parsed.name
          ?? basePrefix.replace(/\/$/, "").split("/").filter(Boolean).at(-1)
          ?? "external-skill";
        const safeName = derivedName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "external-skill";
        const targetDir = join(options.store.employeeSkillsDir(employeeId), safeName);
        mkdirSync(targetDir, { recursive: true });
        for (const file of files) {
          if (basePrefix && !file.path.startsWith(basePrefix)) continue;
          const rel = basePrefix ? file.path.slice(basePrefix.length) : file.path;
          if (!rel) continue;
          const dest = join(targetDir, rel);
          mkdirSync(join(dest, ".."), { recursive: true });
          await writeFile(dest, file.bytes);
        }
        const mounted = emp.mountedSkills.includes(safeName) ? emp.mountedSkills : [...emp.mountedSkills, safeName];
        options.store.updateEmployee(employeeId, { mountedSkills: mounted });
        options.onChanged?.();
        return { ok: true, skillName: safeName, message: `已从外部技能源为 ${emp.name} 安全安装 ${safeName}` };
      } catch (error) {
        return { ok: false, message: `外部技能安装失败：${error instanceof Error ? error.message : String(error)}` };
      }
    }

    if (input.name) {
      const cleanName = input.name.trim();
      if (!cleanName) return { ok: false, message: "技能名不能为空" };
      const mounted = emp.mountedSkills.includes(cleanName) ? emp.mountedSkills : [...emp.mountedSkills, cleanName];
      options.store.updateEmployee(employeeId, { mountedSkills: mounted });
      options.onChanged?.();
      return { ok: true, skillName: cleanName, message: `已为 ${emp.name} 挂载技能 ${cleanName}` };
    }

    return { ok: false, message: "请提供技能名称或 skills.sh / GitHub 链接" };
  }

  function shareSkill(fromEmployeeId: string, toEmployeeId: string, skillName: string) {
    const fromEmp = options.store.getEmployee(fromEmployeeId);
    const toEmp = options.store.getEmployee(toEmployeeId);
    if (!fromEmp || !toEmp) return { ok: false, message: "源员工或目标员工不存在" };
    const srcDir = join(options.store.employeeSkillsDir(fromEmployeeId), skillName);
    if (!existsSync(join(srcDir, "SKILL.md"))) {
      return { ok: false, message: `${fromEmp.name} 的专属技能目录中未找到 ${skillName}` };
    }
    const dstDir = join(options.store.employeeSkillsDir(toEmployeeId), skillName);
    mkdirSync(dstDir, { recursive: true });
    cpSync(srcDir, dstDir, { recursive: true });
    const mounted = toEmp.mountedSkills.includes(skillName) ? toEmp.mountedSkills : [...toEmp.mountedSkills, skillName];
    options.store.updateEmployee(toEmployeeId, { mountedSkills: mounted });
    options.onChanged?.();
    return { ok: true, message: `已将 ${fromEmp.name} 的沉淀技能 ${skillName} 培训同步给 ${toEmp.name}` };
  }

  async function hireOrRecallEmployee(input: HireEmployeeInput, workspaceRoot?: string) {
    const now = new Date().toISOString();
    const roleLower = input.role.trim().toLowerCase();

    // 1) Check dormant talent pool first for instant 0-second recall.
    const dormant = options.store.listEmployees({ includeDormant: true })
      .find(emp => emp.status === "dormant" && (emp.role.toLowerCase().includes(roleLower) || roleLower.includes(emp.role.toLowerCase())));
    if (dormant) {
      const recalled = options.store.updateEmployee(dormant.id, {
        status: "active",
        lastActiveAt: now,
      }) ?? dormant;
      options.store.appendWorklog("hr", {
        timestamp: now,
        title: `从休眠人才库返聘 ${recalled.name}（${recalled.role}）`,
        outcome: "completed",
        summary: `保留既有技能与记忆，0 秒返聘上岗。`,
      });
      options.onChanged?.();
      return { employee: recalled, recalled: true, equippedSkills: recalled.mountedSkills };
    }

    // 2) Auto-discover matching skills from internal + local libraries.
    const discovered = await searchSkills(`${input.role} ${input.skillQuery ?? ""}`, workspaceRoot);
    const initialSkills = new Set<string>(input.mountedSkills ?? []);
    for (const match of discovered.slice(0, 3)) {
      initialSkills.add(match.name);
    }

    const id = slugifyId(input.role || input.name);
    const dmRoomId = `dm:${id}`;
    const existingCount = options.store.listEmployees({ includeDormant: true }).length;
    const tone = input.avatarTone ?? AVATAR_TONES[existingCount % AVATAR_TONES.length]!;
    const cleanName = input.name.trim();
    const initial = Array.from(cleanName).at(-1) ?? "员";

    const employee = options.store.upsertEmployee({
      id,
      name: cleanName,
      initial,
      role: input.role.trim(),
      avatarTone: tone,
      bio: input.bio.trim() || `${cleanName}（${input.role.trim()}），由 HR 按需招聘入职。`,
      isHr: false,
      isCore: false,
      status: "active",
      modelTier: input.modelTier ?? "coding",
      toolPolicy: input.toolPolicy ?? "readonly_doc",
      mountedSkills: [...initialSkills],
      dmRoomId,
      lastActiveAt: now,
      createdAt: now,
    });

    // Copy any internal learned skill matched during onboarding.
    for (const match of discovered.slice(0, 3)) {
      if (match.source === "learned" && match.fromEmployeeId) {
        shareSkill(match.fromEmployeeId, employee.id, match.name);
      }
    }

    options.store.createRoom({
      id: dmRoomId,
      kind: "dm",
      title: employee.name,
      origin: "user",
      status: "running",
      memberIds: [employee.id],
      artifacts: [],
      turnsUsed: 0,
      maxTurns: 999,
      createdAt: now,
      updatedAt: now,
    });
    options.store.appendMessage({
      id: `welcome-${employee.id}`,
      roomId: dmRoomId,
      authorKind: "employee",
      authorId: employee.id,
      content: employee.mountedSkills.length > 0
        ? `你好！刚由 HR 办完入职，已装备技能 ${employee.mountedSkills.map(s => `\`${s}\``).join("、")}，随时可以私聊我或拉我进频道。`
        : `你好！刚由 HR 办完入职，担任${employee.role}，随时可以私聊我。`,
      createdAt: now,
    });
    options.store.appendWorklog("hr", {
      timestamp: now,
      title: `招聘新员工 ${employee.name}（${employee.role}）`,
      outcome: "completed",
      summary: `自动装备技能：${employee.mountedSkills.join("、") || "无"}`,
    });
    options.onChanged?.();
    return { employee, recalled: false, equippedSkills: employee.mountedSkills };
  }

  return {
    searchSkills,
    equipSkill,
    hireOrRecallEmployee,
    shareSkill,

    distillSkill(employeeId, skill) {
      const path = options.store.writeEmployeeDistilledSkill(employeeId, skill);
      const emp = options.store.getEmployee(employeeId);
      if (emp) {
        const safeName = skill.name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "team-skill";
        if (!emp.mountedSkills.includes(safeName)) {
          options.store.updateEmployee(employeeId, { mountedSkills: [...emp.mountedSkills, safeName] });
        }
      }
      options.onChanged?.();
      return { ok: true, path };
    },

    archiveIdleEmployees(idleDays = 14) {
      const cutoff = Date.now() - Math.max(1, idleDays) * 86_400_000;
      const archived: TeamEmployeeRecord[] = [];
      for (const emp of options.store.listEmployees()) {
        if (emp.isHr || emp.isCore) continue;
        const lastMs = Date.parse(emp.lastActiveAt);
        if (!Number.isNaN(lastMs) && lastMs < cutoff) {
          const updated = options.store.updateEmployee(emp.id, { status: "dormant" });
          if (updated) archived.push(updated);
        }
      }
      if (archived.length > 0) options.onChanged?.();
      return archived;
    },

    updateCulture(note) {
      const clean = note.trim().replace(/^[-\s*•]+/, "");
      const current = options.store.readCulture().trim();
      if (!clean || current.includes(clean)) return current;
      const next = `${current}\n- ${clean}`;
      options.store.writeCulture(next);
      return options.store.readCulture();
    },

    async getEmployeeSkills(employeeId, workspaceRoot) {
      const emp = options.store.getEmployee(employeeId);
      if (!emp) return [];
      const distilled = options.store.listEmployeeDistilledSkills(employeeId);
      const map = new Map<string, TeamEmployeeSkill>();
      for (const sk of distilled) map.set(sk.name, sk);

      const baseCfg = options.getBaseConfig?.() ?? { configDirectory: options.configDirectory };
      const catalog = await skillCatalog({ ...baseCfg, workspaceRoot }).catch(() => ({ skills: [] }));
      const descByName = new Map(catalog.skills.map(s => [s.name, s.description]));

      for (const name of emp.mountedSkills) {
        if (!map.has(name)) {
          map.set(name, {
            name,
            source: "local",
            ...(descByName.get(name) ? { description: descByName.get(name) } : {}),
          });
        }
      }
      return [...map.values()];
    },
  };
}
