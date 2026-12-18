import { describe, expect, it } from "vitest";
import { mergeRoomStreamPayload, type TeamEmployeeRecord, type TeamMessageView, type TeamRoomView } from "@/features/teams/api";
import {
  applyMentionSelection,
  canResumeChannel,
  classifyChannelTurnTier,
  extractMentionQuery,
  extractSlashQuery,
  filterMentionMembers,
  formatElapsedCompact,
  matchesEveryoneMention,
  mergeOptimisticMessages,
  parseChannelSlashCommand,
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

  it("matches @everyone broadcast mention aliases", () => {
    expect(matchesEveryoneMention("")).toBe(true);
    expect(matchesEveryoneMention("eve")).toBe(true);
    expect(matchesEveryoneMention("all")).toBe(true);
    expect(matchesEveryoneMention("所有")).toBe(true);
    expect(matchesEveryoneMention("coder")).toBe(false);
  });

  it("parses channel slash commands and merges optimistic messages cleanly", () => {
    expect(extractSlashQuery("/pau")).toBe("pau");
    expect(extractSlashQuery("/pause now")).toBeNull();
    expect(parseChannelSlashCommand("/pause")).toEqual({ kind: "pause" });
    expect(parseChannelSlashCommand("/resume 聚焦性能")).toEqual({ kind: "resume", directive: "聚焦性能" });
    expect(parseChannelSlashCommand("/routine")).toEqual({ kind: "routine" });
    expect(parseChannelSlashCommand("/settle closed")).toEqual({ kind: "settle", outcome: "closed" });
    expect(parseChannelSlashCommand("normal message")).toBeNull();

    const serverMsgs: TeamMessageView[] = [
      { id: "m1", roomId: "ch-1", authorKind: "user", authorId: "user", authorName: "我", content: "hello", createdAt: "2026-12-18T10:00:00Z" },
    ];
    const confirmedOpt: TeamMessageView[] = [
      { id: "opt-1", roomId: "ch-1", authorKind: "user", authorId: "user", authorName: "我", content: "hello", createdAt: "2026-12-18T09:59:59Z" },
    ];
    const pendingOpt: TeamMessageView[] = [
      { id: "opt-2", roomId: "ch-1", authorKind: "user", authorId: "user", authorName: "我", content: "pending", createdAt: "2026-12-18T10:00:05Z" },
    ];
    expect(mergeOptimisticMessages(serverMsgs, confirmedOpt)).toBe(serverMsgs);
    expect(mergeOptimisticMessages(serverMsgs, pendingOpt)).toHaveLength(2);
  });

  it("mergeRoomStreamPayload applies lightweight activity deltas without mutating messages reference", () => {
    const baseMessages: TeamMessageView[] = [
      { id: "m1", roomId: "ch-1", authorKind: "employee", authorId: "pm", authorName: "林策", content: "hi", createdAt: "2026-12-18T10:00:00Z" },
    ];
    const baseView = {
      instanceId: "inst-1",
      sequence: 5,
      room: { id: "ch-1" },
      members: MEMBERS,
      messages: baseMessages,
      artifacts: [],
      ghLinks: [],
      busy: false,
    } as unknown as TeamRoomView;

    // Stale activity delta should be ignored
    const stale = mergeRoomStreamPayload(baseView, {
      kind: "activity",
      roomId: "ch-1",
      instanceId: "inst-1",
      sequence: 4,
      busy: true,
    });
    expect(stale).toBe(baseView);

    // Fresh activity delta updates activeActivities while keeping exact messages reference!
    const merged = mergeRoomStreamPayload(baseView, {
      kind: "activity",
      roomId: "ch-1",
      instanceId: "inst-1",
      sequence: 6,
      busy: true,
      activeActorId: "coder",
      activeActivities: [
        { runId: "r1", employeeId: "coder", phase: "streaming", streamText: "streaming...", toolCount: 1, startedAt: "2026-12-18T10:00:01Z" },
      ],
    });
    expect(merged?.sequence).toBe(6);
    expect(merged?.busy).toBe(true);
    expect(merged?.activeActivities?.[0]?.streamText).toBe("streaming...");
    expect(merged?.messages).toBe(baseMessages);

    // Server restart resets sequence under a new instanceId — must NOT be dropped as stale!
    const restartedSnapshot = {
      ...baseView,
      instanceId: "inst-2",
      sequence: 1,
      busy: false,
      messages: [
        ...baseMessages,
        { id: "m2", roomId: "ch-1", authorKind: "user", authorId: "user", authorName: "我", content: "after restart", createdAt: "2026-12-18T10:05:00Z" },
      ],
    } as unknown as TeamRoomView;
    const afterRestart = mergeRoomStreamPayload(merged, restartedSnapshot);
    expect(afterRestart?.instanceId).toBe("inst-2");
    expect(afterRestart?.sequence).toBe(1);
    expect(afterRestart?.messages).toHaveLength(2);
  });
});
