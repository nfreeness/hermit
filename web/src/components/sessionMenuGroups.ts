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
  | 'move-to-project'
  | 'move-to-section'
  | 'unread'
  | 'find'
  | 'new-window'
  | 'reveal'
  | 'copy-id'
  | 'fork'
  | 'export'
  | 'archive'
  | 'delete';

type SessionMenuGroupKey = 'session' | 'open' | 'derive' | 'lifecycle';

interface SessionMenuGroup {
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
  /** The runtime can relocate the session into another sidebar project. */
  moveToProject: boolean;
  /** The surface can place the session in or remove it from a custom section. */
  moveToSection: boolean;
  /** The phone sheet offers explicit steps inside a manually ordered container. */
  moveSteps: boolean;
  /** The backend can rename a conversation. */
  rename: boolean;
  /** The backend can fork a conversation from a point in its transcript. */
  fork: boolean;
  /** The backend can archive a conversation. */
  archive: boolean;
  /** The backend can delete a conversation and its transcript. */
  delete: boolean;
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
  moveToProject,
  moveToSection,
  moveSteps,
  rename,
  fork,
  archive,
  delete: canDelete,
}: SessionMenuCapabilities): SessionMenuGroup[] {
  const session: SessionMenuAction[] = [];
  if (!archived) session.push('pin');
  if (rename) session.push('rename');
  if (!archived) {
    if (sheet && moveSteps) session.push('move-up', 'move-down');
    if (moveToProject) session.push('move-to-project');
    if (moveToSection) session.push('move-to-section');
    if (unread) session.push('unread');
  }

  const open: SessionMenuAction[] = [];
  if (find) open.push('find');
  open.push('copy-id');
  if (reveal) open.push('reveal');
  if (!sheet) open.push('new-window');

  const derive: SessionMenuAction[] = [];
  if (fork) derive.push('fork');
  if (!sheet) derive.push('export');

  const lifecycle: SessionMenuAction[] = [];
  if (archive) lifecycle.push('archive');
  if (canDelete) lifecycle.push('delete');

  const groups: SessionMenuGroup[] = [
    { key: 'session', actions: session },
    { key: 'open', actions: open },
    { key: 'derive', actions: derive },
    { key: 'lifecycle', actions: lifecycle },
  ];
  // A capability may empty a group on a future surface; the renderer derives
  // separators from this list, so an empty group must not leave a stray line.
  return groups.filter((group) => group.actions.length > 0);
}
