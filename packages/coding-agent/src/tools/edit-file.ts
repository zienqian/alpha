import { createTool, type ToolContext } from '@alpha/adk/core';
import { z } from 'zod';
import type { CodingContext } from '../contracts';
import { byteLength, clip, failure, relativePath } from '../internal';
import { executeWrite, type Prepare } from './shared';

export const prepareEdit: Prepare = async (context, args, signal) => {
  const snapshot = await context.hands.readFile(context.fileAccess === 'host' ? args.path as string : relativePath(args.path as string), signal);
  if (!snapshot) throw failure('FILE_NOT_FOUND');
  const { observations } = context.state;
  if (!observations.has(snapshot.path)) throw failure('FILE_NOT_READ');
  if (observations.get(snapshot.path) !== snapshot.revision) throw failure('FILE_CONFLICT');
  const rawOld = args.oldText as string, rawNew = args.newText as string, replaceAll = args.replaceAll === true;
  let old = rawOld, next = rawNew;
  let index = snapshot.content.indexOf(old);
  // On Windows/CRLF checkouts, models commonly supply LF line endings in oldText/newText.
  // Match via CRLF fallback and preserve the file's CRLF line endings instead of failing with TEXT_NOT_FOUND.
  if (index < 0 && snapshot.content.includes('\r\n') && !rawOld.includes('\r\n') && rawOld.includes('\n')) {
    const crlfOld = rawOld.replaceAll('\n', '\r\n');
    const crlfIndex = snapshot.content.indexOf(crlfOld);
    if (crlfIndex >= 0) {
      old = crlfOld;
      next = rawNew.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n');
      index = crlfIndex;
    }
  }
  if (index < 0) throw failure('TEXT_NOT_FOUND');
  let content: string;
  let replacements = 1;
  if (replaceAll) {
    const parts = snapshot.content.split(old);
    replacements = parts.length - 1;
    content = parts.join(next);
  } else {
    if (snapshot.content.indexOf(old, index + 1) >= 0) throw failure('TEXT_NOT_UNIQUE');
    content = snapshot.content.slice(0, index) + next + snapshot.content.slice(index + old.length);
  }
  const diffHeader = replaceAll && replacements > 1 ? ` (${replacements} occurrences)` : '';
  const diff = `--- ${snapshot.path}${diffHeader}\n${old}\n+++ ${snapshot.path}\n${next}`;
  return { kind: 'edit', args: { ...args, path: snapshot.path }, write: { path: snapshot.path, content, expectedRevision: snapshot.revision },
    beforeContent: snapshot.content,
    ...(replaceAll ? { replacements } : {}),
    preview: { type: 'diff', path: snapshot.path, beforeRevision: snapshot.revision, diff: clip(diff, 16384), truncated: byteLength(diff) > 16384 } };
};
export const editFileTool = createTool({
  name: 'edit_file', effect: 'write',
  description: 'Replace exact oldText in a previously read file. Requires unique match by default, or set replaceAll: true to replace every occurrence. Rejects stale versions.',
  input: z.strictObject({
    path: z.string().min(1).max(512),
    oldText: z.string().min(1).max(1048576),
    newText: z.string().max(1048576),
    replaceAll: z.boolean().optional(),
  }),
  execute: (_args, ctx: ToolContext<CodingContext>) => executeWrite(ctx, 'edit'),
});
