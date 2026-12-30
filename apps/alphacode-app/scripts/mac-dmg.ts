import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { macInternalTestReadme, type ExecCommand } from "./mac-sign";

async function defaultExec(command: string, args: string[]): Promise<void> {
  const child = Bun.spawn([command, ...args], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  const exitCode = await child.exited;
  if (exitCode !== 0) throw new Error(`${command} ${args.join(" ")} failed with exit code ${exitCode}`);
}

export function macDmgFileName(arch: string, appName = "AlphaCode"): string {
  return `${appName}-darwin-${arch}.dmg`;
}

export interface CreateMacDmgOptions {
  appPath: string;
  outputPath: string;
  volumeName?: string;
  readmeContent?: string;
  exec?: ExecCommand;
  maxAttempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function retryHdiutilStep(
  label: string,
  run: () => Promise<void>,
  options: {
    maxAttempts: number;
    retryDelayMs: number;
    sleep: (ms: number) => Promise<void>;
    beforeRetry?: () => Promise<void>;
  },
): Promise<void> {
  const attempts = Math.max(1, options.maxAttempts);
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await run();
      return;
    } catch (error) {
      lastError = error;
      if (attempt >= attempts) break;
      const delayMs = options.retryDelayMs * attempt;
      console.warn(
        `[mac-dmg] ${label} attempt ${attempt}/${attempts} failed; retrying in ${delayMs}ms (${error instanceof Error ? error.message : String(error)})`,
      );
      await options.beforeRetry?.();
      if (delayMs > 0) await options.sleep(delayMs);
    }
  }
  throw lastError;
}

/**
 * Package a signed macOS `.app` bundle into a compressed drag-to-Applications
 * `.dmg` disk image using Apple's headless `ditto` and `hdiutil` tools.
 *
 * Uses `ditto` so Framework symlinks, executable bits, and ad-hoc code
 * signatures inside the `.app` bundle remain intact without Finder automation.
 * Retries `hdiutil create` and `hdiutil verify` because macOS Spotlight (`mds`)
 * and `diskimagesiod` frequently hold transient locks ("Resource busy" /
 * "Resource temporarily unavailable") on GitHub Actions runners.
 */
export async function createMacDmg({
  appPath,
  outputPath,
  volumeName = "AlphaCode",
  readmeContent = macInternalTestReadme(volumeName),
  exec = defaultExec,
  maxAttempts = 5,
  retryDelayMs = 2_000,
  sleep = defaultSleep,
}: CreateMacDmgOptions): Promise<string> {
  const outputDir = dirname(resolve(outputPath));
  const staging = await mkdtemp(join(outputDir, "dmg-stage-"));
  try {
    const bundleName = basename(appPath);
    await exec("ditto", [appPath, join(staging, bundleName)]);
    await exec("ln", ["-s", "/Applications", join(staging, "Applications")]);
    if (readmeContent) {
      await writeFile(join(staging, "README-macOS.txt"), readmeContent);
    }
    await retryHdiutilStep(
      "hdiutil create",
      () =>
        exec("hdiutil", [
          "create",
          "-volname",
          volumeName,
          "-srcfolder",
          staging,
          "-ov",
          "-format",
          "UDZO",
          "-imagekey",
          "zlib-level=9",
          outputPath,
        ]),
      {
        maxAttempts,
        retryDelayMs,
        sleep,
        beforeRetry: async () => {
          await rm(outputPath, { force: true, maxRetries: 5, retryDelay: 100 });
        },
      },
    );
    await retryHdiutilStep(
      "hdiutil verify",
      () => exec("hdiutil", ["verify", outputPath]),
      { maxAttempts, retryDelayMs, sleep },
    );
    return outputPath;
  } finally {
    if (resolve(staging).startsWith(`${outputDir}${process.platform === "win32" ? "\\" : "/"}`) && basename(staging).startsWith("dmg-stage-")) {
      await rm(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}
