import type { GenerateResult, LanguageModel, Message, ThinkingLevel } from "@alpha/provider";
import type { AlfiMessage, PersonalPendingConfirm } from "./contracts";

export const VOICE_HANDOFF_OPEN = "[[HANDOFF:";
export const VOICE_HANDOFF_CLOSE = "]]";

const FAST_BRAIN_SYSTEM_PROMPT = [
  "你是 Alfi 的实时语音快脑（System 1），正在和用户语音通话。",
  "最高优先级是极速、自然、像熟人打电话一样脱口而出：",
  "1. 每次回复必须极短（1-2 句纯口语，通常 10-45 字），开头前 2-6 字尽快带逗号或感叹号（如“好呀，”“明白，”“我在呢，”），以便语音第一时间出声。",
  "2. 严禁输出 Markdown、代码块、列表、表格、URL、任务 ID、命令名或工具名。",
  "3. 闲聊、情绪回应、常识问答、解释概念，或直接根据下方实时状态能回答的问题（比如在跑哪些任务、有哪些项目、有没有待确认事项），直接口语答完，不要附加任何标记。",
  "4. 凡是需要实际执行后台操作的请求——包括改代码、查代码/文件、写文档、调研、派后台 Worker、取消/调整后台任务、查外部连接器（GitHub/Notion/Linear/飞书/MCP）、管定时任务、给团队频道发指令、同意/拒绝待确认事项、查或记长期记忆——先立刻用一句自然口语接话（告诉用户已经马上去办），然后在整段回复的最末尾紧跟一行交棒标记：[[HANDOFF:一句清晰具体的执行目标]]。",
  "5. 交棒标记必须放在口语回复之后，且只能出现一次；不要在口语里提到“慢脑”“交棒”或“HANDOFF”。",
].join("\n");

export interface FastBrainContextSnapshot {
  readonly recentMessages: readonly AlfiMessage[];
  readonly projects: readonly { readonly id: string; readonly name: string }[];
  readonly activeTasks: readonly { readonly id: string; readonly title: string; readonly status: string }[];
  readonly pendingConfirms: readonly PersonalPendingConfirm[];
  readonly connectedConnectors: readonly string[];
}

export interface FastBrainTurnResult {
  readonly spokenText: string;
  readonly handoffGoal?: string;
}

export type FastBrainStreamEvent =
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "done"; readonly spokenText: string; readonly handoffGoal?: string };

/**
 * Streaming filter that strips trailing `[[HANDOFF:...]]` markers without stalling
 * normal spoken text. At most 10 characters are buffered when `[` appears.
 */
export function createHandoffTagFilter() {
  let pending = "";
  let inHandoff = false;
  let handoffRaw = "";

  return {
    push(chunk: string): string {
      if (!chunk) return "";
      if (inHandoff) {
        handoffRaw += chunk;
        return "";
      }

      const combined = pending + chunk;
      pending = "";

      const openIdx = combined.indexOf(VOICE_HANDOFF_OPEN);
      if (openIdx >= 0) {
        const before = combined.slice(0, openIdx);
        inHandoff = true;
        handoffRaw = combined.slice(openIdx + VOICE_HANDOFF_OPEN.length);
        return before;
      }

      // Hold back only a trailing prefix that could still complete `[[HANDOFF:`.
      const maxHold = Math.min(combined.length, VOICE_HANDOFF_OPEN.length - 1);
      let holdLen = 0;
      for (let len = maxHold; len >= 1; len--) {
        if (VOICE_HANDOFF_OPEN.startsWith(combined.slice(combined.length - len))) {
          holdLen = len;
          break;
        }
      }

      if (holdLen > 0) {
        pending = combined.slice(combined.length - holdLen);
        return combined.slice(0, combined.length - holdLen);
      }

      return combined;
    },

    finish(): { readonly tail: string; readonly handoffGoal?: string } {
      if (!inHandoff) {
        const tail = pending;
        pending = "";
        return { tail };
      }

      const closeIdx = handoffRaw.indexOf(VOICE_HANDOFF_CLOSE);
      const extracted = (closeIdx >= 0 ? handoffRaw.slice(0, closeIdx) : handoffRaw).trim();
      handoffRaw = "";
      return {
        tail: "",
        ...(extracted ? { handoffGoal: extracted } : {}),
      };
    },
  };
}

