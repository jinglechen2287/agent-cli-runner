/** Which of a turn's tool calls were reported, so that an event the CLI repeats reports none twice. */

export interface ToolCallLedger {
  /** Whether a call is new. Notes it. One without an id always is. */
  use(id: string | undefined): boolean;
  /** Whether a call has been reported. */
  known(id: string): boolean;
  /** Whether a call's result is new. Notes it. One without an id always is. */
  result(id: string | undefined): boolean;
  /** Whether a call's result has been reported. */
  finished(id: string | undefined): boolean;
}

export function createToolCallLedger(): ToolCallLedger {
  const used = new Set<string>();
  const finished = new Set<string>();
  const isNew = (seen: Set<string>, id: string | undefined): boolean => {
    if (id === undefined) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  };
  return {
    use: (id) => isNew(used, id),
    known: (id) => used.has(id),
    result: (id) => isNew(finished, id),
    finished: (id) => id !== undefined && finished.has(id),
  };
}
