import { randomUUID } from "node:crypto";
import type { Agent, AgentEvent } from "@alpha/adk/core";
import { createCodingAgent, runCommandTool, type CodingContext } from "@alpha/coding-agent";
import { createContextManager } from "@alpha/context";
import type { GenerateInput, LanguageModel, StreamEvent, ThinkingLevel } from "@alpha/provider";
import type { ProviderAdapterKind } from "../chat/contracts";
import { loadBuiltinSkillDoc } from "../virtual-cli-agent";
import { isRedLineCommand } from "./orchestrator";

const DEFAULT_IDLE_RESET_MS = 15 * 60 * 1000;
const DEFAULT_DESKTOP_SESSION_KEY = "alfi-desktop";

const LOW_ONLY_REASONING_MODEL_RE = /^(?:.*\/)?o[134](?:[-_.]|$)/i;
const MINIMAL_REASONING_MODEL_RE = /(?:^|\/)(?:gpt-5(?!-pro)|gemini-2\.5|gemini-3|qwen3|qwq|glm-(?:4\.[567]|5)|kimi-k2\.5|doubao-seed|deepseek-r1|deepseek-reasoner|minimax-m2)/i;
const ADAPTIVE_ANTHROPIC_MODEL_RE = /(?:^|\/)claude-(?:opus-4-[56]|sonnet-4-6|haiku-4-5)/i;

export type DesktopTurnEvent =
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "activity"; readonly label?: string }
  | {
      readonly type: "done";
      readonly text: string;
      readonly status: string;
    };

export interface DesktopSessionOptions {
  readonly resolveModel: () => Promise<{
    readonly model: LanguageModel;
    readonly adapter?: ProviderAdapterKind;
    readonly fingerprint: string;
  }>;
  readonly resolveCwd: () => Promise<string>;
  readonly sessionKey?: string;
  readonly idleResetMs?: number;
  readonly createAgentFn?: typeof createCodingAgent;
  readonly onUsage?: (usage: {
    readonly providerId: string;
    readonly modelId: string;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
  }) => void;
  readonly onStateChange?: (state: { readonly busy: boolean; readonly activityHint?: string }) => void;
}

export interface PersonalDesktopSession {
  /** Streams a single turn on the singleton in-memory desktop agent (serializes / interrupts prior run cleanly). */
  streamTurn(
    input: string,
    options?: { readonly signal?: AbortSignal; readonly voiceMode?: boolean; readonly deepThinking?: boolean },
  ): AsyncIterable<DesktopTurnEvent>;
  /** Attempts ADK native mid-run steer when already running; returns true if accepted into active run. */
  steer(input: string): Promise<boolean>;
  /** Aborts any active desktop turn without clearing in-memory conversation context. */
  cancel(): void;
  /** Aborts any active turn and closes the in-memory agent, wiping ephemeral history and context. */
  reset(): Promise<void>;
  /** Marks cached model dirty so the next turn rebuilds the agent if the model/provider changed. */
  invalidateModel(): void;
  isBusy(): boolean;
  getActivityHint(): string | undefined;
  close(): Promise<void>;
}

/**
 * Computes the ordered candidate `thinkingLevel` chain to minimize or disable
 * deep thinking latency in Desktop Mode while staying compatible across providers.
 * Always terminates with `undefined` so unsupported providers seamlessly fall back.
 */
