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
 * It lives in the turn component and follows its mount. Folding a turn hides
 * the timeline but does not unmount the turn, so the reader's choices survive
 * a fold and reopen; switching sessions starts fresh.
 */
export type GroupChoice = 'open' | 'folded';

export interface TurnViewStore {
  groupChoice(key: string): GroupChoice | null;
  setGroupChoice(key: string, choice: GroupChoice): void;
  /** `undefined` until the reader has toggled this row. */
  rowOpen(key: string): boolean | undefined;
  setRowOpen(key: string, open: boolean): void;
}

export function createTurnViewStore(): TurnViewStore {
  const groups = new Map<string, GroupChoice>();
  const rows = new Map<string, boolean>();
  return {
    groupChoice: (key) => groups.get(key) ?? null,
    setGroupChoice: (key, choice) => {
      groups.set(key, choice);
    },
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

export function questionRowKey(itemId: string): string {
  return `q:${itemId}`;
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