function buildLiveContextNote(ctx: FastBrainContextSnapshot): string {
  const lines: string[] = [];
  if (ctx.projects.length > 0) {
    lines.push(`已连接项目：${ctx.projects.slice(0, 10).map(p => p.name).join("、")}`);
  }
  if (ctx.activeTasks.length > 0) {
    lines.push(`进行中后台任务：${ctx.activeTasks.slice(0, 6).map(t => `${t.title}(${t.status})`).join("；")}`);
  }
  if (ctx.pendingConfirms.length > 0) {
    lines.push(`待用户确认：${ctx.pendingConfirms.slice(0, 4).map(c => c.prompt.slice(0, 80)).join("；")}`);
  }
  if (ctx.connectedConnectors.length > 0) {
    lines.push(`已启用连接器：${ctx.connectedConnectors.slice(0, 8).join("、")}`);
  }
  return lines.join("\n");
}

export function buildFastBrainMessages(
  userText: string,
  ctx: FastBrainContextSnapshot,
): Message[] {
  const messages: Message[] = [
    { role: "system", content: FAST_BRAIN_SYSTEM_PROMPT },
  ];

  // Keep only a compact rolling window of recent finalized user/assistant turns so prefill stays tiny.
  const recent = ctx.recentMessages
    .filter((msg): msg is AlfiMessage & { readonly role: "user" | "assistant" } =>
      (msg.role === "user" || msg.role === "assistant") && !msg.streaming && msg.text.trim().length > 0,
    )
    .slice(-8);

  for (const msg of recent) {
    const clipped = msg.text.trim().slice(0, 260);
    if (!clipped) continue;
    messages.push({ role: msg.role, content: clipped });
  }

  const liveContext = buildLiveContextNote(ctx);
  const finalUserContent = liveContext
    ? `[实时状态快照]\n${liveContext}\n\n[用户刚刚说]\n${userText.trim()}`
    : userText.trim();

  messages.push({ role: "user", content: finalUserContent });
  return messages;
}

function resolveFastThinkingLevel(model: LanguageModel): ThinkingLevel | undefined {
  const meta = model.metadata;
  if (!meta || meta.reasoning !== true || meta.compat?.supportsReasoningEffort === false) {
    return undefined;
  }
  const map = meta.thinkingLevelMap;
  if (map) {
    if (map.minimal != null) return "minimal";
    if (map.low != null) return "low";
    return undefined;
  }
  return "minimal";
}

/**
 * Streams a low-latency System 1 voice turn directly via `LanguageModel.stream()`,
 * bypassing ADK agent loops, tool schemas, and heavy context loading.
 */
export async function* streamFastBrainTurn(options: {
  readonly model: LanguageModel;
  readonly adapter: string;
  readonly userText: string;
  readonly context: FastBrainContextSnapshot;
  readonly signal?: AbortSignal;
  readonly onUsage?: (usage: NonNullable<GenerateResult["usage"]>) => void;
}): AsyncIterable<FastBrainStreamEvent> {
  const messages = buildFastBrainMessages(options.userText, options.context);
  const filter = createHandoffTagFilter();
  const thinkingLevel = resolveFastThinkingLevel(options.model);
  let spokenText = "";

  const stream = options.model.stream({
    messages,
    maxOutputTokens: 220,
    temperature: 0.6,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(options.adapter !== "anthropic-messages" ? { promptCacheKey: "alfi-voice-fast-brain-v1" } : {}),
    signal: options.signal,
  });

  for await (const event of stream) {
    if (options.signal?.aborted) {
      throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
    }
    if (event.type === "text-delta" && event.text) {
      const visible = filter.push(event.text);
      if (visible) {
        spokenText += visible;
        yield { type: "text-delta", text: visible };
      }
    } else if (event.type === "finish" && event.result.usage) {
      options.onUsage?.(event.result.usage);
    }
  }

  const final = filter.finish();
  if (final.tail) {
    spokenText += final.tail;
    yield { type: "text-delta", text: final.tail };
  }

  yield {
    type: "done",
    spokenText: spokenText.trim(),
    ...(final.handoffGoal ? { handoffGoal: final.handoffGoal } : {}),
  };
}
