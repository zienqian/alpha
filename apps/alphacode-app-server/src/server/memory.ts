/** HTTP routes for persistent Memory settings and safe local Markdown file browsing/editing. */
import { mkdir, readdir, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import type { MemoryGlobalSettingsPatch } from "../global-config";
import type { MemoryService } from "../memory/service";
import { fail, jsonBody } from "./security";

const MAX_MEMORY_FILE_BYTES = 256 * 1024;
const MAX_LIST_DEPTH = 3;
const MAX_LIST_FILES = 200;

export interface MemoryFileSummary {
  readonly relativePath: string;
  readonly name: string;
  readonly size: number;
  readonly updatedAt: string;
  readonly preview: string;
}

function normalizeRelative(value: string): string {
  return value.replace(/\\/g, "/");
}

async function resolveMemoryFilePath(memoryDir: string, rawRelPath: string): Promise<string | null> {
  const decoded = decodeURIComponent(rawRelPath).replace(/\\/g, "/").replace(/^\/+/, "");
  if (!decoded || decoded.includes("\0") || !decoded.toLowerCase().endsWith(".md")) return null;
  const segments = decoded.split("/");
  if (segments.some(part => !part || part === "." || part === ".." || part.startsWith("."))) return null;

  const rootResolved = resolve(memoryDir);
  const candidate = resolve(rootResolved, decoded);
  if (!candidate.startsWith(`${rootResolved}${sep}`)) return null;

  // Verify symlinks do not escape memoryDir when the directory/file already exists.
  try {
    const rootReal = await realpath(rootResolved);
    try {
      const targetReal = await realpath(candidate);
      if (!targetReal.startsWith(`${rootReal}${sep}`)) return null;
    } catch {
      const parentReal = await realpath(dirname(candidate)).catch(() => null);
      if (parentReal && parentReal !== rootReal && !parentReal.startsWith(`${rootReal}${sep}`)) {
        return null;
      }
    }
  } catch {
    // memoryDir may not exist yet; lexical check already enforced containment.
  }

  return candidate;
}

async function collectMemoryFiles(memoryDir: string): Promise<MemoryFileSummary[]> {
  const rootResolved = resolve(memoryDir);
  const results: MemoryFileSummary[] = [];

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (depth > MAX_LIST_DEPTH || results.length >= MAX_LIST_FILES) return;
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= MAX_LIST_FILES) break;
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const fullPath = resolve(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        try {
          const [info, rawText] = await Promise.all([
            stat(fullPath),
            readFile(fullPath, "utf8"),
          ]);
          const preview = rawText
            .split(/\r?\n/)
            .map(line => line.replace(/^#+\s*/, "").trim())
            .find(Boolean)
            ?.slice(0, 120) ?? "";
          results.push({
            relativePath: normalizeRelative(relative(rootResolved, fullPath)),
            name: basename(fullPath),
            size: info.size,
            updatedAt: info.mtime.toISOString(),
            preview,
          });
        } catch {
          // Skip unreadable files.
        }
      }
    }
  }

  await walk(rootResolved, 0);
  results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return results;
}

export function createMemoryRoutes(options: {
  readonly service: MemoryService;
  readonly onChanged?: () => void;
}) {
  return async (request: Request, url: URL): Promise<Response> => {
    const path = url.pathname;
    if (path === "/api/settings/memory") {
      if (request.method === "GET") {
        return Response.json(await options.service.getSettings());
      }
      if (request.method === "PATCH") {
        const body = await jsonBody(request);
        const patch: MemoryGlobalSettingsPatch = {};
        if (body.enabled !== undefined) {
          if (typeof body.enabled !== "boolean") return fail(400, "INVALID_CONFIG");
          patch.enabled = body.enabled;
        }
        if (body.autoExtract !== undefined) {
          if (typeof body.autoExtract !== "boolean") return fail(400, "INVALID_CONFIG");
          patch.autoExtract = body.autoExtract;
        }
        if (body.autoDream !== undefined) {
          if (typeof body.autoDream !== "boolean") return fail(400, "INVALID_CONFIG");
          patch.autoDream = body.autoDream;
        }
        if (Object.keys(patch).length === 0) return fail(400, "INVALID_CONFIG");
        const updated = await options.service.updateSettings(patch);
        options.onChanged?.();
        return Response.json(updated);
      }
      return fail(405, "METHOD_NOT_ALLOWED");
    }

    if (path === "/api/settings/memory/files") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      const settings = await options.service.getSettings();
      const files = await collectMemoryFiles(settings.memoryDir);
      return Response.json({ memoryDir: settings.memoryDir, files });
    }

    if (path.startsWith("/api/settings/memory/files/")) {
      const rawRel = path.slice("/api/settings/memory/files/".length);
      const settings = await options.service.getSettings();
      const targetPath = await resolveMemoryFilePath(settings.memoryDir, rawRel).catch(() => null);
      if (!targetPath) return fail(400, "INVALID_PATH");
      const relNormalized = normalizeRelative(relative(resolve(settings.memoryDir), targetPath));

      if (request.method === "GET") {
        try {
          const [info, content] = await Promise.all([stat(targetPath), readFile(targetPath, "utf8")]);
          return Response.json({
            relativePath: relNormalized,
            name: basename(targetPath),
            content,
            size: info.size,
            updatedAt: info.mtime.toISOString(),
          });
        } catch {
          return fail(404, "NOT_FOUND");
        }
      }

      if (request.method === "PUT") {
        const body = await jsonBody(request);
        if (typeof body.content !== "string") return fail(400, "INVALID_CONFIG");
        if (Buffer.byteLength(body.content, "utf8") > MAX_MEMORY_FILE_BYTES) {
          return fail(413, "PAYLOAD_TOO_LARGE");
        }
        await mkdir(dirname(targetPath), { recursive: true });
        await writeFile(targetPath, body.content, "utf8");
        const info = await stat(targetPath);
        options.onChanged?.();
        return Response.json({
          relativePath: relNormalized,
          name: basename(targetPath),
          content: body.content,
          size: info.size,
          updatedAt: info.mtime.toISOString(),
        });
      }

      if (request.method === "DELETE") {
        try {
          await unlink(targetPath);
          options.onChanged?.();
          return Response.json({ deleted: true, relativePath: relNormalized });
        } catch {
          return fail(404, "NOT_FOUND");
        }
      }

      return fail(405, "METHOD_NOT_ALLOWED");
    }

    return fail(404, "NOT_FOUND");
  };
}
