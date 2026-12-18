import { createTool, type ToolContext } from '@alpha/adk/core';
import { z } from 'zod';
import type { CodingContext } from '../contracts';
import { resolveCodingPath } from '../hands';
import { readResult, type Prepare } from './shared';

export const prepareSearch: Prepare = async (context, args) => {
  const rawPath = (args.path ?? '.') as string;
  const allowDir = rawPath === '.' || args.query === undefined;
  return { kind: 'search', args, preview: { type: 'path', path: await resolveCodingPath(context, rawPath, false, allowDir) } };
};
export const searchTool = createTool({
  name: 'search', effect: 'read',
  description: 'Search literal text or regex (regex: true) when query is provided, OR list files under path/glob when query is omitted. Respects ignore files. Supports filesOnly and contextLines. Does not replace read_file before editing. Requires ripgrep.',
  input: z.strictObject({
    path: z.string().min(1).max(512).optional(),
    query: z.string().min(1).max(4096).optional(),
    glob: z.string().max(1024).optional(),
    limit: z.int().positive().max(1000).optional(),
    regex: z.boolean().optional(),
    contextLines: z.int().min(0).max(100).optional(),
    filesOnly: z.boolean().optional(),
  }),
  execute: (args, ctx: ToolContext<CodingContext>) => readResult(
    ctx,
    () => args.query === undefined
      ? ctx.app.hands.listFiles({
          ...(args.path !== undefined ? { path: args.path } : {}),
          ...(args.glob !== undefined ? { glob: args.glob } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        }, ctx.signal)
      : ctx.app.hands.searchFiles({
          ...args,
          ...(args.contextLines !== undefined ? { contextLines: Math.min(10, args.contextLines) } : {}),
          query: args.query,
        }, ctx.signal),
    'compact',
  ),
});
