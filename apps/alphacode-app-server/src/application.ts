import type { CreateProviderOptions } from "@alpha/provider";
import { createApprovals } from "./chat/approval";
import { createChat } from "./chat/controller";
import type { Chat } from "./chat/contracts";
import type { AppConfig } from "./config";
import { createRuntime, type RuntimeBrowserOptions, type RuntimeMemoryOptions, type RuntimeScheduleOptions, type RuntimeWakeupOptions } from "./runtime/create-runtime";
import type { SessionHandoff } from "./server/handoff";
import type { RuntimeTrace } from "./runtime/trace-bridge";
import type { UploadStore } from "./uploads";
import type { UsageRecorder } from "./usage/contracts";

export async function createApplication(config: AppConfig, options: {
  provider?: CreateProviderOptions;
  restore?: SessionHandoff;
  trace?: RuntimeTrace;
  usage?: UsageRecorder;
  memory?: RuntimeMemoryOptions;
  uploads?: UploadStore;
  schedules?: RuntimeScheduleOptions;
  browser?: RuntimeBrowserOptions;
  wakeup?: RuntimeWakeupOptions;
} = {}): Promise<Chat> {
  const approvals = createApprovals();
  const runtime = await createRuntime(config, {
    approve: approvals.request,
    provider: options.provider,
    trace: options.trace,
    usage: options.usage,
    memory: options.memory,
    uploads: options.uploads,
    schedules: options.schedules,
    browser: options.browser,
    wakeup: options.wakeup,
    draftSessionId: options.restore && !options.restore.persisted ? options.restore.sessionId : undefined,
    permissionModeSource: options.restore && !options.restore.persisted ? options.restore.state.permissionModeSource : undefined,
  });
  return createChat(runtime, approvals, options.restore?.state);
}
