/** Getting a turn's prompt ready to send: its text and images as ACP blocks, and its settings applied. */
import { isRecord } from "../internal.js";
import { imageBlock } from "./images.js";
import type { AcpRun } from "./run.js";

export interface PromptBlocksOptions {
  text: string;
  imagePaths?: readonly string[] | undefined;
  /** Names the agent in errors, e.g. "OpenCode". */
  label: string;
  /** initialize's `agentCapabilities`. */
  capabilities: Record<string, unknown>;
  fail: (message: string, options: { kind: "unsupported" | "invalid_request"; code: string }) => Error;
}

/** A prompt's text and images as ACP blocks. Reads no more images once `stopped`. */
async function promptBlocks(
  options: PromptBlocksOptions,
  stopped: AbortSignal,
): Promise<Array<Record<string, unknown>>> {
  const { imagePaths = [], fail } = options;
  const blocks: Array<Record<string, unknown>> = [{ type: "text", text: options.text }];
  if (imagePaths.length === 0) return blocks;
  const prompt = options.capabilities.promptCapabilities;
  if (!isRecord(prompt) || prompt.image !== true) {
    throw fail(`This ${options.label} takes no images`, { kind: "unsupported", code: "images_unsupported" });
  }
  for (const path of imagePaths) {
    if (stopped.aborted) break;
    blocks.push(await imageBlock(path, (message, code) => fail(message, { kind: "invalid_request", code })));
  }
  return blocks;
}

export interface PrepareTurnOptions {
  /** Applies the turn's settings. */
  settings: () => Promise<void>;
  prompt: () => PromptBlocksOptions;
}

/** What every turn takes before its prompt goes out: its images, then its
 * settings. Those come last, so that nothing is waited for between the agent's
 * word on them, which may say what it is allowed to do, and the prompt. Answers the prompt's blocks, or undefined for a run that ended
 * meanwhile, of which nothing may be sent. */
export async function prepareTurn(
  run: AcpRun,
  { settings, prompt }: PrepareTurnOptions,
): Promise<Array<Record<string, unknown>> | undefined> {
  const blocks = await promptBlocks(prompt(), run.stopped);
  if (run.over) return undefined;
  await settings();
  return run.over ? undefined : blocks;
}
