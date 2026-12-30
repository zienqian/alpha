import { homedir } from "node:os";
import { join, resolve } from "node:path";

function resolveUserPath(baseDir: string, input: string): string {
  const expanded = input === "~" ? homedir() : /^~[/\\]/.test(input) ? join(homedir(), input.slice(2)) : input;
  return resolve(baseDir, expanded);
}
import { ConfigurationError, loadCliContext } from "./config";
import { parseCliArgs } from "./cli-args";
import { formatDoctorReport, runDoctor } from "./doctor";
import { composeExecPrompt, readStdinPrompt, runExec } from "./exec";
import { buildReviewPrompt } from "./prompts";
import { errorCode } from "@alpha/alphacode-app-server/errors";
import { bootstrapTranslator, configurationMessage, startupLocale } from "./i18n/bootstrap";
import { resolveLocale } from "./i18n/locale";
import { resolveCliLocale } from "./i18n/preferences";
import { version } from "../package.json";

const rawArgs = process.argv.slice(2);
const doubleDashIndex = rawArgs.indexOf("--");
const preSeparatorArgs = doubleDashIndex === -1 ? rawArgs : rawArgs.slice(0, doubleDashIndex);
let locale = resolveLocale("system", [process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale]);
try {
  locale = await startupLocale(process.env, rawArgs);
  if (rawArgs[0] === "schedule") {
    const { runScheduleCli } = await import("@alpha/alphacode-app-server/schedule-cli");
    const result = await runScheduleCli(rawArgs.slice(1), { env: process.env, cwd: process.cwd() });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exitCode = result.exitCode;
  } else if (rawArgs[0] === "plugin") {
    const { runPluginCli } = await import("@alpha/alphacode-app-server/plugin-cli");
    const result = await runPluginCli(rawArgs.slice(1), { env: process.env, cwd: process.cwd() });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exitCode = result.exitCode;
  } else if (preSeparatorArgs.some(arg => arg === "--help" || arg === "-h")) {
    console.log(bootstrapTranslator(locale)("help", { version }));
  } else if (preSeparatorArgs.some(arg => arg === "--version" || arg === "-v")) {
    console.log(`alphacode ${version}`);
  } else {
    const parsedArgs = parseCliArgs(rawArgs);
    if (parsedArgs.command === "doctor") {
      const report = await runDoctor({ env: process.env, args: rawArgs, cwd: process.cwd(), locale });
      console.log(parsedArgs.json || parsedArgs.outputFormat === "json" ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
      process.exitCode = report.ok ? 0 : 1;
    } else if (parsedArgs.command === "exec" || parsedArgs.command === "review") {
      const { config, initialPrompt } = await loadCliContext(process.env, rawArgs);
      let prompt = initialPrompt;
      if (parsedArgs.command === "review") {
        prompt = buildReviewPrompt({
          base: parsedArgs.reviewBase,
          commit: parsedArgs.reviewCommit,
          staged: parsedArgs.reviewStaged,
          scope: initialPrompt,
        });
      } else {
        const stdinText = !process.stdin.isTTY ? await readStdinPrompt() : "";
        prompt = composeExecPrompt(initialPrompt, stdinText);
      }
      if (!prompt?.trim()) {
        throw new ConfigurationError("Provide a prompt argument or pipe input via stdin for alphacode exec.", {
          code: "EXEC_PROMPT_REQUIRED",
        });
      }
      const { connectWorkspace } = await import("@alpha/alphacode-app-server/client");
      const worktreeOption = parsedArgs.worktree === true ? true : typeof parsedArgs.worktree === "string" ? { name: parsedArgs.worktree } : undefined;
      const execConfig = {
        ...config,
        monitorMaxTimeoutMs: config.monitorMaxTimeoutMs ?? 600_000,
      };
      const { chat: initialChat, manager } = await connectWorkspace(execConfig, worktreeOption !== undefined ? { worktree: worktreeOption } : undefined);
      let activeChat = initialChat;
      try {
        if (parsedArgs.continueSession) {
          const sessions = await manager.listSessions();
          const candidate = sessions.find(item => item.id !== initialChat.sessionId
            && (item.projectId === manager.projectId || item.workspaceRoot === manager.workspaceRoot));
          if (candidate) {
            activeChat = await manager.openSession(candidate.id);
            await initialChat.close();
          }
        }
        const attachmentPaths = parsedArgs.attachments.map(item => resolveUserPath(process.cwd(), item));
        const attachments = attachmentPaths.length && activeChat.uploadFiles
          ? await activeChat.uploadFiles(attachmentPaths)
          : undefined;
        const result = await runExec(activeChat, prompt, {
          outputFormat: parsedArgs.outputFormat,
          timeoutMs: parsedArgs.timeoutMs,
          quiet: parsedArgs.quiet,
          outputLastMessage: parsedArgs.outputLastMessage,
          attachments,
          cwd: process.cwd(),
        });
        process.exitCode = result.exitCode;
      } finally {
        await activeChat.close();
      }
    } else {
      if (process.env.ALPHACODE_SUBPROCESS === "1") {
        throw new ConfigurationError(
          'Interactive AlphaCode TUI cannot be launched inside an AlphaCode agent subprocess. Use "alphacode exec" for non-interactive runs.',
          { code: "NESTED_TUI_FORBIDDEN" },
        );
      }
      const { config, initialPrompt } = await loadCliContext(process.env, rawArgs);
      locale = resolveCliLocale(process.env, rawArgs, config.language);
      const [{ connectWorkspace }, { exportSessionTranscript }, { runTerminal }] = await Promise.all([
        import("@alpha/alphacode-app-server/client"),
        import("@alpha/alphacode-app-server/export"),
        import("./ui/terminal"),
      ]);
      const worktreeOption = parsedArgs.worktree === true ? true : typeof parsedArgs.worktree === "string" ? { name: parsedArgs.worktree } : undefined;
      const { chat: initialChat, manager } = await connectWorkspace(config, worktreeOption !== undefined ? { worktree: worktreeOption } : undefined);
      let activeChat = initialChat;
      let initialResume: { open: boolean; all?: boolean } | undefined;
      let initialBanner: string | undefined;

      try {
        if (parsedArgs.command === "resume") {
          if (parsedArgs.resume.sessionId) {
            activeChat = await manager.openSession(parsedArgs.resume.sessionId);
            await initialChat.close();
          } else if (parsedArgs.resume.last) {
            const sessions = await manager.listSessions();
            const candidate = sessions.find(item => item.id !== initialChat.sessionId
              && (parsedArgs.resume.all || item.projectId === manager.projectId || item.workspaceRoot === manager.workspaceRoot));
            if (candidate) {
              activeChat = await manager.openSession(candidate.id);
              await initialChat.close();
            } else {
              initialBanner = bootstrapTranslator(locale)("resumeNoSession");
            }
          } else {
            initialResume = { open: true, all: parsedArgs.resume.all };
          }
        }
        const attachmentPaths = parsedArgs.attachments.map(item => resolveUserPath(process.cwd(), item));
        const initialAttachments = attachmentPaths.length && activeChat.uploadFiles
          ? await activeChat.uploadFiles(attachmentPaths)
          : undefined;
        await runTerminal(activeChat, locale, {
          manager,
          historyPath: config.configDirectory ? join(config.configDirectory, "history.jsonl") : undefined,
          presetModels: config.presetModels,
          initialPrompt,
          initialAttachments,
          initialResume,
          initialBanner,
          onChatChange: next => { activeChat = next; },
          onExportSession: (chat, state, options) => exportSessionTranscript({
            sessionId: chat.sessionId,
            title: state.sessionTitle,
            workspaceRoot: chat.workspaceRoot,
            modelId: chat.modelId,
            worktree: chat.worktree,
            permissionMode: state.permissionMode,
            interactionMode: state.interactionMode,
            reasoningEffort: state.reasoningEffort,
            sessionUsage: state.sessionUsage,
            plan: state.plan,
            messages: state.messages,
          }, options),
        });
      } finally {
        await activeChat.close();
      }
    }
  }
} catch (error) {
  console.error(`AlphaCode: ${error instanceof ConfigurationError ? configurationMessage(bootstrapTranslator(locale), error) : errorCode(error)}`);
  process.exitCode = 1;
}
