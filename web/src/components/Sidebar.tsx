import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  reorderSubsequence,
  type AgentBackend,
  type AgentBackendInfo,
  type ProjectInfo,
  type SessionSortMode,
  type SessionSummary,
  type SidebarSection,
} from '@hermit/protocol';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CheckIcon,
  ClockIcon,
  CompassIcon,
  EllipsisIcon,
  FolderInputIcon,
  FolderOpenIcon,
  FolderIcon,
  FolderPlusIcon,
  HandIcon,
  LoaderCircleIcon,
  PencilLineIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  SquarePenIcon,
  SettingsIcon,
  DownloadIcon,
} from './Icons';
import { SidebarNav, type SidebarNavItem } from './sidebar/SidebarNav';
import { EngineMark } from './EngineMark';
import { ProjectMenu } from './ProjectMenu';
import { Collapse } from './ui/Collapse';
import { VirtualList } from './ui/VirtualList';
import { SectionMenu } from './SectionMenu';
import { SectionNameDialog } from './SectionNameDialog';
import { SessionMenu } from './SessionMenu';
import { SidebarBlankMenu } from './SidebarBlankMenu';
import { SidebarMenu } from './SidebarMenu';
import { hiddenGroupAttention, isUnseenExternalWaiting, sessionStatus, type GroupAttention } from '../state/attention';
import { Tip } from './ui/Tooltip';
import { TipGroup, TipItem } from './ui/TooltipGroup';
import { Kbd } from './ui/Kbd';
import { useHeldModifier, useShortcutLabel } from '../shortcuts/useShortcut';
import type { ShortcutModifierKey } from '../shortcuts/hints';
import { ScrollingText } from './sidebar/ScrollingText';
import { SessionHoverCard } from './sidebar/SessionHoverCard';
import { ProjectHoverCard } from './sidebar/ProjectHoverCard';
import { sessionCardStatus, sessionRowActivity } from './sidebar/sessionCard';
import { HoverCard } from './ui/HoverCard';
import { HoverCardGroupProvider, useHoverCardGroupHost } from './ui/HoverCardGroup';
import { useServerHome } from '../state/serverHome';
import {
  buildSidebarSections,
  orderSidebarBlocks,
  type ActivityBucket,
  type ActivitySection,
  type SidebarBlock,
} from './sidebar/grouping';
import { insertAtAnchor } from './sidebar/order';
import {
  arrivalStateMatches,
  newSessionIds,
  planSidebarAction,
  resolveArrivalTarget,
  type SidebarArrivalTarget,
  type SidebarMotionAction,
} from './sidebar/motion';
import { abbreviateHome, hasMergedSources, projectForPath, projectMembership } from '../utils/projectPaths';
import type { SidebarMode } from './sidebar/mode';
import { Brand } from './Brand';
import { MobileRootHeader } from './mobile/MobileShell';
import { HistoryControls } from './layout/HistoryControls';
import { isDevBuild } from '../env';
import { SidebarToggle } from './layout/SidebarToggle';
import { useOverlayBack } from '../utils/overlayBack';
import { writeSessionDrag } from '../utils/sessionDrag';
import { formatSessionListTime } from '../utils/time';
import {
  useSessionEntity,
  useSessionRunActivity,
  useSessionRunSignal,
  useSessionStructureVersion,
} from '../state/clientStoreHooks';
import type { SessionRunSignal } from '../state/clientStoreHooks';
import { useClientStores } from '../state/clientStoreContext';
import { browserLocalStorage, browserSessionStorage, writeJson } from '../state/viewStorage';
import { t } from '@lingui/core/macro';
import {
  loadActivitySections,
  loadCustomCollapsed,
  loadExpanded,
  loadPhoneOpen,
  loadSections,
  SIDEBAR_STATE_KEYS,
  type SectionKey,
  type StoredPhoneOpen,
} from './sidebar/persistence';

type SessionContainer = { kind: 'project'; id: string } | { kind: 'section'; id: string };

const ACTIVITY_DWELL_MS = 650;

/**
 * Slow one row's live step down enough to read. The first text shows
 * immediately; a replacement waits until the current text has been visible for
 * `dwellMs`, and clearing is immediate so a finished run never leaves its last
 * label under a stopped spinner.
 */
function useDwelledActivityValue(value: string | null, dwellMs = ACTIVITY_DWELL_MS): string | null {
  const [shown, setShown] = useState<string | null>(value);
  const shownRef = useRef<string | null>(shown);
  const valueRef = useRef(value);
  const sinceRef = useRef(Date.now());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  valueRef.current = value;

  useEffect(() => {
    if (value === shownRef.current) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      return;
    }
    if (value === null || shownRef.current === null) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      shownRef.current = value;
      sinceRef.current = Date.now();
      setShown(value);
      return;
    }
    if (timerRef.current !== null) return;
    const visibleFor = Date.now() - sinceRef.current;
    timerRef.current = setTimeout(
      () => {
        timerRef.current = null;
        const next = valueRef.current;
        if (next === shownRef.current) return;
        shownRef.current = next;
        sinceRef.current = Date.now();
        setShown(next);
      },
      Math.max(0, dwellMs - visibleFor),
    );
  }, [value, dwellMs]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  return shown;
}

/** A container a conversation row can be dropped into. */
export type SidebarSessionTarget = SessionContainer | { kind: 'pinned' };

/**
 * A drag only identifies what is moving. The list keeps its rendered order for
 * the whole gesture; the insertion line is the only thing that follows the
 * pointer, and the order is computed once on drop. A `reference` drag has no
 * insertion target at all: it only carries a conversation to the composer, so
 * every reorder handler ignores it.
 */
type DragState =
  | { kind: 'project'; id: string }
  | { kind: 'block'; id: string }
  | { kind: 'session'; id: string; container: SidebarSessionTarget }
  | { kind: 'reference'; id: string };

/**
 * Where the dragged item would be inserted: next to an anchor row/block, or at
 * the top of a container when `anchorId` is null.
 */
type DropTarget =
  | { kind: 'session'; container: SidebarSessionTarget; anchorId: string | null; after: boolean }
  | { kind: 'block'; anchorId: string; after: boolean }
  | { kind: 'project'; anchorId: string; after: boolean };

/** A frozen row boundary for top-level block/project drag resolution. */
interface BoundaryItem {
  id: string;
  top: number;
  bottom: number;
}

function sameTarget(a: SidebarSessionTarget, b: SidebarSessionTarget): boolean {
  if (a.kind === 'pinned') return b.kind === 'pinned';
  if (a.kind === 'section') return b.kind === 'section' && a.id === b.id;
  return b.kind === 'project' && a.id === b.id;
}

function sameDropTarget(a: DropTarget, b: DropTarget): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'session') {
    return (
      b.kind === 'session' && sameTarget(a.container, b.container) && a.anchorId === b.anchorId && a.after === b.after
    );
  }
  return b.kind === a.kind && a.anchorId === b.anchorId && a.after === b.after;
}

interface MenuState {
  session: SessionSummary;
  x: number;
  y: number;
  /** `x` is the anchor's right edge; the menu grows leftwards. */
  alignRight?: boolean;
}

interface ProjectMenuState {
  project: ProjectInfo;
  x: number;
  y: number;
}

interface PlusMenuState {
  top: number;
  right: number;
  /** Arrow offset from the menu's left edge, under the plus button. */
  arrow: number;
}

const PLUS_MENU_WIDTH = 208;

/**
 * Long enough that ⌘C / ⌘V does not flash the row numbers, short enough that a
 * deliberate hold still feels immediate.
 */
const HINT_REVEAL_DELAY_MS = 500;

/* Sidebar motion timings: the fade is fixed at 140ms; arrival cues match the
   row/title animation lengths plus a small timeout margin. */
const LEAVE_GHOST_FADE_MS = 140;
const LEAVE_GHOST_FALLBACK_MS = 80;
const ARRIVAL_PENDING_TIMEOUT_MS = 500;
const ROW_ARRIVING_TIMEOUT_MS = 260;
const TITLE_ARRIVING_TIMEOUT_MS = 600;
const ROW_ARRIVING_CLASS = 'sidebar-row-arriving';
const TITLE_ARRIVING_CLASS = 'sidebar-title-arriving';
const ROW_ARRIVING_ANIMATION = 'sidebar-row-in';
const TITLE_ARRIVING_ANIMATION = 'sidebar-title-in';

interface TransientVisual {
  cleanup: () => void;
}

interface PendingArrival {
  sessionId: string;
  action: 'pin' | 'unpin';
  timer: number;
}

interface PendingShowAll {
  path: string;
  previousIds: Set<string>;
}

