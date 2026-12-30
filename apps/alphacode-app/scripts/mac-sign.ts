import { existsSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";

const THIN_MACHO_MAGICS = new Set([
  0xfeedface, // MH_MAGIC (32-bit big-endian)
  0xcefaedfe, // MH_CIGAM (32-bit little-endian)
  0xfeedfacf, // MH_MAGIC_64 (64-bit big-endian)
  0xcffaedfe, // MH_CIGAM_64 (64-bit little-endian)
]);

const FAT_MACHO_BE_MAGICS = new Set([
  0xcafebabe, // FAT_MAGIC
  0xcafebabf, // FAT_MAGIC_64
]);

const FAT_MACHO_LE_MAGICS = new Set([
  0xbebafeca, // FAT_CIGAM
  0xbfbafeca, // FAT_CIGAM_64
]);

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) << 24)
    | ((bytes[offset + 1] ?? 0) << 16)
    | ((bytes[offset + 2] ?? 0) << 8)
    | (bytes[offset + 3] ?? 0)
  ) >>> 0;
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0)
    | ((bytes[offset + 1] ?? 0) << 8)
    | ((bytes[offset + 2] ?? 0) << 16)
    | ((bytes[offset + 3] ?? 0) << 24)
  ) >>> 0;
}

/**
 * Detect whether the leading bytes of a file represent a Mach-O or Fat/Universal
 * Mach-O binary. For 0xcafebabe, check nfat_arch to avoid false positives on Java
 * .class files (where bytes 4..7 store classfile minor/major version >= 45).
 */
export function isMachOHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  const magic = readUint32BE(bytes, 0);
  if (THIN_MACHO_MAGICS.has(magic)) return true;
  if (bytes.byteLength < 8) return false;
  if (FAT_MACHO_BE_MAGICS.has(magic)) {
    const archCount = readUint32BE(bytes, 4);
    return archCount >= 1 && archCount <= 32;
  }
  if (FAT_MACHO_LE_MAGICS.has(magic)) {
    const archCount = readUint32LE(bytes, 4);
    return archCount >= 1 && archCount <= 32;
  }
  return false;
}

async function isMachOFile(filePath: string): Promise<boolean> {
  const handle = await open(filePath, "r");
  try {
    const header = Buffer.alloc(8);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    return isMachOHeader(header.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

/**
 * Recursively find all regular (non-symlink) Mach-O binaries under `root`.
 */
export async function findMachOBinaries(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  const binaries: string[] = [];
  const walk = async (directory: string) => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && await isMachOFile(fullPath)) {
        binaries.push(fullPath);
      }
    }
  };
  await walk(root);
  return binaries.sort();
}

export type ExecCommand = (command: string, args: string[]) => Promise<void>;

async function defaultExec(command: string, args: string[]): Promise<void> {
  const child = Bun.spawn([command, ...args], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  const exitCode = await child.exited;
  if (exitCode !== 0) throw new Error(`${command} ${args.join(" ")} failed with exit code ${exitCode}`);
}

/**
 * Apply a valid ad-hoc signature to a packaged macOS `.app` bundle (for internal
 * testing without an Apple Developer ID certificate).
 *
 * `@electron/packager` mutates Info.plist, icons, helpers, and extra resources,
 * which invalidates Electron's original ad-hoc signature on Apple Silicon.
 * Signing embedded runtime Mach-O binaries first and then sealing the `.app`
 * bundle restores a consistent ad-hoc signature verified by `codesign --verify`.
 */
export async function adHocSignMacApp(appPath: string, exec: ExecCommand = defaultExec): Promise<void> {
  const runtimeDir = join(appPath, "Contents", "Resources", "runtime");
  const runtimeBinaries = await findMachOBinaries(runtimeDir);
  for (const binary of runtimeBinaries) {
    await exec("codesign", ["--force", "--sign", "-", "--timestamp=none", binary]);
  }
  await exec("codesign", ["--force", "--deep", "--sign", "-", "--timestamp=none", appPath]);
  await exec("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
}

export function macInternalTestReadme(appName = "AlphaCode"): string {
  return [
    `${appName} macOS 安装与打开说明 / Installation & Launch Guide`,
    "",
    "本安装包使用本地 ad-hoc 签名（未经过 Apple Developer ID 签名与公证）。",
    "如果通过浏览器下载，macOS 会为文件附加隔离属性（com.apple.quarantine），导致双击被拦截。",
    "",
    "安装到「应用程序」文件夹：",
    `  将 ${appName}.app 拖入 Applications（应用程序）文件夹即可完成安装。`,
    "",
    "首次打开（仅浏览器下载时需要，执行一次即可）：",
    "  1. 打开「终端」（Terminal）",
    `  2. 执行：xattr -cr /Applications/${appName}.app && open /Applications/${appName}.app`,
    "",
    `  如果尚未移入「应用程序」，也可先输入 xattr -cr （末尾带空格），将 ${appName}.app 拖进终端窗口回车，再双击打开。`,
    "",
    "推荐的免隔离安装方式（终端一键安装到 /Applications，无需手动 xattr）：",
    `  tmp=$(mktemp -d) && curl -fL "<Release tar.gz 下载链接>" | tar -xz -C "$tmp" && rm -rf /Applications/${appName}.app && mv "$tmp"/${appName}-darwin-*/${appName}.app /Applications/ && rm -rf "$tmp" && open /Applications/${appName}.app`,
    "",
  ].join("\n");
}
