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
}

/**
 * Package a signed macOS `.app` bundle into a compressed drag-to-Applications
 * `.dmg` disk image using Apple's headless `ditto` and `hdiutil` tools.
 *
 * Uses `ditto` so Framework symlinks, executable bits, and ad-hoc code
 * signatures inside the `.app` bundle remain intact without Finder automation.
 */
export async function createMacDmg({
  appPath,
  outputPath,
  volumeName = "AlphaCode",
  readmeContent = macInternalTestReadme(volumeName),
  exec = defaultExec,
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
    await exec("hdiutil", [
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
    ]);
    await exec("hdiutil", ["verify", outputPath]);
    return outputPath;
  } finally {
    if (resolve(staging).startsWith(`${outputDir}${process.platform === "win32" ? "\\" : "/"}`) && basename(staging).startsWith("dmg-stage-")) {
      await rm(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}
