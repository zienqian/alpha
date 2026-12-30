import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type MoveConflictType = "exists" | "existsAndRunning";

export interface MacInstallPreferences {
  dismissMoveToApplications?: boolean;
}

export interface MoveDialogOptions {
  type?: "none" | "info" | "error" | "question" | "warning";
  title: string;
  message: string;
  detail?: string;
  buttons: string[];
  defaultId?: number;
  cancelId?: number;
}

export interface MoveToApplicationsResult {
  moved: boolean;
  reason: "skipped" | "already-installed" | "moved" | "declined" | "dismissed" | "cancelled" | "failed";
}

export interface PromptMoveToApplicationsOptions {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  locale: string;
  applicationName: string;
  userDataDir: string;
  manual?: boolean;
  env?: NodeJS.ProcessEnv;
  isInApplicationsFolder: () => boolean;
  moveToApplicationsFolder: (options?: { conflictHandler?: (conflictType: MoveConflictType) => boolean }) => boolean;
  showDialog: (options: MoveDialogOptions) => Promise<{ response: number }>;
  showConflictDialogSync: (options: MoveDialogOptions) => number;
  onBeforeMove?: () => void;
  onMoveAbort?: () => void;
}

const PREFS_FILE = "mac-install.json";

export async function readMacInstallPreferences(userDataDir: string): Promise<MacInstallPreferences | undefined> {
  try {
    const raw = await readFile(join(userDataDir, PREFS_FILE), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const value = parsed as { dismissMoveToApplications?: unknown };
    return {
      dismissMoveToApplications: value.dismissMoveToApplications === true,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    // Preserve unreadable or corrupted preference files without overwriting them.
    return undefined;
  }
}

export async function dismissMoveToApplicationsPrompt(userDataDir: string): Promise<void> {
  const file = join(userDataDir, PREFS_FILE);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ dismissMoveToApplications: true }, null, 2));
}

export function shouldPromptMoveToApplications(options: {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  isInApplicationsFolder: boolean;
  dismissed?: boolean;
  manual?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (options.platform !== "darwin" || !options.isPackaged) return false;
  if (options.isInApplicationsFolder) return false;
  if (options.manual) return true;
  const env = options.env ?? process.env;
  if (env.CI || env.ALPHACODE_APP_SKIP_MOVE_PROMPT === "1") return false;
  if (options.dismissed) return false;
  return true;
}

/**
 * Offer to move a packaged macOS `.app` bundle into `/Applications` when launched
 * from outside the Applications folder (e.g. `~/Downloads` or a mounted `.dmg`).
 */
export async function promptAndMoveToApplications(
  options: PromptMoveToApplicationsOptions,
): Promise<MoveToApplicationsResult> {
  const {
    platform,
    isPackaged,
    locale,
    applicationName,
    userDataDir,
    manual = false,
    env = process.env,
    isInApplicationsFolder,
    moveToApplicationsFolder,
    showDialog,
    showConflictDialogSync,
    onBeforeMove,
    onMoveAbort,
  } = options;

  const chinese = locale.toLowerCase().startsWith("zh");
  const label = (zh: string, en: string) => (chinese ? zh : en);

  if (platform !== "darwin" || !isPackaged) {
    return { moved: false, reason: "skipped" };
  }

  let inApplications: boolean;
  try {
    inApplications = isInApplicationsFolder();
  } catch {
    return { moved: false, reason: "skipped" };
  }

  if (inApplications) {
    if (manual) {
      await showDialog({
        type: "info",
        title: applicationName,
        message: label(`${applicationName} 已位于「应用程序」文件夹中`, `${applicationName} is already in the Applications folder`),
        buttons: [label("好", "OK")],
        defaultId: 0,
      });
    }
    return { moved: false, reason: "already-installed" };
  }

  const prefs = manual ? {} : await readMacInstallPreferences(userDataDir);
  if (!shouldPromptMoveToApplications({
    platform,
    isPackaged,
    isInApplicationsFolder: false,
    dismissed: prefs?.dismissMoveToApplications === true,
    manual,
    env,
  })) {
    return { moved: false, reason: "skipped" };
  }

  const buttons = manual
    ? [label("移至「应用程序」", "Move to Applications"), label("取消", "Cancel")]
    : [label("移至「应用程序」", "Move to Applications"), label("以后再说", "Not Now"), label("不再提示", "Don't Ask Again")];

  const choice = await showDialog({
    type: "question",
    title: applicationName,
    message: label(`将 ${applicationName} 移至「应用程序」文件夹？`, `Move ${applicationName} to the Applications folder?`),
    detail: label(
      `这样可以避免从「下载」或磁盘映像临时运行，让聚焦搜索、版本覆盖升级以及自带的 alphacode 终端命令路径保持稳定。移动后应用将自动重新打开。`,
      `Moving ${applicationName} avoids running from Downloads or a disk image and keeps Spotlight, upgrades, and the bundled alphacode terminal command working reliably. The app will relaunch automatically.`,
    ),
    buttons,
    defaultId: 0,
    cancelId: 1,
  });

  if (!manual && choice.response === 2) {
    try {
      await dismissMoveToApplicationsPrompt(userDataDir);
    } catch { /* Preference persistence is best-effort. */ }
    return { moved: false, reason: "dismissed" };
  }

  if (choice.response !== 0) {
    return { moved: false, reason: "declined" };
  }

  onBeforeMove?.();
  try {
    const moved = moveToApplicationsFolder({
      conflictHandler: conflictType => {
        if (conflictType === "existsAndRunning") {
          showConflictDialogSync({
            type: "warning",
            title: applicationName,
            message: label(
              `「应用程序」中已有一个正在运行的 ${applicationName}`,
              `Another copy of ${applicationName} is running in Applications`,
            ),
            detail: label(
              `请先退出「应用程序」中正在运行的 ${applicationName}，然后再重试移动。`,
              `Quit the running copy of ${applicationName} in Applications, then try moving again.`,
            ),
            buttons: [label("好", "OK")],
            defaultId: 0,
          });
          return false;
        }
        const replace = showConflictDialogSync({
          type: "question",
          title: applicationName,
          message: label(
            `「应用程序」中已存在 ${applicationName}，是否替换？`,
            `Replace the existing ${applicationName} in Applications?`,
          ),
          detail: label(
            "已有会话数据保存在用户目录中，替换应用本体不会丢失会话记录。",
            "Your saved sessions live in your user data directory and will not be lost.",
          ),
          buttons: [label("替换", "Replace"), label("取消", "Cancel")],
          defaultId: 0,
          cancelId: 1,
        });
        return replace === 0;
      },
    });
    if (!moved) {
      onMoveAbort?.();
      return { moved: false, reason: "cancelled" };
    }
    return { moved: true, reason: "moved" };
  } catch (error) {
    onMoveAbort?.();
    const detail = error instanceof Error && error.message ? `\n\n${error.message}` : "";
    await showDialog({
      type: "error",
      title: applicationName,
      message: label(`无法自动移至「应用程序」文件夹`, `Could not move ${applicationName} to Applications`),
      detail: label(
        `你可以手动将 ${applicationName}.app 拖入「应用程序」文件夹后重新打开。${detail}`,
        `You can manually drag ${applicationName}.app into the Applications folder and reopen it.${detail}`,
      ),
      buttons: [label("继续使用", "Continue")],
      defaultId: 0,
    });
    return { moved: false, reason: "failed" };
  }
}
