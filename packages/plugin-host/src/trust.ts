import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { createPluginError } from "@alpha/plugin-sdk";
import { isWithinRoot } from "./manifest";

export interface ProjectPluginsDigestResult {
  /** True when `.alphacode/plugins.json` or `.alphacode/plugins/` exists with any plugin entry. */
  readonly hasProjectPlugins: boolean;
  /** Deterministic SHA-256 hex digest of all project plugin descriptors and local files; undefined when none exist. */
  readonly digest?: string;
  /** Relative POSIX-normalized paths included in the digest. */
  readonly files: readonly string[];
  /** Non-empty when a corrupt manifest or unsafe symlink caused fail-closed rejection. */
  readonly error?: { readonly code: string; readonly message: string };
}

export interface ProjectTrustInput {
  readonly projectTrusted: boolean;
  readonly expectedDigest?: string;
  readonly currentDigest?: string;
}

export interface ProjectTrustDecision {
  readonly trusted: boolean;
  readonly reason: "ok" | "project_untrusted" | "digest_unapproved" | "digest_mismatch" | "no_plugins";
}

/**
 * Enforces PLUG-1 (Trust Gate Dominance):
 * Project-scoped plugins are NEVER active unless the project itself is trusted
 * AND the exact current content digest matches the user-approved digest.
 */
export function evaluateProjectPluginTrust(input: ProjectTrustInput): ProjectTrustDecision {
  if (!input.currentDigest) {
    return { trusted: false, reason: "no_plugins" };
  }
  if (!input.projectTrusted) {
    return { trusted: false, reason: "project_untrusted" };
  }
  if (!input.expectedDigest || !/^[a-f0-9]{64}$/.test(input.expectedDigest)) {
    return { trusted: false, reason: "digest_unapproved" };
  }
  if (input.expectedDigest !== input.currentDigest) {
    return { trusted: false, reason: "digest_mismatch" };
  }
  return { trusted: true, reason: "ok" };
}

/**
 * Deterministically hashes `<project>/.alphacode/plugins.json` and every file under
 * `<project>/.alphacode/plugins/`. Fails closed on malformed JSON or escaping symlinks.
 */
export async function computeProjectPluginsDigest(projectRoot: string): Promise<ProjectPluginsDigestResult> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(projectRoot);
  } catch {
    return { hasProjectPlugins: false, files: [] };
  }

  const alphaDir = join(canonicalRoot, ".alphacode");
  const manifestPath = join(alphaDir, "plugins.json");
  const pluginsDir = join(alphaDir, "plugins");

  const collected: Array<{ readonly rel: string; readonly bytes: Uint8Array }> = [];

  // 1. Check `.alphacode/plugins.json`
  const manifestStat = await lstat(manifestPath).catch(() => undefined);
  if (manifestStat) {
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      return {
        hasProjectPlugins: true,
        files: [],
        error: { code: "PLUGIN_UNSAFE_PATH", message: ".alphacode/plugins.json must be a regular file." },
      };
    }
    try {
      const bytes = await readFile(manifestPath);
      const parsed: unknown = JSON.parse(bytes.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw createPluginError("PLUGIN_CORRUPT_STATE", ".alphacode/plugins.json must be a JSON object.");
      }
      collected.push({ rel: ".alphacode/plugins.json", bytes });
    } catch (error) {
      return {
        hasProjectPlugins: true,
        files: [],
        error: {
          code: "PLUGIN_CORRUPT_STATE",
          message: error instanceof Error ? error.message : "Malformed .alphacode/plugins.json",
        },
      };
    }
  }

  // 2. Walk `.alphacode/plugins/`
  const dirStat = await lstat(pluginsDir).catch(() => undefined);
  if (dirStat) {
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return {
        hasProjectPlugins: true,
        files: [],
        error: { code: "PLUGIN_UNSAFE_PATH", message: ".alphacode/plugins must be a regular directory." },
      };
    }
    const walkError = await walkSafe(canonicalRoot, pluginsDir, collected);
    if (walkError) {
      return {
        hasProjectPlugins: true,
        files: [],
        error: walkError,
      };
    }
  }

  if (collected.length === 0) {
    return { hasProjectPlugins: false, files: [] };
  }

  collected.sort((a, b) => a.rel.localeCompare(b.rel));
  const hasher = createHash("sha256");
  hasher.update("alphacode-project-plugins-v1\n");
  for (const item of collected) {
    hasher.update(item.rel);
    hasher.update("\0");
    hasher.update(String(item.bytes.byteLength));
    hasher.update("\0");
    hasher.update(item.bytes);
    hasher.update("\n");
  }

  return {
    hasProjectPlugins: true,
    digest: hasher.digest("hex"),
    files: Object.freeze(collected.map(item => item.rel)),
  };
}

async function walkSafe(
  canonicalRoot: string,
  currentDir: string,
  collected: Array<{ readonly rel: string; readonly bytes: Uint8Array }>,
  maxFiles = 512,
): Promise<{ readonly code: string; readonly message: string } | undefined> {
  const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => undefined);
  if (!entries) {
    return { code: "PLUGIN_CORRUPT_STATE", message: `Cannot read project plugin directory: ${currentDir}` };
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = join(currentDir, entry.name);
    if (entry.isSymbolicLink()) {
      return { code: "PLUGIN_UNSAFE_PATH", message: `Symlink is not allowed in project plugins: ${entry.name}` };
    }
    if (!isWithinRoot(canonicalRoot, full)) {
      return { code: "PLUGIN_UNSAFE_PATH", message: `Project plugin path escapes workspace root: ${entry.name}` };
    }
    if (entry.isDirectory()) {
      const err = await walkSafe(canonicalRoot, full, collected, maxFiles);
      if (err) return err;
    } else if (entry.isFile()) {
      if (collected.length >= maxFiles) {
        return { code: "PLUGIN_CORRUPT_STATE", message: "Too many files under .alphacode/plugins." };
      }
      const bytes = await readFile(full);
      const rel = relative(canonicalRoot, full).split("\\").join("/");
      collected.push({ rel, bytes });
    }
  }
  return undefined;
}
