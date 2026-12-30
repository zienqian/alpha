import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { repository } from "../scripts/desktop";
import { createMacDmg, macDmgFileName } from "../scripts/mac-dmg";
import { adHocSignMacApp, findMachOBinaries, isMachOHeader, macInternalTestReadme } from "../scripts/mac-sign";
import { resolveRuntimeWorkspaces, sanitizeRuntimeBundle } from "../scripts/package";

const roots: string[] = [];

afterEach(async () => {
  const parent = await realpath(tmpdir());
  for (const root of roots.splice(0)) {
    if (dirname(root) !== parent || !basename(root).startsWith("alphacode-mac-sign-test-")) {
      throw new Error("Unsafe test cleanup");
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function tempRoot() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "alphacode-mac-sign-test-"));
  roots.push(root);
  return root;
}

test("isMachOHeader detects thin and universal Mach-O binaries while rejecting Java classes and other files", () => {
  expect(isMachOHeader(Uint8Array.from([0xcf, 0xfa, 0xed, 0xfe]))).toBe(true); // MH_CIGAM_64
  expect(isMachOHeader(Uint8Array.from([0xfe, 0xed, 0xfa, 0xcf]))).toBe(true); // MH_MAGIC_64
  expect(isMachOHeader(Uint8Array.from([0xce, 0xfa, 0xed, 0xfe]))).toBe(true); // MH_CIGAM
  expect(isMachOHeader(Uint8Array.from([0xfe, 0xed, 0xfa, 0xce]))).toBe(true); // MH_MAGIC
  expect(isMachOHeader(Uint8Array.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02]))).toBe(true); // FAT_MAGIC (2 slices)
  expect(isMachOHeader(Uint8Array.from([0xbe, 0xba, 0xfe, 0xca, 0x02, 0x00, 0x00, 0x00]))).toBe(true); // FAT_CIGAM (2 slices)

  // Java .class file (0xcafebabe, minor 0, major 65)
  expect(isMachOHeader(Uint8Array.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]))).toBe(false);
  // PNG, ELF, PE, plain text, short buffer
  expect(isMachOHeader(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(false);
  expect(isMachOHeader(Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]))).toBe(false);
  expect(isMachOHeader(Uint8Array.from([0x4d, 0x5a, 0x90, 0x00]))).toBe(false);
  expect(isMachOHeader(new TextEncoder().encode("#!/bin/sh\n"))).toBe(false);
  expect(isMachOHeader(Uint8Array.from([0xcf, 0xfa]))).toBe(false);
});

test("findMachOBinaries collects embedded Mach-O binaries in sorted order and skips symlinks", async () => {
  const root = await tempRoot();
  const binDir = join(root, "bin");
  const nativeDir = join(root, "node_modules", "native-pkg");
  await mkdir(binDir, { recursive: true });
  await mkdir(nativeDir, { recursive: true });

  const macho64 = Uint8Array.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);
  const bunPath = join(binDir, "bun");
  const rgPath = join(binDir, "rg");
  const dylibPath = join(nativeDir, "libnative.dylib");
  await writeFile(bunPath, macho64);
  await writeFile(rgPath, macho64);
  await writeFile(dylibPath, macho64);
  await writeFile(join(nativeDir, "index.js"), "export default 1;\n");
  try {
    await symlink(bunPath, join(binDir, "bun-link"));
  } catch {
    // Windows without Developer Mode may disallow file symlinks; regular discovery still runs.
  }

  expect(await findMachOBinaries(root)).toEqual([bunPath, rgPath, dylibPath].sort());
  expect(await findMachOBinaries(join(root, "does-not-exist"))).toEqual([]);
});

test("adHocSignMacApp signs runtime binaries before sealing and strictly verifying the .app bundle", async () => {
  const root = await tempRoot();
  const appPath = join(root, "AlphaCode.app");
  const binDir = join(appPath, "Contents", "Resources", "runtime", "bin");
  await mkdir(binDir, { recursive: true });
  const macho64 = Uint8Array.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);
  const bunPath = join(binDir, "bun");
  const rgPath = join(binDir, "rg");
  await writeFile(bunPath, macho64);
  await writeFile(rgPath, macho64);
  await writeFile(join(binDir, "README.txt"), "not a binary");

  const calls: { command: string; args: string[] }[] = [];
  await adHocSignMacApp(appPath, async (command, args) => {
    calls.push({ command, args });
  });

  expect(calls).toEqual([
    { command: "codesign", args: ["--force", "--sign", "-", "--timestamp=none", bunPath] },
    { command: "codesign", args: ["--force", "--sign", "-", "--timestamp=none", rgPath] },
    { command: "codesign", args: ["--force", "--deep", "--sign", "-", "--timestamp=none", appPath] },
    { command: "codesign", args: ["--verify", "--deep", "--strict", "--verbose=2", appPath] },
  ]);
  expect(macInternalTestReadme("AlphaCode")).toContain("xattr -cr");
  expect(macInternalTestReadme("AlphaCode")).toContain("/Applications/AlphaCode.app");
});

