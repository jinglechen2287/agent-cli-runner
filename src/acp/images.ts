/** Local images as parts of an ACP prompt. */
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { errorMessage } from "../internal.js";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".bmp": "image/bmp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

/** A local image as an ACP prompt block. `fail` makes the provider's error
 * for an image it can't take, with a code: `unsupported_image`,
 * `image_too_large` or `image_not_found`. */
export async function imageBlock(
  path: string,
  fail: (message: string, code: string) => Error,
): Promise<Record<string, unknown>> {
  const mimeType = IMAGE_TYPES[extname(path).toLowerCase()];
  if (!mimeType) throw fail(`Images must be bmp, jpeg, png or webp, not ${path}`, "unsupported_image");
  const unread = (error: unknown): never => {
    throw fail(`Could not read image ${path}: ${errorMessage(error)}`, "image_not_found");
  };
  const info = await stat(path).catch(unread);
  if (!info.isFile()) throw fail(`Image ${path} is not a file`, "unsupported_image");
  if (info.size > MAX_IMAGE_BYTES) throw fail(`Image ${path} is larger than 10 MiB`, "image_too_large");
  return { type: "image", mimeType, data: (await readFile(path).catch(unread)).toString("base64") };
}
