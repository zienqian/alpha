import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fail } from "./security";

export interface DirectoryEntry {
  readonly name: string;
  readonly path: string;
  readonly isGitRepo?: boolean;
}

export type DirectoryQuickRootKind = "home" | "desktop" | "documents" | "downloads" | "drive" | "root";

export interface DirectoryQuickRoot {
  readonly kind: DirectoryQuickRootKind;
  readonly label: string;
  readonly path: string;
}

export interface DirectoryListing {
  readonly path: string;
  readonly parent: string | null;
  readonly home: string;
  readonly separator: "/" | "\\";
  readonly roots: readonly DirectoryQuickRoot[];
  readonly entries: readonly DirectoryEntry[];
  readonly truncated: boolean;
}

export interface ListDirectoriesOptions {
  readonly path?: string;
  readonly showHidden?: boolean;
  readonly homedir?: () => string;
  readonly platform?: NodeJS.Platform;
  readonly listDrives?: () => Promise<readonly string[]>;
}

const MAX_PATH_LENGTH = 4096;
const MAX_SCAN_ENTRIES = 4000;
const MAX_RETURNED_ENTRIES = 500;
const GIT_PROBE_LIMIT = 120;

const WINDOWS_SYSTEM_DIRS = new Set([
  "system volume information",
  "recovery",
  "documents and settings",
  "config.msi",
  "msocache",
  "perflogs",
]);

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function throwDirectoryError(error: unknown): never {
  const code = errorCode(error);
  if (code === "EACCES" || code === "EPERM") return fail(403, "PERMISSION_DENIED");
  if (code === "ENOENT") return fail(404, "DIRECTORY_NOT_FOUND");
  if (code === "ENOTDIR") return fail(400, "INVALID_DIRECTORY");
  return fail(400, "DIRECTORY_UNAVAILABLE");
}

function isHiddenDirectory(name: string, isWindows: boolean): boolean {
  if (name.startsWith(".")) return true;
  if (!isWindows) return false;
  if (name.startsWith("$")) return true;
  return WINDOWS_SYSTEM_DIRS.has(name.toLowerCase());
}

async function isAccessibleDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function discoverWindowsDrives(): Promise<string[]> {
  const letters = "CDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  const checks = await Promise.all(
    letters.map(async letter => {
      const root = `${letter}:\\`;
      return (await isAccessibleDirectory(root)) ? root : null;
    }),
  );
  return checks.filter((item): item is string => item !== null);
}

async function buildQuickRoots(
  home: string,
  isWindows: boolean,
  listDrives?: () => Promise<readonly string[]>,
): Promise<DirectoryQuickRoot[]> {
  const roots: DirectoryQuickRoot[] = [];
  const seen = new Set<string>();
  const pushRoot = (root: DirectoryQuickRoot) => {
    const key = isWindows ? root.path.toLowerCase() : root.path;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(root);
  };

  pushRoot({
    kind: "home",
    label: basename(home) || "~",
    path: home,
  });

  const standardFolders: ReadonlyArray<{ kind: "desktop" | "documents" | "downloads"; name: string }> = [
    { kind: "desktop", name: "Desktop" },
    { kind: "documents", name: "Documents" },
    { kind: "downloads", name: "Downloads" },
  ];
  const checkedFolders = await Promise.all(
    standardFolders.map(async item => {
      const candidate = join(home, item.name);
      if (!(await isAccessibleDirectory(candidate))) return null;
      const canonical = await realpath(candidate).catch(() => candidate);
      return { kind: item.kind, label: item.name, path: canonical };
    }),
  );
  for (const folder of checkedFolders) {
    if (folder) pushRoot(folder);
  }

  if (isWindows) {
    const drives = listDrives ? await listDrives() : await discoverWindowsDrives();
    for (const drive of drives) {
      pushRoot({ kind: "drive", label: drive, path: drive });
    }
  } else {
    pushRoot({ kind: "root", label: "/", path: "/" });
  }

  return roots;
}

