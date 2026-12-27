import { createContext, useCallback, useContext, useState } from 'react';

/**
 * What the reader has placed by hand inside one turn.
 *
 * The transcript folds process on its own: the standard level keeps only the
 * live group's body open while the turn runs. That rule must not take away
 * something the reader is reading, so a group header toggle is not the only
 * intent it listens to — a row body the reader opened is the same kind of
 * intent, and its group stays open when the next one starts.
 *
 * The store is read when a group renders and written when a reader toggles.
 * Writes do not notify React: a row keeps its own local state, and its group
 * only needs the value at its next render. That keeps opening one row from
 * re-rendering the whole turn.
 *
 * It lives in the window's transcript view rather than in the turn component:
 * a turn can remount when the transcript splits or joins rows (disk merge,
 * virtualization, an activity row joining its run), and a reader's placement
 * must survive that. The window keeps one store per session (forked sessions
 * share node ids), and keys are stable node identities within that session.
 */
type GroupChoice = 'open' | 'folded';

export interface BodyPosition {
  top: number;
  following: boolean;
}

interface Entry<T> {
  value: T;
  seq: number;
}

interface TurnViewStore {
  /** The newest placement recorded on any of the group's stable node keys. */
  groupChoiceFor(keys: readonly string[]): GroupChoice | null;
  setGroupChoiceFor(keys: readonly string[], choice: GroupChoice): void;
  /** The newest turn-level fold/open choice recorded on its stable turn keys. */
  turnChoiceFor(keys: readonly string[]): GroupChoice | null;
  setTurnChoiceFor(keys: readonly string[], choice: GroupChoice): void;
  /** The newest inner-body scroll state recorded on any of the node keys. */
  bodyPositionFor(keys: readonly string[]): BodyPosition | undefined;
  setBodyPositionFor(keys: readonly string[], position: BodyPosition): void;
  /** `undefined` until the reader has toggled this row. */
  rowOpen(key: string): boolean | undefined;
  setRowOpen(key: string, open: boolean): void;
}

export function createTurnViewStore(): TurnViewStore {
  const groups = new Map<string, Entry<GroupChoice>>();
  const turns = new Map<string, Entry<GroupChoice>>();
  const bodies = new Map<string, Entry<BodyPosition>>();
  const rows = new Map<string, boolean>();
  let seq = 0;
  const latest = <T>(map: Map<string, Entry<T>>, keys: readonly string[]): Entry<T> | undefined => {
    let found: Entry<T> | undefined;
    for (const key of keys) {
      const entry = map.get(key);
      if (entry && (!found || entry.seq > found.seq)) found = entry;
    }
    return found;
  };
  const write = <T>(map: Map<string, Entry<T>>, keys: readonly string[], value: T): void => {
    if (keys.length === 0) return;
    seq += 1;
    for (const key of keys) map.set(key, { value, seq });
  };
  return {
    groupChoiceFor: (keys) => latest(groups, keys)?.value ?? null,
    setGroupChoiceFor: (keys, choice) => write(groups, keys, choice),
    turnChoiceFor: (keys) => latest(turns, keys)?.value ?? null,
    setTurnChoiceFor: (keys, choice) => write(turns, keys, choice),
    bodyPositionFor: (keys) => latest(bodies, keys)?.value,
    setBodyPositionFor: (keys, position) => write(bodies, keys, position),
    rowOpen: (key) => rows.get(key),
    setRowOpen: (key, open) => {
      rows.set(key, open);
    },
  };
}

/**
 * A tool call keeps its id from the live stream to the transcript row, so a
 * reader's disclosure survives the merge.
 */
export function toolRowKey(blockId: string): string {
  return `t:${blockId}`;
}

/** One thinking node can hold several blocks; each opens on its own. */
export function thinkingRowKey(nodeKey: string, blockIndex: number): string {
  return `h:${nodeKey}:${blockIndex}`;
}

export function turnViewStoreForScope(stores: Map<string, TurnViewStore>, scope: string): TurnViewStore {
  let store = stores.get(scope);
  if (!store) {
    store = createTurnViewStore();
    stores.set(scope, store);
  }
  return store;
}

export function questionRowKey(itemId: string): string {
  return `q:${itemId}`;
}

/**
 * A question carries its AskUserQuestion call id from live stream to disk;
 * the live and parsed item ids differ, so preferences key off the call id.
 */
export function questionItemKey(item: { id: string; toolUseId?: string }): string {
  return item.toolUseId ?? item.id;
}

/** Stable turn-level keys: the native turn id first, the first-row id as fallback. */
export function turnViewKeys(turnId: string | null | undefined, messageId: string | undefined): string[] {
  const keys: string[] = [];
  if (typeof turnId === 'string' && turnId) keys.push(`turn:${turnId}`);
  if (typeof messageId === 'string' && messageId) keys.push(`turn-row:${messageId}`);
  return keys;
}

/**
 * A one-shot request to open the closing answer of the turn that was newest
 * when the reader entered an unread session or explicitly jumped to latest.
 * Binding to its rendered row key keeps later turns from inheriting it.
 */
export interface RevealLatestIntent {
  sessionId: string;
  seq: number;
  rowKey: string | null;
}

/** Bind an unbound intent to the current latest turn row once it renders. */
export function bindRevealLatestRow(
  intent: RevealLatestIntent | null,
  sessionId: string | null,
  latestTurnRowKey: string | null,
): RevealLatestIntent | null {
  if (!intent || intent.sessionId !== sessionId || intent.rowKey !== null || !latestTurnRowKey) return intent;
  return { ...intent, rowKey: latestTurnRowKey };
}

/**
 * Whether this open state has confirmed current content to bind or reveal in.
 * A remembered window or cached tail may paint first with an older newest
 * turn; revealing it would pin the intent to that stale turn before the
 * confirmed newer turn arrives.
 */
export function revealLatestReady(
  open: { sessionId: string | null; phase: string; unconfirmed?: boolean } | null | undefined,
  sessionId: string | null,
): boolean {
  return Boolean(sessionId) && open?.sessionId === sessionId && open.phase === 'paintable' && open.unconfirmed !== true;
}

/** Whether this rendered turn row is the one the reveal intent targets. */
export function revealLatestMatches(
  intent: RevealLatestIntent | null,
  sessionId: string | null,
  rowKey: string,
  entryIndex: number,
  latestTurnEntryIndex: number,
): boolean {
  if (!intent || intent.sessionId !== sessionId) return false;
  if (intent.rowKey !== null) return intent.rowKey === rowKey;
  return entryIndex === latestTurnEntryIndex;
}

export const TurnViewContext = createContext<TurnViewStore | null>(null);

export function useTurnViewStore(): TurnViewStore | null {
  return useContext(TurnViewContext);
}

/**
 * The reader's disclosure for one row body.
 *
 * The initial value comes from the store so a remount restores what the reader
 * opened; the state itself stays local, so opening a row re-renders that row
 * only. A null store or key keeps the row local-only, for rows outside a turn.
 */
export function useRowDisclosure(
  store: TurnViewStore | null,
  key: string | null,
  initial = false,
): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(() => (key === null ? initial : (store?.rowOpen(key) ?? initial)));
  const set = useCallback(
    (next: boolean) => {
      setOpen(next);
      if (key !== null) store?.setRowOpen(key, next);
    },
    [store, key],
  );
  return [open, set];
}
