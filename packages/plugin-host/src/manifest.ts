import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { JsonObject } from "@alpha/adk/core";
import {
  KERNEL_SINGLETON_SLOTS,
  PLUGIN_API_VERSION,
  PLUGIN_CAPABILITIES,
  createPluginError,
  type KernelSingletonSlot,
  type PluginCapability,
  type PluginContributes,
  type PluginDiagnostic,
  type PluginManifest,
  type PluginSourceKind,
  type PluginUiPanelContribution,
  type RuntimePluginDefinition,
} from "@alpha/plugin-sdk";

const NPM_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const LOCAL_PLUGIN_ID_PATTERN = /^local\/[a-z0-9][a-z0-9-]*$/;
const SERVICE_ID_PATTERN = /^(?:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*|local\/[a-z0-9][a-z0-9-]*)#[a-zA-Z][a-zA-Z0-9._-]*$/;

const CAPABILITY_SET = new Set<string>(PLUGIN_CAPABILITIES);
const SLOT_SET = new Set<string>(KERNEL_SINGLETON_SLOTS);
const UI_SLOTS = new Set<string>(["workspace.tab", "workspace.sidebar", "settings.section"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validatePluginId(id: string, source: PluginSourceKind): boolean {
  if (typeof id !== "string" || !id || id.length > 128) return false;
  if (id.includes("..") || id.includes("\\") || id.includes("\0")) return false;
  if (source !== "builtin" && id.startsWith("@alpha/")) return false;
  return NPM_PACKAGE_NAME_PATTERN.test(id) || LOCAL_PLUGIN_ID_PATTERN.test(id);
}

export function validateServiceId(serviceId: string): boolean {
  if (typeof serviceId !== "string" || !serviceId || serviceId.length > 160) return false;
  return SERVICE_ID_PATTERN.test(serviceId);
}

export function isWithinRoot(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Resolves a manifest-relative path and rejects traversal, absolute paths, and symlink escapes. */
export async function resolveSafePluginPath(rootDir: string, relPath: string, pluginId?: string): Promise<string> {
  if (typeof relPath !== "string" || !relPath.trim() || relPath.includes("\0")) {
    throw createPluginError("PLUGIN_UNSAFE_PATH", "Plugin path must be a non-empty relative path.", { pluginId });
  }
  if (isAbsolute(relPath) || /^[A-Za-z]:[/\\]/.test(relPath)) {
    throw createPluginError("PLUGIN_UNSAFE_PATH", `Absolute path is not allowed in plugin manifest: ${relPath}`, { pluginId });
  }
  const canonicalRoot = await realpath(rootDir);
  const candidate = resolve(canonicalRoot, relPath);
  if (!isWithinRoot(canonicalRoot, candidate)) {
    throw createPluginError("PLUGIN_UNSAFE_PATH", `Path escapes plugin root: ${relPath}`, { pluginId });
  }
  const stat = await lstat(candidate).catch(() => undefined);
  if (!stat) {
    throw createPluginError("PLUGIN_UNSAFE_PATH", `Declared plugin entry does not exist: ${relPath}`, { pluginId });
  }
  const canonicalTarget = await realpath(candidate);
  if (!isWithinRoot(canonicalRoot, canonicalTarget)) {
    throw createPluginError("PLUGIN_UNSAFE_PATH", `Symlink escapes plugin root: ${relPath}`, { pluginId });
  }
  return canonicalTarget;
}

function parseStringArray(
  raw: unknown,
  field: string,
  validator: (value: string) => boolean,
  pluginId: string,
): readonly string[] {
  if (raw === undefined) return Object.freeze([]);
  if (!Array.isArray(raw)) {
    throw createPluginError("PLUGIN_INVALID_MANIFEST", `Field "${field}" must be an array of strings.`, { pluginId });
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !validator(item)) {
      throw createPluginError("PLUGIN_INVALID_MANIFEST", `Invalid entry in "${field}": ${String(item)}`, { pluginId });
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return Object.freeze(out);
}

function parseContributes(raw: unknown, pluginId: string): PluginContributes {
  if (raw === undefined) return Object.freeze({});
  if (!isRecord(raw)) {
    throw createPluginError("PLUGIN_INVALID_MANIFEST", "Field \"contributes\" must be an object.", { pluginId });
  }
  const out: {
    runtime?: string;
    server?: string;
    skills?: readonly string[];
    mcp?: string;
    hooks?: string;
    ui?: { readonly panels?: readonly PluginUiPanelContribution[] };
  } = {};
  if (raw.runtime !== undefined) {
    if (typeof raw.runtime !== "string" || !raw.runtime.trim()) {
      throw createPluginError("PLUGIN_INVALID_MANIFEST", "contributes.runtime must be a non-empty string.", { pluginId });
    }
    out.runtime = raw.runtime.trim();
  }
  if (raw.server !== undefined) {
    if (typeof raw.server !== "string" || !raw.server.trim()) {
      throw createPluginError("PLUGIN_INVALID_MANIFEST", "contributes.server must be a non-empty string.", { pluginId });
    }
    out.server = raw.server.trim();
  }
  if (raw.skills !== undefined) {
    out.skills = parseStringArray(raw.skills, "contributes.skills", v => v.trim().length > 0 && !v.includes("\0"), pluginId);
  }
  if (raw.mcp !== undefined) {
    if (typeof raw.mcp !== "string" || !raw.mcp.trim()) {
      throw createPluginError("PLUGIN_INVALID_MANIFEST", "contributes.mcp must be a non-empty string.", { pluginId });
    }
    out.mcp = raw.mcp.trim();
  }
  if (raw.hooks !== undefined) {
    if (typeof raw.hooks !== "string" || !raw.hooks.trim()) {
      throw createPluginError("PLUGIN_INVALID_MANIFEST", "contributes.hooks must be a non-empty string.", { pluginId });
    }
    out.hooks = raw.hooks.trim();
  }
  if (raw.ui !== undefined) {
    if (!isRecord(raw.ui)) {
      throw createPluginError("PLUGIN_INVALID_MANIFEST", "contributes.ui must be an object.", { pluginId });
    }
    if (raw.ui.panels !== undefined) {
      if (!Array.isArray(raw.ui.panels)) {
        throw createPluginError("PLUGIN_INVALID_MANIFEST", "contributes.ui.panels must be an array.", { pluginId });
      }
      const panels: PluginUiPanelContribution[] = [];
      for (const panel of raw.ui.panels) {
        if (!isRecord(panel)
          || typeof panel.id !== "string" || !panel.id.trim()
          || typeof panel.title !== "string" || !panel.title.trim()
          || typeof panel.slot !== "string" || !UI_SLOTS.has(panel.slot)
          || typeof panel.entry !== "string" || !panel.entry.trim()) {
          throw createPluginError("PLUGIN_INVALID_MANIFEST", "Invalid panel contribution in contributes.ui.panels.", { pluginId });
        }
        panels.push(Object.freeze({
          id: panel.id.trim(),
          title: panel.title.trim(),
          slot: panel.slot as PluginUiPanelContribution["slot"],
          entry: panel.entry.trim(),
        }));
      }
      out.ui = Object.freeze({ panels: Object.freeze(panels) });
    }
  }
  return Object.freeze(out);
}

/** Parses and validates a package.json object containing an `"alphacode"` plugin manifest. */
export function parsePackageManifest(
  pkgJson: unknown,
  source: PluginSourceKind,
): PluginManifest {
  if (!isRecord(pkgJson)) {
    throw createPluginError("PLUGIN_INVALID_MANIFEST", "package.json root must be a JSON object.");
  }
  const rawName = pkgJson.name;
  if (typeof rawName !== "string" || !validatePluginId(rawName.trim(), source)) {
    throw createPluginError(
      "PLUGIN_INVALID_ID",
      `Invalid or reserved plugin package name: ${String(rawName)}`,
      { pluginId: typeof rawName === "string" ? rawName : undefined },
    );
  }
  const id = rawName.trim();
  const version = typeof pkgJson.version === "string" && pkgJson.version.trim() ? pkgJson.version.trim() : "0.0.0";
  const block = pkgJson.alphacode;
  if (!isRecord(block)) {
    throw createPluginError("PLUGIN_INVALID_MANIFEST", `Package "${id}" is missing an "alphacode" manifest block.`, { pluginId: id });
  }
  if (block.apiVersion !== PLUGIN_API_VERSION) {
    throw createPluginError(
      "PLUGIN_INCOMPATIBLE_API",
      `Plugin "${id}" requires apiVersion ${String(block.apiVersion)}, expected ${PLUGIN_API_VERSION}.`,
      { pluginId: id },
    );
  }
  const rawCaps = parseStringArray(block.capabilities, "alphacode.capabilities", v => CAPABILITY_SET.has(v), id);
  const capabilities = Object.freeze(rawCaps as PluginCapability[]);

  let slot: KernelSingletonSlot | undefined;
  if (block.slot !== undefined && block.slot !== null) {
    if (typeof block.slot !== "string" || !SLOT_SET.has(block.slot)) {
      throw createPluginError("PLUGIN_INVALID_MANIFEST", `Unknown singleton slot: ${String(block.slot)}`, { pluginId: id });
    }
    slot = block.slot as KernelSingletonSlot;
  }

  const provides = parseStringArray(block.provides, "alphacode.provides", validateServiceId, id);
  const requires = parseStringArray(block.requires, "alphacode.requires", validateServiceId, id);
  const optionalServices = parseStringArray(block.optionalServices, "alphacode.optionalServices", validateServiceId, id);
  const contributes = parseContributes(block.contributes, id);

  let configSchema: JsonObject | undefined;
  if (block.configSchema !== undefined) {
    if (!isRecord(block.configSchema)) {
      throw createPluginError("PLUGIN_INVALID_MANIFEST", "alphacode.configSchema must be a JSON object.", { pluginId: id });
    }
    configSchema = block.configSchema as JsonObject;
  }

  let engines: { readonly alphacode?: string } | undefined;
  if (isRecord(pkgJson.engines) && typeof pkgJson.engines.alphacode === "string" && pkgJson.engines.alphacode.trim()) {
    engines = Object.freeze({ alphacode: pkgJson.engines.alphacode.trim() });
  }

  return Object.freeze({
    id,
    version,
    apiVersion: PLUGIN_API_VERSION,
    ...(typeof block.displayName === "string" && block.displayName.trim() ? { displayName: block.displayName.trim() } : {}),
    ...(typeof block.description === "string" && block.description.trim() ? { description: block.description.trim() } : {}),
    capabilities,
    ...(slot ? { slot } : {}),
    provides,
    requires,
    optionalServices,
    contributes,
    ...(configSchema ? { configSchema } : {}),
    ...(engines ? { engines } : {}),
  });
}

export async function readPackageManifestFromDir(
  packageDir: string,
  source: PluginSourceKind,
): Promise<{ readonly manifest: PluginManifest; readonly rootDir: string }> {
  const rootDir = await realpath(packageDir);
  const pkgPath = join(rootDir, "package.json");
  let rawText: string;
  try {
    rawText = await readFile(pkgPath, "utf8");
  } catch {
    throw createPluginError("PLUGIN_INVALID_MANIFEST", `Missing package.json in ${packageDir}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw createPluginError("PLUGIN_INVALID_MANIFEST", `Malformed package.json in ${packageDir}`);
  }
  const manifest = parsePackageManifest(parsed, source);
  // Pre-validate every contributed path so traversal/symlink escapes fail closed before activation.
  if (manifest.contributes.runtime) {
    await resolveSafePluginPath(rootDir, manifest.contributes.runtime, manifest.id);
  }
  if (manifest.contributes.server) {
    await resolveSafePluginPath(rootDir, manifest.contributes.server, manifest.id);
  }
  if (manifest.contributes.mcp) {
    await resolveSafePluginPath(rootDir, manifest.contributes.mcp, manifest.id);
  }
  if (manifest.contributes.hooks) {
    await resolveSafePluginPath(rootDir, manifest.contributes.hooks, manifest.id);
  }
  for (const skillDir of manifest.contributes.skills ?? []) {
    await resolveSafePluginPath(rootDir, skillDir, manifest.id);
  }
  for (const panel of manifest.contributes.ui?.panels ?? []) {
    await resolveSafePluginPath(rootDir, panel.entry, manifest.id);
  }
  return { manifest, rootDir };
}

export function deriveManifestFromDefinition(
  definition: RuntimePluginDefinition<any>,
  source: PluginSourceKind,
  fallbackVersion = "0.0.0",
): PluginManifest {
  if (!isRecord(definition) || typeof definition.setup !== "function") {
    throw createPluginError("PLUGIN_INVALID_MANIFEST", "Plugin export must be a valid RuntimePluginDefinition with setup().");
  }
  if (definition.apiVersion !== PLUGIN_API_VERSION) {
    throw createPluginError(
      "PLUGIN_INCOMPATIBLE_API",
      `Plugin "${String(definition.id)}" requires apiVersion ${String(definition.apiVersion)}, expected ${PLUGIN_API_VERSION}.`,
      { pluginId: typeof definition.id === "string" ? definition.id : undefined },
    );
  }
  if (typeof definition.id !== "string" || !validatePluginId(definition.id.trim(), source)) {
    throw createPluginError(
      "PLUGIN_INVALID_ID",
      `Invalid plugin id: ${String(definition.id)}`,
      { pluginId: typeof definition.id === "string" ? definition.id : undefined },
    );
  }
  const id = definition.id.trim();
  const capabilities = parseStringArray(
    definition.capabilities ?? ["agent.tools", "agent.hooks", "agent.instructions", "agent.commands"],
    "capabilities",
    v => CAPABILITY_SET.has(v),
    id,
  ) as readonly PluginCapability[];

  let slot: KernelSingletonSlot | undefined;
  if (definition.slot !== undefined) {
    if (!SLOT_SET.has(definition.slot)) {
      throw createPluginError("PLUGIN_INVALID_MANIFEST", `Invalid slot: ${String(definition.slot)}`, { pluginId: id });
    }
    slot = definition.slot;
  }

  return Object.freeze({
    id,
    version: fallbackVersion,
    apiVersion: PLUGIN_API_VERSION,
    ...(definition.displayName ? { displayName: definition.displayName } : {}),
    ...(definition.description ? { description: definition.description } : {}),
    capabilities,
    ...(slot ? { slot } : {}),
    provides: parseStringArray(definition.provides, "provides", validateServiceId, id),
    requires: parseStringArray(definition.requires, "requires", validateServiceId, id),
    optionalServices: parseStringArray(definition.optionalServices, "optionalServices", validateServiceId, id),
    contributes: Object.freeze({}),
  });
}

export async function importRuntimePluginModule(
  entryPath: string,
  cacheBust?: string,
): Promise<RuntimePluginDefinition<any>> {
  const url = pathToFileURL(entryPath).href + (cacheBust ? `?v=${encodeURIComponent(cacheBust)}` : "");
  const mod = await import(url) as Record<string, unknown>;
  const candidate = mod.default ?? mod.plugin;
  if (!isRecord(candidate) || typeof candidate.setup !== "function") {
    throw createPluginError("PLUGIN_INVALID_MANIFEST", `Module "${basename(entryPath)}" does not export a default RuntimePluginDefinition.`);
  }
  return candidate as unknown as RuntimePluginDefinition<any>;
}

export function isSingleFilePluginCandidate(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return ext === ".ts" || ext === ".mts" || ext === ".js" || ext === ".mjs";
}

export function diagnosticFromError(error: unknown, fallbackPath?: string, fallbackPluginId?: string): PluginDiagnostic {
  if (error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    const code = (error as { code: string }).code;
    const pluginId = "pluginId" in error && typeof (error as { pluginId?: unknown }).pluginId === "string"
      ? (error as { pluginId: string }).pluginId
      : fallbackPluginId;
    return Object.freeze({
      code,
      severity: "error",
      ...(pluginId ? { pluginId } : {}),
      ...(fallbackPath ? { path: fallbackPath } : {}),
      message: error.message,
    });
  }
  return Object.freeze({
    code: "PLUGIN_SETUP_FAILED",
    severity: "error",
    ...(fallbackPluginId ? { pluginId: fallbackPluginId } : {}),
    ...(fallbackPath ? { path: fallbackPath } : {}),
    message: error instanceof Error ? error.message : "Unknown plugin error",
  });
}
