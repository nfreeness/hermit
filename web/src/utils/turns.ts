import type { Item } from '@hermit/protocol';

type AssistantItem = Extract<Item, { kind: 'assistant' }>;

export type TurnPart = { kind: 'items'; items: AssistantItem[] } | { kind: 'divider'; item: Item };

/** One assistant turn: its process rows and the dividers inside it. */
export interface TurnEntry {
  kind: 'turn';
  id: string;
  parts: TurnPart[];
  turnId: string | null;
  startedAt: string | null;
}

/** Anything that stays a standalone row between turns. */
export interface SingleEntry {
  kind: 'single';
  item: Item;
}

export type RenderEntry = TurnEntry | SingleEntry;

/**
 * The live turn's own origin, as the server reports it. A run can host several
 * turns; borrowing the run's start would make a message sent after the last
 * turn ended show the whole run's age. When the server has not named the
 * turn's start, return null so the clock shows nothing rather than guessing.
 */
export function liveTurnStartedAt(turnStartedAt: number | undefined): string | null {
  return turnStartedAt === undefined ? null : new Date(turnStartedAt).toISOString();
}

interface TurnLookup {
  get(id: string): { startedAt: string | null } | undefined;
}

/**
 * Group transcript items into one entry per assistant turn.
 *
 * `turnId` is authoritative when present: Claude Code keeps the opening user
 * row's id on every row of a turn, including rows written after a compaction.
 * Rows written before turn ids existed fall back to adjacency, which is why a
 * user row updates the current turn instead of resetting it to null.
 *
 * A compaction, recap or steered message inside a turn is a divider between
 * process segments, not the start of a second turn.
 */
export function groupTurns(items: Item[], turnsById?: TurnLookup): RenderEntry[] {
  const out: RenderEntry[] = [];
  let parts: TurnPart[] = [];
  let turnId: string | null = null;

  const flush = () => {
    if (parts.length === 0) return;
    const firstItem = parts.find((part) => part.kind === 'items');
    const id = firstItem?.kind === 'items' ? (firstItem.items[0]?.id ?? String(parts.length)) : String(parts.length);
    out.push({
      kind: 'turn',
      id: `turn:${id}`,
      parts,
      turnId,
      // The turn's own start, not the nearest user bubble: a compaction or a
      // steered message inside the turn must not reset the clock to zero.
      startedAt: turnId ? (turnsById?.get(turnId)?.startedAt ?? null) : null,
    });
    parts = [];
  };

  for (const item of items) {
    if (item.kind === 'assistant') {
      if ((item.turnId ?? null) !== turnId) {
        flush();
        turnId = item.turnId ?? null;
      }
      const last = parts[parts.length - 1];
      if (last?.kind === 'items') last.items.push(item);
      else parts.push({ kind: 'items', items: [item] });
      continue;
    }

    // A compaction, recap, notice, question, plan card, wrap-up or steered
    // message inside a turn belongs to that turn: it renders as a separator
    // between process segments rather than cutting the turn in two. Rows
    // without a matching turn id (a session-level notice) stay standalone.
    //
    // A turn that lost its opening row — an auto-compaction can replace the
    // prompt with a summary while the reply and its stop-hook notice remain —
    // has no id for either side. An unowned notice then joins the open group
    // instead of falling out of it; a notice that names a turn still does not
    // join a group with a different (or no) id.
    //
    // Internal events are always dividers once a turn is open: they keep their
    // transcript position without claiming a turn, and the transcript shows
    // them even when the turn is folded. A row written after the turn's last
    // assistant row (a stop-hook summary, a file-history snapshot) has no
    // turn-end marker to key on, so it lands at the end of that turn — which
    // is where it appears in the transcript anyway.
    const insideTurn = parts.length > 0 && parts.some((part) => part.kind === 'items');
    const isTurnDivider =
      item.kind === 'compact' ||
      item.kind === 'recap' ||
      item.kind === 'notice' ||
      item.kind === 'question' ||
      item.kind === 'plan' ||
      item.kind === 'wrap_up' ||
      item.kind === 'user';
    const unownedNotice = item.kind === 'notice' && item.turnId == null && turnId === null;
    if (
      insideTurn &&
      (item.kind === 'internal' || (isTurnDivider && ((turnId !== null && item.turnId === turnId) || unownedNotice)))
    ) {
      parts.push({ kind: 'divider', item });
      continue;
    }

    flush();
    // Items written before turn ids existed carry none; keep tracking the
    // current turn rather than resetting to null and splitting the next run
    // of assistant rows off as a second group.
    if (item.kind === 'user') turnId = item.turnId ?? turnId;
    out.push({ kind: 'single', item });
  }

  flush();
  return out;
}

/**
 * React key for a rendered row. A turn's own id follows its first row, so it
 * moves when an older page is prepended; the turn id does not. Reusing the
 * same DOM node keeps the group's measured height instead of letting
 * `content-visibility` restart at its 96px fallback. Where a turn id is
 * missing or shared by two groups, keep the entry id: two rows with one key
 * would share a DOM subtree.
 */
export function rowKey(entry: RenderEntry, turnCounts: ReadonlyMap<string, number>): string {
  if (entry.kind === 'single') return entry.item.id;
  if (entry.turnId && turnCounts.get(entry.turnId) === 1) return `turn:${entry.turnId}`;
  return entry.id;
}

function sameItemRefs(a: readonly Item[], b: readonly Item[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Structural equality for a turn's parts.
 *
 * `groupTurns` rebuilds every `parts` array on each call, so comparing the
 * arrays by identity would make `TurnView`'s memo fail for every turn whenever
 * any item changes. Untouched transcript items keep their object identity
 * through the live/detail merge, so comparing element references is enough to
 * re-render only the turn that actually moved.
 */
export function sameTurnParts(a: readonly TurnPart[], b: readonly TurnPart[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right) return false;
    if (left === right) continue;
    if (left.kind !== right.kind) return false;
    if (left.kind === 'items' && right.kind === 'items') {
      if (!sameItemRefs(left.items, right.items)) return false;
      continue;
    }
    if (left.kind === 'divider' && right.kind === 'divider') {
      if (left.item !== right.item) return false;
      continue;
    }
    return false;
  }
  return true;
}
