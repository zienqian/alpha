import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { repository } from "../scripts/desktop";
import { adHocSignMacApp, findMachOBinaries, isMachOHeader, macInternalTestReadme } from "../scripts/mac-sign";
import { resolveRuntimeWorkspaces } from "../scripts/package";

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
});

test("resolveRuntimeWorkspaces discovers transitive workspace dependencies including @alpha/adk-memory", async () => {
  const workspaces = await resolveRuntimeWorkspaces(repository);
  const paths = workspaces.map(workspace => workspace.path);
  expect(paths).toContain("apps/alphacode");
  expect(paths).toContain("apps/alphacode-app-server");
  expect(paths).toContain("packages/adk");
  expect(paths).toContain("packages/adk-memory");
  expect(paths).toContain("packages/coding-agent");
  expect(paths).toContain("packages/provider");
});
