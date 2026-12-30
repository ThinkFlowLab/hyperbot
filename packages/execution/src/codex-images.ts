import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { maxUploadBytes } from "@hyperbot/contracts";
import { imageMediaType } from "@hyperbot/persistence/artifact-media";
import { HarnessFailure } from "./harness-types.js";

export type GeneratedImage = { name: string; bytes: Buffer; mediaType: NonNullable<ReturnType<typeof imageMediaType>> };
type ImageItem = { id: string; status: string; result?: string; savedPath?: string; failure?: unknown };
const unsupported = () => new HarnessFailure("local_harness_attachment_unsupported");

// A file reference is only usable in the private Codex home for this thread.
// Construct the expected name ourselves. Never open a reply path or follow a link.
async function savedImage(cwd: string, thread: string, item: ImageItem, remaining: number) {
  if (!item.savedPath || !/^[a-zA-Z0-9_-]{1,128}$/.test(thread) || !/^[a-zA-Z0-9_-]{1,128}$/.test(item.id)) throw unsupported();
  const relative = join(".hyperbot-codex", "generated_images", thread, item.id + ".png");
  const expected = join(await realpath(cwd), relative);
  if ((item.savedPath !== expected && item.savedPath !== join(cwd, relative)) || await realpath(expected) !== expected) throw unsupported();
  const file = await open(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > remaining) throw unsupported();
    const bytes = Buffer.alloc(stat.size);
    if ((await file.read(bytes)).bytesRead !== stat.size) throw unsupported();
    return bytes;
  } finally { await file.close(); }
}

export function codexImages() {
  const items = new Map<string, ImageItem>();
  return {
    add(item: ImageItem) {
      if (item.status !== "completed" || item.failure) return;
      if (typeof item.id !== "string" || !item.id) throw unsupported();
      if (items.has(item.id)) return;
      if (items.size >= 4) throw unsupported();
      items.set(item.id, item);
    },
    get count() { return items.size; },
    async read(cwd: string, thread: string) {
      const images: GeneratedImage[] = [];
      let remaining = maxUploadBytes;
      for (const item of items.values()) {
        let bytes: Buffer;
        if (typeof item.result === "string" && item.result) {
          if (item.result.length > Math.ceil(remaining / 3) * 4) throw unsupported();
          bytes = Buffer.from(item.result, "base64");
          if (bytes.toString("base64") !== item.result) throw unsupported();
        } else {
          bytes = await savedImage(cwd, thread, item, remaining).catch(() => { throw unsupported(); });
        }
        const mediaType = imageMediaType(bytes);
        if (!mediaType || (remaining -= bytes.length) < 0) throw unsupported();
        images.push({ bytes, mediaType, name: "image-" + (images.length + 1) + "." + mediaType.slice(6) });
      }
      return images;
    },
  };
}
