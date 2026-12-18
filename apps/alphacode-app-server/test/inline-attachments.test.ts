import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeAttachmentInput,
  orderAttachmentsByInlineRefs,
  stripInlineAttachmentRefsForTitle,
} from "../src/input";
import { hydrateModelInput } from "../src/runtime/attachments";
import { createUploadStore } from "../src/uploads";

const pngA = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);
const pngB = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

describe("inline image attachment ordering", () => {
  test("orders attachments by inline reference appearance and strips refs for title seed", () => {
    const items = [
      { id: "11111111-1111-1111-1111-111111111111", name: "image.png" },
      { id: "22222222-2222-2222-2222-222222222222", name: "image.png" },
      { id: "33333333-3333-3333-3333-333333333333", name: "notes.md" },
    ];
    const text = "先看 ![image.png](attachment:22222222-2222-2222-2222-222222222222) 再看 ![image.png](attachment:11111111-1111-1111-1111-111111111111)";
    const ordered = orderAttachmentsByInlineRefs(items, text);
    expect(ordered.map(item => item.id)).toEqual([
      "22222222-2222-2222-2222-222222222222",
      "11111111-1111-1111-1111-111111111111",
      "33333333-3333-3333-3333-333333333333",
    ]);
    expect(stripInlineAttachmentRefsForTitle(text)).toBe("先看 image.png 再看 image.png");
    expect(stripInlineAttachmentRefsForTitle("![image.png](attachment:22222222-2222-2222-2222-222222222222)")).toBe("");
  });

  test("hydrateModelInput maps inline image refs to numbered [Image #N] labels and preserves exact image part order", async () => {
    const dir = await mkdtemp(join(tmpdir(), "alphacode-inline-att-"));
    try {
      const uploads = createUploadStore(dir);
      const savedA = await uploads.save("scope-1", { name: "image.png", mediaType: "image/png", bytes: pngA });
      const savedB = await uploads.save("scope-1", { name: "image.png", mediaType: "image/png", bytes: pngB });

      const text = `先看 ![image.png](attachment:${savedB.id}) 再对比 ![image.png](attachment:${savedA.id})`;
      const encoded = encodeAttachmentInput(text, [
        { id: savedA.id, name: savedA.name, mediaType: savedA.mediaType, size: savedA.size, sha256: savedA.sha256 },
        { id: savedB.id, name: savedB.name, mediaType: savedB.mediaType, size: savedB.size, sha256: savedB.sha256 },
      ]);

      const { input, hasImages } = await hydrateModelInput(
        { messages: [{ role: "user", content: encoded }] },
        { uploads, scopeId: "scope-1", includeImages: true },
      );

      expect(hasImages).toBe(true);
      const user = input.messages[0];
      expect(user?.role).toBe("user");
      expect(Array.isArray(user?.content)).toBe(true);
      const parts = user?.content as Array<{ type: string; text?: string; data?: string }>;
      expect(parts).toHaveLength(3);
      expect(parts[0]?.type).toBe("text");
      expect(parts[0]?.text).toContain("先看 [Image #1: image.png] 再对比 [Image #2: image.png]");
      expect(parts[0]?.text).toContain("[Image #1] image.png");
      expect(parts[0]?.text).toContain("[Image #2] image.png");
      // Image parts match inline order: savedB first (#1), savedA second (#2).
      expect(parts[1]?.type).toBe("image");
      expect(parts[1]?.data).toBe(pngB.toString("base64"));
      expect(parts[2]?.type).toBe("image");
      expect(parts[2]?.data).toBe(pngA.toString("base64"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
