import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import {
  PLUGIN_API_VERSION,
  createPluginError,
  type PluginDiagnostic,
  type PluginManifest,
  type PluginSourceKind,
} from "@alpha/plugin-sdk";
import {
  deriveManifestFromDefinition,
  diagnosticFromError,
  hasPluginManifestInDir,
  importRuntimePluginModule,
  isSingleFilePluginCandidate,
  readPackageManifestFromDir,
} from "./manifest";
import type { RuntimePluginEntry } from "./runtime-host";

export interface PluginLockEntry {
  readonly id: string;
  readonly sourceSpec: string;
  readonly sourceKind: "npm" | "git" | "local-dir" | "local-file" | "bundle";
  readonly version: string;
  readonly resolvedPath?: string;
  readonly integrity?: string;
  readonly installedAt: string;
  readonly capabilities: readonly string[];
}

export interface PluginLockFile {
  readonly version: 1;
  readonly plugins: Readonly<Record<string, PluginLockEntry>>;
}

export interface ProjectPluginsFile {
  readonly version: 1;
  readonly plugins: readonly {
    readonly id?: string;
    readonly source: string;
  }[];
}

export interface ParsedPluginSource {
  readonly kind: "npm" | "git" | "local";
  readonly spec: string;
  readonly raw: string;
}

export function resolveBunExecutable(env = process.env): string {
  const override = env.ALPHACODE_BUN?.trim();
  if (override) return override;
  const execBase = basename(process.execPath).toLowerCase();
  if (execBase === "bun" || execBase === "bun.exe") {
    return process.execPath;
  }
  return "bun";
}

export function parsePluginSource(raw: string): ParsedPluginSource {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw createPluginError("PLUGIN_INSTALL_FAILED", "Plugin source cannot be empty.");
  }
  if (trimmed.startsWith("npm:")) {
    const spec = trimmed.slice(4).trim();
    if (!spec) throw createPluginError("PLUGIN_INSTALL_FAILED", "Empty npm plugin specifier.");
    return { kind: "npm", spec, raw: trimmed };
  }
  if (trimmed.startsWith("git:")) {
    const spec = trimmed.slice(4).trim();
    if (!spec) throw createPluginError("PLUGIN_INSTALL_FAILED", "Empty git plugin specifier.");
    return { kind: "git", spec, raw: trimmed };
  }
  if (
    trimmed.startsWith("https://")
    || trimmed.startsWith("http://")
    || trimmed.startsWith("ssh://")
    || trimmed.startsWith("github:")
  ) {
    return { kind: "git", spec: trimmed, raw: trimmed };
  }
  if (
    trimmed === "."
    || trimmed === ".."
    || trimmed.startsWith("./")
    || trimmed.startsWith("../")
    || trimmed.startsWith(".\\")
    || trimmed.startsWith("..\\")
    || trimmed.startsWith("/")
    || trimmed.startsWith("~")
    || /^[A-Za-z]:[/\\]/.test(trimmed)
    || /\.[cm]?[jt]s$/i.test(trimmed)
  ) {
    return { kind: "local", spec: trimmed, raw: trimmed };
  }
  return { kind: "npm", spec: trimmed, raw: trimmed };
}

export function pluginsEnvironmentDir(homeDir: string, profile?: string): string {
  if (profile && profile.trim()) {
    const clean = profile.trim();
    if (!/^[a-zA-Z0-9._-]+$/.test(clean) || clean === "." || clean === "..") {
      throw createPluginError("PLUGIN_UNSAFE_PATH", `Invalid profile name: ${profile}`);
    }
    return join(homeDir, "profiles", clean);
  }
  return join(homeDir, "plugins");
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tempPath, filePath);
}

export async function readPluginLockFile(envDir: string): Promise<PluginLockFile> {
  const lockPath = join(envDir, "lock.json");
  let raw: string;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, plugins: {} };
    }
    throw createPluginError("PLUGIN_CORRUPT_STATE", `Unable to read ${lockPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw createPluginError("PLUGIN_CORRUPT_STATE", `Malformed plugin lock file: ${lockPath}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw createPluginError("PLUGIN_CORRUPT_STATE", `Invalid plugin lock file structure: ${lockPath}`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1 || !obj.plugins || typeof obj.plugins !== "object" || Array.isArray(obj.plugins)) {
    throw createPluginError("PLUGIN_CORRUPT_STATE", `Unsupported plugin lock file version: ${lockPath}`);
  }
  return parsed as PluginLockFile;
}

