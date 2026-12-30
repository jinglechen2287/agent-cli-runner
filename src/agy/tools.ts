/**
 * The tool calls of an agy session: what each has said so far, and which of a
 * run's calls its end waits for. agy keeps some calls open past the prompt
 * that made them (commands in the background, daemons, scheduled wakes), so
 * an open call alone doesn't say whether the run is still at work.
 */
import { isTerminalToolStatus, mergeAcpToolCall, type AcpToolCall } from "../acp/items.js";
import {
  isAgyDaemon,
  isAgyScheduleCall,
  isAgyTaskControlCall,
  toolOutlivesPrompt,
  withDirectToolName,
} from "./items.js";

/** What one run has seen of its tool calls, by call id. */
export interface AgyRunTools {
  open: Set<string>;
  /** Calls an earlier run left open, so late updates of theirs are not taken for a new round of tools. */
  inherited: Set<string>;
  /** The model has said or measured something since its last call, so the next
   * call starts a new round. Calls made together are one round, and do not
   * supersede each other. */
  roundOver: boolean;
  /** Open commands the model left behind when it went on to a later round. */
  superseded: Set<string>;
}

/** The model has gone on to something else, so its next call starts a new round. */
export function endRound(run: AgyRunTools): void {
  run.roundOver = true;
}

/** A command the model may go on from while it runs, not one meant to stay up. */
const isCommand = (call: AcpToolCall | undefined): boolean =>
  call !== undefined && call.kind === "execute" && !isAgyDaemon(call);

export interface AgyTools {
  newRun(): AgyRunTools;
  /** Take in an update of a call and answer the call as it now stands. */
  merge(id: string, update: Record<string, unknown>): AcpToolCall | undefined;
  /** A question of agy's own, which comes as a call and is none. */
  describe(id: string, update: Record<string, unknown>): AcpToolCall | undefined;
  /** Forget a call that is reported in full. */
  forget(id: string): void;
  /** No call of the session is open. */
  readonly idle: boolean;
  /** Note a call a run makes for the first time. */
  begin(run: AgyRunTools, id: string, call: AcpToolCall): void;
  /** The call is still under way. */
  keepOpen(run: AgyRunTools, id: string): void;
  end(run: AgyRunTools, id: string): void;
  /** An update of a call made earlier is the call's own doing, not the model's:
   * a command that runs on, or a call that ends. */
  goesOnAlone(id: string, update: Record<string, unknown>): boolean;
  /** The run has calls open that agy carries on with after the prompt. */
  outliving(run: AgyRunTools): boolean;
  /** The run has calls open that it waits for: all but daemons. */
  waited(run: AgyRunTools): boolean;
  /** The run has calls open that keep a reply of agy's own from being over.
   * With `ignoreSuperseded`, commands the model left behind don't. */
  holdsReply(run: AgyRunTools, ignoreSuperseded: boolean): boolean;
  /** Commands are all the run has open, and nothing in the session would be
   * lost by cancelling: no daemon, no scheduled wake, an earlier run's included. */
  onlyCommands(run: AgyRunTools): boolean;
  /** Every call of the run that outlives its prompt is a command left behind. */
  abandoned(run: AgyRunTools): boolean;
  /** Drop calls agy was told to let go of, and everything it still says of them. */
  release(run: AgyRunTools, ids: Iterable<string>): void;
  released(id: string): boolean;
}

export function createAgyTools(servers: readonly string[]): AgyTools {
  const calls = new Map<string, AcpToolCall>();
  const released = new Set<string>();
  const isWaited = (id: string): boolean => {
    const call = calls.get(id);
    return call === undefined || !isAgyDaemon(call);
  };
  const openCalls = (run: AgyRunTools): Array<AcpToolCall | undefined> => [...run.open].map((id) => calls.get(id));

  const describe = (id: string, update: Record<string, unknown>): AcpToolCall | undefined => {
    const merged = mergeAcpToolCall(calls.get(id), update);
    return merged && withDirectToolName(merged, servers);
  };

  return {
    newRun: () => ({
      open: new Set(),
      inherited: new Set(calls.keys()),
      roundOver: false,
      superseded: new Set(),
    }),
    merge(id, update) {
      const call = describe(id, update);
      if (call) calls.set(id, call);
      return call;
    },
    describe,
    forget(id) {
      calls.delete(id);
    },
    get idle() {
      return calls.size === 0;
    },
    begin(run, id, call) {
      // Looking after background work, or waiting on it, is not going on without it.
      if (run.inherited.has(id) || isAgyTaskControlCall(call) || isAgyScheduleCall(call)) return;
      if (run.roundOver) {
        for (const open of run.open) if (isCommand(calls.get(open))) run.superseded.add(open);
      }
      run.roundOver = false;
    },
    keepOpen(run, id) {
      run.open.add(id);
    },
    end(run, id) {
      run.open.delete(id);
      run.superseded.delete(id);
      run.inherited.delete(id);
    },
    goesOnAlone: (id, { status }) =>
      isCommand(calls.get(id)) || (typeof status === "string" && isTerminalToolStatus(status)),
    outliving: (run) => openCalls(run).some((call) => call !== undefined && toolOutlivesPrompt(call)),
    waited: (run) => [...run.open].some(isWaited),
    holdsReply: (run, ignoreSuperseded) =>
      [...run.open].some((id) => isWaited(id) && !(ignoreSuperseded && run.superseded.has(id))),
    onlyCommands(run) {
      const protectedWork = [...calls.values()].some(
        (call) =>
          !isTerminalToolStatus(call.status) &&
          (isAgyDaemon(call) || (toolOutlivesPrompt(call) && call.kind !== "execute")),
      );
      return !protectedWork && run.open.size > 0 && openCalls(run).every(isCommand);
    },
    abandoned(run) {
      const outliving = [...run.open].filter((id) => {
        const call = calls.get(id);
        return call !== undefined && toolOutlivesPrompt(call);
      });
      return outliving.length > 0 && outliving.every((id) => isCommand(calls.get(id)) && run.superseded.has(id));
    },
    release(run, ids) {
      for (const id of ids) {
        released.add(id);
        run.open.delete(id);
        run.superseded.delete(id);
        calls.delete(id);
      }
    },
    released: (id) => released.has(id),
  };
}