test("createMacDmg stages the app bundle, Applications symlink, README, builds UDZO DMG, verifies, and cleans up", async () => {
  const root = await tempRoot();
  const appPath = join(root, "AlphaCode.app");
  const outputPath = join(root, macDmgFileName("arm64"));
  await mkdir(appPath, { recursive: true });

  expect(macDmgFileName("arm64")).toBe("AlphaCode-darwin-arm64.dmg");
  expect(macDmgFileName("x64")).toBe("AlphaCode-darwin-x64.dmg");

  const calls: { command: string; args: string[] }[] = [];
  let stagedDir = "";
  let readmeInsideStage = "";
  const result = await createMacDmg({
    appPath,
    outputPath,
    volumeName: "AlphaCode",
    exec: async (command, args) => {
      calls.push({ command, args });
      if (command === "hdiutil" && args[0] === "create") {
        const srcIndex = args.indexOf("-srcfolder");
        stagedDir = args[srcIndex + 1] ?? "";
        readmeInsideStage = await readFile(join(stagedDir, "README-macOS.txt"), "utf8");
      }
    },
  });

  expect(result).toBe(outputPath);
  expect(stagedDir).not.toBe("");
  expect(existsSync(stagedDir)).toBe(false);
  expect(readmeInsideStage).toContain("/Applications/AlphaCode.app");
  expect(calls).toEqual([
    { command: "ditto", args: [appPath, join(stagedDir, "AlphaCode.app")] },
    { command: "ln", args: ["-s", "/Applications", join(stagedDir, "Applications")] },
    {
      command: "hdiutil",
      args: [
        "create",
        "-volname",
        "AlphaCode",
        "-srcfolder",
        stagedDir,
        "-ov",
        "-format",
        "UDZO",
        "-imagekey",
        "zlib-level=9",
        outputPath,
      ],
    },
    { command: "hdiutil", args: ["verify", outputPath] },
  ]);
});

test("createMacDmg retries transient hdiutil create and verify locks without repeating create on verify failure", async () => {
  const root = await tempRoot();
  const appPath = join(root, "AlphaCode.app");
  const outputPath = join(root, macDmgFileName("x64"));
  await mkdir(appPath, { recursive: true });

  let createCalls = 0;
  let verifyCalls = 0;
  const delays: number[] = [];
  const result = await createMacDmg({
    appPath,
    outputPath,
    maxAttempts: 3,
    retryDelayMs: 500,
    sleep: async ms => { delays.push(ms); },
    exec: async (command, args) => {
      if (command === "hdiutil" && args[0] === "create") {
        createCalls += 1;
        await writeFile(outputPath, `attempt-${createCalls}`);
        if (createCalls === 1) throw new Error("hdiutil create failed: Resource busy");
      } else if (command === "hdiutil" && args[0] === "verify") {
        verifyCalls += 1;
        if (verifyCalls < 3) throw new Error("hdiutil verify failed: Resource temporarily unavailable");
      }
    },
  });

  expect(result).toBe(outputPath);
  expect(createCalls).toBe(2);
  expect(verifyCalls).toBe(3);
  expect(delays).toEqual([500, 500, 1000]);
  expect(await readFile(outputPath, "utf8")).toBe("attempt-2");
});

test("createMacDmg propagates persistent hdiutil errors after exhausting retries", async () => {
  const root = await tempRoot();
  const appPath = join(root, "AlphaCode.app");
  const outputPath = join(root, macDmgFileName("arm64"));
  await mkdir(appPath, { recursive: true });

  let verifyCalls = 0;
  await expect(
    createMacDmg({
      appPath,
      outputPath,
      maxAttempts: 2,
      retryDelayMs: 100,
      sleep: async () => undefined,
      exec: async (command, args) => {
        if (command === "hdiutil" && args[0] === "verify") {
          verifyCalls += 1;
          throw new Error("corrupted disk image");
        }
      },
    }),
  ).rejects.toThrow("corrupted disk image");
  expect(verifyCalls).toBe(2);
});

test("resolveRuntimeWorkspaces discovers transitive workspace dependencies including @alpha/memory", async () => {
  const workspaces = await resolveRuntimeWorkspaces(repository);
  const paths = workspaces.map(workspace => workspace.path);
  expect(paths).toContain("apps/alphacode");
  expect(paths).toContain("apps/alphacode-app-server");
  expect(paths).toContain("packages/adk");
  expect(paths).toContain("packages/memory");
  expect(paths).toContain("packages/coding-agent");
  expect(paths).toContain("packages/provider");
});

test("sanitizeRuntimeBundle removes node_modules/.bin and materializes or prunes symlinks", async () => {
  const root = await tempRoot();
  const topBin = join(root, "node_modules", ".bin");
  const nestedPkg = join(root, "node_modules", "pkg");
  const nestedBin = join(nestedPkg, "node_modules", ".bin");
  const targetDir = join(root, "packages", "demo");
  await mkdir(topBin, { recursive: true });
  await mkdir(nestedBin, { recursive: true });
  await mkdir(targetDir, { recursive: true });

  await writeFile(join(topBin, "tsc"), "#!/usr/bin/env node\n");
  await writeFile(join(nestedBin, "yaml"), "#!/usr/bin/env node\n");
  await writeFile(join(nestedPkg, "index.js"), "export const ok = true;\n");
  await writeFile(join(targetDir, "entry.js"), "export const v = 42;\n");

  const dirLink = join(root, "node_modules", "demo-link");
  await symlink(targetDir, dirLink, process.platform === "win32" ? "junction" : "dir");

  const danglingLink = join(root, "node_modules", "dangling-link");
  let createdDangling = false;
  try {
    await symlink(join(root, "does-not-exist"), danglingLink);
    createdDangling = true;
  } catch {
    // Windows without Developer Mode may disallow non-junction symlinks.
  }

  await sanitizeRuntimeBundle(root);

  expect(existsSync(topBin)).toBe(false);
  expect(existsSync(nestedBin)).toBe(false);
  expect(existsSync(join(nestedPkg, "index.js"))).toBe(true);
  expect((await lstat(dirLink)).isSymbolicLink()).toBe(false);
  expect(await readFile(join(dirLink, "entry.js"), "utf8")).toBe("export const v = 42;\n");
  if (createdDangling) {
    expect(existsSync(danglingLink)).toBe(false);
  }
});
