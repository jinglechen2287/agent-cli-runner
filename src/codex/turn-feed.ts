/**
 * What an app-server tells of turns, read once for all the turns that run on
 * its client: each hears every event, and `turn-gate.ts` picks out its own.
 */
import { tellEach } from "../listeners.js";
import type { CodexAppServerClient } from "./client.js";
import { decodeCodexTurnEvent, type CodexTurnEvent } from "./stream.js";

/** Hears of a notification by its method. `read` answers with the event in it,
 * or throws what reading it failed with, to every listener alike. */
export type CodexTurnListener = (method: string, read: () => CodexTurnEvent) => void;

/** The turns that listen on a client. It is subscribed to while there are any. */
const listening = new WeakMap<CodexAppServerClient, { listeners: Set<CodexTurnListener>; unsubscribe: () => void }>();

function subscribe(client: CodexAppServerClient, listeners: ReadonlySet<CodexTurnListener>): () => void {
  return client.onNotification((method, params) => {
    let read: () => CodexTurnEvent;
    try {
      const event = decodeCodexTurnEvent(method, params);
      if (!event) return;
      read = () => event;
    } catch (error) {
      read = () => {
        throw error;
      };
    }
    tellEach(listeners, (listener) => listener(method, read));
  });
}

/** Tells `listener` of each event a turn may care about, in the order Codex
 * sent them, until the returned function is called. A listener must not throw:
 * the others would miss the event. */
export function onCodexTurnEvent(client: CodexAppServerClient, listener: CodexTurnListener): () => void {
  let feed = listening.get(client);
  if (!feed) {
    const listeners = new Set<CodexTurnListener>();
    feed = { listeners, unsubscribe: subscribe(client, listeners) };
    listening.set(client, feed);
  }
  const { listeners, unsubscribe } = feed;
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    listening.delete(client);
    unsubscribe();
  };
}