export function resolveDesktopFastThinkingCandidates(
  model: LanguageModel,
  adapter?: ProviderAdapterKind,
): readonly (ThinkingLevel | undefined)[] {
  const isAnthropic = adapter === "anthropic-messages";
  const meta = model.metadata;

  if (meta) {
    if (meta.reasoning === false || meta.compat?.supportsReasoningEffort === false) {
      return [undefined];
    }
    if (meta.thinkingLevelMap) {
      const candidates: (ThinkingLevel | undefined)[] = [];
      if (!isAnthropic && meta.thinkingLevelMap.minimal != null) candidates.push("minimal");
      if (meta.thinkingLevelMap.low != null) candidates.push("low");
      candidates.push(undefined);
      return candidates;
    }
    if (meta.reasoning === true) {
      return isAnthropic ? ["low", undefined] : ["minimal", "low", undefined];
    }
  }

  const id = model.modelId;
  if (LOW_ONLY_REASONING_MODEL_RE.test(id)) {
    return ["low", undefined];
  }
  if (MINIMAL_REASONING_MODEL_RE.test(id)) {
    return isAnthropic ? ["low", undefined] : ["minimal", "low", undefined];
  }
  if (isAnthropic && ADAPTIVE_ANTHROPIC_MODEL_RE.test(id)) {
    return ["low", undefined];
  }
  return [undefined];
}

function isThinkingRejectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; status?: unknown };
  if (err.code === "INVALID_INPUT") return true;
  if (err.code === "REQUEST_FAILED" && (err.status === 400 || err.status === 422)) return true;
  return false;
}

function wrapDesktopModel(
  model: LanguageModel,
  options: {
    readonly adapter?: ProviderAdapterKind;
    readonly isDeepThinking: () => boolean;
  },
): LanguageModel {
  const fastCandidates = resolveDesktopFastThinkingCandidates(model, options.adapter);
  let fastCandidateIndex = 0;

  const prepareInput = (input: GenerateInput, levelOverride: ThinkingLevel | undefined): GenerateInput => {
    if (options.isDeepThinking()) return input;
    if (levelOverride === undefined) {
      if (input.thinkingLevel === undefined) return input;
      const rest: GenerateInput = { ...input };
      delete rest.thinkingLevel;
      return rest;
    }
    return { ...input, thinkingLevel: levelOverride };
  };

  return {
    get provider() { return model.provider; },
    get modelId() { return model.modelId; },
    get metadata() { return model.metadata; },
    async generate(input) {
      if (options.isDeepThinking()) {
        return model.generate(input);
      }
      while (true) {
        const level = fastCandidates[fastCandidateIndex];
        try {
          return await model.generate(prepareInput(input, level));
        } catch (error) {
          if (level !== undefined && fastCandidateIndex + 1 < fastCandidates.length && isThinkingRejectionError(error)) {
            fastCandidateIndex += 1;
            continue;
          }
          throw error;
        }
      }
    },
    async *stream(input): AsyncIterable<StreamEvent> {
      if (options.isDeepThinking()) {
        yield* model.stream(input);
        return;
      }
      while (true) {
        const level = fastCandidates[fastCandidateIndex];
        let yieldedAny = false;
        try {
          for await (const event of model.stream(prepareInput(input, level))) {
            yieldedAny = true;
            yield event;
          }
          return;
        } catch (error) {
          if (
            !yieldedAny
            && level !== undefined
            && fastCandidateIndex + 1 < fastCandidates.length
            && isThinkingRejectionError(error)
          ) {
            fastCandidateIndex += 1;
            continue;
          }
          throw error;
        }
      }
    },
  };
}

function describeDesktopToolActivity(toolName: string, args: unknown): string {
  if (toolName !== "run_command" || !args || typeof args !== "object") {
    return "正在操作桌面";
  }
  const cmd = typeof (args as { command?: unknown }).command === "string"
    ? (args as { command: string }).command.trim()
    : "";
  if (/\bagent-desktop\b/.test(cmd)) {
    if (/\b(?:snapshot|list-windows|list-apps|list-surfaces|find|get|is|status)\b/.test(cmd)) {
      return "正在观察当前桌面";
    }
    if (/\blaunch\b/.test(cmd)) {
      return "正在打开应用";
    }
    if (/\b(?:click|double-click|right-click|set-value|type|press|select|check|uncheck|scroll|focus-window)\b/.test(cmd)) {
      return "正在操作桌面控件";
    }
  }
  if (/\b(?:Get-StartApps|mdfind)\b/i.test(cmd)) {
    return "正在查找已安装应用";
  }
  if (/\b(?:Start-Process|explorer\.exe|open\s+-a|gtk-launch)\b/i.test(cmd)) {
    return "正在打开应用";
  }
  return "正在执行桌面指令";
}

