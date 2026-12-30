/**
 * Which message or tool call each event and each list of a turn is about.
 * Codex may leave the id out of any of them, so an item without one is known by
 * what it says or does.
 */

/** What Codex says of a message or a call that tells it from the turn's others. */
export interface ToldItem {
  /** Codex's own id for it. Not every event gives one. */
  id: string | undefined;
  /** What sort of item it is. Only items of one kind are ever taken for each other. */
  kind: string;
  /** What tells it from others of its kind: a message's text, or all that a call
   * acts on, not a summary, which two may share. Undefined when Codex doesn't
   * say, or not yet. */
  identity: string | undefined;
  /** What Codex may say of it in place of all that. Two items may share it, so it
   * counts only while one side has no identity. */
  gist?: string | undefined;
}

/** Says which item each event and each list of a turn is about. The host knows
 * an item by the first id Codex gave it, or by one made up here if it had none.
 * Codex may later use a made-up id for another item, so what Codex calls an item
 * and what the host does are kept apart. */
export interface CodexItemTracker {
  /** The host's id of the item that an event tells of, or undefined if that item
   * was over already. `over`: the event says that it is. */
  told(item: ToldItem, over: boolean): string | undefined;
  /** The host's ids of the items in a list of the turn's items. Each is an item of its own. */
  listed(items: readonly ToldItem[]): string[];
  /** Notes what a list says of an item that `listed` named. Answers as `told` does. */
  toldListed(hostId: string, item: ToldItem, over: boolean): string | undefined;
}

type Described = Pick<ToldItem, "kind" | "identity" | "gist">;

interface Item extends Described {
  /** The host's id for it. No other item of the turn has it. */
  hostId: string;
  /** Codex has given it an id. */
  named: boolean;
  over: boolean;
  /** Its place among the turn's items, in the order they were first told of. */
  place: number;
}

/** What to look an item up by. `whole`: all that it acts on. `gistOnly`: its gist,
 * when that is all Codex said of it, or nothing. `gistToo`: the gist of one that
 * Codex told all of. */
type Trait = "whole" | "gistOnly" | "gistToo";

const traitKey = (kind: string, trait: Trait, value: string | undefined): string =>
  JSON.stringify([kind, trait, value ?? null]);

/** What an item can be found by. */
const traitsOf = ({ kind, identity, gist }: Described): string[] =>
  identity === undefined
    ? [traitKey(kind, "gistOnly", gist)]
    : [traitKey(kind, "whole", identity), ...(gist === undefined ? [] : [traitKey(kind, "gistToo", gist)])];

/** What to look by for an item as Codex tells of it now, the surest first. Two
 * that are both known whole, and differ, are never one. */
const traitsSought = ({ kind, identity, gist }: Described): string[] => [
  ...(identity === undefined ? [] : [traitKey(kind, "whole", identity)]),
  ...(identity !== undefined && gist === undefined ? [] : [traitKey(kind, "gistOnly", gist)]),
  ...(identity !== undefined || gist === undefined ? [] : [traitKey(kind, "gistToo", gist)]),
];

/** What finds one that Codex has said nothing of yet, and that may still turn out
 * to be anything of its kind. */
const blankTrait = ({ kind }: Described): string => traitKey(kind, "gistOnly", undefined);

interface Lineup {
  /** An item whose name or description has changed has to be added again. */
  add(item: Item): void;
  /** The oldest item with this trait that can still be picked. */
  first(trait: string, named: boolean): Item | undefined;
}

/** Items to pick from by what they are. Once `pickable` says no to an item, it
 * may not say yes to it again. That way no item is looked at twice in vain. */
function createLineup(pickable: (item: Item) => boolean): Lineup {
  const lines = new Map<string, { items: Item[]; next: number }>();
  const keyOf = (trait: string, named: boolean): string => `${named} ${trait}`;
  return {
    add(item) {
      for (const trait of traitsOf(item)) {
        const key = keyOf(trait, item.named);
        const line = lines.get(key);
        if (line) line.items.push(item);
        else lines.set(key, { items: [item], next: 0 });
      }
    },
    first(trait, named) {
      const line = lines.get(keyOf(trait, named));
      for (; line && line.next < line.items.length; line.next += 1) {
        const item = line.items[line.next];
        if (item && pickable(item) && item.named === named && traitsOf(item).includes(trait)) return item;
      }
      return undefined;
    },
  };
}

