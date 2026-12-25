import type { JsonObject, Tool } from "@alpha/adk/core";
import type { CodingContext } from "@alpha/coding-agent";
import type { SessionLoopView, TimerCancelCondition } from "../chat/contracts";
import type { CreateCronLoopInput, CreateWakeupInput } from "../server/session-wakeup";

export const LOOP_TOOL_NAMES = new Set<string>([
  "loop_wakeup",
  "loop_create",
  "loop_list",
  "loop_cancel",
]);

export const LOOP_READ_ONLY_TOOL_NAMES = new Set<string>([
  "loop_list",
  "loop_cancel",
]);

export const LOOP_INSTRUCTIONS = `In-session reactive wakeups and loops (\`alphacode loop\` via \`run_command\`):
- For local background commands launched via \`run_command\`, the system wakes you automatically when they exit—never poll in a loop or run shell \`sleep\`.
- When waiting on external asynchronous progress (remote CI, deployments, PR reviews) or scheduling a fallback timeout alongside a background task, run \`alphacode loop wakeup --delay <sec> --prompt "<text>" [--reason "<text>"] [--condition any|never|task:<taskId>]\` via \`run_command\` and end your turn cleanly so the user retains control.
- Prompt cache guidance: for active polling, prefer \`--delay\` between 180 and 270 to stay inside the 5-minute prompt cache window; for slower checks, use 600–3600. Use \`--condition any\` or \`--condition task:<taskId>\` for fallback timeouts so they auto-cancel if the awaited event arrives early.
- For fixed intervals/cron, run \`alphacode loop create --expression "<expr>" --prompt "<text>"\`. Inspect or stop active loops with \`alphacode loop list\` and \`alphacode loop cancel <loopId|--all>\`.`;

export interface RuntimeLoopBridge {
  createWakeup(input: CreateWakeupInput): SessionLoopView;
  createCron(input: CreateCronLoopInput): { readonly ok: true; readonly loop: SessionLoopView } | { readonly ok: false; readonly error: string };
  listLoops(): readonly SessionLoopView[];
  pauseLoop(loopId: string): SessionLoopView | undefined;
  resumeLoop(loopId: string): SessionLoopView | undefined;
  cancelLoop(loopId: string): boolean;
  cancelAllLoops(): number;
}

function asString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function parseTimerCondition(value: unknown): TimerCancelCondition | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "never" || trimmed === "any") return trimmed;
  if (trimmed.startsWith("task:") && trimmed.length > 5 && trimmed.length <= 80) {
    return trimmed as `task:${string}`;
  }
  return undefined;
}

