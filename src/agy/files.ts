/**
 * Deleting what agy keeps of a conversation. agy has no call that deletes, so
 * its files are removed from its data folder directly.
 */
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage, isRecord } from "../internal.js";
import { listAgyChildIds } from "./subagents/children.js";
import { isAgyId } from "./paths.js";
import { agySessionKey, agySessions } from "./registry.js";

/** Remove one file or folder of agy's, `name` in the folder `folder` of its
 * data root. A folder that is a link leads outside agy's data, so nothing is
 * removed through it. One already gone is no failure. */
async function removeFrom(root: string, folder: string, name: string): Promise<void> {
  const parent = join(root, folder);
  try {
    if ((await lstat(parent)).isSymbolicLink())
      throw new Error(`${parent} is a symbolic link: nothing was deleted through it`);
    // Of a link, this removes the link and leaves what it leads to.
    await rm(join(parent, name), { recursive: true, force: true });
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOENT") throw error;
  }
}

/** Delete one agy conversation's own files under its data root, and none of its subagents'. Tries
 * every file, then rejects with the first that couldn't be removed; one already gone is no
 * failure. */
export async function removeAgyConversationFiles(root: string, sessionId: string): Promise<void> {
  if (!isAgyId(sessionId)) return;
  const files: Array<[folder: string, name: string]> = [
    ...[".db", ".db-wal", ".db-shm", ".db-journal", ".meta"].map((suffix): [string, string] => [
      "conversations",
      `${sessionId}${suffix}`,
    ]),
    ["brain", sessionId],
    ["annotations", `${sessionId}.pbtxt`],
  ];
  let failure: { error: unknown } | undefined;
  for (const [folder, name] of files) {
    await removeFrom(root, folder, name).catch((error: unknown) => {
      failure ??= { error };
    });
  }
  if (failure) throw failure.error;
}

/** The same, with the conversations of the subagents it launched. `diagnose`
 * hears of each one that stays: agy lists it but shows no launch by this
 * session, a session has it open, or its files would not go. Never for a fork,
 * whose records may name its source's subagents. */
export async function removeAgySessionFiles(
  root: string,
  sessionId: string,
  diagnose: (message: string) => void = () => {},
  removed = new Set<string>(),
): Promise<void> {
  if (!isAgyId(sessionId) || removed.has(sessionId)) return;
  removed.add(sessionId);
  // A subagent is a conversation of its own: its files go too, read from the
  // parent's records before those go with the parent's brain.
  const { launched, unconfirmed } = await listAgyChildIds(root, sessionId);
  for (const child of unconfirmed)
    diagnose(`Kept ${child}, which agy lists as a subagent of ${sessionId} without a launch by it`);
  for (const child of launched) {
    const release = agySessions.claimUnopened(agySessionKey(root, child));
    if (!release) {
      diagnose(`Kept ${child}, a subagent of ${sessionId} that a session has open`);
      continue;
    }
    await removeAgySessionFiles(root, child, diagnose, removed)
      .catch((error: unknown) =>
        diagnose(`Could not delete all of ${child}, a subagent of ${sessionId}: ${errorMessage(error)}`),
      )
      .finally(release);
  }
  await removeAgyConversationFiles(root, sessionId);
}

/** Whether an isolated run's temp cwd holds only what agy itself creates:
 * empty `.agents/skills` and `.gemini/skills` folders. */
export async function workspaceUntouched(cwd: string): Promise<boolean> {
  const allowed: ReadonlyMap<string, string> = new Map([
    [".agents", "skills"],
    [".gemini", "skills"],
  ]);
  try {
    for (const name of await readdir(cwd)) {
      const inner = allowed.get(name);
      if (!inner) return false;
      const entries = await readdir(join(cwd, name));
      if (entries.some((entry) => entry !== inner)) return false;
      if (entries.length && (await readdir(join(cwd, name, inner))).length > 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}