/** Only the end of an item is ever taken for an item told of before. A start with
 * a new id, or with none, is a new item. */
export function createCodexItemTracker(): CodexItemTracker {
  const items: Item[] = [];
  /** Each item by every id that Codex gave it. */
  const byCodexId = new Map<string, Item>();
  const byHostId = new Map<string, Item>();
  /** How many host ids were tried for each name. */
  const tried = new Map<string, number>();
  const open = createLineup((item) => !item.over);

  /** `name`, or with a number behind it when another item goes by that. */
  const freeHostId = (name: string): string => {
    let count = tried.get(name) ?? 0;
    let hostId: string;
    do {
      count += 1;
      hostId = count === 1 ? name : `${name}#${count}`;
    } while (byHostId.has(hostId));
    tried.set(name, count);
    return hostId;
  };
  /** Notes that Codex calls an item by this id. */
  const name = (item: Item, id: string): void => {
    byCodexId.set(id, item);
    item.named = true;
  };
  const create = ({ id, kind, identity, gist }: ToldItem): Item => {
    const item: Item = {
      hostId: freeHostId(id ?? kind),
      kind,
      identity,
      gist,
      named: false,
      over: false,
      place: items.length,
    };
    items.push(item);
    byHostId.set(item.hostId, item);
    if (id !== undefined) name(item, id);
    return item;
  };
  const note = (item: Item, { identity, gist }: ToldItem, over: boolean): string | undefined => {
    if (item.over) return undefined;
    item.over = over;
    item.identity = identity ?? item.identity;
    item.gist = gist ?? item.gist;
    if (!over) open.add(item);
    return item.hostId;
  };

  /** The open item that ends here. One with another id is another item. */
  const ending = (told: ToldItem): Item | undefined => {
    for (const trait of [...traitsSought(told), blankTrait(told)]) {
      // One that had no id either comes first: the others can still end by theirs.
      const item = open.first(trait, false) ?? (told.id === undefined ? open.first(trait, true) : undefined);
      if (item) return item;
    }
    return undefined;
  };

  return {
    told(told, over) {
      const { id } = told;
      const known = id === undefined ? undefined : byCodexId.get(id);
      if (known) return note(known, told, over);
      const ended = over ? ending(told) : undefined;
      if (ended && id !== undefined) name(ended, id);
      return note(ended ?? create(told), told, over);
    },
    toldListed(hostId, told, over) {
      const item = byHostId.get(hostId);
      return item && note(item, told, over);
    },
    listed(list) {
      const taken = new Set(list.flatMap(({ id }) => (id === undefined ? [] : (byCodexId.get(id) ?? []))));
      const alike = createLineup((item) => !taken.has(item));
      /** Those that may yet turn out to be anything of their kind. */
      const blank = createLineup((item) => !taken.has(item));
      for (const item of items) {
        if (taken.has(item)) continue;
        alike.add(item);
        if (item.identity === undefined && item.gist === undefined && !item.over) blank.add(item);
      }
      // The oldest first, with an id or without: a list has the items in order.
      const first = (lineup: Lineup, { id }: ToldItem, traits: readonly string[]): Item | undefined => {
        for (const trait of traits) {
          const unnamed = lineup.first(trait, false);
          const named = id === undefined ? lineup.first(trait, true) : undefined;
          const item = unnamed && named ? (unnamed.place < named.place ? unnamed : named) : (unnamed ?? named);
          if (item) return item;
        }
        return undefined;
      };
      const take = (told: ToldItem): Item | undefined => {
        const item = first(alike, told, traitsSought(told)) ?? first(blank, told, [blankTrait(told)]);
        if (item) taken.add(item);
        return item;
      };
      // Those with an id choose before the others, as fewer items can be theirs.
      for (const told of list) {
        if (told.id === undefined || byCodexId.has(told.id)) continue;
        const item = take(told);
        if (item) name(item, told.id);
      }
      return list.map((told) => ((told.id === undefined ? take(told) : byCodexId.get(told.id)) ?? create(told)).hostId);
    },
  };
}