function reducedMotionRequested(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function rectsIntersect(a: DOMRect, b: { left: number; top: number; right: number; bottom: number }): boolean {
  return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
}

/**
 * The runtime mark sits in the project row's 15px folder box. The slot stays
 * 15px so the title's left edge never moves; the glyph inside is clearly
 * smaller than the folder so the session level reads below the project level,
 * and Codex's dense flower takes another step down so it does not read heavier
 * than Claude's hollow face.
 */
const SESSION_ENGINE_MARK_SIZE = 12;
const SESSION_ENGINE_MARK_CODEX_SIZE = 11;

function SessionEngineMark({
  backend,
  running = false,
}: {
  backend: AgentBackend | null | undefined;
  running?: boolean;
}) {
  return (
    <span className={`session-engine-slot${running ? ' running' : ''}`}>
      <EngineMark
        backend={backend}
        size={backend === 'codex' ? SESSION_ENGINE_MARK_CODEX_SIZE : SESSION_ENGINE_MARK_SIZE}
        className="session-engine-mark"
      />
    </span>
  );
}

/**
 * The held-modifier flag lives in this leaf instead of the list: pressing ⌘
 * for copy or paste toggles one class, not a render of every session row.
 */
function HintModifierSync({ modifier }: { modifier: ShortcutModifierKey | null }) {
  const held = useHeldModifier(modifier);
  useEffect(() => {
    if (!held) {
      document.body.classList.remove('hints-held');
      return;
    }
    const timer = window.setTimeout(() => {
      document.body.classList.add('hints-held');
    }, HINT_REVEAL_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      document.body.classList.remove('hints-held');
    };
  }, [held]);
  return null;
}

interface Props {
  projects: ProjectInfo[];
  /** Registered runtimes; the session menu reads their declared features. */
  backends: AgentBackendInfo[] | null;
  projectOrder: string[];
  pinnedOrder: string[];
  sessionSortMode: SessionSortMode;
  projectSessionOrder: Record<string, string[]>;
  sidebarSections: SidebarSection[];
  /** Saved top-level order of 置顶, 项目 and custom sections. */
  sidebarBlockOrder: string[];
  activeProjectPath: string | null;
  activeSessionId: string | null;
  /** The chat pane is the empty new-conversation page, so 新建会话 is current. */
  newChatActive?: boolean;
  runningSessionIds: Set<string>;
  /** The list the window is showing; shared with the number shortcuts. */
  mode: SidebarMode;
  onToggleMode: () => void;
  /** Built by App from the same list so shortcut order matches render order. */
  activitySections: ActivitySection[];
  /** Slot label per session id, for the first nine rows of the active view. */
  sessionShortcutHints: ReadonlyMap<string, string>;
  /** The modifier that reveals those labels; null when the row is unbound. */
  sessionShortcutModifier: ShortcutModifierKey | null;
  draftSessionIds: Set<string>;
  /** The conversation whose composer is on screen; its pencil would duplicate
      the input the user is already looking at. Null shows every draft mark. */
  draftHiddenSessionId?: string | null;
  queuedCounts: Record<string, number>;
  pendingCounts: Record<string, number>;
  /** Conversations that finished while the user was elsewhere. */
  unreadSessionIds: Set<string>;
  /** Bumped by the rename shortcut to put the active row into edit mode. */
  renameRequest?: number;
  open: boolean;
  onClose: () => void;
  /** Dock/undock the main sidebar from its own top bar. */
  onToggleSidebar?: () => void;
  /** The docked column is currently collapsed to zero width. */
  collapsed?: boolean;
  /** Back/forward for the chat surface while the sidebar column is docked. */
  showHistory?: boolean;
  /** Hover intent for the title bar peek; only set while the peek sheet is open. */
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
  /** Phone root page: a large title instead of the wordmark, long-press opens
      the session action sheet, and the hover pin/archive buttons stay hidden. */
  page?: boolean;
  /** Show the runtime mark before each session title; off collapses the icon column. */
  showRuntimeIcons?: boolean;
  /** Opens the global conversation search palette. */
  onOpenSearch: () => void;
  onSelectSession: (session: SessionSummary) => void;
  onNewChat: (projectPath: string) => void;
  /** New chat in the active project, keeping a merged source's real cwd. */
  onNewChatActive: () => void;
  onAddProject: () => void;
  onRemoveProject: (project: ProjectInfo) => void;
  onRenameProject: (project: ProjectInfo, name: string) => void;
  onOpenProject: (project: ProjectInfo) => void;
  /** Opens the merge dialog with this project as the source. */
  onMergeProject: (project: ProjectInfo) => void;
  onReorderProjects: (order: string[]) => void;
  onReorderPinned: (order: string[]) => void;
  onReorderProjectSessions: (path: string, order: string[]) => void;
  onReorderSectionSessions: (sectionId: string, order: string[]) => void;
  /** Persists the dragged top-level block order. */
  onReorderBlocks: (order: string[]) => void;
  onSaveSessionSortMode: (mode: SessionSortMode) => void;
  onCreateSection: (name: string, session?: SessionSummary) => void;
  onRenameSection: (sectionId: string, name: string) => void;
  onDeleteSection: (sectionId: string) => void;
  onMoveSessionToSection: (session: SessionSummary, sectionId: string) => void;
  onMoveSessionToProject: (session: SessionSummary) => void;
  /** Native relocation to another sidebar project. */
  onRelocateSession?: (session: SessionSummary, projectPath: string) => void;
  /** Expand and scroll to the session after a native relocation. */
  relocateReveal?: { sessionId: string; projectPath: string; nonce: number } | null;
  /** Cross-container drag: move membership and place the row in the target. */
  onMoveSessionToContainer: (session: SessionSummary, target: SidebarSessionTarget, order: string[]) => void;
  onRename: (session: SessionSummary, title: string) => void;
  onTogglePin: (session: SessionSummary) => void;
  onToggleUnread: (session: SessionSummary) => void;
  onToggleArchive: (session: SessionSummary) => void;
  onDelete: (session: SessionSummary) => void;
  onCopyId: (session: SessionSummary) => void;
  onRevealFile: (session: SessionSummary) => void;
  onOpenInNewWindow: (session: SessionSummary) => void;
  onFork: (session: SessionSummary) => void;
  onExportMarkdown: (session: SessionSummary) => void;
  onExportHtml: (session: SessionSummary) => void;
  /** Configurable top-level destinations (扩展 / 用量 / 远程连接). */
  /** Whether the conversation row for the active session is highlighted. */
  highlightActiveSession?: boolean;
  navItems?: readonly SidebarNavItem[];
  navOrder?: readonly string[];
  navHidden?: ReadonlySet<string>;
  onSaveNav?: (order: string[], hidden: string[]) => void;
  settingsActive?: boolean;
  onOpenSettings?: () => void;
  onOpenSettingsPreload?: () => void;
  /** Bottom-right update action, present only while the shell has an update. */
  updateAction?: {
    label: string;
    tone?: 'accent' | 'success' | 'danger';
    progress?: number;
    onClick: () => void;
  } | null;
}

/**
 * One session row. The list builds sections from the structure snapshot; each
 * row subscribes to its own session entity, so a row-local update (streamed
 * preview, activity, message count) re-renders only this row.
 */
function SidebarRowHost({
  session,
  options,
  render,
}: {
  session: SessionSummary;
  options?: { pinned?: boolean; activity?: boolean; container?: SessionContainer };
  render: (
    session: SessionSummary,
    options?: { pinned?: boolean; activity?: boolean; container?: SessionContainer },
    runActivity?: string | null,
    runSignal?: SessionRunSignal,
  ) => ReactNode;
}) {
  const live = useSessionEntity(session.id) ?? session;
  const rawActivity = useSessionRunActivity(session.id);
  const runActivity = useDwelledActivityValue(rawActivity);
  const runSignal = useSessionRunSignal(session.id);
  return <>{render(live, options, runActivity, runSignal)}</>;
}

export function Sidebar({
  projects,
  backends,
  projectOrder,
  pinnedOrder,
  sessionSortMode,
  projectSessionOrder,
  sidebarSections,
  sidebarBlockOrder,
  activeProjectPath,
  activeSessionId,
  newChatActive = false,
  runningSessionIds,
  mode,
  onToggleMode,
  activitySections,
  sessionShortcutHints,
  sessionShortcutModifier,
  draftSessionIds,
  draftHiddenSessionId = null,
  queuedCounts,
  pendingCounts,
  unreadSessionIds,
  renameRequest = 0,
  open,
  onClose,
  onToggleSidebar,
  collapsed = false,
  showHistory = false,
  onPointerEnter,
  onPointerLeave,
  page = false,
  showRuntimeIcons = true,
  onOpenSearch,
  onSelectSession,
  onNewChat,
  onNewChatActive,
  onAddProject,
  onRemoveProject,
  onRenameProject,
  onOpenProject,
  onMergeProject,
  onReorderProjects,
  onReorderPinned,
  onReorderProjectSessions,
  onReorderSectionSessions,
  onReorderBlocks,
  onSaveSessionSortMode,
  onCreateSection,
  onRenameSection,
  onDeleteSection,
  onMoveSessionToSection,
  onMoveSessionToProject,
  onRelocateSession,
  relocateReveal,
  onMoveSessionToContainer,
  onRename,
  onTogglePin,
  onToggleUnread,
  onToggleArchive,
  onDelete,
  onCopyId,
  onRevealFile,
  onOpenInNewWindow,
  onFork,
  onExportMarkdown,
  onExportHtml,
  highlightActiveSession = true,
  navItems = [],
  navOrder = [],
  navHidden = new Set<string>(),
  onSaveNav,
  settingsActive = false,
  onOpenSettings,
  onOpenSettingsPreload,
  updateAction = null,
}: Props) {
  // Read through a ref inside callbacks so a mount-time effect cleanup does
  // not keep the first render's session list reachable. The array comes from
  // the store and is keyed by the primitive structure version.
  const sessionsStore = useClientStores().sessions;
  const structureVersion = useSessionStructureVersion();
  const sessionsRef = useRef(sessionsStore.getStructureSnapshot());
  sessionsRef.current = sessionsStore.getStructureSnapshot();
  const hoverCardGroup = useHoverCardGroupHost();
  const serverHome = useServerHome();
  const searchShortcut = useShortcutLabel('search-conversations');
  const activityShortcut = useShortcutLabel('toggle-activity-view');
  const [expanded, setExpanded] = useState<Set<string>>(() =>
    loadExpanded(browserSessionStorage(), browserLocalStorage()),
  );
  // A phone opens exactly one project at a time and keeps the choice in its own
  // device key; the desktop's multi-project set is untouched. A stored `null`
  // means "all collapsed", so presence is part of the value.
  const phoneInitial = useRef<StoredPhoneOpen | null>(null);
  if (!phoneInitial.current) {
    phoneInitial.current = loadPhoneOpen(browserSessionStorage(), browserLocalStorage());
  }
  const [phoneOpen, setPhoneOpen] = useState<string | null>(phoneInitial.current.value);
  const [sectionsOpen, setSectionsOpen] = useState<Record<SectionKey, boolean>>(() =>
    loadSections(browserSessionStorage(), browserLocalStorage()),
  );
  const [activityOpen, setActivityOpen] = useState<Record<ActivityBucket, boolean>>(() =>
    loadActivitySections(browserSessionStorage(), browserLocalStorage()),
  );
  const [showAll, setShowAll] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [projectMenu, setProjectMenu] = useState<ProjectMenuState | null>(null);
  // The phone's plus consolidates 新建会话 and 添加项目 into one anchored menu,
  // leaving room for a future 扫一扫 entry without widening the nav bar.
  const [plusMenu, setPlusMenu] = useState<PlusMenuState | null>(null);
  // The phone plus opens an anchored menu over the list: back closes it first.
  useOverlayBack(plusMenu !== null, () => setPlusMenu(null));
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renamingProject, setRenamingProject] = useState<string | null>(null);
  const [projectRenameValue, setProjectRenameValue] = useState('');
  const [drag, setDrag] = useState<DragState | null>(null);
  // Every drop shows an insertion line at the prospective position. Nothing
  // in the list moves until the pointer is released.
  const [dropTarget, setDropTargetState] = useState<DropTarget | null>(null);
  const [customCollapsed, setCustomCollapsed] = useState<Set<string>>(() =>
    loadCustomCollapsed(browserSessionStorage(), browserLocalStorage()),
  );
  // Only a real change writes the device default. Mounting a window and
  // restoring its saved state must not overwrite the last layout; navigation
  // after mount is a change and is part of what a restart restores.
  const dirtyExpanded = useRef(false);
  const dirtySections = useRef(false);
  const dirtyCustomCollapsed = useRef(false);
  const dirtyActivity = useRef(false);
  const dirtyPhoneOpen = useRef(false);
  const [sidebarMenu, setSidebarMenu] = useState<{ x: number; y: number } | null>(null);
  const [blankMenu, setBlankMenu] = useState<{ x: number; y: number } | null>(null);
  const [sectionMenu, setSectionMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [sectionDialog, setSectionDialog] = useState<
    { mode: 'create'; session?: SessionSummary } | { mode: 'rename'; id: string; name: string } | null
  >(null);
  // Drag events can arrive in the same task as dragstart, before React commits
  // the state update. Refs keep the live drag usable in that window.
  const dragRef = useRef<DragState | null>(null);
  // Chromium re-dispatches pointerover/pointerenter after dragend; that
  // synthetic event must not arm a hover card until the pointer really moves.
  const suppressHoverAfterDragRef = useRef(false);
  const onSidebarPointerOverCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (suppressHoverAfterDragRef.current) {
      event.stopPropagation();
      return;
    }
    hoverCardGroup.onPointerOverCapture(event);
  };
  const onSidebarPointerOutCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (suppressHoverAfterDragRef.current) {
      const target = event.target;
      const related = event.relatedTarget;
      const movedWithinTarget = target instanceof Node && related instanceof Node && target.contains(related);
      if (!movedWithinTarget) suppressHoverAfterDragRef.current = false;
    }
    hoverCardGroup.onPointerOutCapture(event);
  };
  const onSidebarPointerMoveCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (suppressHoverAfterDragRef.current && (event.movementX !== 0 || event.movementY !== 0)) {
      suppressHoverAfterDragRef.current = false;
    }
  };
  const dropTargetRef = useRef<DropTarget | null>(null);
  // Rendered block/project rows are frozen for the whole gesture, so their
  // rectangles are measured once per scroll position instead of on every
  // dragover event (which would query the DOM and force layout each frame).
  const blockRectsRef = useRef<{ scrollTop: number; items: BoundaryItem[] } | null>(null);
  const projectRectsRef = useRef<{ scrollTop: number; items: BoundaryItem[] } | null>(null);
  const renameRef = useRef<HTMLInputElement | null>(null);
  const projectRenameRef = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Touch long-press on a session row. A phone has no right-click; holding the
  // row opens the same action sheet the detail header's "…" uses.
  const longPressRef = useRef<{ timer: number; x: number; y: number } | null>(null);
  // The finger is still down when the sheet opens. Its compatibility click
  // lands wherever the sheet now covers, so swallow that one click before it
  // can hit an action row.
  const clickSwallowRef = useRef<{
    click: (event: MouseEvent) => void;
    pointerdown: () => void;
  } | null>(null);
  // Once the list is scrolled away from the top,
  // the fixed 新建会话 row is separated by a gradient mask, not a hairline.
  const [scrolled, setScrolled] = useState(false);
  // Same fade at the other end while rows still continue under the footer.
  const [moreBelow, setMoreBelow] = useState(false);

  const arrivalAnimationsRef = useRef<TransientVisual[]>([]);
  const showAllAnimationsRef = useRef<TransientVisual[]>([]);
  const leaveGhostsRef = useRef<TransientVisual[]>([]);
  const pendingArrivalRef = useRef<PendingArrival | null>(null);
  const pendingShowAllRef = useRef<PendingShowAll | null>(null);

  const clearVisualList = (list: TransientVisual[]) => {
    for (const entry of [...list]) entry.cleanup();
  };

  const clearPendingArrival = () => {
    const pending = pendingArrivalRef.current;
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pendingArrivalRef.current = null;
  };

  const clearLeaveGhosts = () => {
    clearVisualList(leaveGhostsRef.current);
  };

  const startTransient = (
    list: TransientVisual[],
    element: HTMLElement,
    className: string,
    animationName: string,
    timeoutMs: number,
  ) => {
    element.classList.remove(className);
    // Re-adding the same class in one task would not restart the keyframes.
    void element.offsetWidth;
    element.classList.add(className);
    let timer = 0;
    let entry: TransientVisual;
    const cleanup = () => {
      element.classList.remove(className);
      element.removeEventListener('animationend', onAnimationEnd);
      window.clearTimeout(timer);
      const index = list.indexOf(entry);
      if (index >= 0) list.splice(index, 1);
    };
    const onAnimationEnd = (event: Event) => {
      if ((event as AnimationEvent).animationName !== animationName) return;
      cleanup();
    };
    timer = window.setTimeout(cleanup, timeoutMs);
    element.addEventListener('animationend', onAnimationEnd);
    entry = { cleanup };
    list.push(entry);
  };

  const isMotionVisible = (element: HTMLElement): boolean => {
    const scroller = scrollRef.current;
    if (!scroller?.contains(element)) return false;
    const sidebar = element.closest<HTMLElement>('.sidebar');
    if (!sidebar) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    if (!rectsIntersect(rect, sidebar.getBoundingClientRect())) return false;
    if (!rectsIntersect(rect, scroller.getBoundingClientRect())) return false;
    if (!rectsIntersect(rect, { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight })) return false;
    if (element.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
    return window.getComputedStyle(element).visibility !== 'hidden';
  };

  const isArrivingRowVisible = (wrap: HTMLElement): boolean => {
    if (!isMotionVisible(wrap)) return false;
    const collapse = wrap.closest('.collapse');
    return !collapse?.classList.contains('closing') && !collapse?.hasAttribute('hidden');
  };

  const resolveRowWrap = (sessionId: string, rowEl?: HTMLElement | null): HTMLElement | null => {
    const scroller = scrollRef.current;
    if (!scroller) return null;
    if (rowEl && scroller.contains(rowEl)) {
      const row = rowEl.querySelector<HTMLElement>('.session-row[data-session-id]');
      if (row?.dataset.sessionId === sessionId) return rowEl;
    }
    const selector = `.session-row[data-session-id="${CSS.escape(sessionId)}"]`;
    const wrap = scroller.querySelector<HTMLElement>(selector)?.closest<HTMLElement>('.session-row-wrap') ?? null;
    return wrap && scroller.contains(wrap) ? wrap : null;
  };

  const captureLeaveGhost = (sessionId: string, rowEl?: HTMLElement | null) => {
    if (reducedMotionRequested()) return;
    const wrap = resolveRowWrap(sessionId, rowEl);
    if (!wrap || !isMotionVisible(wrap)) return;
    const rect = wrap.getBoundingClientRect();
    clearLeaveGhosts();
    const ghost = document.createElement('div');
    ghost.className = 'sidebar-leave-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    ghost.setAttribute('inert', '');
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    const clone = wrap.cloneNode(true) as HTMLElement;
    const nodes: Element[] = [clone, ...Array.from(clone.querySelectorAll('*'))];
    for (const node of nodes) {
      const style = (node as HTMLElement).style;
      if (style) {
        style.setProperty('animation', 'none');
        style.setProperty('transition', 'none');
      }
      node.removeAttribute('data-session-id');
      node.removeAttribute('id');
      node.removeAttribute('draggable');
    }
    ghost.appendChild(clone);
    document.body.appendChild(ghost);
    let timer = 0;
    let entry: TransientVisual;
    const cleanup = () => {
      window.clearTimeout(timer);
      ghost.removeEventListener('animationend', onAnimationEnd);
      ghost.remove();
      const index = leaveGhostsRef.current.indexOf(entry);
      if (index >= 0) leaveGhostsRef.current.splice(index, 1);
    };
    const onAnimationEnd = (event: Event) => {
      if (event.target !== ghost) return;
      cleanup();
    };
    timer = window.setTimeout(cleanup, LEAVE_GHOST_FADE_MS + LEAVE_GHOST_FALLBACK_MS);
    ghost.addEventListener('animationend', onAnimationEnd);
    entry = { cleanup };
    leaveGhostsRef.current.push(entry);
  };

  const scheduleArrival = (sessionId: string, action: 'pin' | 'unpin') => {
    clearPendingArrival();
    clearVisualList(arrivalAnimationsRef.current);
    const timer = window.setTimeout(() => {
      if (pendingArrivalRef.current?.timer === timer) pendingArrivalRef.current = null;
    }, ARRIVAL_PENDING_TIMEOUT_MS);
    pendingArrivalRef.current = { sessionId, action, timer };
  };

  /**
   * Wrap a sidebar row action: pre-check against the newest structure snapshot,
   * clone the row into a fading ghost, record the arrival target for the next
   * structure commit, then run the original callback. A no-op just runs it.
   */
  const runSidebarAction = (
    session: SessionSummary,
    action: SidebarMotionAction,
    rowEl: HTMLElement | null | undefined,
    run: () => void,
  ) => {
    const latest = sessionsRef.current.find((item) => item.id === session.id) ?? session;
    const plan = planSidebarAction(latest, action, mode);
    if (!plan.valid) {
      run();
      return;
    }
    if (!reducedMotionRequested()) {
      if (plan.leave) captureLeaveGhost(latest.id, rowEl);
      if (plan.arrival && action !== 'archive') scheduleArrival(latest.id, action);
    }
    run();
  };

  const arrivalRowWrap = (scope: ParentNode | null, sessionId: string): HTMLElement | null => {
    if (!scope) return null;
    const selector = `.session-row[data-session-id="${CSS.escape(sessionId)}"]`;
    const wrap = scope.querySelector<HTMLElement>(selector)?.closest<HTMLElement>('.session-row-wrap') ?? null;
    const scroller = scrollRef.current;
    return wrap && scroller?.contains(wrap) ? wrap : null;
  };

  const resolveArrivalElements = (
    target: SidebarArrivalTarget,
    sessionId: string,
  ): { row: HTMLElement | null; head: HTMLElement | null } => {
    const scroller = scrollRef.current;
    if (!scroller || !target) return { row: null, head: null };
    if (target.kind === 'pinned') {
      const section = scroller.querySelector<HTMLElement>('.sidebar-section[data-block-id="@pinned"]');
      return {
        row: arrivalRowWrap(section, sessionId),
        head: section?.querySelector<HTMLElement>(':scope > .section-head') ?? null,
      };
    }
    if (target.kind === 'section') {
      const section = scroller.querySelector<HTMLElement>(
        `.sidebar-section.custom-section[data-block-id="${CSS.escape(target.id)}"]`,
      );
      return {
        row: arrivalRowWrap(section, sessionId),
        head: section?.querySelector<HTMLElement>(':scope > .section-head') ?? null,
      };
    }
    if (target.kind === 'projects') {
      return {
        row: null,
        head: scroller.querySelector<HTMLElement>('.sidebar-section[data-block-id="@projects"] > .section-head'),
      };
    }
    const group = scroller.querySelector<HTMLElement>(`.project-group[data-project-path="${CSS.escape(target.path)}"]`);
    if (group) {
      return {
        row: arrivalRowWrap(group, sessionId),
        head: group.querySelector<HTMLElement>(':scope > .project-row'),
      };
    }
    // The project group is unmounted while the projects block is closed; the
    // projects section head is still the visible container.
    return {
      row: null,
      head: scroller.querySelector<HTMLElement>('.sidebar-section[data-block-id="@projects"] > .section-head'),
    };
  };

  // Structure commits run optimistically before the response; consume the
  // single pending arrival once and highlight only what the DOM actually has.
  useLayoutEffect(() => {
    const pending = pendingArrivalRef.current;
    if (!pending) return;
    clearPendingArrival();
    if (reducedMotionRequested()) return;
    const latest = sessionsRef.current.find((item) => item.id === pending.sessionId);
    if (!latest || !arrivalStateMatches(latest, pending.action)) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const target = resolveArrivalTarget({
      mode,
      action: pending.action,
      session: latest,
      sections: sidebarSections,
      projects,
      projectsMounted: Boolean(scroller.querySelector('.project-group')),
    });
    if (!target) return;
    clearVisualList(arrivalAnimationsRef.current);
    const { row, head } = resolveArrivalElements(target, pending.sessionId);
    if (row && isArrivingRowVisible(row)) {
      startTransient(
        arrivalAnimationsRef.current,
        row,
        ROW_ARRIVING_CLASS,
        ROW_ARRIVING_ANIMATION,
        ROW_ARRIVING_TIMEOUT_MS,
      );
    }
    if (head && isMotionVisible(head)) {
      startTransient(
        arrivalAnimationsRef.current,
        head,
        TITLE_ARRIVING_CLASS,
        TITLE_ARRIVING_ANIMATION,
        TITLE_ARRIVING_TIMEOUT_MS,
      );
    }
  }, [structureVersion]);

  // "显示全部" mounts more rows; only the newly rendered visible ones enter.
  useLayoutEffect(() => {
    const pending = pendingShowAllRef.current;
    if (!pending) return;
    pendingShowAllRef.current = null;
    if (reducedMotionRequested()) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const group = scroller.querySelector<HTMLElement>(
      `.project-group[data-project-path="${CSS.escape(pending.path)}"]`,
    );
    if (!group) return;
    const collapse = group.querySelector<HTMLElement>(':scope > .collapse');
    if (
      !collapse?.classList.contains('open') ||
      collapse.classList.contains('closing') ||
      collapse.hasAttribute('hidden')
    ) {
      return;
    }
    const rows = Array.from(group.querySelectorAll<HTMLElement>('.session-row[data-session-id]'));
    const byId = new Map<string, HTMLElement>();
    const ids: string[] = [];
    for (const row of rows) {
      const id = row.dataset.sessionId;
      if (!id || byId.has(id)) continue;
      byId.set(id, row);
      ids.push(id);
    }
    const added = newSessionIds(pending.previousIds, ids);
    clearVisualList(showAllAnimationsRef.current);
    for (const id of added) {
      const wrap = byId.get(id)?.closest<HTMLElement>('.session-row-wrap') ?? null;
      if (!wrap || !isArrivingRowVisible(wrap)) continue;
      startTransient(
        showAllAnimationsRef.current,
        wrap,
        ROW_ARRIVING_CLASS,
        ROW_ARRIVING_ANIMATION,
        ROW_ARRIVING_TIMEOUT_MS,
      );
    }
  }, [showAll]);

  // A ghost or cue belongs to the surface that started it; leaving it behind
  // would fade over a different view or a freshly mounted sidebar.
  useEffect(() => {
    clearLeaveGhosts();
  }, [mode, page, open, activeSessionId]);

  useEffect(() => {
    clearVisualList(arrivalAnimationsRef.current);
    clearVisualList(showAllAnimationsRef.current);
    clearPendingArrival();
    pendingShowAllRef.current = null;
  }, [mode]);

  useEffect(
    () => () => {
      clearLeaveGhosts();
      clearVisualList(arrivalAnimationsRef.current);
      clearVisualList(showAllAnimationsRef.current);
      clearPendingArrival();
      pendingShowAllRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!plusMenu) return;
    const close = () => setPlusMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
    };
  }, [plusMenu]);

  const sections = useMemo(
    () =>
      buildSidebarSections({
        projects,
        sessions: sessionsRef.current,
        projectOrder,
        pinnedOrder,
        sessionSortMode,
        projectSessionOrder,
        sidebarSections,
      }),
    [projects, structureVersion, projectOrder, pinnedOrder, sessionSortMode, projectSessionOrder, sidebarSections],
  );
  const hasActivity = activitySections.some((section) => section.sessions.length > 0);
  const projectNames = useMemo(() => projectMembership(projects), [projects]);
  // The rendered summary is the newest duplicate; a drag source that vanished
  // mid-gesture has no drop identity and must be ignored.
  const renderedSessions = useMemo(() => {
    const byId = new Map<string, SessionSummary>();
    for (const session of sections.pinned) byId.set(session.id, session);
    for (const section of sections.customSections) {
      for (const session of section.sessions) byId.set(session.id, session);
    }
    for (const section of sections.projects) {
      for (const session of section.sessions) byId.set(session.id, session);
    }
    return byId;
  }, [sections]);

  const toggleActivitySection = (bucket: ActivityBucket) => {
    dirtyActivity.current = true;
    setActivityOpen((current) => ({ ...current, [bucket]: !current[bucket] }));
  };
  // The rendered order stays fixed for the whole drag. These aliases keep the
  // drop handlers reading the same lists the pointer sees.
  const orderedPinned = sections.pinned;
  const orderedProjects = sections.projects;
  const allPaths = useMemo(() => orderedProjects.map((section) => section.project.path), [orderedProjects]);
  // The top-level rows: 置顶, 项目 and every custom section, interleaved in
  // the saved order. Missing blocks fall back to the historical layout.
  const blockList = useMemo(() => orderSidebarBlocks(sections, sidebarBlockOrder), [sections, sidebarBlockOrder]);
  // The rectangles are frozen for the gesture, but the rows are not: another
  // window can add a session, reorder a project or expand a group mid-drag.
  // Invalidate on any rendered-layout input so gap drops re-measure once
  // instead of resolving against a stale boundary.
  useEffect(() => {
    blockRectsRef.current = null;
    projectRectsRef.current = null;
  }, [sections, blockList, expanded, showAll]);
  const orderedBlocks = blockList;

  // The phone starts on the project the conversation belongs to unless it has
  // a stored choice. That choice (including "all collapsed") survives a
  // restart, so only a phone that has never chosen auto-opens a project.
  const phoneInitialized = useRef(false);
  useEffect(() => {
    if (!page || phoneInitialized.current || allPaths.length === 0) return;
    phoneInitialized.current = true;
    if (phoneInitial.current?.present) return;
    setPhoneOpen((current) => {
      if (activeProjectPath && allPaths.includes(activeProjectPath)) return activeProjectPath;
      if (current && allPaths.includes(current)) return current;
      return allPaths[0] ?? null;
    });
  }, [page, allPaths, activeProjectPath]);

  // Removing the open project must not leave the accordion pointing at a path
  // that no longer exists (which would render every project collapsed).
  // `null` is the user's explicit "all collapsed" and must survive a refresh:
  // a running conversation keeps rewriting the session list, and re-opening
  // its project on every update made the manual collapse look broken.
  useEffect(() => {
    if (!page || allPaths.length === 0) return;
    setPhoneOpen((current) => {
      if (current === null) return null;
      if (allPaths.includes(current)) return current;
      return activeProjectPath && allPaths.includes(activeProjectPath) ? activeProjectPath : (allPaths[0] ?? null);
    });
  }, [page, allPaths, activeProjectPath]);

  const lastActiveProjectRef = useRef(activeProjectPath);
  // The first resolved active project may be a restored session or the first
  // usable project, not a navigation. Like the desktop's expanded set, it must
  // not override a stored "all collapsed" choice.
  const phoneNavigationReady = useRef(false);
  useEffect(() => {
    if (!page) return;
    const previous = lastActiveProjectRef.current;
    lastActiveProjectRef.current = activeProjectPath;
    if (!phoneNavigationReady.current) {
      if (!activeProjectPath) return;
      phoneNavigationReady.current = true;
      return;
    }
    if (activeProjectPath && activeProjectPath !== previous && allPaths.includes(activeProjectPath)) {
      dirtyPhoneOpen.current = true;
      setPhoneOpen(activeProjectPath);
    }
  }, [page, activeProjectPath, allPaths]);

  useEffect(() => {
    if (!page) return;
    writeJson(browserSessionStorage(), SIDEBAR_STATE_KEYS.phoneOpen, phoneOpen);
    if (!dirtyPhoneOpen.current) return;
    dirtyPhoneOpen.current = false;
    writeJson(browserLocalStorage(), SIDEBAR_STATE_KEYS.phoneOpen, phoneOpen);
  }, [page, phoneOpen]);

  useEffect(() => {
    // The phone has its own accordion; writing this set would overwrite the
    // desktop default with a single project.
    if (page) return;
    const value = [...expanded];
    writeJson(browserSessionStorage(), SIDEBAR_STATE_KEYS.expanded, value);
    if (!dirtyExpanded.current) return;
    dirtyExpanded.current = false;
    writeJson(browserLocalStorage(), SIDEBAR_STATE_KEYS.expanded, value);
  }, [page, expanded]);

  useEffect(() => {
    writeJson(browserSessionStorage(), SIDEBAR_STATE_KEYS.sections, sectionsOpen);
    if (!dirtySections.current) return;
    dirtySections.current = false;
    writeJson(browserLocalStorage(), SIDEBAR_STATE_KEYS.sections, sectionsOpen);
  }, [sectionsOpen]);

  useEffect(() => {
    const value = [...customCollapsed];
    writeJson(browserSessionStorage(), SIDEBAR_STATE_KEYS.customCollapsed, value);
    if (!dirtyCustomCollapsed.current) return;
    dirtyCustomCollapsed.current = false;
    writeJson(browserLocalStorage(), SIDEBAR_STATE_KEYS.customCollapsed, value);
  }, [customCollapsed]);

  useEffect(() => {
    writeJson(browserSessionStorage(), SIDEBAR_STATE_KEYS.activity, activityOpen);
    if (!dirtyActivity.current) return;
    dirtyActivity.current = false;
    writeJson(browserLocalStorage(), SIDEBAR_STATE_KEYS.activity, activityOpen);
  }, [activityOpen]);

  const setCustomSectionOpen = (id: string, open: boolean) => {
    dirtyCustomCollapsed.current = true;
    setCustomCollapsed((current) => {
      const next = new Set(current);
      if (open) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // Restoring a window must not re-open the project it starts on: the user may
  // have collapsed it before quitting. The first resolved active project is
  // therefore restoration, not navigation. Later switches are navigation and
  // are part of the state a restart restores.
  const bootstrappedExpanded = useRef(false);
  useEffect(() => {
    if (page || !activeProjectPath) return;
    if (!bootstrappedExpanded.current) {
      bootstrappedExpanded.current = true;
      return;
    }
    dirtyExpanded.current = true;
    setExpanded((prev) => {
      if (prev.has(activeProjectPath)) return prev;
      const next = new Set(prev);
      next.add(activeProjectPath);
      return next;
    });
  }, [page, activeProjectPath]);

  useEffect(() => {
    if (!renameId) return;
    const timer = window.setTimeout(() => {
      renameRef.current?.focus();
      renameRef.current?.select();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [renameId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const sync = () => {
      setScrolled(el.scrollTop > 1);
      setMoreBelow(el.scrollHeight - el.scrollTop - el.clientHeight > 1);
    };
    sync();
    el.addEventListener('scroll', sync, { passive: true });
    // Content swaps (search results, project expansion) can move the list
    // without a scroll event, so re-check on resize too.
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    observer?.observe(el);
    // Observing the container alone misses lists that only get taller: the
    // container's own box is fixed by flex, so watch each section as well.
    const watchChildren = () => {
      if (!observer) return;
      for (const child of Array.from(el.children)) observer.observe(child);
    };
    watchChildren();
    // Rows stream in after mount; watching the list itself keeps the bottom
    // fade in step with a growing list without waiting for a scroll event.
    const mutations =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            sync();
            watchChildren();
          })
        : null;
    mutations?.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener('scroll', sync);
      observer?.disconnect();
      mutations?.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!renamingProject) return;
    const timer = window.setTimeout(() => {
      projectRenameRef.current?.focus();
      projectRenameRef.current?.select();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [renamingProject]);

  // The header action expands only when every project is
  // collapsed; as soon as one project is open it offers "collapse all".
  const allCollapsed = page ? phoneOpen === null : allPaths.length > 0 && allPaths.every((path) => !expanded.has(path));

  const isProjectOpen = (path: string) => (page ? phoneOpen === path : expanded.has(path));

  const toggleProject = (path: string) => {
    if (page) {
      // Accordion: opening one project closes the previous one.
      dirtyPhoneOpen.current = true;
      setPhoneOpen((current) => (current === path ? null : path));
    } else {
      dirtyExpanded.current = true;
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return next;
      });
    }
    // Re-opening a project starts from the compact 5-item view again.
    setShowAll((prev) => {
      if (!prev.has(path)) return prev;
      const next = new Set(prev);
      next.delete(path);
      return next;
    });
  };

  const toggleAll = () => {
    if (page) {
      dirtyPhoneOpen.current = true;
      setPhoneOpen(null);
      return;
    }
    dirtyExpanded.current = true;
    setExpanded(allCollapsed ? new Set(allPaths) : new Set());
  };

  const moveProjectBy = (path: string, delta: -1 | 1) => {
    const order = orderedProjects.map((section) => section.project.path);
    const index = order.indexOf(path);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= order.length) return;
    const next = [...order];
    [next[index], next[target]] = [next[target], next[index]];
    onReorderProjects(next);
  };

  const movePinnedBy = (id: string, delta: -1 | 1) => {
    const order = orderedPinned.map((session) => session.id);
    const index = order.indexOf(id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= order.length) return;
    const next = [...order];
    [next[index], next[target]] = [next[target], next[index]];
    onReorderPinned(next);
  };

  const setDropTarget = (next: DropTarget | null) => {
    const prev = dropTargetRef.current;
    if (!prev && !next) return;
    if (prev && next && sameDropTarget(prev, next)) return;
    dropTargetRef.current = next;
    setDropTargetState(next);
  };

  /**
   * The floating copy under the pointer. A native snapshot is translucent and
   * WebKit paints its transparent pixels white; the cloned row gives the ghost
   * the same opaque surface as the list in every theme.
   */
  const dragGhostRef = useRef<HTMLDivElement | null>(null);
  const clearDragGhost = () => {
    dragGhostRef.current?.remove();
    dragGhostRef.current = null;
  };
  const setDragGhost = (event: React.DragEvent, source: Element | null) => {
    clearDragGhost();
    if (!source || !event.dataTransfer) return;
    const rect = source.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const ghost = document.createElement('div');
    ghost.className = 'sidebar-drag-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    ghost.setAttribute('inert', '');
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.left = `${-rect.width - 16}px`;
    const clone = source.cloneNode(true) as HTMLElement;
    clone.removeAttribute('data-session-id');
    for (const node of clone.querySelectorAll<HTMLElement>('[id]')) node.removeAttribute('id');
    ghost.appendChild(clone);
    document.body.appendChild(ghost);
    dragGhostRef.current = ghost;
    try {
      event.dataTransfer.setDragImage(ghost, event.clientX - rect.left, event.clientY - rect.top);
    } catch {
      // Browsers may reject a custom image; dragging itself still works.
      clearDragGhost();
    }
  };

  const applyDrag = (next: DragState | null) => {
    clearLeaveGhosts();
    dragRef.current = next;
    setDrag(next);
    if (!next) {
      suppressHoverAfterDragRef.current = true;
      clearDragGhost();
      setDropTarget(null);
      blockRectsRef.current = null;
      projectRectsRef.current = null;
    }
  };

  // A row can disappear mid-drag (another window archives or moves it), in
  // which case the unmounted source may never deliver dragend. Window events
  // always run, so an insertion line cannot outlive the gesture.
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const finish = () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      suppressHoverAfterDragRef.current = true;
      dropTargetRef.current = null;
      setDrag(null);
      setDropTargetState(null);
      clearDragGhost();
      blockRectsRef.current = null;
      projectRectsRef.current = null;
    };
    window.addEventListener('dragend', finish);
    window.addEventListener('drop', finish);
    return () => {
      window.removeEventListener('dragend', finish);
      window.removeEventListener('drop', finish);
    };
  }, [dragging]);

  /** No anchor means the top of the container. */
  const isDropAtTop = (target: SidebarSessionTarget): boolean =>
    Boolean(
      dropTarget &&
        dropTarget.kind === 'session' &&
        sameTarget(dropTarget.container, target) &&
        dropTarget.anchorId === null,
    );

  const sessionDropFor = (target: SidebarSessionTarget, anchorId: string) =>
    dropTarget?.kind === 'session' && sameTarget(dropTarget.container, target) && dropTarget.anchorId === anchorId
      ? dropTarget
      : null;

  const blockDropFor = (blockId: string) =>
    drag?.kind === 'block' && drag.id !== blockId && dropTarget?.kind === 'block' && dropTarget.anchorId === blockId
      ? dropTarget
      : null;

  const projectDropFor = (path: string) =>
    drag?.kind === 'project' && drag.id !== path && dropTarget?.kind === 'project' && dropTarget.anchorId === path
      ? dropTarget
      : null;

  /**
   * A cross-container drop is valid into 置顶, any custom section, or the
   * project the row is displayed under. Merged sources belong to the target
   * project's group, so compare through the project membership, not the raw
   * transcript cwd.
   */
  const canDropSession = (target: SidebarSessionTarget): boolean => {
    const current = dragRef.current;
    if (current?.kind !== 'session' || sameTarget(current.container, target)) return false;
    const session = renderedSessions.get(current.id);
    if (!session) return false;
    if (target.kind === 'project') {
      return projectForPath(projects, session.projectPath)?.path === target.id;
    }
    if (target.kind === 'section') {
      return sections.customSections.some((item) => item.id === target.id);
    }
    return true;
  };

  /**
   * The full rendered order of a container, including rows cut off by a
   * project's five-row preview. Submitting only the visible slice would rank
   * the hidden rows after the moved row and reshuffle the list once expanded.
   */
  const targetOrderFor = (target: SidebarSessionTarget): string[] => {
    if (target.kind === 'pinned') return orderedPinned.map((session) => session.id);
    if (target.kind === 'section') {
      const section = sections.customSections.find((item) => item.id === target.id);
      return section?.sessions.map((session) => session.id) ?? [];
    }
    const project = sections.projects.find((item) => item.project.path === target.id);
    return project?.sessions.map((session) => session.id) ?? [];
  };

  /** A drop only shows an insertion line when it would change the order. */
  const reorders = (order: readonly string[], id: string, anchorId: string | null, after: boolean): boolean => {
    const next = insertAtAnchor(order, id, anchorId, after);
    return next !== null && next.some((item, index) => order[index] !== item);
  };

  /**
   * Keep a no-op gesture quiet: hovering the gap the row already occupies
   * must not paint a line that promises a move the release will not commit.
   */
  const sessionDropAt = (target: SidebarSessionTarget, anchorId: string | null, after: boolean): DropTarget | null => {
    const current = dragRef.current;
    if (current?.kind !== 'session') return null;
    if (sameTarget(current.container, target)) {
      if (anchorId === current.id) return null;
      if (!reorders(targetOrderFor(target), current.id, anchorId, after)) return null;
    }
    return { kind: 'session', container: target, anchorId, after };
  };

  const blockDropAt = (anchorId: string, after: boolean): DropTarget | null => {
    const current = dragRef.current;
    if (current?.kind !== 'block' || current.id === anchorId) return null;
    const order = blockList.map((block) => block.id);
    if (!reorders(order, current.id, anchorId, after)) return null;
    return { kind: 'block', anchorId, after };
  };

  const projectDropAt = (anchorId: string, after: boolean): DropTarget | null => {
    const current = dragRef.current;
    if (current?.kind !== 'project' || current.id === anchorId) return null;
    const order = orderedProjects.map((section) => section.project.path);
    if (!reorders(order, current.id, anchorId, after)) return null;
    return { kind: 'project', anchorId, after };
  };

  /**
   * Blocks and project groups sit in a flex column with their own gaps. Pick
   * the boundary from the pointer against the rendered rectangles instead of
   * treating every gap as "after the last item", which used to jump the line
   * to the bottom as soon as the pointer left the dragged row.
   */
  const boundaryAt = (clientY: number, items: BoundaryItem[]): { id: string; after: boolean } | null => {
    let best: BoundaryItem | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const item of items) {
      const { top, bottom } = item;
      const distance = clientY < top ? top - clientY : clientY > bottom ? clientY - bottom : 0;
      if (distance < bestDistance) {
        best = item;
        bestDistance = distance;
      }
    }
    if (!best) return null;
    return { id: best.id, after: clientY > best.top + (best.bottom - best.top) / 2 };
  };

  /** Measure the frozen top-level rows once per scroll position. */
  const measureBoundaries = (
    selector: string,
    dataKey: 'blockId' | 'projectPath',
    excludeId: string,
  ): BoundaryItem[] => {
    const scroller = scrollRef.current;
    if (!scroller) return [];
    return Array.from(scroller.querySelectorAll<HTMLElement>(selector))
      .filter((element) => element.dataset[dataKey] !== excludeId)
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return { id: element.dataset[dataKey] ?? '', top: rect.top, bottom: rect.bottom };
      })
      .filter((item) => item.id !== '');
  };

  const resolveBlockDropAt = (clientY: number) => {
    const current = dragRef.current;
    if (current?.kind !== 'block' || !scrollRef.current) {
      setDropTarget(null);
      return;
    }
    const scrollTop = scrollRef.current.scrollTop;
    if (!blockRectsRef.current || blockRectsRef.current.scrollTop !== scrollTop) {
      blockRectsRef.current = {
        scrollTop,
        items: measureBoundaries('[data-block-id]', 'blockId', current.id),
      };
    }
    const boundary = boundaryAt(clientY, blockRectsRef.current.items);
    setDropTarget(boundary ? blockDropAt(boundary.id, boundary.after) : null);
  };

  const resolveProjectDropAt = (clientY: number) => {
    const current = dragRef.current;
    if (current?.kind !== 'project' || !scrollRef.current) {
      setDropTarget(null);
      return;
    }
    const scrollTop = scrollRef.current.scrollTop;
    if (!projectRectsRef.current || projectRectsRef.current.scrollTop !== scrollTop) {
      projectRectsRef.current = {
        scrollTop,
        items: measureBoundaries('[data-project-path]', 'projectPath', current.id),
      };
    }
    const boundary = boundaryAt(clientY, projectRectsRef.current.items);
    setDropTarget(boundary ? projectDropAt(boundary.id, boundary.after) : null);
  };

  /**
   * Rows a project actually renders: its five-row preview plus the active
   * conversation when that sits beyond the preview.
   */
  const projectVisibleSessions = (list: SessionSummary[], path: string): SessionSummary[] => {
    const collapsedLimit = 5;
    if (list.length <= collapsedLimit || showAll.has(path)) return list;
    const activeIndex = activeSessionId ? list.findIndex((session) => session.id === activeSessionId) : -1;
    const forced = activeIndex >= collapsedLimit ? list[activeIndex] : undefined;
    return forced ? [...list.slice(0, collapsedLimit - 1), forced] : list.slice(0, collapsedLimit);
  };

  // A native move can land a session back in the project list with its
  // historical rank. Open its target project and container before the row's
  // VirtualList scrolls it into view.
  const relocateRevealHandledRef = useRef<number | null>(null);
  useEffect(() => {
    if (!relocateReveal || relocateRevealHandledRef.current === relocateReveal.nonce) return;
    const sessionId = relocateReveal.sessionId;
    const pinned = sections.pinned.some((session) => session.id === sessionId);
    const custom = pinned
      ? undefined
      : sections.customSections.find((section) => section.sessions.some((session) => session.id === sessionId));
    const projectSection =
      pinned || custom
        ? undefined
        : sections.projects.find((section) => section.sessions.some((session) => session.id === sessionId));
    if (!pinned && !custom && !projectSection) return;
    if (pinned && !sectionsOpen.pinned) {
      dirtySections.current = true;
      setSectionsOpen((prev) => ({ ...prev, pinned: true }));
    }
    if (custom && customCollapsed.has(custom.id)) setCustomSectionOpen(custom.id, true);
    const targetProject =
      projectSection ??
      sections.projects.find(
        (section) =>
          section.project.path === relocateReveal.projectPath ||
          (section.project.paths ?? []).includes(relocateReveal.projectPath),
      );
    if (targetProject) {
      const path = targetProject.project.path;
      if (!page && !sectionsOpen.projects) {
        dirtySections.current = true;
        setSectionsOpen((prev) => ({ ...prev, projects: true }));
      }
      if (page) {
        if (phoneOpen !== path) {
          dirtyPhoneOpen.current = true;
          setPhoneOpen(path);
        }
      } else if (!expanded.has(path)) {
        dirtyExpanded.current = true;
        setExpanded((prev) => new Set(prev).add(path));
      }
      if (
        projectSection &&
        !projectVisibleSessions(projectSection.sessions, path).some((session) => session.id === sessionId)
      ) {
        setShowAll((prev) => new Set(prev).add(path));
      }
    }
    relocateRevealHandledRef.current = relocateReveal.nonce;
  }, [
    relocateReveal,
    sections,
    sectionsOpen.projects,
    sectionsOpen.pinned,
    customCollapsed,
    page,
    phoneOpen,
    expanded,
    showAll,
    activeSessionId,
  ]);

  /**
   * A drop below a project's preview must still show its row: open a
   * collapsed project and lift the five-row cap instead of saving a position
   * the user cannot see.
   */
  const revealProjectDrop = (path: string, order: string[], session: SessionSummary) => {
    if (!expanded.has(path)) {
      dirtyExpanded.current = true;
      setExpanded((prev) => new Set(prev).add(path));
    }
    // Build from every rendered row, not the target's current list: a
    // cross-container move's session does not belong to the target yet, and
    // omitting it made the visibility check fail on every drop.
    const ordered = order.map((id) => renderedSessions.get(id)).filter((item): item is SessionSummary => Boolean(item));
    if (!projectVisibleSessions(ordered, path).some((item) => item.id === session.id)) {
      setShowAll((prev) => new Set(prev).add(path));
    }
  };

  /**
   * The order is computed only here, from the list as it was rendered for the
   * whole gesture. A drop that resolves to the current order writes nothing.
   */
  const commitSessionDrop = (
    current: Extract<DragState, { kind: 'session' }>,
    drop: Extract<DropTarget, { kind: 'session' }>,
  ) => {
    const session = renderedSessions.get(current.id);
    if (!session) return;
    const target = drop.container;
    const same = sameTarget(current.container, target);
    // Dropping on the source row itself is a no-op, not "move to the end".
    if (same && drop.anchorId === current.id) return;
    if (same) {
      const full = targetOrderFor(target);
      const next = insertAtAnchor(full, current.id, drop.anchorId, drop.after);
      if (!next || next.every((id, index) => full[index] === id)) return;
      if (target.kind === 'pinned') onReorderPinned(next);
      else if (target.kind === 'project') {
        // A forced active row can make the computed slot fall outside the
        // five-row preview; show the result instead of hiding the moved row.
        revealProjectDrop(target.id, next, session);
        onReorderProjectSessions(target.id, next);
      } else onReorderSectionSessions(target.id, next);
      return;
    }
    if (!canDropSession(target)) return;
    const order = insertAtAnchor(targetOrderFor(target), current.id, drop.anchorId, drop.after);
    if (!order) return;
    if (target.kind === 'project') revealProjectDrop(target.id, order, session);
    onMoveSessionToContainer(session, target, order);
  };

  const containerDragOver = (
    event: React.DragEvent,
    target: SidebarSessionTarget,
    anchorId: string | null,
    after: boolean,
  ) => {
    const current = dragRef.current;
    if (current?.kind !== 'session') return;
    // The same container reorders too; other containers must accept the row.
    if (!sameTarget(current.container, target) && !canDropSession(target)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    setDropTarget(sessionDropAt(target, anchorId, after));
  };

  const containerDrop = (event: React.DragEvent, target: SidebarSessionTarget) => {
    const current = dragRef.current;
    if (current?.kind !== 'session') return;
    if (!sameTarget(current.container, target) && !canDropSession(target)) return;
    event.preventDefault();
    event.stopPropagation();
    finishSessionDrag(true, target);
  };

  /** A section head or project head: drop at the top of the container. */
  const dropTopProps = (target: SidebarSessionTarget) => ({
    onDragOver: (event: React.DragEvent) => containerDragOver(event, target, null, false),
    onDrop: (event: React.DragEvent) => containerDrop(event, target),
  });

  const beginBlockDrag = (event: React.DragEvent, block: SidebarBlock) => {
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', '');
    }
    setDragGhost(event, (event.currentTarget as HTMLElement).closest('.section-head'));
    applyDrag({ kind: 'block', id: block.id });
  };

  const finishBlockDrag = (commit: boolean) => {
    const current = dragRef.current;
    const drop = dropTargetRef.current;
    if (commit && current?.kind === 'block' && drop?.kind === 'block') {
      // The server merges this against the current blocks, so a section
      // created or removed mid-drag neither fails the drop nor duplicates.
      const full = blockList.map((block) => block.id);
      const order = insertAtAnchor(full, current.id, drop.anchorId, drop.after);
      if (order && order.some((id, index) => full[index] !== id)) onReorderBlocks(order);
    }
    applyDrag(null);
  };

  /**
   * A conversation row dropped on the container head or around its rows moves
   * into that container. Block drags are resolved by the scroll container from
   * pointer coordinates, so events for them keep bubbling.
   */
  const sessionContainerProps = (
    sessionTarget: SidebarSessionTarget,
    anchorId: string | null = null,
    after = true,
  ) => ({
    onDragOver: (event: React.DragEvent) => containerDragOver(event, sessionTarget, anchorId, after),
    onDrop: (event: React.DragEvent) => containerDrop(event, sessionTarget),
  });

  const beginProjectDrag = (event: React.DragEvent, path: string) => {
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      // Keep task titles out of any cross-app drop target.
      event.dataTransfer.setData('text/plain', '');
    }
    setDragGhost(event, (event.currentTarget as HTMLElement).closest('.project-row'));
    applyDrag({ kind: 'project', id: path });
  };

  const finishProjectDrag = (commit: boolean) => {
    const current = dragRef.current;
    const drop = dropTargetRef.current;
    if (commit && current?.kind === 'project' && drop?.kind === 'project') {
      const full = orderedProjects.map((section) => section.project.path);
      const order = insertAtAnchor(full, current.id, drop.anchorId, drop.after);
      if (order && order.some((path, index) => full[index] !== path)) onReorderProjects(order);
    }
    applyDrag(null);
  };

  /** Empty space below the projects: after the last project group. */
  const beginSessionDrag = (event: React.DragEvent, session: SessionSummary, container: SidebarSessionTarget) => {
    if (event.dataTransfer) {
      // A row can be dropped back into the list (move) or into the composer
      // (copy, as a reference); the drop target picks which one it is.
      event.dataTransfer.effectAllowed = 'copyMove';
      event.dataTransfer.setData('text/plain', '');
      writeSessionDrag(event.dataTransfer, session);
    }
    setDragGhost(event, (event.currentTarget as HTMLElement).closest('.session-row-wrap'));
    applyDrag({ kind: 'session', id: session.id, container });
  };

  /**
   * The activity view has no sortable container, so its rows only carry a
   * reference. They still use the drag state so the ghost is cleaned up when
   * the row unmounts mid-drag; reorder handlers ignore this kind.
   */
  const beginReferenceDrag = (event: React.DragEvent, session: SessionSummary) => {
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'copy';
      event.dataTransfer.setData('text/plain', '');
      writeSessionDrag(event.dataTransfer, session);
    }
    setDragGhost(event, (event.currentTarget as HTMLElement).closest('.session-row-wrap'));
    applyDrag({ kind: 'reference', id: session.id });
  };

  const beginPinnedDrag = (event: React.DragEvent, session: SessionSummary) => {
    beginSessionDrag(event, session, { kind: 'pinned' });
  };

  const finishSessionDrag = (commit: boolean, expected?: SidebarSessionTarget) => {
    const current = dragRef.current;
    const drop = dropTargetRef.current;
    if (
      commit &&
      current?.kind === 'session' &&
      drop?.kind === 'session' &&
      (expected === undefined || sameTarget(drop.container, expected))
    ) {
      commitSessionDrop(current, drop);
    }
    applyDrag(null);
  };

  /** Phone menu: move a row one step inside its current visible container. */
  const moveSessionBy = (session: SessionSummary, delta: -1 | 1) => {
    if (session.pinnedAt) {
      movePinnedBy(session.id, delta);
      return;
    }
    const section = sections.customSections.find((item) => item.sessions.some((entry) => entry.id === session.id));
    if (section) {
      const visible = section.sessions.map((entry) => entry.id);
      const index = visible.indexOf(session.id);
      const target = index + delta;
      if (index < 0 || target < 0 || target >= visible.length) return;
      const nextVisible = [...visible];
      [nextVisible[index], nextVisible[target]] = [nextVisible[target], nextVisible[index]];
      const stored = sidebarSections.find((item) => item.id === section.id);
      const full = stored?.sessionIds ?? visible;
      onReorderSectionSessions(section.id, reorderSubsequence(full, nextVisible));
      return;
    }
    const project = sections.projects.find((item) => item.sessions.some((entry) => entry.id === session.id));
    if (!project) return;
    // Only the rendered preview (plus the active row) is on screen; stepping
    // through hidden rows would look like nothing moved.
    const visible = projectVisibleSessions(project.sessions, project.project.path).map((entry) => entry.id);
    const index = visible.indexOf(session.id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= visible.length) return;
    const nextVisible = [...visible];
    [nextVisible[index], nextVisible[target]] = [nextVisible[target], nextVisible[index]];
    const full = project.sessions.map((entry) => entry.id);
    onReorderProjectSessions(project.project.path, reorderSubsequence(full, nextVisible));
  };

  const beginRename = (session: SessionSummary) => {
    setMenu(null);
    setRenameId(session.id);
    setRenameValue(session.title);
  };

  // The shortcut opens the same inline editor the row menu does. The nonce
  // keeps later session/list updates from reopening it.
  const handledRenameRequest = useRef(0);
  useEffect(() => {
    if (renameRequest <= handledRenameRequest.current) return;
    handledRenameRequest.current = renameRequest;
    const session = sessionsRef.current.find((item) => item.id === activeSessionId);
    if (!session) return;
    setMenu(null);
    setRenameId(session.id);
    setRenameValue(session.title);
  }, [renameRequest, structureVersion, activeSessionId]);

  const submitRename = (session: SessionSummary) => {
    const title = renameValue.trim();
    setRenameId(null);
    if (!title || title === session.title) return;
    onRename(session, title);
  };

  const beginProjectRename = (project: ProjectInfo) => {
    setProjectMenu(null);
    setRenamingProject(project.path);
    setProjectRenameValue(project.name);
  };

  const submitProjectRename = (project: ProjectInfo) => {
    const name = projectRenameValue.trim();
    setRenamingProject((current) => (current === project.path ? null : current));
    if (!name || name === project.name) return;
    onRenameProject(project, name);
  };

  // Right-click opens the same actions at the cursor.
  const openProjectMenuAt = (event: React.MouseEvent, project: ProjectInfo) => {
    event.preventDefault();
    event.stopPropagation();
    setMenu(null);
    setProjectMenu({ project, x: event.clientX, y: event.clientY });
  };

  // Touch screens have no right-click: the header's "…" opens the menu under
  // the button instead of at a pointer position.
  const openProjectMenuUnder = (event: React.MouseEvent, project: ProjectInfo) => {
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu(null);
    setProjectMenu({ project, x: rect.left, y: rect.bottom + 4 });
  };

  const openMenuAt = (event: React.MouseEvent, session: SessionSummary) => {
    event.preventDefault();
    event.stopPropagation();
    setMenu({ session, x: event.clientX, y: event.clientY });
  };

  const cancelLongPress = () => {
    if (!longPressRef.current) return;
    window.clearTimeout(longPressRef.current.timer);
    longPressRef.current = null;
  };

  const disarmClickSwallow = () => {
    const armed = clickSwallowRef.current;
    if (!armed) return;
    document.removeEventListener('click', armed.click, true);
    document.removeEventListener('pointerdown', armed.pointerdown, true);
    clickSwallowRef.current = null;
  };

  const armClickSwallow = () => {
    disarmClickSwallow();
    const click = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      disarmClickSwallow();
    };
    // A fresh gesture is the user's next intent; stop guarding then.
    const pointerdown = () => disarmClickSwallow();
    clickSwallowRef.current = { click, pointerdown };
    document.addEventListener('click', click, true);
    document.addEventListener('pointerdown', pointerdown, true);
  };

  useEffect(
    () => () => {
      cancelLongPress();
      disarmClickSwallow();
    },
    [],
  );

  const startLongPress = (event: React.PointerEvent<HTMLButtonElement>, session: SessionSummary) => {
    if (!page || !event.isPrimary || event.pointerType === 'mouse') return;
    cancelLongPress();
    // A press that dismisses the open menu must not start a new long-press on
    // the same gesture; the next deliberate hold opens it again.
    if (menu) return;
    const { clientX, clientY } = event;
    const timer = window.setTimeout(() => {
      longPressRef.current = null;
      // The finger is still down; swallow the click that follows pointerup.
      armClickSwallow();
      setMenu({ session, x: clientX, y: clientY });
    }, 500);
    longPressRef.current = { timer, x: clientX, y: clientY };
  };

  const startProjectLongPress = (event: React.PointerEvent<HTMLElement>, project: ProjectInfo) => {
    if (!page || !event.isPrimary || event.pointerType === 'mouse') return;
    if (renamingProject === project.path) return;
    cancelLongPress();
    if (menu || projectMenu) return;
    const { clientX, clientY } = event;
    const timer = window.setTimeout(() => {
      longPressRef.current = null;
      armClickSwallow();
      setProjectMenu({ project, x: clientX, y: clientY });
    }, 500);
    longPressRef.current = { timer, x: clientX, y: clientY };
  };

  const moveLongPress = (event: React.PointerEvent<HTMLElement>) => {
    const state = longPressRef.current;
    if (!state) return;
    if (Math.hypot(event.clientX - state.x, event.clientY - state.y) > 8) {
      cancelLongPress();
    }
  };

  // A group head only badges what its rows cannot show: a collapsed project
  // hides everything, the five-row preview hides its tail.
  const hiddenAttentionOf = (hidden: readonly SessionSummary[]): GroupAttention =>
    hiddenGroupAttention(hidden, {
      unread: unreadSessionIds,
      pending: pendingCounts,
      queued: queuedCounts,
      running: runningSessionIds,
    });

  const attentionDot = (attention: GroupAttention) =>
    attention === null ? null : (
      <Tip text={attention === 'waiting' ? t`其中有等待你处理的会话` : t`其中有未读会话`}>
        <span
          className={attention === 'waiting' ? 'session-waiting' : 'session-unread'}
          role="img"
          aria-label={attention === 'waiting' ? t`其中有等待你处理的会话` : t`其中有未读会话`}
        />
      </Tip>
    );

  const renderSessionRow = (
    session: SessionSummary,
    options?: { pinned?: boolean; activity?: boolean; container?: SessionContainer },
    rowActivity?: string | null,
    rowSignal?: SessionRunSignal,
  ) => {
    const running = runningSessionIds.has(session.id);
    const pending = pendingCounts[session.id] ?? 0;
    const queued = queuedCounts[session.id] ?? 0;
    // An external CLI blocked on the reader is the yellow dot; a Hermit run's
    // pending request keeps the numeric badge. Both are `waiting`. A stay the
    // reader has already seen is no longer a dot — the conversation's turn
    // header still says "等待你处理".
    const externalWaiting = isUnseenExternalWaiting(session);
    const status = sessionStatus({
      running,
      waiting: pending > 0 || externalWaiting,
      queued: queued > 0,
      unread: unreadSessionIds.has(session.id),
    });
    const unread = status === 'unread';
    const active = highlightActiveSession && activeSessionId === session.id;
    // A phone keeps the last conversation applied under the list. Its draft
    // must stay visible there; only the composer actually on screen hides the
    // pencil, so the same draft cannot appear and vanish as sessions switch.
    const hasDraft = draftSessionIds.has(session.id) && session.id !== draftHiddenSessionId;
    const pinned = options?.pinned === true;
    // The activity view keeps pinned conversations in their time bucket, so
    // the group flag is false there. The pin action still has to reflect the
    // conversation itself or a pinned row offers "pin" again.
    const sessionPinned = Boolean(session.pinnedAt);
    const activity = options?.activity === true;
    const container = options?.container;
    const rowTarget: SidebarSessionTarget | null = pinned ? { kind: 'pinned' } : (container ?? null);
    const rowDrop = rowTarget ? sessionDropFor(rowTarget, session.id) : null;
    const dropBefore = rowDrop !== null && !rowDrop.after;
    const dropAfter = rowDrop?.after === true;
    // Activity rows have no container to reorder into, but they can still be
    // dragged into the composer as a reference.
    const draggable = !page && (activity || pinned || Boolean(container));
    // The phone list has no keyboard affordance and its action strip is
    // always visible, so the held-modifier hints stay on the desktop layout.
    const shortcut = !page ? sessionShortcutHints.get(session.id) : undefined;
    // The server leaves the title empty when a transcript has no user text;
    // the placeholder is interface copy, so it follows the current language.
    const title = session.title || t`未命名会话`;
    // The hover card names the project on every row, always without the path.
    // The server already dropped sessions whose project is unknown; the
    // basename is defensive.
    const projectName =
      projectNames.get(session.projectPath)?.name ?? session.projectPath.split(/[\\/]/).filter(Boolean).pop() ?? '';

    const timeLabel = formatSessionListTime(session.updatedAt);
    // A transcript preview can contain line breaks from multi-block replies;
    // the phone row is one line, so collapse them rather than clip mid-gap.
    const preview = (session.preview ?? '').replace(/\s+/g, ' ').trim();
    // The server's activity summary is the one list step every window shares;
    // a local run derivation only covers the local send and older servers.
    const activityLive =
      !session.turnEnded && (session.running === true || (session.held === true && session.heldBy === 'hermit'));
    const rowText = sessionRowActivity({
      activity: session.activity,
      live: activityLive,
      localActivity: rowActivity,
      sending: rowSignal?.sending === true,
    });
    const subText = rowText ?? preview;
    const engineMark = showRuntimeIcons ? <SessionEngineMark backend={session.backend} running={running} /> : null;
    const draftMark = hasDraft ? (
      <PencilLineIcon size={12} className="session-draft-icon" role="img" aria-label={t`有未发送草稿`} />
    ) : null;
    const titleText = page ? (
      // Touch has no hover-to-scroll: the phone uses a plain ellipsis so a
      // long title never hides part of the date column.
      <span className="session-title-text">{title}</span>
    ) : (
      <ScrollingText className="session-title-text" text={title} hoverRoot=".session-row-wrap" />
    );
    const titleSlot = (
      <>
        {/* The runtime the row belongs to, before the title like the project
            row's folder glyph. Status keeps its own trailing slot. */}
        {engineMark}
        {draftMark}
        {titleText}
      </>
    );
    const statusSlot = (
      <span className="session-slot" aria-hidden={pending === 0 && !running && !externalWaiting && !unread}>
        {running && <LoaderCircleIcon size={14} className="session-spinner" />}
        {pending > 0 && (
          <Tip text={t`${pending} 个待处理`}>
            <span className="session-pending">{pending > 99 ? '99+' : pending}</span>
          </Tip>
        )}
        {externalWaiting && pending === 0 && (
          <Tip text={t`外部会话正在等待你`}>
            <span className="session-waiting" role="img" aria-label={t`外部会话正在等待你`} />
          </Tip>
        )}
        {unread && (
          <Tip text={t`未读`}>
            <span className="session-unread" role="img" aria-label={t`未读`} />
          </Tip>
        )}
      </span>
    );
    const cardContent = (
      <SessionHoverCard
        title={title}
        backend={session.backend}
        projectName={projectName}
        updatedAt={session.updatedAt}
        preview={session.preview}
        activity={session.activity}
        status={sessionCardStatus({
          waiting: pending > 0 || externalWaiting,
          running,
          queued: queued > 0,
          unread: unreadSessionIds.has(session.id),
          activeTurn: rowSignal?.activeTurn ?? false,
          backgroundTasks: rowSignal?.backgroundTasks ?? 0,
        })}
      />
    );
    const renameField = (
      <input
        ref={renameRef}
        className="rename-input"
        value={renameValue}
        maxLength={200}
        aria-label={t`重命名会话`}
        onChange={(event) => setRenameValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            submitRename(session);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            setRenameId(null);
          }
        }}
        onBlur={() => submitRename(session)}
      />
    );

    // Renaming replaces only the title cell: the phone's second line stays the
    // same, and the desktop activity row keeps its status slot, so the row
    // geometry does not change while the text is edited.
    if (renameId === session.id) {
      if (page) {
        return (
          <div key={session.id} className="session-row-wrap renaming">
            {engineMark && <span className="session-mark session-mark-engine">{engineMark}</span>}
            <span className="session-main">
              <span className="session-title">{renameField}</span>
              <time className="session-time" dateTime={session.updatedAt}>
                {timeLabel}
              </time>
            </span>
            {showRuntimeIcons && draftMark && <span className="session-mark session-mark-draft">{draftMark}</span>}
            <span className="session-sub">
              {!showRuntimeIcons && draftMark}
              <span className="session-preview">{subText}</span>
              {statusSlot}
            </span>
          </div>
        );
      }
      if (activity) {
        return (
          <div key={session.id} className="session-row-wrap renaming activity">
            {engineMark}
            {renameField}
            {statusSlot}
          </div>
        );
      }
      return (
        <div key={session.id} className="session-row-wrap renaming">
          {engineMark}
          {renameField}
        </div>
      );
    }

    const sessionButton = (
      <button
        className={`session-row ${active ? 'active' : ''}`}
        data-session-id={session.id}
        draggable={draggable}
        onDragStart={
          draggable
            ? (event) => {
                if (pinned) beginPinnedDrag(event, session);
                else if (container) beginSessionDrag(event, session, container);
                else if (activity) beginReferenceDrag(event, session);
              }
            : undefined
        }
        onDragEnd={
          draggable
            ? () => {
                finishSessionDrag(false);
              }
            : undefined
        }
        onClick={() => {
          clearLeaveGhosts();
          onSelectSession(session);
          onClose();
        }}
        onDoubleClick={page ? undefined : () => beginRename(session)}
        onPointerDown={(event) => startLongPress(event, session)}
        onPointerMove={moveLongPress}
        onPointerUp={cancelLongPress}
        onPointerCancel={cancelLongPress}
        onPointerLeave={cancelLongPress}
      >
        {page ? (
          <>
            {/* The phone row is a two-line grid with one icon column: the
                runtime mark on the title line, the draft mark on the preview
                line. Both lines then start at the same left edge. Without the
                runtime icon the grid falls away and the draft mark sits inline
                on the preview line, so both lines stay flush left. */}
            {engineMark && <span className="session-mark session-mark-engine">{engineMark}</span>}
            <span className="session-main">
              <span className="session-title">{titleText}</span>
              <time className="session-time" dateTime={session.updatedAt}>
                {timeLabel}
              </time>
            </span>
            {showRuntimeIcons && draftMark && <span className="session-mark session-mark-draft">{draftMark}</span>}
            <span className="session-sub">
              {!showRuntimeIcons && draftMark}
              <span className="session-preview">{subText}</span>
              {statusSlot}
            </span>
          </>
        ) : (
          <>
            <span className="session-title">{titleSlot}</span>
            {statusSlot}
            {shortcut ? (
              <span className="session-shortcut" aria-hidden="true">
                <Kbd>{shortcut}</Kbd>
              </span>
            ) : null}
          </>
        )}
      </button>
    );

    const sessionRowElement = (
      <div
        key={session.id}
        className={`session-row-wrap ${active ? 'active' : ''} ${
          activity ? 'activity' : ''
        } ${dropBefore ? 'drop-before' : ''} ${dropAfter ? 'drop-after' : ''} ${
          menu?.session.id === session.id ? 'menu-open' : ''
        }${shortcut ? ' number-hints' : ''}`}
        onContextMenu={(event) => {
          // Android dispatches contextmenu on a long press; that must not
          // replace the sheet with a desktop popover under the finger.
          if (page) {
            event.preventDefault();
            return;
          }
          openMenuAt(event, session);
        }}
        {...((pinned || container) && !activity
          ? {
              onDragOver: (event: React.DragEvent) => {
                const current = dragRef.current;
                if (current?.kind !== 'session' || !rowTarget) return;
                // The same container reorders and a valid other container
                // accepts the row; both only move the insertion line.
                if (!sameTarget(current.container, rowTarget) && !canDropSession(rowTarget)) return;
                event.preventDefault();
                event.stopPropagation();
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
                const rect = event.currentTarget.getBoundingClientRect();
                setDropTarget(sessionDropAt(rowTarget, session.id, event.clientY > rect.top + rect.height / 2));
              },
              onDrop: (event: React.DragEvent) => {
                const current = dragRef.current;
                if (current?.kind !== 'session' || !rowTarget) return;
                const drop = dropTargetRef.current;
                if (drop?.kind !== 'session' || !sameTarget(drop.container, rowTarget)) return;
                event.preventDefault();
                event.stopPropagation();
                finishSessionDrag(true, rowTarget);
              },
            }
          : {})}
      >
        {sessionButton}
        {!page && (
          <div className="session-actions">
            {!session.archivedAt && (
              <button
                className="session-action"
                onClick={(event) => {
                  event.stopPropagation();
                  const rowEl = event.currentTarget.closest<HTMLElement>('.session-row-wrap');
                  const action: SidebarMotionAction = sessionPinned ? 'unpin' : 'pin';
                  runSidebarAction(session, action, rowEl, () => onTogglePin(session));
                }}
                aria-label={sessionPinned ? t`取消置顶：${title}` : t`置顶：${title}`}
              >
                {sessionPinned ? <PinOffIcon size={14} /> : <PinIcon size={14} />}
              </button>
            )}
            <button
              className="session-action"
              onClick={(event) => {
                event.stopPropagation();
                const rowEl = event.currentTarget.closest<HTMLElement>('.session-row-wrap');
                runSidebarAction(session, 'archive', rowEl, () => onToggleArchive(session));
              }}
              aria-label={session.archivedAt ? t`取消归档：${title}` : t`归档：${title}`}
            >
              {session.archivedAt ? <ArchiveRestoreIcon size={14} /> : <ArchiveIcon size={14} />}
            </button>
          </div>
        )}
      </div>
    );

    if (page) return sessionRowElement;

    return (
      <HoverCard
        className="session-card-shell"
        content={cardContent}
        disabled={menu?.session.id === session.id || drag !== null}
        delayMs={0}
        gap={2}
        grouped
        describedByTarget=".session-row"
      >
        {sessionRowElement}
      </HoverCard>
    );
  };

  const sessionRow = (
    session: SessionSummary,
    options?: { pinned?: boolean; activity?: boolean; container?: SessionContainer },
  ) => <SidebarRowHost key={session.id} session={session} options={options} render={renderSessionRow} />;

  const projectRow = (section: (typeof sections.projects)[number]) => {
    const { project, sessions: list } = section;
    // 空项目也能展开，列表里给出“暂无会话”提示。
    const isOpen = isProjectOpen(project.path);
    // 收起时只要项目内还有进行中的会话,文件夹图标就用橙色呼吸提示。
    const hasRunning = !isOpen && list.some((session) => runningSessionIds.has(session.id));
    const active = activeProjectPath === project.path;
    // A transcript outlives its folder: a discovered project can still show
    // its history with nothing left to start a new chat in.
    const missing = project.exists === false;
    const showEverything = showAll.has(project.path);
    const activeIndex = activeSessionId ? list.findIndex((session) => session.id === activeSessionId) : -1;
    const collapsedLimit = 5;
    const compact = list.length > collapsedLimit && !showEverything;
    let visible = compact ? list.slice(0, collapsedLimit) : list;
    if (compact && activeIndex >= collapsedLimit) {
      // Keep the conversation the user is reading visible even when it sits
      // beyond the five-item preview.
      visible = [...list.slice(0, collapsedLimit - 1), list[activeIndex]];
    }
    // While open, a badge belongs to the "show all" footer rather than the
    // project row: it is the control that reveals the rows still hidden.
    const overflowAttention = isOpen
      ? hiddenAttentionOf(list.filter((session) => !visible.some((row) => row.id === session.id)))
      : null;
    const projectAttention = isOpen ? null : hiddenAttentionOf(list);
    const projectTarget: SidebarSessionTarget = { kind: 'project', id: project.path };
    const projectDrop = projectDropFor(project.path);
    const projectRowElement = (
      <div
        className={`project-row ${active ? 'active' : ''}${missing ? ' missing' : ''}${
          list.length > 0 ? ' has-sessions' : ''
        }${projectMenu?.project.path === project.path ? ' menu-open' : ''}${
          renamingProject === project.path ? ' renaming' : ''
        }`}
        {...dropTopProps(projectTarget)}
        onContextMenu={(event) => {
          // While renaming, leave the input's native text menu alone.
          if (renamingProject === project.path) return;
          if (page) {
            // Android's long-press contextmenu would race the 500ms sheet.
            event.preventDefault();
            return;
          }
          openProjectMenuAt(event, project);
        }}
        onPointerDown={(event) => startProjectLongPress(event, project)}
        onPointerMove={moveLongPress}
        onPointerUp={cancelLongPress}
        onPointerCancel={cancelLongPress}
        onPointerLeave={cancelLongPress}
      >
        {renamingProject === project.path ? (
          <div className="project-toggle project-rename">
            <span className={`project-folder-icon ${hasRunning ? 'running' : ''}`} aria-hidden>
              {isOpen ? <FolderOpenIcon size={16} /> : <FolderIcon size={16} />}
            </span>
            <input
              ref={projectRenameRef}
              className="rename-input project-rename-input"
              value={projectRenameValue}
              maxLength={120}
              aria-label={t`重命名项目`}
              onChange={(event) => setProjectRenameValue(event.target.value)}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  submitProjectRename(project);
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  setRenamingProject(null);
                }
              }}
              onBlur={() => submitProjectRename(project)}
            />
          </div>
        ) : (
          <>
            <button
              className="project-toggle"
              onClick={() => toggleProject(project.path)}
              aria-expanded={isOpen}
              draggable={!page}
              onDragStart={!page ? (event) => beginProjectDrag(event, project.path) : undefined}
              onDragEnd={!page ? () => finishProjectDrag(false) : undefined}
            >
              <span className={`project-folder-icon ${hasRunning ? 'running' : ''}`} aria-hidden>
                {isOpen ? <FolderOpenIcon size={16} /> : <FolderIcon size={16} />}
              </span>
              <ScrollingText className="project-name" text={project.name} hoverRoot=".project-row" />
              {page && list.length > 0 && (
                <span className="project-count" aria-label={t`${list.length} 个会话`}>
                  {list.length}
                </span>
              )}
              {projectAttention && <span className="session-slot">{attentionDot(projectAttention)}</span>}
            </button>
            {!page && (
              <div className="project-actions">
                <TipGroup>
                  <TipItem text={t`项目操作`} side="top">
                    <button
                      className="project-action"
                      aria-label={t`项目操作：${project.name}`}
                      aria-haspopup="menu"
                      onClick={(event) => openProjectMenuUnder(event, project)}
                    >
                      <EllipsisIcon size={14} />
                    </button>
                  </TipItem>
                  <TipItem text={missing ? t`目录不存在，无法新建会话` : t`在此项目新建会话`} side="top">
                    <button
                      className="project-action"
                      aria-label={t`在 ${project.name} 新建会话`}
                      disabled={missing}
                      onClick={() => {
                        onNewChat(project.path);
                        onClose();
                      }}
                    >
                      <SquarePenIcon size={14} />
                    </button>
                  </TipItem>
                </TipGroup>
              </div>
            )}
          </>
        )}
      </div>
    );

    const projectCard =
      !page && renamingProject !== project.path ? (
        <HoverCard
          className="project-card-shell"
          content={
            <ProjectHoverCard
              name={project.name}
              sessionCount={list.length}
              path={abbreviateHome(project.path, serverHome)}
            />
          }
          disabled={projectMenu?.project.path === project.path || drag !== null}
          delayMs={0}
          gap={2}
          grouped
          describedByTarget=".project-toggle"
        >
          {projectRowElement}
        </HoverCard>
      ) : (
        projectRowElement
      );

    return (
      <div
        className={`project-group ${
          projectDrop ? (projectDrop.after ? 'drop-after' : 'drop-before') : ''
        } ${isDropAtTop(projectTarget) ? 'drop-session-top' : ''}`}
        key={project.path}
        data-project-path={project.path}
        onDragOver={(event) => {
          const current = dragRef.current;
          if (current?.kind === 'session') {
            containerDragOver(event, projectTarget, visible.at(-1)?.id ?? null, true);
            return;
          }
          if (current?.kind !== 'project') return;
          // The project boundary follows the pointer half. A project dropped
          // on itself shows no line and commits nothing.
          event.preventDefault();
          event.stopPropagation();
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
          const rect = event.currentTarget.getBoundingClientRect();
          setDropTarget(projectDropAt(project.path, event.clientY > rect.top + rect.height / 2));
        }}
        onDrop={(event) => {
          const current = dragRef.current;
          if (current?.kind === 'session') {
            containerDrop(event, projectTarget);
            return;
          }
          if (current?.kind !== 'project') return;
          event.preventDefault();
          event.stopPropagation();
          finishProjectDrag(true);
        }}
      >
        {projectCard}
        <Collapse fade open={isOpen}>
          <div className="project-sessions">
            {list.length === 0 && <div className="session-empty">{t`暂无会话`}</div>}
            <VirtualList
              className="sidebar-session-list"
              scrollerRef={scrollRef}
              items={visible}
              itemKey={(session) => session.id}
              estimateHeight={32}
              gap={1}
              reveal={relocateReveal ? { key: relocateReveal.sessionId, nonce: relocateReveal.nonce } : null}
              renderItem={(session) =>
                sessionRow(session, {
                  container: { kind: 'project', id: project.path },
                })
              }
            />
            {compact && (
              <button
                className="session-show-all"
                onClick={() => {
                  if (reducedMotionRequested()) {
                    pendingShowAllRef.current = null;
                  } else {
                    clearVisualList(showAllAnimationsRef.current);
                    pendingShowAllRef.current = {
                      path: project.path,
                      previousIds: new Set(visible.map((session) => session.id)),
                    };
                  }
                  setShowAll((prev) => {
                    const next = new Set(prev);
                    next.add(project.path);
                    return next;
                  });
                }}
              >
                {t`显示全部`} {list.length} {t`项`}
                {attentionDot(overflowAttention)}
              </button>
            )}
          </div>
        </Collapse>
      </div>
    );
  };

  const customSectionRow = (block: Extract<SidebarBlock, { kind: 'section' }>) => {
    const section = block.section;
    const open = !customCollapsed.has(section.id);
    const list = section.sessions;
    const sectionTarget: SidebarSessionTarget = { kind: 'section', id: section.id };
    const blockDrop = blockDropFor(block.id);
    return (
      <section
        className={`sidebar-section custom-section ${
          blockDrop ? (blockDrop.after ? 'drop-after' : 'drop-before') : ''
        } ${isDropAtTop(sectionTarget) ? 'drop-session-top' : ''}`}
        key={section.id}
        data-block-id={block.id}
        {...sessionContainerProps(sectionTarget, list.at(-1)?.id ?? null)}
      >
        {sectionHead(
          open,
          <>
            <span className="section-name">{section.name}</span>
          </>,
          () => setCustomSectionOpen(section.id, !open),
          <TipGroup>
            <TipItem text={t`分区操作`} side="top">
              <button
                className="section-action"
                aria-label={t`分区操作：${section.name}`}
                aria-haspopup="menu"
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setSectionMenu({ id: section.id, x: rect.right, y: rect.bottom + 4 });
                }}
              >
                <EllipsisIcon size={14} />
              </button>
            </TipItem>
          </TipGroup>,
          sectionTarget,
          block,
          sectionMenu?.id === section.id,
          open ? null : hiddenAttentionOf(list),
        )}
        <Collapse fade open={open}>
          <VirtualList
            className="sidebar-session-list"
            scrollerRef={scrollRef}
            items={list}
            itemKey={(session) => session.id}
            estimateHeight={32}
            gap={1}
            reveal={relocateReveal ? { key: relocateReveal.sessionId, nonce: relocateReveal.nonce } : null}
            renderItem={(session) => sessionRow(session, { container: { kind: 'section', id: section.id } })}
          />
        </Collapse>
      </section>
    );
  };

  const toggleSection = (key: SectionKey) => {
    dirtySections.current = true;
    setSectionsOpen((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  // The whole head row is the toggle; rows with actions stop the click there.
  // The label stays a button so keyboard Enter/Space reaches the same handler
  // by bubbling.
  const sectionHead = (
    open: boolean,
    label: ReactNode,
    onToggle: () => void,
    actions?: ReactNode,
    dropTarget?: SidebarSessionTarget,
    block?: SidebarBlock,
    /** The head's own menu is open; it took focus, so hold the head's state. */
    menuOpen = false,
    /** Badge for rows the collapsed head is hiding; open groups pass null. */
    attention: GroupAttention = null,
  ) => {
    return (
      <div
        className={`section-head section-toggle-head${menuOpen ? ' menu-open' : ''}`}
        onClick={onToggle}
        {...(dropTarget ? dropTopProps(dropTarget) : {})}
      >
        <button
          className="section-label section-toggle"
          aria-expanded={open}
          draggable={!page && block !== undefined}
          onDragStart={!page && block ? (event) => beginBlockDrag(event, block) : undefined}
          onDragEnd={!page && block ? () => finishBlockDrag(false) : undefined}
        >
          {label}
          {attentionDot(attention)}
          <span className={`section-chevron ${open ? 'open' : 'collapsed'}`} aria-hidden>
            <ChevronRight size={12} />
          </span>
        </button>
        {actions && (
          <div className="section-actions" onClick={(event) => event.stopPropagation()}>
            {actions}
          </div>
        )}
      </div>
    );
  };

  const activityLabel = (bucket: ActivityBucket): string => {
    if (bucket === 'running') return t`正在运行`;
    if (bucket === 'today') return t`今天`;
    if (bucket === 'yesterday') return t`昨天`;
    return t`最近 7 天`;
  };

  /** 置顶 renders its head only while it has rows or a row is being dragged in. */
  const pinnedBlockRow = (block: Extract<SidebarBlock, { kind: 'pinned' }>) => {
    const target: SidebarSessionTarget = { kind: 'pinned' };
    const forcedOpen = drag?.kind === 'session' && drag.container.kind !== 'pinned';
    if (orderedPinned.length === 0 && !forcedOpen) return null;
    const blockDrop = blockDropFor(block.id);
    return (
      <section
        key={block.id}
        className={`sidebar-section ${
          blockDrop ? (blockDrop.after ? 'drop-after' : 'drop-before') : ''
        } ${isDropAtTop(target) ? 'drop-session-top' : ''}`}
        data-block-id={block.id}
        {...sessionContainerProps(target, orderedPinned.at(-1)?.id ?? null)}
      >
        {sectionHead(
          sectionsOpen.pinned,
          t`置顶`,
          () => toggleSection('pinned'),
          undefined,
          target,
          block,
          false,
          sectionsOpen.pinned ? null : hiddenAttentionOf(orderedPinned),
        )}
        <Collapse fade open={sectionsOpen.pinned}>
          <VirtualList
            className="sidebar-session-list"
            scrollerRef={scrollRef}
            items={orderedPinned}
            itemKey={(session) => session.id}
            estimateHeight={32}
            gap={1}
            reveal={relocateReveal ? { key: relocateReveal.sessionId, nonce: relocateReveal.nonce } : null}
            renderItem={(session) => sessionRow(session, { pinned: true })}
          />
        </Collapse>
      </section>
    );
  };

  /**
   * 项目 is a head plus its project groups on desktop. The phone has no group
   * head, so the block renders the project rows alone at its ordered position.
   */
  const projectsBlockRow = (block: Extract<SidebarBlock, { kind: 'projects' }>) => {
    if (page) {
      return (
        <Fragment key={block.id}>
          {orderedProjects.map(projectRow)}
          {orderedProjects.length === 0 && <div className="empty-hint">{t`暂无项目，点右上角 + 添加`}</div>}
        </Fragment>
      );
    }
    const blockDrop = blockDropFor(block.id);
    return (
      <section
        key={block.id}
        data-block-id={block.id}
        className={`sidebar-section ${blockDrop ? (blockDrop.after ? 'drop-after' : 'drop-before') : ''}`}
      >
        {sectionHead(
          sectionsOpen.projects,
          t`项目`,
          () => toggleSection('projects'),
          <>
            <TipGroup>
              <TipItem text={t`排序与分区`} side="top">
                <button
                  className="section-action"
                  aria-label={t`排序与分区`}
                  aria-haspopup="menu"
                  aria-expanded={sidebarMenu !== null}
                  onClick={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    setSidebarMenu({ x: rect.right, y: rect.bottom + 4 });
                  }}
                >
                  <SlidersHorizontalIcon size={14} />
                </button>
              </TipItem>
              <TipItem text={t`添加项目`} side="top">
                <button className="section-action" onClick={onAddProject} aria-label={t`添加项目`}>
                  <PlusIcon size={14} />
                </button>
              </TipItem>
              {allPaths.length > 0 && (
                <TipItem text={allCollapsed ? t`展开所有分组` : t`收起所有分组`} side="top">
                  <button
                    className="section-action"
                    onClick={toggleAll}
                    aria-label={allCollapsed ? t`展开所有分组` : t`收起所有分组`}
                  >
                    {allCollapsed ? <ChevronsUpDown size={14} /> : <ChevronsDownUp size={14} />}
                  </button>
                </TipItem>
              )}
            </TipGroup>
          </>,
          undefined,
          block,
          sidebarMenu !== null,
          sectionsOpen.projects ? null : hiddenAttentionOf(orderedProjects.flatMap((project) => project.sessions)),
        )}
        <Collapse fade open={sectionsOpen.projects}>
          {orderedProjects.map(projectRow)}
          {/* The head's plus appears only on hover. With no projects there is
              nothing below it to lead the eye, so offer the action as a row;
              once the list exists, hover on a project carries the action. */}
          {orderedProjects.length === 0 && (
            <button type="button" className="sidebar-add-project" onClick={onAddProject}>
              <PlusIcon size={14} />
              <span>{t`添加项目`}</span>
            </button>
          )}
        </Collapse>
      </section>
    );
  };

  const renderBlock = (block: SidebarBlock) => {
    if (block.kind === 'pinned') return pinnedBlockRow(block);
    if (block.kind === 'projects') return projectsBlockRow(block);
    return customSectionRow(block);
  };

  const brand = <Brand />;
  const canCreateChat = allPaths.length > 0;
  const projectMenuIndex = projectMenu
    ? orderedProjects.findIndex((section) => section.project.path === projectMenu.project.path)
    : -1;
  const menuSection = menu
    ? sections.customSections.find((section) => section.sessions.some((item) => item.id === menu.session.id))
    : undefined;
  // Section membership is independent of pin state: a pinned session still
  // sits in its section for the 移至分区 submenu even though its row renders
  // in 置顶 first.
  const menuStoredSection = menu
    ? sidebarSections.find((section) => section.sessionIds.includes(menu.session.id))
    : undefined;
  const menuProject = menu
    ? sections.projects.find((section) => section.sessions.some((item) => item.id === menu.session.id))
    : undefined;
  // A phone has no drag, so the sheet offers explicit up/down steps inside the
  // row's current container. Pinned, sections and projects each have their own
  // manual order; the activity view has none.
  const menuContainerOrder = menu
    ? menu.session.pinnedAt
      ? orderedPinned.map((item) => item.id)
      : menuSection
        ? menuSection.sessions.map((item) => item.id)
        : menuProject
          ? projectVisibleSessions(menuProject.sessions, menuProject.project.path).map((item) => item.id)
          : []
    : [];
  const menuIndex = menu ? menuContainerOrder.indexOf(menu.session.id) : -1;
  const canMoveInContainer = page && mode === 'projects' && menuIndex >= 0;
  const menuSectionTargets = sidebarSections.map((section) => ({ id: section.id, name: section.name }));
  // One action for both shells: the desktop keeps its full-width row, the
  // phone puts the same handler in the 44px navigation bar.
  const createChat = () => {
    onNewChatActive();
    onClose();
  };
  const openPlusMenu = (anchor: HTMLElement) => {
    const rect = anchor.getBoundingClientRect();
    const right = Math.max(6, window.innerWidth - rect.right);
    const left = Math.max(6, window.innerWidth - right - PLUS_MENU_WIDTH);
    // Keep the arrow under the button even after the menu is clamped inward.
    const arrow = Math.max(14, Math.min(PLUS_MENU_WIDTH - 20, rect.left + rect.width / 2 - left - 5));
    setPlusMenu({ top: rect.bottom + 10, right, arrow });
  };

  return (
    <>
      {open && <div className="drawer-scrim" onClick={onClose} />}
      <aside
        className={`sidebar ${open ? 'open' : ''}${page ? ' sidebar-page' : ''}${drag && drag.kind !== 'reference' ? ' dragging' : ''}`}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onDragOver={(event) => {
          // Valid rows and containers stop propagation; reaching the root
          // means no container accepts this row, so the insertion line must
          // not outlive the hovered target.
          if (dragRef.current?.kind === 'session') {
            setDropTarget(null);
            return;
          }
          // Blocks and projects only accept drops inside the list; hovering
          // the header, footer or a non-drop pane clears the line.
          if ((event.target as HTMLElement).closest('.sidebar-scroll')) return;
          setDropTarget(null);
        }}
        onContextMenu={
          page
            ? undefined
            : (event) => {
                // Rows, headers and controls own their own context menus; the
                // empty area gets the creation actions.
                const target = event.target as HTMLElement;
                if (
                  target.closest(
                    'button, a, input, textarea, select, [role="menu"], [role="dialog"], .session-row-wrap, .project-row, .section-head',
                  )
                )
                  return;
                event.preventDefault();
                setBlankMenu({ x: event.clientX, y: event.clientY });
              }
        }
      >
        <HintModifierSync modifier={sessionShortcutModifier} />
        {page ? (
          <MobileRootHeader
            title={t`会话`}
            leading={
              <button
                type="button"
                className={`mobile-head-btn${mode === 'activity' ? ' active' : ''}`}
                aria-label={mode === 'activity' ? t`返回项目视图` : t`查看最近活动`}
                aria-pressed={mode === 'activity'}
                onClick={onToggleMode}
              >
                <CompassIcon size={20} />
              </button>
            }
            actions={
              <>
                <button type="button" className="mobile-head-btn" aria-label={t`搜索会话`} onClick={onOpenSearch}>
                  <SearchIcon size={20} />
                </button>
                <button
                  type="button"
                  className="mobile-head-btn"
                  aria-label={mode === 'activity' ? t`新会话` : t`新建会话或添加项目`}
                  aria-haspopup="menu"
                  aria-expanded={plusMenu !== null}
                  onClick={(event) => openPlusMenu(event.currentTarget)}
                >
                  <PlusIcon size={22} />
                </button>
              </>
            }
          />
        ) : (
          <>
            {!open && !collapsed && onToggleSidebar && (
              <div className="sidebar-topbar">
                <TipGroup>
                  <SidebarToggle collapsed={false} onToggle={onToggleSidebar} />
                  {showHistory && <HistoryControls />}
                </TipGroup>
              </div>
            )}
            <div className="sidebar-head">
              {/* The wordmark sits in the conversation sidebar, not in the rail.
                It is a static label: the "新会话" action below owns starting a
                chat, so the mark carries no click target and no tooltip. */}
              <div className="sidebar-brand">{brand}</div>
              <div className="sidebar-head-actions">
                <TipGroup>
                  <TipItem
                    text={
                      <>
                        {mode === 'activity' ? t`返回项目视图` : t`查看最近活动`}
                        {activityShortcut ? (
                          <>
                            {' '}
                            <Kbd>{activityShortcut}</Kbd>
                          </>
                        ) : null}
                      </>
                    }
                    side="bottom"
                  >
                    <button
                      className={`btn-icon view-toggle${mode === 'activity' ? ' active' : ''}`}
                      aria-label={mode === 'activity' ? t`返回项目视图` : t`查看最近活动`}
                      aria-pressed={mode === 'activity'}
                      onClick={onToggleMode}
                    >
                      <CompassIcon size={17} />
                    </button>
                  </TipItem>
                  <TipItem
                    text={
                      searchShortcut ? (
                        <>
                          {t`搜索会话`} <Kbd>{searchShortcut}</Kbd>
                        </>
                      ) : (
                        t`搜索会话`
                      )
                    }
                    side="bottom"
                  >
                    <button
                      className="btn-icon"
                      aria-label={t`搜索会话`}
                      onClick={() => {
                        // The drawer covers the palette on a phone.
                        onClose();
                        onOpenSearch();
                      }}
                    >
                      <SearchIcon size={17} />
                    </button>
                  </TipItem>
                </TipGroup>
              </div>
            </div>
          </>
        )}

        {!page && (
          <nav className="sidebar-views" aria-label={t`视图`}>
            <button
              className={`new-chat-btn ${newChatActive ? 'active' : ''}`}
              onClick={createChat}
              aria-label={t`新会话`}
              aria-current={newChatActive ? 'page' : undefined}
              disabled={!canCreateChat}
            >
              <SquarePenIcon size={14} />
              <span>{t`新会话`}</span>
            </button>
            {navItems.length > 0 && onSaveNav && (
              <SidebarNav
                items={navItems}
                order={navOrder}
                hidden={navHidden}
                onSave={onSaveNav}
                onNavigate={onClose}
              />
            )}
          </nav>
        )}

        <div
          className={`sidebar-scroll hm-scroll-reserve${scrolled ? ' scrolled' : ''}${moreBelow ? ' more-below' : ''}`}
          ref={scrollRef}
          data-mobile-scroll=""
          onPointerOverCapture={onSidebarPointerOverCapture}
          onPointerOutCapture={onSidebarPointerOutCapture}
          onPointerMoveCapture={onSidebarPointerMoveCapture}
          onDragOver={(event) => {
            // Blocks and project groups resolve their boundary from the
            // pointer, including the gaps between them. Without a child
            // claiming the event, the line must not fall back to the end.
            const kind = dragRef.current?.kind;
            if (kind === 'block') {
              event.preventDefault();
              if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
              resolveBlockDropAt(event.clientY);
              return;
            }
            if (kind === 'project') {
              event.preventDefault();
              if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
              resolveProjectDropAt(event.clientY);
              return;
            }
            if (kind === 'session') setDropTarget(null);
          }}
          onDrop={(event) => {
            const kind = dragRef.current?.kind;
            if (kind !== 'block' && kind !== 'project') return;
            event.preventDefault();
            if (kind === 'block') finishBlockDrag(true);
            else finishProjectDrag(true);
          }}
        >
          <HoverCardGroupProvider host={hoverCardGroup}>
            {mode === 'activity' ? (
              <>
                {activitySections.map((section) =>
                  section.sessions.length === 0 ? null : (
                    <section className="sidebar-section" key={section.bucket}>
                      {sectionHead(
                        activityOpen[section.bucket],
                        activityLabel(section.bucket),
                        () => toggleActivitySection(section.bucket),
                        undefined,
                        undefined,
                        undefined,
                        false,
                        activityOpen[section.bucket] ? null : hiddenAttentionOf(section.sessions),
                      )}
                      <Collapse fade open={activityOpen[section.bucket]}>
                        <VirtualList
                          className="sidebar-session-list"
                          scrollerRef={scrollRef}
                          items={section.sessions}
                          itemKey={(session) => session.id}
                          estimateHeight={32}
                          gap={1}
                          reveal={
                            relocateReveal ? { key: relocateReveal.sessionId, nonce: relocateReveal.nonce } : null
                          }
                          renderItem={(session) => sessionRow(session, { activity: true })}
                        />
                      </Collapse>
                    </section>
                  ),
                )}
                {!hasActivity && <div className="empty-hint">{t`最近没有会话`}</div>}
              </>
            ) : (
              <>{orderedBlocks.map(renderBlock)}</>
            )}
          </HoverCardGroupProvider>
        </div>

        {!page && (onOpenSettings || updateAction || isDevBuild) && (
          <div className="sidebar-foot">
            {onOpenSettings && (
              <button
                type="button"
                className={`settings-entry${settingsActive ? ' active' : ''}`}
                data-nav-id="settings"
                aria-label={t`设置`}
                aria-current={settingsActive ? 'page' : undefined}
                onPointerEnter={onOpenSettingsPreload}
                onClick={() => {
                  onOpenSettings();
                  onClose();
                }}
              >
                <SettingsIcon size={16} />
                <span>{t`设置`}</span>
              </button>
            )}
            {isDevBuild ? (
              <Tip text={t`当前为开发环境`} side="top">
                <span className="sidebar-dev-badge" aria-label={t`当前为开发环境`}>
                  DEV
                </span>
              </Tip>
            ) : (
              updateAction && (
                <Tip text={updateAction.label} side="top">
                  <button
                    type="button"
                    className="sidebar-update-btn"
                    aria-label={updateAction.label}
                    onClick={updateAction.onClick}
                  >
                    <DownloadIcon size={16} />
                    {updateAction.progress !== undefined && (
                      <svg className="sidebar-update-progress" viewBox="0 0 24 24" aria-hidden>
                        <circle className="sidebar-update-progress-track" cx="12" cy="12" r="10" />
                        <circle
                          className="sidebar-update-progress-value"
                          cx="12"
                          cy="12"
                          r="10"
                          pathLength={100}
                          strokeDasharray={`${Math.max(0, Math.min(100, updateAction.progress))} 100`}
                        />
                      </svg>
                    )}
                    {updateAction.tone && <span className="sidebar-update-badge" data-tone={updateAction.tone} />}
                  </button>
                </Tip>
              )
            )}
          </div>
        )}
      </aside>

      {page &&
        plusMenu &&
        createPortal(
          <div className="mobile-plus-layer" onClick={() => setPlusMenu(null)}>
            <div
              className="mobile-plus-menu"
              role="menu"
              aria-label={mode === 'activity' ? t`新会话` : t`新建会话或添加项目`}
              style={{ top: plusMenu.top, right: plusMenu.right }}
              onClick={(event) => event.stopPropagation()}
            >
              <span className="mobile-plus-arrow" aria-hidden="true" style={{ left: plusMenu.arrow }} />
              <button
                type="button"
                role="menuitem"
                className="mobile-plus-row"
                disabled={!canCreateChat}
                onClick={() => {
                  setPlusMenu(null);
                  if (canCreateChat) createChat();
                }}
              >
                <SquarePenIcon size={22} />
                <span>{t`新会话`}</span>
              </button>
              {mode === 'projects' && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="mobile-plus-row"
                    onClick={() => {
                      setPlusMenu(null);
                      onAddProject();
                    }}
                  >
                    <FolderPlusIcon size={22} />
                    <span>{t`添加项目`}</span>
                  </button>
                  <div className="mobile-plus-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={sessionSortMode === 'manual'}
                    className="mobile-plus-row"
                    onClick={() => {
                      setPlusMenu(null);
                      onSaveSessionSortMode('manual');
                    }}
                  >
                    <HandIcon size={22} />
                    <span>{t`手动排序`}</span>
                    {sessionSortMode === 'manual' && <CheckIcon size={16} className="mobile-plus-check" />}
                  </button>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={sessionSortMode === 'updated'}
                    className="mobile-plus-row"
                    onClick={() => {
                      setPlusMenu(null);
                      onSaveSessionSortMode('updated');
                    }}
                  >
                    <ClockIcon size={22} />
                    <span>{t`最近更新`}</span>
                    {sessionSortMode === 'updated' && <CheckIcon size={16} className="mobile-plus-check" />}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="mobile-plus-row"
                    onClick={() => {
                      setPlusMenu(null);
                      setSectionDialog({ mode: 'create' });
                    }}
                  >
                    <FolderInputIcon size={22} />
                    <span>{t`新建分区`}</span>
                  </button>
                </>
              )}
            </div>
          </div>,
          document.body,
        )}

      {menu && (
        <SessionMenu
          session={menu.session}
          backends={backends}
          x={menu.x}
          y={menu.y}
          alignRight={menu.alignRight}
          sheet={page}
          onClose={() => setMenu(null)}
          onRename={() => beginRename(menu.session)}
          onCopyId={() => {
            onCopyId(menu.session);
            setMenu(null);
          }}
          onRevealFile={() => {
            onRevealFile(menu.session);
            setMenu(null);
          }}
          onOpenInNewWindow={() => {
            onOpenInNewWindow(menu.session);
            setMenu(null);
          }}
          onFork={() => {
            onFork(menu.session);
            setMenu(null);
          }}
          onExportMarkdown={() => {
            onExportMarkdown(menu.session);
            setMenu(null);
          }}
          onExportHtml={() => {
            onExportHtml(menu.session);
            setMenu(null);
          }}
          onTogglePin={() => {
            const action: SidebarMotionAction = menu.session.pinnedAt ? 'unpin' : 'pin';
            runSidebarAction(menu.session, action, null, () => onTogglePin(menu.session));
            setMenu(null);
          }}
          onToggleUnread={() => {
            onToggleUnread(menu.session);
            setMenu(null);
          }}
          onToggleArchive={() => {
            runSidebarAction(menu.session, 'archive', null, () => onToggleArchive(menu.session));
            setMenu(null);
          }}
          onDelete={() => {
            setMenu(null);
            onDelete(menu.session);
          }}
          onMoveUp={
            canMoveInContainer
              ? () => {
                  setMenu(null);
                  moveSessionBy(menu.session, -1);
                }
              : undefined
          }
          onMoveDown={
            canMoveInContainer
              ? () => {
                  setMenu(null);
                  moveSessionBy(menu.session, 1);
                }
              : undefined
          }
          canMoveUp={canMoveInContainer && menuIndex > 0}
          canMoveDown={canMoveInContainer && menuIndex < menuContainerOrder.length - 1}
          sectionTargets={menuSectionTargets}
          currentSectionId={menuStoredSection?.id}
          currentSectionName={menuStoredSection?.name}
          onMoveToSection={(sectionId) => {
            const session = menu.session;
            setMenu(null);
            if (sectionId === menuStoredSection?.id) return;
            onMoveSessionToSection(session, sectionId);
          }}
          onRemoveFromSection={
            menuStoredSection
              ? () => {
                  const session = menu.session;
                  setMenu(null);
                  onMoveSessionToProject(session);
                }
              : undefined
          }
          onCreateSection={() => {
            const session = menu.session;
            setMenu(null);
            setSectionDialog({ mode: 'create', session });
          }}
          relocateProjects={orderedProjects.map((section) => section.project)}
          onRelocate={
            onRelocateSession
              ? (projectPath) => {
                  const session = menu.session;
                  setMenu(null);
                  onRelocateSession(session, projectPath);
                }
              : undefined
          }
        />
      )}

      {projectMenu && (
        <ProjectMenu
          project={projectMenu.project}
          x={projectMenu.x}
          y={projectMenu.y}
          sheet={page}
          canNewChat={projectMenu.project.exists !== false}
          onNewChat={
            page
              ? () => {
                  onNewChat(projectMenu.project.path);
                }
              : undefined
          }
          onClose={() => setProjectMenu(null)}
          onRename={() => beginProjectRename(projectMenu.project)}
          onOpenInFileManager={() => {
            onOpenProject(projectMenu.project);
            setProjectMenu(null);
          }}
          onMerge={() => {
            setProjectMenu(null);
            onMergeProject(projectMenu.project);
          }}
          canMerge={!hasMergedSources(projectMenu.project)}
          onRemove={() => {
            setProjectMenu(null);
            onRemoveProject(projectMenu.project);
          }}
          onMoveUp={page && projectMenuIndex >= 0 ? () => moveProjectBy(projectMenu.project.path, -1) : undefined}
          onMoveDown={page && projectMenuIndex >= 0 ? () => moveProjectBy(projectMenu.project.path, 1) : undefined}
          canMoveUp={projectMenuIndex > 0}
          canMoveDown={projectMenuIndex >= 0 && projectMenuIndex < orderedProjects.length - 1}
        />
      )}
      {sidebarMenu && (
        <SidebarMenu
          x={sidebarMenu.x}
          y={sidebarMenu.y}
          mode={sessionSortMode}
          onSelectMode={onSaveSessionSortMode}
          onCreateSection={() => setSectionDialog({ mode: 'create' })}
          onClose={() => setSidebarMenu(null)}
        />
      )}

      {blankMenu && (
        <SidebarBlankMenu
          x={blankMenu.x}
          y={blankMenu.y}
          onNewChat={() => {
            onNewChatActive();
            onClose();
          }}
          onCreateSection={() => setSectionDialog({ mode: 'create' })}
          onAddProject={() => {
            onAddProject();
            onClose();
          }}
          onClose={() => setBlankMenu(null)}
        />
      )}

      {sectionMenu &&
        (() => {
          const section = sections.customSections.find((item) => item.id === sectionMenu.id);
          if (!section) return null;
          return (
            <SectionMenu
              name={section.name}
              x={sectionMenu.x}
              y={sectionMenu.y}
              sheet={page}
              onRename={() => setSectionDialog({ mode: 'rename', id: section.id, name: section.name })}
              onRemove={() => onDeleteSection(section.id)}
              onClose={() => setSectionMenu(null)}
            />
          );
        })()}

      <SectionNameDialog
        open={sectionDialog !== null}
        title={sectionDialog?.mode === 'rename' ? t`编辑分区` : t`新建分区`}
        initialName={sectionDialog?.mode === 'rename' ? sectionDialog.name : ''}
        existingNames={sections.customSections
          .filter((section) => sectionDialog?.mode !== 'rename' || section.id !== sectionDialog.id)
          .map((section) => section.name)}
        confirmLabel={sectionDialog?.mode === 'rename' ? t`保存` : t`创建分区`}
        onSubmit={(name) => {
          if (!sectionDialog) return;
          if (sectionDialog.mode === 'rename') onRenameSection(sectionDialog.id, name);
          else onCreateSection(name, sectionDialog.session);
        }}
        onClose={() => setSectionDialog(null)}
      />
    </>
  );
}
