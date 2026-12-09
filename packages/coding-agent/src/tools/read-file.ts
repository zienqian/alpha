import { createTool, type ToolContext } from '@alpha/adk/core';
import { z } from 'zod';
import type { CodingContext } from '../contracts';
import { resolveCodingPath } from '../hands';
import { encode, failure, relativePath } from '../internal';
import { readResult, recordObservation, type Prepare } from './shared';

export const prepareRead: Prepare = async (context, args) => ({ kind: 'read', args,
  preview: { type: 'path', path: context.fileAccess === 'host'
    ? await resolveCodingPath(context, args.path as string, false, false) : relativePath(args.path as string) } });
export const readFileTool = createTool({
  name: 'read_file', effect: 'read',
  description: 'Read exact UTF-8 lines. Lines are 1-based. Required before edit_file. Automatically bounds multi-line slices to budget with nextStartLine; RESULT_TOO_LARGE only when a single line exceeds budget.',
  input: z.strictObject({ path: z.string().min(1).max(512), startLine: z.int().positive().optional(), lineCount: z.int().positive().max(10000).optional() }),
  execute: (args, ctx: ToolContext<CodingContext>) => readResult(ctx, async () => {
    const snapshot = await ctx.app.hands.readFile(args.path, ctx.signal);
    if (!snapshot) throw failure('FILE_NOT_FOUND');
    const lines = snapshot.content.split('\n'), start = args.startLine ?? 1, count = args.lineCount ?? 200;
    const maxEnd = Math.min(lines.length, start - 1 + count);
    const buildPayload = (endLine: number) => {
      const content = lines.slice(start - 1, endLine).join('\n') + (endLine < lines.length && start <= lines.length ? '\n' : '');
      const hasMore = endLine < lines.length;
      return {
        path: snapshot.path,
        revision: snapshot.revision,
        startLine: start,
        endLine: Math.max(start - 1, endLine),
        totalLines: lines.length,
        content,
        truncated: start > 1 || hasMore,
        ...(hasMore ? { nextStartLine: endLine + 1 } : {}),
      };
    };
    let data = buildPayload(maxEnd);
    try {
      // An undeliverable read cannot authorize a later edit.
      encode({ ok: true, data }, ctx.app.state.budget);
    } catch (cause) {
      if ((cause as { code?: unknown })?.code !== 'RESULT_TOO_LARGE' || maxEnd <= start) throw cause;
      let low = start, high = maxEnd - 1, best = 0;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const candidate = buildPayload(mid);
        try {
          encode({ ok: true, data: candidate }, ctx.app.state.budget);
          best = mid;
          low = mid + 1;
        } catch {
          high = mid - 1;
        }
      }
      if (best < start) throw cause;
      data = buildPayload(best);
      encode({ ok: true, data }, ctx.app.state.budget);
    }
    recordObservation(ctx.app.state.observations, snapshot.path, snapshot.revision);
    return data;
  }),
});
