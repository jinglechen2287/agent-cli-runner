/** Telling a set of listeners something, while any of them may leave or join. */

/** Call `tell` for each of `listeners`. One that another removes meanwhile is
 * left out. One that is added meanwhile hears only of what comes next: a
 * listener that replaces itself would otherwise hear the same thing for ever. */
export function tellEach<Listener>(listeners: ReadonlySet<Listener>, tell: (listener: Listener) => void): void {
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) tell(listener);
  }
}