function buildDesktopInstructions(skillBody: string | undefined): string {
  const parts = [
    "你是专属「桌面模式（Computer Use）」智能体，直接操作用户当前这台电脑上的真实桌面应用和真实浏览器。",
    "工作原则：",
    "1. 使用 `run_command` 调用 `agent-desktop` 操控本机真实窗口与控件；绝对不要调用 `agent-browser`（本模式不启用无头浏览器）。",
    "2. **打开应用务必完整查找，绝不轻言找不到**：先查 `agent-desktop list-windows` 看是否已打开；若 `agent-desktop launch \"<应用名>\"` 返回 `APP_NOT_FOUND`（Windows 上抖音、微信、飞书、QQ、网易云音乐等中文或未注册 App Paths 的软件都会如此），立刻用系统原生方式查找已安装应用（Windows 执行 `Get-StartApps | Where-Object { $_.Name -match '<关键词>' } | Select-Object Name, AppID | ConvertTo-Json -Compress`，找到后用 `Start-Process explorer.exe \"shell:AppsFolder\\<AppID>\"` 或完整 `.exe` 路径启动；macOS 查 `/Applications` 或 `mdfind` 再 `open -a`；Linux 查 `.desktop`），再用 `agent-desktop list-windows` 确认窗口已出现。",
    "3. 默认全程零截图，只用无障碍树（`list-windows` / `snapshot -i --compact` / `find` / `get` / `is`）定位并通过 `@ref` 执行动作；尽量用 `--wait-for` 合并动作与验证，减少轮次，追求亚秒级响应。",
    "4. 涉及支付、删除文件/数据、对外发消息、强制关闭未保存应用（`close-app --force`）或密码管理器等高危操作时，先停下来用一句简短口语向用户确认，再决定是否执行。",
    "5. 回复简短自然（适合直接阅读和语音播报），通常 1–2 句纯口语告诉用户完成了什么或需要什么确认，不要输出 Markdown、代码块、命令名或 @ref 编号。",
  ];
  if (skillBody) {
    parts.push("", "---", "", skillBody);
  }
  return parts.join("\n");
}

