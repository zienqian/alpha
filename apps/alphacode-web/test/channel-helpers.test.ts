import { describe, expect, it } from "vitest";
import type { TeamEmployeeRecord } from "@/features/teams/api";
import {
  applyMentionSelection,
  canResumeChannel,
  classifyChannelTurnTier,
  extractMentionQuery,
  filterMentionMembers,
  formatElapsedCompact,
} from "@/features/teams/channel-helpers";

const MEMBERS: TeamEmployeeRecord[] = [
  { id: "pm", name: "林策", initial: "策", role: "产品", avatarTone: "violet", bio: "", isHr: false, isCore: true, status: "active", modelTier: "fast", toolPolicy: "readonly_doc", mountedSkills: [], dmRoomId: "dm:pm", lastActiveAt: "2026-12-10T00:00:00Z", createdAt: "2026-12-10T00:00:00Z" },
  { id: "coder", name: "陈墨", initial: "墨", role: "研发", avatarTone: "sky", bio: "", isHr: false, isCore: true, status: "active", modelTier: "coding", toolPolicy: "coding_worktree", mountedSkills: [], dmRoomId: "dm:coder", lastActiveAt: "2026-12-10T00:00:00Z", createdAt: "2026-12-10T00:00:00Z" },
  { id: "qa", name: "苏柠", initial: "柠", role: "QA", avatarTone: "emerald", bio: "", isHr: false, isCore: true, status: "active", modelTier: "reasoning", toolPolicy: "qa_verify", mountedSkills: [], dmRoomId: "dm:qa", lastActiveAt: "2026-12-10T00:00:00Z", createdAt: "2026-12-10T00:00:00Z" },
];

describe("channel-helpers", () => {
  it("extracts trailing @mention queries and ignores email-like text", () => {
    expect(extractMentionQuery("@")).toBe("");
    expect(extractMentionQuery("请看下 @苏")).toBe("苏");
    expect(extractMentionQuery("hello @qa")).toBe("qa");
    expect(extractMentionQuery("user@example.com")).toBeNull();
    expect(extractMentionQuery("普通文本")).toBeNull();
  });

  it("filters members by name, role, or id and applies mention selection cleanly", () => {
    expect(filterMentionMembers(MEMBERS, "")).toHaveLength(3);
    expect(filterMentionMembers(MEMBERS, "qa").map(m => m.id)).toEqual(["qa"]);
    expect(filterMentionMembers(MEMBERS, "研发").map(m => m.id)).toEqual(["coder"]);
    expect(filterMentionMembers(MEMBERS, "林").map(m => m.id)).toEqual(["pm"]);

    expect(applyMentionSelection("@qa", "苏柠")).toBe("@苏柠 ");
    expect(applyMentionSelection("请 @陈", "陈墨")).toBe("请 @陈墨 ");
  });

  it("classifies channel turn tiers and resume eligibility", () => {
    expect(classifyChannelTurnTier(2, 16)).toBe("normal");
    expect(classifyChannelTurnTier(12, 16)).toBe("warning");
    expect(classifyChannelTurnTier(16, 16)).toBe("exhausted");
    expect(classifyChannelTurnTier(5, undefined)).toBe("normal");

    expect(canResumeChannel({ busy: true, room: { status: "running" } as never })).toBe(false);
    expect(canResumeChannel({ busy: false, room: { status: "failed" } as never })).toBe(true);
    expect(canResumeChannel({ busy: false, room: { status: "waiting_pr" } as never })).toBe(true);
    expect(canResumeChannel({ busy: false, room: { status: "waiting_pr", ghPrNumber: 42 } as never })).toBe(false);
    expect(canResumeChannel({ busy: false, room: { status: "merged" } as never })).toBe(false);
  });

  it("formats compact elapsed durations", () => {
    const start = "2026-12-10T00:00:00.000Z";
    expect(formatElapsedCompact(start, Date.parse("2026-12-10T00:00:18.000Z"))).toBe("18s");
    expect(formatElapsedCompact(start, Date.parse("2026-12-10T00:02:05.000Z"))).toBe("2m05s");
    expect(formatElapsedCompact("invalid", Date.now())).toBe("");
  });
});
