/** Which of a Claude turn's prompts its `result`s have answered. */
import { resultFailed, type ClaudeResultLine } from "./stream.js";

/** The prompt uuids a `result` names, or undefined when it names none. */
function namedPromptUuids(line: ClaudeResultLine): string[] | undefined {
  const { user_message_uuid: uuid, user_message_uuids: uuids } = line;
  const named = uuid === undefined ? uuids : [uuid, ...uuids];
  return named.length > 0 ? named : undefined;
}

export interface ClaudePromptLedger {
  /** A `result` this turn named the prompts it answers, so the CLI echoes
   * prompt uuids. */
  readonly echoed: boolean;
  /** Some `result` has answered every prompt sent. */
  readonly allAnswered: boolean;
  /** A further user message was sent into the turn. */
  expect(uuid: string): void;
  /** Record what a `result` answers. False when that is some other command
   * than this turn's: the result is not the turn's then. `resultSeen` says
   * the turn has had its own result, `outputSeen` that it produced output. */
  answer(line: ClaudeResultLine, turn: { resultSeen: boolean; outputSeen: boolean }): boolean;
}

/** Without `promptUuid`, every `result` is the turn's. `cliEchoes` says an
 * earlier turn of the same process saw a `result` name its prompt. */
export function createClaudePromptLedger(promptUuid: string | undefined, cliEchoes: boolean): ClaudePromptLedger {
  /** The prompt, then every steer, in the order the CLI received them. */
  const expected: string[] = promptUuid !== undefined ? [promptUuid] : [];
  /** How many of {@link expected} some `result` has answered. A result that
   * names one answers everything sent before it too: a CLI that names only
   * the last message of a batch still covers the batch. */
  let answeredCount = 0;
  let echoed = false;

  /** Whether a `result` answers some other command than this turn's prompt.
   * One that names prompts must name this one. One that names none is, after
   * the turn's own result, the CLI answering a subagent's notification on the
   * turn's behalf; before it, a leftover of some other command. */
  const isForeign = (
    line: ClaudeResultLine,
    named: string[] | undefined,
    turn: { resultSeen: boolean; outputSeen: boolean },
  ): boolean => {
    if (promptUuid === undefined) return false;
    if (named) return !named.some((uuid) => expected.includes(uuid));
    if (turn.resultSeen) return false;
    if (cliEchoes || echoed) return true;
    // A CLI that does not echo: an empty success before the prompt produced
    // anything is the CLI settling a task left over from an earlier process.
    return !resultFailed(line) && !turn.outputSeen && !line.result;
  };

  return {
    get echoed() {
      return echoed;
    },
    get allAnswered() {
      return answeredCount >= expected.length;
    },
    expect(uuid) {
      expected.push(uuid);
    },
    answer(line, turn) {
      const named = namedPromptUuids(line);
      if (named) echoed = true;
      if (isForeign(line, named, turn)) return false;
      if (named) {
        const last = Math.max(...named.map((uuid) => expected.indexOf(uuid)));
        answeredCount = Math.max(answeredCount, last + 1);
      } else if (cliEchoes || echoed) {
        // An echoing CLI names what it answers; this one answers a subagent's
        // notification, which leaves any steer still owed.
        answeredCount = Math.max(answeredCount, 1);
      } else {
        answeredCount = expected.length;
      }
      return true;
    },
  };
}