export function createPersonalDesktopSession(options: DesktopSessionOptions): PersonalDesktopSession {
  const sessionKey = options.sessionKey ?? DEFAULT_DESKTOP_SESSION_KEY;
  const idleResetMs = options.idleResetMs ?? DEFAULT_IDLE_RESET_MS;
  const agentFactory = options.createAgentFn ?? createCodingAgent;

  let agent: Agent<CodingContext<undefined>> | undefined;
  let activeModelInfo: { readonly provider: string; readonly modelId: string } | undefined;
  let activeModelFingerprint: string | undefined;
  let activeTurnDeepThinking = false;
  let modelDirty = false;
  let closed = false;
  let busy = false;
  let activityHint: string | undefined;
  let activeRunAbort: AbortController | undefined;
  let activeRunPromise: Promise<void> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let initPromise: Promise<Agent<CodingContext<undefined>>> | undefined;

  function emitState() {
    options.onStateChange?.({ busy, ...(activityHint ? { activityHint } : {}) });
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  }

  function scheduleIdleReset() {
    clearIdleTimer();
    if (closed || idleResetMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (!busy && agent) {
        void disposeAgent();
      }
    }, idleResetMs);
    idleTimer.unref?.();
  }

  async function disposeAgent() {
    clearIdleTimer();
    const prev = agent;
    agent = undefined;
    activeModelInfo = undefined;
    activeModelFingerprint = undefined;
    initPromise = undefined;
    if (prev) {
      await prev.close().catch(() => undefined);
    }
  }

  async function ensureAgent(): Promise<Agent<CodingContext<undefined>>> {
    if (closed) throw Object.assign(new Error("DESKTOP_SESSION_CLOSED"), { status: 503, code: "DESKTOP_SESSION_CLOSED" });
    const resolved = await options.resolveModel();
    if (closed) throw Object.assign(new Error("DESKTOP_SESSION_CLOSED"), { status: 503, code: "DESKTOP_SESSION_CLOSED" });

    if (agent && !modelDirty && activeModelFingerprint === resolved.fingerprint) {
      return agent;
    }
    if (agent) {
      await disposeAgent();
    }
    modelDirty = false;
    initPromise ??= (async () => {
      const cwd = await options.resolveCwd();
      const skillDoc = await loadBuiltinSkillDoc("computer-use");
      const contextManager = createContextManager({
        namespace: "personal:desktop",
        sessionId: `desktop:${randomUUID()}`,
        auto: true,
      });

      const wrappedModel = wrapDesktopModel(resolved.model, {
        adapter: resolved.adapter,
        isDeepThinking: () => activeTurnDeepThinking,
      });

      const created = await agentFactory({
        model: wrappedModel,
        cwd,
        tools: [runCommandTool],
        skills: [],
        projectInstructions: false,
        commandTimeoutMs: 30_000,
        commandMaxTimeoutMs: 60_000,
        commandEnv: {
          AGENT_DESKTOP_SESSION: sessionKey,
        },
        instructions: buildDesktopInstructions(skillDoc?.body),
        policy: {
          decide(action) {
            if (action.kind !== "command" || action.preview.type !== "command") return "deny";
            if (isRedLineCommand(action.preview.command)) return "deny";
            return "allow";
          },
        },
        limits: {
          maxModelCalls: 16,
          maxToolCalls: 32,
          timeoutMs: 120_000,
        },
        plugins: [contextManager.plugin()],
      });

      agent = created;
      activeModelInfo = { provider: resolved.model.provider, modelId: resolved.model.modelId };
      activeModelFingerprint = resolved.fingerprint;
      return created;
    })().finally(() => {
      initPromise = undefined;
    });

    return await initPromise;
  }

  return {
    async *streamTurn(input, turnOptions = {}) {
      const trimmed = input.trim();
      if (!trimmed) {
        throw Object.assign(new Error("INVALID_INPUT"), { status: 400, code: "INVALID_INPUT" });
      }
      if (closed) {
        throw Object.assign(new Error("DESKTOP_SESSION_CLOSED"), { status: 503, code: "DESKTOP_SESSION_CLOSED" });
      }

      clearIdleTimer();

      // Single-lane mutual exclusion: if a previous desktop turn is still running,
      // abort it and wait for it to finish cleanly so two desktop actions never fight.
      if (activeRunPromise) {
        activeRunAbort?.abort();
        await activeRunPromise.catch(() => undefined);
      }
      if (closed || turnOptions.signal?.aborted) {
        throw Object.assign(new Error("DESKTOP_ABORTED"), { status: 499, code: "DESKTOP_ABORTED" });
      }

      const liveAgent = await ensureAgent();
      if (closed || turnOptions.signal?.aborted) {
        throw Object.assign(new Error("DESKTOP_ABORTED"), { status: 499, code: "DESKTOP_ABORTED" });
      }

      activeTurnDeepThinking = Boolean(turnOptions.deepThinking);

      const runAbort = new AbortController();
      activeRunAbort = runAbort;
      const onCallerAbort = () => runAbort.abort();
      turnOptions.signal?.addEventListener("abort", onCallerAbort, { once: true });

      const queue: DesktopTurnEvent[] = [];
      let wake: (() => void) | null = null;
      let finished = false;
      let runError: unknown;
      let finalText = "";
      let finalStatus = "completed";

      const notifyWake = () => {
        const fn = wake;
        wake = null;
        fn?.();
      };

      const push = (event: DesktopTurnEvent) => {
        queue.push(event);
        notifyWake();
      };

      busy = true;
      activityHint = "正在处理桌面指令";
      emitState();

      const unsubscribe = liveAgent.subscribe((event: AgentEvent) => {
        if (runAbort.signal.aborted) return;
        if (event.type === "model.delta" && event.text) {
          finalText += event.text;
          push({ type: "text-delta", text: event.text });
        } else if (event.type === "tool.start") {
          const assistantMsg = liveAgent.state.messages.find(msg => msg.id === event.assistantId);
          const toolCall = assistantMsg?.role === "assistant"
            ? assistantMsg.toolCalls.find(call => call.id === event.callId)
            : undefined;
          activityHint = describeDesktopToolActivity(event.name, toolCall?.arguments);
          emitState();
          push({ type: "activity", label: activityHint });
        } else if (event.type === "tool.end") {
          activityHint = "正在处理桌面指令";
          emitState();
          push({ type: "activity", label: activityHint });
        }
      });

      const promptRun = (async () => {
        try {
          const result = await liveAgent.prompt(trimmed, { signal: runAbort.signal });
          finalStatus = result.status;
          if (result.usage && activeModelInfo) {
            options.onUsage?.({
              providerId: activeModelInfo.provider,
              modelId: activeModelInfo.modelId,
              inputTokens: result.usage.inputTokens ?? 0,
              outputTokens: result.usage.outputTokens ?? 0,
              cacheReadTokens: result.usage.cacheReadTokens,
              cacheWriteTokens: result.usage.cacheWriteTokens,
            });
          }
          if (result.text && result.text.trim()) {
            finalText = result.text.trim();
          }
          if (result.status === "failed") {
            runError = Object.assign(new Error(result.error?.message || "DESKTOP_TURN_FAILED"), {
              code: result.error?.code || "DESKTOP_TURN_FAILED",
            });
          }
        } catch (error) {
          runError = error;
        } finally {
          unsubscribe();
          turnOptions.signal?.removeEventListener("abort", onCallerAbort);
          if (activeRunAbort === runAbort) activeRunAbort = undefined;
          busy = false;
          activityHint = undefined;
          emitState();
          finished = true;
          notifyWake();
          scheduleIdleReset();
        }
      })();

      activeRunPromise = promptRun.finally(() => {
        if (activeRunPromise === promptRun) activeRunPromise = undefined;
      });

      try {
        for (;;) {
          if (queue.length > 0) {
            const next = queue.shift();
            if (next) yield next;
            continue;
          }
          if (finished) break;
          await new Promise<void>(resolve => {
            wake = resolve;
          });
        }

        if (runError) {
          if (runAbort.signal.aborted) {
            throw Object.assign(new Error("DESKTOP_ABORTED"), { status: 499, code: "DESKTOP_ABORTED" });
          }
          throw runError;
        }

        yield {
          type: "done",
          text: finalText.trim(),
          status: finalStatus,
        };
      } finally {
        if (!finished) {
          runAbort.abort();
        }
        await activeRunPromise?.catch(() => undefined);
      }
    },

    async steer(input: string): Promise<boolean> {
      const trimmed = input.trim();
      if (!trimmed || !agent || !busy || !agent.state.canSteer) return false;
      return await agent.steer(trimmed);
    },

    cancel() {
      activeRunAbort?.abort();
    },

    async reset() {
      activeRunAbort?.abort();
      await activeRunPromise?.catch(() => undefined);
      await disposeAgent();
      busy = false;
      activityHint = undefined;
      emitState();
    },

    invalidateModel() {
      modelDirty = true;
    },

    isBusy() {
      return busy;
    },

    getActivityHint() {
      return activityHint;
    },

    async close() {
      closed = true;
      activeRunAbort?.abort();
      await activeRunPromise?.catch(() => undefined);
      await disposeAgent();
      busy = false;
      activityHint = undefined;
    },
  };
}