export function createLoopTools(bridge: RuntimeLoopBridge): readonly Tool<CodingContext<undefined>>[] {
  const loopWakeupTool: Tool<CodingContext<undefined>> = {
    info: {
      name: "loop_wakeup",
      description: "Schedule a one-shot non-blocking wakeup in this session after delaySeconds (clamped to 60–3600s). Use instead of shell sleep or polling when waiting on external progress (CI, deploys, PRs) or setting a fallback deadline. End your turn after calling this.",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          delaySeconds: { type: "number", description: "Seconds to wait before waking up (clamped to 60–3600; 180–270 keeps 5m prompt cache warm)." },
          prompt: { type: "string", description: "Instruction to execute when woken up." },
          reason: { type: "string", description: "Short human-readable reason shown in the UI (e.g., 'Waiting for PR #128 CI')." },
          timerCondition: { type: "string", description: "Early-cancel rule: 'any' (default, cancels on user reply or any background event), 'never', or 'task:<taskId>' (cancels when that task finishes)." },
          checkCommand: { type: "string", description: "Optional read-only shell command to pre-check before waking the LLM; skips LLM call if output hash is unchanged." },
          useLoopFile: { type: "boolean", description: "If true, re-read loop.md dynamically when this wakeup fires." },
        },
        required: ["delaySeconds", "prompt"],
        additionalProperties: false,
      },
    },
    prepare(raw) {
      const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
      const delaySeconds = asNumber(args.delaySeconds);
      const prompt = asString(args.prompt, 8000);
      if (delaySeconds === undefined || !prompt) {
        throw Object.assign(new Error("TOOL_INPUT_INVALID"), { code: "TOOL_INPUT_INVALID" });
      }
      const reason = asString(args.reason, 160);
      const timerCondition = parseTimerCondition(args.timerCondition);
      const checkCommand = asString(args.checkCommand, 500);
      const useLoopFile = asBoolean(args.useLoopFile);
      return {
        arguments: {
          delaySeconds,
          prompt,
          ...(reason ? { reason } : {}),
          ...(timerCondition ? { timerCondition } : {}),
          ...(checkCommand ? { checkCommand } : {}),
          ...(useLoopFile !== undefined ? { useLoopFile } : {}),
        },
        execute() {
          const loop = bridge.createWakeup({
            delaySeconds,
            prompt,
            ...(reason ? { reason } : {}),
            ...(timerCondition ? { timerCondition } : {}),
            ...(checkCommand ? { checkCommand } : {}),
            ...(useLoopFile ? { useLoopFile } : {}),
          });
          return JSON.stringify({
            ok: true,
            data: {
              id: loop.id,
              kind: loop.kind,
              delaySeconds: loop.delaySeconds,
              nextFireAt: new Date(loop.nextFireAt).toISOString(),
              timerCondition: loop.timerCondition,
              cacheWarm: (loop.delaySeconds ?? 0) <= 285,
              hint: "Wakeup scheduled. End your turn now without polling; the system will resume you automatically.",
            },
          });
        },
      };
    },
  };

  const loopCreateTool: Tool<CodingContext<undefined>> = {
    info: {
      name: "loop_create",
      description: "Create a fixed-interval or cron-based recurring prompt inside this session (minimum interval 1m, e.g. 'every 5m', 'every 1h', 'daily 09:00', or 5-field cron). Survives window close while the local engine runs, and expires automatically after ttlHours (default 7 days).",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          expression: { type: "string", description: "Cadence expression: 'every 1m', 'every 5m', 'every 1h', 'daily 09:00', 'weekdays 09:00', or 5-field cron." },
          prompt: { type: "string", description: "Prompt to run on each trigger." },
          reason: { type: "string", description: "Short summary label shown in the UI." },
          recurring: { type: "boolean", description: "Default true. Set false for a one-shot scheduled run." },
          maxRuns: { type: "number", description: "Optional maximum number of executions before auto-cancelling." },
          ttlHours: { type: "number", description: "Optional expiration lifetime in hours (default 168 = 7 days, max 720 = 30 days)." },
          exactTiming: { type: "boolean", description: "Disable anti-thundering-herd jitter when exact wall-clock timing is required." },
          checkCommand: { type: "string", description: "Optional read-only shell command to pre-check before waking the LLM; skips LLM call if output hash is unchanged." },
          useLoopFile: { type: "boolean", description: "If true, hot-reload loop.md on every iteration." },
        },
        required: ["expression", "prompt"],
        additionalProperties: false,
      },
    },
    prepare(raw) {
      const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
      const expression = asString(args.expression, 120);
      const prompt = asString(args.prompt, 8000);
      if (!expression || !prompt) {
        throw Object.assign(new Error("TOOL_INPUT_INVALID"), { code: "TOOL_INPUT_INVALID" });
      }
      const reason = asString(args.reason, 160);
      const recurring = asBoolean(args.recurring);
      const maxRuns = asNumber(args.maxRuns);
      const ttlHours = asNumber(args.ttlHours);
      const exactTiming = asBoolean(args.exactTiming);
      const checkCommand = asString(args.checkCommand, 500);
      const useLoopFile = asBoolean(args.useLoopFile);
      return {
        arguments: {
          expression,
          prompt,
          ...(reason ? { reason } : {}),
          ...(recurring !== undefined ? { recurring } : {}),
          ...(maxRuns !== undefined ? { maxRuns } : {}),
          ...(ttlHours !== undefined ? { ttlHours } : {}),
          ...(exactTiming !== undefined ? { exactTiming } : {}),
          ...(checkCommand ? { checkCommand } : {}),
          ...(useLoopFile !== undefined ? { useLoopFile } : {}),
        },
        execute() {
          const outcome = bridge.createCron({
            expression,
            prompt,
            ...(reason ? { reason } : {}),
            ...(recurring !== undefined ? { recurring } : {}),
            ...(maxRuns !== undefined ? { maxRuns } : {}),
            ...(ttlHours !== undefined ? { ttlHours } : {}),
            ...(exactTiming !== undefined ? { exactTiming } : {}),
            ...(checkCommand ? { checkCommand } : {}),
            ...(useLoopFile ? { useLoopFile } : {}),
          });
          if (!outcome.ok) {
            return JSON.stringify({ ok: false, code: "INVALID_LOOP_SCHEDULE", detail: { error: outcome.error } });
          }
          return JSON.stringify({
            ok: true,
            data: {
              id: outcome.loop.id,
              kind: outcome.loop.kind,
              expression: outcome.loop.expression,
              nextFireAt: new Date(outcome.loop.nextFireAt).toISOString(),
              expiresAt: new Date(outcome.loop.expiresAt).toISOString(),
              ...(outcome.loop.maxRuns !== undefined ? { maxRuns: outcome.loop.maxRuns } : {}),
            },
          });
        },
      };
    },
  };

  const loopListTool: Tool<CodingContext<undefined>> = {
    info: {
      name: "loop_list",
      description: "List all active or paused in-session wakeups and recurring loops.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    prepare() {
      return {
        arguments: {},
        execute() {
          const loops = bridge.listLoops();
          return JSON.stringify({
            ok: true,
            data: {
              count: loops.length,
              loops: loops.map(loop => ({
                id: loop.id,
                kind: loop.kind,
                status: loop.status,
                ...(loop.expression ? { expression: loop.expression } : {}),
                ...(loop.delaySeconds !== undefined ? { delaySeconds: loop.delaySeconds } : {}),
                ...(loop.reason ? { reason: loop.reason } : {}),
                prompt: loop.prompt.slice(0, 200),
                runCount: loop.runCount,
                ...(loop.maxRuns !== undefined ? { maxRuns: loop.maxRuns } : {}),
                nextFireAt: new Date(loop.nextFireAt).toISOString(),
              })),
            },
          });
        },
      };
    },
  };

  const loopCancelTool: Tool<CodingContext<undefined>> = {
    info: {
      name: "loop_cancel",
      description: "Cancel one in-session wakeup/loop by its 8-character id, or cancel all loops in this session with all: true.",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "8-character loop id from loop_list." },
          all: { type: "boolean", description: "Set true to cancel every loop and wakeup in this session." },
        },
        additionalProperties: false,
      },
    },
    prepare(raw) {
      const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
      const id = asString(args.id, 64);
      const all = asBoolean(args.all);
      if (!id && !all) {
        throw Object.assign(new Error("TOOL_INPUT_INVALID"), { code: "TOOL_INPUT_INVALID" });
      }
      return {
        arguments: { ...(id ? { id } : {}), ...(all !== undefined ? { all } : {}) },
        execute() {
          if (all || !id) {
            const removed = bridge.cancelAllLoops();
            return JSON.stringify({ ok: true, data: { cancelledAll: true, removed } });
          }
          const removed = bridge.cancelLoop(id);
          return JSON.stringify(
            removed
              ? { ok: true, data: { id, cancelled: true } }
              : { ok: false, code: "LOOP_NOT_FOUND", detail: { id } },
          );
        },
      };
    },
  };

  return [loopWakeupTool, loopCreateTool, loopListTool, loopCancelTool];
}
