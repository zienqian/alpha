import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { extname } from "node:path";
import type { GenerateInput, LanguageModel, Message as ProviderMessage, StreamEvent, ToolContentPart, UserContentPart } from "@alpha/provider";
import { orderAttachmentsByInlineRefs, parseAttachmentInput, replaceInlineAttachmentRefs } from "../input";
import { detectImageMagic, isLikelyUtf8Text, isVisionImage, type UploadStore } from "../uploads";

const maxInlineTextBytes = 32 * 1024;
const maxTotalInlineTextBytes = 64 * 1024;
const maxInlineImageBytes = 10 * 1024 * 1024;
const maxInlineImagesPerRequest = 6;

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function codeFenceFor(content: string): string {
  let maxRun = 2;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(maxRun + 1);
}

function fenceLang(name: string): string {
  const ext = extname(name).toLowerCase().slice(1);
  return /^[a-z0-9+-]{1,16}$/.test(ext) ? ext : "";
}

export interface HydrateAttachmentsOptions {
  readonly uploads?: UploadStore;
  readonly scopeId: string;
  readonly includeImages?: boolean;
  readonly imageFallbackNote?: boolean;
}

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

interface ToolImageRef {
  readonly kind: "alpha.tool-image";
  readonly source: "path" | "upload";
  readonly path?: string;
  readonly uploadId?: string;
  readonly mediaType?: string;
  readonly size?: number;
  readonly sha256?: string;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractToolImageRefs(content: string): ToolImageRef[] {
  if (!content.includes("alpha.tool-image") || !content.trimStart().startsWith("{")) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (!isObjectRecord(parsed) || parsed.ok !== true || !isObjectRecord(parsed.data)) return [];
  const data = parsed.data;
  const candidates: unknown[] = [];
  if (isObjectRecord(data.image)) candidates.push(data.image);
  if (Array.isArray(data.images)) candidates.push(...data.images);
  const refs: ToolImageRef[] = [];
  for (const item of candidates) {
    if (!isObjectRecord(item) || item.kind !== "alpha.tool-image") continue;
    if (item.source === "upload" && typeof item.uploadId === "string" && item.uploadId) {
      refs.push({
        kind: "alpha.tool-image",
        source: "upload",
        uploadId: item.uploadId,
        ...(typeof item.path === "string" ? { path: item.path } : {}),
        ...(typeof item.mediaType === "string" ? { mediaType: item.mediaType } : {}),
        ...(typeof item.size === "number" ? { size: item.size } : {}),
        ...(typeof item.sha256 === "string" ? { sha256: item.sha256 } : {}),
      });
    } else if (item.source === "path" && typeof item.path === "string" && item.path && typeof item.sha256 === "string" && item.sha256) {
      refs.push({
        kind: "alpha.tool-image",
        source: "path",
        path: item.path,
        sha256: item.sha256,
        ...(typeof item.mediaType === "string" ? { mediaType: item.mediaType } : {}),
        ...(typeof item.size === "number" ? { size: item.size } : {}),
      });
    }
  }
  return refs;
}

async function readVerifiedLocalImage(path: string, expectedSha256: string): Promise<{ mediaType: string; bytes: Uint8Array } | undefined> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch {
    return undefined;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > maxInlineImageBytes) return undefined;
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const bytes = buffer.subarray(0, offset);
    const mediaType = detectImageMagic(bytes);
    if (!mediaType) return undefined;
    if (sha256Hex(bytes) !== expectedSha256) return undefined;
    return { mediaType, bytes };
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

export async function hydrateModelInput(
  input: GenerateInput,
  options: HydrateAttachmentsOptions,
): Promise<{ input: GenerateInput; hasImages: boolean }> {
  const includeImages = options.includeImages ?? true;
  let remainingImages = includeImages ? maxInlineImagesPerRequest : 0;
  let hasImages = false;

  // Walk from newest to oldest so the most recent screenshots get priority within the image budget.
  const hydrated: ProviderMessage[] = new Array(input.messages.length);
  for (let i = input.messages.length - 1; i >= 0; i--) {
    const message = input.messages[i];
    if (!message || typeof message.content !== "string") {
      if (message) hydrated[i] = message;
      continue;
    }
    if (message.role === "tool") {
      const refs = extractToolImageRefs(message.content);
      if (refs.length === 0) {
        hydrated[i] = message;
        continue;
      }
      const imageParts: ToolContentPart[] = [];
      const fallbackNotes: string[] = [];
      for (const ref of refs) {
        if (!includeImages) {
          fallbackNotes.push(options.imageFallbackNote
            ? "Image omitted because the model endpoint rejected image input."
            : "Image omitted because inline images are disabled.");
          continue;
        }
        if (remainingImages <= 0) {
          fallbackNotes.push("Image omitted due to per-request image limit; re-read if visual inspection is still needed.");
          continue;
        }
        if (ref.source === "upload" && ref.uploadId && options.uploads) {
          const stored = await options.uploads.readBytes(options.scopeId, ref.uploadId);
          if (stored && stored.bytes.byteLength <= maxInlineImageBytes && isVisionImage(stored.upload.mediaType, stored.bytes)) {
            remainingImages--;
            hasImages = true;
            imageParts.push({
              type: "image",
              mediaType: stored.upload.mediaType,
              data: Buffer.from(stored.bytes).toString("base64"),
            });
          }
        } else if (ref.source === "path" && ref.path && ref.sha256) {
          const loaded = await readVerifiedLocalImage(ref.path, ref.sha256);
          if (loaded) {
            remainingImages--;
            hasImages = true;
            imageParts.push({
              type: "image",
              mediaType: loaded.mediaType,
              data: Buffer.from(loaded.bytes).toString("base64"),
            });
          }
        }
      }
      if (imageParts.length > 0) {
        hydrated[i] = {
          role: "tool",
          toolCallId: message.toolCallId,
          content: [{ type: "text", text: message.content }, ...imageParts],
        };
      } else if (fallbackNotes.length > 0 && options.imageFallbackNote) {
        hydrated[i] = {
          role: "tool",
          toolCallId: message.toolCallId,
          content: `${message.content}\n[${fallbackNotes[0]}]`,
        };
      } else {
        hydrated[i] = message;
      }
      continue;
    }
    if (message.role !== "user") {
      hydrated[i] = message;
      continue;
    }
    const envelope = parseAttachmentInput(message.content);
    if (!envelope) {
      hydrated[i] = message;
      continue;
    }

    const orderedAttachments = orderAttachmentsByInlineRefs(envelope.attachments, envelope.text);
    const loadedEntries = await Promise.all(orderedAttachments.map(async item => {
      const stored = options.uploads ? await options.uploads.readBytes(options.scopeId, item.id) : undefined;
      const vision = stored
        ? isVisionImage(stored.upload.mediaType, stored.bytes)
        : /^image\/(?:png|jpeg|gif|webp)$/i.test(item.mediaType.split(";")[0]?.trim() ?? "");
      return { item, stored, vision };
    }));

    const imageNumberById = new Map<string, number>();
    const attachmentNameById = new Map<string, string>();
    let imageCounter = 0;
    for (const entry of loadedEntries) {
      attachmentNameById.set(entry.item.id, entry.stored?.upload.name ?? entry.item.name);
      if (entry.vision) {
        imageCounter += 1;
        imageNumberById.set(entry.item.id, imageCounter);
      }
    }

    const resolvedText = replaceInlineAttachmentRefs(envelope.text, (id, alt) => {
      const name = attachmentNameById.get(id) ?? (alt.trim() || "image");
      const imageNumber = imageNumberById.get(id);
      if (imageNumber !== undefined) return `[Image #${imageNumber}: ${name}]`;
      if (attachmentNameById.has(id)) return `[File: ${name}]`;
      return undefined;
    });

    const lines: string[] = [];
    if (resolvedText.trim()) {
      lines.push(resolvedText);
    }
    lines.push("[Attached Files]");
    const imageParts: UserContentPart[] = [];
    let inlineTextBudget = maxTotalInlineTextBytes;

    for (const { item, stored, vision } of loadedEntries) {
      const imageNumber = imageNumberById.get(item.id);
      const imagePrefix = imageNumber !== undefined ? `[Image #${imageNumber}] ` : "";
      if (!stored) {
        lines.push(`- ${imagePrefix}${item.name} (${item.mediaType}, ${formatBytes(item.size)}) — file unavailable on disk.`);
        continue;
      }
      const { upload, bytes } = stored;
      if (vision && includeImages && remainingImages > 0 && bytes.byteLength <= maxInlineImageBytes) {
        remainingImages--;
        hasImages = true;
        imageParts.push({
          type: "image",
          mediaType: upload.mediaType,
          data: Buffer.from(bytes).toString("base64"),
        });
        lines.push(`- ${imagePrefix}${upload.name} (${upload.mediaType}, ${formatBytes(upload.size)}, local path: ${upload.path}) — image ${imageNumber !== undefined ? `#${imageNumber} ` : ""}attached inline below.`);
        continue;
      }
      if (vision) {
        const reason = options.imageFallbackNote
          ? "model endpoint rejected image input; inspect via local path if needed"
          : bytes.byteLength > maxInlineImageBytes
            ? "image exceeds inline size limit; inspect via local path"
            : "image omitted due to per-request image limit; inspect via local path";
        lines.push(`- ${imagePrefix}${upload.name} (${upload.mediaType}, ${formatBytes(upload.size)}, local path: ${upload.path}) — ${reason}.`);
        continue;
      }

      if (bytes.byteLength <= maxInlineTextBytes && bytes.byteLength <= inlineTextBudget && isLikelyUtf8Text(bytes)) {
        inlineTextBudget -= bytes.byteLength;
        const textContent = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        const fence = codeFenceFor(textContent);
        const lang = fenceLang(upload.name);
        lines.push(`- ${upload.name} (${upload.mediaType}, ${formatBytes(upload.size)}, local path: ${upload.path}):`);
        lines.push(`${fence}${lang}`);
        lines.push(textContent);
        lines.push(fence);
        continue;
      }

      const inspectHint = "use read_file (for text files) or run_command to inspect this file at the local path";
      lines.push(`- ${upload.name} (${upload.mediaType}, ${formatBytes(upload.size)}, local path: ${upload.path}) — ${inspectHint}.`);
    }

    const textBlock = lines.join("\n");
    if (imageParts.length > 0) {
      hydrated[i] = {
        role: "user",
        content: [{ type: "text", text: textBlock }, ...imageParts],
      };
    } else {
      hydrated[i] = {
        role: "user",
        content: textBlock,
      };
    }
  }

  return { input: { ...input, messages: hydrated }, hasImages };
}

function isVisionRejectedError(error: unknown): boolean {
  const err = error as { code?: string; status?: number } | undefined;
  return err?.code === "REQUEST_FAILED" && (err.status === 400 || err.status === 415 || err.status === 422);
}

export function wrapModelWithAttachments(
  model: LanguageModel,
  options: {
    readonly uploads?: UploadStore;
    readonly scopeId: string;
    readonly onStreamStart?: () => void;
  },
): LanguageModel {
  return {
    provider: model.provider,
    modelId: model.modelId,
    metadata: model.metadata,
    async generate(input) {
      const prepared = await hydrateModelInput(input, {
        uploads: options.uploads,
        scopeId: options.scopeId,
        includeImages: true,
      });
      try {
        return await model.generate(prepared.input);
      } catch (error) {
        if (!prepared.hasImages || !isVisionRejectedError(error)) throw error;
        const fallback = await hydrateModelInput(input, {
          uploads: options.uploads,
          scopeId: options.scopeId,
          includeImages: false,
          imageFallbackNote: true,
        });
        return model.generate(fallback.input);
      }
    },
    async *stream(input): AsyncIterable<StreamEvent> {
      options.onStreamStart?.();
      const prepared = await hydrateModelInput(input, {
        uploads: options.uploads,
        scopeId: options.scopeId,
        includeImages: true,
      });
      let emitted = false;
      try {
        for await (const event of model.stream(prepared.input)) {
          emitted = true;
          yield event;
        }
      } catch (error) {
        if (emitted || !prepared.hasImages || !isVisionRejectedError(error)) throw error;
        const fallback = await hydrateModelInput(input, {
          uploads: options.uploads,
          scopeId: options.scopeId,
          includeImages: false,
          imageFallbackNote: true,
        });
        for await (const event of model.stream(fallback.input)) {
          yield event;
        }
      }
    },
  };
}
