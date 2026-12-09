import { createTool, type ToolContext } from '@alpha/adk/core';
import { z } from 'zod';
import type { CodingContext } from '../contracts';
import { resolveCodingPath } from '../hands';
import { readResult, type Prepare } from './shared';

export const prepareSearch: Prepare = async (context, args) => {
  const rawPath = (args.path ?? '.') as string;
  return { kind: 'search', args, preview: { type: 'path', path: await resolveCodingPath(context, rawPath, false, rawPath === '.') } };
};
export const searchTool = createTool({
  name: 'search', effect: 'read',
  description: 'Search literal text or regex (regex: true) in a directory or single file (default working directory), respecting ignore files. Supports filesOnly and contextLines. Does not replace read_file before editing. Requires ripgrep.',
  input: z.strictObject({
    path: z.string().min(1).max(512).optional(),
    query: z.string().min(1).max(4096),
    glob: z.string().max(1024).optional(),
    limit: z.int().positive().max(1000).optional(),
    regex: z.boolean().optional(),
    contextLines: z.int().min(0).max(10).optional(),
    filesOnly: z.boolean().optional(),
  }),
  execute: (args, ctx: ToolContext<CodingContext>) => readResult(ctx, () => ctx.app.hands.searchFiles(args, ctx.signal), 'compact'),
});