function expandRequestedPath(rawPath: string, home: string, isWindows: boolean): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return home;
  if (trimmed.length > MAX_PATH_LENGTH || trimmed.includes("\0")) return fail(400, "INVALID_DIRECTORY");
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(home, trimmed.slice(2));
  }
  if (isWindows && /^[a-zA-Z]:$/.test(trimmed)) {
    return `${trimmed.toUpperCase()}\\`;
  }
  if (!isAbsolute(trimmed)) return fail(400, "INVALID_DIRECTORY");
  return trimmed;
}

export async function listDirectories(options: ListDirectoriesOptions = {}): Promise<DirectoryListing> {
  const platform = options.platform ?? process.platform;
  const isWindows = platform === "win32";
  const rawHome = (options.homedir ?? homedir)();
  const home = await realpath(rawHome).catch(() => resolve(rawHome));
  const target = expandRequestedPath(options.path ?? "", home, isWindows);

  let canonical: string;
  try {
    canonical = await realpath(target);
  } catch (error) {
    return throwDirectoryError(error);
  }

  let stats;
  try {
    stats = await stat(canonical);
  } catch (error) {
    return throwDirectoryError(error);
  }
  if (!stats.isDirectory()) return fail(400, "INVALID_DIRECTORY");

  let dirents;
  try {
    dirents = await readdir(canonical, { withFileTypes: true });
  } catch (error) {
    return throwDirectoryError(error);
  }

  const showHidden = Boolean(options.showHidden);
  const scanLimitHit = dirents.length > MAX_SCAN_ENTRIES;
  const candidates = scanLimitHit ? dirents.slice(0, MAX_SCAN_ENTRIES) : dirents;

  const directories: Array<{ name: string; path: string }> = [];
  const symlinks: Array<{ name: string; path: string }> = [];

  for (const dirent of candidates) {
    if (!showHidden && isHiddenDirectory(dirent.name, isWindows)) continue;
    const entryPath = join(canonical, dirent.name);
    if (dirent.isDirectory()) {
      directories.push({ name: dirent.name, path: entryPath });
    } else if (dirent.isSymbolicLink()) {
      symlinks.push({ name: dirent.name, path: entryPath });
    }
  }

  if (symlinks.length > 0) {
    const resolvedLinks = await Promise.all(
      symlinks.map(async item => ((await isAccessibleDirectory(item.path)) ? item : null)),
    );
    for (const item of resolvedLinks) {
      if (item) directories.push(item);
    }
  }

  directories.sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" }));
  const truncated = scanLimitHit || directories.length > MAX_RETURNED_ENTRIES;
  const bounded = directories.slice(0, MAX_RETURNED_ENTRIES);

  let entries: DirectoryEntry[];
  if (bounded.length <= GIT_PROBE_LIMIT) {
    entries = await Promise.all(
      bounded.map(async item => {
        const isGitRepo = await stat(join(item.path, ".git")).then(() => true, () => false);
        return isGitRepo ? { ...item, isGitRepo: true } : item;
      }),
    );
  } else {
    entries = bounded;
  }

  const parentCandidate = dirname(canonical);
  const parent = parentCandidate && parentCandidate !== canonical ? parentCandidate : null;
  const roots = await buildQuickRoots(home, isWindows, options.listDrives);

  return {
    path: canonical,
    parent,
    home,
    separator: isWindows ? "\\" : "/",
    roots,
    entries,
    truncated,
  };
}

export function createFilesystemRoutes(options: Omit<ListDirectoriesOptions, "path" | "showHidden"> = {}) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
    const url = new URL(request.url);
    const pathParam = url.searchParams.get("path") ?? undefined;
    const showHiddenParam = url.searchParams.get("showHidden");
    const showHidden = showHiddenParam === "1" || showHiddenParam === "true";
    const listing = await listDirectories({
      ...options,
      path: pathParam,
      showHidden,
    });
    return Response.json(listing, {
      headers: { "Cache-Control": "no-store" },
    });
  };
}
