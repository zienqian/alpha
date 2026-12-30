import { existsSync } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";
import { appDirectory, buildDesktop, repository, run } from "./desktop";
import { createMacDmg, macDmgFileName } from "./mac-dmg";
import { adHocSignMacApp, macInternalTestReadme } from "./mac-sign";
import { cliBridge, cliCommandName } from "../src/cli-command";

interface WorkspaceManifest {
  name: string;
  version?: string;
  type?: string;
  exports?: unknown;
  dependencies?: Record<string, string>;
  engines?: Record<string, string>;
}

export async function resolveRuntimeWorkspaces(root: string, entries = ["apps/alphacode", "apps/alphacode-app-server"]) {
  const byName = new Map<string, { path: string; manifest: WorkspaceManifest }>();
  const byPath = new Map<string, { path: string; manifest: WorkspaceManifest }>();
  for (const parent of ["apps", "packages"]) {
    const parentDir = join(root, parent);
    if (!existsSync(parentDir)) continue;
    for (const entry of await readdir(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relPath = `${parent}/${entry.name}`;
      const manifestPath = join(root, relPath, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as WorkspaceManifest;
      const record = { path: relPath, manifest };
      byName.set(manifest.name, record);
      byPath.set(relPath, record);
    }
  }
  const visited = new Set<string>();
  const ordered: { path: string; manifest: WorkspaceManifest }[] = [];
  const queue = [...entries];
  while (queue.length) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;
    const record = byPath.get(current);
    if (!record) throw new Error(`Missing runtime workspace: ${current}`);
    visited.add(current);
    ordered.push(record);
    for (const [depName, depSpec] of Object.entries(record.manifest.dependencies ?? {})) {
      if (!depSpec.startsWith("workspace:")) continue;
      const dep = byName.get(depName);
      if (!dep) throw new Error(`Missing workspace dependency ${depName} required by ${current}`);
      if (!visited.has(dep.path)) queue.push(dep.path);
    }
  }
  return ordered;
}

/**
 * Remove package-manager `.bin` shims and materialize (or prune dangling)
 * symlinks inside the packaged runtime directory.
 *
 * macOS `codesign --verify --deep --strict` rejects bundles containing
 * `node_modules/.bin/*` symlinks (or broken/external symlinks) under
 * `Contents/Resources/runtime` with:
 *   "invalid destination for symbolic link in bundle"
 */
export async function sanitizeRuntimeBundle(runtimeDir: string): Promise<void> {
  const canonicalRoot = await realpath(runtimeDir);
  const removeNodeModulesBins = async (directory: string) => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(directory, entry.name);
      if (entry.name === ".bin" && basename(directory) === "node_modules") {
        await rm(fullPath, { recursive: true, force: true });
        continue;
      }
      if (!entry.isSymbolicLink() && entry.isDirectory()) {
        await removeNodeModulesBins(fullPath);
      }
    }
  };
  const materializeSymlinks = async (directory: string) => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        let canonicalTarget: string;
        try {
          canonicalTarget = await realpath(fullPath);
        } catch {
          await unlink(fullPath);
          continue;
        }
        const relToRoot = relative(canonicalRoot, canonicalTarget);
        if (relToRoot.startsWith("..") || isAbsolute(relToRoot)) {
          throw new Error(`Unexpected symlink escaping packaged runtime: ${fullPath} -> ${canonicalTarget}`);
        }
        const canonicalParent = await realpath(directory);
        const relToTarget = relative(canonicalTarget, canonicalParent);
        if (!relToTarget.startsWith("..") && !isAbsolute(relToTarget)) {
          await unlink(fullPath);
          continue;
        }
        await unlink(fullPath);
        await cp(canonicalTarget, fullPath, { recursive: true, dereference: true });
        if ((await lstat(fullPath)).isDirectory()) {
          await removeNodeModulesBins(fullPath);
          await materializeSymlinks(fullPath);
        }
        continue;
      }
      if (entry.isDirectory()) {
        await materializeSymlinks(fullPath);
      }
    }
  };
  await removeNodeModulesBins(runtimeDir);
  await materializeSymlinks(runtimeDir);
}

