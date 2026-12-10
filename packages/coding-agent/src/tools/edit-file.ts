import { createTool, type ToolContext } from '@alpha/adk/core';
import { z } from 'zod';
import type { CodingContext, EditOperation } from '../contracts';
import { failure, relativePath } from '../internal';
import { applyEditOperations, formatUnifiedDiff } from './edit-matcher';
import { executeWrite, type Prepare } from './shared';

const editHunkSchema = z.strictObject({
  oldText: z.string().min(1).max(1048576),
  newText: z.string().max(1048576),
  replaceAll: z.boolean().optional(),
});

function extractOperations(args: Record<string, unknown>): EditOperation[] {
  if (Array.isArray(args.edits) && args.edits.length > 0) {
    return args.edits.map(item => {
      const entry = item as Record<string, unknown>;
      return {
        oldText: entry.oldText as string,
        newText: entry.newText as string,
        ...(entry.replaceAll === true ? { replaceAll: true } : {}),
      };
    });
  }
  if (typeof args.oldText === 'string' && typeof args.newText === 'string') {
    return [{
      oldText: args.oldText,
      newText: args.newText,
      ...(args.replaceAll === true ? { replaceAll: true } : {}),
    }];
  }
  throw failure('INVALID_EDIT', { hint: 'Provide either oldText/newText or a non-empty edits array.' });
}

export const prepareEdit: Prepare = async (context, args, signal) => {
  const snapshot = await context.hands.readFile(
    context.fileAccess === 'host' ? args.path as string : relativePath(args.path as string),
    signal,
  );
  if (!snapshot) throw failure('FILE_NOT_FOUND');
  const { observations } = context.state;
  if (!observations.has(snapshot.path)) {
    throw failure('FILE_NOT_READ', {
      path: snapshot.path,
      hint: `Read "${snapshot.path}" with read_file before editing it.`,
    });
  }
  if (observations.get(snapshot.path) !== snapshot.revision) {
    throw failure('FILE_CONFLICT', {
      path: snapshot.path,
      hint: `"${snapshot.path}" changed since it was last read. Re-read with read_file before editing.`,
    });
  }

  const operations = extractOperations(args);
  const applied = applyEditOperations(snapshot.content, operations);
  const unified = formatUnifiedDiff(snapshot.path, snapshot.content, applied.content, 2, 16384);
  const isReplaceAll = operations.some(op => op.replaceAll === true);
  const showReplacements = isReplaceAll || applied.editsApplied > 1;

  return {
    kind: 'edit',
    args: { ...args, path: snapshot.path },
    write: { path: snapshot.path, content: applied.content, expectedRevision: snapshot.revision },
    beforeContent: snapshot.content,
    ...(showReplacements ? { replacements: applied.totalReplacements } : {}),
    editsApplied: applied.editsApplied,
    matchStrategy: applied.strategy,
    preview: {
      type: 'diff',
      path: snapshot.path,
      beforeRevision: snapshot.revision,
      diff: unified.diff,
      truncated: unified.truncated,
    },
  };
};

export const editFileTool = createTool({
  name: 'edit_file',
  effect: 'write',
  description: 'Edit a previously read file. Provide either (oldText, newText, optional replaceAll) for a single edit, or edits: [{ oldText, newText, replaceAll? }] for atomic multi-hunk edits in one call. Tolerates minor CRLF, trailing-whitespace, or indentation drift when unique; rejects ambiguous or stale versions with line diagnostics.',
  input: z.strictObject({
    path: z.string().min(1).max(512),
    oldText: z.string().min(1).max(1048576).optional(),
    newText: z.string().max(1048576).optional(),
    replaceAll: z.boolean().optional(),
    edits: z.array(editHunkSchema).min(1).max(32).optional(),
  }).refine(value => {
    const hasSingle = value.oldText !== undefined || value.newText !== undefined || value.replaceAll !== undefined;
    const hasMulti = value.edits !== undefined;
    if (hasSingle && hasMulti) return false;
    if (hasMulti) return true;
    return value.oldText !== undefined && value.newText !== undefined;
  }, { message: 'Provide either (oldText and newText) or edits, not both.' }),
  execute: (_args, ctx: ToolContext<CodingContext>) => executeWrite(ctx, 'edit'),
});
