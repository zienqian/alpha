import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath, open, rename, link, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import type { FileAccess, FileSnapshot, FileWrite, FileWriteOutcome, ImageFileSnapshot, VisionImageMediaType } from './contracts';
import { checkSignal, codeOf, failure, relativePath } from './internal';

const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024;
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

export function detectImageMagic(bytes: Uint8Array): VisionImageMediaType | undefined {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return 'image/gif';
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  return undefined;
}
const errorCode = (cause: unknown) => (cause as { code?: string })?.code;
const canonical = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
const inside = (root: string, path: string) => { const rel = relative(root, path); return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel); };

export async function canonicalCwd(cwd: string): Promise<string> {
  const root = await realpath(cwd);
  if (!(await lstat(root)).isDirectory()) throw failure('CWD_NOT_DIRECTORY');
  return root;
}

export async function resolvePath(root: string, path: string, missingLeaf = false, directory = false, access: FileAccess = 'workspace'): Promise<string> {
  if (access === 'host') {
    if (!path || path.includes('\0')) throw failure('INVALID_PATH');
    const target = resolve(root, path);
    try {
      const resolved = await realpath(target);
      if (directory && !(await lstat(resolved)).isDirectory()) throw failure('PARENT_NOT_DIRECTORY');
      return resolved;
    } catch (cause) {
      if (errorCode(cause) !== 'ENOENT') throw cause;
      if (missingLeaf) {
        // Resolve the parent so creation through a directory link targets that directory.
        try { return join(await realpath(dirname(target)), basename(target)); }
        catch (parentCause) { if (errorCode(parentCause) !== 'ENOENT') throw parentCause; }
      }
      throw failure('FILE_NOT_FOUND');
    }
  }
  const rel = relativePath(path, directory);
  if (canonical(await realpath(root)) !== canonical(root)) throw failure('CWD_MOVED');
  if (rel === '.') return root;
  let target = root;
  const segments = rel.split('/');
  for (let i = 0; i < segments.length; i++) {
    target = join(target, segments[i]);
    try {
      const stat = await lstat(target);
      if (stat.isSymbolicLink()) throw failure('LINK_NOT_ALLOWED');
      const resolved = await realpath(target);
      if (!inside(root, resolved)) throw failure('PATH_OUTSIDE_CWD');
      target = resolved;
      if ((i < segments.length - 1 || directory) && !stat.isDirectory()) throw failure('PARENT_NOT_DIRECTORY');
    } catch (cause) {
      if (errorCode(cause) === 'ENOENT' && missingLeaf && i === segments.length - 1) return target;
      if (errorCode(cause) === 'ENOENT') throw failure('FILE_NOT_FOUND');
      throw cause;
    }
  }
  return target;
}
export async function readFile(root: string, path: string, signal?: AbortSignal, maxFile = 1048576, access: FileAccess = 'workspace'): Promise<FileSnapshot | undefined> {
  checkSignal(signal);
  let target: string;
  try { target = await resolvePath(root, path, true, false, access); }
  catch (cause) { if (errorCode(cause) === 'FILE_NOT_FOUND') return undefined; throw cause; }
  let file;
  try { file = await open(target, 'r'); } catch (cause) { if (errorCode(cause) === 'ENOENT') return undefined; throw cause; }
  try {
    if (!(await file.stat()).isFile()) throw failure('NOT_A_FILE');
    const data = Buffer.alloc(maxFile + 1); let length = 0;
    while (length < data.length) { checkSignal(signal); const { bytesRead } = await file.read(data, length, data.length - length, null); if (!bytesRead) break; length += bytesRead; }
    if (length > maxFile) throw failure('FILE_TOO_LARGE');
    const bytes = data.subarray(0, length);
    if (bytes.includes(0)) throw failure('BINARY_FILE');
    let content: string;
    try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw failure('INVALID_UTF8'); }
    const filePath = access === 'host' ? target : relative(root, target);
    return { path: process.platform === 'win32' ? filePath.replaceAll('\\', '/') : filePath, content, revision: hash(bytes) };
  } finally { await file.close(); }
}

export async function readImageFile(root: string, path: string, signal?: AbortSignal, maxFile = MAX_IMAGE_FILE_BYTES, access: FileAccess = 'workspace'): Promise<ImageFileSnapshot | undefined> {
  checkSignal(signal);
  let target: string;
  try { target = await resolvePath(root, path, false, false, access); }
  catch (cause) { if (errorCode(cause) === 'FILE_NOT_FOUND') return undefined; throw cause; }
  let file;
  try { file = await open(target, 'r'); } catch (cause) { if (errorCode(cause) === 'ENOENT') return undefined; throw cause; }
  try {
    if (!(await file.stat()).isFile()) throw failure('NOT_A_FILE');
    const data = Buffer.alloc(maxFile + 1); let length = 0;
    while (length < data.length) { checkSignal(signal); const { bytesRead } = await file.read(data, length, data.length - length, null); if (!bytesRead) break; length += bytesRead; }
    if (length > maxFile) throw failure('FILE_TOO_LARGE');
    const bytes = data.subarray(0, length);
    const mediaType = detectImageMagic(bytes);
    if (!mediaType) return undefined;
    const filePath = access === 'host' ? target : relative(root, target);
    return {
      path: process.platform === 'win32' ? filePath.replaceAll('\\', '/') : filePath,
      absolutePath: target,
      mediaType,
      size: length,
      revision: hash(bytes),
    };
  } finally { await file.close(); }
}

export async function writeFile(root: string, input: FileWrite, signal?: AbortSignal, maxFile = 1048576, access: FileAccess = 'workspace'): Promise<FileWriteOutcome> {
  let temp: string | undefined, effectStarted = false;
  try {
    checkSignal(signal);
    const bytes = Buffer.from(input.content, 'utf8');
    if (bytes.length > maxFile) return { status: 'rejected', code: 'FILE_TOO_LARGE' };
    if (bytes.toString('utf8') !== input.content || bytes.includes(0)) return { status: 'rejected', code: 'INVALID_UTF8' };
    const target = await resolvePath(root, input.path, true, false, access), snapshot = await readFile(root, input.path, signal, maxFile, access);
    if (input.expectedRevision === null ? snapshot !== undefined : snapshot?.revision !== input.expectedRevision) return { status: 'rejected', code: input.expectedRevision === null ? 'FILE_EXISTS' : snapshot ? 'FILE_CONFLICT' : 'FILE_NOT_FOUND' };
    await resolvePath(root, input.path, true, false, access); checkSignal(signal);
    temp = join(dirname(target), `.alpha-${randomUUID()}.tmp`);
    const handle = await open(temp, 'wx', snapshot ? (await lstat(target)).mode : 0o666);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    // A cooperative external editor may have changed the file while the temp was written.
    const current = await readFile(root, input.path, signal, maxFile, access);
    if ((current?.revision ?? null) !== input.expectedRevision) return { status: 'rejected', code: 'FILE_CONFLICT' };
    await resolvePath(root, input.path, true, false, access); checkSignal(signal);
    effectStarted = true;
    if (input.expectedRevision === null) await link(temp, target); else await rename(temp, target);
    return { status: 'applied', revision: hash(bytes) };
  } catch (cause) {
    if (errorCode(cause) === 'EEXIST') return { status: 'rejected', code: 'FILE_EXISTS' };
    return { status: effectStarted ? 'unknown' : 'rejected', code: codeOf(cause, effectStarted ? 'WRITE_OUTCOME_UNKNOWN' : 'WRITE_REJECTED') };
  } finally { if (temp) await unlink(temp).catch(() => { /* Successful rename already removed the temp. */ }); }
}