async function packageDesktopApp() {
  // A native Bun binary is included, so build on the target OS and architecture.
  const platform = process.platform;
  const arch = process.arch;
  const { version: appVersion } = JSON.parse(await readFile(join(appDirectory, "package.json"), "utf8"));
  if (!["win32", "darwin", "linux"].includes(platform) || !["x64", "arm64"].includes(arch)) throw new Error("Unsupported desktop build target");
  await run(["run", "build:web"]);
  await run(["run", "--cwd", "apps/alphacode", "build"]);
  await buildDesktop();
  const dist = join(appDirectory, "dist");
  const staging = await mkdtemp(join(dist, "package-"));
  try {
    const shell = join(staging, "shell");
    const runtime = join(staging, "runtime");
    await mkdir(shell, { recursive: true });
    await mkdir(join(runtime, "bin"), { recursive: true });
    await writeFile(join(shell, "package.json"), JSON.stringify({ name: "alphacode-app", productName: "AlphaCode", author: "Alpha", version: appVersion, main: "main.cjs" }));
    await cp(join(dist, "main.cjs"), join(shell, "main.cjs"));
    await cp(join(dist, "preload.cjs"), join(shell, "preload.cjs"));
    await cp(join(appDirectory, "assets"), join(shell, "assets"), { recursive: true });
    await writeFile(join(runtime, "package.json"), JSON.stringify({ name: "alphacode-app-runtime", private: true,
      workspaces: ["apps/alphacode", "apps/alphacode-app-server", "packages/*"] }));
    const runtimeWorkspaces = await resolveRuntimeWorkspaces(repository);
    for (const { path, manifest } of runtimeWorkspaces) {
      const source = join(repository, path);
      const target = join(runtime, path);
      await mkdir(target, { recursive: true });
      const directory = path === "apps/alphacode" ? "dist" : "src";
      await cp(join(source, directory), join(target, directory), { recursive: true });
      const { name, version, type, exports, dependencies, engines } = manifest;
      await writeFile(join(target, "package.json"), JSON.stringify({ name, version, type, exports, dependencies, engines }));
    }
    await cp(join(repository, "bun.lock"), join(runtime, "bun.lock"));
    await cp(join(repository, "bunfig.toml"), join(runtime, "bunfig.toml"));
    await cp(join(repository, "apps/alphacode-web/dist"), join(runtime, "apps/alphacode-web/dist"), { recursive: true });
    await cp(join(repository, "packages/coding-agent/THIRD_PARTY_NOTICES.md"), join(runtime, "packages/coding-agent/THIRD_PARTY_NOTICES.md"));
    await cp(join(appDirectory, "third-party/runtime"), join(runtime, "third-party"), { recursive: true });
    // Keep the lock's resolved versions, removing only unrelated workspace entries.
    await run(["install", "--lockfile-only", "--ignore-scripts"], runtime);
    await run(["install", "--production", "--frozen-lockfile", "--ignore-scripts", "--linker=hoisted"], runtime);
    // Workspace links point into the staging directory. Materialize them before
    // moving the distribution so nothing depends on the build machine's paths.
    for (const { manifest } of runtimeWorkspaces) {
      const link = join(runtime, "node_modules", manifest.name);
      if ((await lstat(link)).isSymbolicLink()) {
        const target = resolve(dirname(link), await readlink(link));
        if (relative(runtime, target).startsWith("..")) throw new Error("Unexpected workspace link");
        await unlink(link);
        await cp(target, link, { recursive: true, dereference: true });
      }
    }
    await sanitizeRuntimeBundle(runtime);
    await cp(await realpath(process.execPath), join(runtime, "bin", process.platform === "win32" ? "bun.exe" : "bun"));
    const ripgrep = process.env.ALPHACODE_APP_RG || Bun.which("rg");
    if (!ripgrep) throw new Error("Install ripgrep or set ALPHACODE_APP_RG before packaging.");
    await cp(await realpath(ripgrep), join(runtime, "bin", process.platform === "win32" ? "rg.exe" : "rg"));
    const cliDirectory = join(runtime, "cli");
    await mkdir(cliDirectory, { recursive: true });
    const launcher = await Bun.build({ entrypoints: [join(appDirectory, "scripts/cli.ts")], outdir: cliDirectory,
      target: "bun", naming: "launcher.js" });
    if (!launcher.success) throw new AggregateError(launcher.logs, "CLI launcher build failed");
    const command = join(cliDirectory, cliCommandName);
    await writeFile(command, cliBridge());
    if (platform !== "win32") await chmod(command, 0o755);
    const { version: electronVersion } = JSON.parse(await readFile(fileURLToPath(import.meta.resolve("electron/package.json")), "utf8"));
    const destinations = await packager({ dir: shell, out: dist, name: "AlphaCode", executableName: "AlphaCode",
      icon: join(appDirectory, "assets", platform === "darwin" ? "icon.icns" : platform === "win32" ? "icon.ico" : "icon.png"),
      appBundleId: "com.alpha.alphacodeapp", appVersion, electronVersion, platform: platform as "win32" | "darwin" | "linux",
      arch: arch as "x64" | "arm64", asar: true, prune: false, overwrite: true, extraResource: [runtime],
    });
    for (const destination of destinations) {
      if (platform === "darwin") {
        // Restore a consistent ad-hoc signature for Apple Silicon / internal testing
        // after @electron/packager mutates Info.plist, icons, helpers, and extra resources.
        const appBundlePath = join(destination, "AlphaCode.app");
        const readmeContent = macInternalTestReadme("AlphaCode");
        await adHocSignMacApp(appBundlePath);
        await writeFile(join(destination, "README-macOS.txt"), readmeContent);
        const dmgPath = await createMacDmg({
          appPath: appBundlePath,
          outputPath: join(dist, macDmgFileName(arch, "AlphaCode")),
          volumeName: "AlphaCode",
          readmeContent,
        });
        console.log(`macOS disk image: ${dmgPath}`);
      }
      console.log(`Desktop package: ${destination}`);
    }
  } finally {
    if (resolve(staging).startsWith(`${resolve(dist)}${process.platform === "win32" ? "\\" : "/"}`) && basename(staging).startsWith("package-")) {
      await rm(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}

if (import.meta.main) {
  await packageDesktopApp();
}
