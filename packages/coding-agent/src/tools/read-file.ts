import { resolve } from 'node:path';
import { createTool, type ToolContext } from '@alpha/adk/core';
import { maxContextReadBytes } from '@alpha/artifact';
import { z } from 'zod';
import type { CodingContext } from '../contracts';
import { resolveCodingPath } from '../hands';
import { checkSignal, codeOf, encode, failure, relativePath } from '../internal';
import type { SkillMetadata } from '../skills/contracts';
import { readSkill } from '../skills/read';
import { readResult, recordObservation, rejected, result, type Prepare } from './shared';

function findMatchingSkill(context: CodingContext, rawPath: string): SkillMetadata | undefined {
  if (!context.skills.length) return undefined;
  const normalize = (value: string) => {
    const resolved = resolve(context.cwd, value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const target = normalize(rawPath);
  return context.skills.find(skill => skill.filePath && normalize(skill.filePath) === target);
}

export const prepareRead: Prepare = async (context, args) => {
  const rawPath = args.path as string;
  if (rawPath.startsWith('context://')) {
    return { kind: 'read', args, preview: { type: 'custom', description: 'Read a session context reference' } };
  }
  const matchedSkill = findMatchingSkill(context, rawPath);
  if (matchedSkill) {
    return { kind: 'read', args, preview: { type: 'path', path: matchedSkill.filePath } };
  }
  return {
    kind: 'read',
    args,
    preview: {
      type: 'path',
      path: context.fileAccess === 'host'
        ? await resolveCodingPath(context, rawPath, false, false)
        : relativePath(rawPath),
    },
  };
};
export const readFileTool = createTool({
  name: 'read_file', effect: 'read',
  description: 'Read exact UTF-8 lines from a file or skill SKILL.md path (1-based startLine/lineCount, required before edit_file), inspect a local PNG/JPEG/GIF/WebP image file (e.g. screenshots), or read a saved context:// artifact/message reference using byte offset/maxBytes. Automatically bounds slices to budget.',
  input: z.strictObject({
    path: z.string().min(1).max(4096),
    startLine: z.int().positive().optional(),
    lineCount: z.int().positive().max(10000).optional(),
    offset: z.int().nonnegative().optional(),
    maxBytes: z.int().min(4).max(maxContextReadBytes).optional(),
  }),
  async execute(args, ctx: ToolContext<CodingContext>) {
    if (args.path.startsWith('context://')) {
      checkSignal(ctx.signal);
      if (!ctx.app.readContext) return rejected(ctx, 'CONTEXT_UNAVAILABLE');
      try {
        const data = await ctx.app.readContext({
          reference: args.path,
          ...(args.offset !== undefined ? { offset: args.offset } : {}),
          ...(args.maxBytes !== undefined ? { maxBytes: args.maxBytes } : {}),
        });
        checkSignal(ctx.signal);
        return result(ctx, { ok: true, data: { ...data } });
      } catch (cause) {
        checkSignal(ctx.signal);
        return rejected(ctx, codeOf(cause, 'CONTEXT_READ_FAILED'));
      }
    }
    return readResult(ctx, async () => {
      const matchedSkill = ctx.app.fileAccess !== 'host' ? findMatchingSkill(ctx.app, args.path) : undefined;
      let snapshot: { readonly path: string; readonly revision: string; readonly content: string } | undefined;
      if (matchedSkill) {
        const loadedSkill = await readSkill(matchedSkill, { signal: ctx.signal });
        snapshot = { path: loadedSkill.filePath, revision: loadedSkill.revision, content: loadedSkill.content };
      } else {
        try {
          snapshot = await ctx.app.hands.readFile(args.path, ctx.signal);
        } catch (cause) {
          const code = (cause as { code?: unknown })?.code;
          if ((code === 'BINARY_FILE' || code === 'FILE_TOO_LARGE') && ctx.app.hands.readImage) {
            const image = await ctx.app.hands.readImage(args.path, ctx.signal);
            if (image) {
              return {
                kind: 'image',
                path: image.path,
                mediaType: image.mediaType,
                size: image.size,
                revision: image.revision,
                image: {
                  kind: 'alpha.tool-image',
                  source: 'path',
                  path: image.absolutePath,
                  mediaType: image.mediaType,
                  size: image.size,
                  sha256: image.revision,
                },
              };
            }
          }
          throw cause;
        }
      }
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
    });
  },
});