async function runBunAdd(
  envDir: string,
  spec: string,
  allowScripts: boolean,
  bunExecutable: string,
): Promise<void> {
  const pkgPath = join(envDir, "package.json");
  const exists = await lstat(pkgPath).then(() => true, () => false);
  if (!exists) {
    await atomicWriteJson(pkgPath, {
      name: "alphacode-plugins-env",
      private: true,
      type: "module",
      dependencies: {},
    });
  }
  const args = ["add", ...(allowScripts ? [] : ["--ignore-scripts"]), spec];
  const proc = Bun.spawn([bunExecutable, ...args], {
    cwd: envDir,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  });
  const [exitCode, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw createPluginError(
      "PLUGIN_INSTALL_FAILED",
      `bun add failed for "${spec}" (exit ${exitCode}): ${stderr.trim().slice(0, 400)}`,
    );
  }
}

export interface AddPluginOptions {
  readonly homeDir: string;
  readonly source: string;
  readonly cwd?: string;
  readonly profile?: string;
  readonly localProjectRoot?: string;
  readonly allowScripts?: boolean;
  readonly bunExecutable?: string;
}

export interface AddPluginResult {
  readonly entry: PluginLockEntry;
  readonly manifest: PluginManifest;
  readonly targetFile: string;
}

/**
 * Installs a plugin from npm, git, or local path (directory or single .ts/.js file).
 * Defaults to `--ignore-scripts` for external package installs.
 */
