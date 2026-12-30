/** Paths as the install classifiers compare them, whichever platform wrote them. */
import { realpath } from "node:fs/promises";

/** `path` with forward slashes, and none at its end. */
export const slashed = (path: string): string => path.replaceAll("\\", "/").replace(/\/+$/, "");

/** Where `path` leads once links are followed, or `path` itself when it leads
 * nowhere. On macOS a home under /var is really /private/var. */
export const followed = (path: string): Promise<string> => realpath(path).catch(() => path);

/** What follows `folder` in the real path `real`, with forward slashes, or
 * undefined when `real` is not in it. `folder` may lead there through links. */
export async function pathWithin(real: string, folder: string): Promise<string | undefined> {
  const start = `${slashed(await followed(folder))}/`;
  const path = slashed(real);
  return path.startsWith(start) ? path.slice(start.length) : undefined;
}
