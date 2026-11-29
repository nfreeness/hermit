/**
 * The session menu's groups, in the order every surface renders them. The
 * sidebar context menu, the title-bar menu and the phone sheet share this
 * list; a surface only drops rows it cannot offer, so an action never changes
 * group or moves relative to its neighbours.
 */
export type SessionMenuAction =
  | 'rename'
  | 'pin'
  | 'move-up'
  | 'move-down'
  | 'move-targets'
  | 'unread'
  | 'find'
  | 'new-window'
  | 'reveal'
  | 'copy-id'
  | 'fork'
  | 'export'
  | 'archive'
  | 'delete';

export type SessionMenuGroupKey = 'session' | 'open' | 'derive' | 'lifecycle';

export interface SessionMenuGroup {
  key: SessionMenuGroupKey;
  actions: SessionMenuAction[];
}

export interface SessionMenuCapabilities {
  /** Phones present the menu as a bottom sheet: no second window, no export. */
  sheet: boolean;
  /** An archived conversation is outside every sidebar container. */
  archived: boolean;
  /** The caller supplies the reading-state toggle. */
  unread: boolean;
  /** The menu is this surface's only find entry (the phone conversation page). */
  find: boolean;
  /** The desktop shell can reveal the transcript in the OS file manager. */
  reveal: boolean;
  /** At least one other container (a section or the original project) exists. */
  moveTargets: boolean;
  /** The phone sheet offers explicit steps inside a manually ordered container. */
  moveSteps: boolean;
}

/**
 * Group order is fixed: how the session sits in the list, how to open or
 * reference it, what it can produce, and finally how it leaves. Destructive
 * rows stay together at the bottom, with the reversible archive before the
 * irreversible delete.
 *
 * An archived conversation keeps only the actions that still apply from the
 * archive: rename, opening, derivation and lifecycle. Pin, move and unread are
 * hidden because the row is not in the sidebar; pinning it would look like a
 * no-op until it is restored.
 */
export function buildSessionMenuGroups({
  sheet,
  archived,
  unread,
  find,
  reveal,
  moveTargets,
  moveSteps,
}: SessionMenuCapabilities): SessionMenuGroup[] {
  const session: SessionMenuAction[] = ['rename'];
  if (!archived) {
    session.push('pin');
    if (sheet && moveSteps) session.push('move-up', 'move-down');
    if (moveTargets) session.push('move-targets');
    if (unread) session.push('unread');
  }

  const open: SessionMenuAction[] = [];
  if (find) open.push('find');
  if (!sheet) open.push('new-window');
  if (reveal) open.push('reveal');
  open.push('copy-id');

  const derive: SessionMenuAction[] = ['fork'];
  if (!sheet) derive.push('export');

  const groups: SessionMenuGroup[] = [
    { key: 'session', actions: session },
    { key: 'open', actions: open },
    { key: 'derive', actions: derive },
    { key: 'lifecycle', actions: ['archive', 'delete'] },
  ];
  // A capability may empty a group on a future surface; the renderer derives
  // separators from this list, so an empty group must not leave a stray line.
  return groups.filter((group) => group.actions.length > 0);
}
