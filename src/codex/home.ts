/** Where Codex keeps what it saves. */
import { dataFolder } from "../folders.js";

/** The folder a Codex started in `env` keeps its threads and releases in. */
export const codexHome = (env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string =>
  dataFolder(env, "CODEX_HOME", [".codex"], platform);
