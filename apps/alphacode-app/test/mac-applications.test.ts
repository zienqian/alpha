import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  promptAndMoveToApplications,
  readMacInstallPreferences,
  shouldPromptMoveToApplications,
  type MoveConflictType,
  type MoveDialogOptions,
} from "../src/mac-applications";

const roots: string[] = [];

afterEach(async () => {
  const parent = await realpath(tmpdir());
  for (const root of roots.splice(0)) {
    if (dirname(root) !== parent || !basename(root).startsWith("alphacode-mac-app-test-")) {
      throw new Error("Unsafe test cleanup");
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function tempUserData() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "alphacode-mac-app-test-"));
  roots.push(root);
  return root;
}

test("shouldPromptMoveToApplications only triggers for packaged macOS apps outside Applications", () => {
  expect(shouldPromptMoveToApplications({
    platform: "darwin",
    isPackaged: true,
    isInApplicationsFolder: false,
    env: {},
  })).toBe(true);

  expect(shouldPromptMoveToApplications({
    platform: "win32",
    isPackaged: true,
    isInApplicationsFolder: false,
    env: {},
  })).toBe(false);

  expect(shouldPromptMoveToApplications({
    platform: "darwin",
    isPackaged: false,
    isInApplicationsFolder: false,
    env: {},
  })).toBe(false);

  expect(shouldPromptMoveToApplications({
    platform: "darwin",
    isPackaged: true,
    isInApplicationsFolder: true,
    env: {},
  })).toBe(false);

  expect(shouldPromptMoveToApplications({
    platform: "darwin",
    isPackaged: true,
    isInApplicationsFolder: false,
    env: { CI: "true" },
  })).toBe(false);

  expect(shouldPromptMoveToApplications({
    platform: "darwin",
    isPackaged: true,
    isInApplicationsFolder: false,
    env: { ALPHACODE_APP_SKIP_MOVE_PROMPT: "1" },
  })).toBe(false);

  expect(shouldPromptMoveToApplications({
    platform: "darwin",
    isPackaged: true,
    isInApplicationsFolder: false,
    dismissed: true,
    env: {},
  })).toBe(false);

  expect(shouldPromptMoveToApplications({
    platform: "darwin",
    isPackaged: true,
    isInApplicationsFolder: false,
    dismissed: true,
    manual: true,
    env: { CI: "true" },
  })).toBe(true);
});

test("promptAndMoveToApplications moves the app, releases lock beforehand, and handles replace conflicts", async () => {
  const userDataDir = await tempUserData();
  const events: string[] = [];
  const syncDialogs: MoveDialogOptions[] = [];

  const result = await promptAndMoveToApplications({
    platform: "darwin",
    isPackaged: true,
    locale: "zh-CN",
    applicationName: "AlphaCode",
    userDataDir,
    env: {},
    isInApplicationsFolder: () => false,
    showDialog: async () => {
      events.push("prompt");
      return { response: 0 };
    },
    showConflictDialogSync: options => {
      syncDialogs.push(options);
      return 0; // Confirm replace
    },
    onBeforeMove: () => events.push("release-lock"),
    onMoveAbort: () => events.push("reacquire-lock"),
    moveToApplicationsFolder: options => {
      events.push("move");
      expect(options?.conflictHandler?.("exists")).toBe(true);
      return true;
    },
  });

  expect(result).toEqual({ moved: true, reason: "moved" });
  expect(events).toEqual(["prompt", "release-lock", "move"]);
  expect(syncDialogs).toHaveLength(1);
  expect(syncDialogs[0]?.message).toContain("替换");
});

test("promptAndMoveToApplications aborts cleanly when an Applications copy is already running or move fails", async () => {
  const userDataDir = await tempUserData();
  const events: string[] = [];
  const dialogs: MoveDialogOptions[] = [];
  const conflictResults: boolean[] = [];

  const cancelled = await promptAndMoveToApplications({
    platform: "darwin",
    isPackaged: true,
    locale: "en-US",
    applicationName: "AlphaCode",
    userDataDir,
    env: {},
    isInApplicationsFolder: () => false,
    showDialog: async () => ({ response: 0 }),
    showConflictDialogSync: options => {
      dialogs.push(options);
      return 0;
    },
    onBeforeMove: () => events.push("release-lock"),
    onMoveAbort: () => events.push("reacquire-lock"),
    moveToApplicationsFolder: options => {
      const proceed = options?.conflictHandler?.("existsAndRunning" satisfies MoveConflictType) ?? false;
      conflictResults.push(proceed);
      return proceed;
    },
  });

  expect(cancelled).toEqual({ moved: false, reason: "cancelled" });
  expect(conflictResults).toEqual([false]);
  expect(events).toEqual(["release-lock", "reacquire-lock"]);
  expect(dialogs[0]?.type).toBe("warning");

  events.length = 0;
  dialogs.length = 0;
  const failed = await promptAndMoveToApplications({
    platform: "darwin",
    isPackaged: true,
    locale: "en-US",
    applicationName: "AlphaCode",
    userDataDir,
    env: {},
    isInApplicationsFolder: () => false,
    showDialog: async options => {
      dialogs.push(options);
      return { response: 0 };
    },
    showConflictDialogSync: () => 1,
    onBeforeMove: () => events.push("release-lock"),
    onMoveAbort: () => events.push("reacquire-lock"),
    moveToApplicationsFolder: () => {
      throw new Error("EACCES: permission denied");
    },
  });

  expect(failed).toEqual({ moved: false, reason: "failed" });
  expect(events).toEqual(["release-lock", "reacquire-lock"]);
  expect(dialogs.at(-1)?.type).toBe("error");
  expect(dialogs.at(-1)?.detail).toContain("EACCES: permission denied");
});

test("dismissing the startup prompt persists preference and skips future automatic prompts", async () => {
  const userDataDir = await tempUserData();
  let dialogCalls = 0;

  const first = await promptAndMoveToApplications({
    platform: "darwin",
    isPackaged: true,
    locale: "zh-CN",
    applicationName: "AlphaCode",
    userDataDir,
    env: {},
    isInApplicationsFolder: () => false,
    showDialog: async () => {
      dialogCalls += 1;
      return { response: 2 }; // Don't Ask Again
    },
    showConflictDialogSync: () => 1,
    moveToApplicationsFolder: () => false,
  });

  expect(first).toEqual({ moved: false, reason: "dismissed" });
  expect(dialogCalls).toBe(1);
  expect(await readMacInstallPreferences(userDataDir)).toEqual({ dismissMoveToApplications: true });

  const second = await promptAndMoveToApplications({
    platform: "darwin",
    isPackaged: true,
    locale: "zh-CN",
    applicationName: "AlphaCode",
    userDataDir,
    env: {},
    isInApplicationsFolder: () => false,
    showDialog: async () => {
      dialogCalls += 1;
      return { response: 1 };
    },
    showConflictDialogSync: () => 1,
    moveToApplicationsFolder: () => false,
  });

  expect(second).toEqual({ moved: false, reason: "skipped" });
  expect(dialogCalls).toBe(1);
});

test("corrupted mac-install.json is treated as unknown without overwriting the file", async () => {
  const userDataDir = await tempUserData();
  const prefsFile = join(userDataDir, "mac-install.json");
  await writeFile(prefsFile, "{broken json");

  expect(await readMacInstallPreferences(userDataDir)).toBeUndefined();
  expect(await readFile(prefsFile, "utf8")).toBe("{broken json");
});
