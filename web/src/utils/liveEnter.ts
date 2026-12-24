/**
 * Which timeline rows are genuinely new in a live turn.
 *
 * The DOM is not the boundary: a live turn re-mounts rows when a group opens,
 * the detail level changes, the socket reconnects or a prepend changes the
 * process group's first key. All of those carry rows the reader has already
 * seen. Only keys that first appear while live updates keep arriving enter.
 */
export interface LiveFeedInput {
  active: boolean;
  frozen?: boolean;
  streaming?: boolean;
  externalBusy?: boolean;
}

/**
 * Whether this turn is receiving live process updates. A paused (frozen) turn
 * is not working; an external writer generating a reply is busy even between
 * tool calls, when it has no running tool block.
 */
export function liveFeedFor({
  active,
  frozen = false,
  streaming = false,
  externalBusy = false,
}: LiveFeedInput): boolean {
  return active && !frozen && (streaming || externalBusy);
}

export interface LiveEnterGroup {
  /** Group container identity, e.g. `p:<first row>` or `i:<first item>`. */
  key: string;
  /** Row identities in display order. */
  rows: readonly string[];
}

export interface LiveEnterState {
  sessionId: string | null;
  live: boolean;
  /** Normalized group and row identities already observed for this mount. */
  seen: ReadonlySet<string>;
}

export interface LiveEnterStep {
  sessionId: string | null;
  live: boolean;
  groups: readonly LiveEnterGroup[];
}

export interface LiveEnterResult {
  state: LiveEnterState;
  /** Actual group or row keys to mark with the enter class in this step. */
  enter: string[];
  /** The transition reseeded instead of diffing (mount, session/live change). */
  reset: boolean;
}

/**
 * A tool call becomes an activity row when activity metadata arrives: the
 * timeline key changes from `t:<id>` to `a:<id>` for the same call. Identity
 * folds both, and a process group folds the same prefix in its first key.
 */
function rowIdentity(key: string): string {
  if (key.startsWith('t:') || key.startsWith('a:')) return `b:${key.slice(2)}`;
  return key;
}

function groupIdentity(key: string): string {
  if (key.startsWith('p:')) return `p:${rowIdentity(key.slice(2))}`;
  return rowIdentity(key);
}

export function stepLiveEnter(previous: LiveEnterState | null, step: LiveEnterStep): LiveEnterResult {
  const groups = step.groups.map((group) => ({
    key: group.key,
    id: groupIdentity(group.key),
    rows: group.rows.map((key) => ({ key, id: rowIdentity(key) })),
  }));
  const seed = (reset: boolean): LiveEnterResult => {
    const seen = new Set<string>();
    for (const group of groups) {
      seen.add(group.id);
      for (const row of group.rows) seen.add(row.id);
    }
    return { state: { sessionId: step.sessionId, live: step.live, seen }, enter: [], reset };
  };
  // First observation, a session switch, or any edge of the live window
  // seeds: rows already on screen do not animate, and the first frame after
  // returning to live is history, not a new row.
  if (!step.live) return seed(true);
  if (!previous || previous.sessionId !== step.sessionId || !previous.live) return seed(true);

  const seen = new Set(previous.seen);
  const enter: string[] = [];
  const over = (group: (typeof groups)[number]) =>
    previous.seen.has(group.id) || group.rows.some((row) => previous.seen.has(row.id));
  const firstSeenGroup = groups.findIndex(over);
  // No overlap at all means the timeline was replaced wholesale (a resync);
  // there is no ordering to call a new row an append relative to.
  if (previous.seen.size > 0 && firstSeenGroup < 0) return seed(true);

  groups.forEach((group, groupIndex) => {
    const groupSeen = previous.seen.has(group.id);
    const rowSeen = group.rows.map((row) => previous.seen.has(row.id));
    if (groupSeen) {
      const firstSeenRow = rowSeen.indexOf(true);
      group.rows.forEach((row, rowIndex) => {
        if (rowSeen[rowIndex]) return;
        // A row inserted above the first seen row is prepended history.
        if (firstSeenRow >= 0 && rowIndex < firstSeenRow) return;
        enter.push(row.key);
      });
    } else {
      const hasSeenRow = rowSeen.some(Boolean);
      // A different group key that still holds a seen row is an identity change
      // (a prepend moved the group's first key), not a new group.
      const prepended = firstSeenGroup >= 0 && groupIndex < firstSeenGroup;
      if (!hasSeenRow && !prepended && group.rows.length > 0) enter.push(group.key);
    }
    seen.add(group.id);
    for (const row of group.rows) seen.add(row.id);
  });

  return { state: { sessionId: step.sessionId, live: step.live, seen }, enter, reset: false };
}