export async function addPlugin(options: AddPluginOptions): Promise<AddPluginResult> {
  const parsed = parsePluginSource(options.source);
  const cwd = options.cwd ?? process.cwd();
  const scopeSource: PluginSourceKind = options.localProjectRoot
    ? "project"
    : options.profile
      ? "profile"
      : "user";

  if (parsed.kind === "local") {
    const absPath = isAbsolute(parsed.spec) ? parsed.spec : resolve(cwd, parsed.spec);
    const stat = await lstat(absPath).catch(() => undefined);
    if (!stat) {
      throw createPluginError("PLUGIN_NOT_FOUND", `Local plugin path does not exist: ${absPath}`);
    }

    let manifest: PluginManifest;
    let sourceKind: PluginLockEntry["sourceKind"];
    let canonicalTarget: string;
    let integrity: string;

    if (stat.isDirectory()) {
      const loaded = await readPackageManifestFromDir(absPath, scopeSource);
      manifest = loaded.manifest;
      canonicalTarget = loaded.rootDir;
      sourceKind = "local-dir";
      const manifestBytes = await readFile(loaded.manifestPath);
      integrity = createHash("sha256").update(manifestBytes).digest("hex");
    } else if (stat.isFile() && isSingleFilePluginCandidate(absPath)) {
      canonicalTarget = await realpath(absPath);
      const def = await importRuntimePluginModule(canonicalTarget, String(Date.now()));
      manifest = deriveManifestFromDefinition(def, scopeSource);
      sourceKind = "local-file";
      const bytes = await readFile(canonicalTarget);
      integrity = createHash("sha256").update(bytes).digest("hex");
    } else {
      throw createPluginError("PLUGIN_INVALID_MANIFEST", `Unsupported local plugin path: ${absPath}`);
    }

    const lockEntry: PluginLockEntry = Object.freeze({
      id: manifest.id,
      sourceSpec: parsed.raw,
      sourceKind,
      version: manifest.version,
      resolvedPath: canonicalTarget,
      integrity,
      installedAt: new Date().toISOString(),
      capabilities: [...manifest.capabilities],
    });

    if (options.localProjectRoot) {
      const projectFile = join(options.localProjectRoot, ".alphacode", "plugins.json");
      let current: ProjectPluginsFile = { version: 1, plugins: [] };
      const existingRaw = await readFile(projectFile, "utf8").catch(() => undefined);
      if (existingRaw !== undefined) {
        const parsedFile = JSON.parse(existingRaw) as ProjectPluginsFile;
        if (parsedFile?.version !== 1 || !Array.isArray(parsedFile.plugins)) {
          throw createPluginError("PLUGIN_CORRUPT_STATE", `Malformed ${projectFile}`);
        }
        current = parsedFile;
      }
      const nextList = [
        ...current.plugins.filter(item => item.id !== manifest.id),
        { id: manifest.id, source: parsed.raw },
      ];
      await atomicWriteJson(projectFile, { version: 1, plugins: nextList });
      return { entry: lockEntry, manifest, targetFile: projectFile };
    }

    const envDir = pluginsEnvironmentDir(options.homeDir, options.profile);
    const lock = await readPluginLockFile(envDir);
    const nextLock: PluginLockFile = {
      version: 1,
      plugins: { ...lock.plugins, [manifest.id]: lockEntry },
    };
    const lockPath = join(envDir, "lock.json");
    await atomicWriteJson(lockPath, nextLock);
    return { entry: lockEntry, manifest, targetFile: lockPath };
  }

  // External npm or git package installation via isolated Bun environment.
  const envDir = pluginsEnvironmentDir(options.homeDir, options.profile);
  await mkdir(envDir, { recursive: true });
  const beforePkgRaw = await readFile(join(envDir, "package.json"), "utf8").catch(() => undefined);
  const beforeDeps = new Set<string>(
    beforePkgRaw ? Object.keys((JSON.parse(beforePkgRaw) as { dependencies?: Record<string, string> }).dependencies ?? {}) : [],
  );

  const bunExe = options.bunExecutable ?? resolveBunExecutable();
  await runBunAdd(envDir, parsed.spec, Boolean(options.allowScripts), bunExe);

  const afterPkg = JSON.parse(await readFile(join(envDir, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const afterDepNames = Object.keys(afterPkg.dependencies ?? {});
  const addedNames = afterDepNames.filter(name => !beforeDeps.has(name));
  const candidateNames = addedNames.length > 0 ? addedNames : afterDepNames;

  let matched: { readonly manifest: PluginManifest; readonly rootDir: string } | undefined;
  for (const depName of candidateNames) {
    const depDir = join(envDir, "node_modules", ...depName.split("/"));
    try {
      matched = await readPackageManifestFromDir(depDir, scopeSource);
      break;
    } catch {
      // Try next dependency if package.json had multiple dependencies.
    }
  }
  if (!matched) {
    throw createPluginError(
      "PLUGIN_INVALID_MANIFEST",
      `Installed package "${parsed.spec}" does not contain a valid "alphacode" plugin manifest.`,
    );
  }

  const pkgBytes = await readFile(join(matched.rootDir, "package.json"));
  const lockEntry: PluginLockEntry = Object.freeze({
    id: matched.manifest.id,
    sourceSpec: parsed.raw,
    sourceKind: parsed.kind,
    version: matched.manifest.version,
    resolvedPath: matched.rootDir,
    integrity: createHash("sha256").update(pkgBytes).digest("hex"),
    installedAt: new Date().toISOString(),
    capabilities: [...matched.manifest.capabilities],
  });

  const lock = await readPluginLockFile(envDir);
  const lockPath = join(envDir, "lock.json");
  await atomicWriteJson(lockPath, {
    version: 1,
    plugins: { ...lock.plugins, [matched.manifest.id]: lockEntry },
  });
  return { entry: lockEntry, manifest: matched.manifest, targetFile: lockPath };
}

export async function removePlugin(options: {
  readonly homeDir: string;
  readonly pluginId: string;
  readonly profile?: string;
}): Promise<{ readonly removed: boolean }> {
  const envDir = pluginsEnvironmentDir(options.homeDir, options.profile);
  const lock = await readPluginLockFile(envDir);
  const existing = lock.plugins[options.pluginId];
  if (!existing) return { removed: false };

  const rest = { ...lock.plugins };
  delete rest[options.pluginId];
  await atomicWriteJson(join(envDir, "lock.json"), { version: 1, plugins: rest });

  if (existing.sourceKind === "npm" || existing.sourceKind === "git") {
    const pkgPath = join(envDir, "package.json");
    const rawPkg = await readFile(pkgPath, "utf8").catch(() => undefined);
    if (rawPkg) {
      const pkg = JSON.parse(rawPkg) as { dependencies?: Record<string, string> };
      if (pkg.dependencies && Object.hasOwn(pkg.dependencies, options.pluginId)) {
        delete pkg.dependencies[options.pluginId];
        await atomicWriteJson(pkgPath, pkg);
      }
    }
    const modDir = join(envDir, "node_modules", ...options.pluginId.split("/"));
    await rm(modDir, { recursive: true, force: true }).catch(() => undefined);
  } else if (existing.sourceKind === "bundle" && existing.resolvedPath) {
    const bundlesRoot = resolve(envDir, "bundles");
    const targetPath = resolve(existing.resolvedPath);
    if (targetPath.startsWith(bundlesRoot + "/") || targetPath.startsWith(bundlesRoot + "\\")) {
      await rm(targetPath, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return { removed: true };
}

export async function registerInstalledBundle(options: {
  readonly homeDir: string;
  readonly bundleDir: string;
  readonly sourceSpec: string;
  readonly profile?: string;
}): Promise<AddPluginResult> {
  const envDir = pluginsEnvironmentDir(options.homeDir, options.profile);
  const scopeSource: PluginSourceKind = options.profile ? "profile" : "user";
  const loaded = await readPackageManifestFromDir(options.bundleDir, scopeSource);
  const manifestBytes = await readFile(loaded.manifestPath);
  const lockEntry: PluginLockEntry = Object.freeze({
    id: loaded.manifest.id,
    sourceSpec: options.sourceSpec,
    sourceKind: "bundle",
    version: loaded.manifest.version,
    resolvedPath: loaded.rootDir,
    integrity: createHash("sha256").update(manifestBytes).digest("hex"),
    installedAt: new Date().toISOString(),
    capabilities: [...loaded.manifest.capabilities],
  });
  const lock = await readPluginLockFile(envDir);
  const lockPath = join(envDir, "lock.json");
  await atomicWriteJson(lockPath, {
    version: 1,
    plugins: { ...lock.plugins, [loaded.manifest.id]: lockEntry },
  });
  return { entry: lockEntry, manifest: loaded.manifest, targetFile: lockPath };
}

export interface DiscoverPluginsOptions {
  readonly homeDir: string;
  readonly profile?: string;
  readonly projectRoot?: string;
  readonly projectTrusted?: boolean;
  readonly ephemeralPaths?: readonly string[];
  readonly cwd?: string;
}

export interface DiscoverPluginsResult {
  readonly entries: readonly RuntimePluginEntry[];
  readonly diagnostics: readonly PluginDiagnostic[];
}

async function scanLocalDirectory(
  dirPath: string,
  source: PluginSourceKind,
  entries: RuntimePluginEntry[],
  diagnostics: PluginDiagnostic[],
): Promise<void> {
  const items = await readdir(dirPath, { withFileTypes: true }).catch(() => undefined);
  if (!items) return;
  items.sort((a, b) => a.name.localeCompare(b.name));
  for (const item of items) {
    if (item.name.startsWith(".") || item.name === "node_modules") continue;
    const full = join(dirPath, item.name);
    if (item.isSymbolicLink()) {
      diagnostics.push(Object.freeze({
        code: "PLUGIN_UNSAFE_PATH",
        severity: "warning",
        path: full,
        message: `Skipped symlink in plugin directory: ${item.name}`,
      }));
      continue;
    }
    try {
      if (item.isFile() && isSingleFilePluginCandidate(full)) {
        const canonical = await realpath(full);
        const def = await importRuntimePluginModule(canonical);
        const manifest = deriveManifestFromDefinition(def, source);
        entries.push({ manifest, source, entryPath: canonical, definition: def });
      } else if (item.isDirectory()) {
        const hasManifest = await hasPluginManifestInDir(full);
        if (hasManifest) {
          const loaded = await readPackageManifestFromDir(full, source);
          entries.push({ manifest: loaded.manifest, source, rootDir: loaded.rootDir });
        } else {
          for (const candidate of ["index.ts", "index.js", "index.mts", "index.mjs"]) {
            const idxPath = join(full, candidate);
            const exists = await lstat(idxPath).then(s => s.isFile() && !s.isSymbolicLink(), () => false);
            if (exists) {
              const canonical = await realpath(idxPath);
              const def = await importRuntimePluginModule(canonical);
              const manifest = deriveManifestFromDefinition(def, source);
              entries.push({ manifest, source, entryPath: canonical, definition: def });
              break;
            }
          }
        }
      }
    } catch (error) {
      diagnostics.push(diagnosticFromError(error, full));
    }
  }
}

async function loadFromLockEnv(
  envDir: string,
  source: PluginSourceKind,
  entries: RuntimePluginEntry[],
  diagnostics: PluginDiagnostic[],
): Promise<void> {
  let lock: PluginLockFile;
  try {
    lock = await readPluginLockFile(envDir);
  } catch (error) {
    diagnostics.push(diagnosticFromError(error, join(envDir, "lock.json")));
    return;
  }

  const sortedIds = Object.keys(lock.plugins).sort();
  for (const id of sortedIds) {
    const item = lock.plugins[id];
    if (!item) continue;
    try {
      if (item.sourceKind === "local-file" && item.resolvedPath) {
        const canonical = await realpath(item.resolvedPath);
        const def = await importRuntimePluginModule(canonical);
        const manifest = deriveManifestFromDefinition(def, source, item.version);
        entries.push({ manifest, source, entryPath: canonical, definition: def });
      } else {
        const pkgDir = item.resolvedPath ?? join(envDir, "node_modules", ...id.split("/"));
        const loaded = await readPackageManifestFromDir(pkgDir, source);
        entries.push({ manifest: loaded.manifest, source, rootDir: loaded.rootDir });
      }
    } catch (error) {
      diagnostics.push(diagnosticFromError(error, item.resolvedPath, id));
    }
  }
}

/**
 * Discovers installed user, profile, project (only when trusted!), and ephemeral (`--plugin`) plugins.
 * Untrusted project plugins are NEVER imported/executed — only metadata placeholders or trust diagnostics are emitted.
 */
export async function discoverInstalledPlugins(
  options: DiscoverPluginsOptions,
): Promise<DiscoverPluginsResult> {
  const entries: RuntimePluginEntry[] = [];
  const diagnostics: PluginDiagnostic[] = [];

  // 1. User global plugins (`~/.alphacode/plugins/lock.json` + `~/.alphacode/plugins/local/`)
  const userDir = pluginsEnvironmentDir(options.homeDir);
  await loadFromLockEnv(userDir, "user", entries, diagnostics);
  await scanLocalDirectory(join(userDir, "local"), "user", entries, diagnostics);

  // 2. Named profile plugins (`~/.alphacode/profiles/<name>/`)
  if (options.profile) {
    try {
      const profileDir = pluginsEnvironmentDir(options.homeDir, options.profile);
      await loadFromLockEnv(profileDir, "profile", entries, diagnostics);
      await scanLocalDirectory(join(profileDir, "local"), "profile", entries, diagnostics);
    } catch (error) {
      diagnostics.push(diagnosticFromError(error));
    }
  }

  // 3. Project plugins (PLUG-1: NEVER import untrusted project code!)
  if (options.projectRoot && options.projectTrusted) {
    const projFile = join(options.projectRoot, ".alphacode", "plugins.json");
    const rawProj = await readFile(projFile, "utf8").catch(() => undefined);
    if (rawProj !== undefined) {
      try {
        const parsed = JSON.parse(rawProj) as ProjectPluginsFile;
        if (parsed?.version !== 1 || !Array.isArray(parsed.plugins)) {
          throw createPluginError("PLUGIN_CORRUPT_STATE", `Malformed ${projFile}`);
        }
        for (const item of parsed.plugins) {
          const parsedSource = parsePluginSource(item.source);
          if (parsedSource.kind === "local") {
            const target = isAbsolute(parsedSource.spec)
              ? parsedSource.spec
              : resolve(options.projectRoot, parsedSource.spec);
            const stat = await lstat(target).catch(() => undefined);
            if (!stat) {
              diagnostics.push(Object.freeze({
                code: "PLUGIN_NOT_FOUND",
                severity: "warning",
                path: target,
                message: `Project plugin path not found: ${item.source}`,
              }));
              continue;
            }
            if (stat.isDirectory()) {
              const loaded = await readPackageManifestFromDir(target, "project");
              entries.push({ manifest: loaded.manifest, source: "project", rootDir: loaded.rootDir });
            } else if (stat.isFile() && isSingleFilePluginCandidate(target)) {
              const canonical = await realpath(target);
              const def = await importRuntimePluginModule(canonical);
              const manifest = deriveManifestFromDefinition(def, "project");
              entries.push({ manifest, source: "project", entryPath: canonical, definition: def });
            }
          }
        }
      } catch (error) {
        diagnostics.push(diagnosticFromError(error, projFile));
      }
    }
    await scanLocalDirectory(join(options.projectRoot, ".alphacode", "plugins"), "project", entries, diagnostics);
  }

  // 4. Ephemeral CLI `--plugin <path>` plugins (explicitly passed by user for this run)
  const cwd = options.cwd ?? process.cwd();
  for (const rawPath of options.ephemeralPaths ?? []) {
    try {
      const target = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
      const stat = await lstat(target).catch(() => undefined);
      if (!stat) {
        throw createPluginError("PLUGIN_NOT_FOUND", `Ephemeral plugin path not found: ${rawPath}`);
      }
      if (stat.isDirectory()) {
        const loaded = await readPackageManifestFromDir(target, "ephemeral");
        entries.push({ manifest: loaded.manifest, source: "ephemeral", rootDir: loaded.rootDir });
      } else if (stat.isFile() && isSingleFilePluginCandidate(target)) {
        const canonical = await realpath(target);
        const def = await importRuntimePluginModule(canonical);
        const manifest = deriveManifestFromDefinition(def, "ephemeral");
        entries.push({ manifest, source: "ephemeral", entryPath: canonical, definition: def });
      } else {
        throw createPluginError("PLUGIN_INVALID_MANIFEST", `Unsupported ephemeral plugin: ${rawPath}`);
      }
    } catch (error) {
      diagnostics.push(diagnosticFromError(error, rawPath));
    }
  }

  return Object.freeze({
    entries: Object.freeze(entries),
    diagnostics: Object.freeze(diagnostics),
  });
}

/** Generates a ready-to-install AlphaCode plugin package scaffold (`alphacode plugin init <name>`). */
export async function initPluginScaffold(
  parentDir: string,
  rawName: string,
): Promise<{ readonly directory: string; readonly packageName: string; readonly files: readonly string[] }> {
  const cleanName = rawName.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!cleanName) {
    throw createPluginError("PLUGIN_INVALID_ID", "Plugin name must contain letters or digits.");
  }
  const packageName = cleanName.startsWith("alphacode-plugin-") ? cleanName : `alphacode-plugin-${cleanName}`;
  const directory = resolve(parentDir, packageName);
  const exists = await lstat(directory).then(() => true, () => false);
  if (exists) {
    throw createPluginError("PLUGIN_INSTALL_FAILED", `Target directory already exists: ${directory}`);
  }

  await mkdir(join(directory, "src"), { recursive: true });
  await mkdir(join(directory, "skills", cleanName), { recursive: true });

  const pkgJson = {
    name: packageName,
    version: "0.1.0",
    type: "module",
    keywords: ["alphacode-plugin"],
    engines: { alphacode: ">=0.1.0" },
    alphacode: {
      apiVersion: PLUGIN_API_VERSION,
      displayName: cleanName,
      description: `AlphaCode plugin ${packageName}`,
      capabilities: ["agent.tools", "agent.commands", "skills"],
      contributes: {
        runtime: "./src/runtime.ts",
        skills: ["./skills"],
      },
    },
  };

  const runtimeTs = `export default {
  id: ${JSON.stringify(packageName)},
  apiVersion: 1,
  capabilities: ["agent.tools", "agent.commands"],
  setup(ctx) {
    ctx.addTool({
      info: {
        name: "ping",
        description: "Sample read-only tool provided by ${packageName}",
        effect: "read",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" } },
          additionalProperties: false,
        },
      },
      prepare(raw) {
        const args = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
        return {
          arguments: args,
          execute() {
            const msg = typeof args.message === "string" ? args.message : "pong";
            return JSON.stringify({ ok: true, data: { plugin: ${JSON.stringify(packageName)}, message: msg } });
          },
        };
      },
    });

    ctx.addSlashCommand({
      name: ${JSON.stringify(cleanName)},
      description: "Run ${packageName} sample command",
      execute(args) {
        return { text: \`${packageName} active\${args ? \`: \${args}\` : ""}\` };
      },
    });
  },
};
`;

  const skillMd = `---
name: ${cleanName}
description: Guidance for using ${packageName} tools.
---

# ${packageName}

Use the \`ping\` tool provided by \`${packageName}\` when the user asks to test the plugin.
`;

  const pkgPath = join(directory, "package.json");
  const rtPath = join(directory, "src", "runtime.ts");
  const skillPath = join(directory, "skills", cleanName, "SKILL.md");

  await writeFile(pkgPath, `${JSON.stringify(pkgJson, null, 2)}\n`, "utf8");
  await writeFile(rtPath, runtimeTs, "utf8");
  await writeFile(skillPath, skillMd, "utf8");

  return {
    directory,
    packageName,
    files: Object.freeze(["package.json", "src/runtime.ts", `skills/${cleanName}/SKILL.md`]),
  };
}

export function isPluginFileExtension(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return ext === ".ts" || ext === ".mts" || ext === ".js" || ext === ".mjs";
}
