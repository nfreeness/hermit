import {
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  DEFAULT_DISPLAY,
  DEFAULT_NOTIFICATIONS,
  SIDEBAR_BLOCK_PINNED,
  SIDEBAR_BLOCK_PROJECTS,
  SESSION_BOUNDED_DETAIL_CAPABILITY,
  SESSION_ORIGIN_RUN_CAPABILITY,
  SESSION_STATE_WATCH_CAPABILITY,
  SESSION_TAIL_CAPABILITY,
  VIEW_SUBSCRIPTION_CAPABILITY,
  applyShortcutPatch,
  mergeProjectOrder,
  mergeSectionOrder,
} from '@hermit/protocol';
import type {
  AccountPreferences,
  AgentBackend,
  AgentBackendInfo,
  Capabilities,
  ClientMsg,
  DisplayPreferences,
  GoalState,
  ImageRef,
  Item,
  NotificationPreferences,
  NumberShortcutTarget,
  PermissionMode,
  ProjectInfo,
  ProjectVisibility,
  RunSnapshot,
  ServerMsg,
  SessionControl,
  SessionControlForkPlan,
  SessionSortMode,
  SessionPromptSummary,
  SessionSummary,
  ShortcutPatch,
  SidebarCommand,
  SubagentInfo,
  BackgroundTaskInfo,
  SystemPromptsResponse,
  TurnInfo,
} from '@hermit/protocol';
import {
  RUN_RESYNC_TIMEOUT_MS,
  applyRunResyncFrame,
  emptyRunResyncAssembly,
  isRunResyncServerFrame,
  type RunResyncAssembly,
} from '@hermit/protocol';
import { api, ApiError, clientId, onConfigRecoveryRequired } from './api';
import { resolveDraftBackend, resolveDraftSelection } from './utils/draft-selection';
import {
  deleteSidebarSectionOptimistic,
  insertSidebarSectionOptimistic,
  moveSessionToSectionOptimistic,
  removeSessionFromSectionsOptimistic,
  renameSidebarSectionOptimistic,
  setSessionSortModeOptimistic,
} from './utils/sidebarOptimistic';
import { isDevBuild } from './env';
import {
  setDisplay as persistDisplay,
  setNotifications as persistNotifications,
  setPrimaryNumberShortcutTarget,
} from './prefs/store';
import { useDevicePrefs } from './prefs/useDevicePrefs';
import { observeRenderSnapshot } from './perf/observe';
import { useLocale } from './i18n/LocaleProvider';
import { errorText } from './i18n/server-errors';
import type { ExportFormat } from './export/session-export';
import { ApprovalCards, PlanHandoffCard } from './components/ApprovalCards';
import { Composer, type ChatMode, type ComposerGoalActions } from './components/Composer';
import { ConnectionStatusBar, useConnectionNoticeVisible } from './components/ConnectionStatusBar';
import { activeNoticeSlot, dataNoticeVisible } from './state/connectionRecovery';
import { SessionHoldDock } from './components/SessionHoldDock';
import { QueueReadOnlyStrip } from './components/QueuePanel';
import { ConfirmDialog } from './components/ConfirmDialog';
import { ConfigRecoveryDialog } from './components/ConfigRecoveryDialog';
import { UpdateReadyDialog } from './components/UpdateReadyDialog';
import { WhatsNewDialog } from './components/WhatsNewDialog';
import { FsPicker } from './components/FsPicker';
import { AppShell } from './components/layout/AppShell';
import { WorkspaceHeader, WorkspacePageHeader } from './components/layout/WorkspaceHeader';
import { LoadFullItemContext, MessageItem, TurnMeta, TurnView } from './components/Message';
import { MessageNav, NAV_JUMP_TOP_OFFSET_PX } from './components/MessageNav';
import { LogoMark } from './components/LogoMark';
import { BootSplash } from './components/BootSplash';
import { NewChatView } from './components/NewChatView';
import { MergeProjectDialog } from './components/MergeProjectDialog';
import { PermissionCards } from './components/PermissionCards';
import { FilePreviewOverlay, type FileTarget } from './components/preview/FilePreviewOverlay';
import { FileLinkMenu } from './components/FileLinkMenu';
import { ImageLightbox, type LightboxState } from './components/preview/ImageLightbox';
import { ShortcutHelpDialog } from './components/ShortcutHelpDialog';
import { LazyBoundary } from './components/ui/LazyBoundary';
import { CostsPageSkeleton } from './components/costs/CostsSkeleton';
import { ExtensionsPageSkeleton } from './components/extensions/ExtensionsSkeleton';
import { MobileCostsPageSkeleton } from './components/mobile/MobileCostsSkeleton';
import { RemotePageSkeleton } from './components/remote/RemotePageSkeleton';
import { SettingsSkeleton } from './components/settings/SettingsSkeleton';
import { preloadIdleViews, preloadedView, preloadViewOnIntent, viewChunks, type LazyViewId } from './viewChunks';
import { QuestionWizard } from './components/QuestionWizard';
import { SearchPalette } from './components/SearchPalette';
import { FindBar } from './components/FindBar';
import { RightSidebar } from './components/RightSidebar/RightSidebar';
import type { SideChatState } from './components/RightSidebar/SideChatTab';
import type { SettingsTab } from './components/settings/SettingsView';
import {
  activitySessionOrder,
  buildActivitySections,
  buildSidebarSections,
  orderSidebarBlocks,
} from './components/sidebar/grouping';
import { loadSidebarMode, saveSidebarMode, type SidebarMode } from './components/sidebar/mode';
import { resolveSidebarNavHidden, resolveSidebarNavOrder } from './components/sidebar/navigation';
import type { SidebarNavItem } from './components/sidebar/SidebarNav';
import { serverNowMs, serverTimeZone } from './state/serverClock';
import { notifyEvent, setAttentionBadge, setNotificationOpenHandler } from './notify';
import {
  doneNotificationBody,
  errorNotificationBody,
  externalWaitNotificationBody,
  permissionNotificationBody,
  planNotificationBody,
  questionNotificationBody,
  sessionNotificationTitle,
} from './notificationCopy';
import {
  canShowFileManagerActions,
  desktopBridge,
  fileManagerPlatform,
  type DesktopCommand,
  type OpenSessionIntent,
} from './desktop';
import { SESSION_SLOT_IDS, matchesKeyboardEvent, secondaryNumberCombo } from './shortcuts/registry';
import { getShortcutOverrides, isShortcutRecording, setShortcutOverrides } from './shortcuts/store';
import {
  commitNavigation,
  initNavigation,
  moveNavigation,
  navigationKey,
  readCurrentNavigation,
  reconcileNavigation,
  registerNavigationAdapter,
  replaceNavigation,
  type ChatNavigationState,
} from './state/navigation';
import { useHistoryMouseButtons } from './state/useNavigationHistory';
import { isDialogOpen } from './components/ui/Dialog';
import { useAppShortcut, useAppShortcuts, useSessionNumberHints, useShortcutState } from './shortcuts/useShortcut';
import { attentionSessionIds, invisibleSessionIds, notificationGate } from './state/attention';
import { Sidebar, type SidebarSessionTarget } from './components/Sidebar';
import { TerminalPanel } from './components/terminal/TerminalPanel';
import { TerminalEngineProvider, requestTerminalTab } from './components/terminal/TerminalEngine';
import { MobileChatHeader, MobileDetailHeader, MobileShell, type MobileTab } from './components/mobile/MobileShell';
import { TokenGate } from './components/TokenGate';
import { Toast, type ToastContent, type ToastNotify } from './components/ui/Toast';
import { Notice } from './components/ui/Notice';
import { ScrollArea } from './components/ui/ScrollArea';
import { Tip } from './components/ui/Tooltip';
import { MOBILE_QUERY, TOUCH_QUERY, useMediaQuery } from './utils/media';
import { transcriptNoticeText, type TranscriptNoticeKey } from './utils/transcriptNotice';
import {
  builtinPromptChoices,
  builtinPromptId,
  isBuiltinPromptId,
  promptAppliesToBackend,
  promptPickSurvivesBackendChange,
} from './utils/prompts';
import { pinnedAfterToggle, hasAvailableBackend } from './utils/backend-tabs';
import { consumeOverlayBack, dismissPhoneOverlays } from './utils/overlayBack';
import {
  activeRunForSession,
  editAnchorForSession,
  goalForSession,
  pendingCountsForSessions,
  pendingSessions,
  queueKey,
  runForSession,
  runRunningInList,
  sessionRunningInList,
  totalPending,
} from './state/runs';
import { RunResyncQueue, helloRunResyncTargets, snapshotRunResyncTargets } from './state/runResyncQueue';
import { useClientStores } from './state/clientStoreProvider';
import {
  useRunsMetaIndex,
  useRunsSlice,
  useRunStructure,
  useSessionEntity,
  useSessionLiveRows,
  useViewRowItem,
  useViewRowItems,
} from './state/clientStoreHooks';
import {
  currentTurnEntryIndexFor,
  groupRowTurns,
  lastOpenQuestionDesc,
  mergeViewRows,
  resolveViewRowItem,
  rowRenderKey,
  trimDescFromEdit,
  viewRowQuestionTools,
  type LiveRowRef,
  type RowDesc,
  type RowRenderEntry,
  type RowTurnEntry,
  type ViewRow,
} from './state/rowDesc';
import {
  RESTORE_MAX_PAGES,
  RESTORE_MAX_ROWS,
  VIRTUAL_OVERSCAN,
  VIRTUALIZE_AFTER_ROWS,
  WINDOW_ROWS,
} from './state/memoryBudget';
import type { HistoryLoadOutcome } from './state/historyLoad';
import { TurnViewContext, type createTurnViewStore, turnViewStoreForScope } from './state/turnView';
import { KeyedRowMetrics, type KeyedAnchor } from './utils/virtualRows';
import { isLocalRow, lastServerRow, newestTrimLimitFor } from './state/transcriptPage';
import {
  clearComposerDraft,
  draftSessionIds as listDraftSessionIds,
  getComposerDraft,
  hasComposerDraft,
  isDraftStorageKey,
  saveComposerDraft,
} from './state/drafts';
import {
  classifyDraftSnapshot,
  draftEvidenceCandidates,
  draftRestoreDecision,
  reconcileDraftRun,
  summarizeDraftTitle,
  type DraftOwner,
  type DraftRollbackReason,
  type DraftSnapshotDecision,
} from './state/draftRun';
import { DraftUnconfirmedBar, type DraftUnconfirmedState } from './components/DraftUnconfirmedBar';
import {
  appendAttachments,
  MAX_IMAGES,
  reconcileAttachments,
  removeAttachment,
  type AttachmentState,
  type IncomingAttachment,
} from './state/attachments';
import {
  clearInFlightSends,
  confirmInFlightSend,
  mergeRestoredComposer,
  mergeRestoredDraft,
  recordInFlightSend,
  takeInFlightSends,
  type InFlightSend,
} from './state/inFlightSends';
import { useSessionsData, type DetailGoalPolicy, type OlderPageSource } from './state/sessions';
import { unreadClearTimestamp } from './state/unreadAck';
import { BASE_CLIENT_CAPABILITIES, negotiatedClientCapabilities } from './state/sessionTail';
import { isPageHidden } from './state/pageVisibility';
import { canAutoReadOpen, hasVisibleOpenContent, isPaintableOpen } from './state/sessionOpen';
import {
  emptyOutlineState,
  mergeOutlineNavEntries,
  outlineAutoShouldContinue,
  outlineEntryZone,
  outlineRemainingCount,
  windowOutlineBounds,
  type OutlineNavEntry,
  type OutlineWindowRowInput,
} from './state/outline';
import { isSessionWatchedNow, usePresence } from './state/presence';
import { rightSidebarKey, useLayout } from './state/layout';
import { START_FOCUSED } from './state/focusedWindow';
import type { RsbTabKind } from './state/layout';
import {
  DRAFT_SESSION_KEY,
  adoptDraftTerminals,
  forgetSessionTabs,
  moveSessionTabsToPanel,
} from './state/terminalTabs';
import { sendTermMessage } from './components/terminal/useTerminalSocket';
import { deleteCachedSessionView, readCachedSessionView, scheduleCachedSessionView } from './state/sessionCache';
import {
  captureAnchor,
  captureView,
  clearSessionView,
  findAnchor,
  findTimelineRow,
  firstAnchorRow,
  readSessionView,
  timelineRowsAtTop,
  writeSessionView,
  type SessionView,
} from './state/viewState';

/** Reading position memory + its small persisted copy travel together. */
function forgetSessionView(id: string): void {
  clearSessionView(id);
  void deleteCachedSessionView(id);
}

function rememberSessionView(id: string, view: SessionView): void {
  writeSessionView(id, view);
  scheduleCachedSessionView(id, view);
}
import {
  contentTopOf,
  rebaseOlderAnchor,
  resolveOlderAnchorDelta,
  type AnchorRowTops,
  type OlderAnchor,
} from './utils/olderAnchor';
import {
  countNewContent,
  distanceFromBottom,
  foreignScrollLeavesTail,
  isScrollable,
  isUpwardWheelIntent,
  movedByReader,
  resolveFollowOnScroll,
  scrollBehaviorFor,
  scrollsNestedElement,
  selectionTouches,
  shouldDetachOnScrollbarDrag,
  shouldDetachOnUpIntent,
  shouldDetachOnWheel,
  tailAnchorOf,
  viewportMetrics,
  type TailAnchor,
  type ViewportMetrics,
} from './utils/scrollFollow';
import { useAppearance } from './theme/useAppearance';
import { useDesktopTitleBar } from './theme/useDesktopTitleBar';
import { copyTextToClipboard } from './utils/clipboard';
import { gallerySelection, type GalleryItem } from './utils/image-gallery';
import { fileManagerActionLabel, fileManagerRevealedToast } from './utils/file-manager';
import {
  pushSessionPath as pushSessionPathRaw,
  pushViewPath as pushViewPathRaw,
  sessionIdFromPath,
  viewFromPath,
  type ShellView,
} from './utils/route';
import { sessionReferenceSegments } from '@hermit/protocol/session-reference';
import { commandCatalog } from './utils/slashCommands';
import { CommandCatalogProvider } from './state/commandCatalog';
import { serverNowIso, syncServerClock } from './state/serverClock';
import { loadNewChatProjectPath, saveNewChatProjectPath } from './state/newChatProject';
import { useWebUpdate } from './state/webUpdate';
import { isUpdateVisible, runDesktopUpdateAction, useDesktopUpdate } from './state/desktopUpdate';
import { closeUpdateReadyPrompt, openUpdateReadyPrompt } from './state/updatePrompt';
import { updateButtonLabel } from './i18n/desktop-update';
import { buildSessionActivities, type TurnActivity } from './utils/activity';
import { mergeTasks } from './utils/tasks';
import { runningBackgroundCount } from './utils/process';
import { sessionActivity as resolveSessionActivity } from './utils/runActivity';
import { GoalBar } from './components/InteractionBars';
import { applyGoalEditEvent } from './utils/goalEditing';
import {
  controlAutoToast,
  controlChanged,
  controlFailureToast,
  controlForkPlan,
  controlSuccessToast,
  deriveSessionControl,
  goalBarActivityFor,
  pendingControlSettled,
  type ControlAction,
} from './utils/sessionControl';
import { projectForPath, resolveNewChatTarget, type NewChatFallback, type NewChatTarget } from './utils/projectPaths';
import {
  backendName,
  backendOf,
  capabilitiesBackendFor,
  capabilityKey,
  forkCutFor,
  goalControlFor,
  goalFromTranscript,
  isNativeGoalCommand,
  isNativeGoalControlCommand,
  questionCardActions,
  supportsFeature,
} from './utils/backend';
import {
  offersPlanHandoff,
  PlanHandoffFailure,
  planHandoffKey,
  planHandoffText,
  runPlanHandoff,
  type PlanHandoffText,
} from './utils/planHandoff';
import { resolvePermissionMode } from './utils/permissionModes';
import { clearComposerTyping, isComposerTypingRecently, markComposerTyping } from './utils/composerTyping';
import { finalStateTurnWorkedMs, frozenTurnForRun, liveTurnStartedAt, stateTurnLiveView } from './utils/turns';
import { isOpenQuestion } from './utils/questions';
import { logClientEvent, setClientSessionId } from './diagnostics/clientLog';
import {
  INITIAL_OLDER_PREFETCH,
  OLDER_SHORT_PAGE_SLACK_PX,
  olderPrefetchOrderKey,
  reduceOlderPrefetch,
  shouldPrefetchOlder,
  type OlderPrefetchEvent,
  type OlderPrefetchState,
} from './state/olderPrefetch';
import { helloNeedsSystemPromptRefresh, type SystemPromptsFetchState } from './state/helloRefresh';
import { useSocket, type ConnectionStatus } from './ws';
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  CheckIcon,
  CostIcon,
  PuzzleIcon,
  MonitorSmartphoneIcon,
  TrashIcon,
} from './components/Icons';
import { ProseLinkProvider } from './components/Markdown';
import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';

/**
 * Connection-loss copy: inside the transient resume grace the UI says the
 * connection is recovering instead of falsely reporting it as disconnected.
 */
function isTransientRecovery(status: ConnectionStatus): boolean {
  // A send can already fail on a socket that just died before the close event
  // moved the controller out of `online`; that is still transient recovery,
  // not a confirmed outage.
  if (status !== 'recovering' && status !== 'online') return false;
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

function connectionRetryToast(status: ConnectionStatus): string {
  return isTransientRecovery(status) ? t`连接正在恢复，请稍后再试` : t`连接已断开，正在重连`;
}

function connectionKeepInputToast(status: ConnectionStatus): string {
  return isTransientRecovery(status)
    ? t`连接正在恢复，刚才的内容未发送，稍后重试`
    : t`连接已断开，正在重连，输入已保留`;
}

function connectionEditKeepToast(status: ConnectionStatus): string {
  return isTransientRecovery(status)
    ? t`连接正在恢复，刚才的修改未发送，稍后重试`
    : t`连接已断开，正在重连，编辑内容已保留`;
}

function connectionRestoreToast(recovering: boolean): string {
  return recovering
    ? t`连接正在恢复，上一条消息尚未确认，已放回输入框`
    : t`连接断开，上一条消息状态未确认，已放回输入框`;
}

/**
 * Views that are never on the first screen: the first paint on a phone is the
 * conversation list, and a cold start over Funnel pays for every byte. Each
 * import is its own chunk; `viewChunks` is shared with the preloaders so a
 * hover or an idle warmup fetches the module the render will reuse. Keep the
 * chat transcript (`Message`, markdown) static: a deep link opens a
 * conversation immediately and a lazy fallback there would read as blank.
 */
const SettingsView = lazy(viewChunks.settings);
const CostsView = lazy(viewChunks.costs);
const MobileCostsView = lazy(viewChunks.mobileCosts);
const ExtensionsView = lazy(viewChunks.extensions);
const RemoteView = lazy(viewChunks.remote);

/** Settings is props-only: once its chunk is warm it renders without the fallback frame. */
function SettingsEntry(props: ComponentProps<typeof SettingsView>) {
  // Pick the path once per mount: flipping to the preloaded component after a
  // lazy mount would replace the root and discard drafts and scroll position.
  const [Ready] = useState(() => preloadedView('settings'));
  // Settings is outside the workspace trail: the mouse's back button is its
  // own back control, and forward is consumed with no action. Only the page
  // mounts this handler, so leaving settings removes it and the workspace
  // handler resumes.
  useHistoryMouseButtons(!props.mobile, (direction) => {
    if (direction === 'back') props.onBack();
  });
  return (
    <LazyBoundary
      fallback={
        <SettingsSkeleton
          mobile={props.mobile}
          page={props.mobile ? (props.mobilePage ?? null) : null}
          topbar={props.topbar}
          // Match the real page's Escape semantics: a phone detail page pops
          // first; everything else leaves settings.
          onBack={() => {
            if (props.mobile && props.mobilePage && props.onMobilePageChange) props.onMobilePageChange(null);
            else props.onBack();
          }}
        />
      }
    >
      {Ready ? <Ready {...props} /> : <SettingsView {...props} />}
    </LazyBoundary>
  );
}
/*
 * The lightbox, file preview and shortcut sheet stay in the main bundle: each
 * is under 2 KB gzipped, and a lazy chunk would make the first open wait a
 * round trip with nothing on screen. Only the full-page views above pay that.
 */

/** How long streamed deltas wait before the batch is applied; see App. */
const DELTA_FLUSH_MS = 32;
/**
 * While the user is typing, deltas wait this long. The composer keeps its own
 * text, so a delta no longer re-renders it; this protects the frame the
 * keystroke itself needs from a long Markdown parse and transcript reconcile.
 */
const TYPING_DELTA_FLUSH_MS = 250;
/** A draft write hits storage; coalesce keystrokes instead of writing each one. */
const DRAFT_WRITE_MS = 400;
/** Evidence detail reads for a draft reconcile time out after this long. */
const DRAFT_DETAIL_TIMEOUT_MS = 10_000;

const ACTIVE_KEY = 'hermit.active.v1';
const DRAFT_KEY = 'hermit.draft.v1';

/**
 * `?new=1` is how a new window asks for an empty conversation instead of the
 * last one. Consume it once at module load; a later session switch keeps the
 * remaining query string untouched.
 */
function consumeFreshWindow(): boolean {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('new') !== '1') return false;
    params.delete('new');
    const query = params.toString();
    history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
    return true;
  } catch {
    return false;
  }
}

const START_FRESH = consumeFreshWindow();

function readStoredActive(storage: Storage): { projectPath: string | null; sessionId: string | null } | null {
  try {
    const raw = storage.getItem(ACTIVE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as { projectPath?: unknown; sessionId?: unknown };
    return {
      projectPath: typeof value.projectPath === 'string' ? value.projectPath : null,
      sessionId: typeof value.sessionId === 'string' ? value.sessionId : null,
    };
  } catch {
    return null;
  }
}

function readActiveFrom(kind: 'local' | 'session'): { projectPath: string | null; sessionId: string | null } | null {
  try {
    return readStoredActive(kind === 'local' ? localStorage : sessionStorage);
  } catch {
    return null;
  }
}
/** A run before its first assistant row: the status line has no timeline. */
const EMPTY_TURN_PARTS: Parameters<typeof TurnView>[0]['parts'] = [];

interface TranscriptRowShared {
  questionTools: ReadonlySet<string>;
  sessionId: string | null;
  backends: readonly AgentBackendInfo[] | null;
  backend: AgentBackend | null;
  revealedMessage: string | null;
  onPreviewImage: (sources: string[], index: number, name?: string) => void;
  onPreviewFile: (path: string) => void;
  onEditResend?: (item: Extract<Item, { kind: 'user' }>, text: string, images: ImageRef[]) => void;
  onUsePrompt: (text: string) => void;
  onOpenSession: (id: string) => void;
}

/** One standalone transcript row; subscribes only to the item it renders. */
function TranscriptSingleRow({
  row,
  rowKey,
  shared,
  followUpText,
  pendingQuestionId,
  cancelled,
}: {
  row: ViewRow;
  rowKey: string;
  shared: TranscriptRowShared;
  followUpText: string | null;
  pendingQuestionId: string | null;
  cancelled: boolean;
}) {
  const item = useViewRowItem(row, shared.questionTools);
  if (!item) {
    return (
      <div
        className="message-anchor"
        data-item-id={row.desc.id}
        data-message-id={row.desc.id}
        data-transcript-row={rowKey}
      />
    );
  }
  return (
    <div className="message-anchor" data-item-id={item.id} data-message-id={item.id} data-transcript-row={rowKey}>
      <MessageItem
        item={item}
        revealed={shared.revealedMessage === item.id}
        onPreviewImage={shared.onPreviewImage}
        onPreviewFile={shared.onPreviewFile}
        onEditResend={shared.onEditResend}
        onUsePrompt={shared.onUsePrompt}
        onOpenSession={shared.onOpenSession}
        backends={shared.backends}
        backend={shared.backend}
        followUpText={followUpText}
        pendingQuestionId={pendingQuestionId}
      />
      {cancelled && <div className="turn-cancelled">{t`已取消`}</div>}
    </div>
  );
}

/** A tight group of internal bookkeeping rows; one row for virtualization. */
function TranscriptInternalGroup({
  rows,
  rowKey,
  shared,
}: {
  rows: readonly ViewRow[];
  rowKey: string;
  shared: TranscriptRowShared;
}) {
  const items = useViewRowItems(rows, shared.questionTools);
  return (
    <div className="internal-group" data-transcript-row={rowKey}>
      {items.map((item, index) => {
        if (!item) return null;
        return (
          <div
            className="message-anchor"
            key={`${rows[index]?.key ?? item.id}:${item.id}`}
            data-item-id={item.id}
            data-message-id={item.id}
          >
            <MessageItem
              item={item}
              sessionId={shared.sessionId}
              revealed={shared.revealedMessage === item.id}
              onPreviewImage={shared.onPreviewImage}
              onPreviewFile={shared.onPreviewFile}
              onUsePrompt={shared.onUsePrompt}
              onOpenSession={shared.onOpenSession}
              backends={shared.backends}
              backend={shared.backend}
            />
          </div>
        );
      })}
    </div>
  );
}

type TurnViewDataProps = Omit<Parameters<typeof TurnView>[0], 'parts' | 'activities' | 'rowKey'>;

/** One assistant turn; resolves only its own rows and its own activities. */
function TranscriptTurnRow({
  entry,
  rowKey,
  shared,
  subagents,
  sessionTasks,
  turnProps,
}: {
  entry: RowTurnEntry;
  rowKey: string;
  shared: TranscriptRowShared;
  subagents: SubagentInfo[];
  sessionTasks: BackgroundTaskInfo[];
  turnProps: TurnViewDataProps;
}) {
  const flatRows = useMemo(
    () => entry.parts.flatMap((part) => (part.kind === 'items' ? part.rows : [part.row])),
    [entry.parts],
  );
  const resolved = useViewRowItems(flatRows, shared.questionTools);
  const parts = useMemo(() => {
    const out: Parameters<typeof TurnView>[0]['parts'] = [];
    let offset = 0;
    for (const part of entry.parts) {
      if (part.kind === 'items') {
        const items: Extract<Item, { kind: 'assistant' }>[] = [];
        for (let i = 0; i < part.rows.length; i += 1) {
          const item = resolved[offset];
          offset += 1;
          if (item?.kind === 'assistant') items.push(item);
        }
        if (items.length > 0) out.push({ kind: 'items', items });
      } else {
        const item = resolved[offset];
        offset += 1;
        if (item) out.push({ kind: 'divider', item });
      }
    }
    return out;
  }, [entry.parts, resolved]);
  const items = useMemo(() => resolved.filter((item): item is Item => item !== undefined), [resolved]);
  const activities = useMemo(
    () => buildSessionActivities(items, subagents, sessionTasks),
    [items, subagents, sessionTasks],
  );
  return <TurnView {...turnProps} parts={parts} activities={activities} rowKey={rowKey} />;
}
const EMPTY_TURNS: TurnInfo[] = [];
const EMPTY_ROWS: readonly RowDesc[] = [];
const EMPTY_SESSIONS: readonly SessionSummary[] = [];
const EMPTY_LIVE_ROWS: readonly LiveRowRef[] = [];

type TranscriptContentRow =
  | { kind: 'entry'; key: string; entry: RowRenderEntry; index: number }
  | { kind: 'internal'; key: string; rows: ViewRow[] };

type TranscriptRenderRow =
  | TranscriptContentRow
  | { kind: 'historyNotice'; key: 'notice:history' }
  | { kind: 'interruptNotice'; key: 'notice:interrupt' }
  | { kind: 'running'; key: 'running' }
  | { kind: 'meta'; key: 'meta' };
/** A session that has no side conversation yet. */
const EMPTY_SIDE_CHAT: SideChatState = { messages: [], pending: false, activeRequestId: null };

type WorkbenchSidebarProps = Omit<
  ComponentProps<typeof RightSidebar>,
  'phone' | 'open' | 'maximized' | 'onOpenBottomTerminal' | 'onToggleMaximize' | 'onClose' | 'onToast'
>;

type WorkbenchPaneProps = {
  /**
   * Everything both shells wire the same way. The differing props below are
   * explicit so phone behaviour cannot silently follow the desktop shell.
   */
  sidebar: WorkbenchSidebarProps;
  phone: boolean;
  open: boolean;
  maximized: boolean;
  onOpenBottomTerminal?: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
  onToast: ToastNotify;
};

/**
 * The right workbench as both shells render it. Module level on purpose: a
 * component declared inside `App` is a new type on every render, which would
 * remount the panel and lose its tabs, terminal and scroll position.
 */
function WorkbenchPane({
  sidebar,
  phone,
  open,
  maximized,
  onOpenBottomTerminal,
  onToggleMaximize,
  onClose,
  onToast,
}: WorkbenchPaneProps) {
  return (
    <RightSidebar
      {...sidebar}
      phone={phone || undefined}
      open={open}
      maximized={maximized}
      onOpenBottomTerminal={onOpenBottomTerminal}
      onToggleMaximize={onToggleMaximize}
      onClose={onClose}
      onToast={onToast}
    />
  );
}

type WorkbenchOverlaysProps = {
  pickerOpen: boolean;
  onClosePicker: () => void;
  onPickProject: (projectPath: string) => void;
  lightbox: LightboxState | null;
  onCloseLightbox: () => void;
  onLightboxIndex: (index: number) => void;
  filePreview: FileTarget | null;
  onCloseFilePreview: () => void;
  onOpenImage: (url: string, name: string) => void;
  onOpenInRightBar: (path: string) => void;
  fileLinkMenu: { path: string; line?: number; x: number; y: number } | null;
  onCloseFileLinkMenu: () => void;
  onCopyFilePath: (path: string) => void;
  onOpenFileExternally: (path: string) => void;
  onRevealFilePath: (path: string) => void;
  notify: (message: string) => void;
};

/**
 * Pickers and overlays that sit above the shell. Rendered as a fragment so
 * their DOM position (a sibling of the shell, not a child) is unchanged.
 */
function WorkbenchOverlays({
  pickerOpen,
  onClosePicker,
  onPickProject,
  lightbox,
  onCloseLightbox,
  onLightboxIndex,
  filePreview,
  onCloseFilePreview,
  onOpenImage,
  onOpenInRightBar,
  fileLinkMenu,
  onCloseFileLinkMenu,
  onCopyFilePath,
  onOpenFileExternally,
  onRevealFilePath,
  notify,
}: WorkbenchOverlaysProps) {
  return (
    <>
      <FsPicker open={pickerOpen} onClose={onClosePicker} onPick={onPickProject} />

      {lightbox && (
        <ImageLightbox state={lightbox} onClose={onCloseLightbox} onIndexChange={onLightboxIndex} onToast={notify} />
      )}

      {fileLinkMenu && (
        <FileLinkMenu
          x={fileLinkMenu.x}
          y={fileLinkMenu.y}
          revealLabel={canShowFileManagerActions() ? fileManagerActionLabel(fileManagerPlatform(), 'reveal') : null}
          onCopyPath={() => onCopyFilePath(fileLinkMenu.path)}
          onOpenExternal={() => onOpenFileExternally(fileLinkMenu.path)}
          onReveal={() => onRevealFilePath(fileLinkMenu.path)}
          onClose={onCloseFileLinkMenu}
        />
      )}

      {filePreview && (
        <FilePreviewOverlay
          target={filePreview}
          onClose={onCloseFilePreview}
          onOpenImage={onOpenImage}
          onOpenInRightBar={onOpenInRightBar}
          onToast={notify}
        />
      )}
    </>
  );
}
/**
 * How much content must still sit above the viewport before the next older
 * page is asked for. One and a half screens means the request normally lands
 * before the reader reaches the top, so the insert happens above a reader who
 * is still moving through loaded rows. A fixed 240px threshold made every
 * page a fresh wait at the edge.
 */
const OLDER_PREFETCH_SCREENS = 1.5;

/**
 * How long a jump or find match may own the viewport. A destination normally
 * ends when its correction loop settles; the timeout only catches a target row
 * that never mounts, so the transcript cannot stay un-pinnable forever.
 */
const DESTINATION_LEASE_MS = 3000;
/** Temporary anchor kept across bounded restore pages (released on every stop). */
const RESTORE_ANCHOR_TTL_MS = 120_000;

/** Who is settling the transcript offset; the reader is not in this list. */
type DestinationKind = 'jump' | 'find';

/** The viewport is close enough to the loaded window's start to fetch more. */
function nearOlderEdge(metrics: ViewportMetrics): boolean {
  return metrics.top < metrics.height * OLDER_PREFETCH_SCREENS;
}
// Compact display used to be a per-session list stored here. It is now a
// global preference (Settings → 通用); drop the stale key once.
try {
  localStorage.removeItem('hermit.focus.v1');
} catch {
  /* blocked storage: nothing to migrate */
}
const VALID_MODES: PermissionMode[] = ['default', 'plan', 'acceptEdits', 'bypassPermissions', 'dontAsk', 'auto'];

function isMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (VALID_MODES as string[]).includes(value);
}

/**
 * What a fresh conversation falls back to: the mode last picked in the UI, or
 * the CLI's built-in `auto` when nothing was ever picked.
 */
function resolveLastPicked(
  preferences: { lastPermissionMode?: PermissionMode | null } | null | undefined,
): PermissionMode {
  return isMode(preferences?.lastPermissionMode) ? preferences.lastPermissionMode : 'auto';
}

interface ConversationModes {
  chatMode: ChatMode;
  permissionMode: PermissionMode;
}

/**
 * Claude Code records the permission mode on the session itself and plan mode
 * is one of its values. Hermit's server owns that record now: the transcript is
 * only a fallback for sessions written elsewhere. The composer's plan switch is
 * a view on top of the mode, so plan carries the base it will resume to.
 *
 * `fallback` is what the CLI itself would use for a session that has recorded
 * nothing: the mode currently chosen in the settings, which the server keeps as
 * the last pick, or the CLI's built-in `auto` when nothing was ever picked. It
 * must not be a hardcoded `default` — that would silently reset a
 * bypassPermissions session as soon as its run leaves the replay window.
 */
function modesFromRecorded(
  recorded: string | null | undefined,
  planBase: string | null | undefined,
  fallback: PermissionMode,
): ConversationModes {
  const permissionMode = isMode(recorded) ? recorded : fallback;
  if (recorded === 'plan') {
    const base = isMode(planBase) && planBase !== 'plan' ? planBase : 'default';
    return { chatMode: 'plan', permissionMode: base };
  }
  return { chatMode: 'normal', permissionMode };
}

function uid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0;
    const value = char === 'x' ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

function baseName(value: string | null): string {
  if (!value) return '';
  return value.split('/').filter(Boolean).pop() || value;
}

function loadActive(): { projectPath: string | null; sessionId: string | null } {
  const pathSessionId = sessionIdFromPath();
  if (START_FRESH && !pathSessionId) return { projectPath: null, sessionId: null };
  // This window's own last view wins over the shared default, so a new window
  // does not follow another window's session switches.
  const stored = readActiveFrom('session') ?? readActiveFrom('local');
  const sessionId = pathSessionId ?? stored?.sessionId ?? null;
  return {
    // A deep link for another session must not inherit the old project.
    projectPath: stored && stored.sessionId === sessionId ? stored.projectPath : null,
    sessionId,
  };
}

interface Draft {
  text: string;
  images: ImageRef[];
  imageKeys: string[];
}

function isImageRef(value: unknown): value is ImageRef {
  if (!value || typeof value !== 'object') return false;
  const image = value as Partial<ImageRef>;
  return (
    typeof image.id === 'string' &&
    typeof image.url === 'string' &&
    typeof image.mediaType === 'string' &&
    typeof image.byteLength === 'number'
  );
}

function loadDraft(): Draft {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return { text: '', images: [], imageKeys: [] };
    const value = JSON.parse(raw) as { text?: unknown; images?: unknown; imageKeys?: unknown };
    const rawImages: unknown[] = Array.isArray(value.images) ? value.images : [];
    const rawKeys: unknown[] = Array.isArray(value.imageKeys) ? value.imageKeys : [];
    const images: ImageRef[] = [];
    const keys: unknown[] = [];
    for (let index = 0; index < rawImages.length; index += 1) {
      const image = rawImages[index];
      if (!isImageRef(image)) continue;
      images.push(image);
      keys.push(rawKeys[index]);
    }
    const reconciled = reconcileAttachments(images, keys);
    return {
      text: typeof value.text === 'string' ? value.text : '',
      images: reconciled.images,
      imageKeys: reconciled.imageKeys,
    };
  } catch {
    return { text: '', images: [], imageKeys: [] };
  }
}

function saveDraft(draft: Draft): void {
  try {
    if (!draft.text && draft.images.length === 0) localStorage.removeItem(DRAFT_KEY);
    else localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    /* ignore */
  }
}

function clearDraft(): void {
  try {
    // The prompt pick is kept until the draft is actually promoted: a rejected
    // first run must still match the composer that comes back.
    localStorage.removeItem(DRAFT_KEY);
  } catch {
    /* ignore */
  }
}

/** The pre-per-runtime prompt key; a draft's prompt pick is memory-only now. */
const LEGACY_DRAFT_PROMPT_KEY = 'rqnvzu.prompt.draft';

const PROMPT_REPAIR_CODES = new Set([
  'system_prompt_binding_corrupt',
  'system_prompt_binding_write_failed',
  'system_prompt_blob_missing',
  'system_prompt_blob_corrupt',
]);

/** Errors that leave a session-level binding the user can clear and retry. */
function promptBindingNeedsRepair(code: string | undefined): boolean {
  return code !== undefined && PROMPT_REPAIR_CODES.has(code);
}

type AppView = 'chat' | 'settings' | 'costs' | 'extensions' | 'remote';

/** Toasts belong to the view that raised them; only app-wide notices are global. */
type ToastScope = 'global' | AppView;

/** The address a bottom-bar destination owns. */
function mobileRootPath(view: AppView): string {
  if (view === 'settings') return '/settings';
  if (view === 'costs') return '/costs';
  if (view === 'extensions') return '/extensions';
  return '/';
}

/**
 * Every in-app push goes through these two. A phone overlay owns a shared
 * history guard; pushing a page above it would leave the guard underneath, so
 * the next back would close the overlay while the screen already moved on.
 * `replace` keeps the same entry and needs no hand-off.
 */
function pushSessionPath(id: string | null, replace = false): void {
  if (!replace) dismissPhoneOverlays();
  pushSessionPathRaw(id, replace);
}

function pushViewPath(view: ShellView | null, replace = false): void {
  if (!replace) dismissPhoneOverlays();
  pushViewPathRaw(view, replace);
}

class RelocateCancelledError extends Error {}

type ConfirmState =
  | { kind: 'delete-session'; session: SessionSummary }
  | {
      kind: 'relocate-session';
      session: SessionSummary;
      projectPath: string;
      projectName: string;
      directory: string;
      trustRoot?: string;
    }
  | { kind: 'remove-project'; project: ProjectInfo }
  | { kind: 'clear-goal' }
  | { kind: 'open-web-document'; path: string }
  | null;

/**
 * `command`: Hermit sends a local CLI command on the user's behalf (the context
 * ring, the goal bar). It is not composed from the box, so it carries no
 * attachments and leaves the draft alone. `preserveInput` keeps the draft for
 * actions that are still invoked from the composer, like forking.
 * `afterPlanExit`: the caller has already left plan mode through the server,
 * so this turn must not declare `plan` even while the local mode state is
 * still catching up.
 */
type SendChatOptions = { preserveInput?: boolean; command?: boolean; afterPlanExit?: boolean };

/**
 * A local stop/release request waiting for the server's next control value.
 * The revision/token snapshot is what distinguishes a real server transition
 * from the same control echoed back.
 */
interface PendingControlEntry {
  action: ControlAction;
  control: SessionControl;
}

const CONTROL_ACTION_TIMEOUT_MS = 35_000;

/**
 * The context rewrite is matched by exact command name, not by a leading `/`:
 * a pasted absolute path is not a command, and other commands may accept
 * images. `/compact <instructions>` is still the same command.
 */
const COMPACT_COMMAND = /^\/compact(?:\s|$)/;

/**
 * What a goal draft must not carry. Shared by the send button and the
 * interjection path so the two boundaries cannot drift; the server repeats
 * the image/reference checks for clients that do not run this code.
 */
function goalDraftError(text: string, hasImages: boolean): string | null {
  if (hasImages) return t`目标是完成条件，只接受文字；请先移除图片`;
  if (sessionReferenceSegments(text).some((segment) => segment.kind === 'reference')) {
    return t`目标条件不能引用其他会话，请改为文字描述`;
  }
  const trimmed = text.trim();
  if (/^\/goal\s*$/i.test(trimmed)) return t`请填写目标条件`;
  const condition = trimmed.replace(/^\/goal\s+/, '');
  // The control words are far shorter than the limit; no exemption needed.
  if (condition.length > 4000) return t`目标条件最多 4000 个字符`;
  return null;
}

export default function App() {
  // Subscribe the whole tree to language changes; every label re-renders.
  useLocale();
  // Device-scoped display and notification preferences.
  const devicePrefs = useDevicePrefs();
  const shortcutState = useShortcutState();
  // A phone/tablet uses the independent phone shell and its full-screen
  // sheets. A narrow desktop window stays on the desktop shell and collapses
  // panels by width instead; `pointer: coarse` separates the two, not width.
  const isMobile = useMediaQuery(MOBILE_QUERY);
  // Warm the full-page chunks once the first screen is idle. The policy is
  // loopback-only and skips saveData / 2G, so a phone over Funnel keeps the
  // lazy split the boot comment describes. Hover and tab presses also preload
  // (see the rail and mobile shell); this is only the cold-open shortcut.
  useEffect(() => {
    const ids: LazyViewId[] = isMobile
      ? ['settings', 'mobileCosts', 'extensions', 'remote']
      : ['costs', 'extensions', 'remote', 'settings'];
    return preloadIdleViews(ids);
  }, [isMobile]);
  // Entering a chat page focuses the composer on pointer-driven devices; a
  // touch-first one would get the software keyboard over the page instead.
  const touchFirst = useMediaQuery(TOUCH_QUERY);

  const initialActive = useRef(loadActive());
  /** The shared "last session" default, updated only when the user switches. */
  const lastSessionRef = useRef(initialActive.current.sessionId);
  const hasWrittenActive = useRef(false);
  const initialDraft = useRef<Draft>(
    initialActive.current.sessionId ? getComposerDraft(initialActive.current.sessionId) : loadDraft(),
  );
  const [activeProjectPath, setActiveProjectPath] = useState<string | null>(initialActive.current.projectPath);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(initialActive.current.sessionId);
  /** Source of the merge dialog; null closes it. */
  const [mergeSource, setMergeSource] = useState<{ path: string; name: string } | null>(null);
  /** A new chat fell back because its remembered directory cannot host it. */
  const [newChatFallback, setNewChatFallback] = useState<NewChatFallback | null>(null);
  // The trail records this with a draft entry; effects that read it from an
  // older render (the popstate handler) must not see a stale value.
  const newChatFallbackRef = useRef(newChatFallback);
  newChatFallbackRef.current = newChatFallback;
  // The frame is window-level; the right sidebar and terminal are per conversation. See `layout.ts`.
  const layoutState = useLayout(activeSessionId, { startFocused: START_FOCUSED });
  const { layout } = layoutState;
  /**
   * Switching conversations swaps the whole panel layout at once. That is a
   * hard cut, not a resize the user asked for: hold the column transitions off
   * until the new layout has painted, or the panels would slide over from the
   * previous conversation's state.
   */
  const [instantLayout, setInstantLayout] = useState(false);
  /**
   * Reader placements (group folds, row disclosures, inner-body scroll) for
   * each session in this window. Forked sessions share node ids, so one shared
   * store would leak choices between them.
   */
  const [turnViewStores] = useState(() => new Map<string, ReturnType<typeof createTurnViewStore>>());
  // Live digest clocks only advance while the page is visible; hidden/background
  // time must not be extrapolated from the local clock.
  const [pageVisible, setPageVisible] = useState(() => !isPageHidden());
  useEffect(() => {
    const onVisibility = () => setPageVisible(!isPageHidden());
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onVisibility);
    };
  }, []);
  const turnViewScope = activeSessionId ?? DRAFT_SESSION_KEY;
  const turnViewStore = useMemo(
    () => turnViewStoreForScope(turnViewStores, turnViewScope),
    [turnViewScope, turnViewStores],
  );
  const layoutSessionRef = useRef(activeSessionId);
  useLayoutEffect(() => {
    if (layoutSessionRef.current === activeSessionId) return;
    layoutSessionRef.current = activeSessionId;
    setInstantLayout(true);
  }, [activeSessionId]);
  useEffect(() => {
    if (!instantLayout) return;
    const frame = requestAnimationFrame(() => setInstantLayout(false));
    return () => cancelAnimationFrame(frame);
  }, [instantLayout]);
  const [draftRunId, setDraftRunId] = useState<string | null>(null);
  /** A draft whose run vanished from hello and whose session could not be confirmed yet. */
  const [draftUnconfirmed, setDraftUnconfirmed] = useState<DraftUnconfirmedState | null>(null);
  const [draftRechecking, setDraftRechecking] = useState(false);
  /**
   * Bumped whenever this component hands text to the editor. Typing never
   * bumps it: the editor owns the live text, and the value passed down is read
   * from `inputRef`, which the editor keeps current. A counter (not just the
   * value) makes a fill land even when it repeats the text already there.
   */
  const [composerTextRequest, setComposerTextRequest] = useState(0);
  /** Goal edit state lives here so a control dock swap preserves the draft marker. */
  const [goalEditing, setGoalEditing] = useState(false);
  /** The editor actions the page-level goal bar calls while the composer is mounted. */
  const composerGoalActionsRef = useRef<ComposerGoalActions | null>(null);
  const [attachments, setAttachments] = useState<AttachmentState>(() =>
    reconcileAttachments(initialDraft.current.images, initialDraft.current.imageKeys),
  );
  const attachmentsRef = useRef(attachments);
  const images = attachments.images;
  const imageKeys = attachments.imageKeys;
  const [imagesClearRequest, setImagesClearRequest] = useState(0);
  /**
   * Whether the composer holds input this window actually produced. Loading a
   * conversation fills the composer from storage; without this flag, switching
   * away would write that (possibly empty) value back and delete a draft
   * another window wrote in the meantime.
   */
  const composerDirtyRef = useRef(false);
  // Session ids currently holding an unsent draft; drives the sidebar pencil.
  const [draftSessionIds, setDraftSessionIds] = useState<Set<string>>(() => new Set(listDraftSessionIds()));
  const [chatMode, setChatMode] = useState<ChatMode>('normal');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('auto');
  const [draftModel, setDraftModel] = useState<string | null | undefined>(undefined);
  const [draftEffort, setDraftEffort] = useState<string | null | undefined>(undefined);
  const [draftFastMode, setDraftFastMode] = useState<boolean | null | undefined>(undefined);
  const [draftUltracode, setDraftUltracode] = useState<boolean | null | undefined>(undefined);
  /** The runtime a new conversation starts on; fixed once the session exists. */
  const [draftBackend, setDraftBackend] = useState<AgentBackend>('claude-code');
  // An explicit pick in this window wins over the account's remembered runtime,
  // which seeds the draft once the preference and runtime lists arrive.
  const draftBackendPickedRef = useRef(false);
  const draftBackendSeededRef = useRef(false);
  const [systemPrompts, setSystemPrompts] = useState<SystemPromptsResponse | null>(null);
  // Runtimes this build drives: the new-chat picker, per-backend prompt
  // defaults and the honest "this page is Claude Code only" notices. Null means
  // unknown — before the first answer, or after a request that failed — and
  // capability checks then fall back to the Claude Code baseline. A retry is
  // scheduled on the next connection/visibility change; null is never a claim
  // that another runtime exists.
  const [backends, setBackends] = useState<AgentBackendInfo[] | null>(null);
  // The popstate handler outlives this render; read the current list from here
  // instead of capturing the one it was registered with.
  const backendsRef = useRef(backends);
  backendsRef.current = backends;
  /**
   * Client-side plan approval state: the card's own busy/error for the open
   * session, and the plan item the reader chose to keep planning on. Both are
   * view state, so they stay in this window.
   */
  const [planHandoffState, setPlanHandoffState] = useState<{
    sessionId: string;
    busy: boolean;
    error: string | null;
  } | null>(null);
  const [dismissedPlanHandoff, setDismissedPlanHandoff] = useState<string | null>(null);
  /**
   * Plans this window already approved, keyed by session and turn. Approving
   * sends the next turn, which normally makes the card disappear on its own;
   * a run the server refuses drops that optimistic turn, leaving the approved
   * one latest again, so the key is kept as a fallback. View state, like the
   * dismissal above.
   */
  const [approvedPlanHandoffs, setApprovedPlanHandoffs] = useState<string[]>([]);
  /**
   * `exit_plan` has no acknowledgement of its own; the server's `session_mode`
   * broadcast is the proof that the target mode was stored. The approval waits
   * on that, because a run sent before it would carry `plan` again.
   */
  const planExitWaiters = useRef(
    new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: number }>(),
  );
  // A library GET and a `system_prompts_update` broadcast can overlap. Only the
  // newest source may write state; a slow GET must not resurrect an old list.
  const systemPromptsSeqRef = useRef(0);
  const systemPromptsFetchStateRef = useRef<SystemPromptsFetchState>('idle');
  const helloMessageCountRef = useRef(0);
  // Only the prompt this draft explicitly picked, and only for this window:
  // a draft's runtime is memory-only, so a reload starts from the account
  // default rather than a pick made for a runtime that is no longer active.
  const [draftSystemPromptPick, setDraftSystemPromptPick] = useState<string | undefined>(undefined);
  const [sessionModelOverrides, setSessionModelOverrides] = useState<Record<string, string | null>>({});
  const [sessionEffortOverrides, setSessionEffortOverrides] = useState<
    Record<string, { value: string | null; pending: boolean }>
  >({});
  const [sessionFastModeOverrides, setSessionFastModeOverrides] = useState<
    Record<string, { value: boolean | null; pending: boolean }>
  >({});
  const [sessionUltracodeOverrides, setSessionUltracodeOverrides] = useState<
    Record<string, { value: boolean | null; pending: boolean }>
  >({});
  // ---------------------------------------------------------------------------
  // Responsive panel visibility.
  //
  // Auto-collapse is derived from the window width on every render; it never
  // writes the persisted open flags. That is what lets a widened window restore
  // the layout the user left. A manual open of the left sidebar inside the
  // collapsed band is a transient override (and records the preference for the
  // wide layout), but crossing the breakpoint again re-applies auto-collapse —
  // the "opened once at 700px, never collapses again" bug is
  // specifically avoided. The workbench is different: in the narrow band there
  // is no useful docked width, so opening it goes straight to maximize and
  // leaving maximize closes it instead of dropping to a cramped floating
  // column.
  // ---------------------------------------------------------------------------
  const rightCompactMedia = useMediaQuery('(max-width: 960px)');
  const leftCompactMedia = useMediaQuery('(max-width: 720px)');
  const [leftOverride, setLeftOverride] = useState<boolean | null>(null);
  const [sidebarPeek, setSidebarPeek] = useState(false);
  const [sidebarSnap, setSidebarSnap] = useState(false);
  const wasSidebarFloating = useRef(false);
  const peekTimerRef = useRef<number | null>(null);

  const rightAutoCollapsed = !isMobile && !layout.rightMaximized && rightCompactMedia;
  const leftAutoCollapsed = !isMobile && leftCompactMedia;
  // The docked column, without the hover sheet or a pinned narrow-window sheet.
  const leftColumnOpen = leftAutoCollapsed ? false : (leftOverride ?? layout.sidebarOpen);
  // Inside the collapsed band a manual open is a sheet, not a docked column:
  // the transcript keeps its width and the sidebar floats over it.
  const leftPinned = !isMobile && leftAutoCollapsed && leftOverride === true;
  const leftFloating = sidebarPeek || leftPinned;
  // Whether the sidebar is open in any form, for the toggle's own behaviour.
  // The title bar reflects only the docked column: a hover peek and a pinned
  // narrow-window sheet are overlays and must not move its controls.
  const leftDockedOpen = leftColumnOpen || leftPinned;
  const rightVisible = layout.rightOpen && !rightAutoCollapsed;

  // Entering/leaving a band invalidates a manual override from the other side.
  useLayoutEffect(() => {
    setLeftOverride(null);
    setSidebarPeek(false);
  }, [leftCompactMedia, isMobile]);

  // A restored docked column or a pinned sheet takes over from a hover sheet.
  useEffect(() => {
    if (leftColumnOpen || leftPinned) setSidebarPeek(false);
  }, [leftColumnOpen, leftPinned]);

  // A floating sheet is out of flow, so the transcript already has the full
  // width. Closing it must not animate the collapsed column from the sheet's
  // width back to zero: that shoves the transcript sideways for one transition
  // even though the sheet never took a column. Snap that one paint.
  useLayoutEffect(() => {
    const wasFloating = wasSidebarFloating.current;
    wasSidebarFloating.current = leftFloating;
    if (!wasFloating || leftFloating || leftColumnOpen) return;
    setSidebarSnap(true);
    // Hold through one paint: the collapsed width must land while the
    // transition is still disabled, not in the same style recalc that drops
    // the class.
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setSidebarSnap(false));
    });
    return () => {
      cancelAnimationFrame(first);
      if (second) cancelAnimationFrame(second);
    };
  }, [leftFloating, leftColumnOpen]);

  /**
   * The phone workbench and terminal are surfaces pushed over the
   * conversation. Each visible surface owns one history entry, so the system
   * back gesture closes it and lands on the transcript instead of popping the
   * session. One entry is enough: only one of the two is shown at a time.
   */
  /**
   * The guard carries a token. Navigation can push another entry above it
   * (a notification opens another session, a shortcut opens settings), so the
   * close path must only call `back()` while its own entry is on top. The
   * previous entry also records the token, which lets popstate recognise the
   * guard's own pop instead of guessing from a ref.
   */
  const mobileSurfaceRef = useRef<{
    token: string;
    surface: 'right' | 'terminal';
  } | null>(null);
  const mobileSurfaceBackRef = useRef<string | null>(null);

  const surfaceGuardOnTop = (token: string) =>
    (window.history.state as { mobileSurface?: string } | null)?.mobileSurface === token;

  const enterMobileSurface = useCallback(
    (surface: 'right' | 'terminal') => {
      if (!isMobile) return;
      const current = mobileSurfaceRef.current;
      if (current && surfaceGuardOnTop(current.token)) {
        current.surface = surface;
        return;
      }
      // A guard that is no longer on top belongs to a page the user already
      // navigated away from; leave it as a normal history step and start a
      // fresh guard for the surface that is visible now.
      mobileSurfaceRef.current = null;
      // A menu or preview opened before the surface must not own the back
      // gesture across these two entries: the first back would close it and
      // leave the surface on screen.
      dismissPhoneOverlays();
      const token = uid();
      // A surface can be opened from an overlay (the file preview's "open in
      // the workbench"): the overlay's history guard belongs to the entry the
      // surface replaces, not to the two entries this pushes.
      const base = { ...((window.history.state ?? {}) as Record<string, unknown>) };
      delete base.mobileOverlay;
      window.history.replaceState({ ...base, mobileSurfaceReturn: token }, '', window.location.href);
      window.history.pushState({ ...base, mobileSurface: token }, '', window.location.href);
      mobileSurfaceRef.current = { token, surface };
    },
    [isMobile],
  );

  const closeSurfaceState = useCallback(
    (surface: 'right' | 'terminal') => {
      if (surface === 'right') {
        layoutState.patch({ rightOpen: false, rightMaximized: false });
      } else {
        // No phone surface uses the bottom panel anymore; keep the branch so a
        // history guard left by an older code path still dismisses cleanly.
        layoutState.patch({ terminalOpen: false });
      }
    },
    [layoutState.patch],
  );

  /** Close from a control: also drop the history guard the open pushed. */
  const closeMobileSurface = useCallback(
    (surface: 'right' | 'terminal') => {
      closeSurfaceState(surface);
      const guard = mobileSurfaceRef.current;
      if (!guard || guard.surface !== surface) return;
      mobileSurfaceRef.current = null;
      // If navigation pushed on top of the guard, popping now would remove
      // that newer page instead. The stale guard stays in history and reads
      // as one ordinary back step.
      if (!surfaceGuardOnTop(guard.token)) return;
      mobileSurfaceBackRef.current = guard.token;
      window.history.back();
    },
    [closeSurfaceState],
  );

  const dismissMobileSurface = useCallback(() => {
    const guard = mobileSurfaceRef.current;
    if (!guard) return false;
    closeMobileSurface(guard.surface);
    return true;
  }, [closeMobileSurface]);

  const openRight = useCallback(() => {
    if (isMobile) {
      // Opening either surface closes the other: the back gesture then has a
      // single thing to dismiss and lands on the conversation.
      enterMobileSurface('right');
      layoutState.patch({ rightOpen: true, terminalOpen: false });
      return;
    }
    // In the narrow band the workbench opens maximized: a 380px column would
    // leave neither the chat nor the panel usable.
    if (rightCompactMedia) {
      layoutState.patch({ rightOpen: true, rightMaximized: true });
      return;
    }
    layoutState.patch({ rightOpen: true });
  }, [enterMobileSurface, isMobile, layoutState.patch, rightCompactMedia]);

  const closeRight = useCallback(() => {
    closeMobileSurface('right');
  }, [closeMobileSurface]);

  /** The tool list's terminal card: always a tab in the workbench. */
  const openRightTerminal = useCallback(() => {
    openRight();
    requestTerminalTab('right');
  }, [openRight]);

  /** The terminal row's options menu and ⌘J: always the bottom panel. */
  const openBottomTerminal = useCallback(() => {
    if (isMobile) return;
    layoutState.patch({ terminalOpen: true, rightMaximized: false });
    requestTerminalTab('bottom');
  }, [isMobile, layoutState.patch]);

  const closeTerminal = useCallback(() => {
    layoutState.patch({ terminalOpen: false });
  }, [layoutState.patch]);

  /** The same drag reversing out of the closed zone brings the panel back. */
  const expandTerminal = useCallback(() => {
    layoutState.patch({ terminalOpen: true });
  }, [layoutState.patch]);

  const toggleRight = useCallback(() => {
    if (rightVisible) closeRight();
    else openRight();
  }, [rightVisible, closeRight, openRight]);

  const toggleRightMaximized = useCallback(() => {
    layoutState.toggleRightMaximized();
  }, [layoutState.toggleRightMaximized]);

  const maximizeRight = useCallback(() => {
    layoutState.patch({ rightMaximized: true });
  }, [layoutState.patch]);

  const restoreRight = useCallback(() => {
    layoutState.patch({ rightMaximized: false });
  }, [layoutState.patch]);

  /** A drag that closed the workbench reopens it without the compact-band policy. */
  const expandRight = useCallback(() => {
    layoutState.patch({ rightOpen: true, rightMaximized: false });
  }, [layoutState.patch]);

  const openSidebar = useCallback(() => {
    if (leftColumnOpen || leftPinned) return;
    setSidebarPeek(false);
    setLeftOverride(leftAutoCollapsed ? true : null);
    layoutState.patch({ sidebarOpen: true });
  }, [leftColumnOpen, leftPinned, leftAutoCollapsed, layoutState.patch]);

  const toggleSidebar = useCallback(() => {
    // The phone shell has no sidebar column or drawer; its root page is the list.
    if (isMobile) return;
    if (leftDockedOpen) {
      setSidebarPeek(false);
      setLeftOverride(leftAutoCollapsed ? false : null);
      layoutState.patch({ sidebarOpen: false });
    } else {
      // A hover peek is not the column: the shortcut/button opens the real
      // panel (docked or pinned) instead of only dismissing the preview.
      openSidebar();
    }
  }, [isMobile, leftDockedOpen, leftAutoCollapsed, layoutState.patch, openSidebar]);

  const closeSidebar = useCallback(() => {
    setSidebarPeek(false);
    setLeftOverride(leftAutoCollapsed ? false : null);
    layoutState.patch({ sidebarOpen: false });
  }, [leftAutoCollapsed, layoutState.patch]);

  /**
   * Reopen from a drag that closed the column. Unlike `openSidebar` this has no
   * "already open" guard: the close may still be in flight when the pointer
   * reverses, and the drag must win over that stale render.
   */
  const expandSidebar = useCallback(() => {
    setSidebarPeek(false);
    setLeftOverride(leftAutoCollapsed ? true : null);
    layoutState.patch({ sidebarOpen: true });
  }, [leftAutoCollapsed, layoutState.patch]);

  const clearPeekTimer = useCallback(() => {
    if (peekTimerRef.current === null) return;
    window.clearTimeout(peekTimerRef.current);
    peekTimerRef.current = null;
  }, []);

  const schedulePeek = useCallback(
    (open: boolean) => {
      clearPeekTimer();
      peekTimerRef.current = window.setTimeout(
        () => {
          peekTimerRef.current = null;
          setSidebarPeek(open);
        },
        open ? 100 : 120,
      );
    },
    [clearPeekTimer],
  );

  const onPeekPanelEnter = useCallback(() => {
    clearPeekTimer();
  }, [clearPeekTimer]);

  useEffect(() => clearPeekTimer, [clearPeekTimer]);

  // Dismiss the sheet with Escape. A pinned sheet also gets a transparent
  // scrim inside the card (AppShell), so an outside press cannot hit a
  // portaled menu by mistake.
  useEffect(() => {
    if (!sidebarPeek && !leftPinned) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (leftPinned) closeSidebar();
      else setSidebarPeek(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [sidebarPeek, leftPinned, closeSidebar]);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [toast, setToastState] = useState<(ToastContent & { id: number; scope: ToastScope }) | null>(null);
  const viewRef = useRef<AppView>('chat');
  const toastSeq = useRef(0);
  /** Id of the toast currently on screen, so a stale edit only dismisses its own. */
  const toastIdRef = useRef<number | null>(null);
  /**
   * Strings keep the old call shape; objects carry tone/icons/actions. Every
   * call bumps `id`, so re-showing the same text replays the enter animation.
   * A view-scoped toast is dropped when its view is not on screen, so async
   * work from a left tab cannot pop over the current page.
   */
  const setToast = useCallback(
    (next: ToastContent | string | null, scope: ToastScope = viewRef.current): number | null => {
      if (next === null) {
        toastIdRef.current = null;
        setToastState(null);
        return null;
      }
      if (scope !== 'global' && scope !== viewRef.current) return null;
      toastSeq.current += 1;
      toastIdRef.current = toastSeq.current;
      setToastState(
        typeof next === 'string'
          ? { message: next, id: toastSeq.current, scope }
          : { ...next, id: toastSeq.current, scope },
      );
      return toastSeq.current;
    },
    [],
  );
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  /** Local background action requests, keyed by sessionId; never persisted. */
  const [pendingControl, setPendingControl] = useState<Record<string, PendingControlEntry>>({});
  const pendingControlRef = useRef<Record<string, PendingControlEntry>>({});
  const controlTimersRef = useRef(new Map<string, number>());
  const controlPrevRef = useRef<{ sessionId: string | null; control: SessionControl | null }>({
    sessionId: null,
    control: null,
  });
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const pendingRelocateConfirmRef = useRef<{
    directory: string;
    resolve: (trust: { trustAccepted: true; trustedDirectory: string }) => void;
    reject: (error: unknown) => void;
  } | null>(null);
  const relocateConfirmTokenRef = useRef<number | null>(null);
  const relocateTokenSeqRef = useRef(0);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  /** Why the model/command fetch failed, so an empty picker can say it. */
  const [capabilitiesError, setCapabilitiesError] = useState<string | null>(null);
  const [capabilitiesLoading, setCapabilitiesLoading] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [rsbIntent, setRsbIntent] = useState<{
    kind: RsbTabKind;
    nonce: number;
    filePath?: string;
    line?: number;
    /** Open this agent in the subagents tab, or its edits in the changes tab. */
    agentId?: string;
    /** Focus this task in the tasks tab. */
    taskId?: string;
    /** Focus this turn in the changes tab. */
    turnId?: string;
    /** The panel was already open: a second click on the same entry closes it. */
    toggle?: boolean;
  } | null>(null);

  // An activity target names one object in one session. Once the panel closes
  // or the session changes it is consumed; leaving it set would replay the
  // focus on the next mount, in a session that may not contain that id.
  useEffect(() => {
    if (rightVisible) return;
    setRsbIntent((intent) =>
      intent && (intent.agentId || intent.taskId) ? { kind: intent.kind, nonce: intent.nonce } : intent,
    );
  }, [rightVisible]);

  // A focus target names a turn or agent in one session; switching sessions
  // drops the whole intent so it cannot replay in a transcript that has no
  // such id.
  useEffect(() => {
    setRsbIntent(null);
  }, [activeSessionId]);
  const [scrolledFromTop, setScrolledFromTop] = useState(false);
  // Mirrors the header's top fade at the composer edge: rows dissolve while
  // there is still transcript below, instead of being sliced by the dock.
  const [moreBelow, setMoreBelow] = useState(false);
  // Conversation rows that arrived after the reader left the tail. Derived from
  // `newSinceRef`, never incremented: a live row settling into its transcript
  // copy changes ids, and a counter would drift.
  const [newContentCount, setNewContentCount] = useState(0);
  // A phone has no hover, so its footer (time + actions) is opened by a tap
  // instead. This is the row currently showing it.
  const [revealedMessage, setRevealedMessage] = useState<string | null>(null);
  const [view, setView] = useState<AppView>(viewFromPath() ?? 'chat');
  viewRef.current = view;
  // Settings is entered over another destination. Keep the last one that was
  // actually on screen so backing out restores it instead of jumping to the
  // last conversation.
  const lastViewRef = useRef<'chat' | 'costs' | 'extensions' | 'remote'>(view === 'settings' ? 'chat' : view);
  if (view !== 'settings') lastViewRef.current = view;
  useEffect(() => {
    if (!toast || toast.scope === 'global' || toast.scope === view) return;
    setToast(null);
  }, [view, toast, setToast]);
  // Phone navigation is a stack inside the conversation tab: the session list
  // is the root, a conversation is pushed on top. Desktop derives the same
  // state from `activeSessionId`, so this only decides what a phone shows.
  const [mobileChatOpen, setMobileChatOpen] = useState<boolean>(() => Boolean(sessionIdFromPath()));
  // The pushed page has to survive its exit animation; the list underneath is
  // always mounted, so a back gesture reveals the same scroll position.
  const [mobileChatMounted, setMobileChatMounted] = useState(false);
  const [mobileChatClosing, setMobileChatClosing] = useState(false);
  // Settings uses an index page on a phone; `null` is the index itself.
  const [mobileSettingsPage, setMobileSettingsPage] = useState<SettingsTab | null>(null);

  useEffect(() => {
    if (!isMobile) return;
    if (mobileChatOpen) {
      setMobileChatMounted(true);
      setMobileChatClosing(false);
      return;
    }
    if (!mobileChatMounted) return;
    setMobileChatClosing(true);
    // Matches the 220ms exit animation below; the page unmounts after it.
    const timer = window.setTimeout(() => {
      setMobileChatMounted(false);
      setMobileChatClosing(false);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [isMobile, mobileChatOpen, mobileChatMounted]);

  // A restored layout can open the workbench without a click. Give that
  // surface the same back guard, so the gesture still closes the sheet and
  // lands on the conversation. The phone has no bottom terminal: every
  // terminal lives inside the workbench.
  const mobileSurfaceOpen: 'right' | 'terminal' | null =
    view === 'chat' && mobileChatOpen && activeSessionId && rightVisible ? 'right' : null;
  // A layout restored from the desktop shell can still hold the bottom panel
  // flag. The phone has no such surface, so clear it and move any bottom tabs
  // into the workbench where they stay reachable.
  useEffect(() => {
    if (!isMobile) return;
    if (layout.terminalOpen) layoutState.patch({ terminalOpen: false });
    moveSessionTabsToPanel(activeSessionId ?? DRAFT_SESSION_KEY, 'right');
  }, [isMobile, activeSessionId, layout.terminalOpen, layoutState.patch]);

  useEffect(() => {
    if (!isMobile) {
      // A rotation into the desktop shell abandons the phone guard; the extra
      // entry is harmless (same URL), but the ref must not leak into a later
      // phone session.
      mobileSurfaceRef.current = null;
      mobileSurfaceBackRef.current = null;
      return;
    }
    if (mobileSurfaceBackRef.current) return;
    if (mobileSurfaceOpen) {
      enterMobileSurface(mobileSurfaceOpen);
      return;
    }
    // The surface went away without its own control (a session switch, a tab
    // change): drop the guard only while it is still the current entry.
    const guard = mobileSurfaceRef.current;
    if (!guard) return;
    mobileSurfaceRef.current = null;
    if (!surfaceGuardOnTop(guard.token)) return;
    mobileSurfaceBackRef.current = guard.token;
    window.history.back();
  }, [isMobile, mobileSurfaceOpen, enterMobileSurface]);

  // Hovering the title bar button previews the sidebar in the narrow chat
  // band, where that button only floats it. The rail's conversation entry does
  // not peek: it is a navigation button, not a panel gesture.
  const sidebarPeekAllowed = !isMobile && (view !== 'chat' || (!leftColumnOpen && !leftPinned));

  const onTitlePeekEnter = useCallback(() => {
    if (!sidebarPeekAllowed) return;
    schedulePeek(true);
  }, [sidebarPeekAllowed, schedulePeek]);

  const onTitlePeekLeave = useCallback(() => {
    if (!sidebarPeekAllowed) return;
    schedulePeek(false);
  }, [sidebarPeekAllowed, schedulePeek]);

  const onPeekPanelLeave = useCallback(
    (event?: ReactPointerEvent<HTMLElement>) => {
      if (!sidebarPeekAllowed) return;
      // The hover card is a portal outside the aside's DOM subtree; moving
      // into it (or back from it) must not dismiss a floating sidebar peek.
      const related = event?.relatedTarget;
      if (related instanceof Node && event?.currentTarget instanceof Node && event.currentTarget.contains(related)) {
        return;
      }
      const relatedElement =
        related instanceof Element ? related : related instanceof Node ? related.parentElement : null;
      if (relatedElement?.closest('.ui-hover-card')) return;
      schedulePeek(false);
    },
    [sidebarPeekAllowed, schedulePeek],
  );

  // A destination change ends any preview from the old view. Clear the pending
  // hover timers too, so a scheduled open cannot land on the destination after
  // the click (for example, hovering 会话 and then clicking it).
  useLayoutEffect(() => {
    clearPeekTimer();
    setSidebarPeek(false);
    setLeftOverride(null);
  }, [view, clearPeekTimer]);

  // Every rail destination is a view change, not a resize the user asked for.
  // Hold the pane transitions off for the first frame so the destination lands
  // whole: without this, the workbench (and the other animated columns) slide
  // in or out underneath the new page.
  const viewChangeRef = useRef(view);
  useLayoutEffect(() => {
    if (viewChangeRef.current === view) return;
    viewChangeRef.current = view;
    setInstantLayout(true);
  }, [view]);

  // A draft written in another window updates this sidebar's pencil mark. The
  // composer itself stays per-window; it picks the draft up on the next open.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (!isDraftStorageKey(event.key)) return;
      setDraftSessionIds(new Set(listDraftSessionIds()));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  // A Codex section restored from history, or left behind when the runtime
  // disappeared, is not a page on this machine. Converge the state so the
  // detail shell, the tab bar and the back gesture all read the same answer.
  const codexSettingsUnavailable =
    mobileSettingsPage === 'codex' && backends !== null && !hasAvailableBackend(backends, 'codex');
  useEffect(() => {
    if (!codexSettingsUnavailable) return;
    setMobileSettingsPage(null);
    if (settingsTab === 'codex') setSettingsTab('general');
  }, [codexSettingsUnavailable, settingsTab]);
  /** The settings section the shell should treat as pushed, if any. */
  const effectiveMobileSettingsPage = codexSettingsUnavailable ? null : mobileSettingsPage;
  const [settingsRevision, setSettingsRevision] = useState(0);
  /** Bumped when a paired device appeared, left, or changed its name. */
  const [devicesRevision, setDevicesRevision] = useState(0);
  const [sessionsRevision, setSessionsRevision] = useState(0);
  const [tailHelloVersion, setTailHelloVersion] = useState(0);
  /** Bumped when the page returns to the foreground so deferred reads rerun once. */
  const [pageVisibleVersion, setPageVisibleVersion] = useState(0);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const [filePreview, setFilePreview] = useState<FileTarget | null>(null);
  const [fileLinkMenu, setFileLinkMenu] = useState<{
    path: string;
    line?: number;
    x: number;
    y: number;
  } | null>(null);
  const [subagentVersion, setSubagentVersion] = useState(0);
  // The session's agents, shared by the right panel and the chat's inline
  // entries. Fetching at the app level is what keeps both views consistent.
  const [subagents, setSubagents] = useState<SubagentInfo[]>([]);
  const [subagentsLoading, setSubagentsLoading] = useState(false);
  const subagentFetchSeq = useRef(0);
  const subagentSessionRef = useRef<string | null>(null);
  /** Agent ids the task snapshot knew before the subagent list did. */
  const subagentMissingRef = useRef(new Set<string>());
  const [sideChats, setSideChats] = useState<Record<string, SideChatState>>({});

  // Touch screens have no hover: tapping a row shows its timestamp and actions
  // (`.revealed` in workspace.css), and tapping it again — or anywhere else in
  // the transcript — hides them. A pointer device keeps the hover behaviour.
  const revealMessageMeta = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!window.matchMedia('(hover: none)').matches) return;
    const target = event.target as HTMLElement;
    // A control inside the row still owns its tap; expanding a tool or copying
    // a code block must not also toggle the footer.
    if (target.closest('button, a, input, textarea, select, [role="button"]')) return;
    const host = target.closest<HTMLElement>('[data-message-id]');
    const id = host?.dataset.messageId ?? null;
    setRevealedMessage((current) => (current === id ? null : id));
  };

  useEffect(() => {
    setRevealedMessage(null);
  }, [activeSessionId]);

  /**
   * Whether the reader follows the newest row. The transcript hook reads it to
   * bound the loaded window: trimming the oldest rows is only safe while they
   * are far above the viewport.
   */
  const stickRef = useRef(true);
  /**
   * Rows the active session's runs still own, built only when the window is
   * actually trimmed. `useSessionsData` reads this ref when it bounds the
   * window: trimming a live row would make the renderer put it back at the end
   * of its turn instead of where it belongs.
   */
  const liveRowIdsRef = useRef<() => ReadonlySet<string>>(() => new Set<string>());
  const detailGoalRef = useRef<DetailGoalPolicy | null>(null);
  const connectionRef = useRef<{ status: ConnectionStatus; connGen: number }>({
    status: 'connecting',
    connGen: 0,
  });
  const sessionsData = useSessionsData(
    activeSessionId,
    stickRef,
    liveRowIdsRef,
    detailGoalRef,
    (error) => setToast({ message: error instanceof Error ? error.message : String(error), tone: 'error' }),
    (message) => setToast({ message, tone: 'error' }),
    connectionRef,
  );
  const {
    projects,
    sessions,
    structureVersion,
    detail: sessionDetail,
    structure: transcriptStructure,
    preferences,
    configRecovery,
    deviceDefaults,
    loading,
    cacheChecked,
    indexBuilding,
    loadingDetail,
    loadingOlder,
    pendingOlder,
    windowEpoch,
    unauthorized,
    missingSessionId,
    refreshList,
    sessionsChanged,
    observeServerHello,
    reloadDetail,
    refreshDetail,
    keepRunNotices,
    trimWindow,
    loadOlder,
    consumeOlder,
    discardOlder,
    forwardBoundary,
    loadingForward,
    loadForward,
    cancelForwardLoad,
    loadToTarget,
    cancelLoadToTarget,
    loadAround,
    cancelLoadAround,
    outline,
    refreshOutline,
    loadMoreOutline,
    invalidateOutline,
    loadFull,
    patchSessionLocal,
    applyServerActivity,
    applyServerControl,
    removeSessionLocal,
    overrideProjectName,
    commitProjectName,
    applyServerPreferences,
    beginPreferenceWrite,
    settlePreferenceWrite,
    endPreferenceWrite,
    runPreferenceWrite,
    enqueueSessionMutation,
    clearMissing,
    setUnauthorized,
    tailConnection,
    setTailConnection,
    reconcile,
    reconciling,
    dataErrorScopes,
    tailDataError,
    tailRetryVersion,
    tailObservation,
    applyTailAck,
    applyTailFrame,
    applyTailSkip,
    applyTailState,
    applyStateWatchAck,
    replaceActiveItem,
    buildTailWatch,
    buildStateWatch,
    openState,
    markLiveContent,
    retryOpen,
    isTailConfirmed,
    isTailActive,
    isUnreadVisible,
    unreadGateVersion,
  } = sessionsData;
  if (__HERMIT_PERF_OBSERVE__) observeRenderSnapshot(sessionsData);
  const clientStores = useClientStores();
  const sessionStore = clientStores.sessions;
  // The popstate handler registered below outlives preference updates, so the
  // last-picked fallback must come from a ref that every render refreshes.
  const preferencesSnapshotRef = useRef(preferences);
  preferencesSnapshotRef.current = preferences;
  // The active cwd is the real execution directory; this is the merged project
  // it belongs to. Only highlighting and new-chat targeting use the group.
  const activeProjectGroupPath = useMemo(
    () => projectForPath(projects, activeProjectPath)?.path ?? activeProjectPath,
    [projects, activeProjectPath],
  );
  // The list changes often; the acknowledgement callbacks below must not be
  // re-created (and their effects re-run) on every refresh.
  const sessionsSnapshotRef = useRef(sessions);
  sessionsSnapshotRef.current = sessions;
  const projectsSnapshotRef = useRef(projects);
  projectsSnapshotRef.current = projects;
  const clearingRead = useRef(new Set<string>());
  // A manual "mark unread" on the conversation already on screen must survive
  // the list refresh it triggers. Switching away and back clears it, because
  // that is what "opening reads it" means.
  const manualUnreadRef = useRef(new Set<string>());
  const lastActiveSessionRef = useRef<string | null>(null);
  // One acknowledgement attempt per server mark. Without this, a failed POST
  // restores the summary, the list changes, and the effect retries forever.
  const readAttemptedRef = useRef(new Map<string, string>());
  // Same idea for an external CLI waiting on the reader, but per episode: a
  // failed request may be retried when the window regains focus, and a new
  // prompt is always attempted.
  const waitingAckAttemptedRef = useRef(new Map<string, string>());
  const waitingAckingRef = useRef(new Set<string>());
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  /** Fresh entity for actions and writes; the structure snapshot may lag row-local fields. */
  const findSession = useCallback(
    (id: string | null): SessionSummary | null => {
      if (!id) return null;
      return sessionStore.get(id) ?? sessionsRef.current.find((session) => session.id === id) ?? null;
    },
    [sessionStore],
  );
  const markSessionRead = useCallback(
    async (id: string) => {
      if (clearingRead.current.has(id)) return;
      const summary = findSession(id);
      // A conversation the list already knows is read needs no round trip; one
      // it does not know yet (cold start, deep link) still must be acknowledged,
      // so an absent summary is not a reason to skip.
      if (summary && !summary.unreadAt) return;
      clearingRead.current.add(id);
      try {
        await enqueueSessionMutation({
          sessionId: id,
          kind: 'unread',
          // Automatic clears never replace a queued manual unread/archive intent.
          replaceKey: '',
          ...(summary?.unreadAt ? { dedupeKey: `unread-read:${summary.unreadAt}` } : {}),
          patch: { unreadAt: undefined },
          silentFailure: true,
          // Send the mark we are clearing, read from the authoritative row at
          // send time: a newer turn can land while queued, and an unconditional
          // clear would swallow it.
          request: (context) => api.setSessionUnread(id, false, unreadClearTimestamp(context, summary)),
          onFailure: () => {
            void refreshList();
          },
        });
      } finally {
        clearingRead.current.delete(id);
      }
    },
    [enqueueSessionMutation, refreshList, findSession],
  );

  /**
   * Acknowledge the external waiting reminder. The server keys it to the
   * episode, so an answer (or a new prompt) cannot be swallowed by a late
   * request; the response is the server's current summary, including a newer
   * episode.
   */
  const acknowledgeExternalWaiting = useCallback(
    async (id: string, episode: string) => {
      if (waitingAckingRef.current.has(id)) return;
      waitingAckingRef.current.add(id);
      waitingAckAttemptedRef.current.set(id, episode);
      const summary = findSession(id);
      try {
        await enqueueSessionMutation({
          sessionId: id,
          kind: 'waiting-ack',
          patch: summary?.waitingEpisode === episode ? { waitingAcked: true } : {},
          silentFailure: true,
          request: () => api.ackSessionWaiting(id, episode),
          onFailure: () => {
            // A transient failure must not silence the reminder; leave the
            // episode unattempted so regaining focus can try again.
            if (waitingAckAttemptedRef.current.get(id) === episode) {
              waitingAckAttemptedRef.current.delete(id);
            }
          },
        });
      } finally {
        waitingAckingRef.current.delete(id);
      }
    },
    [enqueueSessionMutation, findSession],
  );
  const appearance = useAppearance(deviceDefaults?.appearance);
  useDesktopTitleBar(appearance.appearance, appearance.resolved);
  const dispatch = clientStores.runs.dispatch;
  const runsMetaIndex = useRunsMetaIndex();
  const runsModels = useRunsSlice('models');
  const runsCommands = useRunsSlice('commands');
  const runsGoals = useRunsSlice('goals');
  const runsGoalPending = useRunsSlice('goalPending');
  const runsGoalAwaiting = useRunsSlice('goalAwaiting');
  const runsGoalEpoch = useRunsSlice('goalEpoch');
  const runsGoalLiveEpoch = useRunsSlice('goalLiveEpoch');
  const runsHelloSeq = useRunsSlice('helloSeq');
  const runsContexts = useRunsSlice('contexts');
  const runsQueues = useRunsSlice('queues');
  const runsInterrupted = useRunsSlice('interrupted');
  // Each slice above has its own version; a goals/queues/models update does
  // not notify a run-item consumer and vice versa. Run metadata is cached by
  // the run index version and never carries item arrays, so a streamed token
  // does not rebuild this snapshot.
  const runsState = useMemo(
    () => ({
      runs: runsMetaIndex.metas,
      order: runsMetaIndex.order,
      telemetry: null,
      models: runsModels,
      commands: runsCommands,
      goals: runsGoals,
      goalPending: runsGoalPending,
      goalAwaiting: runsGoalAwaiting,
      goalEpoch: runsGoalEpoch,
      goalLiveEpoch: runsGoalLiveEpoch,
      helloSeq: runsHelloSeq,
      contexts: runsContexts,
      queues: runsQueues,
      interrupted: runsInterrupted,
    }),
    [
      runsMetaIndex,
      runsModels,
      runsCommands,
      runsGoals,
      runsGoalPending,
      runsGoalAwaiting,
      runsGoalEpoch,
      runsGoalLiveEpoch,
      runsHelloSeq,
      runsContexts,
      runsQueues,
      runsInterrupted,
    ],
  );
  const goalStateRef = useRef(runsState);
  goalStateRef.current = runsState;
  // Dropping a run releases the rows it pinned to the window; trim now rather
  // than waiting for the next delta, which an idle window may never receive.
  useEffect(() => {
    trimWindow();
    // `trimWindow` reads the run state through `liveRowIdsRef`; the state itself
    // changing is the only signal that a run was released.
  }, [runsState]);

  // Mode choices made here that the transcript has not confirmed yet. Keyed by
  // session so an unsent plan/goal pick survives switching conversations; the
  // pick is dropped as soon as a newer run/transcript value contradicts it.
  const localModesRef = useRef<Record<string, { modes: ConversationModes; recorded: string | null }>>({});
  const modeSyncRef = useRef<string | null>(null);
  // What the last sync saw for the active session, used as a pick's baseline.
  const modeSourceRef = useRef<{ sessionId: string | null; recorded: string | null } | null>(null);

  const activeSessionRef = useRef(activeSessionId);
  const activeProjectRef = useRef(activeProjectPath);
  // One export at a time: a double-click must not start two image fetches and
  // two downloads for the same conversation.
  const exportInFlightRef = useRef(false);
  // The message handler outlives renders, and "am I looking at the transcript"
  // is part of whether an event deserves a notification. Declared with the
  // toast scope above so both share the current destination.
  viewRef.current = view;
  // A phone keeps the chat view selected while the conversation list is on
  // screen. "View is chat" alone would claim the unmounted transcript is being
  // read and swallow notifications for the conversation underneath it.
  const transcriptVisible = view === 'chat' && (!isMobile || mobileChatOpen);
  const transcriptVisibleRef = useRef(transcriptVisible);
  transcriptVisibleRef.current = transcriptVisible;
  const openStateRef = useRef(openState);
  openStateRef.current = openState;
  // Tell the other windows what this one is looking at. A hidden window uses
  // it to avoid marking a conversation unread that another window is reading.
  // The phone list keeps a conversation applied underneath, but that is not
  // reading it: publishing the id would silence that conversation's alerts.
  usePresence(transcriptVisible ? activeSessionId : null, view);
  // A bottom-bar destination, as opposed to a pushed page (a conversation, a
  // settings section, 远程连接). Root tabs are siblings: back must not walk
  // from one tab to another.
  const mobileRootActive =
    view === 'chat'
      ? !mobileChatOpen
      : view === 'settings'
        ? effectiveMobileSettingsPage === null
        : view === 'costs' || view === 'extensions';
  const mobileRootActiveRef = useRef(mobileRootActive);
  mobileRootActiveRef.current = mobileRootActive;
  // Notification handlers are plain callbacks registered once; they read the
  // device store through this ref so the current device's choices apply.
  const devicePrefsRef = useRef(devicePrefs);
  devicePrefsRef.current = devicePrefs;
  const invisibleIdsRef = useRef<Set<string>>(new Set());
  const sessionTitleRef = useRef('');
  const draftRef = useRef<DraftOwner | null>(null);
  const draftUnconfirmedRef = useRef<DraftUnconfirmedState | null>(null);
  const draftRecheckingRef = useRef(false);
  const draftReconcileSeqRef = useRef(0);
  const draftReconcileAbortRef = useRef<AbortController | null>(null);
  const lastHelloRevisionRef = useRef<number | undefined>(undefined);
  const serverSupportsOriginRunRef = useRef(false);
  /** Ordinary sends this connection has not seen the server confirm yet. */
  const inFlightSendsRef = useRef(new Map<string, InFlightSend>());
  // The transcript writes question answers back onto an earlier row, which a
  // cursor-based delta cannot see. Reload the whole detail once the turn ends.
  // One slot per answered run: several runs can finish before their reloads.
  const answeredQuestionRunsRef = useRef(new Set<string>());
  const queuedCommandRef = useRef<string | null>(null);
  // A just-promoted session's jsonl is written lazily. While the run is alive a
  // 404 means "not flushed yet", not "deleted"; retry briefly instead of
  // kicking the user back to the draft page.
  const missingRetryRef = useRef<{ id: string; attempt: number; timer: number | null }>({
    id: '',
    attempt: 0,
    timer: null,
  });
  const sendRef = useRef<(message: ClientMsg) => boolean>(() => false);
  const sendProtocolRef = useRef<(message: ClientMsg) => boolean>(() => false);
  /** True only after the current connection's `hello` has been applied. */
  const onlineRef = useRef(false);
  const connectionStatusRef = useRef<ConnectionStatus>('connecting');
  const sendChatRef = useRef<(text: string, options?: SendChatOptions) => boolean>(() => false);
  const notifyConnectionRequired = useCallback(
    (message?: string) => {
      setToast(message ?? connectionRetryToast(connectionStatusRef.current), 'global');
    },
    [setToast],
  );
  const pendingInterjects = useRef(new Map<string, { text: string; attachments: AttachmentState }>());
  const goalClearPendingRef = useRef<{ clientId: string; sessionId: string } | null>(null);
  const forkRef = useRef<(title?: string) => void>(() => {});
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const chatPaneInnerRef = useRef<HTMLDivElement | null>(null);
  const chatDockRef = useRef<HTMLDivElement | null>(null);
  const topNoticesNodeRef = useRef<HTMLDivElement | null>(null);
  const topNoticesObserverRef = useRef<ResizeObserver | null>(null);
  const syncTopNoticesOffset = useCallback(() => {
    const node = topNoticesNodeRef.current;
    const host = node?.parentElement ?? null;
    const root = document.documentElement;
    const clear = () => {
      root.style.removeProperty('--top-notices-bottom');
      root.style.removeProperty('--top-notices-center');
    };
    if (!node || !host) {
      clear();
      return;
    }
    // Ancestor animations (mobile page slide) apply `transform`; subtract
    // translations so the measured center and bottom are the settled layout,
    // not the current animation frame.
    const measure = (el: HTMLElement) => {
      const raw = el.getBoundingClientRect();
      let dx = 0;
      let dy = 0;
      for (let current: HTMLElement | null = el; current; current = current.parentElement) {
        if (current === document.documentElement) break;
        const transform = getComputedStyle(current).transform;
        if (transform && transform !== 'none') {
          const matrix = new DOMMatrixReadOnly(transform);
          dx += matrix.m41;
          dy += matrix.m42;
        }
      }
      const left = raw.left - dx;
      const top = raw.top - dy;
      return { left, top, right: left + raw.width, bottom: top + raw.height, width: raw.width, height: raw.height };
    };
    const hostRect = measure(host);
    if (hostRect.width === 0 || hostRect.height === 0 || hostRect.right <= 0 || hostRect.left >= window.innerWidth) {
      clear();
      return;
    }
    root.style.setProperty('--top-notices-center', `${Math.round(hostRect.left + hostRect.width / 2)}px`);
    if (node.childElementCount === 0) {
      root.style.removeProperty('--top-notices-bottom');
      return;
    }
    const rect = measure(node);
    if (
      rect.width === 0 ||
      rect.height === 0 ||
      rect.bottom <= 0 ||
      rect.top >= window.innerHeight ||
      rect.right <= 0 ||
      rect.left >= window.innerWidth
    ) {
      root.style.removeProperty('--top-notices-bottom');
      return;
    }
    root.style.setProperty('--top-notices-bottom', `${Math.ceil(rect.bottom)}px`);
  }, []);
  const setTopNoticesNode = useCallback(
    (node: HTMLDivElement | null) => {
      topNoticesObserverRef.current?.disconnect();
      topNoticesObserverRef.current = null;
      topNoticesNodeRef.current = node;
      if (!node) {
        document.documentElement.style.removeProperty('--top-notices-bottom');
        document.documentElement.style.removeProperty('--top-notices-center');
        return;
      }
      const observer = new ResizeObserver(syncTopNoticesOffset);
      observer.observe(node);
      if (node.parentElement) observer.observe(node.parentElement);
      topNoticesObserverRef.current = observer;
      syncTopNoticesOffset();
    },
    [syncTopNoticesOffset],
  );
  useLayoutEffect(() => {
    syncTopNoticesOffset();
  }, [view, isMobile, syncTopNoticesOffset]);
  useEffect(() => {
    const onAncestorMotionEnd = (event: Event) => {
      const node = topNoticesNodeRef.current;
      if (node && event.target instanceof Node && event.target.contains(node)) syncTopNoticesOffset();
    };
    window.addEventListener('resize', syncTopNoticesOffset);
    window.visualViewport?.addEventListener('resize', syncTopNoticesOffset);
    window.addEventListener('animationend', onAncestorMotionEnd);
    window.addEventListener('transitionend', onAncestorMotionEnd);
    return () => {
      window.removeEventListener('resize', syncTopNoticesOffset);
      window.visualViewport?.removeEventListener('resize', syncTopNoticesOffset);
      window.removeEventListener('animationend', onAncestorMotionEnd);
      window.removeEventListener('transitionend', onAncestorMotionEnd);
      topNoticesObserverRef.current?.disconnect();
      document.documentElement.style.removeProperty('--top-notices-bottom');
      document.documentElement.style.removeProperty('--top-notices-center');
    };
  }, [syncTopNoticesOffset]);
  /**
   * The row the reader left the tail at, and the rows shown when it was taken.
   * `stopFollowing` records it; the count is always derived from the current
   * list so a merged live row cannot leave a stale counter behind.
   */
  const newSinceRef = useRef<TailAnchor | null>(null);
  const itemsRef = useRef<Array<{ id: string; kind: string; turnId?: string; messageId?: string }>>([]);
  // Set while a session switch is in flight: intermediate scroll events must
  // not clear "stick to bottom" before the new transcript finishes loading.
  const pendingBottomRef = useRef(false);
  /**
   * The one writer allowed to own the offset besides the reader: a nav-rail
   * jump, a find match or a search hit. While a lease is live, bottom pins,
   * older-page landings and prepend compensation stay off — otherwise the next
   * streamed token pins the transcript back and fights the destination.
   *
   * `seq` makes a stale settle or a replaced destination inert; `until` is the
   * hard release for a target row that never mounts.
   */
  const destinationRef = useRef<{ kind: DestinationKind; seq: number; until: number } | null>(null);
  /** Monotonic id for destinations. A newer one makes the previous stale. */
  const destinationSeqRef = useRef(0);
  // The offset our own writes (pin, restore, older-page compensation) last
  // left the scroller at. A shrink clamps onto the new floor and therefore
  // compares equal; content growth does not move the offset at all. Both must
  // stay out of follow-intent decisions.
  const ackTopRef = useRef(0);
  // Scroll position at the previous scroll event, for the direction guard.
  const lastScrollTopRef = useRef(0);
  // Finger position at the start of a touch scroll, for `onTouchMove`.
  const touchStartYRef = useRef<number | null>(null);
  // Vertical scrollbar drag in progress, and where the thumb started. A drag
  // is the one gesture with no wheel/touch/key event of its own.
  const scrollbarDragRef = useRef<{ startTop: number } | null>(null);
  // Reading position to put back after a session switch; null means "follow
  // the newest row" (the default for a conversation opened for the first time).
  const restoreRef = useRef<SessionView | null>(null);
  /** Non-blocking stop notice when a bounded restore spent its budget or failed. */
  const [restorePrompt, setRestorePrompt] = useState<{ sessionId: string; reason: 'budget' | 'failed' } | null>(null);
  /** Non-blocking notice for an outline jump that could not land. */
  const [jumpNotice, setJumpNotice] = useState<{
    sessionId: string;
    entry: OutlineNavEntry;
    reason: 'budget' | 'failed' | 'reset' | 'exhausted';
  } | null>(null);
  /** Entry the rail keeps highlighted while an async jump is in flight. */
  const [pendingJumpId, setPendingJumpId] = useState<string | null>(null);
  const cancelNavJumpRef = useRef<(reason?: 'reader' | 'session' | 'send' | 'superseded') => void>(() => {});
  const navJumpLogRef = useRef('');
  /** Bumped when a restore attempt is armed or a load result reruns landing. */
  const [restoreTick, setRestoreTick] = useState(0);
  const [restoreLoading, setRestoreLoading] = useState(false);
  const restoreLoadingRef = useRef(false);
  /** The remembered view a load already ran for; another pass must not loop. */
  const restoreTriedRef = useRef<SessionView | null>(null);
  /** Identifies one restore attempt for async guards and one-shot logging. */
  const restoreTokenRef = useRef(0);
  const restoreSeqRef = useRef(0);
  const restoreLoggedRef = useRef<number | null>(null);
  /** Invalidates an async persisted-view lookup when the reader takes over. */
  const viewLookupGenRef = useRef(0);
  /** Session whose persisted anchor is being read from IndexedDB, if any. */
  const viewLookupIdRef = useRef<string | null>(null);
  const cancelRestoreRef = useRef<(reason?: 'reader' | 'session') => void>(() => {});
  // The scrollport position the remembered view was captured at. A scroll after
  // that capture has not updated the view yet, so the view no longer describes
  // the row on screen until the capture lands.
  const rememberedTopRef = useRef(0);
  /**
   * Where the reader is in the transcript's content space, captured when an
   * older page is consumed. Content coordinates survive a prepend: the row's
   * offset changes on screen, not in the scroll content.
   */
  const olderAnchorRef = useRef<OlderAnchor | null>(null);
  const virtualMetricsRef = useRef<KeyedRowMetrics | null>(null);
  if (!virtualMetricsRef.current) virtualMetricsRef.current = new KeyedRowMetrics();
  const virtualActiveRef = useRef(false);
  const virtualListTopRef = useRef(0);
  const virtualOlderAnchorRef = useRef<{ sessionId: string; epoch: number; anchor: KeyedAnchor } | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // Settling is over once no layout change has arrived for this long, with a
  // hard release for pages that keep resizing (a stream below the viewport).
  const olderReleaseTimerRef = useRef<number | null>(null);
  const olderHardReleaseRef = useRef<number | null>(null);
  /** A finger is on the transcript; inertia and taps must not consume a page. */
  const touchActiveRef = useRef(false);
  /** A live run keeps growing below the viewport; height alone proves nothing. */
  const streamingRef = useRef(false);
  /** The transcript state an anchor is captured against. */
  const sessionDetailRef = useRef(sessionDetail);
  sessionDetailRef.current = sessionDetail;
  /** Item id -> rendered row key for virtual-offset and trim calculations. */
  const rowKeyByItemIdRef = useRef(new Map<string, string>());
  const transcriptStructureRef = useRef(transcriptStructure);
  transcriptStructureRef.current = transcriptStructure;
  /** Source of the page waiting to be consumed, readable from stable callbacks. */
  const pendingOlderSourceRef = useRef<OlderPageSource | null>(null);
  pendingOlderSourceRef.current = pendingOlder?.source ?? null;
  /** The loaded window an anchor belongs to; a wholesale replacement invalidates it. */
  const windowEpochRef = useRef(windowEpoch);
  windowEpochRef.current = windowEpoch;
  /** The window generation the bottom pin last reacted to. */
  const pinnedWindowEpochRef = useRef(windowEpoch);
  const olderAnchorEpochRef = useRef(-1);
  /** Episode state for silent older-history prefetch; see `state/olderPrefetch.ts`. */
  const [olderPrefetch, setOlderPrefetch] = useState<OlderPrefetchState>(INITIAL_OLDER_PREFETCH);
  const olderPrefetchRef = useRef(olderPrefetch);
  /** Invalidates an in-flight `loadOlder` result across resets and session switches. */
  const olderRequestSeqRef = useRef(0);
  const dispatchOlderPrefetch = useCallback((event: OlderPrefetchEvent) => {
    const previous = olderPrefetchRef.current;
    const next = reduceOlderPrefetch(previous, event);
    if (next === previous) return;
    olderPrefetchRef.current = next;
    setOlderPrefetch(next);
    if (previous.stopReason === null && next.stopReason !== null && next.sessionId !== null) {
      logClientEvent('info', 'older_prefetch_stopped', {
        reason: next.stopReason,
        attempt: next.pages,
      });
    }
  }, []);
  const olderOrderKeyNow = useCallback(
    () =>
      olderPrefetchOrderKey(
        activeSessionRef.current,
        sessionDetailRef.current?.before ?? null,
        transcriptStructureRef.current?.rows.length ?? 0,
      ),
    [],
  );
  const resetOlderPrefetch = useCallback(() => {
    olderRequestSeqRef.current += 1;
    dispatchOlderPrefetch({
      type: 'reset',
      sessionId: activeSessionRef.current,
      orderKey: olderOrderKeyNow(),
    });
  }, [dispatchOlderPrefetch, olderOrderKeyNow]);
  // The transcript on screen belongs to this session. `activeSessionRef` moves
  // before the previous transcript is replaced, so writes need both.
  const detailIdRef = useRef<string | null>(null);
  // Throttles the anchor measurement: scroll events fire far more often than
  // the position needs to be remembered.
  const captureFrameRef = useRef<number | null>(null);
  /**
   * Release the destination lease. A reader gesture, a newer destination or a
   * session switch cancels instead of settling: the offset stays where it is,
   * and that position becomes the acknowledged one so the echoes of the write
   * are never mistaken for reader movement.
   */
  const cancelDestination = useCallback((seq?: number) => {
    const current = destinationRef.current;
    if (!current) return;
    // A stale loop cancelling must not release the destination that replaced it.
    if (seq !== undefined && current.seq !== seq) return;
    destinationRef.current = null;
    const element = scrollRef.current;
    if (!element) return;
    ackTopRef.current = element.scrollTop;
    lastScrollTopRef.current = element.scrollTop;
  }, []);

  /** Claim the offset for a jump or a find match; returns its generation. */
  const beginDestination = useCallback((kind: DestinationKind): number => {
    const seq = ++destinationSeqRef.current;
    destinationRef.current = { kind, seq, until: Date.now() + DESTINATION_LEASE_MS };
    return seq;
  }, []);

  /**
   * Whether this generation still owns the viewport. The hard release covers a
   * target row that never mounts, so a lease cannot leave the transcript
   * un-pinnable forever.
   */
  const ownsDestination = useCallback(
    (seq: number): boolean => {
      const current = destinationRef.current;
      if (!current) return false;
      if (Date.now() > current.until) {
        cancelDestination(seq);
        return false;
      }
      return current.seq === seq;
    },
    [cancelDestination],
  );

  /**
   * Leave the tail. Only a reader gesture or an explicit navigation calls
   * this; a scroll event alone never does, because layout clamps and content
   * growth look identical there. A destination in flight is cancelled: the
   * reader has taken the viewport back.
   */
  const stopFollowing = useCallback(() => {
    // The reader moved on their own: a restore still settling must not pull
    // the transcript back to the remembered row.
    cancelRestoreRef.current('reader');
    cancelNavJumpRef.current?.('reader');
    restoreRef.current = null;
    pendingBottomRef.current = false;
    stickRef.current = false;
    // New rows are counted from here. The anchor prefers the turn and message
    // ids so a live row replaced by its transcript copy does not erase it.
    newSinceRef.current = tailAnchorOf(itemsRef.current);
    setNewContentCount(0);
    cancelDestination();
  }, [cancelDestination]);

  /**
   * Write the transcript offset and acknowledge it as ours. Every writer goes
   * through here, so the scroll event the write leaves behind compares equal
   * to the acknowledged position instead of reading as reader movement.
   */
  const writeViewport = useCallback((element: HTMLElement, top: number, behavior: ScrollBehavior = 'auto') => {
    const reduceMotion = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const resolved = scrollBehaviorFor(behavior, reduceMotion);
    if (resolved === 'smooth') element.scrollTo({ top, behavior: resolved });
    else element.scrollTop = top;
    // A smooth scroll leaves the offset where it was; acknowledging it is
    // still right — the animation's events belong to the destination, which
    // owns the viewport until it settles.
    ackTopRef.current = element.scrollTop;
    lastScrollTopRef.current = element.scrollTop;
  }, []);

  /**
   * A turn scrolled itself (the auto-fold bringing its digest back into view).
   * Record where that write landed without writing again: a same-value
   * `scrollTop` assignment would cancel a smooth jump or find scroll.
   */
  const acknowledgeViewport = useCallback((element: HTMLElement) => {
    ackTopRef.current = element.scrollTop;
    lastScrollTopRef.current = element.scrollTop;
  }, []);

  /**
   * Pin the transcript to the bottom. The offset this leaves behind is ours,
   * not the reader's: acknowledge it before the browser dispatches the scroll
   * event, or the next event would look like reader movement.
   *
   * A destination owns the viewport while it settles, and a reader who moved
   * it away (native find, Tab focus, selection autoscroll) has the tail: the
   * pin yields instead of taking it back. `force` is only for the explicit
   * requests that mean "show me the newest row" — send, the return button, a
   * session switch landing, and a restore whose row is gone.
   *
   * Rows above the viewport are measured during that scroll
   * (`content-visibility: auto`), so the list can still grow after we land;
   * `stickRef` must survive that frame, and the resize observer re-pins once
   * the height settles.
   */
  const pinToBottom = useCallback(
    (element: HTMLElement, force = false) => {
      // A scrollbar drag owns the offset while the pointer is down, and a
      // destination is settling its own target.
      if (scrollbarDragRef.current) return;
      if (destinationRef.current) return;
      if (!force) {
        // A reader dragging a selection inside the transcript owns the offset.
        // A pin would move the text out from under the selection; detach and
        // let the return pill be the way back.
        if (selectionTouches(element)) {
          stopFollowing();
          return;
        }
        // A restore is applying the remembered row frame by frame.
        if (restoreRef.current) return;
        if (foreignScrollLeavesTail(viewportMetrics(element), ackTopRef.current)) {
          stopFollowing();
          return;
        }
      }
      writeViewport(element, element.scrollHeight);
    },
    [stopFollowing, writeViewport],
  );

  const releaseOlderAnchor = useCallback(() => {
    olderAnchorRef.current = null;
    virtualOlderAnchorRef.current = null;
    if (olderReleaseTimerRef.current !== null) {
      window.clearTimeout(olderReleaseTimerRef.current);
      olderReleaseTimerRef.current = null;
    }
    if (olderHardReleaseRef.current !== null) {
      window.clearTimeout(olderHardReleaseRef.current);
      olderHardReleaseRef.current = null;
    }
  }, []);

  /** Restart the settle window: the next resize re-arms it. */
  const keepOlderAnchor = useCallback(() => {
    if (olderReleaseTimerRef.current !== null) {
      window.clearTimeout(olderReleaseTimerRef.current);
      olderReleaseTimerRef.current = null;
    }
    // A restore owns its temporary anchor until it lands or stops, even when
    // the next page takes longer than the ordinary settle window.
    if (restoreRef.current || restoreLoadingRef.current) return;
    olderReleaseTimerRef.current = window.setTimeout(() => {
      olderReleaseTimerRef.current = null;
      releaseOlderAnchor();
    }, 500);
  }, [releaseOlderAnchor]);

  const armOlderAnchor = useCallback(
    (anchor: OlderAnchor, ttlMs = 3000) => {
      olderAnchorRef.current = anchor;
      if (olderHardReleaseRef.current !== null) window.clearTimeout(olderHardReleaseRef.current);
      olderHardReleaseRef.current = window.setTimeout(() => {
        olderHardReleaseRef.current = null;
        if (olderAnchorRef.current === anchor) releaseOlderAnchor();
      }, ttlMs);
    },
    [releaseOlderAnchor],
  );

  /**
   * Record the reader's place before a prepend. The row under the viewport top
   * is the first candidate, but a prepend can land inside the turn under it:
   * that turn's own box stays put while its body and everything below moves.
   * The row inside the body, the window's first row, and its first prompt are
   * recorded too, so the compensation can use whichever row actually moved.
   */
  const captureOlderAnchor = useCallback((element: HTMLElement, ttlMs = 3000): OlderAnchor | null => {
    const sessionId = activeSessionRef.current;
    if (!sessionId) return null;
    const scrollerTop = element.getBoundingClientRect().top;
    const contentTop = (row: HTMLElement | null) =>
      row ? contentTopOf(row.getBoundingClientRect().top, scrollerTop, element.scrollTop) : null;
    const view = captureAnchor(element);
    const viewRow = view ? findAnchor(element, view.id) : null;
    const inner = timelineRowsAtTop(element);
    const list = element.querySelector<HTMLElement>('.message-list');
    if (list) {
      virtualListTopRef.current =
        list.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
    }
    if (virtualActiveRef.current) {
      const anchor = virtualMetricsRef.current!.anchorAt(element.scrollTop - virtualListTopRef.current);
      virtualOlderAnchorRef.current = anchor ? { sessionId, epoch: windowEpochRef.current, anchor } : null;
    } else {
      virtualOlderAnchorRef.current = null;
    }
    const rows = transcriptStructureRef.current?.rows ?? [];
    const edgeItem = rows[0];
    let edgeKey = edgeItem ? `i:${edgeItem.id}` : null;
    let edgeRow = edgeKey ? findAnchor(element, edgeKey) : null;
    if (!edgeRow) {
      // The window's first item can be filtered out of the timeline; what is
      // rendered first is then the only row guaranteed to stay put.
      const first = firstAnchorRow(element);
      edgeKey = first?.id ?? null;
      edgeRow = first?.row ?? null;
    }
    const userItem = rows.find((row) => row.kind === 'user');
    const userKey = userItem ? `i:${userItem.id}` : null;
    const userRow = userKey ? findAnchor(element, userKey) : null;
    // The anchor starts from where the reader is now; a scroll event that has
    // not been dispatched yet must not be mistaken for movement after capture.
    ackTopRef.current = element.scrollTop;
    olderAnchorEpochRef.current = windowEpochRef.current;
    const anchor: OlderAnchor = {
      sessionId,
      viewId: viewRow && view ? view.id : null,
      edgeId: edgeRow ? edgeKey : null,
      userId: userRow ? userKey : null,
      inner: inner.flatMap((row) => {
        const top = contentTop(row.row);
        return top === null ? [] : [{ id: row.id, contentTop: top }];
      }),
      viewContentTop: contentTop(viewRow),
      edgeContentTop: contentTop(edgeRow),
      userContentTop: contentTop(userRow),
      scrollTop: element.scrollTop,
      heightBaseline: element.scrollHeight,
      expiresAt: Date.now() + ttlMs,
    };
    return anchor;
  }, []);

  /**
   * Put the anchored row back where it was. Rows above the viewport are
   * placeholders until measured, so this runs again on every list resize until
   * the layout settles, not only on the first frame.
   */
  const compensateOlderAnchor = useCallback(() => {
    const anchor = olderAnchorRef.current;
    if (!anchor) return;
    if (Date.now() > anchor.expiresAt) {
      releaseOlderAnchor();
      return;
    }
    const element = scrollRef.current;
    if (!element || anchor.sessionId !== activeSessionRef.current) {
      releaseOlderAnchor();
      return;
    }
    // A wholesale replacement (reload, full load, branch switch) lands in the
    // same commit as the new rows. This layout effect runs before the passive
    // effect that releases on `windowEpoch`, so the epoch has to be checked
    // here: the old row offsets describe a window that no longer exists.
    if (olderAnchorEpochRef.current !== windowEpochRef.current) {
      releaseOlderAnchor();
      return;
    }
    // A finger or a scrollbar drag owns the scrollport while it is down. Wheel
    // and key gestures keep arriving while a page settles, so they must not
    // release the anchor: the placeholders above the viewport are still
    // measuring, and their growth has to be compensated. Reader movement is
    // folded into the anchor below instead.
    if (touchActiveRef.current || scrollbarDragRef.current !== null || destinationRef.current) {
      releaseOlderAnchor();
      return;
    }
    const geometry = {
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    };
    const virtual = virtualOlderAnchorRef.current;
    if (
      virtualActiveRef.current &&
      virtual &&
      virtual.sessionId === anchor.sessionId &&
      virtual.epoch === olderAnchorEpochRef.current
    ) {
      const list = element.querySelector<HTMLElement>('.message-list');
      if (list) {
        virtualListTopRef.current =
          list.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
      }
      const floor = Math.max(0, geometry.scrollHeight - geometry.clientHeight);
      const acknowledged = Math.min(ackTopRef.current, floor);
      if (Math.abs(geometry.scrollTop - acknowledged) > 0.5) {
        virtual.anchor = {
          key: virtual.anchor.key,
          offset: virtual.anchor.offset - (geometry.scrollTop - acknowledged),
        };
      }
      const targetLocal = virtualMetricsRef.current!.scrollTopForAnchor(virtual.anchor);
      if (targetLocal !== null) {
        const target = targetLocal + virtualListTopRef.current;
        if (Math.abs(target - element.scrollTop) > 1) writeViewport(element, target);
        rememberedTopRef.current = element.scrollTop;
        ackTopRef.current = element.scrollTop;
        lastScrollTopRef.current = element.scrollTop;
        keepOlderAnchor();
        return;
      }
    }
    // The correction is absolute: it restores the captured position plus the
    // content growth above it. When the reader has moved since our last write,
    // advance the captured position by that movement first, or the correction
    // would undo their scroll. A shrink clamp lands on the floor and compares
    // equal, so it is not reader movement.
    const floor = Math.max(0, geometry.scrollHeight - geometry.clientHeight);
    rebaseOlderAnchor(anchor, geometry.scrollTop, ackTopRef.current, floor);
    const scrollerTop = element.getBoundingClientRect().top;
    const topOf = (key: string | null, find: typeof findAnchor = findAnchor) => {
      if (!key) return null;
      const row = find(element, key);
      return row ? contentTopOf(row.getBoundingClientRect().top, scrollerTop, element.scrollTop) : null;
    };
    const tops: AnchorRowTops = {
      view: topOf(anchor.viewId),
      edge: topOf(anchor.edgeId),
      user: topOf(anchor.userId),
      inner: anchor.inner.map((candidate) => topOf(candidate.id, findTimelineRow)),
    };
    const result = resolveOlderAnchorDelta(anchor, tops, geometry, streamingRef.current);
    if (Math.abs(result.delta) > 1) writeViewport(element, element.scrollTop + result.delta);
    // The correction moves the scrollport, not the row: the remembered view
    // still describes what is on screen, at its new offset.
    rememberedTopRef.current = element.scrollTop;
    // Every pass rebases the height fallback; otherwise a row disappearing
    // later would replay a prepend this pass already corrected.
    anchor.heightBaseline = result.baseline;
    ackTopRef.current = element.scrollTop;
    lastScrollTopRef.current = element.scrollTop;
    keepOlderAnchor();
  }, [keepOlderAnchor, releaseOlderAnchor, writeViewport]);

  /**
   * Prepend the page the reader's scroll asked for. `pin` means the window is
   * too short to read above: there is no position to keep, so follow the tail
   * instead.
   */
  const commitOlder = useCallback(
    (pin = false) => {
      const element = scrollRef.current;
      const id = activeSessionRef.current;
      if (!element || !id) {
        discardOlder();
        releaseOlderAnchor();
        return;
      }
      if (pin) {
        releaseOlderAnchor();
        stickRef.current = true;
        forgetSessionView(id);
      } else if (stickRef.current) {
        releaseOlderAnchor();
      } else {
        const anchor = captureOlderAnchor(element);
        if (anchor) armOlderAnchor(anchor);
        else releaseOlderAnchor();
      }
      // Sliding the newest end at the cap must not remove content the reader
      // can still see: trim only trailing rows at least one viewport below the
      // viewport. Virtualized lists mount only the visible slice, so derive
      // the safe count from row metrics instead of counting DOM nodes.
      const rows = transcriptStructureRef.current?.rows ?? null;
      const list = listRef.current ?? element.querySelector<HTMLElement>('.message-list');
      const listTop = list
        ? list.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop
        : virtualListTopRef.current;
      if (list) virtualListTopRef.current = listTop;
      const localThreshold = element.scrollTop - listTop + element.clientHeight * 2;
      const rowTopByItemId = new Map<string, number | null>();
      if (rows) {
        if (virtualActiveRef.current) {
          const metrics = virtualMetricsRef.current!;
          for (const row of rows) {
            const key = rowKeyByItemIdRef.current.get(row.id);
            rowTopByItemId.set(row.id, key ? metrics.offsetOfKey(key) : null);
          }
        } else if (list) {
          const listRect = list.getBoundingClientRect();
          const topByRowKey = new Map<string, number>();
          for (const rowElement of list.querySelectorAll<HTMLElement>(':scope > [data-transcript-row]')) {
            const key = rowElement.dataset.transcriptRow;
            if (key) topByRowKey.set(key, rowElement.getBoundingClientRect().top - listRect.top);
          }
          for (const row of rows) {
            const key = rowKeyByItemIdRef.current.get(row.id);
            rowTopByItemId.set(row.id, key ? (topByRowKey.get(key) ?? null) : null);
          }
        }
      }
      const newestTrimLimit = rows ? newestTrimLimitFor(rows, rowTopByItemId, localThreshold) : 0;
      const outcome = consumeOlder(id, { newestTrimLimit });
      if (!outcome.applied) {
        if (outcome.noProgress) dispatchOlderPrefetch({ type: 'stalled', sessionId: id });
        releaseOlderAnchor();
        return;
      }
      if (stickRef.current) pinToBottom(element);
    },
    [
      armOlderAnchor,
      captureOlderAnchor,
      dispatchOlderPrefetch,
      pinToBottom,
      releaseOlderAnchor,
      consumeOlder,
      discardOlder,
    ],
  );

  /**
   * A reader who opens a finished turn wants to read the process from its
   * header, not the newest row. Stop following the bottom, or the resize
   * observer below would re-pin and the timeline would grow upward, off
   * screen. Collapsing is left alone: it only removes rows.
   */
  const detachFromBottom = useCallback(
    (next: boolean) => {
      if (!next) return;
      if (!stickRef.current && !pendingBottomRef.current && !restoreRef.current) return;
      stopFollowing();
    },
    [stopFollowing],
  );

  /**
   * Follow the newest row from now on. Sending, jumping back and clicking the
   * pill are explicit requests; so is arriving at the floor. Any destination
   * still in flight is cancelled — an explicit "newest row" beats it.
   */
  const followBottomIntent = useCallback(() => {
    cancelRestoreRef.current('reader');
    restoreRef.current = null;
    stickRef.current = true;
    newSinceRef.current = null;
    setNewContentCount(0);
    cancelDestination();
    const id = activeSessionRef.current;
    if (id) forgetSessionView(id);
    cancelForwardLoad();
    releaseOlderAnchor();
    // A page already on the wire follows the same rule as the scheduler: a
    // short-window fill is applied and pinned, a reader page is dropped — the
    // reader has just asked for the newest row instead.
    const source = pendingOlderSourceRef.current;
    if (source === 'auto') commitOlder(true);
    else if (source === 'reader') {
      discardOlder();
    }
  }, [cancelDestination, cancelForwardLoad, commitOlder, releaseOlderAnchor, discardOlder]);

  /**
   * Remember where the reader is, as a row anchor rather than a pixel offset.
   * A follow state clears the entry instead: absence means "open at the bottom".
   */
  const rememberReadingPosition = useCallback((id: string) => {
    const element = scrollRef.current;
    if (!element) return;
    if (activeSessionRef.current !== id || detailIdRef.current !== id) return;
    if (stickRef.current) {
      forgetSessionView(id);
      return;
    }
    if (pendingBottomRef.current || restoreRef.current) return;
    const view = captureView(element);
    if (!view) return;
    rememberSessionView(id, view);
    rememberedTopRef.current = element.scrollTop;
  }, []);

  /** Bounded restore: log one stop per attempt, never per page/frame. */
  const logRestoreStopped = useCallback((token: number, outcome: HistoryLoadOutcome) => {
    if (!token || restoreLoggedRef.current === token) return;
    restoreLoggedRef.current = token;
    logClientEvent('info', 'session_restore_stopped', {
      reason: outcome.result,
      pages: outcome.pages,
      rows: outcome.rows,
      budgetPages: outcome.budgetPages,
      budgetRows: outcome.budgetRows,
    });
  }, []);

  const zeroRestoreOutcome = useCallback((result: HistoryLoadOutcome['result']): HistoryLoadOutcome => {
    const rows = transcriptStructureRef.current?.rows.length ?? 0;
    return {
      result,
      pages: 0,
      rows: 0,
      budgetPages: RESTORE_MAX_PAGES,
      budgetRows: Math.min(RESTORE_MAX_ROWS, Math.max(0, WINDOW_ROWS - rows)),
    };
  }, []);

  /** Stop the visible restore: clear the gating/prompt and drop the temp anchor. */
  const cancelRestore = useCallback(
    (reason: 'reader' | 'session' = 'reader') => {
      viewLookupGenRef.current += 1;
      viewLookupIdRef.current = null;
      const active = restoreRef.current !== null || restoreLoadingRef.current;
      setRestorePrompt(null);
      if (!active) return;
      const token = restoreTokenRef.current;
      restoreSeqRef.current += 1;
      restoreTokenRef.current = 0;
      restoreRef.current = null;
      restoreTriedRef.current = null;
      const hadLoad = restoreLoadingRef.current;
      restoreLoadingRef.current = false;
      setRestoreLoading(false);
      releaseOlderAnchor();
      if (hadLoad) {
        // The page loop settles cancelled and logs its actual pages/rows.
        cancelLoadToTarget(reason === 'session' ? 'session' : 'reader');
      } else {
        logRestoreStopped(token, zeroRestoreOutcome('cancelled'));
      }
    },
    [cancelLoadToTarget, logRestoreStopped, releaseOlderAnchor, zeroRestoreOutcome],
  );
  cancelRestoreRef.current = cancelRestore;

  /**
   * The remembered row is not in the loaded window and older pages cannot
   * supply it: forget the view and land at the newest row (tail behavior).
   */
  const finishRestoreGone = useCallback(
    (id: string | null, token: number) => {
      logRestoreStopped(token, zeroRestoreOutcome('exhausted'));
      restoreRef.current = null;
      restoreTriedRef.current = null;
      restoreLoadingRef.current = false;
      setRestoreLoading(false);
      setRestorePrompt(null);
      releaseOlderAnchor();
      stickRef.current = true;
      if (!id || activeSessionRef.current !== id) return;
      forgetSessionView(id);
      const element = scrollRef.current;
      if (element) pinToBottom(element, true);
    },
    [logRestoreStopped, pinToBottom, releaseOlderAnchor, zeroRestoreOutcome],
  );

  /**
   * Page backwards from the current window towards `saved` under one bounded
   * budget. Only the App touches scroll; the store merges pages and keeps the
   * remembered window/cursor/cache coherent.
   */
  const beginRestoreLoad = useCallback(
    (saved: SessionView, element: HTMLElement, token: number) => {
      const id = activeSessionRef.current;
      if (!id) return;
      restoreTriedRef.current = saved;
      restoreLoadingRef.current = true;
      setRestoreLoading(true);
      const anchor = captureOlderAnchor(element, RESTORE_ANCHOR_TTL_MS);
      if (anchor) armOlderAnchor(anchor, RESTORE_ANCHOR_TTL_MS);
      else releaseOlderAnchor();
      const targetId = saved.anchorId.length > 2 ? saved.anchorId.slice(2) : '';
      const settle = (outcome: HistoryLoadOutcome) => {
        logRestoreStopped(token, outcome);
        if (token !== restoreTokenRef.current || activeSessionRef.current !== id) return;
        restoreLoadingRef.current = false;
        setRestoreLoading(false);
        if (restoreRef.current !== saved) return;
        if (outcome.result === 'found') {
          setRestoreTick((value) => value + 1);
          return;
        }
        if (outcome.result === 'budget' || outcome.result === 'failed') {
          // Release the restore gate but keep the saved view and current
          // window; the reader can retry or switch away and back later.
          restoreRef.current = null;
          restoreTriedRef.current = null;
          logClientEvent('warn', 'session_restore_degraded', {
            reason: outcome.result === 'budget' ? 'budget' : 'failed',
            pages: outcome.pages,
            rows: outcome.rows,
            budgetPages: outcome.budgetPages,
            budgetRows: outcome.budgetRows,
          });
          setRestorePrompt({
            sessionId: id,
            reason: outcome.result === 'budget' ? 'budget' : 'failed',
          });
          keepOlderAnchor();
          return;
        }
        if (outcome.result === 'exhausted') {
          finishRestoreGone(id, token);
          return;
        }
        restoreRef.current = null;
        restoreTriedRef.current = null;
        releaseOlderAnchor();
      };
      if (!targetId) {
        settle(zeroRestoreOutcome('exhausted'));
        return;
      }
      void loadToTarget(id, targetId).then(settle, () => settle(zeroRestoreOutcome('failed')));
    },
    [
      armOlderAnchor,
      captureOlderAnchor,
      finishRestoreGone,
      keepOlderAnchor,
      loadToTarget,
      logRestoreStopped,
      releaseOlderAnchor,
      zeroRestoreOutcome,
    ],
  );

  /** Explicit retry from the non-blocking stop notice; starts a fresh budget. */
  const retryRestore = useCallback(() => {
    const id = activeSessionRef.current;
    if (!id) return;
    const saved = readSessionView(id);
    setRestorePrompt(null);
    if (!saved) return;
    const token = ++restoreSeqRef.current;
    restoreTokenRef.current = token;
    restoreRef.current = saved;
    restoreTriedRef.current = null;
    restoreLoadingRef.current = false;
    setRestoreLoading(false);
    pendingBottomRef.current = false;
    stickRef.current = false;
    setRestoreTick((value) => value + 1);
  }, []);

  /**
   * Keep the remembered row where the reader saw it while the layout above it
   * settles on its own. An off-screen prompt is laid out at a placeholder
   * height until it is measured; when the real row is shorter, everything
   * below — the row the reader is looking at, and the one "return to this
   * conversation" will restore — jumps up. The view is the baseline: it is
   * written from what is on screen, so a late change above the reading position
   * is a correction, not reader movement.
   *
   * Skipped while an older page or a restore owns the correction, and while a
   * scroll has not reached the view yet: the remembered offsets then describe
   * the previous position, not the row on screen.
   */
  const holdReadingPosition = useCallback(
    (element: HTMLElement) => {
      const id = activeSessionRef.current;
      if (!id || detailIdRef.current !== id) return;
      if (stickRef.current || pendingBottomRef.current || restoreRef.current || destinationRef.current) return;
      if (olderAnchorRef.current || touchActiveRef.current || scrollbarDragRef.current !== null) return;
      if (Math.abs(element.scrollTop - rememberedTopRef.current) > 0.5) return;
      const saved = readSessionView(id);
      if (!saved) return;
      const inner = saved.innerId ? findTimelineRow(element, saved.innerId) : null;
      const node = inner ?? findAnchor(element, saved.anchorId);
      if (!node) return;
      const savedOffset = inner ? (saved.innerOffset ?? saved.anchorOffset) : saved.anchorOffset;
      const delta = node.getBoundingClientRect().top - element.getBoundingClientRect().top - savedOffset;
      if (Math.abs(delta) <= 1) return;
      writeViewport(element, element.scrollTop + delta);
      rememberedTopRef.current = element.scrollTop;
    },
    [writeViewport],
  );

  /**
   * Close a destination. The offset it settled on becomes the acknowledged
   * one, so the scroll events it left behind are not mistaken for reader
   * movement. Landing on the floor means the reader is effectively back at the
   * newest row and following resumes; anywhere else the tail stays left alone.
   */
  const endDestination = useCallback(
    (seq: number) => {
      const current = destinationRef.current;
      if (!current || current.seq !== seq) return;
      destinationRef.current = null;
      const element = scrollRef.current;
      if (!element) return;
      const metrics = viewportMetrics(element);
      ackTopRef.current = metrics.top;
      lastScrollTopRef.current = metrics.top;
      if (distanceFromBottom(metrics) <= 4) {
        followBottomIntent();
        return;
      }
      // The destination is the reader's new place; a streamed token must not
      // silently change what "return to this conversation" restores.
      const id = activeSessionRef.current;
      if (id) window.requestAnimationFrame(() => rememberReadingPosition(id));
    },
    [followBottomIntent, rememberReadingPosition],
  );

  // A scrollbar drag has no gesture event on the transcript itself; releasing
  // the pointer ends it. A press that never moved must resume the pin the drag
  // briefly suppressed.
  useEffect(() => {
    const endDrag = () => {
      const wasDragging = scrollbarDragRef.current !== null;
      scrollbarDragRef.current = null;
      const element = scrollRef.current;
      if (wasDragging && element && stickRef.current) pinToBottom(element);
    };
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    window.addEventListener('blur', endDrag);
    return () => {
      window.removeEventListener('pointerup', endDrag);
      window.removeEventListener('pointercancel', endDrag);
      window.removeEventListener('blur', endDrag);
    };
  }, [pinToBottom]);

  activeSessionRef.current = activeSessionId;
  activeProjectRef.current = activeProjectPath;
  useEffect(() => {
    setClientSessionId(activeSessionId);
  }, [activeSessionId]);
  const runsRef = useRef(runsState);
  runsRef.current = runsState;
  const inputRef = useRef(initialDraft.current.text);
  // Typing only updates `inputRef`; the state above is the app's last fill, so
  // a keystroke never re-renders the workbench. Attachments change rarely and
  // stay in state; `attachmentsRef` is written synchronously by every update
  // so overlapping async uploads build on the latest list.

  // Apply a mode change to the current conversation only. Without a session
  // (a fresh chat) the value lives in component state until the transcript
  // gives the new session its identity.
  const rememberModes = (next: Partial<ConversationModes>) => {
    const merged: ConversationModes = {
      chatMode: next.chatMode ?? chatMode,
      permissionMode: next.permissionMode ?? permissionMode,
    };
    const sessionId = activeSessionRef.current;
    if (sessionId) {
      const source = modeSourceRef.current;
      localModesRef.current[sessionId] = {
        modes: merged,
        recorded: source?.sessionId === sessionId ? source.recorded : null,
      };
    }
    setChatMode(merged.chatMode);
    setPermissionMode(merged.permissionMode);
    // A permission mode the user picked is also the default for the next new
    // conversation. Existing conversations keep resolving their own recorded
    // mode, so this never leaks into one of them. Plan mode is a chat mode and
    // is deliberately not stored here.
    if (next.permissionMode !== undefined && merged.permissionMode !== permissionMode) {
      // Passive ticket: a concurrent optimistic preference write stays protected,
      // and this best-effort mirror never toasts, refetches or invalidates undo.
      const ticket = beginPreferenceWrite();
      void api
        .savePreferences({ lastPermissionMode: merged.permissionMode })
        .then((saved) => settlePreferenceWrite(ticket, saved))
        .catch(() => {
          /* remembering is best effort */
        })
        .finally(() => endPreferenceWrite(ticket));
    }
  };

  const syncDraftPresence = useCallback((sessionId: string) => {
    setDraftSessionIds((prev) => {
      const has = hasComposerDraft(sessionId);
      if (has === prev.has(sessionId)) return prev;
      const next = new Set(prev);
      if (has) next.add(sessionId);
      else next.delete(sessionId);
      return next;
    });
  }, []);

  /**
   * Write this window's composer state for one session. Only called when the
   * composer is dirty, so an empty value means the user cleared it and the
   * stored draft should go away. An unedited window never reaches here.
   */
  const persistSessionDraft = useCallback((sessionId: string, text: string, state: AttachmentState) => {
    if (!text && state.images.length === 0) clearComposerDraft(sessionId);
    else saveComposerDraft(sessionId, { text, images: state.images, imageKeys: state.imageKeys });
  }, []);

  const draftWriteTimer = useRef<number | null>(null);

  /** Write the dirty composer now, from the refs the editor keeps current. */
  const persistComposerDraft = useCallback(() => {
    if (!composerDirtyRef.current) return;
    const sessionId = activeSessionRef.current;
    if (sessionId) {
      persistSessionDraft(sessionId, inputRef.current, attachmentsRef.current);
      syncDraftPresence(sessionId);
    } else if (!draftRef.current) {
      saveDraft({ text: inputRef.current, ...attachmentsRef.current });
    }
  }, [persistSessionDraft, syncDraftPresence]);

  const cancelDraftWrite = useCallback(() => {
    if (draftWriteTimer.current === null) return;
    window.clearTimeout(draftWriteTimer.current);
    draftWriteTimer.current = null;
  }, []);

  /** A keystroke only schedules the write; a burst lands as one storage call. */
  const scheduleDraftWrite = useCallback(() => {
    cancelDraftWrite();
    draftWriteTimer.current = window.setTimeout(() => {
      draftWriteTimer.current = null;
      persistComposerDraft();
    }, DRAFT_WRITE_MS);
  }, [cancelDraftWrite, persistComposerDraft]);

  // Page-hide listeners run after this render; this keeps them on the latest
  // closure without re-subscribing on every callback identity change.
  const persistComposerDraftRef = useRef(persistComposerDraft);
  persistComposerDraftRef.current = persistComposerDraft;

  const setUnconfirmedDraft = useCallback((next: DraftUnconfirmedState | null) => {
    const previous = draftUnconfirmedRef.current;
    if (previous === next) return;
    if (
      previous &&
      next &&
      previous.runId === next.runId &&
      previous.reason === next.reason &&
      previous.code === next.code
    ) {
      return;
    }
    draftUnconfirmedRef.current = next;
    setDraftUnconfirmed(next);
  }, []);

  /**
   * Invalidate the in-flight draft reconciliation: late list or detail
   * responses see a changed sequence/abort and discard themselves, and the
   * unconfirmed notice disappears. Called on navigation, new input, a new
   * hello, promotion or rollback.
   */
  const invalidateDraftReconcile = useCallback(() => {
    draftReconcileSeqRef.current += 1;
    draftReconcileAbortRef.current?.abort();
    draftReconcileAbortRef.current = null;
    if (draftRecheckingRef.current) {
      draftRecheckingRef.current = false;
      setDraftRechecking(false);
    }
    setUnconfirmedDraft(null);
  }, [setUnconfirmedDraft]);

  /**
   * The user left an unconfirmed draft by opening another conversation (or a
   * candidate / a new chat). Ownership ends without restoring input and
   * without pretending the draft was promoted.
   */
  const endDraftOwnership = useCallback(
    (source: 'candidate' | 'sidebar' | 'new_chat') => {
      const draft = draftRef.current;
      const unconfirmed = draftUnconfirmedRef.current;
      if (draft && unconfirmed && unconfirmed.runId === draft.runId) {
        logClientEvent('info', 'draft_abandoned', { source });
      }
      invalidateDraftReconcile();
    },
    [invalidateDraftReconcile],
  );

  /**
   * Typing. The editor already holds the text; this only records it where the
   * send path, draft writer and session hand-off read it. No state update, so a
   * keystroke does not re-render the workbench while the model is streaming.
   */
  const changeInput = useCallback(
    (value: string) => {
      invalidateDraftReconcile();
      inputRef.current = value;
      composerDirtyRef.current = true;
      markComposerTyping();
      scheduleDraftWrite();
    },
    [invalidateDraftReconcile, scheduleDraftWrite],
  );

  /**
   * Every attachment write goes through here: compute from the synchronously
   * updated ref, then store the same value. Overlapping upload callbacks apply
   * in arrival order instead of overwriting each other with a stale closure.
   */
  const updateAttachments = useCallback((update: (current: AttachmentState) => AttachmentState) => {
    const current = attachmentsRef.current;
    const next = update(current);
    if (next === current) return;
    attachmentsRef.current = next;
    setAttachments(next);
  }, []);

  const addImages = useCallback(
    (incoming: IncomingAttachment[]): string[] => {
      const { state, addedKeys } = appendAttachments(attachmentsRef.current, incoming, MAX_IMAGES);
      if (addedKeys.length > 0) {
        invalidateDraftReconcile();
        composerDirtyRef.current = true;
        attachmentsRef.current = state;
        setAttachments(state);
      }
      return addedKeys;
    },
    [invalidateDraftReconcile],
  );

  const removeImage = useCallback(
    (key: string) => {
      const next = removeAttachment(attachmentsRef.current, key);
      if (next === attachmentsRef.current) return;
      invalidateDraftReconcile();
      composerDirtyRef.current = true;
      attachmentsRef.current = next;
      setAttachments(next);
    },
    [invalidateDraftReconcile],
  );

  /** Drop every attachment and tell the composer this was a real clear (not a delete). */
  const clearImages = useCallback(() => {
    invalidateDraftReconcile();
    updateAttachments(() => ({ images: [], imageKeys: [] }));
    setImagesClearRequest((value) => value + 1);
  }, [invalidateDraftReconcile, updateAttachments]);

  /**
   * Fill the editor from the app: a loaded draft, a rejected run, a prompt.
   * The ref is the source of truth and the request counter forces the editor
   * to take the value even when it equals the text already rendered.
   */
  const applyComposerText = useCallback(
    (text: string) => {
      cancelDraftWrite();
      inputRef.current = text;
      setComposerTextRequest((value) => value + 1);
      if (composerDirtyRef.current) scheduleDraftWrite();
    },
    [cancelDraftWrite, scheduleDraftWrite],
  );

  /** Clear after send; the sent turn settles its own draft. */
  const clearComposerInput = useCallback(() => {
    cancelDraftWrite();
    clearComposerTyping();
    inputRef.current = '';
    setComposerTextRequest((value) => value + 1);
  }, [cancelDraftWrite]);

  /**
   * Retry a transcript read that raced the CLI's lazy jsonl write. Live runs
   * get a few short attempts; after they settle only two, so a deleted session
   * still resolves to "missing" instead of looping. This is a bounded catch-up,
   * not polling: once the attempts are spent we wait for `sessions_changed`.
   */
  const retryMissingDetail = useCallback(
    (id: string, live: boolean) => {
      if (isPageHidden()) {
        hiddenMissingRetryRef.current = { id, live };
        return true;
      }
      const current = missingRetryRef.current;
      const attempt = current.id === id ? current.attempt : 0;
      const maxAttempts = live ? 5 : 2;
      if (attempt >= maxAttempts) return false;
      if (current.timer) window.clearTimeout(current.timer);
      const delay = [300, 800, 1500, 2500][Math.min(attempt, 3)]!;
      missingRetryRef.current = {
        id,
        attempt: attempt + 1,
        timer: window.setTimeout(() => {
          missingRetryRef.current.timer = null;
          if (isPageHidden()) {
            hiddenMissingRetryRef.current = { id, live };
            return;
          }
          if (activeSessionRef.current !== id) return;
          void (async () => {
            await refreshList();
            if (activeSessionRef.current !== id) return;
            void reloadDetail(id);
          })();
        }, delay),
      };
      return true;
    },
    [refreshList, reloadDetail],
  );

  /**
   * A fresh chat gets its identity from the CLI's init event, not from the
   * send. Promote it the moment any authoritative frame carries a session id:
   * the URL, header and sidebar then all point at the real session while the
   * first turn is still streaming, instead of waiting for `turn_end`.
   *
   * Only the window that still owns this draft may promote it, and only once:
   * every frame source calls this synchronously with its own frame, while the
   * render effect is a fallback for a store update no handler observed.
   */
  const promoteDraftSession = useCallback(
    (
      runId: string,
      sessionId: string,
      cwd: string,
      source:
        | 'session_started'
        | 'turn_end'
        | 'hello'
        | 'run_snapshot'
        | 'run_resync'
        | 'run_event'
        | 'session_list'
        | 'effect',
    ): boolean => {
      const draft = draftRef.current;
      if (!sessionId || !draft || draft.runId !== runId || activeSessionRef.current) return false;
      invalidateDraftReconcile();
      const retry = missingRetryRef.current;
      if (retry.timer) window.clearTimeout(retry.timer);
      missingRetryRef.current = { id: '', attempt: 0, timer: null };
      if (inputRef.current || attachmentsRef.current.images.length > 0) {
        saveComposerDraft(sessionId, {
          text: inputRef.current,
          images: attachmentsRef.current.images,
          imageKeys: attachmentsRef.current.imageKeys,
        });
        syncDraftPresence(sessionId);
      }
      // The draft now belongs to the session. Without this, a compact turn
      // that deliberately kept its images would leave a copy in the global
      // new-conversation draft, and the next reload would restore them there.
      clearDraft();
      draftRef.current = null;
      setDraftRunId(null);
      layoutState.adoptDraftLayout(sessionId);
      adoptDraftTerminals(sessionId);
      activeSessionRef.current = sessionId;
      activeProjectRef.current = cwd;
      setActiveProjectPath(cwd);
      const draftViewStore = turnViewStores.get(DRAFT_SESSION_KEY);
      if (draftViewStore) {
        turnViewStores.set(sessionId, draftViewStore);
        turnViewStores.delete(DRAFT_SESSION_KEY);
      }
      setActiveSessionId(sessionId);
      logClientEvent('info', 'draft_promoted', { source });
      // The transcript may not be on disk yet; this request is retried by
      // `missingRetryRef` while the run is alive.
      void refreshList();
      void reloadDetail(sessionId);
      return true;
    },
    [
      invalidateDraftReconcile,
      refreshList,
      reloadDetail,
      syncDraftPresence,
      layoutState.adoptDraftLayout,
      turnViewStores,
    ],
  );

  const promoteDraftFromRun = useCallback(
    (
      source:
        | 'session_started'
        | 'turn_end'
        | 'hello'
        | 'run_snapshot'
        | 'run_resync'
        | 'run_event'
        | 'session_list'
        | 'effect',
      explicit?: { runId?: string; sessionId?: string | null },
    ): boolean => {
      const draft = draftRef.current;
      if (!draft || activeSessionRef.current) return false;
      if (explicit?.runId && explicit.runId !== draft.runId) return false;
      const sessionId = explicit?.sessionId || clientStores.runs.getRun(draft.runId)?.sessionId || null;
      if (!sessionId) return false;
      return promoteDraftSession(draft.runId, sessionId, draft.cwd, source);
    },
    [clientStores, promoteDraftSession],
  );

  const rollbackDraftRun = useCallback(
    (
      runId: string,
      options: {
        reason: DraftRollbackReason;
        code?: string;
        message?: string;
        tone?: ToastContent['tone'];
        actions?: ToastContent['actions'];
        sent?: { text: string; images: readonly ImageRef[] };
      },
    ): boolean => {
      const draft = draftRef.current;
      if (!draft || draft.runId !== runId || activeSessionRef.current) return false;
      invalidateDraftReconcile();
      const run = clientStores.runs.getRun(runId);
      const sentItem = run?.items.find((item): item is Extract<Item, { kind: 'user' }> => item.kind === 'user');
      const sentText = sentItem?.text || options.sent?.text || draft.sentText;
      const sentImages = sentItem ? (sentItem.images ?? []) : (options.sent?.images ?? draft.sentImages);
      const decision = draftRestoreDecision({
        owned: true,
        sentText,
        sentImageCount: sentImages.length,
        currentText: inputRef.current,
        currentImageCount: attachmentsRef.current.images.length,
      });
      if (decision.restoreText) {
        composerDirtyRef.current = true;
        applyComposerText(sentText);
      }
      if (decision.restoreImages) {
        composerDirtyRef.current = true;
        updateAttachments(() => reconcileAttachments([...sentImages]));
      }
      draftRef.current = null;
      setDraftRunId(null);
      dispatch({ type: 'drop-run', runId });
      // Reasons and codes only; the prompt text and images stay local.
      logClientEvent('info', 'draft_rollback', {
        reason: options.reason,
        ...(options.code ? { code: options.code } : {}),
      });
      if (options.message !== undefined) {
        setToast(
          {
            message: options.message,
            ...(options.tone ? { tone: options.tone } : {}),
            ...(options.actions ? { actions: options.actions } : {}),
          },
          'chat',
        );
      }
      return true;
    },
    [applyComposerText, clientStores, dispatch, invalidateDraftReconcile, setToast, updateAttachments],
  );

  const rollbackDraftFromSnapshot = useCallback(
    (snapshot: RunSnapshot, decision: Extract<DraftSnapshotDecision, { kind: 'rollback' }>): boolean => {
      const draft = draftRef.current;
      if (!draft || draft.runId !== snapshot.runId || activeSessionRef.current) return false;
      const run = clientStores.runs.getRun(snapshot.runId);
      const code = snapshot.errorCode ?? run?.errorCode;
      let message: string | undefined;
      if (decision.reason === 'turn_end_error') {
        message = errorText(
          code,
          decision.error ?? snapshot.error ?? run?.error ?? '',
          snapshot.errorDetail ?? run?.errorDetail,
        );
      } else if (decision.reason === 'connection_lost') {
        message = connectionRestoreToast(isTransientRecovery(connectionStatusRef.current));
      }
      return rollbackDraftRun(snapshot.runId, {
        reason: decision.reason,
        ...(code ? { code } : {}),
        ...(message !== undefined ? { message } : {}),
        ...(decision.reason === 'turn_end_error' ? { tone: 'error' as const } : {}),
        sent: { text: draft.sentText, images: draft.sentImages },
      });
    },
    [clientStores, rollbackDraftRun],
  );

  /**
   * Apply one authoritative snapshot to an owned draft without waiting for the
   * reducer's render: a session id promotes, a finished run with no session
   * rolls back, and a live run with no session yet keeps waiting.
   */
  const applyOwnedDraftSnapshot = useCallback(
    (snapshot: RunSnapshot, source: 'run_snapshot' | 'run_resync' | 'hello'): boolean => {
      const draft = draftRef.current;
      if (!draft || draft.runId !== snapshot.runId || activeSessionRef.current) return false;
      const decision = classifyDraftSnapshot(snapshot);
      if (decision.kind === 'promote') {
        return promoteDraftSession(snapshot.runId, decision.sessionId, draft.cwd, source);
      }
      if (decision.kind === 'rollback') {
        return rollbackDraftFromSnapshot(snapshot, decision);
      }
      return false;
    },
    [promoteDraftSession, rollbackDraftFromSnapshot],
  );

  /**
   * Reconcile a draft whose run disappeared from hello against a fresh list
   * and, when the server has no origin record, bounded item evidence. `hello`
   * runs it automatically; the user's "recheck" reruns the same path.
   */
  const startDraftReconcile = useCallback(
    (draft: DraftOwner, revision: number | undefined, source: 'hello' | 'recheck') => {
      draftReconcileSeqRef.current += 1;
      const seq = draftReconcileSeqRef.current;
      draftReconcileAbortRef.current?.abort();
      const controller = new AbortController();
      draftReconcileAbortRef.current = controller;
      if (source === 'recheck') {
        draftRecheckingRef.current = true;
        setDraftRechecking(true);
      }
      const runId = draft.runId;
      const isCurrent = () =>
        draftReconcileSeqRef.current === seq &&
        !controller.signal.aborted &&
        draftRef.current?.runId === runId &&
        !activeSessionRef.current;
      void reconcileDraftRun({
        draft,
        ...(revision !== undefined ? { revision } : {}),
        supportsOriginRun: serverSupportsOriginRunRef.current,
        signal: controller.signal,
        isCurrent,
        refreshList: (request) => refreshList(request),
        readDetail: async (sessionId, signal) => {
          const result = await api.session(sessionId, null, signal, DRAFT_DETAIL_TIMEOUT_MS);
          if (!result.data) throw new Error('detail_unavailable');
          return result.data.items;
        },
        sleep: (ms) => new Promise<void>((resolve) => window.setTimeout(resolve, ms)),
      })
        .then((outcome) => {
          if (draftReconcileSeqRef.current !== seq || controller.signal.aborted) return;
          if (source === 'recheck') {
            draftRecheckingRef.current = false;
            setDraftRechecking(false);
          }
          if (outcome.kind === 'discarded') {
            if (!isCurrent()) setUnconfirmedDraft(null);
            return;
          }
          if (!isCurrent()) return;
          if (outcome.kind === 'promoted') {
            const promoted = promoteDraftSession(runId, outcome.sessionId, draft.cwd, 'session_list');
            if (source === 'recheck' && promoted) {
              logClientEvent('info', 'draft_recheck', { result: 'promoted' });
            }
            return;
          }
          if (outcome.kind === 'rollback') {
            const rolledBack = rollbackDraftRun(runId, {
              reason: outcome.reason,
              message: connectionRestoreToast(isTransientRecovery(connectionStatusRef.current)),
              sent: { text: draft.sentText, images: draft.sentImages },
            });
            if (source === 'recheck' && rolledBack) {
              logClientEvent('info', 'draft_recheck', { result: 'rolled_back' });
            }
            return;
          }
          setUnconfirmedDraft({
            runId,
            reason: outcome.reason,
            ...(outcome.code ? { code: outcome.code } : {}),
          });
          if (source === 'hello') {
            logClientEvent('warn', 'draft_unconfirmed', {
              reason: outcome.reason,
              ...(outcome.code ? { code: outcome.code } : {}),
              source: 'hello',
            });
          } else {
            logClientEvent('info', 'draft_recheck', {
              result: 'unconfirmed',
              reason: outcome.reason,
              ...(outcome.code ? { code: outcome.code } : {}),
            });
          }
        })
        .catch(() => {
          if (draftReconcileSeqRef.current !== seq) return;
          if (source === 'recheck') {
            draftRecheckingRef.current = false;
            setDraftRechecking(false);
          }
        });
    },
    [promoteDraftSession, refreshList, rollbackDraftRun, setUnconfirmedDraft],
  );

  const recheckDraftRun = useCallback(() => {
    const draft = draftRef.current;
    const unconfirmed = draftUnconfirmedRef.current;
    if (!draft || !unconfirmed || unconfirmed.runId !== draft.runId || activeSessionRef.current) return;
    if (draftRecheckingRef.current) return;
    startDraftReconcile(draft, lastHelloRevisionRef.current, 'recheck');
  }, [startDraftReconcile]);

  const restoreUnconfirmedDraft = useCallback(() => {
    const draft = draftRef.current;
    const unconfirmed = draftUnconfirmedRef.current;
    if (!draft || !unconfirmed || unconfirmed.runId !== draft.runId) return;
    rollbackDraftRun(draft.runId, {
      reason: 'user_restore',
      sent: { text: draft.sentText, images: draft.sentImages },
    });
  }, [rollbackDraftRun]);

  // Keep the per-conversation draft in sync with what this window typed. Text
  // writes are scheduled by `changeInput`; this effect covers attachments,
  // which change rarely. Loading a session clears the dirty flag first, so a
  // stored value is never written back over another window's edit.
  useEffect(() => {
    if (!composerDirtyRef.current) return;
    persistComposerDraft();
  }, [attachments, persistComposerDraft]);

  // A tab that closes inside the debounce window must still keep its draft.
  useEffect(() => {
    const flush = () => {
      cancelDraftWrite();
      persistComposerDraftRef.current();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [cancelDraftWrite]);

  useEffect(() => {
    const value = JSON.stringify({
      projectPath: activeProjectPath,
      sessionId: activeSessionId,
    });
    // This window's live view. A new window starts without it and therefore
    // does not follow another window's switches.
    try {
      sessionStorage.setItem(ACTIVE_KEY, value);
    } catch {
      /* ignore */
    }
    // The shared default follows deliberate switches, not the session a deep
    // link or a restored window happened to start on.
    const switched = activeSessionId !== null && activeSessionId !== lastSessionRef.current;
    if (switched) {
      lastSessionRef.current = activeSessionId;
      hasWrittenActive.current = true;
    }
    if (!activeSessionId || (!switched && !hasWrittenActive.current)) return;
    try {
      localStorage.setItem(ACTIVE_KEY, value);
    } catch {
      /* ignore */
    }
  }, [activeProjectPath, activeSessionId]);

  const notify = useCallback<ToastNotify>(
    (message, options) => setToast(options ? { message, ...options } : message),
    [setToast],
  );
  // View-bound notifies stay with the page that raised them even when an async
  // request settles after the reader moved to another destination.
  const notifyByView = useMemo(() => {
    const make =
      (scope: AppView): ToastNotify =>
      (message, options) =>
        void setToast(options ? { message, ...options } : message, scope);
    return {
      chat: make('chat'),
      settings: make('settings'),
      costs: make('costs'),
      extensions: make('extensions'),
      remote: make('remote'),
    };
  }, [setToast]);

  const [recoveryDismissed, setRecoveryDismissed] = useState<string | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const recovery = configRecovery;
  const recoveryKey = recovery ? `${recovery.reason}:${recovery.externalHash}` : null;
  const hasRecovery = recovery !== null;

  useEffect(() => {
    if (!hasRecovery) setRecoveryDismissed(null);
    setRecoveryError(null);
  }, [recoveryKey, hasRecovery]);

  useEffect(
    () =>
      onConfigRecoveryRequired((error) => {
        setRecoveryDismissed(null);
        setToast({ message: error.message, tone: 'error' }, 'global');
        void refreshList();
      }),
    [refreshList, setToast],
  );

  const recoverConfigState = useCallback(
    async (action: 'restore' | 'adopt' | 'reset') => {
      if (recoveryBusy) return;
      const current = configRecovery;
      if (!current) return;
      setRecoveryBusy(true);
      setRecoveryError(null);
      try {
        const result = await runPreferenceWrite({
          request: () => api.recoverConfig(action, current.externalHash),
          failureMessage: null,
          onFailure: (error) => {
            const detail =
              error instanceof ApiError &&
              error.body?.code === 'config_backup_unavailable' &&
              typeof error.body.backupDir === 'string'
                ? `${error.message}${t`。请让备份目录可写后重试：`}${error.body.backupDir}`
                : error instanceof Error
                  ? error.message
                  : t`处理配置恢复失败`;
            setRecoveryError(detail);
            setToast({ message: detail, tone: 'error' }, 'global');
          },
        });
        if (!result.ok) return;
        setRecoveryDismissed(null);
        await refreshList();
        setToast(
          action === 'restore' ? t`已恢复上一份配置` : action === 'adopt' ? t`已保留外部修改` : t`已重置为空配置`,
          'global',
        );
      } finally {
        setRecoveryBusy(false);
      }
    },
    [recoveryBusy, configRecovery, runPreferenceWrite, refreshList, setToast],
  );

  const recheckConfigRecovery = useCallback(async () => {
    if (recoveryBusy) return;
    setRecoveryBusy(true);
    setRecoveryError(null);
    try {
      const fresh = await api.preferences();
      applyServerPreferences(fresh, 'refresh');
      if (!fresh.configRecovery) setToast(t`配置已恢复`, 'global');
    } catch (error) {
      const detail = error instanceof Error ? error.message : t`重新检查失败`;
      setRecoveryError(detail);
      setToast({ message: detail, tone: 'error' }, 'global');
    } finally {
      setRecoveryBusy(false);
    }
  }, [recoveryBusy, applyServerPreferences, setToast]);

  // Subagent events arrive in bursts (one per status change, parallel agents at
  // once). A short debounce plus a request sequence keeps only the latest
  // response for the session the reader is actually looking at.
  useEffect(() => {
    if (isPageHidden()) return;
    const sessionId = activeSessionId;
    const seq = ++subagentFetchSeq.current;
    const changed = subagentSessionRef.current !== sessionId;
    subagentSessionRef.current = sessionId;
    if (changed) {
      setSubagents([]);
      subagentMissingRef.current.clear();
    }
    if (!sessionId) {
      setSubagentsLoading(false);
      return;
    }
    setSubagentsLoading(true);
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api
        .subagents(sessionId, controller.signal)
        .then((list) => {
          if (seq !== subagentFetchSeq.current || activeSessionRef.current !== sessionId) return;
          setSubagents(list);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          if (seq !== subagentFetchSeq.current || activeSessionRef.current !== sessionId) return;
          setToast({ message: error instanceof Error ? error.message : t`加载子代理失败`, tone: 'error' }, 'chat');
        })
        .finally(() => {
          if (seq === subagentFetchSeq.current && activeSessionRef.current === sessionId) {
            setSubagentsLoading(false);
          }
        });
    }, 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [activeSessionId, subagentVersion, notify]);

  const notificationPreferences = devicePrefs.values.notifications ?? DEFAULT_NOTIFICATIONS;
  const displayPreferences = devicePrefs.values.display ?? DEFAULT_DISPLAY;
  const saveDisplay = useCallback(
    (patch: Partial<DisplayPreferences>) => {
      // Display detail is per device: it stays local and never round-trips to
      // the account, so another client's device keeps its own verbosity.
      persistDisplay({ ...displayPreferences, ...patch });
    },
    [displayPreferences],
  );
  /**
   * Restore points only resolve a draft against a complete project list: a
   * partial scan may simply not have reached the remembered project yet, and
   * treating that as "deleted" would move the draft and overwrite the memory.
   */
  const listReady = !loading && !indexBuilding;
  const listReadyRef = useRef(listReady);
  listReadyRef.current = listReady;
  const restoredDraftTarget = useCallback(
    (raw: string | null): NewChatTarget =>
      listReadyRef.current ? resolveNewChatTarget(projectsSnapshotRef.current, raw) : { path: raw ?? '' },
    [],
  );
  /**
   * Where a fresh conversation should start: the directory the last draft used,
   * not the cwd of whichever conversation is on screen. Browsing a worktree
   * conversation must not drag the next draft into it.
   */
  const newChatProjectPath = useCallback(
    (): NewChatTarget => restoredDraftTarget(loadNewChatProjectPath()),
    [restoredDraftTarget],
  );
  const mergeProject = useCallback((source: { path: string; name: string }) => {
    setMergeSource(source);
  }, []);
  const unmergeProject = useCallback(
    (from: string) => {
      void runPreferenceWrite({
        request: () => api.unmergeProject(from),
        failureMessage: (error) => (error instanceof Error ? error.message : t`取消合并失败`),
      }).then((result) => {
        if (!result.ok) return;
        void refreshList();
        setToast(t`已取消项目合并`);
      });
    },
    [runPreferenceWrite, refreshList, setToast],
  );
  const submitMergeProject = useCallback(
    async (from: string, to: string): Promise<{ ok: boolean; error?: string }> => {
      const result = await runPreferenceWrite({
        request: () => api.mergeProject(from, to),
        refreshSessionsOnFailure: true,
        failureMessage: null,
      });
      if (result.ok) return { ok: true };
      return {
        ok: false,
        error: result.error instanceof Error ? result.error.message : t`合并失败`,
      };
    },
    [runPreferenceWrite],
  );
  const projectVisibility = preferences?.projectVisibility ?? 'manual';
  const saveProjectVisibility = useCallback(
    (value: ProjectVisibility) => {
      void runPreferenceWrite({
        request: () => api.savePreferences({ projectVisibility: value }),
        optimistic: (current) => (current ? { ...current, projectVisibility: value } : current),
        failureMessage: (error) => (error instanceof Error ? error.message : t`保存项目显示设置失败`),
      });
    },
    [runPreferenceWrite],
  );
  const projectOrder = preferences?.projectOrder ?? [];
  const pinnedOrder = preferences?.pinnedOrder ?? [];
  const sessionSortMode = preferences?.sessionSortMode ?? 'updated';
  const projectSessionOrder = preferences?.projectSessionOrder ?? {};
  const sidebarSections = preferences?.sidebarSections ?? [];
  const sidebarBlockOrder = preferences?.sidebarBlockOrder ?? [];
  const sidebarEditSeqRef = useRef(0);
  const sidebarUndoRef = useRef<{ seq: number; command: SidebarCommand } | null>(null);
  /** Toast that carries the current undo action, if any. */
  const sidebarUndoToastRef = useRef<number | null>(null);

  /** Invalidate the pending undo and dismiss its toast, but leave other toasts alone. */
  const clearSidebarUndo = useCallback(() => {
    sidebarUndoRef.current = null;
    const id = sidebarUndoToastRef.current;
    sidebarUndoToastRef.current = null;
    if (id !== null && toastIdRef.current === id) setToast(null);
  }, [setToast]);

  /**
   * One write path for sidebar order and sections. The optimistic update only
   * touches local state; the command response is the authoritative snapshot,
   * and a newer external snapshot can never be rolled back by an older one.
   */
  const runSidebarCommand = useCallback(
    async (
      command: SidebarCommand,
      optimistic?: (current: AccountPreferences | null) => AccountPreferences | null,
    ): Promise<{ ok: boolean; seq: number; preferenceTicket: number }> => {
      sidebarEditSeqRef.current += 1;
      const seq = sidebarEditSeqRef.current;
      clearSidebarUndo();
      const result = await runPreferenceWrite({
        request: () => api.sidebarCommand(command),
        ...(optimistic ? { optimistic } : {}),
        refreshSessionsOnFailure: true,
        failureMessage: (error) => (error instanceof Error ? error.message : t`保存侧栏设置失败`),
      });
      return { ok: result.ok, seq, preferenceTicket: result.seq };
    },
    [clearSidebarUndo, runPreferenceWrite],
  );

  const saveProjectOrder = useCallback(
    (order: string[]) => {
      sidebarEditSeqRef.current += 1;
      clearSidebarUndo();
      // The sidebar only renders visible projects. Writing its list verbatim
      // would drop the rank of a merged-away source, so merge the visible
      // order into the saved slots instead.
      const saved = mergeProjectOrder(preferences?.projectOrder ?? [], order);
      void runPreferenceWrite({
        request: () => api.savePreferences({ projectOrder: saved }),
        optimistic: (current) => (current ? { ...current, projectOrder: saved } : current),
        failureMessage: (error) => (error instanceof Error ? error.message : t`保存项目排序失败`),
      });
    },
    [clearSidebarUndo, preferences, runPreferenceWrite],
  );

  const reorderProjectSessions = useCallback(
    async (path: string, order: string[], options: { undo?: boolean } = {}) => {
      const current = preferences;
      const previousMode: SessionSortMode = current?.sessionSortMode ?? 'updated';
      const map = current?.projectSessionOrder;
      const hadKey = map ? Object.hasOwn(map, path) : false;
      const previousOrder = map?.[path] ?? null;
      const { ok, seq } = await runSidebarCommand(
        { type: 'reorder-project-sessions', projectPath: path, order },
        (value) =>
          value
            ? {
                ...value,
                sessionSortMode: 'manual',
                projectSessionOrder: {
                  ...value.projectSessionOrder,
                  [path]: mergeProjectOrder(value.projectSessionOrder?.[path] ?? [], order),
                },
              }
            : value,
      );
      // A newer edit (or an undo) owns the toast now; a stale response must
      // not replace a valid undo with a dead one.
      if (!ok || previousMode !== 'updated' || seq !== sidebarEditSeqRef.current) return;
      // A cross-container drag also moved membership; the sort undo could not
      // restore that, so report the mode switch without offering a misleading
      // one-command undo.
      if (options.undo === false) {
        sidebarUndoToastRef.current = setToast({ message: t`已切换为手动排序（所有项目）` });
        return;
      }
      sidebarUndoRef.current = {
        seq,
        command: {
          type: 'restore-project-sort',
          projectPath: path,
          mode: previousMode,
          order: hadKey ? previousOrder : null,
        },
      };
      sidebarUndoToastRef.current = setToast({
        message: t`已切换为手动排序（所有项目）`,
        actions: [
          {
            label: t`撤销`,
            onClick: () => {
              const undo = sidebarUndoRef.current;
              if (!undo || undo.seq !== sidebarEditSeqRef.current) return;
              sidebarUndoRef.current = null;
              void runSidebarCommand(undo.command);
            },
          },
        ],
      });
    },
    [runSidebarCommand, preferences, setToast],
  );

  const saveSessionSortMode = useCallback(
    (mode: SessionSortMode) => {
      void runSidebarCommand({ type: 'set-sort-mode', mode }, (value) =>
        value ? setSessionSortModeOptimistic(value, mode) : value,
      );
    },
    [runSidebarCommand],
  );

  const reorderPinnedOrder = useCallback(
    async (order: string[]) => {
      await runSidebarCommand({ type: 'reorder-pinned', order }, (value) =>
        value ? { ...value, pinnedOrder: mergeProjectOrder(value.pinnedOrder ?? [], order) } : value,
      );
    },
    [runSidebarCommand],
  );

  const reorderSectionSessions = useCallback(
    async (sectionId: string, order: string[]) => {
      await runSidebarCommand({ type: 'reorder-section-sessions', sectionId, order }, (value) =>
        value
          ? {
              ...value,
              sidebarSections: value.sidebarSections?.map((section) =>
                section.id === sectionId
                  ? { ...section, sessionIds: mergeSectionOrder(section.sessionIds, order) }
                  : section,
              ),
            }
          : value,
      );
    },
    [runSidebarCommand],
  );

  const createSidebarSection = useCallback(
    (name: string, session?: SessionSummary) => {
      const trimmed = name.trim();
      const taken = new Set<string>([
        SIDEBAR_BLOCK_PINNED,
        SIDEBAR_BLOCK_PROJECTS,
        ...(preferences?.sidebarSections?.map((section) => section.id) ?? []),
        ...(preferences?.sidebarBlockOrder ?? []),
      ]);
      let id = uid();
      while (taken.has(id)) id = uid();
      const sessionId = session?.id;
      void runSidebarCommand(
        { type: 'create-section', name: trimmed, id, ...(sessionId ? { sessionId } : {}) },
        (value) =>
          value
            ? insertSidebarSectionOptimistic(value, {
                id,
                name: trimmed,
                ...(sessionId ? { sessionId } : {}),
              })
            : value,
      );
    },
    [preferences, runSidebarCommand],
  );

  const renameSidebarSection = useCallback(
    (sectionId: string, name: string) => {
      const trimmed = name.trim();
      void runSidebarCommand({ type: 'rename-section', sectionId, name: trimmed }, (value) =>
        value ? renameSidebarSectionOptimistic(value, sectionId, trimmed) : value,
      );
    },
    [runSidebarCommand],
  );

  const deleteSidebarSection = useCallback(
    (sectionId: string) => {
      void runSidebarCommand({ type: 'delete-section', sectionId }, (value) =>
        value ? deleteSidebarSectionOptimistic(value, sectionId) : value,
      );
    },
    [runSidebarCommand],
  );

  const reorderSidebarBlocks = useCallback(
    (order: string[]) => {
      void runSidebarCommand({ type: 'reorder-blocks', order }, (value) =>
        value ? { ...value, sidebarBlockOrder: order } : value,
      );
    },
    [runSidebarCommand],
  );

  const saveSidebarNav = useCallback(
    (order: string[], hidden: string[]) => {
      void runSidebarCommand({ type: 'set-nav', order, hidden }, (value) =>
        value ? { ...value, sidebarNavOrder: order, sidebarNavHidden: hidden } : value,
      );
    },
    [runSidebarCommand],
  );

  const moveSessionToSection = useCallback(
    async (session: SessionSummary, sectionId: string, order?: string[]) => {
      const result = await runSidebarCommand(
        { type: 'move-session-to-section', sessionId: session.id, sectionId },
        (value) => (value ? moveSessionToSectionOptimistic(value, session.id, sectionId) : value),
      );
      // A drag commits membership first, then the exact drop position. The
      // server merge keeps rows the submitting client did not render.
      if (result.ok && order && result.seq === sidebarEditSeqRef.current) {
        await reorderSectionSessions(sectionId, order);
      }
    },
    [runSidebarCommand, reorderSectionSessions],
  );

  const moveSessionToProject = useCallback(
    async (session: SessionSummary, order?: string[], projectPath?: string) => {
      const result = await runSidebarCommand({ type: 'move-session-to-project', sessionId: session.id }, (value) =>
        value ? removeSessionFromSectionsOptimistic(value, session.id) : value,
      );
      if (result.ok && order && projectPath && result.seq === sidebarEditSeqRef.current) {
        await reorderProjectSessions(projectPath, order, { undo: false });
      }
    },
    [runSidebarCommand, reorderProjectSessions],
  );

  /**
   * A drag into 置顶 changes session state first (`pinnedAt`) and then writes
   * the rank at the drop position. The pin route starts unranked, so the
   * second command only has to place it relative to the rendered pinned rows.
   */
  const moveSessionToPinned = useCallback(
    async (session: SessionSummary, order: string[]) => {
      sidebarEditSeqRef.current += 1;
      clearSidebarUndo();
      const result = await enqueueSessionMutation({
        sessionId: session.id,
        kind: 'pin',
        patch: { pinnedAt: new Date().toISOString() },
        preferences: {},
        request: () => api.pinSession(session.id, true),
      });
      // A failed first step rolls pinnedAt back and refreshes through the
      // queue. A superseded intent belongs to a newer action. If only the rank
      // write fails, the pinned state from step one stays.
      if (!result.ok || result.superseded) return;
      await reorderPinnedOrder(order);
    },
    [clearSidebarUndo, enqueueSessionMutation, reorderPinnedOrder],
  );

  /**
   * Dropping a pinned row onto a section or project leaves 置顶: pin state is
   * independent in the menu, while a drag destination is an explicit place.
   * Clear the pin first so a failed unpin does not half-move the row.
   */
  const unpinForDrag = useCallback(
    async (session: SessionSummary): Promise<boolean> => {
      sidebarEditSeqRef.current += 1;
      clearSidebarUndo();
      const result = await enqueueSessionMutation({
        sessionId: session.id,
        kind: 'pin',
        patch: { pinnedAt: undefined },
        preferences: {},
        request: () => api.pinSession(session.id, false),
      });
      return result.ok && !result.superseded;
    },
    [clearSidebarUndo, enqueueSessionMutation],
  );

  const moveSessionToContainer = useCallback(
    async (session: SessionSummary, target: SidebarSessionTarget, order: string[]) => {
      if (target.kind === 'pinned') {
        await moveSessionToPinned(session, order);
        return;
      }
      if (session.pinnedAt && !(await unpinForDrag(session))) return;
      if (target.kind === 'section') await moveSessionToSection(session, target.id, order);
      else await moveSessionToProject(session, order, target.id);
    },
    [moveSessionToPinned, moveSessionToProject, moveSessionToSection, unpinForDrag],
  );
  const saveNotifications = useCallback(
    (patch: Partial<NotificationPreferences>) => {
      // Whether a machine may interrupt you is per device.
      persistNotifications({ ...notificationPreferences, ...patch });
    },
    [notificationPreferences],
  );

  const saveDefaultSystemPrompt = useCallback(
    (backend: AgentBackend, id: string) => {
      // Account-wide: every device starts new conversations of this runtime the
      // same way. Other backends keep their own key.
      void runPreferenceWrite({
        request: () => api.savePreferences({ defaultSystemPromptIdsPatch: { [backend]: id } }),
        optimistic: (current) =>
          current
            ? {
                ...current,
                defaultSystemPromptIds: { ...current.defaultSystemPromptIds, [backend]: id },
              }
            : current,
        failureMessage: (error) => (error instanceof Error ? error.message : t`保存默认提示词失败`),
      });
    },
    [runPreferenceWrite],
  );

  const saveShortcut = useCallback(
    (patch: ShortcutPatch) => {
      // Optimistic: the key should work on the very next press. Only this id
      // changes, so two clients editing different ids cannot clobber each
      // other; the server merges the patch under its config lock.
      const current = getShortcutOverrides();
      setShortcutOverrides(applyShortcutPatch(current, patch));
      void runPreferenceWrite({
        request: () => api.savePreferences({ shortcutsPatch: patch }),
        optimistic: (value) =>
          value ? { ...value, shortcuts: applyShortcutPatch({ ...(value.shortcuts ?? current) }, patch) } : value,
        onFailure: (_error, fresh) => {
          setShortcutOverrides(fresh ? fresh.shortcuts : preferences?.shortcuts);
        },
        failureMessage: (error) => (error instanceof Error ? error.message : t`保存快捷键失败`),
      });
    },
    [preferences?.shortcuts, runPreferenceWrite],
  );

  // Preferences are the single source: initial load and another device's edit
  // both land here, so every client shares one shortcut table.
  useEffect(() => {
    setShortcutOverrides(preferences?.shortcuts);
  }, [preferences?.shortcuts]);

  // Seeded from the account once, then owned by this device.
  const primaryNumberTarget: NumberShortcutTarget =
    devicePrefs.values.primaryNumberShortcutTarget === 'tabs' ? 'tabs' : 'chats';

  const saveNumberShortcutTarget = useCallback((target: NumberShortcutTarget) => {
    setPrimaryNumberShortcutTarget(target);
  }, []);

  /** Imperative requests the shortcut handlers hand to child panes. */
  const [composerFocusRequest, setComposerFocusRequest] = useState(0);
  // Entering a conversation (or the new-chat page) puts the caret in the
  // composer: those pages have one place to type, so picking a session should
  // be enough to start writing. A field the reader chose — a rename box, the
  // palette, the terminal — keeps its focus, and the caret inside the
  // composer is moved to the end of the new draft. A touch-first device has a
  // software keyboard instead: focusing on entry would cover the page the
  // reader just opened, phones and iPads alike.
  const enteredChatPageRef = useRef<string | null>(null);
  useEffect(() => {
    if (view !== 'chat' || touchFirst || (isMobile && !mobileChatOpen)) {
      enteredChatPageRef.current = null;
      return;
    }
    const page = activeSessionId ?? DRAFT_SESSION_KEY;
    if (enteredChatPageRef.current === page) return;
    enteredChatPageRef.current = page;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      !chatPaneInnerRef.current?.contains(active) &&
      active.closest('input, textarea, select, [contenteditable="true"], .xterm')
    ) {
      return;
    }
    setComposerFocusRequest((value) => value + 1);
  }, [view, activeSessionId, touchFirst, isMobile, mobileChatOpen]);
  const [sidebarRenameRequest, setSidebarRenameRequest] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  // On a phone the palette fills the screen, so it is a pushed page: system
  // back must close it instead of leaving the app. The marker lives in history
  // only while the palette is open; the URL stays the same.
  const searchHistoryRef = useRef<'open' | 'closing' | 'navigating' | null>(null);
  const searchNavRef = useRef<(() => void) | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusRequest, setFindFocusRequest] = useState(0);
  const pendingSearchJumpRef = useRef<{ sessionId: string; itemId: string } | null>(null);
  /** One full load per jump target; the effect re-runs as the window changes. */
  const searchJumpFullRef = useRef<string | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const [rsbTabRequest, setRsbTabRequest] = useState<{ index: number; nonce: number } | null>(null);

  /** A wrap-up `{label}` action fills the composer; sending stays manual. */
  const usePrompt = useCallback(
    (text: string) => {
      // Programmatic fills are still this window's draft: without the dirty flag
      // switching away or reloading would drop the text the user was handed.
      composerDirtyRef.current = true;
      applyComposerText(text);
      setComposerFocusRequest((value) => value + 1);
    },
    [applyComposerText],
  );

  /**
   * The order ⌘1–⌘9 follows: the same top-level blocks the sidebar renders,
   * with each block's rows flattened. Archived conversations are excluded,
   * exactly like the list.
   */
  const { sidebarSessionOrder, sidebarProjectList } = useMemo(() => {
    const sections = buildSidebarSections({
      projects: projects,
      sessions: sessionsRef.current,
      projectOrder,
      pinnedOrder,
      sessionSortMode,
      projectSessionOrder,
      sidebarSections,
    });
    return {
      sidebarSessionOrder: orderSidebarBlocks(sections, sidebarBlockOrder).flatMap((block) => {
        if (block.kind === 'pinned') return block.sessions;
        if (block.kind === 'section') return block.section.sessions;
        return block.projects.flatMap((section) => section.sessions);
      }),
      sidebarProjectList: sections.projects.map((section) => section.project),
    };
  }, [
    projects,
    structureVersion,
    projectOrder,
    pinnedOrder,
    sessionSortMode,
    projectSessionOrder,
    sidebarSections,
    sidebarBlockOrder,
  ]);

  // The mode is window view state, but the app-level shortcut and the number
  // slots need it too, so App owns it and the Sidebar renders it.
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(loadSidebarMode);
  const toggleSidebarMode = useCallback(() => {
    setSidebarMode((current) => {
      const next: SidebarMode = current === 'activity' ? 'projects' : 'activity';
      saveSidebarMode(next);
      return next;
    });
  }, []);
  const [relocateReveal, setRelocateReveal] = useState<{
    sessionId: string;
    projectPath: string;
    nonce: number;
  } | null>(null);
  const relocateRevealSeqRef = useRef(0);

  const activeSessionEntity = useSessionEntity(activeSessionId);
  const sessionSummary = useMemo(() => {
    if (!activeSessionId) return null;
    if (activeSessionEntity) return activeSessionEntity;
    if (sessionDetailRef.current?.summary.id === activeSessionId) return sessionDetailRef.current.summary;
    return null;
  }, [activeSessionId, activeSessionEntity, sessionDetail]);
  sessionTitleRef.current = sessionSummary?.title ?? '';

  /**
   * Whose capabilities the pickers should read: an open conversation keeps the
   * runtime it was created with, a draft uses the one it will start on. Until a
   * just-promoted session's summary lands, the draft's pick is still its own.
   */
  const capabilitiesBackend: AgentBackend = capabilitiesBackendFor(sessionSummary, draftBackend);
  const goalBackendsRef = useRef(backends);
  goalBackendsRef.current = backends;
  detailGoalRef.current = {
    stamp: (sessionId) => ({
      connection: goalStateRef.current.helloSeq,
      epoch: goalStateRef.current.goalEpoch[sessionId] ?? 0,
    }),
    commit: (sessionId, nextGoal, stamp, backend) => {
      // The session's own runtime, read from its detail summary, decides at
      // commit time. A cold start may not have `/api/backends` yet, and the
      // draft's runtime is not this session's; a native detail must never
      // write `summary.goal` or bump the epoch a goal-restore is waiting on.
      if (!goalFromTranscript(goalBackendsRef.current, backend)) return;
      dispatch({
        type: 'detail-goal',
        sessionId,
        goal: nextGoal,
        connection: stamp.connection,
        epoch: stamp.epoch,
        transcript: true,
      });
    },
  };

  const draftRun = draftRunId ? (runsState.runs[draftRunId] ?? null) : null;
  const viewRun = activeSessionId ? runForSession(runsState, activeSessionId) : draftRun;
  const focusSessionId = activeSessionId ?? viewRun?.sessionId ?? null;
  const cwd = activeProjectPath ?? sessionDetail?.summary.projectPath ?? null;
  const detail = activeSessionId ? sessionDetail : null;
  // A deep link briefly fills `activeProjectPath` with the default project
  // before the session summary arrives; the session's own root is stable and
  // authoritative once loaded, so images do not reload across that switch.
  const imageCwd = activeSessionId && detail?.summary.id === activeSessionId ? detail.summary.projectPath : cwd;
  const detailRows = transcriptStructure?.rows ?? EMPTY_ROWS;
  /**
   * A live edit-and-resend run owns the tail of the conversation: the old
   * branch after the edited row is hidden until the transcript follows the new
   * branch. `editAnchor` is set for as long as that run (or a later run in the
   * same session) is known to this window.
   */
  const editAnchor = useMemo(() => editAnchorForSession(runsState, activeSessionId), [runsState, activeSessionId]);
  // A new-conversation send stays in the conversation view while it is only a
  // local run: its boundary still comes from the server, so the transcript has
  // no session id yet. Read the same run structure hook the live session view
  // reads and adapt it to the shared row shape instead of adding a second path.
  const optimisticDraft = !activeSessionId && draftRunId !== null && draftRef.current?.runId === draftRunId;
  // `hello` drops local runs once the reconnect snapshot has no draft run.
  // Keep the sent user bubble visible from the ownership record alone: it is
  // a view fallback for that gap, not another state store.
  const fallbackDraft =
    optimisticDraft && !draftRun && draftRef.current?.runId === draftRunId ? draftRef.current : null;
  const fallbackDraftItem: Item | null =
    fallbackDraft && (fallbackDraft.sentText || fallbackDraft.sentImages.length > 0)
      ? {
          kind: 'user',
          id: fallbackDraft.itemId ?? `${fallbackDraft.runId}:draft`,
          text: fallbackDraft.sentText,
          timestamp: new Date(fallbackDraft.sentAt).toISOString(),
          ...(fallbackDraft.sentImages.length > 0 ? { images: [...fallbackDraft.sentImages] } : {}),
          local: true,
        }
      : null;
  const unconfirmedDraft =
    optimisticDraft && draftUnconfirmed && draftUnconfirmed.runId === draftRunId ? draftUnconfirmed : null;
  const unconfirmedCandidates = unconfirmedDraft
    ? draftEvidenceCandidates(sessions, draftRef.current!).candidates
    : EMPTY_SESSIONS;
  const draftStructure = useRunStructure(optimisticDraft ? draftRunId : null);
  const draftLiveRows = useMemo<readonly LiveRowRef[]>(
    () =>
      optimisticDraft && draftRunId && draftStructure
        ? draftStructure.rows.map((desc) => ({ runId: draftRunId, desc }))
        : EMPTY_LIVE_ROWS,
    [optimisticDraft, draftRunId, draftStructure],
  );
  const sessionRunLiveRows = useSessionLiveRows(optimisticDraft ? null : activeSessionId, viewRun?.runId ?? null, null);
  const sessionAnchorLiveRows = useSessionLiveRows(
    optimisticDraft ? null : activeSessionId,
    viewRun?.runId ?? null,
    editAnchor,
  );
  const runLiveRows = optimisticDraft ? draftLiveRows : sessionRunLiveRows;
  const anchorLiveRows = optimisticDraft ? draftLiveRows : sessionAnchorLiveRows;
  const baseRows = useMemo(
    () => (editAnchor ? trimDescFromEdit(detailRows, editAnchor.editFrom, editAnchor.editFromAt) : detailRows),
    [detailRows, editAnchor],
  );
  const editTrimmed = editAnchor !== null && baseRows.length !== detailRows.length;
  const liveRows = editAnchor && editTrimmed ? anchorLiveRows : runLiveRows;
  // Which session the transcript on screen belongs to. `activeSessionRef` moves
  // as soon as the reader picks a conversation; the scroller keeps the old
  // rows until the new detail lands.
  detailIdRef.current = detail?.summary.id ?? null;
  // A run that ended while its session was in the background never reached the
  // turn_end fold. Once its transcript is open, fold the client-only notices
  // and release it, so the server dropping its snapshot cannot erase them.
  useEffect(() => {
    if (!sessionDetailRef.current || sessionDetailRef.current.summary.id !== activeSessionId) return;
    const transcript = new Set((transcriptStructureRef.current?.rows ?? []).map((row) => row.id));
    for (const runId of runsState.order) {
      const runMeta = runsState.runs[runId];
      if (!runMeta || runMeta.sessionId !== activeSessionId || !runMeta.ended || runMeta.error) continue;
      const run = clientStores.runs.getRun(runId);
      if (!run) continue;
      if (!run.items.some((item) => isLocalRow(item))) continue;
      const last = lastServerRow(run.items, run.currentTurnId);
      if (!last || !transcript.has(last.id)) continue;
      keepRunNotices(activeSessionId, run.items);
      dispatch({ type: 'drop-run', runId });
    }
  }, [activeSessionId, detail, runsState, keepRunNotices, clientStores, dispatch]);
  // The run knows what the CLI reported live; the transcript knows what an
  // earlier read (or another app) recorded. Keep both: a finished task must
  // survive `turn_end`, and a stale terminal row must not hide a resumed run.
  const sessionTasks = useMemo(
    () => mergeTasks(viewRun?.tasks, sessionDetailRef.current?.tasks),
    [viewRun?.tasks, detail?.tasks],
  );
  // Live, session-owned work; the title bar's count and the phone badge share
  // this one derivation.
  const runningTasks = useMemo(() => runningBackgroundCount(sessionTasks, subagents), [sessionTasks, subagents]);
  // The detail read says tasks came from a previous process because the
  // runtime could not be asked. A live run in this window is fresher than that
  // read, so its presence already clears the warning.
  const tasksStale = detail?.tasksStale === true && !(viewRun && !viewRun.ended);
  // An external session has no `subagent_event` stream: the task snapshot is
  // the first thing that says a new agent exists. Pull the list once per id
  // the list does not know yet.
  const missingAgents = useMemo(() => {
    const known = new Set(subagents.map((agent) => agent.agentId));
    return sessionTasks
      .filter(
        (task) =>
          task.taskType === 'local_agent' && task.status === 'running' && !task.ambient && !known.has(task.taskId),
      )
      .map((task) => task.taskId);
  }, [sessionTasks, subagents]);
  useEffect(() => {
    const fresh = missingAgents.filter((id) => !subagentMissingRef.current.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) subagentMissingRef.current.add(id);
    const timer = window.setTimeout(() => {
      if (isPageHidden()) return;
      setSubagentVersion((value) => value + 1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [missingAgents]);

  const goal: GoalState | null = goalForSession(runsState, focusSessionId);
  useEffect(() => {
    setGoalEditing((current) => applyGoalEditEvent(current, { type: 'session-change' }).editing);
  }, [activeSessionId]);
  useEffect(() => {
    if (!goal?.active) setGoalEditing((current) => applyGoalEditEvent(current, { type: 'goal-inactive' }).editing);
  }, [goal?.active]);

  // Between promotion and the first transcript read there is no summary yet.
  // Show what the user just wrote instead of a generic "会话" header. A
  // goal-first session has no chat message, so its objective is the title.
  const provisionalTitle = useMemo(() => {
    if ((!activeSessionId && !optimisticDraft) || sessionSummary?.title) return null;
    // A native goal command is an optimistic bubble with no transcript row;
    // titling the session `/goal …` would survive only until the reload.
    const first = runLiveRows.find(
      (ref) =>
        ref.desc.kind === 'user' &&
        (ref.desc.text ?? '').trim() &&
        !isNativeGoalCommand(backends, capabilitiesBackend, ref.desc.text ?? ''),
    );
    if (first?.desc.text) return summarizeDraftTitle(first.desc.text) || null;
    if (goal?.condition) return summarizeDraftTitle(goal.condition) || null;
    for (const ref of runLiveRows) {
      const text = (ref.desc.text ?? '').trim();
      if (
        ref.desc.kind !== 'user' ||
        !text ||
        !isNativeGoalCommand(backends, capabilitiesBackend, text) ||
        isNativeGoalControlCommand(backends, capabilitiesBackend, text)
      ) {
        continue;
      }
      const condition = /^\s*\/goal(?:\s+([\s\S]*))?$/i.exec(text)?.[1]?.trim() ?? '';
      if (!condition) continue;
      const title = summarizeDraftTitle(condition);
      if (title) return title;
    }
    return null;
  }, [
    activeSessionId,
    optimisticDraft,
    sessionSummary?.title,
    runLiveRows,
    goal?.condition,
    backends,
    capabilitiesBackend,
  ]);

  // Every handler promotes synchronously when its frame carries a session id;
  // this only covers a store update that arrived without a handler observing
  // it (for example a resync snapshot replayed after warm-up).
  useEffect(() => {
    const draft = draftRef.current;
    if (activeSessionId || !draft || draft.runId !== draftRunId) return;
    const sessionId = draftRun?.sessionId;
    if (!sessionId) return;
    promoteDraftSession(draft.runId, sessionId, draft.cwd, 'effect');
  }, [activeSessionId, draftRunId, draftRun?.sessionId, promoteDraftSession]);

  // Claude Code stores the permission mode on the session, so switching
  // conversations must show that conversation's mode rather than the one just
  // picked elsewhere. The live run and the transcript decide; a pick made here
  // only stands until either of them records something newer. A fresh chat has
  // no transcript yet, so it starts from the mode last picked in the UI (kept
  // in server preferences), or `auto` when nothing was ever picked. `auto` is
  // the CLI's built-in starting mode; the server normalizes it to `default`
  // when settings disable auto.
  useLayoutEffect(() => {
    // The server remembers the last pick; a session that recorded no mode of
    // its own resolves to it, exactly as the CLI falls back to the settings.
    const lastPicked = resolveLastPicked(preferences);
    if (!activeSessionId) {
      // Until preferences arrive a fresh chat still falls back to `auto` rather
      // than inheriting the mode of the conversation we just left. A runtime
      // that does not run `auto` starts from the nearest mode it accepts.
      const permissionMode = resolvePermissionMode(backends, draftBackend, lastPicked);
      const key = `draft:${activeProjectPath ?? ''}|${lastPicked}|${draftBackend}|${permissionMode}`;
      if (modeSyncRef.current === key) return;
      modeSyncRef.current = key;
      setChatMode('normal');
      setPermissionMode(permissionMode);
      return;
    }
    const summary =
      (sessionDetailRef.current?.summary.id === activeSessionId ? sessionDetailRef.current.summary : null) ??
      findSession(activeSessionId) ??
      null;
    const live = activeRunForSession(runsState, activeSessionId);
    const recorded =
      live?.permissionMode ??
      summary?.permissionMode ??
      runForSession(runsState, activeSessionId)?.permissionMode ??
      null;
    const planBase =
      live?.planBaseMode ?? summary?.planBaseMode ?? runForSession(runsState, activeSessionId)?.planBaseMode ?? null;
    const backend = capabilitiesBackend;
    const pick = localModesRef.current[activeSessionId];
    const picked = pick && pick.recorded === recorded ? pick.modes : null;
    // A mode recorded by another runtime (a stale merged record) is not a pick
    // this runtime can run; the composer must not show a value the server
    // rejects.
    const next: ConversationModes = picked ?? modesFromRecorded(recorded, planBase, lastPicked);
    const permissionMode = resolvePermissionMode(backends, backend, next.permissionMode);
    const key = `${activeSessionId}|${recorded ?? `fallback:${lastPicked}`}|${planBase ?? ''}|${backend}|${permissionMode}`;
    if (modeSyncRef.current === key) return;
    modeSyncRef.current = key;
    modeSourceRef.current = { sessionId: activeSessionId, recorded };
    if (!picked && pick) {
      // The server or a run from another client moved on; it wins.
      delete localModesRef.current[activeSessionId];
    }
    setChatMode(next.chatMode);
    setPermissionMode(permissionMode);
  }, [
    activeSessionId,
    activeProjectPath,
    preferences,
    structureVersion,
    sessionDetail,
    runsState,
    backends,
    draftBackend,
    capabilitiesBackend,
  ]);

  const hasLiveContext = focusSessionId !== null && Object.hasOwn(runsState.contexts, focusSessionId);
  const context = focusSessionId
    ? hasLiveContext
      ? runsState.contexts[focusSessionId]
      : (detail?.summary.context ?? null)
    : null;

  // The fetch for the previous runtime may still be on screen for one paint
  // after the session changes; its rows must never stand in for another's.
  const currentCapabilities =
    capabilities && backendOf(capabilities.backend) === capabilitiesBackend ? capabilities : null;

  const models = useMemo(() => {
    if (!cwd) return [];
    // A model belongs to the runtime that listed it; the same directory has
    // one cached list per backend and none may stand in for another.
    const live = runsState.models[capabilityKey(capabilitiesBackend, cwd)];
    if (live && live.length > 0) return live;
    return currentCapabilities?.models ?? live ?? [];
  }, [cwd, runsState.models, currentCapabilities, capabilitiesBackend]);

  const commands = useMemo(() => {
    if (!cwd) return [];
    const live = runsState.commands[capabilityKey(capabilitiesBackend, cwd)];
    if (live && live.length > 0) return live;
    return currentCapabilities?.commands ?? live ?? [];
  }, [cwd, runsState.commands, currentCapabilities, capabilitiesBackend]);

  // Skills arrive with the capability projection (the runtime handshake for
  // Claude, the service inventory for Codex); the palette merges them with
  // commands and the command registry without owning a second list.
  const skills = useMemo(() => currentCapabilities?.skills ?? [], [currentCapabilities]);

  // The token renderer reads the full catalog: a sent `/clear` or `/model` is
  // still a command even though the palette keeps those rows hidden.
  const commandEntries = useMemo(() => commandCatalog(commands, skills), [commands, skills]);

  // Account memory is per runtime and holds the intent of the last created
  // conversation. A value the runtime no longer offers is not sent: the model
  // falls back to the account default, the effort to the model's declared
  // default, then to no explicit choice.
  const remembered = resolveDraftSelection(preferences, capabilitiesBackend, models);
  const rememberedModel = remembered.model;
  const rememberedEffort = remembered.effort;
  const rememberedFastMode = remembered.fastMode ?? null;
  const rememberedUltracode = remembered.ultracode ?? null;
  const selectedModel = activeSessionId
    ? Object.hasOwn(sessionModelOverrides, activeSessionId)
      ? sessionModelOverrides[activeSessionId]
      : sessionSummary
        ? (sessionSummary.preferredModel ?? null)
        : draftModel !== undefined
          ? draftModel
          : rememberedModel
    : draftModel !== undefined
      ? draftModel
      : rememberedModel;
  const effectiveModel = viewRun?.model ?? sessionSummary?.model ?? null;
  const selectedEffort = activeSessionId
    ? Object.hasOwn(sessionEffortOverrides, activeSessionId)
      ? sessionEffortOverrides[activeSessionId].value
      : sessionSummary
        ? (sessionSummary.preferredEffort ?? null)
        : draftEffort !== undefined
          ? draftEffort
          : rememberedEffort
    : draftEffort !== undefined
      ? draftEffort
      : rememberedEffort;
  const selectedFastMode = activeSessionId
    ? Object.hasOwn(sessionFastModeOverrides, activeSessionId)
      ? sessionFastModeOverrides[activeSessionId].value
      : sessionSummary
        ? (sessionSummary.preferredFastMode ?? null)
        : draftFastMode !== undefined
          ? draftFastMode
          : rememberedFastMode
    : draftFastMode !== undefined
      ? draftFastMode
      : rememberedFastMode;
  const selectedUltracode = activeSessionId
    ? Object.hasOwn(sessionUltracodeOverrides, activeSessionId)
      ? sessionUltracodeOverrides[activeSessionId].value
      : sessionSummary
        ? (sessionSummary.preferredUltracode ?? null)
        : draftUltracode !== undefined
          ? draftUltracode
          : rememberedUltracode
    : draftUltracode !== undefined
      ? draftUltracode
      : rememberedUltracode;
  const observedFastMode = viewRun?.fastMode ?? sessionSummary?.fastMode;
  const observedUltracode = viewRun?.ultracode ?? sessionSummary?.ultracode;

  const refreshSystemPrompts = useCallback(async () => {
    const seq = ++systemPromptsSeqRef.current;
    systemPromptsFetchStateRef.current = 'pending';
    try {
      const next = await api.systemPrompts();
      if (seq === systemPromptsSeqRef.current) {
        systemPromptsFetchStateRef.current = 'done';
        setSystemPrompts(next);
      }
    } catch (error) {
      if (seq === systemPromptsSeqRef.current) {
        systemPromptsFetchStateRef.current = 'idle';
        setToast({ message: error instanceof Error ? error.message : String(error), tone: 'error' });
      }
    }
  }, [setToast]);

  useEffect(() => {
    if (isPageHidden()) {
      hiddenHelloFetchRef.current = true;
      return;
    }
    void refreshSystemPrompts();
  }, [refreshSystemPrompts]);

  // The configured default for one runtime. A user default that is not in the
  // library means the store is corrupt (deletion of the default is refused),
  // so that runtime's builtin is the only safe fallback.
  const defaultSystemPromptFor = useCallback(
    (backend: AgentBackend): string => {
      const configured = preferences?.defaultSystemPromptIds?.[backend];
      if (!configured) return builtinPromptId(backends, backend);
      if (builtinPromptChoices(backends, backend).some((choice) => choice.id === configured)) return configured;
      return systemPrompts?.prompts.some((prompt) => prompt.id === configured)
        ? configured
        : builtinPromptId(backends, backend);
    },
    [backends, preferences, systemPrompts],
  );

  // Only an explicit pick is stored; otherwise the draft follows the account
  // default live. A settings change therefore reaches the current draft
  // without a reload, and a send without a pick lets the server resolve the
  // default when the run starts.
  //
  // The pick must also belong to the runtime this draft starts on: the server
  // validates `(id, backend)`, so Claude's `claude_code` sent to Codex (or
  // Codex's `runtime_default` sent to Claude Code) fails the run. Custom
  // prompts are text and stay valid; an inapplicable builtin is simply not
  // sent.
  const draftPromptPick =
    draftSystemPromptPick && promptAppliesToBackend(draftSystemPromptPick, draftBackend, backends)
      ? draftSystemPromptPick
      : undefined;
  const defaultDraftSystemPromptId =
    preferences && systemPrompts && backends ? defaultSystemPromptFor(draftBackend) : undefined;
  const draftSystemPromptId = draftPromptPick ?? defaultDraftSystemPromptId;

  // A corrupted library cannot offer the configured user prompt, so the
  // configured default falls back to Claude Code's preset. Say so once; this
  // is about the default, not an explicit pick this draft may have.
  const corruptPromptWarningShownRef = useRef(false);
  useEffect(() => {
    if (corruptPromptWarningShownRef.current) return;
    if (activeSessionId || !preferences || !systemPrompts) return;
    const configured = preferences.defaultSystemPromptIds?.['claude-code'];
    if (configured && !isBuiltinPromptId(backends, configured) && systemPrompts.corrupt) {
      corruptPromptWarningShownRef.current = true;
      setToast({ message: t`提示词库已损坏，新会话已改用内置默认提示词`, tone: 'error' }, 'chat');
    }
  }, [activeSessionId, backends, preferences, systemPrompts, setToast]);

  const selectedSystemPrompt: SessionPromptSummary | undefined = activeSessionId
    ? sessionSummary?.systemPrompt
    : draftSystemPromptId
      ? (systemPrompts?.prompts.find((item) => item.id === draftSystemPromptId) ?? {
          id: draftSystemPromptId,
          kind: 'preset',
        })
      : undefined;
  // A created conversation may predate prompt bindings, or be an external
  // session Hermit never bound. The row still tells what is in effect: with no
  // binding, later turns run on the runtime's own default.
  const promptUnrecorded = Boolean(activeSessionId && sessionSummary && !sessionSummary.systemPrompt);
  // A created conversation keeps the runtime it was started on. A draft uses
  // the runtime it will start on, including while a promoted session's summary
  // has not arrived yet.
  const composerBackend: AgentBackend = capabilitiesBackend;
  const canGoal = supportsFeature(backends, composerBackend, 'goal');

  // A draft's explicit pick must stay valid for its runtime. Switching the
  // draft backend, restoring a persisted pick, or another window's library
  // edit can all leave a pick the server would reject; clear it instead of
  // failing the first run. Builtins are checked against the backend first —
  // this used to return early for them, which let a Codex pick survive into a
  // Claude Code draft (and the reverse) across reloads.
  useEffect(() => {
    if (activeSessionId || draftSystemPromptPick === undefined) return;
    // Builtins are judged by the runtime's declaration; before `/api/backends`
    // answers there is nothing to judge against, and clearing here would throw
    // away a valid restored pick. The effect reruns when the list arrives.
    if (!backends) return;
    if (!promptAppliesToBackend(draftSystemPromptPick, draftBackend, backends)) {
      setDraftSystemPromptPick(undefined);
      return;
    }
    if (!systemPrompts) return;
    if (isBuiltinPromptId(backends, draftSystemPromptPick)) return;
    if (systemPrompts.prompts.some((prompt) => prompt.id === draftSystemPromptPick)) return;
    setDraftSystemPromptPick(undefined);
    if (!systemPrompts.corrupt) setToast(t`原提示词已被删除，已改用默认提示词`, 'chat');
  }, [activeSessionId, backends, draftBackend, draftSystemPromptPick, systemPrompts, setToast]);

  // Drop the optimistic pick once the session summary echoes it, so another
  // window's later change is not pinned by this one.
  useEffect(() => {
    if (!activeSessionId) return;
    const override = sessionEffortOverrides[activeSessionId];
    if (!override || override.pending) return;
    if ((sessionSummary?.preferredEffort ?? null) !== override.value) return;
    setSessionEffortOverrides((current) => {
      if (current[activeSessionId]?.value !== override.value) return current;
      const next = { ...current };
      delete next[activeSessionId];
      return next;
    });
  }, [activeSessionId, sessionEffortOverrides, sessionSummary?.preferredEffort]);

  useEffect(() => {
    if (!activeSessionId) return;
    const override = sessionFastModeOverrides[activeSessionId];
    if (!override || override.pending) return;
    if ((sessionSummary?.preferredFastMode ?? null) !== override.value) return;
    setSessionFastModeOverrides((current) => {
      if (current[activeSessionId]?.value !== override.value) return current;
      const next = { ...current };
      delete next[activeSessionId];
      return next;
    });
  }, [activeSessionId, sessionFastModeOverrides, sessionSummary?.preferredFastMode]);

  useEffect(() => {
    if (!activeSessionId) return;
    const override = sessionUltracodeOverrides[activeSessionId];
    if (!override || override.pending) return;
    if ((sessionSummary?.preferredUltracode ?? null) !== override.value) return;
    setSessionUltracodeOverrides((current) => {
      if (current[activeSessionId]?.value !== override.value) return current;
      const next = { ...current };
      delete next[activeSessionId];
      return next;
    });
  }, [activeSessionId, sessionUltracodeOverrides, sessionSummary?.preferredUltracode]);

  // Descriptor-level merge: a native goal condition has no transcript row, but
  // it is still the prompt that opened the run's turn: the merge leads that
  // turn with it instead of appending it below the output it started. Only the
  // run's first prompt qualifies; a condition steered into a running turn is a
  // mid-turn change and stays where it was sent.
  const mergedRows = useMemo(() => {
    const leadUserIds = (live: typeof liveRows) => {
      const opening = live[0]?.desc;
      if (opening?.kind !== 'user') return undefined;
      if (goalControlFor(backends, capabilitiesBackend) !== 'native') return undefined;
      const text = opening.text ?? '';
      return isNativeGoalCommand(backends, capabilitiesBackend, text) &&
        !isNativeGoalControlCommand(backends, capabilitiesBackend, text)
        ? new Set([opening.id])
        : undefined;
    };
    if (!editAnchor) {
      return mergeViewRows(detailRows, liveRows, {
        leadUserIds: leadUserIds(liveRows),
        currentTurnId: viewRun?.currentTurnId,
      });
    }
    // Same text, different row: during an anchor only the id distinguishes
    // the replacement prompt from the one it replaced.
    return mergeViewRows(baseRows, liveRows, {
      userDedupe: 'id',
      leadUserIds: leadUserIds(liveRows),
      currentTurnId: viewRun?.currentTurnId,
    });
  }, [detailRows, baseRows, liveRows, editAnchor, backends, capabilitiesBackend, viewRun?.currentTurnId]);

  // A native goal *control* (`resume`/`clear`) is a runtime mutation with no
  // transcript row and no message of its own, so it stays out of the live
  // view. A condition is the prompt that started the goal: hide only its
  // session title, never the bubble the run echoes.
  const rows = useMemo(() => {
    if (goalControlFor(backends, capabilitiesBackend) !== 'native') return mergedRows;
    return mergedRows.filter(
      (row) =>
        !(row.desc.kind === 'user' && isNativeGoalControlCommand(backends, capabilitiesBackend, row.desc.text ?? '')),
    );
  }, [mergedRows, backends, capabilitiesBackend]);
  // Live rows are visible content even before the transcript window lands;
  // tell the open state so a failed detail refresh does not cover them.
  const hasLiveRows = useMemo(() => {
    // An ended run's rows linger as a tail until the transcript catches up;
    // they are no longer an active live open for failure-degradation purposes.
    if (!viewRun || viewRun.ended) return false;
    const native = goalControlFor(backends, capabilitiesBackend) === 'native';
    return liveRows.some((ref) => {
      const desc = ref.desc;
      if (desc.kind === 'internal') return false;
      if (
        native &&
        desc.kind === 'user' &&
        isNativeGoalControlCommand(backends, capabilitiesBackend, desc.text ?? '')
      ) {
        return false;
      }
      return true;
    });
  }, [viewRun, liveRows, backends, capabilitiesBackend]);
  useEffect(() => {
    markLiveContent(activeSessionId, hasLiveRows);
  }, [activeSessionId, hasLiveRows, markLiveContent]);

  const evaluateOlderRef = useRef<(gesture?: boolean) => void>(() => {});
  const evaluateForwardRef = useRef<() => void>(() => {});

  /** Start one page request if the episode and transcript allow it. */
  const beginOlderFetch = useCallback(
    (sessionId: string, source: OlderPageSource, explicit = false): boolean => {
      const view = sessionDetailRef.current;
      if (!view || view.summary.id !== sessionId || !view.hasMoreBefore) return false;
      const before = olderPrefetchRef.current;
      if (before.sessionId !== sessionId || before.requesting) return false;
      dispatchOlderPrefetch({ type: 'start', sessionId, orderKey: olderOrderKeyNow() });
      if (!olderPrefetchRef.current.requesting) return false;
      const seq = ++olderRequestSeqRef.current;
      const settle = (result: { ok: boolean; added: number; empty: boolean; hasMoreBefore: boolean }) => {
        if (seq !== olderRequestSeqRef.current) return;
        dispatchOlderPrefetch({
          type: 'result',
          sessionId,
          ok: result.ok,
          added: result.added,
          empty: result.empty,
          hasMoreBefore: result.hasMoreBefore,
        });
      };
      void loadOlder(source, explicit).then(settle, () =>
        settle({ ok: false, added: 0, empty: false, hasMoreBefore: true }),
      );
      return true;
    },
    [dispatchOlderPrefetch, loadOlder, olderOrderKeyNow],
  );

  /**
   * The one automatic evaluator. Short windows pinned to the newest row fill
   * until content is scrollable or the tail runs out; longer windows fetch one
   * page ahead once the reader comes within a screen and a half of the loaded
   * top. An episode only starts on confirmed content, and programmatic scrolls
   * never clear a stopped episode.
   */
  const evaluateOlder = useCallback(
    (gesture = false) => {
      const id = activeSessionId;
      if (!id || !transcriptVisible) return;
      const element = scrollRef.current;
      const view = sessionDetailRef.current;
      if (!element || !view || view.summary.id !== id) return;
      if (loading || loadingDetail || loadingOlder || pendingOlder) return;
      if (restoreRef.current || restoreLoading || pendingBottomRef.current) return;
      if (restorePrompt?.sessionId === id) return;
      if (openState.sessionId !== id || openState.phase !== 'paintable' || openState.unconfirmed === true) return;
      const stick = stickRef.current;
      const short = element.scrollHeight <= element.clientHeight + OLDER_SHORT_PAGE_SLACK_PX;
      const metrics = viewportMetrics(element);
      if (
        !shouldPrefetchOlder({
          state: olderPrefetchRef.current,
          sessionId: id,
          contentReady: true,
          hasMoreBefore: view.hasMoreBefore === true,
          rows: rows.length,
          stick,
          short,
          nearEdge: nearOlderEdge(metrics),
          floor: metrics.floor,
          gesture,
        })
      ) {
        return;
      }
      beginOlderFetch(id, stick && short ? 'auto' : 'reader');
    },
    [
      activeSessionId,
      beginOlderFetch,
      loading,
      loadingDetail,
      loadingOlder,
      openState.phase,
      openState.sessionId,
      openState.unconfirmed,
      pendingOlder,
      restoreLoading,
      restorePrompt,
      rows.length,
      transcriptVisible,
    ],
  );
  evaluateOlderRef.current = evaluateOlder;

  /**
   * The detached window slid at the cap and recorded a local forward boundary.
   * Scrolling down near the loaded end fetches a page around that boundary,
   * appends its newer rows and trims the oldest end symmetrically. The anchor
   * captured before the fetch keeps the visible row still while the top trim
   * changes content above it.
   */
  const evaluateForward = useCallback(() => {
    const id = activeSessionId;
    if (!id || !transcriptVisible || !forwardBoundary) return;
    const element = scrollRef.current;
    const view = sessionDetailRef.current;
    if (!element || !view || view.summary.id !== id) return;
    if (loading || loadingDetail || loadingOlder || pendingOlder || loadingForward) return;
    if (restoreRef.current || restoreLoading || pendingBottomRef.current) return;
    if (restorePrompt?.sessionId === id) return;
    if (openState.sessionId !== id || openState.phase !== 'paintable' || openState.unconfirmed === true) return;
    if (stickRef.current) return;
    const metrics = viewportMetrics(element);
    if (distanceFromBottom(metrics) > metrics.height * OLDER_PREFETCH_SCREENS) return;
    const anchor = captureOlderAnchor(element, 5_000);
    if (anchor) armOlderAnchor(anchor, 5_000);
    void loadForward().then(
      (result) => {
        if (!result.ok || result.added === 0) {
          releaseOlderAnchor();
          return;
        }
        compensateOlderAnchor();
      },
      () => releaseOlderAnchor(),
    );
  }, [
    activeSessionId,
    armOlderAnchor,
    captureOlderAnchor,
    compensateOlderAnchor,
    forwardBoundary,
    loadForward,
    loading,
    loadingDetail,
    loadingForward,
    loadingOlder,
    openState.phase,
    openState.sessionId,
    openState.unconfirmed,
    pendingOlder,
    releaseOlderAnchor,
    restoreLoading,
    restorePrompt,
    transcriptVisible,
  ]);
  evaluateForwardRef.current = evaluateForward;

  /** An upward reader gesture may reopen a budget stop, never a failure. */
  const noteOlderGesture = useCallback(
    (sessionId: string | null = activeSessionRef.current) => {
      // An upward reader gesture takes ownership away from a restore.
      cancelRestoreRef.current('reader');
      if (!sessionId) return;
      dispatchOlderPrefetch({ type: 'gesture', sessionId });
    },
    [dispatchOlderPrefetch],
  );
  const triggerOlderGesture = useCallback(() => {
    noteOlderGesture();
    evaluateOlderRef.current(true);
  }, [noteOlderGesture]);

  /** Manual entry: explicitly reopen the stopped episode once and fetch. */
  const retryOlder = useCallback(() => {
    const id = activeSessionRef.current;
    if (!id) return;
    dispatchOlderPrefetch({ type: 'manual', sessionId: id });
    beginOlderFetch(id, 'reader', true);
  }, [beginOlderFetch, dispatchOlderPrefetch]);

  // A new window (reload, branch switch) and a session switch dispose of the
  // previous episode before any layout callback can evaluate the new window.
  useEffect(() => {
    resetOlderPrefetch();
  }, [activeSessionId, windowEpoch, resetOlderPrefetch]);
  useEffect(() => {
    dispatchOlderPrefetch({
      type: 'sync',
      sessionId: activeSessionId,
      orderKey: olderOrderKeyNow(),
    });
  }, [activeSessionId, detail?.before, dispatchOlderPrefetch, olderOrderKeyNow, rows.length]);
  // Content and layout commits are the automatic trigger; `pendingOlder`
  // keeps a fetched page from starting the next one before it is consumed.
  useEffect(() => {
    evaluateOlder();
  }, [evaluateOlder]);

  const olderSurfaceReady =
    activeSessionId !== null &&
    detail?.summary.id === activeSessionId &&
    openState.sessionId === activeSessionId &&
    openState.phase === 'paintable' &&
    openState.unconfirmed !== true &&
    !restoreLoading &&
    restorePrompt?.sessionId !== activeSessionId;
  const showOlderEntry =
    olderSurfaceReady &&
    detail?.hasMoreBefore === true &&
    olderPrefetch.sessionId === activeSessionId &&
    olderPrefetch.stopReason === 'failure';
  // Lightweight top feedback: a fetch in flight and the manual retry when the
  // server stopped the prefetch. Reaching the start of history is not a state
  // worth announcing.
  const showOlderLoading =
    olderSurfaceReady &&
    detail?.hasMoreBefore === true &&
    (loadingOlder || pendingOlder !== null || loadingForward) &&
    !stickRef.current;

  const questionTools = useMemo(() => viewRowQuestionTools(mergedRows), [mergedRows]);

  // The rows `items` still merges live must not be trimmed: the merge appends
  // what the window lacks, so a cut live row would move to the end of its turn.
  const liveIds = useMemo(() => new Set(liveRows.map((ref) => ref.desc.id)), [liveRows]);
  liveRowIdsRef.current = () => liveIds;

  /**
   * Turn metadata by id. The transcript is authoritative once it has the row;
   * a live run has not been written yet, so the run itself supplies the open
   * turn's start and the streamed duration.
   */
  const turnsById = useMemo(() => {
    const map = new Map<string, TurnInfo>();
    for (const turn of sessionDetailRef.current?.turns ?? []) map.set(turn.id, turn);
    let liveId: string | undefined = viewRun?.currentTurnId;
    if (!liveId) {
      for (let index = runLiveRows.length - 1; index >= 0; index -= 1) {
        const desc = runLiveRows[index]?.desc;
        if (desc?.kind === 'user' && desc.turnId) {
          liveId = desc.turnId;
          break;
        }
      }
    }
    if (viewRun && liveId) {
      const known = map.get(liveId);
      // The turn's own start, never the run's: a message sent after the last
      // turn ended opens a new turn inside the same run. When the server has
      // not named it (older server, a snapshot without it), leave the clock
      // without an origin rather than borrowing the run's start.
      const liveStartedAt = liveTurnStartedAt(viewRun.turnStartedAt);
      map.set(liveId, {
        id: liveId,
        startedAt: known?.startedAt ?? liveStartedAt,
        endedAt: viewRun.ended ? (known?.endedAt ?? serverNowIso()) : (known?.endedAt ?? null),
        ...(known?.durationMs !== undefined ? { durationMs: known.durationMs } : {}),
        // A paused turn has no finished duration: TurnView renders its frozen
        // waiting/cancelled state from the run's banked `turnActiveMs` instead
        // of faking a completed digest here.
        ...(viewRun.ended && viewRun.durationMs !== undefined ? { durationMs: viewRun.durationMs } : {}),
        ...(known?.aborted || ((viewRun.ended || viewRun.paused) && viewRun.aborted) ? { aborted: true } : {}),
        ...(known?.shutdown ? { shutdown: true } : {}),
        ...(known?.changes ? { changes: known.changes } : {}),
        source: known?.source ?? 'span',
      });
    }
    // The state plane's final worked time wins over any content-derived digest.
    const stateTurn = tailObservation?.turnState;
    if (stateTurn && (stateTurn.phase === 'completed' || stateTurn.phase === 'failed')) {
      const known = map.get(stateTurn.turnId);
      if (known) map.set(stateTurn.turnId, { ...known, durationMs: stateTurn.workedMs });
    }
    return map;
  }, [detail, viewRun, runLiveRows, tailObservation]);
  useLayoutEffect(() => {
    // A conversation the reader has already been in returns to where they
    // left it; one opened for the first time starts at its newest row. The
    // position lives in memory (`state/viewState.ts`), so a restart starts
    // every conversation at the bottom again while panel layout survives.
    //
    // On a phone the transcript unmounts behind the list, so re-opening the
    // same conversation must run this again: `activeSessionId` alone does not
    // change, and the new scroller would otherwise start at the top.
    // An anchor from a request that was in flight belongs to the old mount and
    // must not drag the re-opened transcript back to it.
    cancelRestoreRef.current('session');
    releaseOlderAnchor();
    resetOlderPrefetch();
    // A destination belongs to the transcript being replaced.
    cancelDestination();
    restoreRef.current = null;
    restoreTriedRef.current = null;
    restoreLoadingRef.current = false;
    restoreTokenRef.current = 0;
    setRestorePrompt(null);
    setRestoreLoading(false);
    if (isMobile && !mobileChatOpen) return;
    // A queued anchor measurement belongs to the transcript being replaced.
    if (captureFrameRef.current !== null) {
      cancelAnimationFrame(captureFrameRef.current);
      captureFrameRef.current = null;
    }
    viewLookupGenRef.current += 1;
    const lookupGen = viewLookupGenRef.current;
    viewLookupIdRef.current = null;
    const saved = activeSessionId ? readSessionView(activeSessionId) : undefined;
    // Absence means the reader was following the newest row; presence is a
    // real reading position saved only after a gesture left the bottom.
    restoreRef.current = saved ?? null;
    restoreTokenRef.current = saved ? ++restoreSeqRef.current : 0;
    // Memory evicted this conversation's copy: its small persisted anchor is
    // read next. Until it answers, the resize observer must not treat a short
    // transcript as "reader at the bottom" and erase the saved position.
    if (activeSessionId && !saved) {
      viewLookupIdRef.current = activeSessionId;
      void readCachedSessionView(activeSessionId)
        .then((cached) => {
          if (viewLookupIdRef.current === activeSessionId) viewLookupIdRef.current = null;
          if (!cached) return;
          if (viewLookupGenRef.current !== lookupGen || activeSessionRef.current !== activeSessionId) return;
          if (restoreRef.current || !pendingBottomRef.current || !stickRef.current) return;
          const view: SessionView = {
            anchorId: cached.anchorId,
            anchorOffset: cached.anchorOffset,
            ...(cached.innerId !== undefined ? { innerId: cached.innerId } : {}),
            ...(cached.innerOffset !== undefined ? { innerOffset: cached.innerOffset } : {}),
          };
          writeSessionView(activeSessionId, view);
          restoreRef.current = view;
          restoreTokenRef.current = ++restoreSeqRef.current;
          pendingBottomRef.current = false;
          stickRef.current = false;
          setRestoreTick((value) => value + 1);
        })
        .catch(() => {
          if (viewLookupIdRef.current === activeSessionId) viewLookupIdRef.current = null;
        });
    }
    // The previous conversation's new-content count says nothing about this one.
    newSinceRef.current = null;
    setNewContentCount(0);
    if (restoreRef.current) {
      pendingBottomRef.current = false;
      stickRef.current = false;
    } else {
      pendingBottomRef.current = true;
      stickRef.current = true;
    }
    // The previous conversation's position says nothing about this one. The
    // scroller keeps its offset across the switch and the browser may clamp it
    // to this conversation's shorter content: read where the viewport actually
    // is now (after the new rows committed), so that clamp's scroll event is
    // acknowledged instead of being mistaken for reader movement that cancels
    // the restore and overwrites the saved position.
    const element = scrollRef.current;
    const retainedTop = element ? element.scrollTop : 0;
    lastScrollTopRef.current = retainedTop;
    ackTopRef.current = retainedTop;
    rememberedTopRef.current = retainedTop;
    // Switching tabs unmounts the scroller without changing the session, so
    // the remembered row has to be read again when the transcript comes back.
  }, [
    activeSessionId,
    isMobile,
    mobileChatOpen,
    transcriptVisible,
    releaseOlderAnchor,
    resetOlderPrefetch,
    cancelDestination,
  ]);

  const timeline = displayPreferences.timeline;
  // Internal events are transcript bookkeeping, not conversation. They are
  // always delivered (the toggle is instant) and filtered out of the timeline
  // unless the reader asks for them.
  const visibleRows = useMemo(
    () => (displayPreferences.showInternalEvents ? rows : rows.filter((row) => row.desc.kind !== 'internal')),
    [rows, displayPreferences.showInternalEvents],
  );
  // Tail/new-content bookkeeping only reads row identity, kind, turn and
  // message ids; mapping descriptors keeps it independent of item content.
  const contentRows = useMemo(
    () =>
      visibleRows.map((row) => ({
        id: row.desc.id,
        kind: row.desc.kind,
        ...(row.desc.turnId ? { turnId: row.desc.turnId } : {}),
        ...(row.desc.messageId ? { messageId: row.desc.messageId } : {}),
      })),
    [visibleRows],
  );
  itemsRef.current = contentRows;
  // Derive the new-row count from the anchor and the current list. A live row
  // becoming its transcript copy changes ids; an incrementing counter would
  // keep counting from a row that no longer exists. Restored sessions start
  // from the first tail they render.
  useEffect(() => {
    if (stickRef.current) {
      newSinceRef.current = null;
      setNewContentCount(0);
      return;
    }
    if (!newSinceRef.current) newSinceRef.current = tailAnchorOf(contentRows);
    setNewContentCount(countNewContent(contentRows, newSinceRef.current));
  }, [contentRows]);

  const openTurnReview = useCallback(
    (turnId: string, filePath?: string, agentId?: string) => {
      openRight();
      setRsbIntent({
        kind: 'changes',
        nonce: Date.now(),
        turnId,
        ...(filePath ? { filePath } : {}),
        ...(agentId ? { agentId } : {}),
      });
    },
    [openRight],
  );

  const previewTurnDiff = useCallback(
    (turnId: string, filePath: string) => {
      if (!activeSessionId) return Promise.resolve(null);
      return api.turnDiff(activeSessionId, turnId, filePath);
    },
    [activeSessionId],
  );

  const openActivity = useCallback(
    (activity: TurnActivity) => {
      const wasVisible = rightVisible;
      const targetId = activity.agentId ?? activity.task?.taskId ?? null;
      openRight();
      setRsbIntent({
        kind: 'tasks',
        nonce: Date.now(),
        /* A row opens or switches to its own detail; only a second click on
           the same row collapses the panel. */
        toggle: wasVisible && Boolean(targetId),
        ...(activity.kind === 'agent' && activity.agentId
          ? { agentId: activity.agentId }
          : activity.task
            ? { taskId: activity.task.taskId }
            : {}),
      });
    },
    [openRight, rightVisible],
  );

  /** The title bar's background-work trigger and the workbench share one tab. */
  const openTasks = useCallback(() => {
    const wasVisible = rightVisible;
    openRight();
    setRsbIntent({ kind: 'tasks', nonce: Date.now(), toggle: wasVisible });
  }, [openRight, rightVisible]);

  const renderEntries = useMemo(() => groupRowTurns(visibleRows, turnsById), [visibleRows, turnsById]);
  // The running turn is identified by the run's current turn id, not by the
  // last rendered group: a trailing CLI notice or optimistic question without
  // a turn id must not demote the live turn to a completed summary.
  const currentTurnEntryIndex = useMemo(
    () => currentTurnEntryIndexFor(renderEntries, viewRun?.currentTurnId),
    [renderEntries, viewRun?.currentTurnId],
  );

  // The user's next prompt tells a wrap-up card whether its question was
  // answered (and which option was chosen).
  const followUpByEntry = useMemo(() => {
    const map = new Map<number, string>();
    let next: string | null = null;
    for (let index = renderEntries.length - 1; index >= 0; index -= 1) {
      if (next !== null) map.set(index, next);
      const entry = renderEntries[index];
      if (entry?.kind === 'single' && entry.row.desc.kind === 'user') next = entry.row.desc.text ?? '';
    }
    return map;
  }, [renderEntries]);

  // A cancelled turn normally renders its own annotation inside TurnView. A
  // turn stopped before any assistant row has no TurnView (groupRowTurns only
  // opens a turn once process exists), so annotate its last prompt row instead
  // and keep the stop visible.
  const cancelledPromptIds = useMemo(() => {
    const turnEntryIds = new Set(
      renderEntries.flatMap((entry) => (entry.kind === 'turn' && entry.turnId ? [entry.turnId] : [])),
    );
    const lastPrompt = new Map<string, string>();
    for (const row of visibleRows) {
      const desc = row.desc;
      if (desc.kind === 'user' && desc.turnId && turnsById.get(desc.turnId)?.aborted === true) {
        lastPrompt.set(desc.turnId, desc.id);
      }
    }
    const ids = new Set<string>();
    for (const [turnId, itemId] of lastPrompt) {
      if (!turnEntryIds.has(turnId)) ids.add(itemId);
    }
    return ids;
  }, [renderEntries, visibleRows, turnsById]);

  // Bookkeeping rows between turns form one tight log instead of inheriting
  // the conversation's 17px gap between every pair.
  const renderRows = useMemo(() => {
    // A turn's key must survive an older page prepending rows to it; see
    // `rowRenderKey`. Duplicate turn ids fall back to the entry id.
    const turnCounts = new Map<string, number>();
    for (const entry of renderEntries) {
      if (entry.kind === 'turn' && entry.turnId) {
        turnCounts.set(entry.turnId, (turnCounts.get(entry.turnId) ?? 0) + 1);
      }
    }
    const out: TranscriptContentRow[] = [];
    renderEntries.forEach((entry, index) => {
      if (entry.kind === 'single' && entry.row.desc.kind === 'internal') {
        const last = out[out.length - 1];
        if (last?.kind === 'internal') {
          last.rows.push(entry.row);
          return;
        }
        out.push({ kind: 'internal', key: entry.row.key, rows: [entry.row] });
        return;
      }
      out.push({
        kind: 'entry',
        key: rowRenderKey(entry, turnCounts),
        entry,
        index,
      });
    });
    return out;
  }, [renderEntries]);

  /** Row key of every transcript/run item id and turn id, for jumps and reveals. */
  const rowKeyByItemId = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of renderRows) {
      if (row.kind === 'internal') {
        for (const viewRow of row.rows) map.set(viewRow.desc.id, row.key);
        continue;
      }
      const entry = row.entry;
      if (entry.kind === 'single') {
        map.set(entry.row.desc.id, row.key);
        map.set(entry.row.key, row.key);
        if (entry.row.detailId) map.set(entry.row.detailId, row.key);
        if (entry.row.liveItemId) map.set(entry.row.liveItemId, row.key);
        continue;
      }
      for (const part of entry.parts) {
        const partRows = part.kind === 'items' ? part.rows : [part.row];
        for (const viewRow of partRows) {
          map.set(viewRow.desc.id, row.key);
          map.set(viewRow.key, row.key);
          if (viewRow.detailId) map.set(viewRow.detailId, row.key);
          if (viewRow.liveItemId) map.set(viewRow.liveItemId, row.key);
          if (viewRow.desc.messageId) map.set(viewRow.desc.messageId, row.key);
        }
      }
    }
    return map;
  }, [renderRows]);
  rowKeyByItemIdRef.current = rowKeyByItemId;

  const turnKeyByTurnId = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of renderRows) {
      if (row.kind !== 'entry' || row.entry.kind !== 'turn') continue;
      const turnId = row.entry.turnId;
      if (turnId && !map.has(turnId)) map.set(turnId, row.key);
    }
    return map;
  }, [renderRows]);

  // Plan handoff reads only the latest turn's plan rows: descriptors locate
  // the candidates and the row subscription resolves their current content.
  const latestTurnId = useMemo(() => {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const turnId = rows[index]?.desc.turnId;
      if (turnId) return turnId;
    }
    return null;
  }, [rows]);
  const planCandidateRows = useMemo(
    () => rows.filter((row) => row.desc.kind === 'plan' && (latestTurnId === null || row.desc.turnId === latestTurnId)),
    [rows, latestTurnId],
  );
  const planCandidateItems = useViewRowItems(planCandidateRows, questionTools);
  const planHandoffTextOfSession = useMemo(() => {
    const items = planCandidateItems.filter((item): item is Item => item !== undefined);
    return items.length > 0 ? planHandoffText(items) : null;
  }, [planCandidateItems]);

  const jumpToItem = useCallback(
    (itemId: string): Promise<boolean> => {
      const root = scrollRef.current;
      if (!root) return Promise.resolve(false);
      const row = rows.find(
        (candidate) => candidate.desc.id === itemId || candidate.detailId === itemId || candidate.liveItemId === itemId,
      );
      if (!row) return Promise.resolve(false);
      // A rail click is the reader leaving the tail. The jump owns the
      // viewport until it settles: the stream must not pin the transcript back
      // underneath it, and a pending session landing must not either.
      restoreRef.current = null;
      pendingBottomRef.current = false;
      stickRef.current = false;
      newSinceRef.current = tailAnchorOf(itemsRef.current);
      setNewContentCount(0);
      const seq = beginDestination('jump');
      // A page fetched for the old reading position is stale, and its anchor
      // must not fight the jump corrections.
      releaseOlderAnchor();
      discardOlder();
      // A fill dropped by the jump must be allowed to start again once the
      // destination is reached and the window still lacks a buffer.
      resetOlderPrefetch();

      const selector = `[data-item-id="${CSS.escape(itemId)}"]`;
      // A user divider inside a folded turn still renders (foldableGroup never
      // folds it), but a tick can name a row the loaded window no longer
      // renders (filtered internal rows, an edit window). The turn's own row is
      // the guaranteed fallback, so a tick always has somewhere to land.
      const turnId = row.desc.turnId ?? undefined;
      const turnSelector = turnId ? `[data-turn-id="${CSS.escape(turnId)}"]` : null;
      const align = (behavior: ScrollBehavior): boolean => {
        let node = root.querySelector<HTMLElement>(selector);
        let fellBack = false;
        if (!node && turnSelector) {
          node = root.querySelector<HTMLElement>(turnSelector);
          fellBack = node !== null;
        }
        if (!node) {
          // Virtualized row not mounted yet: place it by measured/estimated
          // offset; once it mounts the next pass corrects to the exact item.
          if (!virtualActiveRef.current) return false;
          const key = rowKeyByItemId.get(itemId) ?? (turnId ? turnKeyByTurnId.get(turnId) : undefined);
          if (!key) return false;
          const metrics = virtualMetricsRef.current!;
          const offset = metrics.offsetOfKey(key);
          if (offset === null) return false;
          const list = listRef.current ?? root.querySelector<HTMLElement>('.message-list');
          if (!list) return false;
          virtualListTopRef.current =
            list.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
          const target = virtualListTopRef.current + Math.max(0, offset - NAV_JUMP_TOP_OFFSET_PX);
          if (behavior === 'smooth') writeViewport(root, target, 'smooth');
          else if (Math.abs(target - root.scrollTop) > 1) writeViewport(root, target);
          return true;
        }
        // Park the prompt just below the viewport top instead of centring it:
        // the rail's "current" line is 40px down, so centring made every jump
        // highlight the previous question. A folded turn lands on its header.
        const anchor = fellBack ? (node.querySelector<HTMLElement>('.turn-digest') ?? node) : node;
        const delta = anchor.getBoundingClientRect().top - root.getBoundingClientRect().top - NAV_JUMP_TOP_OFFSET_PX;
        if (behavior === 'smooth') {
          writeViewport(root, Math.max(0, root.scrollTop + delta), 'smooth');
        } else if (Math.abs(delta) > 1) {
          // Off-screen rows carry a placeholder height (`content-visibility:
          // auto`); rows that lay out while the smooth scroll travels move the
          // target. Re-measure and correct once the scroll settles.
          writeViewport(root, root.scrollTop + delta);
        }
        return true;
      };

      let cancelled = false;
      let resolveJump: (landed: boolean) => void = () => {};
      const result = new Promise<boolean>((resolve) => {
        resolveJump = resolve;
      });
      let settledJump = false;
      const settleJump = (landed: boolean) => {
        if (settledJump) return;
        settledJump = true;
        resolveJump(landed);
      };
      const timers: number[] = [];
      /** Stop the loop; the offset stays wherever the destination left it. */
      const detach = () => {
        cancelled = true;
        for (const timer of timers) window.clearTimeout(timer);
        timers.length = 0;
        root.removeEventListener('wheel', onUserIntent);
        root.removeEventListener('touchstart', onUserIntent);
        window.removeEventListener('keydown', onKeyDown);
      };
      /** A newer destination owns the offset; this one is only stale. */
      const superseded = () => !ownsDestination(seq);
      const cancel = () => {
        detach();
        cancelDestination(seq);
        settleJump(false);
      };
      const finish = () => {
        detach();
        endDestination(seq);
        settleJump(true);
      };
      // A deliberate scroll during the flight wins; never snap the reader back.
      const onUserIntent = () => cancel();
      const onKeyDown = (event: KeyboardEvent) => {
        // Typing in the composer is not a navigation intent; only the keys a
        // reader uses to move the transcript cancel the jump.
        const target = event.target;
        if (target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"]')) {
          return;
        }
        if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
          return;
        }
        cancel();
      };
      const settle = () => {
        if (cancelled || superseded()) return cancel();
        let pass = 0;
        const correct = () => {
          if (cancelled || superseded()) return cancel();
          align('auto');
          pass += 1;
          if (pass < 3) timers.push(window.setTimeout(correct, 80));
          else finish();
        };
        correct();
      };
      // Poll for the smooth scroll to stop instead of listening for
      // `scrollend`: that event can still arrive from an earlier scroll and
      // would run the correction before this jump has moved at all.
      let lastTop = root.scrollTop;
      let still = 0;
      let polls = 0;
      const poll = () => {
        if (cancelled || superseded()) return cancel();
        const top = root.scrollTop;
        if (Math.abs(top - lastTop) < 1) still += 1;
        else still = 0;
        lastTop = top;
        polls += 1;
        if (still >= 2 || polls >= 15) return settle();
        timers.push(window.setTimeout(poll, 100));
      };

      root.addEventListener('wheel', onUserIntent, { passive: true });
      root.addEventListener('touchstart', onUserIntent, { passive: true });
      window.addEventListener('keydown', onKeyDown);

      window.requestAnimationFrame(() => {
        if (cancelled) return;
        if (superseded()) return cancel();
        if (!align('smooth')) {
          // The row mounts a frame later (a turn just folded or unfolded).
          timers.push(
            window.setTimeout(() => {
              if (cancelled) return;
              if (superseded()) return cancel();
              align('smooth');
            }, 120),
          );
        }
        lastTop = root.scrollTop;
        timers.push(window.setTimeout(poll, 160));
      });
      return result;
    },
    [
      rows,
      rowKeyByItemId,
      turnKeyByTurnId,
      beginDestination,
      cancelDestination,
      endDestination,
      ownsDestination,
      releaseOlderAnchor,
      discardOlder,
      resetOlderPrefetch,
      writeViewport,
    ],
  );

  /* -------------------------- session outline nav ------------------------- */

  const rowsForNavRef = useRef(rows);
  rowsForNavRef.current = rows;
  const jumpToItemRef = useRef(jumpToItem);
  jumpToItemRef.current = jumpToItem;

  const navEntries = useMemo<OutlineNavEntry[]>(() => {
    const windowInputs: OutlineWindowRowInput[] = [];
    for (const row of visibleRows) {
      if (row.desc.kind !== 'user') continue;
      const text = (row.desc.text ?? '').trim();
      const preview = text ? text.replace(/\s+/g, ' ') : row.desc.hasImages ? t`[图片]` : '';
      const rowKey = rowKeyByItemId.get(row.desc.id) ?? row.key;
      windowInputs.push({
        rowKey,
        itemId: row.desc.id,
        preview,
        ...(row.desc.turnId ? { turnId: row.desc.turnId } : {}),
      });
    }
    const liveInputs: OutlineWindowRowInput[] = [];
    for (const ref of liveRows) {
      if (ref.desc.kind !== 'user') continue;
      const text = (ref.desc.text ?? '').trim();
      const preview = text ? text.replace(/\s+/g, ' ') : ref.desc.hasImages ? t`[图片]` : '';
      const rowKey = rowKeyByItemId.get(ref.desc.id);
      liveInputs.push({
        ...(rowKey ? { rowKey } : {}),
        itemId: ref.desc.id,
        preview,
        ...(ref.desc.turnId ? { turnId: ref.desc.turnId } : {}),
      });
    }
    const outlineForView = outline.sessionId === activeSessionId ? outline : emptyOutlineState(activeSessionId);
    return mergeOutlineNavEntries(outlineForView, windowInputs, liveInputs);
  }, [visibleRows, liveRows, outline, activeSessionId, rowKeyByItemId]);

  const navEntriesRef = useRef(navEntries);
  navEntriesRef.current = navEntries;

  const outlineForActive = outline.sessionId === activeSessionId ? outline : null;
  const outlineOpenSettled =
    Boolean(activeSessionId) && openState.sessionId === activeSessionId && isPaintableOpen(openState);
  const outlineRemaining = outlineForActive ? outlineRemainingCount(outlineForActive) : 0;
  const outlineCanLoadMore = Boolean(
    outlineForActive && outlineForActive.olderCursor !== null && !outlineAutoShouldContinue(outlineForActive),
  );
  const outlineMoreLoading = Boolean(
    outlineForActive && (outlineForActive.loadingMore || outlineForActive.status === 'loading'),
  );
  const outlineShowError = Boolean(outlineForActive && outlineForActive.status === 'error' && outlineOpenSettled);

  const outlineFetchKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!outlineOpenSettled || !activeSessionId) return;
    // Tail mode routes open/switch outline refreshes through reconcile so the
    // generation-bound coordinator owns retries and single-flight; the legacy
    // path keeps this open-settled fetch.
    if (isTailActive()) return;
    if (outlineFetchKeyRef.current === activeSessionId) return;
    outlineFetchKeyRef.current = activeSessionId;
    void refreshOutline(activeSessionId);
    return () => {
      if (outlineFetchKeyRef.current === activeSessionId) outlineFetchKeyRef.current = null;
    };
  }, [activeSessionId, outlineOpenSettled, refreshOutline, isTailActive, tailConnection]);

  // A persisted window user row absent from the already-loaded outline means
  // the outline is stale (new turn, external write, branch drift). Merge this
  // into one debounced refresh per missing set/version; assistant deltas do
  // not change user rows and therefore never schedule a request.
  const outlineMissingKeyRef = useRef('');
  useEffect(() => {
    if (isPageHidden()) return;
    if (!activeSessionId || !outlineOpenSettled) return;
    const current = outline.sessionId === activeSessionId ? outline : null;
    if (
      !current ||
      current.outlineVersion === null ||
      current.status !== 'idle' ||
      current.loadingMore ||
      outlineAutoShouldContinue(current)
    ) {
      return;
    }
    const known = new Set(current.items.map((item) => item.itemId));
    const missing: string[] = [];
    for (const row of baseRows) {
      if (row.kind !== 'user') continue;
      if (!known.has(row.id)) missing.push(row.id);
    }
    if (missing.length === 0) {
      outlineMissingKeyRef.current = '';
      return;
    }
    const key = `${activeSessionId}|${current.outlineVersion}|${missing.join(',')}`;
    if (outlineMissingKeyRef.current === key) return;
    const timer = window.setTimeout(() => {
      if (isPageHidden()) return;
      if (activeSessionRef.current !== activeSessionId) return;
      outlineMissingKeyRef.current = key;
      void refreshOutline(activeSessionId);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [activeSessionId, outlineOpenSettled, outline, baseRows, refreshOutline, pageVisibleVersion]);

  type OutlineJumpReason = 'found' | 'exhausted' | 'budget' | 'failed' | 'cancelled' | 'reset';
  interface ActiveNavJump {
    id: number;
    sessionId: string;
    entry: OutlineNavEntry;
    controller: AbortController;
    gestureCleanup: (() => void) | null;
    cancelReason: 'reader' | 'session' | 'send' | 'superseded' | null;
  }
  const navJumpRef = useRef<ActiveNavJump | null>(null);
  const navJumpSeqRef = useRef(0);

  const logOutlineJump = useCallback(
    (sessionId: string, reason: OutlineJumpReason, pages: number, rows: number, usedAround: boolean) => {
      if (activeSessionRef.current !== sessionId) return;
      const key = `${sessionId}|${reason}|${pages}|${rows}|${usedAround}`;
      if (navJumpLogRef.current === key) return;
      navJumpLogRef.current = key;
      logClientEvent('info', 'outline_jump_stopped', { reason, pages, rows, usedAround });
    },
    [],
  );

  const cancelActiveNavJump = useCallback(
    (reason: 'reader' | 'session' | 'send' | 'superseded' = 'reader') => {
      const jump = navJumpRef.current;
      if (!jump) return;
      navJumpRef.current = null;
      if (jump.cancelReason === null) jump.cancelReason = reason;
      jump.gestureCleanup?.();
      jump.gestureCleanup = null;
      if (!jump.controller.signal.aborted) jump.controller.abort();
      cancelLoadAround();
      if (reason !== 'superseded') {
        setPendingJumpId((cur) => (cur === jump.entry.id ? null : cur));
      }
    },
    [cancelLoadAround],
  );
  cancelNavJumpRef.current = cancelActiveNavJump;

  useEffect(() => {
    cancelActiveNavJump('session');
    setPendingJumpId(null);
    setJumpNotice(null);
    navJumpLogRef.current = '';
    outlineMissingKeyRef.current = '';
  }, [activeSessionId, cancelActiveNavJump]);

  const waitForTargetAndJump = useCallback(
    async (
      sessionId: string,
      targetId: string,
      jump: ActiveNavJump,
    ): Promise<'landed' | 'cancelled' | 'missing' | 'superseded'> => {
      const hasRow = () =>
        rowsForNavRef.current.some(
          (row) => row.desc.id === targetId || row.detailId === targetId || row.liveItemId === targetId,
        );
      for (let attempt = 0; attempt < 30; attempt += 1) {
        if (jump.cancelReason === 'superseded') return 'superseded';
        if (jump.cancelReason !== null) return 'cancelled';
        if (activeSessionRef.current !== sessionId || navJumpRef.current !== jump) return 'cancelled';
        if (hasRow()) {
          jump.gestureCleanup?.();
          jump.gestureCleanup = null;
          const landed = await jumpToItemRef.current(targetId);
          if (jump.cancelReason === 'superseded') return 'superseded';
          if (jump.cancelReason !== null) return 'cancelled';
          if (landed) return 'landed';
          return hasRow() ? 'cancelled' : 'missing';
        }
        await new Promise<void>((resolve) => {
          window.requestAnimationFrame(() => resolve());
        });
      }
      return 'missing';
    },
    [],
  );

  const performOutlineJump = useCallback(
    async (clicked: OutlineNavEntry): Promise<void> => {
      const sessionId = activeSessionRef.current;
      if (!sessionId) return;
      const entry = navEntriesRef.current.find((candidate) => candidate.id === clicked.id) ?? clicked;
      cancelActiveNavJump('superseded');
      cancelDestination();
      cancelRestoreRef.current('reader');
      cancelLoadAround();
      releaseOlderAnchor();
      setJumpNotice((current) => (current && current.sessionId === sessionId ? null : current));

      const controller = new AbortController();
      const jump: ActiveNavJump = {
        id: ++navJumpSeqRef.current,
        sessionId,
        entry,
        controller,
        gestureCleanup: null,
        cancelReason: null,
      };
      navJumpRef.current = jump;
      setPendingJumpId(entry.id);

      // Reading gestures during the asynchronous load cancel the jump; the
      // smooth-scroll phase installs its own listeners inside jumpToItem.
      const root = scrollRef.current;
      const onGesture = () => cancelActiveNavJump('reader');
      const onKeyDown = (event: KeyboardEvent) => {
        const target = event.target;
        if (target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"]')) {
          return;
        }
        if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
          return;
        }
        cancelActiveNavJump('reader');
      };
      root?.addEventListener('wheel', onGesture, { passive: true });
      root?.addEventListener('touchstart', onGesture, { passive: true });
      window.addEventListener('keydown', onKeyDown);
      jump.gestureCleanup = () => {
        root?.removeEventListener('wheel', onGesture);
        root?.removeEventListener('touchstart', onGesture);
        window.removeEventListener('keydown', onKeyDown);
      };

      const settleNotice = (reason: 'budget' | 'failed' | 'reset' | 'exhausted') => {
        if (activeSessionRef.current !== sessionId) return;
        setJumpNotice({ sessionId, entry, reason });
      };

      const runAround = async (): Promise<void> => {
        releaseOlderAnchor();
        const outcome = await loadAround(sessionId, entry.id);
        if (jump.cancelReason === 'superseded') return;
        if (outcome.result === 'cancelled') {
          logOutlineJump(sessionId, 'cancelled', outcome.pages, outcome.rows, true);
          return;
        }
        if (jump.cancelReason !== null) {
          logOutlineJump(sessionId, 'cancelled', outcome.pages, outcome.rows, true);
          return;
        }
        if (outcome.result === 'found') {
          const landed = await waitForTargetAndJump(sessionId, entry.id, jump);
          if (landed === 'superseded') return;
          if (landed === 'landed') {
            logOutlineJump(sessionId, 'found', outcome.pages, outcome.rows, true);
          } else if (landed === 'cancelled') {
            logOutlineJump(sessionId, 'cancelled', outcome.pages, outcome.rows, true);
          } else {
            settleNotice('failed');
            logOutlineJump(sessionId, 'failed', outcome.pages, outcome.rows, true);
          }
          return;
        }
        if (outcome.result === 'reset') {
          invalidateOutline(sessionId);
          settleNotice('reset');
          logOutlineJump(sessionId, 'reset', outcome.pages, outcome.rows, true);
          return;
        }
        settleNotice('failed');
        logOutlineJump(sessionId, 'failed', outcome.pages, outcome.rows, true);
      };

      try {
        const targetInRows = rowsForNavRef.current.some(
          (row) => row.desc.id === entry.id || row.detailId === entry.id || row.liveItemId === entry.id,
        );
        if (targetInRows) {
          jump.gestureCleanup?.();
          jump.gestureCleanup = null;
          const landed = await jumpToItemRef.current(entry.id);
          if (jump.cancelReason === 'superseded') return;
          if (jump.cancelReason !== null || !landed) {
            logOutlineJump(sessionId, 'cancelled', 0, 0, false);
          } else {
            logOutlineJump(sessionId, 'found', 0, 0, false);
          }
          return;
        }

        const entriesNow = navEntriesRef.current;
        const bounds = windowOutlineBounds(entriesNow);
        const zone = outlineEntryZone(entry, bounds);
        if (zone !== 'above') {
          await runAround();
          return;
        }

        const element = scrollRef.current;
        const anchor = element ? captureOlderAnchor(element, RESTORE_ANCHOR_TTL_MS) : null;
        if (anchor) armOlderAnchor(anchor, RESTORE_ANCHOR_TTL_MS);
        else releaseOlderAnchor();
        const outcome = await loadToTarget(sessionId, entry.id, { signal: controller.signal });
        if (jump.cancelReason === 'superseded') {
          // A newer jump owns the viewport and its own anchor; leave it alone.
          return;
        }
        if (jump.cancelReason !== null || outcome.result === 'cancelled') {
          keepOlderAnchor();
          logOutlineJump(sessionId, 'cancelled', outcome.pages, outcome.rows, false);
          return;
        }
        if (outcome.result === 'found') {
          const landed = await waitForTargetAndJump(sessionId, entry.id, jump);
          if (landed === 'superseded') return;
          if (landed === 'landed') {
            logOutlineJump(sessionId, 'found', outcome.pages, outcome.rows, false);
          } else if (landed === 'cancelled') {
            keepOlderAnchor();
            logOutlineJump(sessionId, 'cancelled', outcome.pages, outcome.rows, false);
          } else {
            keepOlderAnchor();
            settleNotice('failed');
            logOutlineJump(sessionId, 'failed', outcome.pages, outcome.rows, false);
          }
          return;
        }
        if (outcome.result === 'budget') {
          // A budget stop that loaded rows waits for the reader's retry; once
          // the window cannot take another page (no rows added or no budget
          // left), switch to around-window lookup instead of looping forever.
          if (outcome.budgetRows > 0 && outcome.rows > 0) {
            keepOlderAnchor();
            settleNotice('budget');
            logOutlineJump(sessionId, 'budget', outcome.pages, outcome.rows, false);
            return;
          }
          await runAround();
          return;
        }
        if (outcome.result === 'failed') {
          keepOlderAnchor();
          settleNotice('failed');
          logOutlineJump(sessionId, 'failed', outcome.pages, outcome.rows, false);
          return;
        }
        // exhausted: older pages cannot supply the target; use the existing
        // gone-target rule (forget the saved view and return to the tail).
        // Release the temporary anchor first: the viewport is about to be
        // pinned to the newest row, and a lingering anchor would compensate
        // later layout changes back to the pre-jump position.
        releaseOlderAnchor();
        forgetSessionView(sessionId);
        stickRef.current = true;
        const scrollElement = scrollRef.current;
        if (scrollElement) pinToBottom(scrollElement, true);
        settleNotice('exhausted');
        logOutlineJump(sessionId, 'exhausted', outcome.pages, outcome.rows, false);
      } finally {
        jump.gestureCleanup?.();
        jump.gestureCleanup = null;
        if (navJumpRef.current === jump) {
          navJumpRef.current = null;
          if (activeSessionRef.current === sessionId && jump.cancelReason === null) {
            setPendingJumpId((cur) => (cur === entry.id ? null : cur));
          }
        }
      }
    },
    [
      armOlderAnchor,
      cancelActiveNavJump,
      cancelDestination,
      cancelLoadAround,
      captureOlderAnchor,
      keepOlderAnchor,
      invalidateOutline,
      loadAround,
      loadToTarget,
      logOutlineJump,
      pinToBottom,
      refreshOutline,
      releaseOlderAnchor,
      waitForTargetAndJump,
    ],
  );

  const retryOutlineJump = useCallback(() => {
    const notice = jumpNotice;
    if (!notice || notice.sessionId !== activeSessionRef.current) return;
    const entry = navEntriesRef.current.find((candidate) => candidate.id === notice.entry.id) ?? notice.entry;
    void performOutlineJump(entry);
  }, [jumpNotice, performOutlineJump]);

  const running = Boolean(viewRun && !viewRun.ended);
  streamingRef.current = running;
  // A run paused on background work still owns its session — a new message
  // steers into it — but the model is not working: the turn is over and only
  // the tasks the CLI keeps alive remain.
  const paused = Boolean(viewRun && !viewRun.ended && viewRun.paused);
  const working = running && !paused;
  // A live run blocked on a permission, question or approval keeps the legacy
  // turn header; the action label belongs to the session list.
  const requiresAction = Boolean(
    viewRun &&
      !viewRun.ended &&
      (viewRun.status === 'requires_action' ||
        viewRun.permissions.length > 0 ||
        viewRun.questions.length > 0 ||
        viewRun.approvals.length > 0),
  );
  // Every occupancy decision reads the server's single live `control` value;
  // a local Hermit run always wins (the server clears `control` for it).
  const controlState = deriveSessionControl(sessionSummary, running);
  const { control: sessionControl, controlled, externalBusy, externalHeld, externalWaiting } = controlState;
  const goalActivity = resolveSessionActivity({
    hasRun: running,
    paused,
    external: controlled ? { held: true } : null,
  });
  // The bar describes the goal, not whatever run occupies the session: a goal
  // the runtime paused stays paused while an ordinary turn runs, and any
  // control makes it read-only with the control phase supplying the title.
  const goalBarActivity = goalBarActivityFor(goal, goalActivity, controlled);
  // The one question the external CLI is blocked on. Only the last question
  // counts: an older unanswered call (interrupted before its result landed)
  // must not borrow the current wait. TurnView further limits it to the live
  // turn; standalone rows bind it by row identity.
  const pendingQuestionRow = useMemo(
    () => (externalWaiting ? lastOpenQuestionDesc(visibleRows) : null),
    [externalWaiting, visibleRows],
  );
  const pendingQuestionItem = useViewRowItem(pendingQuestionRow, questionTools);
  const pendingQuestionId =
    pendingQuestionItem?.kind === 'question' && isOpenQuestion(pendingQuestionItem) ? pendingQuestionItem.id : null;
  // A paused run is still the live turn: its header shows the waiting (or
  // cancelled/interrupted) state with the frozen activity, and resumes from
  // that value when the first model frame arrives.
  const frozen = useMemo(() => frozenTurnForRun(viewRun), [viewRun]);
  // The state plane's turn clock is the digest source of truth: working
  // advances from the server's workedMs while visible, waiting freezes, and
  // the final workedMs replaces the content-derived duration once finished.
  const stateTurn = tailObservation?.turnState ?? null;
  const stateTurnView = useMemo(
    () =>
      stateTurnLiveView(stateTurn, {
        visible: pageVisible,
        aborted: viewRun?.aborted === true,
        serverNowMs,
      }),
    [stateTurn, pageVisible, viewRun?.aborted],
  );
  const turnLive = running || externalHeld;
  // The rendered row of the turn in progress, and the turns the reader
  // stopped. Find uses them to give unmounted turn rows the same fold default
  // the mounted transcript uses.
  const liveRowKey = useMemo(() => {
    if (!turnLive) return null;
    if (currentTurnEntryIndex < 0) return null;
    for (const row of renderRows) {
      if (row.kind === 'entry' && row.index === currentTurnEntryIndex && row.entry.kind === 'turn') return row.key;
    }
    return null;
  }, [turnLive, currentTurnEntryIndex, renderRows]);
  const abortedTurnIds = useMemo(() => {
    const ids = new Set<string>();
    for (const turn of turnsById.values()) if (turn.aborted) ids.add(turn.id);
    return ids;
  }, [turnsById]);
  // Shown as a note under the step, so the step itself keeps the room. Every
  // external writer is named the same way now that `control` is the one source.
  const externalSourceName = t`外部会话`;
  // A run that has not produced an assistant row yet has no turn to render,
  // so the transcript would show nothing while the model is thinking. Give
  // that gap its own status line; once rows arrive the turn owns it.
  const hasCurrentTurnEntry = currentTurnEntryIndex >= 0 && renderEntries[currentTurnEntryIndex]?.kind === 'turn';
  const showRunningIndicator = (running || externalBusy || externalWaiting) && !hasCurrentTurnEntry;

  const pendingControlEntry = activeSessionId ? pendingControl[activeSessionId] : undefined;

  const clearPendingControl = useCallback((sessionId: string) => {
    const timer = controlTimersRef.current.get(sessionId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      controlTimersRef.current.delete(sessionId);
    }
    if (!pendingControlRef.current[sessionId]) return;
    const next = { ...pendingControlRef.current };
    delete next[sessionId];
    pendingControlRef.current = next;
    setPendingControl(next);
  }, []);

  const setPendingControlEntry = useCallback((sessionId: string, entry: PendingControlEntry | null) => {
    const next = { ...pendingControlRef.current };
    if (entry) next[sessionId] = entry;
    else delete next[sessionId];
    pendingControlRef.current = next;
    setPendingControl(next);
  }, []);

  // A pending stop/release ends only when the server publishes a different
  // control (new revision or fork token); no local guesswork.
  useEffect(() => {
    const previous = controlPrevRef.current;
    if (previous.sessionId !== activeSessionId) {
      controlPrevRef.current = { sessionId: activeSessionId, control: sessionControl };
      const pending = activeSessionId ? pendingControlRef.current[activeSessionId] : undefined;
      if (activeSessionId && pending && pendingControlSettled(pending.control, sessionControl)) {
        clearPendingControl(activeSessionId);
        setToast(controlSuccessToast(pending.action), 'chat');
      }
      return;
    }
    if (!controlChanged(previous.control, sessionControl)) return;
    controlPrevRef.current = { sessionId: activeSessionId, control: sessionControl };
    if (!activeSessionId) return;
    const pending = pendingControlRef.current[activeSessionId];
    if (pending) {
      clearPendingControl(activeSessionId);
      setToast(controlSuccessToast(pending.action), 'chat');
      return;
    }
    const auto = controlAutoToast(previous.control, sessionControl);
    if (auto) setToast(auto, 'chat');
  }, [activeSessionId, sessionControl, clearPendingControl, setToast]);

  useEffect(
    () => () => {
      for (const timer of controlTimersRef.current.values()) window.clearTimeout(timer);
      controlTimersRef.current.clear();
    },
    [],
  );

  const runControlAction = useCallback(
    async (action: ControlAction) => {
      const sessionId = activeSessionRef.current;
      if (!sessionId) return;
      if (!onlineRef.current) {
        notifyConnectionRequired();
        return;
      }
      if (pendingControlRef.current[sessionId]) return;
      const summary = findSession(sessionId) ?? sessionDetailRef.current?.summary;
      const control = summary?.control;
      if (!control || control.holder !== 'background' || control.action !== action) return;
      setPendingControlEntry(sessionId, { action, control });
      const timer = window.setTimeout(() => {
        controlTimersRef.current.delete(sessionId);
        clearPendingControl(sessionId);
        setToast({ message: controlFailureToast(), tone: 'error' }, 'chat');
        void refreshList();
        void refreshDetail(sessionId, true);
      }, CONTROL_ACTION_TIMEOUT_MS);
      controlTimersRef.current.set(sessionId, timer);
      try {
        const result = await api.controlSession(sessionId, action, control.revision);
        applyServerControl(sessionId, result.control);
        void refreshList();
        void refreshDetail(sessionId, true);
      } catch (error) {
        clearPendingControl(sessionId);
        const code = error instanceof ApiError && typeof error.body?.code === 'string' ? error.body.code : null;
        setToast(
          {
            message:
              error instanceof ApiError
                ? errorText(code, error.message)
                : error instanceof Error
                  ? error.message
                  : controlFailureToast(),
            tone: 'error',
          },
          'chat',
        );
        void refreshList();
        void refreshDetail(sessionId, true);
      }
    },
    [
      applyServerControl,
      clearPendingControl,
      findSession,
      refreshDetail,
      refreshList,
      setPendingControlEntry,
      setToast,
      notifyConnectionRequired,
    ],
  );

  const [virtualViewport, setVirtualViewport] = useState({ top: 0, height: 0 });
  const [virtualTick, setVirtualTick] = useState(0);
  const [pinnedSelection, setPinnedSelection] = useState<{ startKey: string; endKey: string } | null>(null);

  const transcriptRows = useMemo<TranscriptRenderRow[]>(() => {
    const out: TranscriptRenderRow[] = [];
    // Read the meta through the ref: closing over the render's `detail` would
    // keep every memoized child's old render scope (and its meta) alive.
    const meta = sessionDetailRef.current;
    if (!meta?.hasMoreBefore && meta?.historyTruncated) {
      out.push({ kind: 'historyNotice', key: 'notice:history' });
    }
    if (activeSessionId && runsState.interrupted[activeSessionId]) {
      out.push({ kind: 'interruptNotice', key: 'notice:interrupt' });
    }
    for (const row of renderRows) out.push(row);
    if (showRunningIndicator) out.push({ kind: 'running', key: 'running' });
    if (viewRun?.ended && !viewRun.aborted && viewRun.error) out.push({ kind: 'meta', key: 'meta' });
    return out;
  }, [detail, activeSessionId, runsState.interrupted, renderRows, showRunningIndicator, viewRun]);

  // Client notices are rendered rows outside the view rows; find indexes them
  // from the same list so mounted and unmounted counts agree.
  const noticeRowKeys = useMemo(
    () =>
      transcriptRows.flatMap((row): TranscriptNoticeKey[] =>
        row.kind === 'historyNotice' || row.kind === 'interruptNotice' ? [row.key] : [],
      ),
    [transcriptRows],
  );

  const virtualActive = transcriptRows.length > VIRTUALIZE_AFTER_ROWS;
  virtualActiveRef.current = virtualActive;
  const metrics = virtualMetricsRef.current!;
  const listKeys = useMemo(() => transcriptRows.map((row) => row.key), [transcriptRows]);
  metrics.setKeys(listKeys);

  let pinnedRange: { start: number; end: number } | null = null;
  if (pinnedSelection) {
    const startIndex = metrics.indexOfKey(pinnedSelection.startKey);
    const endIndex = metrics.indexOfKey(pinnedSelection.endKey);
    if (startIndex >= 0 && endIndex >= 0) {
      pinnedRange = { start: Math.min(startIndex, endIndex), end: Math.max(startIndex, endIndex) + 1 };
    }
  }
  const virtualRange = virtualActive
    ? metrics.range(virtualViewport.top, virtualViewport.height, VIRTUAL_OVERSCAN)
    : null;
  // Keep the viewport slice and a selected range as separate rendered blocks.
  // Merging them into one slice would mount every row between a selection and
  // a far-away viewport, defeating the window cap while the reader copies.
  const virtualSegments: Array<{ start: number; end: number }> = [];
  if (virtualRange) {
    virtualSegments.push({ start: virtualRange.start, end: virtualRange.end });
    if (pinnedRange) {
      const start = Math.max(0, pinnedRange.start);
      const end = Math.min(transcriptRows.length, pinnedRange.end);
      if (end > start) virtualSegments.push({ start, end });
    }
    virtualSegments.sort((a, b) => a.start - b.start);
    const merged: Array<{ start: number; end: number }> = [];
    for (const segment of virtualSegments) {
      const last = merged[merged.length - 1];
      if (last && segment.start <= last.end) last.end = Math.max(last.end, segment.end);
      else merged.push({ ...segment });
    }
    virtualSegments.splice(0, virtualSegments.length, ...merged);
  } else if (transcriptRows.length > 0) {
    virtualSegments.push({ start: 0, end: transcriptRows.length });
  }
  const segmentSignature = virtualSegments.map((segment) => `${segment.start}:${segment.end}`).join(',');
  type TranscriptRenderItem =
    | { kind: 'spacer'; key: string; height: number }
    | { kind: 'row'; key: string; row: TranscriptRenderRow };
  const renderItems: TranscriptRenderItem[] = [];
  if (virtualActive) {
    const gap = metrics.rowGap;
    virtualSegments.forEach((segment, segmentIndex) => {
      if (segmentIndex === 0) {
        if (segment.start > 0) {
          const height = Math.max(0, metrics.offsetOfIndex(segment.start) - gap);
          renderItems.push({ kind: 'spacer', key: 'spacer:before', height });
        }
      } else {
        const previousEnd = virtualSegments[segmentIndex - 1]!.end;
        const height = Math.max(0, metrics.offsetOfIndex(segment.start) - metrics.offsetOfIndex(previousEnd) - gap);
        renderItems.push({ kind: 'spacer', key: `spacer:${previousEnd}:${segment.start}`, height });
      }
      for (let index = segment.start; index < segment.end; index += 1) {
        const row = transcriptRows[index];
        if (row) renderItems.push({ kind: 'row', key: `row:${row.key}`, row });
      }
      if (segmentIndex === virtualSegments.length - 1 && segment.end < transcriptRows.length) {
        const height = Math.max(0, metrics.totalHeight - metrics.offsetOfIndex(segment.end));
        renderItems.push({ kind: 'spacer', key: 'spacer:after', height });
      }
    });
  } else {
    for (const row of transcriptRows) renderItems.push({ kind: 'row', key: `row:${row.key}`, row });
  }

  const syncVirtualViewport = useCallback(() => {
    const element = scrollRef.current;
    const list = listRef.current ?? element?.querySelector<HTMLElement>('.message-list') ?? null;
    if (!element || !list) {
      setVirtualViewport((prev) => (prev.top === 0 && prev.height === 0 ? prev : { top: 0, height: 0 }));
      return;
    }
    const listTop = list.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
    virtualListTopRef.current = listTop;
    const top = Math.max(0, element.scrollTop - listTop);
    const height = element.clientHeight;
    setVirtualViewport((prev) =>
      Math.abs(prev.top - top) < 0.5 && Math.abs(prev.height - height) < 0.5 ? prev : { top, height },
    );
  }, []);

  const navRowTop = useCallback((rowKey: string): number | null => {
    const offset = virtualMetricsRef.current!.offsetOfKey(rowKey);
    if (offset === null) return null;
    const list = listRef.current;
    if (!list) return null;
    return list.getBoundingClientRect().top + offset;
  }, []);

  const revealFindRow = useCallback(
    (rowKey: string) => {
      if (!virtualActiveRef.current) return;
      const element = scrollRef.current;
      if (!element) return;
      const offset = virtualMetricsRef.current!.offsetOfKey(rowKey);
      if (offset === null) return;
      const list = listRef.current ?? element.querySelector<HTMLElement>('.message-list');
      if (!list) return;
      const listTop = list.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
      virtualListTopRef.current = listTop;
      const viewportHeight = element.clientHeight || window.innerHeight;
      const targetLocal = Math.max(0, offset - Math.min(120, viewportHeight * 0.3));
      const target = listTop + targetLocal;
      if (Math.abs(target - element.scrollTop) > 1) {
        writeViewport(element, target);
        syncVirtualViewport();
      }
    },
    [writeViewport, syncVirtualViewport],
  );

  useLayoutEffect(() => {
    const list = listRef.current;
    if (list) {
      const gap = Number.parseFloat(getComputedStyle(list).rowGap);
      if (Number.isFinite(gap) && metrics.setGap(gap)) setVirtualTick((value) => value + 1);
    }
    syncVirtualViewport();
  }, [
    virtualActive,
    listKeys,
    activeSessionId,
    loading,
    loadingDetail,
    mobileChatOpen,
    transcriptVisible,
    syncVirtualViewport,
    metrics,
  ]);

  useLayoutEffect(() => {
    if (!virtualActive) return;
    const list = listRef.current;
    if (!list) return;
    const scroller = scrollRef.current;
    const listTop =
      list.getBoundingClientRect().top - (scroller?.getBoundingClientRect().top ?? 0) + (scroller?.scrollTop ?? 0);
    virtualListTopRef.current = listTop;
    const holdable =
      scroller &&
      !stickRef.current &&
      !olderAnchorRef.current &&
      !destinationRef.current &&
      !restoreRef.current &&
      !pendingBottomRef.current;
    const anchor = holdable ? metrics.anchorAt(scroller.scrollTop - listTop) : null;
    let changed = false;
    for (const child of Array.from(list.children)) {
      const element = child as HTMLElement;
      const key = element.dataset.transcriptRow;
      if (!key) continue;
      if (metrics.measure(key, element.getBoundingClientRect().height)) changed = true;
    }
    if (!changed) return;
    if (holdable && anchor && scroller) {
      const targetLocal = metrics.scrollTopForAnchor(anchor);
      if (targetLocal !== null) {
        const target = targetLocal + listTop;
        if (Math.abs(target - scroller.scrollTop) > 0.5) writeViewport(scroller, target);
      }
    }
    setVirtualTick((value) => value + 1);
    if (olderAnchorRef.current) compensateOlderAnchor();
  }, [
    virtualActive,
    listKeys,
    segmentSignature,
    virtualTick,
    virtualViewport.top,
    virtualViewport.height,
    activeSessionId,
    loading,
    loadingDetail,
    mobileChatOpen,
    transcriptVisible,
    metrics,
    writeViewport,
    compensateOlderAnchor,
  ]);

  useEffect(() => {
    const onSelection = () => {
      const selection = window.getSelection();
      const list = listRef.current;
      if (!selection || selection.isCollapsed || selection.rangeCount === 0 || !list) {
        setPinnedSelection((prev) => (prev ? null : prev));
        return;
      }
      const keyOf = (node: Node | null): string | null => {
        if (!node) return null;
        const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
        const row = element?.closest<HTMLElement>('[data-transcript-row]');
        if (!row || !list.contains(row)) return null;
        return row.dataset.transcriptRow ?? null;
      };
      const startKey = keyOf(selection.anchorNode);
      const endKey = keyOf(selection.focusNode);
      if (!startKey || !endKey) {
        setPinnedSelection((prev) => (prev ? null : prev));
        return;
      }
      setPinnedSelection((prev) =>
        prev && prev.startKey === startKey && prev.endKey === endKey ? prev : { startKey, endKey },
      );
    };
    document.addEventListener('selectionchange', onSelection);
    return () => document.removeEventListener('selectionchange', onSelection);
  }, []);

  useEffect(() => {
    setPinnedSelection(null);
  }, [activeSessionId, virtualActive]);

  const runningStartedAt = viewRun
    ? liveTurnStartedAt(viewRun.turnStartedAt)
    : (detail?.turns?.[detail.turns.length - 1]?.startedAt ?? null);
  const totalPendingCount = totalPending(runsState);

  const pendingCounts = useMemo(
    () =>
      pendingCountsForSessions(
        runsState,
        sessionsRef.current.map((session) => session.id),
      ),
    [runsState, structureVersion],
  );

  const queueSessionId = activeSessionId ?? viewRun?.sessionId ?? null;
  const queueStateKey = queueKey(queueSessionId, viewRun?.runId ?? null);
  const queue = queueStateKey ? (runsState.queues[queueStateKey] ?? null) : null;

  const queuedCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const [key, state] of Object.entries(runsState.queues)) {
      if (!key.startsWith('s:') || state.items.length === 0) continue;
      counts[key.slice(2)] = state.items.length;
    }
    return counts;
  }, [runsState.queues]);

  // One running signal for the list, derived for every list surface: a local
  // Hermit run (in flight or still holding live background tasks) wins,
  // otherwise the server-published control decides. Runs whose session is not
  // in the snapshot yet keep their own signal.
  const runningSessionIds = useMemo(() => {
    const ids = new Set<string>();
    const runsBySession = new Map<string, Array<{ ended: boolean; paused: boolean; backgroundTasks?: number }>>();
    for (const run of Object.values(runsState.runs)) {
      if (!run.sessionId) continue;
      const entry = { ended: run.ended, paused: run.paused, backgroundTasks: run.backgroundTasks };
      const existing = runsBySession.get(run.sessionId);
      if (existing) existing.push(entry);
      else runsBySession.set(run.sessionId, [entry]);
    }
    const listed = new Set<string>();
    for (const session of sessionsRef.current) {
      listed.add(session.id);
      if (sessionRunningInList(session, runsBySession.get(session.id) ?? [])) ids.add(session.id);
    }
    for (const [sessionId, runs] of runsBySession) {
      if (!listed.has(sessionId) && runs.some(runRunningInList)) ids.add(sessionId);
    }
    return ids;
  }, [structureVersion, runsState.runs]);

  /**
   * The desktop shell throttles hidden windows by default. That turns a
   * returning stream into one large burst and starves the delta batch timer
   * while the turn is running. Keep throttling off only while a Hermit turn is
   * generating; a paused run has no tokens to deliver, so it hands the power
   * saving back. Browsers have no bridge and simply do their own thing.
   */
  const anyRunGenerating = useMemo(
    () => Object.values(runsState.runs).some((run) => !run.ended && !run.paused),
    [runsState.runs],
  );
  useEffect(() => {
    desktopBridge?.setBackgroundBusy?.(anyRunGenerating);
  }, [anyRunGenerating]);
  useEffect(
    () => () => {
      desktopBridge?.setBackgroundBusy?.(false);
    },
    [],
  );

  // The activity view is rebuilt from the same source list; `nowMs` is read at
  // render time so a list refresh crossing midnight lands in the right group.
  // It lives here, not in the Sidebar, so the number slots resolve against
  // exactly the rows the window is showing.
  const activitySections = useMemo(
    () =>
      buildActivitySections({
        projects: projects,
        sessions: sessionsRef.current,
        runningSessionIds,
        nowMs: serverNowMs(),
        timeZone: serverTimeZone(),
      }),
    [projects, structureVersion, runningSessionIds],
  );

  /**
   * The order navigation follows: the list the sidebar is showing. Badges,
   * notifications and unread clearing keep using `sidebarSessionOrder`, which
   * also contains conversations the activity view hides (older than 7 days).
   */
  const activeViewSessionOrder = useMemo(
    () => (sidebarMode === 'activity' ? activitySessionOrder(activitySections) : sidebarSessionOrder),
    [sidebarMode, activitySections, sidebarSessionOrder],
  );

  // Holding the row's modifier reveals its slot number. The labels follow the
  // same effective bindings the handlers use, so a rebinding still matches.
  const sessionNumberHintState = useSessionNumberHints(primaryNumberTarget, shortcutState);
  const sessionShortcutHints = useMemo(() => {
    const hints = new Map<string, string>();
    activeViewSessionOrder.slice(0, 9).forEach((session, index) => {
      const label = sessionNumberHintState.labels[index];
      if (label) hints.set(session.id, label);
    });
    return hints;
  }, [activeViewSessionOrder, sessionNumberHintState.labels]);

  // A paused run still owns its session: it must be force-stopped before the
  // session can be deleted, even though it is not shown as running.
  const busySessionIds = useMemo(() => {
    const ids = new Set(runningSessionIds);
    for (const run of Object.values(runsState.runs)) {
      if (!run.ended && run.sessionId) ids.add(run.sessionId);
    }
    return ids;
  }, [runningSessionIds, runsState.runs]);

  const projectName = useMemo(() => {
    const project = projectForPath(projects, cwd);
    return project?.name || baseName(cwd);
  }, [projects, cwd]);

  // Which runtimes this machine can start, and whether each CLI is installed.
  // The picker only appears when there is a choice, so a single-runtime install
  // looks exactly as before.
  //
  // One failure must not hide Claude Code's entries for the rest of the page's
  // life: the list stays null (unknown, read as the Claude Code baseline) and
  // the retry effects below ask again when the socket comes back, the network
  // returns, or the page becomes visible. Those are one request per event, not
  // a poll.
  const backendsSeqRef = useRef(0);
  const refreshBackends = useCallback(async () => {
    const seq = ++backendsSeqRef.current;
    try {
      const result = await api.backends();
      if (seq === backendsSeqRef.current) setBackends(result.backends);
    } catch {
      // An older server has no such route, or the request failed mid-start.
      // Keep the list unknown rather than inventing a runtime; a later
      // connection or visibility change tries again.
    }
  }, []);

  useEffect(() => {
    void refreshBackends();
  }, [refreshBackends]);

  // The draft prompt pick is per window now. Drop the key an older build
  // persisted once, at startup; no other localStorage key is touched.
  useEffect(() => {
    try {
      localStorage.removeItem(LEGACY_DRAFT_PROMPT_KEY);
    } catch {
      /* ignore */
    }
  }, []);

  // The remembered runtime must still exist here: fall back to the first one
  // this machine can actually start. The old runtime's model, effort and
  // prompt pick do not carry over.
  useEffect(() => {
    if (!backends || backends.length === 0) return;
    if (backends.some((info) => info.backend === draftBackend && info.available)) return;
    const fallback = backends.find((info) => info.available);
    if (!fallback) return;
    setDraftBackend(fallback.backend);
    setDraftModel(undefined);
    setDraftEffort(undefined);
    setDraftFastMode(undefined);
    setDraftUltracode(undefined);
    setDraftSystemPromptPick(undefined);
  }, [backends, draftBackend]);

  // On load the draft starts on the account's last created runtime. This runs
  // once, when both answers are in; later drafts are seeded by `applyNewChat`,
  // and an explicit pick in this window always wins.
  useEffect(() => {
    if (draftBackendSeededRef.current || draftBackendPickedRef.current) return;
    if (!preferences || !backends || backends.length === 0) return;
    if (activeSessionRef.current) return;
    draftBackendSeededRef.current = true;
    const next = resolveDraftBackend(preferences, backends);
    if (next === draftBackend) return;
    setDraftBackend(next);
    setDraftModel(undefined);
    setDraftEffort(undefined);
    setDraftFastMode(undefined);
    setDraftUltracode(undefined);
    setDraftSystemPromptPick(undefined);
  }, [backends, draftBackend, preferences]);

  // A runtime goal outlives its run but not the window that watched its
  // events: the transcript only records the snapshots the runtime wrote into
  // the conversation, so an active or paused goal has to be asked for when a
  // conversation opens. `thread/goal/get` is a plain read — no thread load,
  // no writer lock — and an old server or a missing runtime simply means no
  // bar.
  //
  // The epoch tells the reducer whether a live event landed while this read
  // was on the wire. A reconnect bumps `helloSeq`, so a clear this window
  // missed offline is read back instead of staying on screen.
  const goalLiveEpochRef = useRef<Record<string, number>>({});
  goalLiveEpochRef.current = runsState.goalLiveEpoch;
  // Every hello starts a new connection generation. Catch up on the open
  // transcript here, after the render has updated the goal refs, so the fresh
  // detail request carries the new connection/epoch instead of being dropped.
  const helloSeqRef = useRef(runsState.helloSeq);
  useEffect(() => {
    if (runsState.helloSeq === helloSeqRef.current) return;
    helloSeqRef.current = runsState.helloSeq;
    if (isPageHidden()) {
      hiddenHelloDetailRef.current = true;
      return;
    }
    // One generation-bound reconcile covers the list, active content, state
    // and outline together; old-generation results cannot apply.
    void reconcile('hello');
    // The detail carries the transcript and task records, not the subagent
    // list. That list refreshes on SDK events, and every one of them was
    // missed while the socket was down.
    setSubagentVersion((value) => value + 1);
  }, [runsState.helloSeq, reconcile]);
  useEffect(() => {
    if (isPageHidden()) return;
    if (!activeSessionId || goalControlFor(backends, capabilitiesBackend) !== 'native') return;
    const epoch = goalLiveEpochRef.current[activeSessionId] ?? 0;
    const controller = new AbortController();
    let cancelled = false;
    void api
      .sessionGoal(activeSessionId, controller.signal)
      .then((result) => {
        if (cancelled) return;
        // The server resolved the session's own runtime. A draft backend that
        // has not caught up must not write a null goal onto a session whose
        // real runtime has no native goal at all.
        if (!result.native) return;
        dispatch({ type: 'goal-restore', sessionId: activeSessionId, goal: result.goal, epoch });
      })
      .catch(() => {
        /* a failed read leaves the transcript view as it was */
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeSessionId, capabilitiesBackend, backends, runsState.helloSeq, pageVisibleVersion]);

  useEffect(() => {
    if (!cwd) {
      setCapabilities(null);
      setCapabilitiesError(null);
      setCapabilitiesLoading(false);
      return;
    }
    let cancelled = false;
    setCapabilities(null);
    setCapabilitiesError(null);
    setCapabilitiesLoading(true);
    void api
      .capabilities(cwd, capabilitiesBackend, { warm: true })
      .then((result) => {
        if (cancelled) return;
        setCapabilities(result);
        setCapabilitiesError(null);
        setCapabilitiesLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setCapabilities(null);
        setCapabilitiesError(error instanceof Error ? error.message : String(error));
        setCapabilitiesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cwd, capabilitiesBackend]);

  useEffect(() => {
    // A partial scan omits rows it has not reached yet; treating those as gone
    // would rewrite the draft to another project before the user acts.
    if (loading || indexBuilding) return;
    // A project whose folder is gone can still be browsed for its history,
    // but it must not become the default for a new conversation.
    if (!activeProjectPath) {
      // With no conversation on screen the draft belongs where the last draft
      // started; a fresh window must not inherit whichever project sorts first.
      const remembered = activeSessionId ? null : loadNewChatProjectPath();
      const target = resolveNewChatTarget(projects, remembered);
      if (!target.path) {
        setNewChatFallback(null);
        return;
      }
      setActiveProjectPath(target.path);
      if (!activeSessionId) {
        setNewChatFallback(target.fallback ?? null);
        // Only a real fallback moves the memory. With no remembered path the
        // resolver just picks the first project, which is not the user's choice.
        if (target.fallback) saveNewChatProjectPath(target.path);
      }
      return;
    }
    const project = projectForPath(projects, activeProjectPath);
    if (!project) {
      // The remembered project disappeared from the list; move the draft to a
      // surviving one instead of opening it in a directory nothing describes.
      const target = resolveNewChatTarget(projects, activeProjectPath);
      if (target.path === activeProjectPath) return;
      setActiveProjectPath(target.path || null);
      if (!activeSessionId) {
        setNewChatFallback(target.path ? (target.fallback ?? null) : null);
        // The draft moved; remember where it actually landed so the next draft
        // does not fall back (and warn) a second time.
        if (target.path) saveNewChatProjectPath(target.path);
      }
      return;
    }
    // A restored draft can still name a worktree (or another member spelling)
    // whose directory has since been deleted. Never rewrite a live
    // conversation's cwd; only the new-chat target may fall back.
    if (activeSessionId) return;
    const unusable =
      project.exists === false ||
      (activeProjectPath !== project.path && project.missingPaths?.includes(activeProjectPath));
    if (!unusable) return;
    const target = resolveNewChatTarget(projects, activeProjectPath);
    if (target.path !== activeProjectPath) {
      setActiveProjectPath(target.path || null);
      setNewChatFallback(target.path ? (target.fallback ?? null) : null);
      if (target.path) saveNewChatProjectPath(target.path);
    }
  }, [loading, indexBuilding, projects, activeProjectPath, activeSessionId]);

  useEffect(() => {
    const summary = sessionDetailRef.current?.summary;
    if (!summary) return;
    // A detail that arrives after the reader left its conversation must not
    // drag the current draft (or the next one) back to that cwd.
    if (summary.id !== activeSessionRef.current) return;
    if (summary.projectPath !== activeProjectRef.current) {
      setActiveProjectPath(summary.projectPath);
    }
  }, [detail?.summary.id, detail?.summary.permissionMode]);

  useEffect(() => {
    const missing = missingSessionId;
    if (!missing) return;
    if (activeSessionRef.current !== missing) {
      clearMissing();
      return;
    }
    // A fresh session's jsonl is materialized lazily, after init. A 404 while
    // that run is alive is a write race, not a deleted session.
    const live = Object.values(runsRef.current.runs).some((run) => !run.ended && run.sessionId === missing);
    if (retryMissingDetail(missing, live)) {
      clearMissing();
      return;
    }
    // A live-only open keeps visible rows while its missing retry runs; once
    // those rows are gone the existing cleanup (toast / deselect) applies.
    if (openStateRef.current.phase === 'missing' && hasVisibleOpenContent(openStateRef.current)) {
      clearMissing();
      return;
    }
    const known = sessionsRef.current.some((session) => session.id === missing);
    if (!known) {
      activeSessionRef.current = null;
      setActiveSessionId(null);
      setDraftSystemPromptPick(undefined);
      setToast({ message: t`会话不存在或已被删除`, tone: 'error' }, 'chat');
    } else {
      setToast({ message: t`会话暂时无法加载，请稍后重试`, tone: 'error' }, 'chat');
    }
    clearMissing();
  }, [missingSessionId, structureVersion, retryMissingDetail]);

  // Stop retrying once the transcript on screen is the session we were waiting
  // for, or after the user moved to another conversation.
  useEffect(() => {
    const retry = missingRetryRef.current;
    if (!retry.id) return;
    const loaded = sessionDetailRef.current?.summary.id === retry.id;
    if (!loaded && retry.id === activeSessionId) return;
    if (retry.timer) window.clearTimeout(retry.timer);
    missingRetryRef.current = { id: '', attempt: 0, timer: null };
  }, [activeSessionId, sessionDetail?.summary.id]);

  useEffect(
    () => () => {
      const retry = missingRetryRef.current;
      if (retry.timer) window.clearTimeout(retry.timer);
    },
    [],
  );

  /**
   * Ids this client knows about but the sidebar does not show: archived
   * conversations, and conversations whose project was removed. They must not
   * hold the badge hostage — a number pointing at nothing is worse than none.
   */
  const invisibleIds = useMemo(
    () =>
      invisibleSessionIds(
        sessionsRef.current.map((session) => session.id),
        sidebarSessionOrder.map((session) => session.id),
      ),
    [structureVersion, sidebarSessionOrder],
  );
  invisibleIdsRef.current = invisibleIds;

  // The server owns the mark; every window and device derives the same set.
  const unreadSessionIds = useMemo(
    () =>
      new Set(
        sessionsRef.current
          .filter((session) => session.unreadAt && isUnreadVisible(session))
          .map((session) => session.id),
      ),
    [structureVersion, isUnreadVisible, tailConnection, unreadGateVersion],
  );

  // Attention = conversations waiting for an answer + conversations that
  // finished while the user was elsewhere. It drives the Dock badge and the
  // tab-title prefix; the set semantics live in `state/attention.ts`.
  const attentionIds = useMemo(
    () =>
      attentionSessionIds({
        sessions: sessionsRef.current,
        unread: [...unreadSessionIds],
        pendingCounts,
        queuedCounts,
        running: runningSessionIds,
        invisible: invisibleIds,
      }),
    [structureVersion, unreadSessionIds, pendingCounts, queuedCounts, runningSessionIds, invisibleIds],
  );
  const attentionCount = attentionIds.length;

  // A conversation that leaves the sidebar stops being unread, however it left.
  // Archive and project removal clear it on the server; this covers the one
  // case the server cannot see — a project hidden by the current visibility
  // mode while its transcript keeps being written.
  const clearingInvisible = useRef(new Set<string>());
  useEffect(() => {
    // Before the first list arrives every known id looks invisible; clearing
    // then would erase marks the user has not seen yet. A partial read-model
    // list is just as misleading: a session can be present before its project
    // is, so the sidebar drops it and it would look removed.
    if (loading || indexBuilding) return;
    if (projects.length === 0) return;
    if (invisibleIds.size === 0) return;
    for (const session of sessionsRef.current) {
      if (!session.unreadAt || !invisibleIds.has(session.id)) continue;
      const key = `${session.id}:${session.unreadAt}`;
      if (clearingInvisible.current.has(key)) continue;
      clearingInvisible.current.add(key);
      void api.setSessionUnread(session.id, false, session.unreadAt).then(
        () => clearingInvisible.current.delete(key),
        () => clearingInvisible.current.delete(key),
      );
    }
  }, [invisibleIds, structureVersion, loading, indexBuilding, projects.length]);

  useEffect(() => {
    const title = sessionSummary?.title || provisionalTitle || (activeSessionId ? t`会话` : viewRun ? t`新会话` : '');
    document.title = attentionCount > 0 ? `(${attentionCount}) ${title || 'Hermit'}` : title || 'Hermit';
  }, [sessionSummary?.title, provisionalTitle, activeSessionId, viewRun, attentionCount]);

  useEffect(() => {
    setAttentionBadge(attentionCount);
  }, [attentionCount]);

  /**
   * Clear the composer state a sent message carried. The caller passes the
   * session id the message was sent to: while a queued message settles, the
   * user may already have switched conversations, and the draft that belongs
   * to the old session is the one to clear.
   */
  const settleDraftAfterSend = (sessionId: string | null, compactTurn: boolean, sent: AttachmentState) => {
    const keptImages = compactTurn && sent.images.length > 0;
    if (keptImages) {
      // An images-only draft remains; the sync effect persists it for an
      // open session, and a new draft has no run-bound effect to do that.
      if (!sessionId) saveDraft({ text: '', images: sent.images, imageKeys: sent.imageKeys });
    } else {
      clearImages();
      if (sessionId) {
        clearComposerDraft(sessionId);
        syncDraftPresence(sessionId);
      } else {
        clearDraft();
      }
    }
    composerDirtyRef.current = keptImages;
  };

  /**
   * Re-read the project's capabilities after another window or the CLI wrote
   * settings. Only the project still on screen takes the result; the old list
   * stays usable when the request fails and the next run's init retries.
   */
  const refreshCapabilities = (project: string) => {
    void api
      .capabilities(project, capabilitiesBackend, { warm: true, refresh: true })
      .then((result) => {
        if (activeProjectRef.current === project) setCapabilities(result);
      })
      .catch(() => {});
  };

  /**
   * What the socket handler needs to decide and word a notification. Reads
   * only refs, so a memoized handler keeps working from an older render.
   */
  const notificationContext = (sessionId: string | null) => {
    const known = findSession(sessionId);
    const title = sessionNotificationTitle(known?.title || (sessionId ? '' : sessionTitleRef.current));
    const prefs = devicePrefsRef.current.values.notifications;
    const { hidden, away } = notificationGate({
      sessionId,
      activeSessionId: activeSessionRef.current,
      view: viewRef.current,
      transcriptVisible: transcriptVisibleRef.current,
      documentHidden: document.visibilityState === 'hidden',
      windowBlurred: typeof document.hasFocus === 'function' ? !document.hasFocus() : false,
    });
    // Another window may already be reading this conversation; this window
    // being away is not the same as the application being away.
    const awayGlobal = away && !(sessionId && isSessionWatchedNow(sessionId));
    return { title, prefs, hidden, awayGlobal };
  };

  /**
   * A `/goal` the runtime consumes itself. The declaration from `/api/backends`
   * can arrive after the command list; a runtime that offers `goal` in its
   * palette treats it as its own command, and both shipped runtimes drive goals
   * natively. The server is still the authority at the send boundary.
   */
  const isGoalTurn = useCallback(
    (text: string) =>
      isNativeGoalCommand(backends, capabilitiesBackend, text) ||
      (commands.some((command) => command.name.replace(/^\/+/, '') === 'goal') && /^\/goal(?:\s|$)/.test(text.trim())),
    [backends, capabilitiesBackend, commands],
  );

  const sendChat = useCallback(
    (text: string, options?: SendChatOptions) => {
      const trimmed = text.trim();
      const sentAttachments = attachmentsRef.current;
      const sentImages = sentAttachments.images;
      // A compact turn is the command alone. The draft's images stay in the
      // composer: sending the command does not consume them.
      const compactTurn = COMPACT_COMMAND.test(trimmed);
      const sessionId = activeSessionRef.current;
      // `/compact` and native goal controls are session operations, not a
      // prompt a new conversation can start with. Refuse before touching the
      // draft so its images and text stay in the composer.
      if (!sessionId && (compactTurn || isNativeGoalControlCommand(backends, capabilitiesBackend, trimmed))) {
        setToast(t`先打开一个会话`);
        return false;
      }
      // A native goal is also a command: its condition is text, so images and
      // session references have no meaning inside it. Refuse before anything
      // is sent and leave the draft intact.
      const goalTurn = isGoalTurn(trimmed);
      if (goalTurn && !options?.command) {
        const problem = goalDraftError(trimmed, sentImages.length > 0);
        if (problem) {
          setToast({ message: problem, tone: 'error' });
          return false;
        }
      }
      const attachments = options?.command || compactTurn ? [] : sentImages;
      if (!trimmed && attachments.length === 0) return false;
      const projectPath = activeProjectRef.current;
      // Commands and native goal controls are not ordinary prompts: they
      // neither show a delivery state nor get put back into the composer.
      const trackDelivery =
        !options?.command && !compactTurn && !isNativeGoalControlCommand(backends, capabilitiesBackend, trimmed);
      if (!projectPath) {
        setToast(t`先选择一个项目`);
        return false;
      }
      if (!onlineRef.current) {
        setToast(connectionKeepInputToast(connectionStatusRef.current));
        return false;
      }
      // The first turn fixes where this draft really runs (a restored draft can
      // name a worktree); later drafts remember that directory, not the
      // conversation the reader happened to open.
      if (!sessionId) saveNewChatProjectPath(projectPath);
      if (trimmed === '/branch' || trimmed.startsWith('/branch ')) {
        if (!sessionId) {
          setToast(t`先打开一个会话再分叉`);
          return false;
        }
        const title = trimmed.replace(/^\/branch\s*/, '').trim();
        if (!options?.preserveInput) {
          clearComposerInput();
          settleDraftAfterSend(sessionId, false, { images: [], imageKeys: [] });
        }
        forkRef.current(title || undefined);
        return true;
      }
      if (trimmed === '/cd' || trimmed.startsWith('/cd ')) {
        setToast(t`请到底部终端执行 /cd；Hermit 会按新目录自动归类会话`);
        return false;
      }
      cancelRestoreRef.current('reader');
      cancelNavJumpRef.current('send');
      const runId = uid();
      // One uuid, three consumers: the server stamps it on the jsonl user row,
      // the live echo reuses it as the turn id, and the optimistic bubble below
      // is the same item.
      const turnUuid = uid();
      // After a client-side plan handoff the server already resolved the exit
      // target; this turn is an ordinary one even if `chatMode` has not yet
      // re-rendered to `normal`.
      const planTurn = chatMode === 'plan' && !options?.afterPlanExit;
      const effectiveMode: PermissionMode = planTurn ? 'plan' : permissionMode;
      const model = selectedModel ?? undefined;
      const sent = sendRef.current({
        type: 'run',
        runId,
        sessionId,
        // A draft picks its runtime here; an existing session keeps the one it
        // was created with, so the field is never sent for it.
        ...(sessionId ? {} : { backend: draftBackend }),
        cwd: projectPath,
        text: trimmed,
        uuid: turnUuid,
        permissionMode: effectiveMode,
        ...(planTurn ? { planBaseMode: permissionMode } : {}),
        ...(attachments.length > 0 ? { images: attachments.map((image) => image.id) } : {}),
        ...(model ? { model } : {}),
        effort: selectedEffort,
        fastMode: selectedFastMode,
        ultracode: selectedUltracode,
        ...(sessionId || !draftPromptPick ? {} : { systemPromptId: draftPromptPick }),
      });
      if (!sent) {
        setToast(connectionKeepInputToast(connectionStatusRef.current));
        return false;
      }
      if (trackDelivery) {
        recordInFlightSend(inFlightSendsRef.current, {
          runId,
          itemId: turnUuid,
          sessionId,
          text: trimmed,
          images: sentImages,
          sentAt: Date.now(),
        });
      }
      // The user stopped typing to send: the next frame belongs to the stream.
      clearComposerTyping();
      dispatch({
        type: 'local-run',
        runId,
        uuid: turnUuid,
        sessionId,
        cwd: projectPath,
        text: trimmed,
        images: attachments,
        permissionMode: effectiveMode,
        ...(planTurn ? { planBaseMode: permissionMode } : {}),
        ...(model ? { model } : {}),
        effort: selectedEffort,
        fastMode: selectedFastMode,
        ultracode: selectedUltracode,
        ...(trackDelivery ? { delivery: 'sending' as const } : {}),
      });
      if (!sessionId) {
        invalidateDraftReconcile();
        draftRef.current = {
          runId,
          cwd: projectPath,
          backend: draftBackend,
          sentText: trimmed,
          sentImages: attachments,
          itemId: turnUuid,
          expectsUserRow: !goalTurn && !options?.command,
          sentAt: serverNowMs(),
          knownSessionIds: sessionsRef.current.map((session) => session.id),
        };
        setDraftRunId(runId);
      }
      followBottomIntent();
      if (!options?.preserveInput) {
        clearComposerInput();
        // A compact turn carried no attachments, so the draft keeps its images.
        settleDraftAfterSend(sessionId, compactTurn, sentAttachments);
      }
      return true;
    },
    [
      chatMode,
      permissionMode,
      selectedModel,
      selectedEffort,
      selectedFastMode,
      selectedUltracode,
      draftBackend,
      // Only an explicit pick that belongs to this runtime rides with the
      // send; without one the server resolves the current new-conversation
      // default when the run starts.
      draftPromptPick,
      syncDraftPresence,
      followBottomIntent,
      clearComposerInput,
      backends,
      capabilitiesBackend,
      isGoalTurn,
      invalidateDraftReconcile,
    ],
  );

  sendChatRef.current = sendChat;

  /**
   * A run the server refused never happened. Drop the optimistic bubble and
   * put the text back, the way the CLI leaves a rejected prompt in the editor.
   * Only fills an empty composer so a newer draft wins, and only in the window
   * that sent it: another window gets the message without a stray draft.
   */
  const restoreRejectedRun = useCallback(
    (runId: string, message: string, actions?: ToastContent['actions']) => {
      const run = clientStores.runs.getRun(runId);
      const sent = run?.items.find((item): item is Extract<Item, { kind: 'user' }> => item.kind === 'user');
      // The error can arrive after the user switched conversations; never paste
      // the rejected text into a different one.
      const stillViewing = run?.sessionId
        ? activeSessionRef.current === run.sessionId
        : draftRef.current?.runId === runId;
      // A compact turn deliberately keeps the composer's images, so a non-empty
      // composer no longer means the draft changed after sending. Restore the
      // text unless the rejected item carried images that are already back.
      const sentImages = sent?.images ?? [];
      const canRestore = attachmentsRef.current.images.length === 0 || sentImages.length === 0;
      const isGoalClear = sent?.text.trim() === '/goal clear';
      if (run?.local && sent && stillViewing && !inputRef.current.trim() && canRestore && !isGoalClear) {
        composerDirtyRef.current = true;
        applyComposerText(sent.text);
        if (sentImages.length > 0 && attachmentsRef.current.images.length === 0) {
          updateAttachments(() => reconcileAttachments(sentImages));
        }
      }
      if (draftRef.current?.runId === runId) {
        invalidateDraftReconcile();
        draftRef.current = null;
        setDraftRunId(null);
      }
      setToast({ message, tone: 'error', ...(actions ? { actions } : {}) }, 'chat');
    },
    [applyComposerText, clientStores, invalidateDraftReconcile],
  );

  const repairPromptBinding = useCallback(
    async (sessionId: string) => {
      try {
        await api.clearSessionPromptBinding(sessionId);
        await refreshList();
        setToast(t`已清除损坏的提示词绑定，可以重新发送`, 'chat');
      } catch (error) {
        setToast({ message: error instanceof Error ? error.message : String(error), tone: 'error' }, 'chat');
      }
    },
    [refreshList, setToast],
  );

  const promptRepairActions = useCallback(
    (code: string | undefined, sessionId: string | null | undefined): ToastContent['actions'] | undefined => {
      if (!sessionId || !promptBindingNeedsRepair(code)) return undefined;
      return [
        {
          label: code === 'system_prompt_binding_write_failed' ? t`清除写入失败的绑定` : t`清除损坏的绑定`,
          onClick: () => void repairPromptBinding(sessionId),
        },
      ];
    },
    [repairPromptBinding],
  );

  const queueCommand = useCallback(
    (command: string) => {
      const target = activeSessionRef.current;
      const current = target ? activeRunForSession(runsState, target) : draftRun;
      if (current && !current.ended) {
        // A command replaces the run, so it takes the background tasks with it;
        // an interrupt alone would leave the session busy with nothing to run
        // the command in.
        if (!sendRef.current({ type: 'abort', runId: current.runId, hard: true })) {
          notifyConnectionRequired();
          return;
        }
        queuedCommandRef.current = command;
        setToast(t`正在停止当前运行，随后执行命令`);
        return;
      }
      sendChatRef.current(command, { preserveInput: true, command: true });
    },
    [draftRun, runsState, notifyConnectionRequired],
  );

  /**
   * Resume a runtime-native goal. With a run in flight the command is steered
   * into it: the driver applies the goal and lets the current turn finish, so
   * resuming never cuts work the reader started. With no run the command opens
   * one, like any other command.
   */
  const continueNativeGoal = useCallback(() => {
    const sessionId = activeSessionRef.current;
    const current = sessionId ? activeRunForSession(runsState, sessionId) : draftRun;
    if (!sessionId || !current || current.ended) {
      queueCommand('/goal resume');
      return;
    }
    const cwd = current.cwd || activeProjectRef.current;
    if (!cwd) return;
    const sent = sendRef.current({
      type: 'interject',
      clientId: uid(),
      sessionId,
      cwd,
      text: '/goal resume',
      permissionMode: chatMode === 'plan' ? 'plan' : permissionMode,
      ...(chatMode === 'plan' ? { planBaseMode: permissionMode } : {}),
      ...(selectedModel ? { model: selectedModel } : {}),
      effort: selectedEffort,
      fastMode: selectedFastMode,
      ultracode: selectedUltracode,
      mode: 'now',
    });
    if (!sent) setToast(connectionRetryToast(connectionStatusRef.current));
  }, [
    draftRun,
    runsState,
    queueCommand,
    chatMode,
    permissionMode,
    selectedModel,
    selectedEffort,
    selectedFastMode,
    selectedUltracode,
  ]);

  // Stream deltas are folded into one dispatch per window. 32ms is below what
  // the eye resolves, and a timer (unlike an animation frame) still fires while
  // the window is hidden, so a backgrounded tab never holds a half-written row.
  // While a keystroke landed recently, the window stretches: the composer has
  // its own text now, but the transcript re-render still competes with the key.
  const pendingDeltas = useRef<ServerMsg[]>([]);
  const deltaTimer = useRef<number | null>(null);
  const flushBlockDeltas = useCallback(() => {
    if (deltaTimer.current !== null) {
      window.clearTimeout(deltaTimer.current);
      deltaTimer.current = null;
    }
    const messages = pendingDeltas.current;
    if (messages.length === 0) return;
    pendingDeltas.current = [];
    dispatch({ type: 'events', messages });
  }, []);

  // A hidden window may have been throttled, so its timer has not run and a
  // backlog is waiting. Returning to the window applies it at once instead of
  // letting the next 32ms tick (or the next delta) reveal a stale transcript.
  useEffect(() => {
    const resume = () => {
      if (document.visibilityState === 'hidden') return;
      flushBlockDeltas();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', resume);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', resume);
    };
  }, [flushBlockDeltas]);

  // Chunked full-state replacement for live runs after a slow-connection
  // drop or reconnect. Assemblies are keyed by the client-minted resync id;
  // the run mapping holds only the in-flight request, while queued and
  // busy-retrying runs live in the scheduler so the server's per-connection
  // concurrency limit is respected.
  const resyncAssemblies = useRef(new Map<string, { state: RunResyncAssembly; timer: number | null }>());
  const resyncByRun = useRef(new Map<string, string>());
  const serverSupportsResync = useRef(false);
  const serverSupportsTailRef = useRef(false);
  const clientCapabilitiesRef = useRef(BASE_CLIENT_CAPABILITIES);
  const resyncQueueRef = useRef<RunResyncQueue | null>(null);
  // Hidden pages defer these reads to the single visible catch-up instead of
  // issuing list/detail/subagent/outline requests in the background.
  const hiddenTurnEndsRef = useRef(new Map<string, { answered: boolean; runIds: string[] }>());
  const hiddenHelloDetailRef = useRef(false);
  const hiddenHelloFetchRef = useRef(false);
  const hiddenDraftReconcileRef = useRef<{ draft: DraftOwner; revision: number } | null>(null);
  const hiddenMissingRetryRef = useRef<{ id: string; live: boolean } | null>(null);
  const catchUpTimerRef = useRef<number | null>(null);
  const catchUpNeededRef = useRef(false);

  const clearResync = useCallback((resyncId: string): string | undefined => {
    const entry = resyncAssemblies.current.get(resyncId);
    if (!entry) return undefined;
    if (entry.timer !== null) window.clearTimeout(entry.timer);
    resyncAssemblies.current.delete(resyncId);
    const runId = entry.state.runId;
    if (runId && resyncByRun.current.get(runId) === resyncId) {
      resyncByRun.current.delete(runId);
      return runId;
    }
    return undefined;
  }, []);

  const startRunResync = useCallback(
    (runId: string): boolean => {
      if (!serverSupportsResync.current) return false;
      if (resyncByRun.current.has(runId)) return true;
      const resyncId = uid();
      resyncByRun.current.set(runId, resyncId);
      if (!sendProtocolRef.current({ type: 'run_resync', runId, resyncId })) {
        resyncByRun.current.delete(runId);
        return false;
      }
      const state: RunResyncAssembly = { ...emptyRunResyncAssembly(), resyncId, runId };
      const timer = window.setTimeout(() => {
        const entry = resyncAssemblies.current.get(resyncId);
        if (!entry) return;
        entry.timer = null;
        const cleared = clearResync(resyncId);
        sendProtocolRef.current({ type: 'run_resync_cancel', resyncId });
        if (cleared) resyncQueueRef.current?.done(cleared);
      }, RUN_RESYNC_TIMEOUT_MS + 1_000);
      resyncAssemblies.current.set(resyncId, { state, timer });
      return true;
    },
    [clearResync],
  );

  if (resyncQueueRef.current === null) {
    resyncQueueRef.current = new RunResyncQueue({ start: (runId) => startRunResync(runId) });
  }

  const requestRunResync = useCallback((runId: string, options?: { priority?: boolean }) => {
    if (!serverSupportsResync.current) return;
    resyncQueueRef.current?.request(runId, options);
  }, []);

  /**
   * Wake the approval waiting on `exit_plan`. The server answers a success
   * with `session_mode` and a failure with a session-scoped error; either one
   * settles the wait, so the card never sticks on its loading state.
   */
  const settlePlanExit = useCallback((sessionId: string, error?: Error) => {
    const waiter = planExitWaiters.current.get(sessionId);
    if (!waiter) return;
    planExitWaiters.current.delete(sessionId);
    window.clearTimeout(waiter.timer);
    if (error) waiter.reject(error);
    else waiter.resolve();
  }, []);

  /**
   * The connection dropped: put every unconfirmed ordinary send back into the
   * composer (or the target draft store when the user has since switched
   * away), release its draft lock and drop the optimistic run. With no
   * record there is nothing to restore and this does nothing.
   */
  const recoverInFlightSends = useCallback(
    (recovering = false) => {
      const records = takeInFlightSends(inFlightSendsRef.current);
      if (records.length === 0) return;
      const runIds: string[] = [];
      let draft = 0;
      let restoredToComposer = 0;
      for (const record of records) {
        runIds.push(record.runId);
        const activeSessionId = activeSessionRef.current;
        const isCurrentView =
          record.sessionId === null ? activeSessionId === null : activeSessionId === record.sessionId;
        if (isCurrentView) {
          restoredToComposer += 1;
          composerDirtyRef.current = true;
          const merged = mergeRestoredComposer(inputRef.current, attachmentsRef.current, record);
          if (merged.text !== inputRef.current) applyComposerText(merged.text);
          if (merged.attachments !== attachmentsRef.current) updateAttachments(() => merged.attachments);
        } else {
          draft += 1;
          if (record.sessionId) {
            const stored = getComposerDraft(record.sessionId);
            saveComposerDraft(record.sessionId, mergeRestoredDraft(stored, record));
            syncDraftPresence(record.sessionId);
          } else {
            saveDraft(mergeRestoredDraft(loadDraft(), record));
          }
        }
        if (draftRef.current?.runId === record.runId) {
          invalidateDraftReconcile();
          draftRef.current = null;
          setDraftRunId(null);
        }
        dispatch({ type: 'drop-run', runId: record.runId });
      }
      // Identifiers and counts only; prompt text, images and draft bodies stay local.
      logClientEvent('info', 'delivery_disconnected', {
        runIds: runIds.join(','),
        draft,
        restoredToComposer,
      });
      setToast(connectionRestoreToast(recovering && isTransientRecovery('recovering')), 'global');
    },
    [applyComposerText, dispatch, invalidateDraftReconcile, setToast, syncDraftPresence, updateAttachments],
  );

  /**
   * Remember a turn that ended while hidden without starting hidden-period
   * reads or timers. The queue is bounded per session and overall; the visible
   * catch-up refreshes the list once and settles the active conversation.
   */
  const recordHiddenTurnEnd = useCallback((sessionId: string, runIds: (string | undefined)[], answered: boolean) => {
    const pending = hiddenTurnEndsRef.current;
    const previous = pending.get(sessionId);
    const mergedRunIds = previous?.runIds ?? [];
    for (const runId of runIds) {
      if (runId && !mergedRunIds.includes(runId)) mergedRunIds.push(runId);
    }
    if (mergedRunIds.length > 64) mergedRunIds.splice(0, mergedRunIds.length - 64);
    pending.delete(sessionId);
    pending.set(sessionId, { answered: previous?.answered === true || answered, runIds: mergedRunIds });
    if (pending.size > 8) {
      const oldest = pending.keys().next().value;
      if (oldest !== undefined) pending.delete(oldest);
    }
  }, []);

  /**
   * Settle a finished turn once it is safe to read: sync the list/detail,
   * fold client-only notices into the window and release the ended runs. A
   * hidden page defers this to the visible catch-up, where the list refresh
   * already runs once, so several hidden turns collapse into one detail read.
   */
  const finishEndedTurn = useCallback(
    (
      sessionId: string,
      runIds: (string | undefined)[],
      answered: boolean,
      options?: { listSignal?: boolean; force?: boolean },
    ) => {
      if (isPageHidden()) {
        recordHiddenTurnEnd(sessionId, runIds, answered);
        return;
      }
      if (options?.listSignal !== false) sessionsChanged([sessionId]);
      if (activeSessionRef.current !== sessionId) return;
      const refresh = answered ? reloadDetail(sessionId) : refreshDetail(undefined, options?.force === true);
      void refresh.then((next) => {
        if (!next) return;
        for (const runId of runIds) {
          if (!runId) continue;
          const run = clientStores.runs.getRun(runId);
          if (!run) continue;
          // A failed turn's reason lives only on the run (`TurnMeta`): the
          // transcript has no error field. Keep the run; it is cleared when the
          // next turn ends or the page reconnects.
          if (run.error) continue;
          // A turn may end on a client-only notice (a codex runtime row), so
          // the gate is the last row the transcript writes.
          const last = lastServerRow(run.items, run.currentTurnId);
          if (!last) continue;
          const nextRows = clientStores.transcript.getStructure()?.rows ?? [];
          if (nextRows.some((row) => row.id === last.id)) {
            // The transcript now carries this run's last row, so its turn ids
            // are final: if the live turn is still missing, a harness failed to
            // alias its runtime id and the turn rendered twice until this
            // refresh landed.
            let liveTurnId: string | undefined = run.currentTurnId;
            if (!liveTurnId) {
              for (let i = run.items.length - 1; i >= 0; i -= 1) {
                const item = run.items[i];
                if (item.kind === 'assistant' && item.turnId) {
                  liveTurnId = item.turnId;
                  break;
                }
              }
            }
            if (isDevBuild && liveTurnId && !nextRows.some((row) => row.turnId === liveTurnId)) {
              console.warn(`[turn-identity] ${sessionId} transcript is missing the live turn ${liveTurnId}`);
            }
            // Client-only notices have ids the server never writes; fold them
            // into the window before the run that carries them goes away.
            keepRunNotices(sessionId, run.items);
            dispatch({ type: 'drop-run', runId });
          }
        }
      });
    },
    [
      activeSessionRef,
      clientStores,
      dispatch,
      keepRunNotices,
      recordHiddenTurnEnd,
      refreshDetail,
      reloadDetail,
      sessionsChanged,
    ],
  );

  const handleServerMessage = useCallback(
    (message: ServerMsg) => {
      // Stream deltas are the only per-token traffic. Fold one frame window
      // into one reducer action; every other message flushes the queue first,
      // so a batch never overtakes a tool input, a block end or a turn end.
      if (message.type === 'block_delta') {
        pendingDeltas.current.push(message);
        if (deltaTimer.current === null) {
          deltaTimer.current = window.setTimeout(
            () => {
              deltaTimer.current = null;
              flushBlockDeltas();
            },
            isComposerTypingRecently() ? TYPING_DELTA_FLUSH_MS : DELTA_FLUSH_MS,
          );
        }
        return;
      }
      flushBlockDeltas();
      if (isPageHidden()) {
        // High-frequency list/activity/tail/subagent signals wait for the
        // visible catch-up; decisions and run-lifecycle frames still flow.
        if (message.type === 'sessions_changed' || message.type === 'session_activity') return;
        if (
          message.type === 'session_tail_ack' ||
          message.type === 'session_tail' ||
          message.type === 'session_tail_skip' ||
          message.type === 'session_tail_state' ||
          message.type === 'session_state_watch_ack'
        ) {
          return;
        }
        if (message.type === 'subagents_changed' || message.type === 'subagent_event') return;
      }
      // In-flight sends belong to one connection: a new hello clears any
      // leftovers without reconciliation, and a matching echo, any status,
      // the turn ending or the run leaving confirm/clear the record.
      if (message.type === 'hello') {
        clearInFlightSends(inFlightSendsRef.current);
      } else if (message.type === 'user_item') {
        confirmInFlightSend(inFlightSendsRef.current, message.runId, message.item.id);
      } else if (message.type === 'run_status' || message.type === 'turn_end' || message.type === 'run_removed') {
        confirmInFlightSend(inFlightSendsRef.current, message.runId);
      }
      if (message.type === 'session_tail_ack') {
        applyTailAck(message);
        return;
      }
      if (message.type === 'session_tail') {
        applyTailFrame(message);
        return;
      }
      if (message.type === 'session_tail_skip') {
        applyTailSkip(message);
        return;
      }
      if (message.type === 'session_tail_state') {
        applyTailState(message);
        return;
      }
      if (message.type === 'session_state_watch_ack') {
        applyStateWatchAck(message);
        return;
      }
      if (isRunResyncServerFrame(message)) {
        const entry = resyncAssemblies.current.get(message.resyncId);
        if (!entry) return;
        const result = applyRunResyncFrame(entry.state, message);
        if (!result.ok) {
          const runId = result.state.runId ?? entry.state.runId;
          const cleared = clearResync(message.resyncId);
          if (message.type !== 'run_resync_error') {
            sendProtocolRef.current({ type: 'run_resync_cancel', resyncId: message.resyncId });
            logClientEvent('warn', 'ws_resync_rejected', { code: result.code });
          }
          const release = cleared ?? runId ?? undefined;
          if (release) {
            if (result.code === 'resync_busy') resyncQueueRef.current?.busy(release);
            else resyncQueueRef.current?.done(release);
          }
          return;
        }
        if (result.state.status === 'committed' && result.payload) {
          const runId = result.payload.run.runId;
          clearResync(message.resyncId);
          dispatch({ type: 'run-resync', payload: result.payload });
          applyOwnedDraftSnapshot(result.payload.run, 'run_resync');
          resyncQueueRef.current?.done(runId);
          return;
        }
        entry.state = result.state;
        return;
      }
      if (message.type === 'run_snapshot') {
        const draftRunIdAtSnapshot = draftRef.current?.runId;
        const draftSnapshot = draftRunIdAtSnapshot
          ? message.runs.find((snapshot) => snapshot.runId === draftRunIdAtSnapshot)
          : undefined;
        dispatch({ type: 'run-snapshot', runs: message.runs });
        if (draftSnapshot) applyOwnedDraftSnapshot(draftSnapshot, 'run_snapshot');
        if (serverSupportsResync.current) {
          for (const target of snapshotRunResyncTargets(message.runs)) {
            requestRunResync(target.runId, { priority: target.priority });
          }
        }
        return;
      }
      if (message.type === 'hello') {
        const helloCount = ++helloMessageCountRef.current;
        // A new socket starts with no resync in flight on the server; discard
        // assemblies and pending/retrying requests from the previous
        // connection before requesting fresh ones. Clearing the queue must
        // not pump a stale request onto the new socket.
        resyncQueueRef.current?.clear();
        for (const id of [...resyncAssemblies.current.keys()]) clearResync(id);
        resyncByRun.current.clear();
        serverSupportsResync.current = Array.isArray(message.capabilities) && message.capabilities.includes('resync');
        const tailEpoch =
          typeof message.orderEpoch === 'string' && message.orderEpoch.length > 0 ? message.orderEpoch : null;
        const tailSupported =
          tailEpoch !== null &&
          Array.isArray(message.capabilities) &&
          message.capabilities.includes(SESSION_TAIL_CAPABILITY);
        serverSupportsTailRef.current = tailSupported;
        serverSupportsOriginRunRef.current =
          Array.isArray(message.capabilities) && message.capabilities.includes(SESSION_ORIGIN_RUN_CAPABILITY);
        const boundedDetailSupported =
          Array.isArray(message.capabilities) && message.capabilities.includes(SESSION_BOUNDED_DETAIL_CAPABILITY);
        const stateWatchSupported =
          Array.isArray(message.capabilities) && message.capabilities.includes(SESSION_STATE_WATCH_CAPABILITY);
        lastHelloRevisionRef.current = message.revision;
        clientCapabilitiesRef.current = negotiatedClientCapabilities(message.capabilities);
        setTailConnection({
          epoch: tailEpoch,
          supported: tailSupported,
          online: true,
          connGen: connectionRef.current.connGen,
          boundedDetail: boundedDetailSupported,
          stateWatch: stateWatchSupported,
        });
        setTailHelloVersion((value) => value + 1);
        syncServerClock(message.serverTime, message.timeZone);
        const draftAtHello = draftRef.current;
        const draftSnapshotAtHello = draftAtHello
          ? message.runs.find((snapshot) => snapshot.runId === draftAtHello.runId)
          : undefined;
        const draftDecisionAtHello = draftAtHello ? classifyDraftSnapshot(draftSnapshotAtHello) : null;
        invalidateDraftReconcile();
        dispatch({ type: 'hello', message });
        if (draftAtHello) {
          if (draftDecisionAtHello?.kind === 'promote') {
            promoteDraftSession(draftAtHello.runId, draftDecisionAtHello.sessionId, draftAtHello.cwd, 'hello');
          } else if (draftDecisionAtHello?.kind === 'rollback' && draftSnapshotAtHello) {
            rollbackDraftFromSnapshot(draftSnapshotAtHello, draftDecisionAtHello);
          } else if (
            draftDecisionAtHello?.kind === 'missing' &&
            draftRef.current?.runId === draftAtHello.runId &&
            !activeSessionRef.current
          ) {
            if (isPageHidden()) hiddenDraftReconcileRef.current = { draft: draftAtHello, revision: message.revision };
            else startDraftReconcile(draftAtHello, message.revision, 'hello');
          }
        }
        observeServerHello(message.revision);
        if (message.preferences) applyServerPreferences(message.preferences, 'hello');
        // Anything that changed while the socket was down (a phone paired,
        // left, or was revoked) is only known now.
        setDevicesRevision((value) => value + 1);
        if (isPageHidden()) {
          hiddenHelloFetchRef.current = true;
        } else {
          void refreshList({ revision: message.revision });
          // Another window may have edited the prompt library while the socket
          // was down; the picker must show the current list. The first hello
          // reuses the mount-time read unless that read failed.
          if (helloNeedsSystemPromptRefresh(helloCount, systemPromptsFetchStateRef.current)) {
            void refreshSystemPrompts();
          }
        }
        // Reconnected: catch up on what was written while the socket was down
        // instead of reloading a transcript that is almost all unchanged. The
        // catch-up runs in the helloSeq effect below so its goal stamp reads
        // the new connection/epoch after this render commits.
        if (serverSupportsResync.current) {
          const targets = helloRunResyncTargets(
            message.runs,
            activeSessionRef.current,
            (runId) => runsRef.current.runs[runId]?.local === true,
          );
          for (const target of targets) {
            requestRunResync(target.runId, { priority: target.priority });
          }
        }
        const interrupted = message.interrupted ?? [];
        if (interrupted.some((entry) => entry.sessionId === activeSessionRef.current)) {
          setToast({ message: t`上次生成因服务端重启中断`, tone: 'error' }, 'chat');
        }
        return;
      }
      if (message.type === 'preferences_changed') {
        applyServerPreferences(message.preferences, 'external');
        return;
      }
      if (message.type === 'system_prompts_update') {
        // Only written through a healthy store, so `corrupt` no longer applies.
        // Invalidate any GET that was already in flight when this write landed.
        systemPromptsSeqRef.current += 1;
        setSystemPrompts({ backend: 'claude-code', prompts: message.prompts });
        return;
      }
      if (message.type === 'extensions_changed') {
        // A runtime wrote extension or settings state through Hermit. The
        // window that made the write already applied the response; every
        // other window refetches the settings page and extension container.
        if (message.origin === clientId) return;
        setSettingsRevision((value) => value + 1);
        const project = activeProjectRef.current;
        if (project && message.backend === capabilitiesBackend) {
          refreshCapabilities(project);
        }
        return;
      }
      if (message.type === 'claude_settings_changed') {
        // A settings file can add, remove or rename models without a turn, and
        // CLI-facing editors write it outside Hermit. Re-read the
        // capabilities for the project on screen so the model menu does not
        // wait for the next init.
        const project = activeProjectRef.current;
        const affectsModels = message.scope === 'user' || (message.cwd !== null && message.cwd === project);
        if (project && affectsModels) {
          refreshCapabilities(project);
        }
        // Another tab (or the CLI-facing editor) wrote a settings file; the
        // settings page refetches the merged view instead of polling. This tab's
        // own writes are skipped: it already applied the result, and re-reading
        // would re-run the resolver (and a broken file's probe) for nothing.
        if (message.origin === clientId) return;
        setSettingsRevision((value) => value + 1);
        return;
      }
      if (message.type === 'devices_changed') {
        // Pairing, rename, revoke, a socket opening or closing: the settings
        // page refetches its list instead of polling or asking for a refresh.
        setDevicesRevision((value) => value + 1);
        return;
      }
      if (message.type === 'queue_ack') {
        const pending = pendingInterjects.current.get(message.clientId);
        pendingInterjects.current.delete(message.clientId);
        const pendingClear =
          goalClearPendingRef.current?.clientId === message.clientId ? goalClearPendingRef.current : null;
        if (pendingClear) goalClearPendingRef.current = null;
        if (message.error) {
          if (pending) {
            composerDirtyRef.current = true;
            applyComposerText(pending.text);
            updateAttachments(() => pending.attachments);
          }
          const actions = promptRepairActions(message.code, message.sessionId);
          setToast(
            {
              message: errorText(message.code, message.error, message.detail),
              tone: 'error',
              ...(actions ? { actions } : {}),
            },
            'chat',
          );
          // A goal clear sent into a run that ended (or refused it) falls back
          // to an idle run without touching the composer draft.
          if (pendingClear && activeSessionRef.current === pendingClear.sessionId) {
            window.setTimeout(() => {
              sendChatRef.current('/goal clear', { preserveInput: true, command: true });
            }, 0);
          }
        }
        return;
      }
      if (message.type === 'run_interrupted') {
        dispatch({ type: 'event', message });
        if (activeSessionRef.current === message.sessionId) {
          setToast({ message: t`上次生成因服务端重启中断`, tone: 'error' }, 'chat');
        }
        return;
      }
      if (message.type === 'subagents_changed') {
        // Another app owns this session and wrote a subagent transcript; this
        // instance sees no SDK events for it. Refetch only the open list.
        if (message.sessionId === activeSessionRef.current) {
          setSubagentVersion((value) => value + 1);
        }
        return;
      }
      if (message.type === 'session_mode') {
        // The server owns the mode; patch the cached summary before the run
        // reducer so the composer effect never falls back to a stale value.
        patchSessionLocal(message.sessionId, {
          permissionMode: message.permissionMode,
          planBaseMode: message.planBaseMode ?? null,
        });
        dispatch({ type: 'event', message });
        // A plan handoff left plan mode; the stored target is now authoritative.
        if (message.permissionMode !== 'plan') settlePlanExit(message.sessionId);
        return;
      }
      if (message.type === 'session_activity') {
        applyServerActivity(message.sessionId, message.activity);
        return;
      }
      if (message.type === 'sessions_changed') {
        setSessionsRevision((value) => value + 1);
        sessionsChanged(message.ids, message.revision);
        const active = activeSessionRef.current;
        // Named ids are confirmed transcript content changes; empty ids are a
        // list/runtime-state signal only. Never fetch content for empty ids:
        // the open window stays as is until the reader asks or a real change
        // names its session.
        if (active && message.ids.includes(active) && !(isTailActive() && isTailConfirmed(active))) {
          void refreshDetail(active);
        }
        return;
      }
      if (message.type === 'session_deleted') {
        dispatch({ type: 'event', message });
        clearComposerDraft(message.sessionId);
        syncDraftPresence(message.sessionId);
        if (activeSessionRef.current === message.sessionId) {
          activeSessionRef.current = null;
          setActiveSessionId(null);
          setDraftSystemPromptPick(undefined);
          setToast({ message: t`当前会话已被删除`, tone: 'error' }, 'chat');
        }
        removeSessionLocal(message.sessionId);
        return;
      }
      if (message.type === 'side_started') {
        setSideChats((prev) => {
          const current = prev[message.sessionId];
          if (!current || current.activeRequestId !== message.requestId) return prev;
          return { ...prev, [message.sessionId]: { ...current, pending: true } };
        });
        return;
      }
      if (message.type === 'side_delta') {
        setSideChats((prev) => {
          let changed = false;
          const next: Record<string, SideChatState> = { ...prev };
          for (const [sessionId, chat] of Object.entries(prev)) {
            if (chat.activeRequestId !== message.requestId) continue;
            next[sessionId] = {
              ...chat,
              messages: chat.messages.map((entry) =>
                entry.id === message.requestId ? { ...entry, text: entry.text + message.text } : entry,
              ),
            };
            changed = true;
          }
          return changed ? next : prev;
        });
        return;
      }
      if (message.type === 'side_done') {
        setSideChats((prev) => {
          let changed = false;
          const next: Record<string, SideChatState> = { ...prev };
          for (const [sessionId, chat] of Object.entries(prev)) {
            if (chat.activeRequestId !== message.requestId) continue;
            next[sessionId] = {
              ...chat,
              pending: false,
              activeRequestId: null,
              messages: chat.messages.map((entry) =>
                entry.id === message.requestId
                  ? {
                      ...entry,
                      text: message.text || entry.text,
                      ...(message.error
                        ? {
                            error: message.error,
                            ...(message.code ? { code: message.code } : {}),
                            ...(message.detail ? { detail: message.detail } : {}),
                          }
                        : {}),
                    }
                  : entry,
              ),
            };
            changed = true;
          }
          return changed ? next : prev;
        });
        return;
      }
      if (message.type === 'subagent_event') {
        if (!message.sessionId || message.sessionId === activeSessionRef.current) {
          setSubagentVersion((value) => value + 1);
        }
        return;
      }
      if (message.type === 'question_resolved') {
        if (message.runId) answeredQuestionRunsRef.current.add(message.runId);
        dispatch({ type: 'event', message });
        return;
      }
      if (message.type === 'session_attention') {
        // An external terminal/desktop CLI finished or is blocked. The server
        // already marked unread and refreshed the list; this branch only turns
        // it into a notification. Invisible sessions are dropped outright.
        const sessionId = message.sessionId;
        if (invisibleIdsRef.current.has(sessionId)) return;
        const { title, prefs, hidden, awayGlobal } = notificationContext(sessionId);
        if (!awayGlobal) return;
        if (message.kind === 'done') {
          if (!(prefs?.done ?? true)) return;
          notifyEvent({
            key: `attention:${message.key}`,
            kind: 'done',
            title,
            body: doneNotificationBody(message.preview),
            sessionId,
            preferences: prefs,
            sound: true,
            system: hidden,
          });
        } else if (prefs?.needsReply ?? true) {
          notifyEvent({
            key: `attention:${message.key}`,
            kind: 'needs-reply',
            title,
            body: externalWaitNotificationBody(message.waitKind === 'approval' ? 'approval' : 'input'),
            sessionId,
            preferences: prefs,
            sound: true,
            system: hidden,
          });
        }
        return;
      }
      if (message.type === 'turn_end') {
        dispatch({ type: 'event', message });
        if (!isPageHidden()) {
          if (message.sessionId && message.sessionId === activeSessionRef.current) {
            void refreshOutline(message.sessionId);
          }
          if (!message.sessionId || message.sessionId === activeSessionRef.current) {
            setSubagentVersion((value) => value + 1);
          }
        }
        if (!message.aborted) {
          const sessionId = message.sessionId ?? undefined;
          const { title, prefs, hidden, awayGlobal } = notificationContext(sessionId ?? null);
          if (message.error) {
            if (prefs?.errors ?? true) {
              notifyEvent({
                key: `turn:${message.runId}:error`,
                kind: 'error',
                title,
                body: errorNotificationBody(message.errorCode, message.error, message.detail),
                ...(sessionId ? { sessionId } : {}),
                preferences: prefs,
                sound: awayGlobal,
                system: hidden && awayGlobal,
              });
            }
          } else if (prefs?.done ?? true) {
            notifyEvent({
              key: `turn:${message.runId}`,
              kind: 'done',
              title,
              body: doneNotificationBody(message.preview),
              ...(sessionId ? { sessionId } : {}),
              preferences: prefs,
              sound: awayGlobal,
              system: hidden && awayGlobal,
            });
          }
        }
        const endedSessionId = message.sessionId;
        const draft = draftRef.current;
        if (draft && draft.runId === message.runId) {
          if (endedSessionId) {
            // The session exists now: promote synchronously so a frame right
            // after this turn end already sees the active session, and never
            // clear ownership as if the draft had merely gone stale.
            if (
              !promoteDraftSession(draft.runId, endedSessionId, draft.cwd, 'turn_end') &&
              draftRef.current?.runId === draft.runId
            ) {
              invalidateDraftReconcile();
              draftRef.current = null;
              setDraftRunId(null);
            }
          } else if (!promoteDraftFromRun('turn_end', { runId: message.runId })) {
            if (message.error) {
              const run = clientStores.runs.getRun(message.runId);
              const code = message.errorCode ?? run?.errorCode;
              rollbackDraftRun(message.runId, {
                reason: 'turn_end_error',
                ...(code ? { code } : {}),
                message: errorText(code, message.error, message.detail ?? run?.errorDetail),
                tone: 'error',
              });
              return;
            }
            if (message.aborted) {
              rollbackDraftRun(message.runId, { reason: 'aborted' });
            } else {
              rollbackDraftRun(message.runId, {
                reason: 'connection_lost',
                message: connectionRestoreToast(isTransientRecovery(connectionStatusRef.current)),
              });
            }
          }
        } else if (endedSessionId) {
          if (isPageHidden()) {
            // Keep only bounded bookkeeping; the visible catch-up refreshes the
            // list once and finishes the active conversation's detail/drop-run.
            const answered = message.runId ? answeredQuestionRunsRef.current.delete(message.runId) : false;
            recordHiddenTurnEnd(endedSessionId, [message.runId], answered);
          } else {
            // Consume the marker when the turn settles: a turn that ends in a
            // background session is loaded in full when the user switches to
            // it anyway.
            window.setTimeout(() => {
              const answered = message.runId ? answeredQuestionRunsRef.current.delete(message.runId) : false;
              finishEndedTurn(endedSessionId, [message.runId], answered);
            }, 550);
          }
        }
        const queued = queuedCommandRef.current;
        if (queued) {
          queuedCommandRef.current = null;
          window.setTimeout(() => {
            sendChatRef.current(queued, { preserveInput: true, command: true });
          }, 900);
        }
        return;
      }
      if (message.type === 'error' && message.rejected && message.runId) {
        // The server refused the run: drop its in-flight record before the
        // existing restore path puts the text back.
        confirmInFlightSend(inFlightSendsRef.current, message.runId);
        // The run remembers the session it was sent to; the toast may outlive a
        // switch to another conversation, so never repair the one now active.
        const repairTarget = runsRef.current.runs[message.runId]?.sessionId ?? message.sessionId;
        const messageText = errorText(message.code, message.message, message.detail);
        const actions = promptRepairActions(message.code, repairTarget);
        if (draftRef.current?.runId === message.runId && !activeSessionRef.current) {
          rollbackDraftRun(message.runId, {
            reason: 'rejected',
            ...(message.code ? { code: message.code } : {}),
            message: messageText,
            tone: 'error',
            ...(actions ? { actions } : {}),
          });
        } else {
          restoreRejectedRun(message.runId, messageText, actions);
        }
        dispatch({ type: 'event', message });
        return;
      }
      if (message.type === 'error' && !message.runId) {
        // An `exit_plan` failure is session-scoped: settle a waiting handoff
        // with the same readable text the toast shows.
        if (message.sessionId) {
          settlePlanExit(message.sessionId, new Error(errorText(message.code, message.message, message.detail)));
        }
        const actions = promptRepairActions(message.code, message.sessionId);
        setToast(
          {
            message: errorText(message.code, message.message, message.detail),
            tone: 'error',
            ...(actions ? { actions } : {}),
          },
          'chat',
        );
      }
      if (message.type === 'session_started') {
        dispatch({ type: 'event', message });
        const draft = draftRef.current;
        // Only the client that sent the prompt owns the draft. Other clients
        // update their sidebar through `sessions_changed` and stay where they
        // are, and a user who navigated away keeps the conversation they chose.
        if (draft && draft.runId === message.runId) {
          promoteDraftSession(message.runId, message.sessionId, draft.cwd, 'session_started');
        }
        return;
      }
      // Claude Code stopped and is waiting for the user. The cards are in the
      // transcript; away from that conversation, say so out loud.
      if (
        message.type === 'permission_request' ||
        message.type === 'question_request' ||
        message.type === 'approval_request'
      ) {
        const run = runsRef.current.runs[message.runId];
        const sessionId = run?.sessionId ?? undefined;
        const { title, prefs, hidden, awayGlobal } = notificationContext(sessionId ?? null);
        if ((prefs?.needsReply ?? true) && awayGlobal) {
          const base = {
            kind: 'needs-reply' as const,
            title,
            ...(sessionId ? { sessionId } : {}),
            preferences: prefs,
            sound: true,
            system: hidden && awayGlobal,
          };
          if (message.type === 'permission_request') {
            notifyEvent({
              ...base,
              key: `permission:${message.requestId}`,
              body: permissionNotificationBody(message.toolName),
            });
          } else if (message.type === 'question_request') {
            notifyEvent({
              ...base,
              key: `question:${message.requestId}`,
              body: questionNotificationBody(),
            });
          } else {
            const first = message.approvals[0];
            if (first) {
              notifyEvent({
                ...base,
                key: `approval:${first.id}`,
                body: planNotificationBody(),
              });
            }
          }
        }
      }
      // A binding failure after the CLI created the session is not a rejection:
      // the turn is aborted but the conversation exists. Surface it as a toast
      // too, because the run feed entry disappears with the run.
      if (message.type === 'error' && message.runId && !message.rejected) {
        const repairTarget = message.sessionId ?? runsRef.current.runs[message.runId]?.sessionId;
        const actions = promptRepairActions(message.code, repairTarget);
        if (actions) {
          setToast(
            { message: errorText(message.code, message.message, message.detail), tone: 'error', actions },
            'chat',
          );
        }
      }
      dispatch({ type: 'event', message });
      // Any frame that taught the run its session id (session_init, a status
      // or pause event) promotes synchronously, before the next frame can be
      // handled as an ordinary event for a still-owned draft.
      promoteDraftFromRun('run_event');
    },
    [
      refreshList,
      sessionsChanged,
      reloadDetail,
      refreshDetail,
      refreshOutline,
      patchSessionLocal,
      applyServerActivity,
      removeSessionLocal,
      applyServerPreferences,
      refreshSystemPrompts,
      promptRepairActions,
      flushBlockDeltas,
      clearResync,
      requestRunResync,
      settlePlanExit,
      finishEndedTurn,
      recordHiddenTurnEnd,
      capabilitiesBackend,
      applyComposerText,
      applyOwnedDraftSnapshot,
      promoteDraftSession,
      promoteDraftFromRun,
      rollbackDraftFromSnapshot,
      rollbackDraftRun,
      startDraftReconcile,
      invalidateDraftReconcile,
    ],
  );

  // 4001 means the server rotated its token: stop retrying and ask for the new
  // one, instead of reconnecting forever with a token that will never work.
  // The offline callback runs synchronously before any new attempt, so
  // unconfirmed sends are restored before a fast reconnect's `hello` clears them.
  const socket = useSocket(
    handleServerMessage,
    () => setUnauthorized(true),
    recoverInFlightSends,
    (connectionGeneration) => {
      connectionRef.current.connGen = connectionGeneration;
    },
  );
  sendRef.current = socket.send;
  sendProtocolRef.current = socket.sendProtocol;
  onlineRef.current = socket.connected;
  connectionStatusRef.current = socket.status;
  connectionRef.current.status = socket.status;
  connectionRef.current.connGen = socket.connectionGen || connectionRef.current.connGen;
  const connectionNoticeOpen = useConnectionNoticeVisible(socket.status);

  // Tail capability is tied to one connection's hello epoch. A dropped socket
  // clears confirmations and returns the open view to the legacy cache path.
  useEffect(() => {
    if (socket.connected) return;
    serverSupportsTailRef.current = false;
    clientCapabilitiesRef.current = BASE_CLIENT_CAPABILITIES;
    setTailConnection({ supported: false, online: false, boundedDetail: false, stateWatch: false });
  }, [socket.connected, setTailConnection]);

  const tailWatchMembership = `${activeSessionId ?? ''}|${sessions
    .map(
      (session) =>
        `${session.id}:${session.archivedAt ? 1 : 0}:${session.messageCount}:${session.unreadAt ?? ''}:${session.unreadContentOrder ? `${session.unreadContentOrder.epoch}/${session.unreadContentOrder.ms}/${session.unreadContentOrder.seq}` : ''}:${session.pinnedAt ?? ''}:${session.updatedAt}`,
    )
    .join(',')}`;
  useEffect(() => {
    if (!socket.connected) return;
    const sendWatch = () => {
      if (!serverSupportsTailRef.current) return;
      const watch = buildTailWatch(activeSessionRef.current);
      if (watch.ids.length > 0) {
        socket.send({
          type: 'session_watch',
          ids: watch.ids,
          ...(watch.known.length > 0 ? { known: watch.known } : {}),
          acceptMetadataPartial: true,
          limit: watch.limit,
          maxBytes: watch.maxBytes,
        });
      }
      const stateWatch = buildStateWatch(activeSessionRef.current);
      if (stateWatch.ids.length > 0) {
        socket.send({
          type: 'session_state_watch',
          ids: stateWatch.ids,
          ...(stateWatch.known.length > 0 ? { known: stateWatch.known } : {}),
          max: stateWatch.max,
        });
      }
    };
    const timer = window.setTimeout(sendWatch, 50);
    const onResume = () => {
      if (document.visibilityState === 'hidden') return;
      sendWatch();
    };
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('focus', onResume);
    window.addEventListener('online', onResume);
    window.addEventListener('hermit:resume', onResume);
    window.addEventListener('pageshow', onResume);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('focus', onResume);
      window.removeEventListener('online', onResume);
      window.removeEventListener('hermit:resume', onResume);
      window.removeEventListener('pageshow', onResume);
    };
  }, [
    socket.connected,
    socket.send,
    tailWatchMembership,
    tailHelloVersion,
    tailRetryVersion,
    buildTailWatch,
    buildStateWatch,
  ]);

  // `/api/backends` may fail while the server is still starting, and the first
  // request is the only one that ever runs otherwise. The socket coming back
  // is the cheapest signal that the server is now reachable; ask once more and
  // let the sequence guard decide what lands. Never poll.
  useEffect(() => {
    if (!socket.connected || backends !== null) return;
    void refreshBackends();
  }, [socket.connected, backends, refreshBackends]);

  // The same retry for the cases the socket does not change for: a network
  // that returns while the socket stayed open, or a tab the user switched back
  // to after the server finished booting. Subscribed only while the list is
  // unknown, so an answered list adds no listeners.
  useEffect(() => {
    if (backends !== null) return;
    const retry = () => void refreshBackends();
    const onVisible = () => {
      if (document.visibilityState === 'visible') retry();
    };
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [backends, refreshBackends]);

  // The phone app has no browser reload affordance. A toast offers the reload
  // while it is visible; the Settings refresh row carries the same state after
  // the toast is dismissed. The hook itself is inert outside native shells.
  const webUpdateBuild = useWebUpdate(socket.connected);
  const webUpdateNotifiedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!webUpdateBuild) {
      webUpdateNotifiedRef.current = null;
      return;
    }
    if (webUpdateNotifiedRef.current === webUpdateBuild) return;
    webUpdateNotifiedRef.current = webUpdateBuild;
    setToast(
      {
        message: t`Hermit 有新版本`,
        actions: [{ label: t`刷新`, onClick: () => location.reload() }],
        duration: 12_000,
      },
      'global',
    );
  }, [webUpdateBuild, setToast]);

  // The desktop shell owns the app update. The rail and 关于 read one shared
  // snapshot; a browser, a phone, or an older shell without the bridge sees
  // nothing. A finished download opens the install prompt once in the main
  // window; secondary windows keep the rail entry and open the same prompt on
  // click instead of interrupting their own view.
  const desktopUpdate = useDesktopUpdate();
  const desktopUpdateState = desktopUpdate.state;
  const desktopUpdatePhase = desktopUpdateState?.phase;
  useEffect(() => {
    if (desktopUpdatePhase !== 'ready' || !desktopUpdateState?.version) return;
    if (desktopBridge?.isPrimaryWindow === false) return;
    openUpdateReadyPrompt();
  }, [desktopUpdatePhase, desktopUpdateState?.version]);

  // Leaving ready (restarting, or an install error) closes the prompt: the
  // downloaded package is no longer the state it describes.
  useEffect(() => {
    if (desktopUpdatePhase === 'ready') return;
    closeUpdateReadyPrompt();
  }, [desktopUpdatePhase]);

  const desktopUpdateDialogs = (
    <>
      <UpdateReadyDialog />
      <WhatsNewDialog />
    </>
  );

  // One catch-up after the page becomes visible again: the list refreshes
  // once (ETag/304), hidden turn ends and deferred reads settle, and the
  // active transcript follows the tail watch / run snapshot or one delta.
  const visibleCatchUp = useCallback(() => {
    if (isPageHidden() || !socket.connected) return;
    catchUpNeededRef.current = false;
    const active = activeSessionRef.current;
    void reconcile('visible');
    if (hiddenHelloFetchRef.current) {
      hiddenHelloFetchRef.current = false;
      void refreshSystemPrompts();
    }
    const pendingDraft = hiddenDraftReconcileRef.current;
    hiddenDraftReconcileRef.current = null;
    if (pendingDraft && draftRef.current?.runId === pendingDraft.draft.runId && !activeSessionRef.current) {
      startDraftReconcile(pendingDraft.draft, pendingDraft.revision, 'hello');
    }
    const helloDetail = hiddenHelloDetailRef.current;
    hiddenHelloDetailRef.current = false;
    const pendingEnds = [...hiddenTurnEndsRef.current.entries()];
    hiddenTurnEndsRef.current.clear();
    let detailHandled = false;
    for (const [sessionId, entry] of pendingEnds) {
      let answered = entry.answered;
      for (const runId of entry.runIds) {
        if (answeredQuestionRunsRef.current.delete(runId)) answered = true;
      }
      if (sessionId !== active) continue;
      // Settle the ended turn even when the active conversation is not the
      // current chat view (desktop task view / mobile sidebar closed): the
      // refresh and run release must not wait for a later event.
      void refreshOutline(sessionId);
      finishEndedTurn(sessionId, entry.runIds, answered, { listSignal: false, force: helloDetail });
      detailHandled = true;
    }
    if (helloDetail && active && transcriptVisibleRef.current && !detailHandled) {
      void refreshDetail(undefined, true);
      detailHandled = true;
    }
    // Hidden pages skip `subagents_changed`, so the active conversation always
    // refetches its subagent list once as part of the visible catch-up.
    if (active) setSubagentVersion((value) => value + 1);
    if (active && transcriptVisibleRef.current && !detailHandled) {
      // A confirmed tail is reconfirmed by session_watch and the run snapshot
      // on viewingChanged; only fall back to the delta read when it is not.
      if (!(isTailActive() && isTailConfirmed(active))) void refreshDetail();
    }
    const pendingRetry = hiddenMissingRetryRef.current;
    hiddenMissingRetryRef.current = null;
    if (pendingRetry && activeSessionRef.current === pendingRetry.id) {
      retryMissingDetail(pendingRetry.id, pendingRetry.live);
    }
  }, [
    finishEndedTurn,
    isTailActive,
    isTailConfirmed,
    refreshDetail,
    refreshOutline,
    reconcile,
    refreshSystemPrompts,
    retryMissingDetail,
    socket.connected,
    startDraftReconcile,
  ]);

  const scheduleVisibleCatchUp = useCallback(() => {
    catchUpNeededRef.current = true;
    if (isPageHidden()) return;
    if (catchUpTimerRef.current !== null) return;
    catchUpTimerRef.current = window.setTimeout(() => {
      catchUpTimerRef.current = null;
      if (!isPageHidden() && socket.connected) visibleCatchUp();
    }, 0);
  }, [socket.connected, visibleCatchUp]);

  useEffect(() => {
    const onVisibility = () => {
      if (isPageHidden()) {
        catchUpNeededRef.current = true;
        return;
      }
      setPageVisibleVersion((value) => value + 1);
      if (catchUpNeededRef.current) scheduleVisibleCatchUp();
    };
    const onPageHide = () => {
      catchUpNeededRef.current = true;
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (isPageHidden()) return;
      if (event.persisted) catchUpNeededRef.current = true;
      setPageVisibleVersion((value) => value + 1);
      if (catchUpNeededRef.current) scheduleVisibleCatchUp();
    };
    const onNativeResume = () => {
      if (isPageHidden()) {
        catchUpNeededRef.current = true;
        return;
      }
      setPageVisibleVersion((value) => value + 1);
      // A native shell foreground event can arrive without a visibility
      // transition; it still means this page may have missed server frames.
      scheduleVisibleCatchUp();
    };
    if (isPageHidden()) catchUpNeededRef.current = true;
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('hermit:resume', onNativeResume);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('hermit:resume', onNativeResume);
      if (catchUpTimerRef.current !== null) {
        window.clearTimeout(catchUpTimerRef.current);
        catchUpTimerRef.current = null;
      }
    };
  }, [scheduleVisibleCatchUp]);

  useEffect(() => {
    if (!socket.connected || isPageHidden()) return;
    if (catchUpNeededRef.current) scheduleVisibleCatchUp();
  }, [socket.connected, scheduleVisibleCatchUp]);

  // The browser's online event is only a recovery input: when the socket is
  // already healthy it triggers one reconcile; a dead or half-open socket is
  // replaced by the controller and reconciles on its new hello.
  useEffect(() => {
    if (!socket.connected) return;
    const onOnline = () => {
      if (isPageHidden()) return;
      void reconcile('online');
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [reconcile, socket.connected]);

  // Tell the server which conversation this page is subscribed to and whether
  // it is actually being read. With `view_subscription`, a visible unfocused
  // window keeps its live subscription; focus only gates unread/attention
  // coverage. Negotiation keeps older servers on the focus-gated report.
  useEffect(() => {
    if (!socket.connected) return;
    const report = () => {
      const visible = document.visibilityState === 'visible';
      const focused = visible && (typeof document.hasFocus === 'function' ? document.hasFocus() : true);
      const capabilities = clientCapabilitiesRef.current;
      const subscribed = capabilities.includes(VIEW_SUBSCRIPTION_CAPABILITY);
      socket.send({
        type: 'client_state',
        visible,
        ...(subscribed ? { focused } : {}),
        sessionId: transcriptVisible && visible && (subscribed || focused) ? activeSessionId : null,
        viewingOnly: true,
        capabilities,
      });
    };
    const onPageHide = () => {
      const capabilities = clientCapabilitiesRef.current;
      const subscribed = capabilities.includes(VIEW_SUBSCRIPTION_CAPABILITY);
      socket.send({
        type: 'client_state',
        visible: false,
        ...(subscribed ? { focused: false } : {}),
        sessionId: null,
        viewingOnly: true,
        capabilities,
      });
    };
    let blurTimer: number | undefined;
    const onBlur = () => {
      blurTimer = window.setTimeout(report, 0);
    };
    report();
    document.addEventListener('visibilitychange', report);
    window.addEventListener('focus', report);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pagehide', onPageHide);
    // A bfcache restore brings the page back without a focus or visibility
    // event on some browsers; report again so the server counts this window.
    window.addEventListener('pageshow', report);
    window.addEventListener('hermit:resume', report);
    return () => {
      if (blurTimer !== undefined) window.clearTimeout(blurTimer);
      document.removeEventListener('visibilitychange', report);
      window.removeEventListener('focus', report);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', report);
      window.removeEventListener('hermit:resume', report);
    };
  }, [socket.connected, socket.send, activeSessionId, transcriptVisible, tailHelloVersion]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    // A replaced window shifts row positions on its own; a reader following
    // the newest row must be pinned past that shift rather than treat it as
    // foreign movement and detach from the bottom.
    const windowReplaced = pinnedWindowEpochRef.current !== windowEpoch;
    pinnedWindowEpochRef.current = windowEpoch;
    // A jump or find match owns the offset until it settles; a streamed token
    // must not pin the transcript back underneath it.
    if (destinationRef.current) return;
    if (pendingBottomRef.current) {
      // Landing a session switch: the explicit "newest row" case, so the
      // foreign-move guard does not apply.
      pinToBottom(element, true);
      // The transcript on screen belonging to this session is enough: a
      // background refresh (`loadingDetail`) must not keep the switch pin
      // alive, or it would override the reader's scroll for the whole run.
      const settled = !activeSessionId || sessionDetailRef.current?.summary.id === activeSessionId;
      if (settled) {
        pendingBottomRef.current = false;
        stickRef.current = true;
      }
      return;
    }
    if (stickRef.current) pinToBottom(element, windowReplaced && !restoreRef.current);
  }, [
    rows,
    windowEpoch,
    virtualTick,
    running,
    activeSessionId,
    viewRun?.runId,
    detail?.summary.id,
    pinToBottom,
    mobileChatOpen,
    transcriptVisible,
  ]);

  // Put the reader back where they were once their conversation is on screen.
  // Rows above the viewport carry estimated heights until they are measured,
  // so the anchor is re-applied for a few frames instead of once. If the
  // remembered row is older than the loaded tail window, a bounded restore
  // pages backwards instead of dropping the reader at the bottom.
  useLayoutEffect(() => {
    const saved = restoreRef.current;
    const element = scrollRef.current;
    if (!saved || !element) return;
    if (restoreLoadingRef.current) return;
    if (activeSessionId && sessionDetailRef.current?.summary.id !== activeSessionId) return;
    if (rows.length === 0) return;
    let frame = 0;
    let pass = 0;
    let landed = false;
    const token = restoreTokenRef.current;
    const markLanded = () => {
      if (landed) return;
      landed = true;
      // The temporary anchor kept the viewport across restored pages; the
      // remembered row now owns the position itself.
      releaseOlderAnchor();
      setRestorePrompt(null);
      logRestoreStopped(token, zeroRestoreOutcome('found'));
    };
    const virtualTargetFor = (): number | null => {
      if (!virtualActiveRef.current) return null;
      const metrics = virtualMetricsRef.current!;
      const kind = saved.anchorId.slice(0, 1);
      const raw = saved.anchorId.slice(2);
      const key =
        kind === 't' ? turnKeyByTurnId.get(raw) : kind === 'i' || kind === 'm' ? rowKeyByItemId.get(raw) : undefined;
      if (!key) return null;
      const offset = metrics.offsetOfKey(key);
      if (offset === null) return null;
      const list = listRef.current ?? element.querySelector<HTMLElement>('.message-list');
      if (!list) return null;
      const listTop = list.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
      virtualListTopRef.current = listTop;
      return Math.max(0, listTop + offset - saved.anchorOffset);
    };
    const anchorProvablyAbsent = (): boolean => {
      if (!saved.anchorId.startsWith('t:')) return false;
      const view = sessionDetailRef.current;
      if (!view || view.summary.id !== activeSessionId) return false;
      if (view.metadataComplete !== true || !Array.isArray(view.turns)) return false;
      const turnId = saved.anchorId.slice(2);
      return !view.turns.some((turn) => turn.id === turnId);
    };
    const apply = () => {
      if (restoreRef.current !== saved) return;
      if (restoreLoadingRef.current) return;
      // Prefer the body row under the top edge: a turn container reports its
      // digest, which stays put while the body the reader sees moves.
      const inner = saved.innerId ? findTimelineRow(element, saved.innerId) : null;
      const node = inner ?? findAnchor(element, saved.anchorId);
      const savedOffset = inner ? (saved.innerOffset ?? saved.anchorOffset) : saved.anchorOffset;
      if (node) {
        markLanded();
        const delta = node.getBoundingClientRect().top - element.getBoundingClientRect().top - savedOffset;
        if (Math.abs(delta) > 1) writeViewport(element, element.scrollTop + delta);
        // The row is back at its remembered offset; a layout change from here
        // on is measured against where the scrollport landed.
        rememberedTopRef.current = element.scrollTop;
      } else if (virtualTargetFor() !== null) {
        markLanded();
        const target = virtualTargetFor()!;
        if (Math.abs(target - element.scrollTop) > 1) writeViewport(element, target);
        rememberedTopRef.current = element.scrollTop;
        lastScrollTopRef.current = element.scrollTop;
        ackTopRef.current = element.scrollTop;
        pass += 1;
        if (pass < 6 && restoreRef.current === saved) {
          frame = requestAnimationFrame(apply);
        } else if (restoreRef.current === saved) {
          restoreRef.current = null;
          restoreTriedRef.current = null;
          if (nearOlderEdge(viewportMetrics(element))) evaluateOlderRef.current();
        }
        return;
      } else if (pass < 5) {
        // Rows can mount a frame after the detail lands; give the anchor room
        // to appear before deciding it is gone.
        pass += 1;
        frame = requestAnimationFrame(apply);
        return;
      } else {
        // The remembered row is not in the loaded window. A previous bounded
        // attempt already ran (or the server confirms no older rows): forget
        // the view and open at the newest row. Otherwise page backwards.
        if (restoreRef.current !== saved) return;
        if (restoreTriedRef.current === saved) {
          finishRestoreGone(activeSessionId, token);
          return;
        }
        const view = sessionDetailRef.current;
        if (!view || view.summary.id !== activeSessionId) return;
        if (anchorProvablyAbsent() || view.hasMoreBefore !== true) {
          finishRestoreGone(activeSessionId, token);
          return;
        }
        beginRestoreLoad(saved, element, token);
        return;
      }
      lastScrollTopRef.current = element.scrollTop;
      ackTopRef.current = element.scrollTop;
      pass += 1;
      if (pass < 6 && restoreRef.current === saved) {
        frame = requestAnimationFrame(apply);
      } else if (restoreRef.current === saved) {
        restoreRef.current = null;
        restoreTriedRef.current = null;
        // The remembered row lives above the loaded page: fetch it rather
        // than leaving the reader at the top of a window that ends there.
        if (nearOlderEdge(viewportMetrics(element))) {
          evaluateOlderRef.current();
        } else {
          // Rows above the reader can finish measuring after the anchor was
          // reapplied for the last frame. Keep correcting their growth the
          // same way a prepend is corrected, until the list settles or the
          // reader scrolls away.
          const anchor = captureOlderAnchor(element);
          if (anchor) armOlderAnchor(anchor);
        }
      }
    };
    frame = requestAnimationFrame(apply);
    return () => cancelAnimationFrame(frame);
  }, [
    activeSessionId,
    rows,
    rowKeyByItemId,
    turnKeyByTurnId,
    detail?.summary.id,
    mobileChatOpen,
    transcriptVisible,
    restoreTick,
    restoreLoading,
    finishRestoreGone,
    beginRestoreLoad,
    releaseOlderAnchor,
    logRestoreStopped,
    zeroRestoreOutcome,
    writeViewport,
    captureOlderAnchor,
    armOlderAnchor,
    nearOlderEdge,
  ]);

  // First-frame compensation for a prepended page. Later layout changes —
  // placeholders measuring, images decoding, highlighting — arrive through the
  // resize observer below and re-arm the same anchor.
  useLayoutEffect(() => {
    compensateOlderAnchor();
  }, [rows, windowEpoch, virtualTick, compensateOlderAnchor]);

  // A window replaced wholesale (tail reload, full load, branch switch) has
  // nothing in common with the anchor captured from the old one.
  useEffect(() => {
    releaseOlderAnchor();
  }, [windowEpoch, releaseOlderAnchor]);

  /**
   * Apply a fetched page as soon as the scroller is free to take it.
   * Prefetching means the page usually lands while the reader is still below
   * the insertion point, so it can be prepended immediately; only a finger on
   * the glass or a scrollbar drag has to lift first. The anchor captured in
   * `commitOlder` keeps the visible rows still across the insert, so a
   * prepend during wheel or inertia does not move what the reader is reading.
   */
  useEffect(() => {
    const pending = pendingOlder;
    if (!pending) return;
    let timer: number | null = null;
    const attempt = (): boolean => {
      // A delta 404 clears the detail without resetting the page loader. The
      // page belongs to a window that no longer exists, and the retry loop
      // below would otherwise keep polling it until the session changes.
      if (activeSessionRef.current && !sessionDetailRef.current) {
        discardOlder();
        releaseOlderAnchor();
        return true;
      }
      // A session switch replaces the scroller; the page belongs to neither.
      if (activeSessionRef.current !== detailIdRef.current) return false;
      if (pendingBottomRef.current || restoreRef.current) return false;
      if (touchActiveRef.current || scrollbarDragRef.current) return false;
      // A destination is settling its own target; the page waits for it.
      if (destinationRef.current) return false;
      const scroller = scrollRef.current;
      if (!scroller) {
        discardOlder();
        releaseOlderAnchor();
        return true;
      }
      const metrics = viewportMetrics(scroller);
      // Filling a window too short to read above is a tail action: applying
      // the page is what makes it scrollable. A reader who has already left
      // the tail inside that short window owns the offset, so the page is
      // prepended under them like any other.
      if (stickRef.current && (pending.source === 'auto' || metrics.floor <= 240)) {
        commitOlder(true);
        return true;
      }
      if (pending.source !== 'auto' && distanceFromBottom(metrics) <= 4) {
        // The reader came back to the newest row; the page they asked for
        // while higher up is no longer wanted. A short-page fill is still
        // applied: it is what makes the window scrollable in the first place.
        discardOlder();
        releaseOlderAnchor();
        return true;
      }
      commitOlder();
      return true;
    };
    if (attempt()) return;
    // A finger or scrollbar owns the scroller; retry once it is released.
    // 50ms is the cost of noticing a touchend, not a settle window.
    timer = window.setInterval(() => {
      if (timer === null || !attempt()) return;
      window.clearInterval(timer);
      timer = null;
    }, 50);
    return () => {
      if (timer !== null) window.clearInterval(timer);
    };
  }, [pendingOlder, discardOlder, commitOlder, releaseOlderAnchor]);

  // On a phone the keyboard shrinks the shell rather than overlaying it (see
  // utils/viewport.ts). A transcript that was pinned to the bottom has to stay
  // pinned as the visible height changes, or the newest row slides out below.
  useEffect(() => {
    const viewport = window.visualViewport;
    let frame = 0;
    const pin = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const element = scrollRef.current;
        if (element && stickRef.current) pinToBottom(element);
        evaluateOlderRef.current();
      });
    };
    window.addEventListener('resize', pin);
    window.addEventListener('orientationchange', pin);
    viewport?.addEventListener('resize', pin);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener('resize', pin);
      window.removeEventListener('orientationchange', pin);
      viewport?.removeEventListener('resize', pin);
    };
  }, [pinToBottom]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const list = element.querySelector('.message-list');
    if (!list) return;
    const syncFades = () => {
      const metrics = viewportMetrics(element);
      setScrolledFromTop(metrics.top > 2);
      setMoreBelow(distanceFromBottom(metrics) > 2);
    };
    const observer = new ResizeObserver(() => {
      // An older page keeps changing layout after the first frame: placeholder
      // rows measure themselves, images decode, highlighting rewrites spans.
      // Keep the reader's row at the same content offset until it settles.
      if (olderAnchorRef.current) compensateOlderAnchor();
      // Everything else that changes the layout above the reading position on
      // its own (placeholders measuring, images decoding, highlighting) must
      // not move the row the reader is looking at.
      else holdReadingPosition(element);
      // Late layout (images, content-visibility measurement, code highlight)
      // must not leave a freshly opened session short of the bottom.
      if (stickRef.current) pinToBottom(element);
      else if (
        !destinationRef.current &&
        !pendingBottomRef.current &&
        !restoreRef.current &&
        !isScrollable(viewportMetrics(element))
      ) {
        // Rows only shrink (folding, a shorter refreshed page): nothing is
        // below the viewport anymore, so the reader is effectively at the
        // bottom and the next streamed row should follow — unless a reading
        // position was saved for this session, meaning the reader deliberately
        // left the tail.
        const id = activeSessionRef.current;
        if (!(id && (readSessionView(id) || viewLookupIdRef.current === id))) {
          stickRef.current = true;
          if (id && detailIdRef.current === id) forgetSessionView(id);
        }
      }
      // Content arriving and size changes (a phone keyboard) can settle the
      // fade state without a scroll event.
      syncFades();
      syncVirtualViewport();
      evaluateOlderRef.current();
    });
    observer.observe(list);
    observer.observe(element);
    return () => observer.disconnect();
  }, [
    activeSessionId,
    viewRun?.runId,
    rows.length === 0,
    // The first render can show the loading hint while cached rows are
    // already non-empty, so `rows.length === 0` alone does not change when
    // `.message-list` finally mounts. Re-run once loading settles.
    loading,
    pinToBottom,
    compensateOlderAnchor,
    holdReadingPosition,
    syncVirtualViewport,
    mobileChatOpen,
    transcriptVisible,
  ]);

  // The composer/cards dock floats over a full-height transcript. Measure its
  // real height into a custom property so the transcript reserves exactly the
  // space the dock covers — input growth, approvals, questions and queue cards
  // all change it without the scroll container shrinking. The pane height is
  // measured too: the phone draft page keeps its brand row above a
  // keyboard-sized composer with both numbers.
  useLayoutEffect(() => {
    const dock = chatDockRef.current;
    const inner = chatPaneInnerRef.current;
    if (!dock || !inner) return;
    const measure = () => {
      inner.style.setProperty('--chat-dock-height', `${dock.offsetHeight}px`);
      inner.style.setProperty('--chat-pane-height', `${inner.clientHeight}px`);
      const element = scrollRef.current;
      if (element && stickRef.current) pinToBottom(element);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(dock);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [pinToBottom, view, mobileChatOpen, isMobile]);

  /**
   * Leaving a draft whose first turn was already sent abandons that turn: the
   * composer text is gone, so its explicit prompt pick must not reappear in
   * the next new conversation.
   */
  const clearAbandonedDraftPrompt = () => {
    if (!draftRef.current) return;
    setDraftSystemPromptPick(undefined);
  };

  const applySession = (session: SessionSummary, source: 'candidate' | 'sidebar' = 'sidebar') => {
    const previousId = activeSessionRef.current;
    if (previousId) {
      if (composerDirtyRef.current) {
        persistSessionDraft(previousId, inputRef.current, attachmentsRef.current);
        syncDraftPresence(previousId);
      }
    } else if (composerDirtyRef.current && (inputRef.current || attachmentsRef.current.images.length > 0)) {
      saveDraft({ text: inputRef.current, ...attachmentsRef.current });
    }
    const draft = getComposerDraft(session.id);
    // Choosing another conversation abandons a first turn that has not been
    // promoted yet; its session_started must not pull the user back.
    endDraftOwnership(source);
    clearAbandonedDraftPrompt();
    draftRef.current = null;
    setDraftRunId(null);
    activeSessionRef.current = session.id;
    activeProjectRef.current = session.projectPath;
    setActiveSessionId(session.id);
    setActiveProjectPath(session.projectPath);
    setDraftRunId(null);
    applyComposerText(draft.text);
    updateAttachments(() => reconcileAttachments(draft.images, draft.imageKeys));
    composerDirtyRef.current = false;
    setView('chat');
    stickRef.current = true;
    pendingBottomRef.current = true;
  };

  const selectSession = (session: SessionSummary, source: 'candidate' | 'sidebar' = 'sidebar') => {
    const enteringUnread = session.id !== activeSessionRef.current && Boolean(session.unreadAt);
    if (enteringUnread) {
      // An unread conversation opens at its newest reply, not a stale saved
      // anchor; the finished turn stays folded like any other.
      forgetSessionView(session.id);
    }
    setView('chat');
    if (isMobile) setMobileChatOpen(true);
    pushSessionPath(session.id);
    applySession(session, source);
    // The 会话 tab's trail is desktop-only: a phone's own back gesture walks
    // the pages it pushed, and its rail replaces entries instead of stacking.
    if (!isMobile) commitNavigation({ kind: 'chat', sessionId: session.id });
  };

  /**
   * Show a session id the list has not loaded yet (a deep link, a notification
   * for a conversation created after this client connected, or a restored
   * history entry). The detail loader resolves the transcript. The caller owns
   * the address bar: a user navigation pushes a step, history restore does not.
   */
  const applyUnknownSession = (id: string) => {
    // Same draft hand-off as a known session: keep what this window typed for
    // the conversation it leaves, and show what the target already holds.
    const previousId = activeSessionRef.current;
    if (previousId && composerDirtyRef.current) {
      persistSessionDraft(previousId, inputRef.current, attachmentsRef.current);
      syncDraftPresence(previousId);
    } else if (composerDirtyRef.current && (inputRef.current || attachmentsRef.current.images.length > 0)) {
      saveDraft({ text: inputRef.current, ...attachmentsRef.current });
    }
    const draft = getComposerDraft(id);
    endDraftOwnership('sidebar');
    clearAbandonedDraftPrompt();
    draftRef.current = null;
    setView('chat');
    if (isMobile) setMobileChatOpen(true);
    activeSessionRef.current = id;
    setActiveSessionId(id);
    setDraftRunId(null);
    applyComposerText(draft.text);
    updateAttachments(() => reconcileAttachments(draft.images, draft.imageKeys));
    composerDirtyRef.current = false;
  };

  /**
   * Show a conversation's newest row and follow it again. A notification click
   * names the row the reader wants now; the remembered reading position is
   * dropped before the switch so the mount effect cannot restore it instead.
   */
  const revealLatestInSession = (id: string) => {
    forgetSessionView(id);
    if (!transcriptVisibleRef.current) {
      // The conversation stays the same; only bring its pane back without
      // re-applying the draft or pushing a second copy of its URL.
      if (viewRef.current !== 'chat') {
        setView('chat');
        if (!isMobile) commitNavigation({ kind: 'chat', sessionId: id });
      }
      if (isMobile) setMobileChatOpen(true);
      pushSessionPath(id);
      return;
    }
    cancelNavJumpRef.current('reader');
    followBottomIntent();
    const element = scrollRef.current;
    if (element) pinToBottom(element, true);
  };

  /**
   * A notification click can name a conversation the list has not loaded yet
   * (a deep link, or a session created after this client connected). Known
   * sessions take the normal path; an unknown id becomes the active id and the
   * detail loader resolves it.
   */
  const openSessionById = (id: string, intent?: OpenSessionIntent) => {
    const revealLatest = intent?.revealLatest === true;
    if (revealLatest) {
      // Clearing first keeps the session-mount effect from restoring a saved
      // reading position instead of landing at the newest row.
      if (id === activeSessionRef.current) {
        revealLatestInSession(id);
        return;
      }
      forgetSessionView(id);
    }
    // An open for the conversation already on screen must not re-apply it:
    // that reloads the draft. A notification still has to scroll, so it took
    // the reveal path above before returning here.
    if (
      !revealLatest &&
      id === activeSessionRef.current &&
      viewRef.current === 'chat' &&
      (!isMobile || mobileChatOpen)
    ) {
      return;
    }
    const known = findSession(id);
    if (known) {
      selectSession(known);
      return;
    }
    applyUnknownSession(id);
    pushSessionPath(id);
    if (!isMobile) commitNavigation({ kind: 'chat', sessionId: id });
  };

  /**
   * Open a conversation in another window. The desktop shell owns the native
   * window; a browser gets a tab. `window.open` cannot report whether a popup
   * blocker ate it, so the result is intentionally not a boolean.
   */
  const openWindow = useCallback(
    (sessionId: string | null) => {
      if (desktopBridge) {
        void desktopBridge.openWindow(sessionId).catch(() => {
          setToast({ message: t`无法打开新窗口`, tone: 'error' });
        });
        return;
      }
      const target = sessionId ? `/session/${encodeURIComponent(sessionId)}?focus=1` : '/?new=1&focus=1';
      window.open(target, '_blank', 'noopener');
    },
    [setToast],
  );

  // The main process prefers the URL's /session/<id>, but a draft that was
  // just promoted has no path yet; this keeps its session map current. The view
  // matters too: a window on Settings is not reading the conversation.
  useEffect(() => {
    desktopBridge?.reportSession(activeSessionId, view);
  }, [activeSessionId, view]);

  /** Briefly mark the row a search result opened; retries until a virtual row mounts. */
  const flashItem = useCallback((itemId: string) => {
    if (flashTimerRef.current) {
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
    let tries = 0;
    const attempt = () => {
      const node =
        document.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(itemId)}"]`) ??
        document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(itemId)}"]`);
      if (!node) {
        if (tries >= 30) return;
        tries += 1;
        flashTimerRef.current = window.setTimeout(attempt, 50);
        return;
      }
      node.classList.remove('search-flash');
      // Restart the animation when the same row is opened twice.
      void node.offsetWidth;
      node.classList.add('search-flash');
      flashTimerRef.current = window.setTimeout(() => {
        node.classList.remove('search-flash');
        flashTimerRef.current = null;
      }, 1_700);
    };
    attempt();
  }, []);

  useEffect(
    () => () => {
      if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current);
    },
    [],
  );

  /**
   * A palette row names a conversation and, for a content hit, the prompt that
   * owns the matching turn. The prompt is always rendered (a folded answer is
   * not), so it is the reliable landing point.
   */
  const openSearch = useCallback(() => {
    setSearchOpen(true);
    if (!isMobile || searchHistoryRef.current) return;
    // ⌘K can fire while a menu is open. The palette's entry must be the
    // top-most thing back can pop, so close any overlay first. The marker is
    // stripped from the copied state for the same reason.
    dismissPhoneOverlays();
    const base = { ...(window.history.state ?? {}) } as Record<string, unknown>;
    delete base.mobileOverlay;
    // A guard entry with the current URL: back closes the palette and lands
    // on exactly the page underneath it.
    window.history.pushState({ ...base, mobileSearch: true }, '', window.location.href);
    searchHistoryRef.current = 'open';
  }, [isMobile]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    if (searchHistoryRef.current !== 'open') return;
    // Drop the guard so the next back press navigates normally. The popstate
    // handler recognises `closing` and does not replay navigation.
    searchHistoryRef.current = 'closing';
    window.history.back();
  }, []);

  const hasRowItem = (itemId: string) =>
    rows.some((row) => row.desc.id === itemId || row.detailId === itemId || row.liveItemId === itemId);

  const openSearchHit = (sessionId: string, itemId: string | null) => {
    const navigate = () => {
      // The fast path only exists while the transcript is mounted. From
      // settings/costs the chat pane (and scrollRef) is gone, so the normal
      // open path must switch back to the chat view first.
      const sameSession = transcriptVisible && sessionId === activeSessionRef.current;
      if (itemId && sameSession && hasRowItem(itemId)) {
        jumpToItem(itemId);
        flashItem(itemId);
        return;
      }
      pendingSearchJumpRef.current = itemId ? { sessionId, itemId } : null;
      searchJumpFullRef.current = null;
      openSessionById(sessionId);
    };
    if (isMobile && searchHistoryRef.current === 'open') {
      // Remove the guard before pushing the conversation, or back from the
      // conversation would return to the palette.
      searchNavRef.current = navigate;
      searchHistoryRef.current = 'navigating';
      setSearchOpen(false);
      window.history.back();
      return;
    }
    setSearchOpen(false);
    navigate();
  };

  // Apply the jump once the target conversation's detail is on screen. A
  // pending value survives the list refresh and the detail fetch.
  useEffect(() => {
    const pending = pendingSearchJumpRef.current;
    if (!pending) return;
    if (!transcriptVisible) return;
    if (activeSessionId !== pending.sessionId) return;
    if (sessionDetailRef.current?.summary.id !== pending.sessionId) return;
    if (
      !rows.some(
        (row) => row.desc.id === pending.itemId || row.detailId === pending.itemId || row.liveItemId === pending.itemId,
      )
    ) {
      // The hit is absent from the loaded window. A jump is an explicit
      // request for one exact row, so load the whole transcript once rather
      // than paging up one screen at a time; scrolling never takes this path.
      // Even a window that looks complete may be stale cache (an older page
      // was evicted or the search index saw a rewrite the cache missed), so
      // the explicit jump still asks once.
      if (searchJumpFullRef.current !== pending.itemId) {
        searchJumpFullRef.current = pending.itemId;
        void loadFull(pending.sessionId);
      }
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      // A streaming delta can re-run this effect before the frame. The
      // cleanup cancels that frame, so only the callback that actually runs
      // may consume the pending jump.
      if (pendingSearchJumpRef.current !== pending) return;
      pendingSearchJumpRef.current = null;
      jumpToItem(pending.itemId);
      flashItem(pending.itemId);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeSessionId, rows, sessionDetail, jumpToItem, flashItem, transcriptVisible]);

  // The find bar belongs to one conversation; carrying its query and
  // highlights into another one would be wrong.
  useEffect(() => {
    setFindOpen(false);
  }, [activeSessionId]);

  useEffect(() => {
    if (view !== 'chat') setFindOpen(false);
  }, [view]);

  // Toast clicks route through a ref: the handler is installed once, while the
  // router changes on every list refresh.
  const openSessionByIdRef = useRef(openSessionById);
  openSessionByIdRef.current = openSessionById;
  // Transcript rows are memoized; a stable handler lets a session chip stay a
  // plain row detail instead of forcing every row to re-render.
  const openSessionLink = useCallback((id: string) => openSessionByIdRef.current(id), []);
  useEffect(() => {
    setNotificationOpenHandler((id, intent) => {
      openSessionByIdRef.current(id, { revealLatest: intent?.revealLatest ?? true });
    });
    return () => setNotificationOpenHandler(null);
  }, []);

  useEffect(() => {
    if (!desktopBridge) return;
    return desktopBridge.onOpenSession((id, intent) => {
      openSessionByIdRef.current(id, { revealLatest: intent?.revealLatest ?? true });
    });
  }, []);

  // Opening a conversation reads it: its completion badge goes away. Coming
  // back from settings does the same, because the transcript is on screen
  // again — but while settings is open the conversation was never seen.
  //
  // This also runs when the list refreshes, not just when the selection
  // changes: a turn can end while the page is switching to it (before the
  // server has seen this window's viewer), or while the socket was down. Both
  // leave an unread mark on the conversation already on screen; without the
  // acknowledgement here it would stay until the user switched away.
  useEffect(() => {
    if (lastActiveSessionRef.current !== activeSessionId) {
      // A switch is reading the conversation, whatever it was marked as, and
      // gives a failed acknowledgement another chance.
      if (activeSessionId) {
        manualUnreadRef.current.delete(activeSessionId);
        readAttemptedRef.current.delete(activeSessionId);
        // Re-opening a conversation is another chance to acknowledge a prompt
        // that was not stored (failed request) or whose mark was cleared.
        waitingAckAttemptedRef.current.delete(activeSessionId);
      }
      lastActiveSessionRef.current = activeSessionId;
    }
    if (!transcriptVisible || !activeSessionId) return;
    // Unread is shared across windows now: a hidden window that reloads (or is
    // routed to a conversation by the shell) must not mark it read for the
    // window the user is actually looking at.
    if (document.visibilityState === 'hidden') return;
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return;
    if (manualUnreadRef.current.has(activeSessionId)) return;
    if (!canAutoReadOpen(openStateRef.current)) return;
    const summary = findSession(activeSessionId);
    if (!summary?.unreadAt) return;
    if (readAttemptedRef.current.get(activeSessionId) === summary.unreadAt) return;
    readAttemptedRef.current.set(activeSessionId, summary.unreadAt);
    void markSessionRead(activeSessionId);
  }, [activeSessionId, transcriptVisible, structureVersion, markSessionRead, openState]);

  // Coming back to the window is reading the conversation that was already
  // open; without this the badge would survive until the user switched away.
  useEffect(() => {
    const clearActive = () => {
      if (!transcriptVisibleRef.current) return;
      if (document.visibilityState === 'hidden') return;
      const id = activeSessionRef.current;
      if (!id) return;
      // A manual "mark unread" is the user's explicit choice; regaining focus
      // must not undo it. Switching conversations still clears it.
      if (manualUnreadRef.current.has(id)) return;
      if (!canAutoReadOpen(openStateRef.current)) return;
      void markSessionRead(id);
    };
    window.addEventListener('focus', clearActive);
    document.addEventListener('visibilitychange', clearActive);
    return () => {
      window.removeEventListener('focus', clearActive);
      document.removeEventListener('visibilitychange', clearActive);
    };
  }, [markSessionRead]);

  // An external CLI blocked on the reader is a reminder, not a modal: once the
  // conversation is actually on screen in a focused window, that stay on the
  // prompt has been seen. The acknowledgement is per episode, so the next
  // prompt lights again, and the server remembers it for every window.
  useEffect(() => {
    if (!transcriptVisible || !activeSessionId) return;
    if (document.visibilityState === 'hidden') return;
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return;
    const summary = findSession(activeSessionId);
    if (!summary?.waitingEpisode || summary.waitingAcked) return;
    if (waitingAckAttemptedRef.current.get(activeSessionId) === summary.waitingEpisode) {
      return;
    }
    void acknowledgeExternalWaiting(activeSessionId, summary.waitingEpisode);
  }, [activeSessionId, transcriptVisible, structureVersion, acknowledgeExternalWaiting]);

  // Coming back to the window reads the waiting prompt that was already open.
  // This is separate from the unread listener: a manual "mark unread" is the
  // user's choice, but an external prompt is not a mark the user can clear.
  useEffect(() => {
    const acknowledgeActiveWaiting = () => {
      if (!transcriptVisibleRef.current || document.visibilityState === 'hidden') return;
      const id = activeSessionRef.current;
      if (!id) return;
      const summary = findSession(id);
      if (!summary?.waitingEpisode || summary.waitingAcked) return;
      if (waitingAckAttemptedRef.current.get(id) === summary.waitingEpisode) return;
      void acknowledgeExternalWaiting(id, summary.waitingEpisode);
    };
    window.addEventListener('focus', acknowledgeActiveWaiting);
    document.addEventListener('visibilitychange', acknowledgeActiveWaiting);
    return () => {
      window.removeEventListener('focus', acknowledgeActiveWaiting);
      document.removeEventListener('visibilitychange', acknowledgeActiveWaiting);
    };
  }, [acknowledgeExternalWaiting]);

  const applyNewChat = (
    projectPath: string,
    options: { restoreDraft?: boolean; updateUrl?: boolean; fallback?: NewChatFallback } = {},
  ) => {
    // No usable project is still a valid new-chat page: the picker asks for one,
    // and the composer refuses to send until a directory exists.
    const path = projectPath || null;
    setNewChatFallback(path ? (options.fallback ?? null) : null);
    const previousId = activeSessionRef.current;
    if (previousId && composerDirtyRef.current) {
      persistSessionDraft(previousId, inputRef.current, attachmentsRef.current);
      syncDraftPresence(previousId);
    } else if (composerDirtyRef.current && (inputRef.current || attachmentsRef.current.images.length > 0)) {
      // Restarting from a new-chat draft reloads the global draft below; the
      // last keystrokes must land there before the debounce is canceled.
      saveDraft({ text: inputRef.current, ...attachmentsRef.current });
    }
    // The text just written belongs to the conversation being left; a pending
    // debounce must not fire after the composer has no session.
    cancelDraftWrite();
    const wasDraft = !activeSessionRef.current;
    // A new draft starts from the account's remembered runtime; one already
    // open keeps what the user picked in it. The model and effort are read
    // from account memory while they stay undefined.
    const memoryReady = Boolean(preferences) && Boolean(backends && backends.length > 0);
    const nextBackend =
      !wasDraft && memoryReady && backends ? resolveDraftBackend(preferences, backends) : draftBackend;
    if (!wasDraft) {
      setDraftBackend(nextBackend);
      setDraftModel(undefined);
      setDraftEffort(undefined);
      setDraftFastMode(undefined);
      setDraftUltracode(undefined);
    }
    activeSessionRef.current = null;
    activeProjectRef.current = path;
    endDraftOwnership('new_chat');
    draftRef.current = null;
    setDraftRunId(null);
    setActiveSessionId(null);
    setActiveProjectPath(path);
    // A new conversation starts from the mode last picked in the UI, or `auto`
    // when nothing was ever picked; the mode of the session we just left must
    // not follow it here. Resolve it directly too: staying in a same-project
    // draft changes no state dependency, so the mode effect below will not run
    // again. The popstate handler calls this from an older render, which is why
    // the pick comes from a ref rather than this render's preferences.
    const lastPicked = resolveLastPicked(preferencesSnapshotRef.current);
    // The runtime this draft will start on may not run the remembered mode.
    const permissionMode = resolvePermissionMode(backends, nextBackend, lastPicked);
    modeSyncRef.current = `draft:${path ?? ''}|${lastPicked}|${nextBackend}|${permissionMode}`;
    setChatMode('normal');
    setPermissionMode(permissionMode);
    // The explicit prompt pick is per draft and never follows the previous
    // chat; without one the new draft follows the configured default live.
    setDraftSystemPromptPick(undefined);
    const restoreDraft = !wasDraft && options.restoreDraft !== false;
    if (restoreDraft) {
      const draft = loadDraft();
      applyComposerText(draft.text);
      updateAttachments(() => reconcileAttachments(draft.images, draft.imageKeys));
      composerDirtyRef.current = false;
    }
    setView('chat');
    followBottomIntent();
    if (options.updateUrl !== false) pushSessionPath(null);
  };

  const newChat = (projectPath: string, fallback?: NewChatFallback) => {
    setView('chat');
    if (isMobile) setMobileChatOpen(true);
    // The next draft defaults to the directory this one actually got. A page
    // with no usable project keeps the previous memory instead of erasing it.
    if (projectPath) saveNewChatProjectPath(projectPath);
    applyNewChat(projectPath, { fallback });
    // The draft is a page of its own in the trail, so 后退 returns to the
    // view it was started from; a draft without a project is still a page.
    if (!isMobile) {
      commitNavigation({ kind: 'chat', sessionId: null, projectPath: projectPath || undefined, fallback });
    }
  };

  /** New conversation in the active project, keeping a merged source's real cwd. */
  const startNewChat = () => {
    const target = newChatProjectPath();
    newChat(target.path, target.fallback);
  };

  /**
   * Restore one entry of the 会话 tab's trail. The address bar is corrected by
   * the sync effect below: history restore never pushes a new browser step.
   */
  const applyChatNavigation = (state: ChatNavigationState) => {
    if (state.sessionId === null) {
      // A draft is restored in the project it was started from, not in
      // whichever project the trail left active. A trail entry without a
      // project (recorded before this memory existed) follows the new-chat
      // memory, never the conversation the trail happened to leave.
      const target = restoredDraftTarget(
        state.projectPath ??
          loadNewChatProjectPath() ??
          activeProjectRef.current ??
          sessionsRef.current[0]?.projectPath ??
          '',
      );
      applyNewChat(target.path, {
        restoreDraft: true,
        updateUrl: false,
        fallback: state.fallback ?? target.fallback,
      });
      return;
    }
    const known = findSession(state.sessionId);
    if (known) {
      applySession(known);
      return;
    }
    applyUnknownSession(state.sessionId);
  };
  const applyChatNavigationRef = useRef(applyChatNavigation);
  applyChatNavigationRef.current = applyChatNavigation;

  // The trail belongs to the window's desktop layout. A phone's own back
  // gesture already walks the pages it pushed; its rail replaces entries.
  useEffect(() => {
    if (isMobile) return;
    registerNavigationAdapter({
      keyOf: navigationKey,
      activate: (state) => {
        if (state.kind === 'view') {
          setView(state.view);
          // A trail move owns the page; the address bar follows without
          // pushing a new browser step, like the chat restore below.
          pushViewPath(state.view, true);
          return;
        }
        applyChatNavigationRef.current(state);
      },
    });
    const initialView = viewRef.current;
    initNavigation(
      initialView === 'extensions' || initialView === 'costs' || initialView === 'remote'
        ? { kind: 'view', view: initialView }
        : {
            kind: 'chat',
            sessionId: activeSessionRef.current,
            projectPath: activeSessionRef.current === null ? (activeProjectRef.current ?? undefined) : undefined,
            fallback: activeSessionRef.current === null ? (newChatFallbackRef.current ?? undefined) : undefined,
          },
    );
  }, [isMobile]);

  // The maximized workbench owns the screen only inside the chat view; a
  // full-page destination swaps the workspace out, so its trail stays active
  // and the workbench flag just waits for the return to chat.
  const workbenchOwnsHistory = view === 'chat' && layout.rightMaximized;

  // Mouse side buttons drive the workspace trail. Settings mounts its own
  // handler (SettingsEntry), so the two are never active at the same time and
  // the workspace hook stays where it was before settings gained the buttons.
  useHistoryMouseButtons(!isMobile && view !== 'settings', (direction) => {
    if (workbenchOwnsHistory) return;
    moveNavigation(direction);
  });

  // Automatic transitions (initial load, draft promotion, a deletion) change
  // the active conversation without a user navigation. The current entry
  // follows it when the cursor is on a conversation; a full-page destination
  // must not be overwritten by background session changes.
  useEffect(() => {
    if (isMobile) return;
    const current = readCurrentNavigation();
    if (current?.kind !== 'chat') return;
    replaceNavigation({
      kind: 'chat',
      sessionId: activeSessionId,
      projectPath: activeSessionId === null ? (activeProjectRef.current ?? undefined) : undefined,
      fallback: activeSessionId === null ? (newChatFallbackRef.current ?? undefined) : undefined,
    });
  }, [activeSessionId, isMobile, activeProjectPath]);

  useEffect(() => {
    const onPopState = () => {
      // A phone overlay pushes one shared guard entry. Back closes the
      // top-most overlay (dialog, sheet, preview) and stops there; it must not
      // also run the page navigation below.
      if (consumeOverlayBack()) return;
      // The palette owns exactly one history entry. A back press pops it;
      // closing from the UI pops it too, but must not also replay navigation.
      const searchMode = searchHistoryRef.current;
      if (searchMode) {
        searchHistoryRef.current = null;
        setSearchOpen(false);
        if (searchMode === 'navigating') {
          const navigate = searchNavRef.current;
          searchNavRef.current = null;
          navigate?.();
        }
        return;
      }
      // Back from the workbench or terminal closes that surface and leaves the
      // conversation underneath, instead of popping the session URL. The
      // marker on the entry below the guard proves this pop is its own.
      const returnToken = (window.history.state as { mobileSurfaceReturn?: string } | null)?.mobileSurfaceReturn;
      if (mobileSurfaceBackRef.current) {
        const claimed = returnToken === mobileSurfaceBackRef.current;
        // A control already closed the surface; this pop is bookkeeping. Do
        // not let a stale token swallow an unrelated back press either.
        mobileSurfaceBackRef.current = null;
        if (claimed) return;
      }
      const surfaceGuard = mobileSurfaceRef.current;
      if (surfaceGuard && returnToken === surfaceGuard.token) {
        mobileSurfaceRef.current = null;
        closeSurfaceState(surfaceGuard.surface);
        return;
      }
      // Bottom-bar destinations are siblings, not a stack. A back gesture that
      // lands on another root keeps the tab currently on screen; only pushed
      // pages (a conversation, a settings section, 远程连接) pop normally.
      if (isMobile && mobileRootActiveRef.current) {
        const path = window.location.pathname.replace(/\/+$/, '') || '/';
        const rootDestination = path === '/' || viewFromPath() !== null;
        if (rootDestination) {
          const suffix = `${window.location.search}${window.location.hash}`;
          // The pop moved back one entry; this push fills its slot and clears
          // the forward list, so history depth stays constant however often
          // back is pressed.
          window.history.pushState({ mobileRoot: true }, '', `${mobileRootPath(viewRef.current)}${suffix}`);
          return;
        }
      }
      const shellView = viewFromPath();
      if (shellView) {
        setView(shellView);
        if (isMobile) {
          // Settings sections are a stack inside `/settings`; the pushed
          // history entry carries which one is open.
          const page =
            shellView === 'settings'
              ? ((window.history.state as { mobileSettingsPage?: SettingsTab } | null)?.mobileSettingsPage ?? null)
              : null;
          // A section for a runtime this machine cannot start is not a page
          // here; before the list arrives, restore optimistically and let the
          // convergence effect settle it.
          const reachable =
            page !== 'codex' || backendsRef.current === null || hasAvailableBackend(backendsRef.current, 'codex');
          setMobileSettingsPage(reachable ? page : null);
          if (page) setSettingsTab(reachable ? page : 'general');
        } else if (shellView !== 'settings') {
          // A browser back/forward to a full-page destination aligns the
          // trail; settings is outside it and leaves the cursor untouched.
          reconcileNavigation({ kind: 'view', view: shellView });
        }
        return;
      }
      const id = sessionIdFromPath();
      // Back from `/costs` or `/extensions` to the current conversation: the id
      // did not change, but the shell view must.
      setView('chat');
      setMobileSettingsPage(null);
      if (id === activeSessionRef.current) {
        // A browser's own back/forward can land on another step that shows the
        // same conversation; follow it without re-applying the transcript. A
        // draft step still has to name its project, or it cannot match the
        // entry the trail recorded and would truncate the forward path.
        if (!isMobile) {
          reconcileNavigation(
            id === null
              ? {
                  kind: 'chat',
                  sessionId: null,
                  projectPath: activeProjectRef.current ?? undefined,
                  fallback: newChatFallbackRef.current ?? undefined,
                }
              : { kind: 'chat', sessionId: id },
          );
        }
        // The address bar can leave the conversation while the transcript
        // stays applied: on a phone that is exactly "back to the list".
        if (isMobile) setMobileChatOpen(Boolean(id));
        return;
      }
      if (!id) {
        if (isMobile) {
          // The list is the page under the conversation: keep the transcript
          // applied so the exit slide keeps its content instead of repainting
          // the draft hero inside the animation. The header's back button
          // leaves the same state behind.
          setMobileChatOpen(false);
          return;
        }
        // The browser's own back/forward built this step; it carries no trail
        // record. Restore the draft where the new-chat memory points, not in
        // the conversation the history happened to leave.
        const target = restoredDraftTarget(loadNewChatProjectPath());
        applyNewChat(target.path, {
          restoreDraft: true,
          updateUrl: false,
          fallback: target.fallback,
        });
        reconcileNavigation({
          kind: 'chat',
          sessionId: null,
          projectPath: target.path,
          fallback: target.fallback,
        });
        return;
      }
      if (isMobile) setMobileChatOpen(true);
      const session = findSession(id);
      if (session) {
        applySession(session);
        if (!isMobile) reconcileNavigation({ kind: 'chat', sessionId: id });
        return;
      }
      // Deep links can arrive before the list does; let the normal detail
      // loader resolve it, and surface 404 through missingSessionId.
      const previousId = activeSessionRef.current;
      if (previousId && composerDirtyRef.current) {
        persistSessionDraft(previousId, inputRef.current, attachmentsRef.current);
        syncDraftPresence(previousId);
      } else if (composerDirtyRef.current && (inputRef.current || attachmentsRef.current.images.length > 0)) {
        // Leaving a not-yet-promoted new chat: keep its unpersisted text in the
        // global draft instead of letting the fill below cancel the write.
        saveDraft({ text: inputRef.current, ...attachmentsRef.current });
      }
      const draft = getComposerDraft(id);
      endDraftOwnership('sidebar');
      clearAbandonedDraftPrompt();
      draftRef.current = null;
      setDraftRunId(null);
      activeSessionRef.current = id;
      setActiveSessionId(id);
      applyComposerText(draft.text);
      updateAttachments(() => reconcileAttachments(draft.images, draft.imageKeys));
      composerDirtyRef.current = false;
      stickRef.current = true;
      pendingBottomRef.current = true;
      if (!isMobile) reconcileNavigation({ kind: 'chat', sessionId: id });
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [isMobile, closeSurfaceState]);

  useEffect(() => {
    // The address bar belongs to the conversation only while it is on screen;
    // `/costs` and `/extensions` own it otherwise.
    if (view !== 'chat') return;
    // A phone's conversation tab can show the list with a conversation still
    // applied underneath it. The list is `/`, not that conversation's URL:
    // otherwise a reload would push the user back into the transcript.
    if (isMobile && !mobileChatOpen) {
      if (sessionIdFromPath()) pushSessionPath(null, true);
      return;
    }
    const pathId = sessionIdFromPath();
    // Both a draft and a full-page path yield no session id, so compare the
    // path kind too: returning from a view to a draft must rewrite the URL.
    if (pathId === activeSessionId && viewFromPath() === null) return;
    // Sidebar/back-forward actions write their own history entry; this only
    // corrects automatic transitions (initial load, draft promotion, delete).
    pushSessionPath(activeSessionId, true);
  }, [activeSessionId, view, isMobile, mobileChatOpen]);

  /**
   * The draft page ("new conversation") is a pushed page whose URL is the
   * list's, so it needs a history step of its own: without one the system back
   * gesture falls through to whatever page preceded the list — often 用量 or
   * 扩展. Keep one marked entry for as long as the draft is on screen.
   *
   * This runs after the address-bar effect above: a deleted conversation or a
   * 404 first normalizes the current entry to `/`, so the draft step is never
   * stacked above a dead `/session/<id>` the next back would land on.
   */
  const mobileDraftRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isMobile) {
      mobileDraftRef.current = null;
      return;
    }
    const state = { ...((window.history.state ?? {}) as Record<string, unknown>) };
    const drafting = view === 'chat' && mobileChatOpen && !activeSessionId;
    if (!drafting) {
      const token = mobileDraftRef.current;
      mobileDraftRef.current = null;
      if (!token || state.mobileDraft !== token) return;
      // The step did not become a conversation, or the list came back: drop
      // the marker while that entry is still the current one.
      delete state.mobileDraft;
      window.history.replaceState(Object.keys(state).length > 0 ? state : null, '', window.location.href);
      return;
    }
    if (mobileDraftRef.current && state.mobileDraft === mobileDraftRef.current) return;
    // A menu still registered for back hands its entry over before the draft
    // takes it; otherwise the pending release would pop the draft.
    dismissPhoneOverlays();
    delete state.mobileOverlay;
    const token = uid();
    mobileDraftRef.current = token;
    window.history.pushState({ ...state, mobileDraft: token }, '', window.location.href);
  }, [isMobile, view, mobileChatOpen, activeSessionId]);

  const addProject = async (projectPath: string) => {
    try {
      const project = await api.addProject(projectPath);
      setPickerOpen(false);
      await refreshList();
      newChat(project.path);
    } catch (error) {
      setToast({ message: error instanceof Error ? error.message : String(error), tone: 'error' });
    }
  };

  // The desktop shell asks the OS for a folder, so the path is absolute and the
  // in-app picker never opens. A browser cannot read `File.path`, so it keeps
  // using FsPicker.
  const addProjectFromSystem = async () => {
    if (!desktopBridge?.pickDirectory) {
      setPickerOpen(true);
      return;
    }
    try {
      const projectPath = await desktopBridge.pickDirectory();
      if (projectPath) await addProject(projectPath);
    } catch (error) {
      setToast({ message: error instanceof Error ? error.message : String(error), tone: 'error' });
    }
  };

  // Hermit-only alias; the folder on disk keeps its name. Removal drops the
  // alias with the entry, so a re-added folder shows its basename again.
  const renameProject = async (project: ProjectInfo, name: string) => {
    const trimmed = name.trim();
    overrideProjectName(project.id, trimmed);
    try {
      const updated = await api.renameProject(project.id, trimmed);
      commitProjectName(project.id, updated.name);
      await refreshList();
    } catch (error) {
      overrideProjectName(project.id, null);
      setToast({ message: error instanceof Error ? error.message : String(error), tone: 'error' });
    }
  };

  const openProjectInFileManager = async (project: ProjectInfo) => {
    try {
      await api.openProjectInFileManager(project.id);
    } catch (error) {
      setToast({ message: error instanceof Error ? error.message : String(error), tone: 'error' });
    }
  };

  const togglePin = async (session: SessionSummary) => {
    sidebarEditSeqRef.current += 1;
    clearSidebarUndo();
    const pinned = !session.pinnedAt;
    await enqueueSessionMutation({
      sessionId: session.id,
      kind: 'pin',
      patch: { pinnedAt: pinned ? new Date().toISOString() : undefined },
      preferences: {},
      request: () => api.pinSession(session.id, pinned),
    });
  };

  const setSessionUnreadState = async (session: SessionSummary, unread: boolean) => {
    // Remember that this window asked for the mark, so the acknowledgement
    // effect does not immediately clear it while the conversation stays open.
    if (unread) manualUnreadRef.current.add(session.id);
    else manualUnreadRef.current.delete(session.id);
    await enqueueSessionMutation({
      sessionId: session.id,
      kind: 'unread',
      patch: { unreadAt: unread ? new Date().toISOString() : undefined },
      request: () => api.setSessionUnread(session.id, unread),
      onFailure: () => {
        if (unread) manualUnreadRef.current.delete(session.id);
      },
    });
  };

  const toggleUnread = (session: SessionSummary) => setSessionUnreadState(session, !session.unreadAt);

  /**
   * A phone settings section is a pushed page inside `/settings`. Give it a
   * history entry so the system back gesture returns to the index instead of
   * leaving settings outright; its own back button pops that entry.
   */
  const changeMobileSettingsPage = useCallback(
    (page: SettingsTab | null) => {
      if (page) {
        setMobileSettingsPage(page);
        setSettingsTab(page);
        if (isMobile) {
          // A section is a pushed page like any other: it must not land above
          // a menu or preview that still owns the back gesture.
          dismissPhoneOverlays();
          window.history.pushState({ mobileSettingsPage: page }, '', window.location.href);
        }
        return;
      }
      if (isMobile && window.history.state?.mobileSettingsPage) {
        window.history.back();
        return;
      }
      setMobileSettingsPage(null);
    },
    [isMobile],
  );

  const openArchivedSettings = useCallback(() => {
    setView('settings');
    pushViewPath('settings');
    // The toast can open the section directly; the index entry is the history
    // step in between, so system back lands there rather than leaving settings.
    changeMobileSettingsPage('archived');
  }, [changeMobileSettingsPage]);

  // The model menu links to the prompt library; like the archive toast it
  // opens that section directly and keeps the settings index as the back step.
  const openPromptsSettings = useCallback(() => {
    setView('settings');
    pushViewPath('settings');
    changeMobileSettingsPage('prompts');
  }, [changeMobileSettingsPage]);

  // Opening settings always lands on 通用; only entry points that name a
  // section (the archive toast) open that one.
  const openSettings = useCallback(() => {
    setSettingsTab('general');
    setMobileSettingsPage(null);
    setView('settings');
    pushViewPath('settings');
  }, []);

  // Leaving a shell view goes through the address bar too: the path is the
  // serialized view, so a reload must not land back on the page we just left.
  const closeSettings = useCallback(() => {
    // A phone leaves settings for the conversation list, not for whichever
    // transcript happened to be loaded underneath.
    if (isMobile) {
      setView('chat');
      setMobileChatOpen(false);
      setMobileSettingsPage(null);
      pushSessionPath(null, true);
      return;
    }
    const target = lastViewRef.current;
    setView(target);
    if (target === 'chat') pushSessionPath(activeSessionRef.current, true);
    else pushViewPath(target, true);
  }, [isMobile]);

  const openRemote = useCallback(() => {
    // A phone opens this from inside settings, where the rail cannot preload.
    preloadViewOnIntent('remote');
    setView('remote');
    pushViewPath('remote');
    if (!isMobile) commitNavigation({ kind: 'view', view: 'remote' });
  }, [isMobile]);

  const openCosts = useCallback(() => {
    setView('costs');
    pushViewPath('costs');
    if (!isMobile) commitNavigation({ kind: 'view', view: 'costs' });
  }, [isMobile]);

  const openExtensions = useCallback(() => {
    setView('extensions');
    pushViewPath('extensions');
    if (!isMobile) commitNavigation({ kind: 'view', view: 'extensions' });
  }, [isMobile]);

  // 远程连接 lives inside settings on a phone; the desktop rail opens it
  // directly. Either way the address bar names the page.
  const closeRemote = useCallback(() => {
    setView('settings');
    setMobileSettingsPage(null);
    pushViewPath('settings', true);
  }, []);

  /**
   * The bottom bar switches siblings, not pages: replacing the history entry
   * (instead of pushing) means back never walks from one tab to another. The
   * root-tab trap in the popstate handler keeps an outside back press on the
   * tab that is on screen.
   */
  const switchMobileTab = useCallback((tab: MobileTab) => {
    setMobileSettingsPage(null);
    if (tab === 'chat') {
      setView('chat');
      setMobileChatOpen(false);
      pushSessionPath(null, true);
      return;
    }
    if (tab === 'settings') {
      setSettingsTab('general');
      setView('settings');
      pushViewPath('settings', true);
      return;
    }
    setView(tab);
    pushViewPath(tab, true);
  }, []);

  const setSessionArchived = useCallback(
    async (session: SessionSummary, archived: boolean): Promise<void> => {
      const patch = archived
        ? {
            archivedAt: new Date().toISOString(),
            unreadAt: undefined,
            waitingAcked: undefined,
            waitingEpisode: undefined,
          }
        : { archivedAt: undefined };
      await enqueueSessionMutation({
        sessionId: session.id,
        kind: 'archive',
        patch,
        request: () => api.archiveSession(session.id, archived),
        onSuccess: (response) => {
          const target = response.session ?? session;
          if (archived) {
            setToast({
              // The verbs stay in the sentence: this is a status line, not a dialog.
              message: (
                <Trans>
                  会话已归档，可{' '}
                  <button
                    type="button"
                    className="hm-toast-link"
                    onClick={() => void setSessionArchived(target, false)}
                  >
                    撤销
                  </button>{' '}
                  或{' '}
                  <button type="button" className="hm-toast-link" onClick={openArchivedSettings}>
                    查看已归档会话
                  </button>
                </Trans>
              ),
              icon: <CheckIcon size={14} />,
              dismissible: true,
              // Leaves time to undo or jump to the archived list.
              duration: 8000,
            });
          } else {
            setToast({
              message: t`会话已恢复`,
              tone: 'success',
            });
          }
        },
      });
    },
    [enqueueSessionMutation, openArchivedSettings, setToast],
  );

  const toggleArchive = (session: SessionSummary) => void setSessionArchived(session, !session.archivedAt);

  const renameSession = async (session: SessionSummary, title: string) => {
    await enqueueSessionMutation({
      sessionId: session.id,
      kind: 'rename',
      patch: { title },
      request: () => api.renameSession(session.id, title),
    });
  };

  const editResend = useCallback(
    (item: Extract<Item, { kind: 'user' }>, text: string, images: ImageRef[]) => {
      const sessionId = activeSessionRef.current;
      const projectPath = activeProjectRef.current;
      if (!sessionId || !projectPath) {
        setToast(t`先打开一个会话`);
        return;
      }
      // The cut point: a runtime with a message chain resumes before the
      // parent row, one that can only truncate by turn uses the turn id.
      const parentId = item.parentId ?? item.editTurnId;
      if (!parentId) {
        setToast({ message: t`第一条消息没有可恢复的父链，不能修改`, tone: 'error' });
        return;
      }
      const runId = uid();
      const turnUuid = uid();
      const effectiveMode: PermissionMode = chatMode === 'plan' ? 'plan' : permissionMode;
      const model = selectedModel ?? undefined;
      const sent = sendRef.current({
        type: 'run',
        runId,
        sessionId,
        cwd: projectPath,
        text,
        uuid: turnUuid,
        permissionMode: effectiveMode,
        ...(chatMode === 'plan' ? { planBaseMode: permissionMode } : {}),
        resumeSessionAt: parentId,
        editFrom: item.id,
        ...(item.timestamp ? { editFromAt: item.timestamp } : {}),
        ...(images.length > 0 ? { images: images.map((image) => image.id) } : {}),
        ...(model ? { model } : {}),
        effort: selectedEffort,
        fastMode: selectedFastMode,
        ultracode: selectedUltracode,
      });
      if (!sent) {
        setToast(connectionEditKeepToast(connectionStatusRef.current));
        return;
      }
      cancelNavJumpRef.current('send');
      invalidateOutline(sessionId);
      recordInFlightSend(inFlightSendsRef.current, {
        runId,
        itemId: turnUuid,
        sessionId,
        text,
        images,
        sentAt: Date.now(),
      });
      dispatch({
        type: 'local-run',
        runId,
        uuid: turnUuid,
        sessionId,
        cwd: projectPath,
        text,
        images,
        editFrom: item.id,
        ...(item.timestamp ? { editFromAt: item.timestamp } : {}),
        permissionMode: effectiveMode,
        ...(chatMode === 'plan' ? { planBaseMode: permissionMode } : {}),
        ...(model ? { model } : {}),
        effort: selectedEffort,
        fastMode: selectedFastMode,
        ultracode: selectedUltracode,
        delivery: 'sending',
      });
      followBottomIntent();
      setToast(t`已从这条消息重新生成`);
    },
    [
      chatMode,
      permissionMode,
      selectedModel,
      selectedEffort,
      selectedFastMode,
      selectedUltracode,
      followBottomIntent,
      invalidateOutline,
    ],
  );

  const askSide = useCallback((text: string) => {
    const sessionId = activeSessionRef.current;
    const cwd = activeProjectRef.current;
    const trimmed = text.trim();
    if (!sessionId || !cwd || !trimmed) return false;
    const requestId = uid();
    const sent = sendRef.current({
      type: 'side_question',
      requestId,
      sessionId,
      cwd,
      text: trimmed,
    });
    if (!sent) {
      setToast(connectionRetryToast(connectionStatusRef.current));
      return false;
    }
    setSideChats((prev) => {
      const current = prev[sessionId] ?? { messages: [], pending: false, activeRequestId: null };
      return {
        ...prev,
        [sessionId]: {
          pending: true,
          activeRequestId: requestId,
          messages: [
            ...current.messages,
            { id: `${requestId}:user`, role: 'user', text: trimmed },
            { id: requestId, role: 'assistant', text: '' },
          ],
        },
      };
    });
    return true;
  }, []);

  const runFork = useCallback(
    async (
      sessionId: string,
      options: {
        title?: string;
        upToMessageId?: string;
        toast?: string;
        safe?: { controlRevision: string; forkToken: string };
        refreshOnConflict?: boolean;
      } = {},
    ) => {
      try {
        const result = await api.forkSession(sessionId, {
          ...(options.title ? { title: options.title } : {}),
          ...(options.upToMessageId ? { upToMessageId: options.upToMessageId } : {}),
          ...(options.safe ? { mode: 'safe' as const, expected: options.safe } : {}),
        });
        await refreshList();
        // Switching to the fork clears the composer, and the draft write is
        // debounced: keep the last keystrokes before they are canceled.
        persistComposerDraft();
        activeSessionRef.current = result.sessionId;
        activeProjectRef.current = result.projectPath;
        setActiveSessionId(result.sessionId);
        setActiveProjectPath(result.projectPath);
        setDraftRunId(null);
        clearComposerInput();
        clearImages();
        composerDirtyRef.current = false;
        setView('chat');
        if (!isMobile) commitNavigation({ kind: 'chat', sessionId: result.sessionId });
        stickRef.current = true;
        pendingBottomRef.current = true;
        setToast(
          result.systemPromptWarning === 'binding_write_failed'
            ? { message: t`已创建分叉会话，但提示词绑定未写入；新会话可能沿用原会话的提示词`, tone: 'error' }
            : (options.toast ?? t`已创建分叉会话`),
          'chat',
        );
      } catch (error) {
        const code = error instanceof ApiError && typeof error.body?.code === 'string' ? error.body.code : '';
        if (options.refreshOnConflict && (code === 'session_fork_changed' || code === 'session_fork_unavailable')) {
          // The plan or token drifted: refresh so the dock shows the current
          // state, and leave the retry to the reader.
          void refreshList();
          void refreshDetail(sessionId, true);
          setToast(
            {
              message: errorText(code, error instanceof Error ? error.message : t`分叉会话失败`),
              tone: 'error',
            },
            'chat',
          );
          return;
        }
        const actions = promptRepairActions(code, sessionId);
        setToast(
          {
            message: error instanceof Error ? error.message : t`分叉会话失败`,
            tone: 'error',
            ...(actions ? { actions } : {}),
          },
          'chat',
        );
      }
    },
    [promptRepairActions, refreshList, refreshDetail, persistComposerDraft, isMobile],
  );

  const forkSession = (session: SessionSummary, title?: string) => {
    if (session.control) {
      setToast({ message: errorText('session_controlled', t`会话正在被占用，暂时不能在这里继续。`), tone: 'error' });
      return Promise.resolve();
    }
    return runFork(session.id, title ? { title } : {});
  };

  /**
   * Fork right after one AI reply; the server moves the cut to the turn end.
   * Stable on purpose: every turn group receives it, and a new identity would
   * re-render all of them on unrelated state changes.
   */
  const forkFromMessage = useCallback(
    async (chainUuid: string) => {
      const id = activeSessionRef.current;
      if (!id) return;
      await runFork(id, {
        upToMessageId: chainUuid,
        toast: t`已从这条回复分叉`,
      });
    },
    [runFork],
  );

  forkRef.current = (title) => {
    const id = activeSessionRef.current;
    if (!id) return;
    const session = findSession(id) ?? sessionDetailRef.current?.summary;
    if (session) void forkSession(session, title);
  };

  /** Safe fork from the control dock: sends the shown plan token, never retries. */
  const runSafeFork = async (shownFork?: SessionControlForkPlan) => {
    const sessionId = activeSessionRef.current;
    if (!sessionId) return;
    const summary = findSession(sessionId) ?? sessionDetailRef.current?.summary;
    const control = summary?.control;
    const fork = shownFork ?? (control ? controlForkPlan(control) : null);
    if (!control || !fork) return;
    notifyByView.chat(t`正在打开分叉会话…`);
    await runFork(sessionId, {
      safe: { controlRevision: control.revision, forkToken: fork.token },
      refreshOnConflict: true,
    });
  };

  const closeRelocateDialog = (token: number): void => {
    if (relocateConfirmTokenRef.current !== token) return;
    relocateConfirmTokenRef.current = null;
    pendingRelocateConfirmRef.current = null;
    setConfirm((prev) => (prev?.kind === 'relocate-session' ? null : prev));
    setConfirmBusy(false);
  };

  const relocateSession = async (session: SessionSummary, projectPath: string): Promise<void> => {
    const targetProject = projectForPath(projects, projectPath);
    const optimisticPath = targetProject?.path ?? projectPath;
    const token = ++relocateTokenSeqRef.current;
    await enqueueSessionMutation({
      sessionId: session.id,
      kind: 'relocate',
      dedupeKey: `relocate:${session.id}`,
      patch: {
        projectPath: optimisticPath,
        ...(targetProject ? { projectId: targetProject.id } : {}),
      },
      silentFailure: true,
      request: async () => {
        let result = await api.relocateSession(session.id, projectPath);
        if (!result.ok) {
          const needsTrust = result;
          const trust = await new Promise<{ trustAccepted: true; trustedDirectory: string }>((resolve, reject) => {
            relocateConfirmTokenRef.current = token;
            pendingRelocateConfirmRef.current = {
              directory: needsTrust.directory,
              resolve,
              reject,
            };
            setConfirmBusy(false);
            setConfirm({
              kind: 'relocate-session',
              session,
              projectPath,
              projectName: targetProject?.name ?? projectPath,
              directory: needsTrust.directory,
              ...(needsTrust.trustRoot ? { trustRoot: needsTrust.trustRoot } : {}),
            });
          });
          result = await api.relocateSession(session.id, projectPath, trust);
          if (!result.ok) {
            throw new ApiError(t`运行时仍要求信任目录，移动未完成`, 400, { code: 'session_relocate_failed' });
          }
        }
        return {
          patch: { projectPath: result.projectPath, projectId: result.projectId },
        };
      },
      onSuccess: (response) => {
        const movedPath = response.patch?.projectPath ?? projectPath;
        closeRelocateDialog(token);
        if (activeSessionRef.current === session.id) {
          activeProjectRef.current = movedPath;
          setActiveProjectPath(movedPath);
        }
        if (sidebarMode !== 'projects') {
          setSidebarMode('projects');
          saveSidebarMode('projects');
        }
        relocateRevealSeqRef.current += 1;
        setRelocateReveal({
          sessionId: session.id,
          projectPath: movedPath,
          nonce: relocateRevealSeqRef.current,
        });
        const movedProject = projectForPath(projects, movedPath) ?? targetProject;
        notify(movedProject ? t`已将会话移至“${movedProject.name}”` : t`已移动会话`);
      },
      onFailure: (error, superseded) => {
        closeRelocateDialog(token);
        if (superseded || error instanceof RelocateCancelledError) return;
        const code = error instanceof ApiError && typeof error.body?.code === 'string' ? error.body.code : '';
        setToast({
          message: errorText(code, error instanceof Error ? error.message : t`移动会话失败`),
          tone: 'error',
        });
        if (code === 'session_relocate_running' || code === 'session_missing') void refreshList();
      },
    });
    if (relocateConfirmTokenRef.current === token && pendingRelocateConfirmRef.current) {
      const pending = pendingRelocateConfirmRef.current;
      pendingRelocateConfirmRef.current = null;
      pending.reject(new RelocateCancelledError());
    }
    closeRelocateDialog(token);
  };

  const confirmRelocateSession = () => {
    if (!confirm || confirm.kind !== 'relocate-session') return;
    const pending = pendingRelocateConfirmRef.current;
    if (!pending) return;
    pendingRelocateConfirmRef.current = null;
    setConfirmBusy(true);
    pending.resolve({ trustAccepted: true, trustedDirectory: pending.directory });
  };

  const cancelRelocateSession = () => {
    const pending = pendingRelocateConfirmRef.current;
    pendingRelocateConfirmRef.current = null;
    relocateConfirmTokenRef.current = null;
    setConfirm(null);
    setConfirmBusy(false);
    pending?.reject(new RelocateCancelledError());
  };

  const confirmDeleteSession = async () => {
    if (!confirm || confirm.kind !== 'delete-session') return;
    const target = confirm.session;
    const force = busySessionIds.has(target.id) || (pendingCounts[target.id] ?? 0) > 0;
    setConfirmBusy(true);
    const ticket = beginPreferenceWrite();
    try {
      sidebarEditSeqRef.current += 1;
      clearSidebarUndo();
      const result = await api.deleteSession(target.id, force);
      removeSessionLocal(target.id);
      settlePreferenceWrite(ticket, result.preferences);
      clearComposerDraft(target.id);
      syncDraftPresence(target.id);
      for (const terminalId of forgetSessionTabs(target.id)) {
        sendTermMessage({ type: 'terminal_terminate', terminalId });
      }
      dispatch({ type: 'session-deleted', sessionId: target.id });
      if (activeSessionRef.current === target.id) {
        activeSessionRef.current = null;
        setActiveSessionId(null);
        setDraftSystemPromptPick(undefined);
      }
      setConfirm(null);
      setToast({ message: t`会话已删除`, icon: <TrashIcon size={14} /> });
      void refreshList();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setToast({ message: t`运行中的会话需要先停止，请再确认一次`, tone: 'error' });
      } else {
        setToast({ message: error instanceof Error ? error.message : String(error), tone: 'error' });
      }
    } finally {
      endPreferenceWrite(ticket);
      setConfirmBusy(false);
    }
  };

  const confirmRemoveProject = async () => {
    if (!confirm || confirm.kind !== 'remove-project') return;
    const target = confirm.project;
    setConfirmBusy(true);
    try {
      await api.removeProject(target.id);
      const activePath = activeProjectRef.current;
      // Removing a merge target cascades the unmerge: its sources come back as
      // standalone projects, so a session living under a source path stays
      // valid. Only the target's own spellings disappear from the sidebar.
      const mergedSpellings = new Set(target.mergedSources ?? []);
      if (
        activePath &&
        (activePath === target.path || (target.paths ?? []).includes(activePath)) &&
        !mergedSpellings.has(activePath)
      ) {
        activeSessionRef.current = null;
        activeProjectRef.current = null;
        setActiveProjectPath(null);
        setActiveSessionId(null);
        setDraftSystemPromptPick(undefined);
      }
      setConfirm(null);
      await refreshList();
    } catch (error) {
      setToast({ message: error instanceof Error ? error.message : String(error), tone: 'error' });
    } finally {
      setConfirmBusy(false);
    }
  };

  /**
   * The ring is a shortcut for the CLI's own `/compact`, so it sends at once:
   * there is no second harness and no modal, and the draft is untouched. A
   * live turn cannot be compacted in place, but the CLI accepts the command at
   * the next dispatch boundary, so queue it there instead of refusing. A run
   * paused on background work has already finished its turn; there is nothing
   * to queue behind, so steer it into the live process the way Enter does. A
   * session held by another CLI has no Hermit run: a direct send would be
   * rejected as busy, so use the same queue and let the server release it when
   * that external turn goes idle.
   */
  const runCompact = () => {
    if (!activeSessionId) {
      setToast(t`先打开一个会话`);
      return;
    }
    if (controlled) {
      setToast({ message: errorText('session_controlled', t`会话正在被占用，暂时不能在这里继续。`), tone: 'error' });
      return;
    }
    const current = activeRunForSession(runsState, activeSessionId);
    if (current && !current.ended) {
      const projectPath = activeProjectRef.current;
      const effectiveMode: PermissionMode = chatMode === 'plan' ? 'plan' : permissionMode;
      const model = selectedModel ?? undefined;
      const sent = projectPath
        ? sendRef.current({
            type: 'interject',
            clientId: uid(),
            sessionId: activeSessionId,
            cwd: projectPath,
            text: '/compact',
            permissionMode: effectiveMode,
            ...(chatMode === 'plan' ? { planBaseMode: permissionMode } : {}),
            ...(model ? { model } : {}),
            effort: selectedEffort,
            fastMode: selectedFastMode,
            ultracode: selectedUltracode,
            mode: current && !current.ended && current.paused ? 'now' : 'queue',
          })
        : false;
      if (!sent) {
        setToast(connectionRetryToast(connectionStatusRef.current));
      }
      // The queued row is the feedback; the composer is not involved.
      return;
    }
    queueCommand('/compact');
  };

  /**
   * Clear the goal without touching the composer draft. A live run (or another
   * writer's queue) gets a steer; the server promotes it to `now` only for an
   * active goal loop and never hard-aborts. A refusal falls back to an idle
   * run in the `queue_ack` handler.
   */
  const clearGoal = () => {
    const sessionId = activeSessionRef.current;
    const projectPath = activeProjectRef.current;
    if (!sessionId) {
      setToast(t`先打开一个会话`);
      return;
    }
    if (!projectPath) {
      setToast(t`先选择一个项目`);
      return;
    }
    if (controlled) {
      setToast({ message: errorText('session_controlled', t`会话正在被占用，暂时不能在这里继续。`), tone: 'error' });
      return;
    }
    const current = activeRunForSession(runsState, sessionId);
    if (current && !current.ended) {
      const effectiveMode: PermissionMode = chatMode === 'plan' ? 'plan' : permissionMode;
      const model = selectedModel ?? undefined;
      const clientId = uid();
      const sent = sendRef.current({
        type: 'interject',
        clientId,
        sessionId,
        cwd: projectPath,
        text: '/goal clear',
        permissionMode: effectiveMode,
        ...(chatMode === 'plan' ? { planBaseMode: permissionMode } : {}),
        ...(model ? { model } : {}),
        effort: selectedEffort,
        fastMode: selectedFastMode,
        ultracode: selectedUltracode,
        mode: 'queue',
      });
      if (!sent) {
        setToast(connectionRetryToast(connectionStatusRef.current));
        return;
      }
      goalClearPendingRef.current = { clientId, sessionId };
      return;
    }
    sendChat('/goal clear', { preserveInput: true, command: true });
  };

  const confirmClearGoal = () => {
    setConfirm(null);
    clearGoal();
  };

  const jumpToPending = (): boolean => {
    const ids = pendingSessions(runsState);
    if (ids.length === 0) return false;
    const targetId = ids.find((id) => id !== activeSessionRef.current) ?? ids[0];
    const session = findSession(targetId);
    if (session) {
      selectSession(session);
      return true;
    }
    void refreshList().then(async () => {
      const next = findSession(targetId);
      if (next) selectSession(next);
      else setToast(t`待处理会话尚未出现在列表中，稍后再试`);
    });
    return true;
  };

  const modeTargetSession = () => activeSessionRef.current ?? viewRun?.sessionId ?? null;

  const changeChatMode = (mode: ChatMode) => {
    const live = viewRun && !viewRun.ended ? viewRun : null;
    const sessionId = modeTargetSession();
    if (mode === 'plan') {
      // Entering plan keeps the current permission mode as the base that the
      // approval will resume to. The server derives the same base when an
      // existing session stores its own mode, so this is only the fallback for
      // a draft.
      if (sessionId && !sendRef.current({ type: 'set_session_mode', sessionId, permissionMode: 'plan' })) {
        notifyConnectionRequired();
        return;
      }
      rememberModes({ chatMode: 'plan', permissionMode });
      return;
    }
    // Shift+Tab leaves plan by letting the server pick the CLI's plan-exit
    // target (bypass when this session used it, else auto, else acceptEdits).
    // A draft has no such history and returns to the base already in state.
    if (sessionId) {
      if (!sendRef.current({ type: 'exit_plan', sessionId })) {
        notifyConnectionRequired();
        return;
      }
    } else if (live && !sendRef.current({ type: 'set_permission_mode', runId: live.runId, permissionMode })) {
      notifyConnectionRequired();
      return;
    }
    rememberModes({ chatMode: 'normal' });
  };

  // The "+" panel offers plan as a plain switch: entering
  // plan sets the CLI's plan permission mode, leaving it follows the CLI.
  const togglePlan = () => {
    changeChatMode(chatMode === 'plan' ? 'normal' : 'plan');
  };

  const changePermissionMode = (mode: PermissionMode) => {
    // The permission chip is hidden while planning; if another path picks a
    // permission mode, that is a real mode switch and ends plan mode.
    const nextChatMode: ChatMode = chatMode === 'plan' ? 'normal' : chatMode;
    const sessionId = modeTargetSession();
    if (sessionId) {
      if (!sendRef.current({ type: 'set_session_mode', sessionId, permissionMode: mode })) {
        notifyConnectionRequired();
        return;
      }
    } else if (viewRun && !viewRun.ended) {
      if (!sendRef.current({ type: 'set_permission_mode', runId: viewRun.runId, permissionMode: mode })) {
        notifyConnectionRequired();
        return;
      }
    }
    rememberModes({ chatMode: nextChatMode, permissionMode: mode });
  };

  const exitPlan = () => {
    // Claude Code exits plan mode through the permission-mode switch; the
    // server owns the target because it depends on the session's bypass fact
    // and the project's settings. This works during a live run too.
    const sessionId = modeTargetSession();
    if (sessionId) {
      if (!sendRef.current({ type: 'exit_plan', sessionId })) {
        notifyConnectionRequired();
        return;
      }
    } else if (viewRun && !viewRun.ended) {
      if (!sendRef.current({ type: 'set_permission_mode', runId: viewRun.runId, permissionMode })) {
        notifyConnectionRequired();
        return;
      }
    }
    rememberModes({ chatMode: 'normal' });
  };

  /**
   * Leave plan mode for a client-side approval and wait until the server has
   * stored the exit target. `exit_plan` has no reply of its own; the
   * `session_mode` broadcast (or a session-scoped error) settles it.
   */
  const exitPlanForHandoff = (sessionId: string) =>
    new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (!planExitWaiters.current.delete(sessionId)) return;
        reject(new PlanHandoffFailure('exit_timeout'));
      }, 10_000);
      planExitWaiters.current.set(sessionId, { resolve, reject, timer });
      if (!sendRef.current({ type: 'exit_plan', sessionId })) {
        planExitWaiters.current.delete(sessionId);
        window.clearTimeout(timer);
        reject(new PlanHandoffFailure('disconnected'));
      }
    });

  const planHandoffErrorMessage = (error: unknown): string => {
    if (error instanceof PlanHandoffFailure) {
      switch (error.reason) {
        case 'empty_prompt':
          return t`计划批准没有返回可发送的内容`;
        case 'disconnected':
          return connectionRetryToast(connectionStatusRef.current);
        case 'exit_timeout':
          return errorText('permission_mode_not_applied', t`退出计划模式失败`);
      }
    }
    if (error instanceof Error && error.message) return error.message;
    return t`计划批准失败`;
  };

  /**
   * Approve the plan a runtime handed to the client: fetch the next turn's
   * prompt, leave plan mode through the server, then send that prompt as an
   * ordinary run. The card keeps the plan mode until the server confirms the
   * exit, so a failure leaves the reader where they were.
   */
  const approvePlanHandoff = async (text: PlanHandoffText) => {
    const sessionId = activeSessionRef.current;
    if (!sessionId || (planHandoffState?.sessionId === sessionId && planHandoffState.busy)) return;
    setPlanHandoffState({ sessionId, busy: true, error: null });
    try {
      await runPlanHandoff({
        prepare: () => api.preparePlanApproval(sessionId, text.markdown),
        exitPlan: async () => {
          await exitPlanForHandoff(sessionId);
          if (activeSessionRef.current === sessionId) rememberModes({ chatMode: 'normal' });
        },
        send: (prompt) => {
          // The reader moved to another conversation while the mode switch was
          // in flight; the exit stands, but there is no longer a composer to
          // send from, and that is not a failure of this approval.
          if (activeSessionRef.current !== sessionId) return true;
          return sendChatRef.current(prompt, { preserveInput: true, afterPlanExit: true });
        },
      });
      setPlanHandoffState(null);
      setApprovedPlanHandoffs((keys) => {
        const key = planHandoffKey(sessionId, text);
        return keys.includes(key) ? keys : [...keys, key];
      });
    } catch (error) {
      setPlanHandoffState({ sessionId, busy: false, error: planHandoffErrorMessage(error) });
    }
  };

  const changeSystemPrompt = (id: string) => {
    // The prompt is fixed into the session at creation; switching after that
    // would invalidate the cached prefix. A draft's first run already captured
    // its binding even before `session_started` promotes the session, so the
    // same lock applies while that run is in flight.
    if (activeSessionRef.current || draftRunId) {
      setToast({ message: t`已创建会话不能切换系统提示词`, tone: 'error' });
      return;
    }
    setDraftSystemPromptPick(id);
  };

  /**
   * Draft runtime pick. A model or effort chosen for the old runtime does not
   * carry over; a library prompt is text and stays, while a builtin belongs to
   * the runtime that declared it and is dropped.
   */
  const changeDraftBackend = (backend: AgentBackend) => {
    if (backend === draftBackend) return;
    draftBackendPickedRef.current = true;
    setDraftBackend(backend);
    setDraftModel(undefined);
    setDraftEffort(undefined);
    setDraftFastMode(undefined);
    setDraftUltracode(undefined);
    if (!promptPickSurvivesBackendChange(draftSystemPromptPick, backends, systemPrompts?.prompts)) {
      setDraftSystemPromptPick(undefined);
    }
  };

  /** Pin the runtimes the header keeps at hand; the account holds at most two. */
  const togglePinnedBackend = (backend: AgentBackend) => {
    const current = preferences;
    if (!current) return;
    const pinnedBackends = pinnedAfterToggle(current.pinnedBackends, backend);
    void runPreferenceWrite({
      request: () => api.savePreferences({ pinnedBackends }),
      optimistic: (value) => (value ? { ...value, pinnedBackends } : value),
      failureMessage: (error) => (error instanceof Error ? error.message : String(error)),
    });
  };

  const changeModel = async (model: string | null) => {
    const targetSession = activeSessionRef.current;
    // Account memory is written by the server when a session is created; an
    // in-session change stays with this conversation.
    if (targetSession) {
      if (!onlineRef.current) {
        notifyConnectionRequired();
        return;
      }
      if (viewRun && !viewRun.ended && model && !sendRef.current({ type: 'set_model', runId: viewRun.runId, model })) {
        notifyConnectionRequired();
        return;
      }
      setDraftModel(undefined);
      setSessionModelOverrides((current) => ({ ...current, [targetSession]: model }));
      const clearOverride = () =>
        setSessionModelOverrides((current) => {
          if (!Object.hasOwn(current, targetSession)) return current;
          const next = { ...current };
          delete next[targetSession];
          return next;
        });
      await enqueueSessionMutation({
        sessionId: targetSession,
        kind: 'model',
        patch: { preferredModel: model },
        request: () => api.setSessionModel(targetSession, model),
        onSuccess: clearOverride,
        onFailure: clearOverride,
      });
    } else {
      setDraftModel(model);
    }
  };

  const changeEffort = async (effort: string | null) => {
    const targetSession = activeSessionRef.current;
    if (!targetSession) {
      setDraftEffort(effort);
      return;
    }
    if (!onlineRef.current) {
      notifyConnectionRequired();
      return;
    }
    if (viewRun && !viewRun.ended && !sendRef.current({ type: 'set_effort', runId: viewRun.runId, effort })) {
      notifyConnectionRequired();
      return;
    }
    setDraftEffort(undefined);
    setSessionEffortOverrides((current) => ({
      ...current,
      [targetSession]: { value: effort, pending: true },
    }));
    const clearOverride = () =>
      setSessionEffortOverrides((current) => {
        if (!current[targetSession]) return current;
        const next = { ...current };
        delete next[targetSession];
        return next;
      });
    await enqueueSessionMutation({
      sessionId: targetSession,
      kind: 'effort',
      patch: { preferredEffort: effort },
      request: () => api.setSessionEffort(targetSession, effort),
      onSuccess: clearOverride,
      onFailure: clearOverride,
    });
  };

  const changeFastMode = async (fastMode: boolean | null) => {
    const targetSession = activeSessionRef.current;
    if (!targetSession) {
      setDraftFastMode(fastMode);
      return;
    }
    if (!onlineRef.current) {
      notifyConnectionRequired();
      return;
    }
    if (viewRun && !viewRun.ended && !sendRef.current({ type: 'set_fast_mode', runId: viewRun.runId, fastMode })) {
      notifyConnectionRequired();
      return;
    }
    setDraftFastMode(undefined);
    setSessionFastModeOverrides((current) => ({
      ...current,
      [targetSession]: { value: fastMode, pending: true },
    }));
    const clearOverride = () =>
      setSessionFastModeOverrides((current) => {
        if (!current[targetSession]) return current;
        const next = { ...current };
        delete next[targetSession];
        return next;
      });
    await enqueueSessionMutation({
      sessionId: targetSession,
      kind: 'fastMode',
      patch: { preferredFastMode: fastMode },
      request: () => api.setSessionFastMode(targetSession, fastMode),
      onSuccess: clearOverride,
      onFailure: clearOverride,
    });
  };

  const changeUltracode = async (ultracode: boolean | null) => {
    const targetSession = activeSessionRef.current;
    if (!targetSession) {
      setDraftUltracode(ultracode);
      return;
    }
    if (!onlineRef.current) {
      notifyConnectionRequired();
      return;
    }
    if (viewRun && !viewRun.ended && !sendRef.current({ type: 'set_ultracode', runId: viewRun.runId, ultracode })) {
      notifyConnectionRequired();
      return;
    }
    setDraftUltracode(undefined);
    setSessionUltracodeOverrides((current) => ({
      ...current,
      [targetSession]: { value: ultracode, pending: true },
    }));
    const clearOverride = () =>
      setSessionUltracodeOverrides((current) => {
        if (!current[targetSession]) return current;
        const next = { ...current };
        delete next[targetSession];
        return next;
      });
    await enqueueSessionMutation({
      sessionId: targetSession,
      kind: 'ultracode',
      patch: { preferredUltracode: ultracode },
      request: () => api.setSessionUltracode(targetSession, ultracode),
      onSuccess: clearOverride,
      onFailure: clearOverride,
    });
  };

  const refreshModels = () => {
    if (!cwd) return;
    if (!onlineRef.current) {
      notifyConnectionRequired();
      return;
    }
    if (viewRun && !viewRun.ended && !sendRef.current({ type: 'refresh_capabilities', cwd, runId: viewRun.runId })) {
      notifyConnectionRequired();
      return;
    }
    setRefreshingModels(true);
    if (viewRun && !viewRun.ended) {
      window.setTimeout(() => setRefreshingModels(false), 1200);
      return;
    }
    void api
      .capabilities(cwd, capabilitiesBackend, { warm: true })
      .then((result) => {
        setCapabilities(result);
        setCapabilitiesError(null);
        if (result.models.length === 0) {
          setToast(
            {
              message: t`暂时无法获取模型列表，请检查 ${backendName(capabilitiesBackend)} 是否可用`,
              tone: 'error',
            },
            'chat',
          );
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        setCapabilitiesError(message);
        setToast({ message, tone: 'error' }, 'chat');
      })
      .finally(() => setRefreshingModels(false));
  };

  const answerApproval = (approvalId: string, approved: boolean, message?: string, optionId?: string) => {
    // The server applies the option's target mode and persists it; the run
    // status it broadcasts moves this window out of plan with the CLI's target.
    if (
      !sendRef.current({ type: 'approval_answer', approvalId, approved, message, ...(optionId ? { optionId } : {}) })
    ) {
      notifyConnectionRequired();
    }
  };

  const answerQuestion = (
    requestId: string,
    answers: Record<string, string> | null,
    annotations?: Record<string, { preview?: string; notes?: string }>,
  ) => {
    if (!sendRef.current({ type: 'question_answer', requestId, answers, annotations })) {
      notifyConnectionRequired();
    }
  };

  const rejectQuestion = (
    requestId: string,
    kind?: 'chat',
    answers?: Record<string, string> | null,
    annotations?: Record<string, { preview?: string; notes?: string }>,
  ) => {
    if (!sendRef.current({ type: 'question_reject', requestId, kind, answers, annotations })) {
      notifyConnectionRequired();
    }
  };

  const answerPermission = (requestId: string, allow: boolean, remember: boolean) => {
    if (!sendRef.current({ type: 'permission_answer', requestId, allow, remember })) {
      notifyConnectionRequired();
    }
  };

  const stopRun = () => {
    if (!viewRun) return;
    if (!sendRef.current({ type: 'abort', runId: viewRun.runId })) {
      notifyConnectionRequired();
    }
  };

  const stopTask = (taskId: string) => {
    if (!viewRun) return;
    if (!sendRef.current({ type: 'stop_task', runId: viewRun.runId, taskId })) {
      notifyConnectionRequired();
    }
  };

  const interject = (mode: 'now' | 'queue', options: { forceQueue?: boolean } = {}) => {
    const trimmed = inputRef.current.trim();
    const sentAttachments = attachmentsRef.current;
    const sentImages = sentAttachments.images;
    // The CLI only reads `/compact` as a command when the message is plain
    // text; one attachment makes it an ordinary prompt. Send the command alone
    // and leave the draft's images in the composer.
    const compactTurn = COMPACT_COMMAND.test(trimmed);
    const sessionId = activeSessionRef.current;
    if (!sessionId && (compactTurn || isNativeGoalControlCommand(backends, capabilitiesBackend, trimmed))) {
      setToast(t`先打开一个会话`);
      return;
    }
    // The same boundary applies to a native goal: its condition is text.
    const goalTurn = isGoalTurn(trimmed);
    if (goalTurn) {
      const problem = goalDraftError(trimmed, sentImages.length > 0);
      if (problem) {
        setToast({ message: problem, tone: 'error' });
        return;
      }
    }
    const attachments = compactTurn ? [] : sentImages;
    if (!trimmed && attachments.length === 0) return;
    const projectPath = activeProjectRef.current;
    if (!projectPath) {
      setToast(t`先选择一个项目`);
      return;
    }
    const current = sessionId ? activeRunForSession(runsState, sessionId) : draftRun;
    cancelRestoreRef.current('reader');
    cancelNavJumpRef.current('send');
    /** The server accepted the interjection: clear what it carried. */
    const settleSent = (clientId: string) => {
      // A rejected enqueue restores the draft, including images a compact
      // turn deliberately kept out of the message.
      pendingInterjects.current.set(clientId, { text: trimmed, attachments: sentAttachments });
      clearComposerInput();
      settleDraftAfterSend(sessionId, compactTurn, sentAttachments);
    };
    if ((!current || current.ended) && !options.forceQueue) {
      sendChat(inputRef.current);
      return;
    }
    if (!current || current.ended) {
      // A terminal Claude Code process owns the current turn; queue this
      // message and let the server release it when the registry goes idle.
      const effectiveMode: PermissionMode = chatMode === 'plan' ? 'plan' : permissionMode;
      const clientId = uid();
      const model = selectedModel ?? undefined;
      const sent = sendRef.current({
        type: 'interject',
        clientId,
        sessionId,
        cwd: projectPath,
        text: trimmed,
        ...(attachments.length > 0 ? { images: attachments.map((image) => image.id) } : {}),
        permissionMode: effectiveMode,
        ...(chatMode === 'plan' ? { planBaseMode: permissionMode } : {}),
        ...(model ? { model } : {}),
        effort: selectedEffort,
        fastMode: selectedFastMode,
        ultracode: selectedUltracode,
        mode: 'queue',
        ...(sessionId || !draftPromptPick ? {} : { systemPromptId: draftPromptPick }),
      });
      if (!sent) {
        setToast(connectionKeepInputToast(connectionStatusRef.current));
        return;
      }
      settleSent(clientId);
      return;
    }
    const model = selectedModel ?? undefined;
    const effectiveMode: PermissionMode = chatMode === 'plan' ? 'plan' : permissionMode;
    const clientId = uid();
    const sent = sendRef.current({
      type: 'interject',
      clientId,
      sessionId,
      ...(sessionId ? {} : { runId: current.runId }),
      cwd: projectPath,
      text: trimmed,
      ...(attachments.length > 0 ? { images: attachments.map((image) => image.id) } : {}),
      permissionMode: effectiveMode,
      ...(chatMode === 'plan' ? { planBaseMode: permissionMode } : {}),
      ...(model ? { model } : {}),
      effort: selectedEffort,
      fastMode: selectedFastMode,
      ultracode: selectedUltracode,
      mode,
      ...(sessionId || !draftPromptPick ? {} : { systemPromptId: draftPromptPick }),
    });
    if (!sent) {
      setToast(connectionKeepInputToast(connectionStatusRef.current));
      return;
    }
    followBottomIntent();
    settleSent(clientId);
  };

  const queueTarget = () => ({
    sessionId: queueSessionId,
    ...(queueSessionId || !viewRun ? {} : { runId: viewRun.runId }),
  });

  const editQueueItem = (itemId: string, text: string) => {
    if (!sendRef.current({ type: 'queue_edit', ...queueTarget(), itemId, text })) notifyConnectionRequired();
  };

  const removeQueueItem = (itemId: string) => {
    if (!sendRef.current({ type: 'queue_remove', ...queueTarget(), itemId })) notifyConnectionRequired();
  };

  const sendQueueNow = (itemId?: string) => {
    if (!sendRef.current({ type: 'queue_send_now', ...queueTarget(), ...(itemId ? { itemId } : {}) })) {
      notifyConnectionRequired();
    }
  };

  const resumeQueue = () => {
    if (!sendRef.current({ type: 'queue_resume', ...queueTarget() })) notifyConnectionRequired();
  };

  const copySessionId = (session: SessionSummary) => {
    void copyTextToClipboard(session.id).then((ok) => {
      setToast(ok ? t`已复制会话 ID` : { message: t`复制失败`, tone: 'error' });
    });
  };

  /** Desktop shell only; the menu entry is hidden everywhere else. */
  const revealSessionInFileManager = async (session: SessionSummary) => {
    try {
      await api.revealSessionFile(session.id);
    } catch (error) {
      setToast({ message: error instanceof Error ? error.message : String(error), tone: 'error' });
    }
  };

  /**
   * The open conversation already has live items; a session in the background
   * is read from its persisted transcript by the server. A fully loaded live
   * transcript renders locally in a worker; otherwise prepare decides whether
   * the persisted snapshot has caught up and streams the download.
   */
  const exportConversation = async (session: SessionSummary, format: ExportFormat) => {
    if (exportInFlightRef.current) return;
    exportInFlightRef.current = true;
    setToast(format === 'markdown' ? t`正在导出 Markdown…` : t`正在导出 HTML…`);
    try {
      const summary = sessionSummary;
      // The live transcript is only trustworthy once its detail belongs to
      // this session; a just-clicked session may still be showing the last
      // one. A live run with rows is enough for a session not yet flushed.
      // The loaded window is a page, not the transcript: only export what is
      // on screen when it is the whole conversation. Otherwise use the server
      // export.
      const useLive =
        session.id === activeSessionId &&
        summary !== null &&
        !sessionDetailRef.current?.hasMoreBefore &&
        (sessionDetailRef.current?.summary.id === session.id || (viewRun?.sessionId === session.id && rows.length > 0));
      let saved = true;
      if (useLive && summary) {
        const { exportSession } = await import('./export/session-export');
        const { transcript, runs } = clientStores;
        const liveItems: Item[] = [];
        for (const row of rows) {
          const detailItem = row.detailId ? transcript.getItem(row.detailId) : undefined;
          const liveItem = row.liveRunId && row.liveItemId ? runs.getItem(row.liveRunId, row.liveItemId) : undefined;
          const item = resolveViewRowItem(row, detailItem, liveItem, questionTools);
          if (item) liveItems.push(item);
        }
        saved = await exportSession({ summary, items: liveItems }, format);
      } else {
        const { downloadExportStream, prepareServerExport } = await import('./export/session-export');
        let gapNotified = false;
        const prepared = await prepareServerExport(session.id, format, {
          onGap: () => {
            if (gapNotified) return;
            gapNotified = true;
            setToast({ message: t`部分内容尚未写入，仅导出已落盘内容`, tone: 'error' });
          },
        });
        saved = await downloadExportStream(
          prepared.streamUrl,
          prepared.filename ?? (format === 'markdown' ? 'session.md' : 'session.html'),
        );
      }
      if (!saved) {
        setToast(null);
        return;
      }
      setToast(format === 'markdown' ? t`已导出 Markdown` : t`已导出 HTML`);
    } catch (error) {
      setToast({ message: error instanceof Error ? error.message : t`导出失败`, tone: 'error' });
    } finally {
      exportInFlightRef.current = false;
    }
  };

  const previewImages = useCallback((sources: string[], index: number, name?: string) => {
    if (sources.length === 0) return;
    setLightbox({ sources, index, ...(name ? { name } : {}) });
  }, []);

  const openImageLightbox = useCallback((url: string, name: string) => previewImages([url], 0, name), [previewImages]);

  const previewGallery = useCallback((items: GalleryItem[], index: number, opener?: HTMLElement) => {
    const selection = gallerySelection(items, index);
    if (!selection) return;
    setLightbox({
      sources: selection.items.map((item) => item.url),
      index: selection.index,
      names: selection.items.map((item) => item.name ?? ''),
      ...(opener ? { opener } : {}),
    });
  }, []);

  const previewFile = useCallback((path: string) => {
    const base = activeProjectRef.current;
    if (!base) {
      setToast(t`先选择一个项目`);
      return;
    }
    setFilePreview({ cwd: base, path });
  }, []);

  const rowShared: TranscriptRowShared = {
    questionTools,
    sessionId: activeSessionId,
    backends,
    backend: composerBackend,
    revealedMessage,
    onPreviewImage: previewImages,
    onPreviewFile: previewFile,
    onEditResend: optimisticDraft ? undefined : editResend,
    onUsePrompt: usePrompt,
    onOpenSession: openSessionLink,
  };

  /**
   * Hand a file reference to the host's default application. Only useful when
   * the reader sits at the machine running the server: for a phone or a remote
   * browser the window would open somewhere the reader cannot see it.
   */
  const openFileExternally = useCallback((path: string) => {
    const base = activeProjectRef.current;
    if (!base) {
      setToast(t`先选择一个项目`);
      return;
    }
    void api
      .openFile(base, path)
      .then((result) => {
        // A web document can run its own script in the default browser, so it
        // asks first instead of opening on the same click.
        if (result.needsConfirmation) {
          setConfirm({ kind: 'open-web-document', path });
          return;
        }
        // Executables and installers are only shown in the file manager; the
        // reader should know why no application opened.
        if (result.revealed) setToast(fileManagerRevealedToast(fileManagerPlatform()));
      })
      .catch((error) => {
        setToast({ message: error instanceof Error ? error.message : t`无法打开文件`, tone: 'error' });
      });
  }, []);

  /**
   * A file reference in prose opens the workbench preview: transient, keeps the
   * conversation in place, selects the linked line and works on phones. A
   * modifier-click (or the context menu) hands it to the host's default app.
   */
  const openFileLink = useCallback(
    (path: string, line?: number, preferExternal = false) => {
      const base = activeProjectRef.current;
      if (!base) {
        setToast(t`先选择一个项目`);
        return;
      }
      if (preferExternal && !isMobile) {
        openFileExternally(path);
        return;
      }
      setFilePreview({ cwd: base, path, line });
    },
    [openFileExternally, isMobile],
  );

  /**
   * Right-click on a file reference. A plain click already opens it and the
   * modifier-click covers the preview, so the menu only carries the actions a
   * click cannot express. Phones do not get it: long-press must stay usable
   * for selecting prose.
   */
  const openFileMenu = useCallback((path: string, line: number | undefined, point: { x: number; y: number }) => {
    setFileLinkMenu({ path, line, x: point.x, y: point.y });
  }, []);

  const copyFileLinkPath = useCallback(
    async (path: string) => {
      const base = activeProjectRef.current;
      let value = path;
      if (base) {
        try {
          // The resolved absolute path is what the reference actually opens,
          // including the worktree-to-main-checkout fallback.
          value = (await api.resolveFilePath(base, path)).path;
        } catch {
          // A reference to a file that is already gone still copies as written.
        }
      }
      const ok = await copyTextToClipboard(value);
      setToast(ok ? t`路径已复制` : { message: t`复制失败`, tone: 'error' });
    },
    [setToast],
  );

  const revealFileLink = useCallback(
    async (path: string) => {
      const base = activeProjectRef.current;
      if (!base) {
        setToast(t`先选择一个项目`);
        return;
      }
      try {
        await api.revealFile(base, path);
        setToast(fileManagerRevealedToast(fileManagerPlatform()));
      } catch (error) {
        setToast({ message: error instanceof Error ? error.message : t`无法打开文件`, tone: 'error' });
      }
    },
    [setToast],
  );

  const closeFileLinkMenu = useCallback(() => setFileLinkMenu(null), []);

  const confirmOpenWebDocument = () => {
    if (confirm?.kind !== 'open-web-document') return;
    const path = confirm.path;
    setConfirm(null);
    const base = activeProjectRef.current;
    if (!base) {
      setToast(t`先选择一个项目`);
      return;
    }
    void api
      .openFile(base, path, true)
      .then((result) => {
        if (result.revealed) setToast(fileManagerRevealedToast(fileManagerPlatform()));
      })
      .catch((error) => {
        setToast({ message: error instanceof Error ? error.message : t`无法打开文件`, tone: 'error' });
      });
  };

  // Ctrl is the app modifier on Windows/Linux, but inside a shell it is
  // readline's modifier (Ctrl+B/P/N/A/E…). A focused terminal owns those keys;
  // only the terminal's own toggle may intercept them.
  const terminalOwnsKey = (event: KeyboardEvent): boolean => {
    if (!event.ctrlKey || event.metaKey) return false;
    const target = event.target;
    return target instanceof HTMLElement && target.closest('.terminal-host') !== null;
  };

  // ⌘⇧↑/↓ are "select to start/end" inside a text field; leave those presses
  // to the field instead of walking the conversation list.
  const isEditableTarget = (event: KeyboardEvent): boolean => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return false;
    if (target.isContentEditable) return true;
    return ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
  };

  useAppShortcut('new-chat', (event) => {
    if (terminalOwnsKey(event)) return false;
    setView('chat');
    startNewChat();
  });

  useAppShortcut('new-window', (event) => {
    if (terminalOwnsKey(event)) return false;
    // A new window is a fresh start, not a second view of this conversation.
    openWindow(null);
  });

  useAppShortcut('new-window-session', (event) => {
    if (terminalOwnsKey(event)) return false;
    // No conversation to copy on the new-chat page; leave the key to the page.
    const sessionId = activeSessionRef.current;
    if (!sessionId) return false;
    openWindow(sessionId);
  });

  useAppShortcut(
    'search-conversations',
    (event) => {
      if (terminalOwnsKey(event)) return false;
      if (searchOpen) {
        closeSearch();
        return;
      }
      // Another dialog owns the keyboard; don't stack a palette on top of it.
      if (isDialogOpen()) return false;
      openSearch();
    },
    { allowInDialog: true },
  );

  // Find is not a Dialog, so it restores focus itself: remember what had it
  // before the bar opened and hand it back on Esc/close.
  const findReturnFocusRef = useRef<HTMLElement | null>(null);

  const openFind = useCallback(() => {
    const active = document.activeElement;
    let target = active instanceof HTMLElement && active !== document.body ? active : null;
    // A menu row is unmounted by the same action that opens find (and a click
    // may leave focus on body), so it cannot take focus back. The composer is
    // the reader's next stop.
    if (!target || target.closest('[role="menu"]')) {
      target = document.querySelector<HTMLElement>('.composer textarea');
    }
    if (target && !target.closest('.find-bar')) {
      findReturnFocusRef.current = target;
    }
    setFindOpen(true);
    setFindFocusRequest((value) => value + 1);
  }, []);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    let target = findReturnFocusRef.current;
    findReturnFocusRef.current = null;
    // The header's find button opened the bar; handing focus back to it would
    // leave a focus ring on an icon that no longer does anything for the
    // reader. The composer is the next stop instead.
    if (target?.closest('[data-find-trigger]')) {
      target = document.querySelector<HTMLElement>('.composer textarea');
    }
    if (!target?.isConnected) return;
    // Wait for the bar to unmount before moving focus back.
    window.requestAnimationFrame(() => {
      if (target.isConnected) target.focus();
    });
  }, []);

  /**
   * Find owns the viewport while its correction loop runs: a match is an
   * explicit destination, so the stream must not pin the transcript back and a
   * page fetched for the old position is stale. Only a find destination is
   * ended here — a rail jump or a search hit that replaced it keeps the offset.
   */
  const handleFindNavigate = useCallback(
    (active: boolean) => {
      if (!active) {
        const current = destinationRef.current;
        if (current?.kind === 'find') endDestination(current.seq);
        return;
      }
      stopFollowing();
      beginDestination('find');
      releaseOlderAnchor();
      discardOlder();
      // A fill dropped with the page must be allowed to start over.
      resetOlderPrefetch();
    },
    [beginDestination, endDestination, releaseOlderAnchor, discardOlder, resetOlderPrefetch, stopFollowing],
  );

  useAppShortcut('find-in-conversation', (event) => {
    if (terminalOwnsKey(event)) return false;
    if (view !== 'chat' || !activeSessionId) return false;
    openFind();
  });

  useAppShortcut('focus-composer', (event) => {
    if (terminalOwnsKey(event)) return false;
    if (view !== 'chat') return false;
    setComposerFocusRequest((value) => value + 1);
  });

  useAppShortcut('archive-session', (event) => {
    if (terminalOwnsKey(event)) return false;
    if (view !== 'chat' || !activeSessionId) return false;
    const session = findSession(activeSessionId);
    if (!session) return false;
    void setSessionArchived(session, true);
  });

  /** The conversation the current view is showing, if there is one. */
  const findActiveSession = (): SessionSummary | null => {
    if (view !== 'chat' || !activeSessionId) return null;
    return findSession(activeSessionId);
  };

  useAppShortcut('rename-session', (event) => {
    if (terminalOwnsKey(event)) return false;
    if (!findActiveSession()) return false;
    // The inline editor lives in the sidebar row; the phone shell has no
    // sidebar, and its rename entry is the conversation menu.
    if (isMobile) return false;
    openSidebar();
    setSidebarRenameRequest((value) => value + 1);
  });

  useAppShortcut('pin-session', (event) => {
    if (terminalOwnsKey(event)) return false;
    const session = findActiveSession();
    if (!session) return false;
    void togglePin(session);
  });

  useAppShortcut('mark-session-unread', (event) => {
    if (terminalOwnsKey(event)) return false;
    const session = findActiveSession();
    if (!session) return false;
    // This binding only puts a conversation back to unread; the menu's row
    // toggles both directions. Pressing it on an unread row is a quiet no-op.
    if (!session.unreadAt) void setSessionUnreadState(session, true);
  });

  useAppShortcut('delete-session', (event) => {
    if (terminalOwnsKey(event)) return false;
    const session = findActiveSession();
    if (!session) return false;
    setConfirm({ kind: 'delete-session', session });
  });

  /** Walk the list the window is showing, wrapping at both ends. */
  const moveSession = (delta: 1 | -1): boolean => {
    if (activeViewSessionOrder.length === 0) return false;
    const index = activeSessionId ? activeViewSessionOrder.findIndex((session) => session.id === activeSessionId) : -1;
    const next =
      index < 0
        ? delta > 0
          ? 0
          : activeViewSessionOrder.length - 1
        : (index + delta + activeViewSessionOrder.length) % activeViewSessionOrder.length;
    const target = activeViewSessionOrder[next];
    if (!target) return false;
    selectSession(target);
    return true;
  };

  useAppShortcut('previous-session', (event) => {
    if (terminalOwnsKey(event) || isEditableTarget(event)) return false;
    if (view !== 'chat') return false;
    return moveSession(-1);
  });

  useAppShortcut('next-session', (event) => {
    if (terminalOwnsKey(event) || isEditableTarget(event)) return false;
    if (view !== 'chat') return false;
    return moveSession(1);
  });

  // The browser's navigation keys move through the tab's own trail, not the
  // window's linear history. On Windows/Linux Ctrl+[ is ESC in a terminal, so
  // the terminal keeps it. Settings sits outside the trail: there back is the
  // settings back control and forward is a no-op, matching the mouse's side
  // buttons (some mice emit these chords). A dialog or a maximized workbench
  // owns the screen and the trail stays put, but the key is still consumed:
  // declining it would run the browser's history behind them.
  useAppShortcut(
    'history-back',
    (event) => {
      if (terminalOwnsKey(event)) return false;
      if (isMobile) return false;
      if (view === 'settings') {
        if (!isDialogOpen()) closeSettings();
        return true;
      }
      if (isDialogOpen() || workbenchOwnsHistory) return true;
      // At the trail's ends the key is still ours: declining it would hand ⌘[
      // to the browser's window history and leave the app's trail.
      moveNavigation('back');
      return true;
    },
    { allowInDialog: true },
  );

  useAppShortcut(
    'history-forward',
    (event) => {
      if (terminalOwnsKey(event)) return false;
      if (isMobile) return false;
      if (view === 'settings') return true;
      if (isDialogOpen() || workbenchOwnsHistory) return true;
      moveNavigation('forward');
      return true;
    },
    { allowInDialog: true },
  );

  useAppShortcut('next-pending-session', (event) => {
    if (terminalOwnsKey(event)) return false;
    return jumpToPending();
  });

  useAppShortcut('toggle-activity-view', (event) => {
    if (terminalOwnsKey(event)) return false;
    if (view !== 'chat') return false;
    toggleSidebarMode();
    // The point of the key is to show the other list; a closed column or a
    // hover peek would hide the change. The phone shell has no sidebar.
    if (!isMobile) openSidebar();
  });

  useAppShortcut('toggle-sidebar', (event) => {
    if (terminalOwnsKey(event)) return false;
    if (view !== 'chat') return false;
    toggleSidebar();
  });

  useAppShortcut('toggle-right', (event) => {
    if (terminalOwnsKey(event)) return false;
    if (view !== 'chat') return false;
    toggleRight();
  });

  useAppShortcut('toggle-right-maximize', (event) => {
    if (terminalOwnsKey(event)) return false;
    if (view !== 'chat') return false;
    // A phone's workbench is already a full-screen sheet and carries no
    // maximize state; leave the key to the phone's own back gesture.
    if (isMobile) return false;
    // Toggling while closed opens maximized: `rightMaximized: true` also
    // opens the panel, so one key covers both "show it big" and "step back".
    toggleRightMaximized();
  });

  useAppShortcut('open-terminal', () => {
    if (view !== 'chat') return false;
    openRightTerminal();
  });

  useAppShortcut('toggle-terminal', () => {
    if (view !== 'chat') return false;
    // A maximized workbench owns the whole window, so the bottom terminal may
    // already be open underneath it. Toggling that state would be invisible;
    // bring the terminal into view and step the workbench back instead.
    if (layout.rightMaximized) {
      openBottomTerminal();
      return;
    }
    if (layout.terminalOpen) closeTerminal();
    else openBottomTerminal();
  });

  useAppShortcut('open-files', (event) => {
    if (terminalOwnsKey(event)) return false;
    if (view !== 'chat') return false;
    openRight();
    setRsbIntent({ kind: 'files', nonce: Date.now() });
  });

  useAppShortcut('open-changes', (event) => {
    if (terminalOwnsKey(event)) return false;
    if (view !== 'chat') return false;
    openRight();
    setRsbIntent({ kind: 'changes', nonce: Date.now() });
  });

  useAppShortcut('open-tasks', (event) => {
    if (terminalOwnsKey(event)) return false;
    if (view !== 'chat') return false;
    openRight();
    setRsbIntent({ kind: 'tasks', nonce: Date.now() });
  });

  useAppShortcut('open-settings', (event) => {
    if (terminalOwnsKey(event)) return false;
    if (view === 'settings') {
      closeSettings();
      return;
    }
    openSettings();
  });

  useAppShortcut('shortcut-help', (event) => {
    if (terminalOwnsKey(event)) return false;
    setShortcutHelpOpen(true);
  });

  // The primary number row follows the user's choice in settings:
  // conversations by default, or the workbench's tabs.
  useAppShortcuts(SESSION_SLOT_IDS, (id, event) => {
    if (terminalOwnsKey(event)) return false;
    const index = SESSION_SLOT_IDS.indexOf(id);
    if (primaryNumberTarget === 'tabs') {
      openRight();
      setRsbTabRequest((previous) => ({
        index,
        nonce: (previous?.nonce ?? 0) + 1,
      }));
      return;
    }
    const target = activeViewSessionOrder[index];
    if (!target) return false;
    selectSession(target);
  });

  // The secondary number row does the other job: ⌃1–9 on macOS, Alt+1–9
  // elsewhere. It is deliberately not rebindable — the number shortcuts
  // are a fixed pair, and the settings card presents them as one unit.
  const numberTargetRef = useRef(primaryNumberTarget);
  numberTargetRef.current = primaryNumberTarget;
  const sessionOrderRef = useRef(activeViewSessionOrder);
  sessionOrderRef.current = activeViewSessionOrder;
  const selectSessionRef = useRef(selectSession);
  selectSessionRef.current = selectSession;
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.repeat || event.isComposing || isShortcutRecording() || isDialogOpen() || terminalOwnsKey(event)) {
        return;
      }
      const digit = /^Digit([1-9])$/.exec(event.code);
      if (!digit) return;
      const index = Number(digit[1]) - 1;
      if (!matchesKeyboardEvent(event, secondaryNumberCombo(index + 1, shortcutState.platform))) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (numberTargetRef.current === 'chats') {
        openRight();
        setRsbTabRequest((previous) => ({
          index,
          nonce: (previous?.nonce ?? 0) + 1,
        }));
        return;
      }
      const target = sessionOrderRef.current[index];
      if (target) selectSessionRef.current(target);
    };
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, [shortcutState.platform, layoutState.patch]);

  // Native menu items and the tray's entry points arrive through the bridge.
  const desktopCommandRef = useRef<(command: DesktopCommand) => void>(() => {});
  desktopCommandRef.current = (command) => {
    if (command === 'new-chat') {
      setView('chat');
      startNewChat();
    } else if (command === 'open-settings') {
      setSettingsTab('general');
      setView('settings');
      pushViewPath('settings');
    } else if (command === 'shortcut-help') {
      setShortcutHelpOpen(true);
    }
  };
  useEffect(() => {
    if (!desktopBridge) return;
    const off = desktopBridge.onCommand((command) => desktopCommandRef.current(command));
    // The open-session listener is registered by an earlier effect. Tell main
    // it may flush queued menu commands and notification routes now.
    desktopBridge.ready();
    return off;
  }, []);

  const openPending = jumpToPending;

  // A view-scoped toast survives only on its own destination; global notices
  // (connection, updates, config recovery) still show on every destination.
  const visibleToast = toast && (toast.scope === 'global' || toast.scope === view) ? toast : null;
  const toastNode = (
    <Toast
      key={view}
      message={visibleToast?.message ?? null}
      tone={visibleToast?.tone}
      icon={visibleToast?.icon}
      actions={visibleToast?.actions}
      duration={visibleToast?.duration}
      dismissible={visibleToast?.dismissible}
      nonce={visibleToast?.id}
      onDismiss={() => setToast(null)}
    />
  );

  const removeMergedCount = confirm?.kind === 'remove-project' ? (confirm.project.mergedSourceCount ?? 0) : 0;
  const relocateSessionTitle = confirm?.kind === 'relocate-session' ? confirm.session.title || t`会话` : '';
  const relocateTrustDetail =
    confirm?.kind === 'relocate-session'
      ? confirm.trustRoot && confirm.trustRoot !== confirm.directory
        ? t`信任目录：${confirm.directory}（信任范围：${confirm.trustRoot}）`
        : t`信任目录：${confirm.directory}`
      : undefined;
  const confirmDialog = (
    <>
      <ConfirmDialog
        open={confirm !== null}
        title={
          confirm?.kind === 'delete-session'
            ? t`删除会话？`
            : confirm?.kind === 'relocate-session'
              ? t`信任目录并移动会话？`
              : confirm?.kind === 'remove-project'
                ? t`从主侧栏移除项目？`
                : confirm?.kind === 'open-web-document'
                  ? t`打开网页文件？`
                  : t`清除目标？`
        }
        message={
          confirm?.kind === 'delete-session'
            ? t`将删除会话“${confirm.session.title}”及其子代理记录。此操作无法恢复。`
            : confirm?.kind === 'relocate-session'
              ? t`目标项目“${confirm.projectName}”所在的目录尚未被该运行时信任。继续会信任该目录，并把会话“${relocateSessionTitle}”移到这个项目。`
              : confirm?.kind === 'remove-project'
                ? t`“${confirm.project.name}”会从主侧栏消失，项目文件和会话都不会删除。重新添加该路径后会话会再次显示。`
                : confirm?.kind === 'open-web-document'
                  ? t`这个文件是 HTML 或 SVG，用默认应用打开时可能执行其中的脚本。`
                  : t`清除目标后，运行时不再围绕当前条件持续工作。`
        }
        detail={
          confirm?.kind === 'delete-session'
            ? confirm.session.archivedAt
              ? t`会话已归档。运行中的会话会先被停止。文件历史和会话环境不会删除。`
              : busySessionIds.has(confirm.session.id) || (pendingCounts[confirm.session.id] ?? 0) > 0
                ? t`这个会话正在运行或有待处理请求，删除前会先停止运行。`
                : t`文件历史和会话环境不会删除，仍留在磁盘上。`
            : confirm?.kind === 'relocate-session'
              ? relocateTrustDetail
              : confirm?.kind === 'remove-project'
                ? removeMergedCount > 0
                  ? t`合并到它的 ${removeMergedCount} 个项目会恢复为独立项目；项目文件和会话都不会删除。`
                  : undefined
                : confirm?.kind === 'open-web-document'
                  ? confirm.path
                  : undefined
        }
        confirmLabel={
          confirm?.kind === 'delete-session'
            ? t`删除`
            : confirm?.kind === 'relocate-session'
              ? t`信任并移动`
              : confirm?.kind === 'remove-project'
                ? t`移除`
                : confirm?.kind === 'open-web-document'
                  ? t`仍然打开`
                  : t`清除`
        }
        danger={
          confirm?.kind === 'delete-session' ||
          confirm?.kind === 'relocate-session' ||
          confirm?.kind === 'clear-goal' ||
          confirm?.kind === 'open-web-document'
        }
        busy={confirmBusy}
        onConfirm={() => {
          if (confirm?.kind === 'delete-session') void confirmDeleteSession();
          else if (confirm?.kind === 'relocate-session') confirmRelocateSession();
          else if (confirm?.kind === 'remove-project') void confirmRemoveProject();
          else if (confirm?.kind === 'clear-goal') confirmClearGoal();
          else if (confirm?.kind === 'open-web-document') confirmOpenWebDocument();
        }}
        onClose={() => {
          if (confirmBusy) return;
          if (confirm?.kind === 'relocate-session') cancelRelocateSession();
          else setConfirm(null);
        }}
      />
      <MergeProjectDialog
        source={mergeSource}
        projects={projects}
        onClose={() => setMergeSource(null)}
        onSubmit={submitMergeProject}
        onMerged={(_sourcePath, targetName) => {
          notify(t`已将项目合并到“${targetName}”`);
          void refreshList();
        }}
      />
    </>
  );

  const recoveryDialogNode = (
    <ConfigRecoveryDialog
      open={recovery !== null && recoveryDismissed !== recoveryKey}
      recovery={recovery}
      busy={recoveryBusy}
      error={recoveryError}
      onClose={() => setRecoveryDismissed(recoveryKey)}
      onRecover={(action) => void recoverConfigState(action)}
      onRecheck={() => void recheckConfigRecovery()}
    />
  );

  // One instance for every branch below: the shortcut is live as soon as the
  // app mounts, so the sheet has to exist in the empty state too — otherwise
  // ⌘/ opens a dialog that is never rendered. The chunk is fetched on the
  // first open, not at startup.
  const shortcutHelpDialog = shortcutHelpOpen ? (
    <ShortcutHelpDialog
      open
      overrides={shortcutState.overrides}
      platform={shortcutState.platform}
      primaryNumberTarget={primaryNumberTarget}
      onClose={() => setShortcutHelpOpen(false)}
      onOpenSettings={() => {
        setShortcutHelpOpen(false);
        setView('settings');
        pushViewPath('settings');
        changeMobileSettingsPage('shortcuts');
      }}
    />
  ) : null;

  const loadFullItem = useCallback(
    async (item: Item): Promise<void> => {
      const sessionId = activeSessionRef.current;
      if (!sessionId) throw new Error(t`加载失败，请重试`);
      let offset = 0;
      let text = '';
      let done = false;
      for (let guard = 0; guard < 10_000 && !done; guard += 1) {
        const slice = await api.sessionItemSlice(sessionId, item.id, offset);
        if (activeSessionRef.current !== sessionId) throw new Error(t`加载失败，请重试`);
        text += slice.chunk;
        offset = slice.nextOffset;
        done = slice.done;
      }
      if (!done) throw new Error(t`加载失败，请重试`);
      let parsed: Item;
      try {
        parsed = JSON.parse(text) as Item;
      } catch {
        throw new Error(t`加载失败，请重试`);
      }
      if (!parsed || typeof parsed !== 'object' || parsed.id !== item.id) {
        throw new Error(t`加载失败，请重试`);
      }
      replaceActiveItem(parsed);
    },
    [replaceActiveItem],
  );

  if (unauthorized) {
    return (
      <TokenGate
        onSubmit={() => {
          setUnauthorized(false);
          void refreshList();
          socket.reconnect();
        }}
      />
    );
  }

  const searchPaletteNode = (
    <SearchPalette
      open={searchOpen}
      projects={projects}
      onClose={closeSearch}
      onOpen={openSearchHit}
      phone={isMobile}
    />
  );

  const settingsTopbar = (
    <header className="settings-topbar">
      <button type="button" className="settings-topbar-back" onClick={closeSettings} aria-label={t`返回`}>
        <span className="settings-topbar-back-icon">
          <ArrowLeftIcon size={18} />
        </span>
        <span className="settings-topbar-title" role="heading" aria-level={1}>
          {t`设置`}
        </span>
      </button>
    </header>
  );

  const settingsNode = (
    <SettingsEntry
      appearance={appearance.appearance}
      onThemeFamily={appearance.setFamily}
      onThemeMode={appearance.setMode}
      onUiFontSize={appearance.setUiFontSize}
      onCodeFontSize={appearance.setCodeFontSize}
      display={displayPreferences}
      onDisplay={saveDisplay}
      projectVisibility={projectVisibility}
      onProjectVisibility={saveProjectVisibility}
      notifications={notificationPreferences}
      onNotifications={saveNotifications}
      shortcuts={shortcutState.overrides}
      onSetShortcut={(id, combo) => saveShortcut({ set: { [id]: combo } })}
      onRemoveShortcut={(id) => saveShortcut({ remove: [id] })}
      onClearShortcuts={() => saveShortcut({ clearAll: true })}
      shortcutPlatform={shortcutState.platform}
      primaryNumberTarget={primaryNumberTarget}
      onPrimaryNumberTarget={saveNumberShortcutTarget}
      cwd={activeProjectPath ?? sessionDetail?.summary.projectPath ?? null}
      settingsRevision={settingsRevision}
      webUpdateAvailable={webUpdateBuild !== null}
      tab={settingsTab}
      onTabChange={setSettingsTab}
      systemPrompts={systemPrompts}
      backends={backends}
      defaultSystemPromptIds={preferences?.defaultSystemPromptIds ?? {}}
      onDefaultSystemPromptChange={saveDefaultSystemPrompt}
      onRefreshSystemPrompts={() => void refreshSystemPrompts()}
      onToast={notifyByView.settings}
      projects={projects}
      projectMerges={preferences?.projectMerges ?? []}
      onUnmergeProject={unmergeProject}
      sessionsLoading={loading}
      onOpenSession={selectSession}
      onRestoreSession={(session) => void setSessionArchived(session, false)}
      onDeleteSession={(session) => setConfirm({ kind: 'delete-session', session })}
      onBack={closeSettings}
      topbar={settingsTopbar}
      sidebarWidth={layout.sidebarWidth}
      onSidebarWidth={(value) => layoutState.patch({ sidebarWidth: value })}
      onResetSidebar={layoutState.resetSidebar}
      mobile={isMobile}
      mobilePage={effectiveMobileSettingsPage}
      onMobilePageChange={changeMobileSettingsPage}
      onOpenRemote={openRemote}
    />
  );

  if (view === 'chat' && !loading && projects.length === 0 && sessions.length === 0) {
    return (
      <>
        <div className="app-empty hm-scroll-center">
          <div className="desktop-drag-strip" aria-hidden />
          <div className="welcome">
            <LogoMark className="welcome-icon" />
            <h1>{t`开始使用`}</h1>
            <p>{t`添加一个项目目录，就能在桌面或手机上开始对话。`}</p>
            <button className="btn-primary" onClick={() => void addProjectFromSystem()}>
              {t`添加项目`}
            </button>
          </div>
          <FsPicker
            open={pickerOpen}
            onClose={() => setPickerOpen(false)}
            onPick={(projectPath) => void addProject(projectPath)}
          />
          {toastNode}
        </div>
        {searchPaletteNode}
        {shortcutHelpDialog}
        {recoveryDialogNode}
        {desktopUpdateDialogs}
      </>
    );
  }

  // A fresh chat has nothing to name yet; the header shows only its controls
  // instead of a placeholder title.
  const headerTitle =
    sessionSummary?.title || provisionalTitle || (activeSessionId ? t`会话` : optimisticDraft ? t`新会话` : '');
  // The phone's navigation bar always names the page; a draft has no session
  // title yet, so it reads 新会话 instead of the generic fallback.
  const mobileHeaderTitle = headerTitle || (activeSessionId ? t`会话` : t`新会话`);
  // The new-chat page replaces the conversation column, so the title bar has
  // no pane boundary to draw there.
  const newChatPage = !activeSessionId && !optimisticDraft && rows.length === 0;
  const shellSidebarOpen = isMobile ? true : leftColumnOpen;
  const sidebarNavOrder = resolveSidebarNavOrder(preferences?.sidebarNavOrder);
  const sidebarNavHidden = resolveSidebarNavHidden(preferences?.sidebarNavHidden);
  const sidebarNavItems: SidebarNavItem[] = [
    {
      id: 'extensions',
      label: t`扩展`,
      icon: <PuzzleIcon size={15} />,
      active: view === 'extensions',
      onClick: openExtensions,
      onPreload: () => preloadViewOnIntent('extensions'),
    },
    {
      id: 'costs',
      label: t`用量`,
      icon: <CostIcon size={15} />,
      active: view === 'costs',
      onClick: openCosts,
      onPreload: () => preloadViewOnIntent('costs'),
    },
    {
      id: 'remote',
      label: t`远程连接`,
      icon: <MonitorSmartphoneIcon size={15} />,
      active: view === 'remote',
      onClick: openRemote,
      onPreload: () => preloadViewOnIntent('remote'),
    },
  ];
  const sidebarUpdateAction =
    desktopUpdate.supported && desktopUpdateState && isUpdateVisible(desktopUpdateState.phase)
      ? {
          label: updateButtonLabel(desktopUpdateState),
          tone:
            desktopUpdateState.phase === 'ready'
              ? ('success' as const)
              : desktopUpdateState.phase === 'error'
                ? ('danger' as const)
                : desktopUpdateState.phase === 'available'
                  ? ('accent' as const)
                  : undefined,
          progress:
            desktopUpdateState.phase === 'downloading'
              ? (desktopUpdateState.percent ?? 0)
              : desktopUpdateState.phase === 'verifying'
                ? 100
                : undefined,
          onClick: () => {
            if (desktopUpdateState.phase === 'available') {
              void runDesktopUpdateAction('download');
            } else if (desktopUpdateState.phase === 'ready') {
              openUpdateReadyPrompt();
            } else if (desktopUpdateState.phase === 'error') {
              if (desktopUpdateState.failedOperation === 'install') {
                void runDesktopUpdateAction('install');
              } else if (desktopUpdateState.failedOperation === 'download') {
                void runDesktopUpdateAction('download');
              } else {
                void runDesktopUpdateAction('check');
              }
            }
          },
        }
      : null;
  const sidebarNode = (
    <Sidebar
      projects={projects}
      backends={backends}
      projectOrder={projectOrder}
      pinnedOrder={pinnedOrder}
      sessionSortMode={sessionSortMode}
      projectSessionOrder={projectSessionOrder}
      sidebarSections={sidebarSections}
      activeProjectPath={activeProjectGroupPath}
      activeSessionId={activeSessionId}
      highlightActiveSession={view === 'chat'}
      runningSessionIds={runningSessionIds}
      mode={sidebarMode}
      onToggleMode={toggleSidebarMode}
      activitySections={activitySections}
      sessionShortcutHints={sessionShortcutHints}
      sessionShortcutModifier={sessionNumberHintState.modifier}
      draftSessionIds={draftSessionIds}
      // On a phone the list is its own page: the last conversation stays
      // applied underneath but has no composer on screen, so its pencil must
      // stay visible there.
      draftHiddenSessionId={isMobile && !mobileChatOpen ? null : activeSessionId}
      queuedCounts={queuedCounts}
      pendingCounts={pendingCounts}
      unreadSessionIds={unreadSessionIds}
      renameRequest={sidebarRenameRequest}
      page={isMobile}
      showRuntimeIcons={displayPreferences.sidebarRuntimeIcons}
      open={!isMobile && leftFloating}
      onClose={() => {
        setSidebarPeek(false);
        if (leftPinned) closeSidebar();
      }}
      onToggleSidebar={toggleSidebar}
      collapsed={!leftColumnOpen}
      showHistory={!isMobile && view !== 'settings' && !workbenchOwnsHistory}
      onPointerEnter={onPeekPanelEnter}
      onPointerLeave={onPeekPanelLeave}
      onOpenSearch={openSearch}
      onSelectSession={(session) => {
        // A hover sheet is a preview; choosing a conversation dismisses it.
        setSidebarPeek(false);
        void selectSession(session);
      }}
      onNewChat={(projectPath) => {
        setSidebarPeek(false);
        newChat(projectPath);
      }}
      onNewChatActive={() => {
        setSidebarPeek(false);
        startNewChat();
      }}
      onAddProject={() => void addProjectFromSystem()}
      newChatActive={view === 'chat' && newChatPage && !loading}
      onRemoveProject={(project) => setConfirm({ kind: 'remove-project', project })}
      onRenameProject={(project, name) => void renameProject(project, name)}
      onOpenProject={(project) => void openProjectInFileManager(project)}
      onMergeProject={(project) => mergeProject({ path: project.path, name: project.name })}
      onReorderProjects={saveProjectOrder}
      onReorderPinned={reorderPinnedOrder}
      onReorderProjectSessions={reorderProjectSessions}
      onReorderSectionSessions={reorderSectionSessions}
      sidebarBlockOrder={sidebarBlockOrder}
      onReorderBlocks={reorderSidebarBlocks}
      onSaveSessionSortMode={saveSessionSortMode}
      onCreateSection={createSidebarSection}
      onRenameSection={renameSidebarSection}
      onDeleteSection={deleteSidebarSection}
      onMoveSessionToSection={moveSessionToSection}
      onMoveSessionToProject={moveSessionToProject}
      onRelocateSession={(session, projectPath) => void relocateSession(session, projectPath)}
      relocateReveal={relocateReveal}
      onMoveSessionToContainer={moveSessionToContainer}
      onRename={(session, nextTitle) => void renameSession(session, nextTitle)}
      onTogglePin={(session) => void togglePin(session)}
      onToggleUnread={(session) => void toggleUnread(session)}
      onToggleArchive={(session) => void toggleArchive(session)}
      onDelete={(session) => setConfirm({ kind: 'delete-session', session })}
      onCopyId={copySessionId}
      onRevealFile={(session) => void revealSessionInFileManager(session)}
      onOpenInNewWindow={(session) => openWindow(session.id)}
      onFork={(session) => void forkSession(session)}
      onExportMarkdown={(session) => void exportConversation(session, 'markdown')}
      onExportHtml={(session) => void exportConversation(session, 'html')}
      navItems={sidebarNavItems}
      navOrder={sidebarNavOrder}
      navHidden={sidebarNavHidden}
      onSaveNav={saveSidebarNav}
      settingsActive={view === 'settings'}
      onOpenSettings={openSettings}
      onOpenSettingsPreload={() => preloadViewOnIntent('settings')}
      updateAction={sidebarUpdateAction}
    />
  );
  // The sidebar is the shell's first column on every view. Full-page
  // destinations keep it mounted and docked so their entries and fixed footer
  // stay one click away; collapsing still works through the pane header.
  const shellSidebar = sidebarNode;

  const rsbKey = rightSidebarKey(activeSessionId, cwd);
  const pendingQuestions = viewRun && viewRun.questions.length > 0 ? viewRun.questions : null;
  // The question card is shared; only a runtime that carries the picks back on
  // a declined question offers "Chat about this".
  const questionActions = questionCardActions(backends, capabilitiesBackend);

  /**
   * A runtime that hands plan approval to the client gets one card, and only
   * while the session is idle in plan mode with text to approve. The plan
   * itself is already in the transcript; this only opens the next step.
   */
  const pendingApprovalCards = Boolean(
    viewRun && (viewRun.approvals.length > 0 || viewRun.questions.length > 0 || viewRun.permissions.length > 0),
  );
  const planHandoffOffered = offersPlanHandoff({
    backends,
    backend: composerBackend,
    chatMode,
    sessionId: activeSessionId,
    busy: running || controlled || Boolean(pendingQuestions) || pendingApprovalCards,
    text: planHandoffTextOfSession,
  });
  const planHandoffId =
    planHandoffTextOfSession && activeSessionId ? planHandoffKey(activeSessionId, planHandoffTextOfSession) : null;
  const planHandoff =
    planHandoffOffered &&
    planHandoffTextOfSession &&
    planHandoffId &&
    dismissedPlanHandoff !== planHandoffId &&
    !approvedPlanHandoffs.includes(planHandoffId)
      ? planHandoffTextOfSession
      : null;
  const planHandoffCard = planHandoffState?.sessionId === activeSessionId ? planHandoffState : null;

  const draftMode = !optimisticDraft && !activeSessionId && rows.length === 0 && !loading;
  // The macro does not pass values for named ICU plural arguments here, so the
  // count label picks its own singular message instead of a plural form.
  const newContentText = newContentCount === 1 ? t`1 条新内容` : t`${newContentCount} 条新内容`;
  const bottomLabel = newContentCount > 0 ? t`回到底部，${newContentText}` : t`回到底部`;
  const hasVisibleContent = hasVisibleOpenContent(openState);
  // Offline is explained once by ConnectionStatusBar in the top notice stack;
  // the transcript overlay only reports content that failed or could not be
  // confirmed while the connection itself is not the story.
  const showOpenStatus =
    hasVisibleContent &&
    (openState.degraded !== undefined || openState.phase === 'failed' || openState.phase === 'missing') &&
    openState.phase !== 'offline' &&
    openState.degraded?.kind !== 'offline';
  const dataNoticeOpen = dataNoticeVisible(
    socket.status,
    reconciling,
    showOpenStatus || outlineShowError || tailDataError || dataErrorScopes.length > 0,
  );
  const noticeSlot = activeNoticeSlot({
    connection: connectionNoticeOpen,
    data: dataNoticeOpen,
    restorePrompt: Boolean(restorePrompt && restorePrompt.sessionId === activeSessionId),
    jumpNotice: Boolean(jumpNotice && jumpNotice.sessionId === activeSessionId),
  });
  const chatPane = (
    <CommandCatalogProvider entries={commandEntries}>
      <ProseLinkProvider
        onFile={openFileLink}
        onFileMenu={isMobile ? undefined : openFileMenu}
        onSession={openSessionLink}
        imageCwd={imageCwd || null}
        onOpenImages={previewGallery}
      >
        <div
          className={`chat-pane-inner ${draftMode ? 'draft' : ''}${!draftMode && moreBelow ? ' more-below' : ''}`}
          ref={chatPaneInnerRef}
        >
          {/* The top fade describes a transcript that scrolls under the header. The
          bottom fade belongs to the dock (layout.css), so it cannot dim the
          scrollbar. The draft page never scrolls, so both stay off. */}
          <ScrollArea
            /* The phone transcript uses the slim bar; the desktop keeps 12px. */
            size={isMobile ? 'sm' : 'md'}
            align="center"
            className={`messages${draftMode ? '' : `${scrolledFromTop ? ' scrolled-top' : ''}`}`}
            ref={scrollRef}
            data-mobile-scroll=""
            onClick={revealMessageMeta}
            // A disclosure is a reading gesture: the reader is opening or
            // closing this row, not asking for the newest one. Leave the tail
            // before the row changes height, or the resize observer re-pins the
            // bottom while the body grows and drags the row out of view. Follow
            // resumes when the reader lands on the floor again.
            onClickCapture={(event) => {
              const target = event.target;
              if (!(target instanceof Element)) return;
              if (!target.closest('button[aria-expanded], [role="button"][aria-expanded]')) return;
              stopFollowing();
            }}
            // The same intent from the keyboard. The tool rows are divs with a
            // role, so their Enter/Space never becomes a click.
            onKeyDownCapture={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              const target = event.target;
              if (!(target instanceof Element)) return;
              if (!target.closest('[aria-expanded]')) return;
              stopFollowing();
            }}
            // Wheel, touch, keyboard and scrollbar drags are the reader's intent,
            // delivered before or alongside the browser moving the scroller. A
            // scroll event alone cannot tell them apart from a fold clamp, so
            // follow state is only detached here.
            onPointerDown={(event) => {
              const element = event.currentTarget;
              if (event.button !== 0) return;
              // A press on the transcript is the reader taking the viewport back:
              // a jump still settling must not keep correcting under their finger.
              cancelDestination();
              if (event.target !== element) return;
              const rect = element.getBoundingClientRect();
              // The vertical scrollbar belongs to the element, outside its content
              // box. Presses on rows target the row instead.
              if (event.clientX - rect.left < element.clientWidth) return;
              scrollbarDragRef.current = { startTop: element.scrollTop };
            }}
            onWheel={(event) => {
              const element = event.currentTarget;
              if (event.deltaY >= 0) return;
              // A nested code block or inner pane consumes its own wheel first,
              // but an upward vertical wheel inside it is still the reader
              // leaving the transcript's tail: the next streamed row must not
              // pin the main viewport under where they are reading.
              const nested = scrollsNestedElement(event.target, element);
              if (
                shouldDetachOnWheel(event.deltaX, event.deltaY, viewportMetrics(element)) ||
                (nested && isUpwardWheelIntent(event.deltaX, event.deltaY))
              ) {
                stopFollowing();
              }
              if (nested) return;
              // An upward wheel is a real reader gesture: it may reopen a
              // budget stop, and near the loaded top it asks for the next page
              // even when the transcript cannot scroll further.
              triggerOlderGesture();
            }}
            onKeyDown={(event) => {
              if (event.metaKey || event.ctrlKey || event.altKey) return;
              const target = event.target;
              if (
                target instanceof HTMLElement &&
                target.closest('input, textarea, select, [contenteditable="true"]')
              ) {
                return;
              }
              if (!(['PageUp', 'ArrowUp', 'Home'].includes(event.key) || (event.shiftKey && event.key === ' '))) {
                return;
              }
              const element = event.currentTarget;
              // Only keys pressed inside the transcript scroll this scrollport.
              if (!(target instanceof Node) || !element.contains(target)) return;
              if (shouldDetachOnUpIntent(viewportMetrics(element))) stopFollowing();
              triggerOlderGesture();
            }}
            onTouchStart={(event) => {
              touchActiveRef.current = true;
              touchStartYRef.current = event.touches[0]?.clientY ?? null;
            }}
            onTouchMove={(event) => {
              const start = touchStartYRef.current;
              const current = event.touches[0]?.clientY;
              // A finger moving down pulls earlier rows into view.
              if (start === null || current === undefined || current - start <= 8) return;
              const element = event.currentTarget;
              const nested = scrollsNestedElement(event.target, element);
              if (nested || shouldDetachOnUpIntent(viewportMetrics(element))) stopFollowing();
              if (nested) return;
              triggerOlderGesture();
            }}
            onTouchEnd={() => {
              touchActiveRef.current = false;
              touchStartYRef.current = null;
            }}
            onTouchCancel={() => {
              touchActiveRef.current = false;
              touchStartYRef.current = null;
            }}
            onScroll={(event) => {
              const element = event.currentTarget;
              const metrics = viewportMetrics(element);
              const previousTop = lastScrollTopRef.current;
              lastScrollTopRef.current = metrics.top;
              setScrolledFromTop(metrics.top > 2);
              setMoreBelow(distanceFromBottom(metrics) > 2);
              syncVirtualViewport();

              // `movedByReader` compares against where our own writes left the
              // scroller: a shrink clamps onto the new floor (equal), content
              // growth leaves the offset alone, and the pin acknowledges first.
              // Only a real reader position is worth remembering for the next open.
              const id = activeSessionRef.current;
              const readerMoved = movedByReader(metrics, ackTopRef.current);
              if (readerMoved && id && detailIdRef.current === id) {
                // A real reader move takes ownership from a restore or clears
                // its stop notice; our own prepend compensation is not a move.
                cancelRestoreRef.current('reader');
                if (destinationRef.current === null) cancelNavJumpRef.current('reader');
              }
              // Fold the reader's own movement into a pending anchor before
              // acknowledging it. The correction restores an absolute position,
              // so the next settle pass has to measure growth from where the
              // reader is now, not from where the page happened to land.
              const olderAnchor = olderAnchorRef.current;
              if (readerMoved && olderAnchor) {
                rebaseOlderAnchor(olderAnchor, metrics.top, ackTopRef.current, metrics.floor);
              }
              ackTopRef.current = metrics.top;
              if (readerMoved && id && detailIdRef.current === id && !pendingBottomRef.current && !restoreRef.current) {
                if (captureFrameRef.current === null) {
                  captureFrameRef.current = requestAnimationFrame(() => {
                    captureFrameRef.current = null;
                    rememberReadingPosition(id);
                  });
                }
              }

              // A scrollbar drag is the only upward gesture without a wheel/touch
              // event of its own. Releasing the pointer resumes the pin above.
              const drag = scrollbarDragRef.current;
              const upwardDrag = Boolean(drag && metrics.top < drag.startTop);
              if (upwardDrag) noteOlderGesture(id);
              if (
                drag &&
                shouldDetachOnScrollbarDrag({
                  dragging: true,
                  scrollDelta: metrics.top - drag.startTop,
                  metrics,
                })
              ) {
                stopFollowing();
              }

              if (pendingBottomRef.current || restoreRef.current) return;

              // A destination owns the viewport until it settles. Outside one, a
              // foreign move away from the bottom detaches (find, Tab focus, a
              // selection moving the page), and re-attaching needs real movement
              // onto the floor — the echo of our own pin must not re-arm the
              // follow and fight the next jump.
              const next = resolveFollowOnScroll({
                following: stickRef.current,
                metrics,
                delta: metrics.top - previousTop,
                readerMoved,
                owned: destinationRef.current !== null,
              });
              if (!next && stickRef.current) stopFollowing();
              else if (next && !stickRef.current) followBottomIntent();

              // Fetch the page above before the reader reaches the loaded
              // window's first row. This runs after follow state is updated so
              // a single jump from the bottom to the top (Home key, scrollbar
              // drag, programmatic scroll) both detaches and asks for history
              // instead of dropping the request with the stale follow flag.
              // The scheduler never resets an episode here, so a failure is
              // not retried by programmatic scrolls. An upward scrollbar drag
              // is a reader gesture and gets the same near-edge treatment as a
              // wheel; programmatic scrolls stay on the automatic floor rule.
              evaluateOlder(upwardDrag);
              evaluateForwardRef.current();
            }}
          >
            {loading ? null : openState.phase === 'reading-cache' && !hasVisibleContent && rows.length === 0 ? (
              <div className="center-hint" aria-hidden="true" />
            ) : openState.phase === 'waiting' && rows.length === 0 && !hasVisibleContent && !optimisticDraft ? (
              <Notice tone="neutral" loading className="center-hint">
                {t`加载会话…`}
              </Notice>
            ) : openState.phase === 'missing' && !hasVisibleContent ? (
              <Notice
                tone="danger"
                className="center-hint is-error"
                actions={[
                  ...(openState.retryable ? [{ label: t`重试`, onClick: retryOpen }] : []),
                  { label: t`返回`, onClick: () => setActiveSessionId(null) },
                ]}
              >
                {t`会话不存在或已被删除`}
              </Notice>
            ) : openState.phase === 'failed' && !hasVisibleContent ? (
              <Notice
                tone="danger"
                className="center-hint is-error"
                actions={openState.retryable ? [{ label: t`重试`, onClick: retryOpen }] : undefined}
              >
                {t`会话加载失败`}
              </Notice>
            ) : openState.phase === 'offline' && !hasVisibleContent ? (
              <Notice tone="danger" className="center-hint is-error" actions={[{ label: t`重试`, onClick: retryOpen }]}>
                {t`当前离线，无法加载会话`}
              </Notice>
            ) : rows.length === 0 && !activeSessionId && !optimisticDraft ? (
              <NewChatView
                projects={projects}
                projectPath={activeProjectPath ?? cwd}
                fallback={newChatFallback}
                onSelectProject={newChat}
                onAddProject={() => void addProjectFromSystem()}
              />
            ) : rows.length === 0 && !optimisticDraft ? (
              <div className="welcome chat-welcome">
                <LogoMark className="welcome-icon" />
                <h1>{cwd ? t`在 ${projectName || baseName(cwd)} 开始` : t`选择项目`}</h1>
                <p>
                  {cwd
                    ? t`在下面输入消息。会话会自动保存，在手机和电脑上都能继续。`
                    : t`从左侧选择一个项目，或添加新项目。`}
                </p>
              </div>
            ) : (
              <LoadFullItemContext.Provider value={loadFullItem}>
                <TurnViewContext.Provider value={turnViewStore}>
                  <div
                    className={`message-list${virtualActive ? ' virtualized' : ''}`}
                    ref={listRef}
                    // Older pages arrive on their own as the reader scrolls up; these
                    // two flags are the only observable state of that background load.
                    data-has-more-before={detail?.hasMoreBefore ? 'true' : 'false'}
                    data-loading-older={loadingOlder ? 'true' : 'false'}
                  >
                    {fallbackDraftItem && (
                      <div
                        className="message-anchor"
                        data-item-id={fallbackDraftItem.id}
                        data-message-id={fallbackDraftItem.id}
                        data-draft-fallback="true"
                      >
                        <MessageItem
                          item={fallbackDraftItem}
                          revealed={false}
                          onPreviewImage={previewImages}
                          onPreviewFile={previewFile}
                          onUsePrompt={usePrompt}
                          onOpenSession={openSessionLink}
                          backends={backends}
                          backend={fallbackDraft?.backend ?? composerBackend}
                        />
                      </div>
                    )}
                    {renderItems.map((item) => {
                      if (item.kind === 'spacer') {
                        return (
                          <div
                            key={item.key}
                            className="transcript-spacer"
                            aria-hidden="true"
                            style={{ height: item.height }}
                          />
                        );
                      }
                      const row = item.row;
                      if (row.kind === 'historyNotice') {
                        return (
                          <Notice key={row.key} tone="neutral" live={false} data-transcript-row={row.key}>
                            {transcriptNoticeText(row.key)}
                          </Notice>
                        );
                      }
                      if (row.kind === 'interruptNotice') {
                        return (
                          <Notice key={row.key} tone="warning" live={false} data-transcript-row={row.key}>
                            {transcriptNoticeText(row.key)}
                          </Notice>
                        );
                      }
                      if (row.kind === 'running') {
                        return (
                          <TurnView
                            key={row.key}
                            rowKey={row.key}
                            parts={EMPTY_TURN_PARTS}
                            startedAt={runningStartedAt}
                            turnActiveMs={stateTurnView?.turnActiveMs ?? viewRun?.turnActiveMs}
                            turnActiveAt={
                              stateTurnView?.frozen
                                ? undefined
                                : (stateTurnView?.turnActiveAt ?? (paused ? undefined : viewRun?.turnActiveAt))
                            }
                            frozen={stateTurnView?.frozen ?? frozen}
                            active
                            streaming={working}
                            stage={viewRun?.stage}
                            delivery={viewRun?.delivery}
                            requiresAction={requiresAction}
                            activeSource={externalBusy || externalWaiting ? externalSourceName : undefined}
                            externalBusy={externalBusy}
                            externalWaiting={externalWaiting}
                            pendingQuestionId={pendingQuestionId}
                          />
                        );
                      }
                      if (row.kind === 'meta') {
                        return (
                          <TurnMeta
                            key={row.key}
                            rowKey={row.key}
                            aborted={viewRun?.aborted}
                            error={viewRun?.error}
                            code={viewRun?.errorCode}
                            detail={viewRun?.errorDetail}
                          />
                        );
                      }
                      if (row.kind === 'internal') {
                        return (
                          <TranscriptInternalGroup key={row.key} rows={row.rows} rowKey={row.key} shared={rowShared} />
                        );
                      }
                      const entry = row.entry;
                      const entryIndex = row.index;
                      // The turn in progress is the run's current turn entry; live
                      // rows merge into on-disk rows, so comparing item ids is not
                      // reliable while streaming.
                      const isCurrentTurn = entry.kind === 'turn' && entryIndex === currentTurnEntryIndex;
                      // Only the turn the session is still working on bypasses the
                      // level's default. `turnLive` is stable for the whole turn — a
                      // paused run or a CLI waiting on a prompt keeps it true — so the
                      // fold cannot flip while a tool comes and goes.
                      const isLiveTurn = isCurrentTurn && turnLive;
                      if (entry.kind === 'turn') {
                        const turn = entry.turnId ? turnsById.get(entry.turnId) : undefined;
                        const finalWorkedMs = finalStateTurnWorkedMs(stateTurn, entry.turnId);
                        const turnProps: TurnViewDataProps = {
                          startedAt: entry.startedAt,
                          timeline,
                          foldedReplies: displayPreferences.foldedReplies,
                          active: isLiveTurn,
                          // Only the live turn may render run state: an older turn
                          // can still hold a snapshot block marked unfinished.
                          streaming: isLiveTurn ? working : false,
                          stage: isLiveTurn ? viewRun?.stage : undefined,
                          delivery: isLiveTurn ? viewRun?.delivery : undefined,
                          requiresAction: isLiveTurn ? requiresAction : false,
                          activeSource: externalHeld ? externalSourceName : undefined,
                          externalWaiting,
                          externalBusy,
                          pendingQuestionId: isLiveTurn ? pendingQuestionId : null,
                          durationMs: finalWorkedMs ?? turn?.durationMs,
                          turnActiveMs: isLiveTurn ? (stateTurnView?.turnActiveMs ?? viewRun?.turnActiveMs) : undefined,
                          turnActiveAt: isLiveTurn
                            ? stateTurnView?.frozen
                              ? undefined
                              : (stateTurnView?.turnActiveAt ?? (paused ? undefined : viewRun?.turnActiveAt))
                            : undefined,
                          frozen: isLiveTurn ? (stateTurnView?.frozen ?? frozen) : undefined,
                          aborted: turn?.aborted,
                          shutdown: turn?.shutdown,
                          messageId: entry.id,
                          turnId: entry.turnId,
                          changes: turn?.changes,
                          onOpenTurnReview: openTurnReview,
                          onPreviewTurnDiff: previewTurnDiff,
                          revealed: revealedMessage === entry.id,
                          onOpenActivity: openActivity,
                          sessionId: activeSessionId,
                          forkCut: forkCutFor(backends, capabilitiesBackend),
                          onFork: controlled || optimisticDraft ? undefined : forkFromMessage,
                          onManualToggle: detachFromBottom,
                          onViewportWrite: acknowledgeViewport,
                          onPreviewImage: previewImages,
                          onPreviewFile: previewFile,
                          onUsePrompt: usePrompt,
                          onOpenSession: openSessionLink,
                          followUpText: followUpByEntry.get(entryIndex) ?? null,
                        };
                        return (
                          <TranscriptTurnRow
                            key={row.key}
                            entry={entry}
                            rowKey={row.key}
                            shared={rowShared}
                            subagents={subagents}
                            sessionTasks={sessionTasks}
                            turnProps={turnProps}
                          />
                        );
                      }
                      const single = entry.row;
                      const cancelledHere = single.desc.kind === 'user' && cancelledPromptIds.has(single.desc.id);
                      return (
                        <TranscriptSingleRow
                          key={row.key}
                          row={single}
                          rowKey={row.key}
                          shared={rowShared}
                          followUpText={followUpByEntry.get(entryIndex) ?? null}
                          pendingQuestionId={single.desc.id === pendingQuestionRow?.desc.id ? pendingQuestionId : null}
                          cancelled={cancelledHere}
                        />
                      );
                    })}
                  </div>
                </TurnViewContext.Provider>
              </LoadFullItemContext.Provider>
            )}
          </ScrollArea>

          {/* Overlays above the transcript without taking layout space. All
          transient rows share one stack so they never need absolute offsets. */}
          <div className="transcript-notices" ref={setTopNoticesNode}>
            <ConnectionStatusBar
              status={socket.status}
              onRetry={() => {
                socket.reconnect();
                void reconcile('manual');
              }}
            />
            {noticeSlot === 'data' && (
              <Notice
                className="transcript-status"
                tone="warning"
                {...(showOpenStatus ? { 'data-open-status': openState.degraded?.kind ?? openState.phase } : {})}
                {...(outlineShowError && activeSessionId ? { 'data-outline-status': 'error' } : {})}
                actions={[
                  {
                    label: t`重试`,
                    onClick: () => {
                      retryOpen();
                      void reconcile('manual');
                    },
                  },
                ]}
              >
                {t`会话更新失败，已显示的内容仍可阅读`}
              </Notice>
            )}

            {noticeSlot === 'restorePrompt' && restorePrompt && restorePrompt.sessionId === activeSessionId && (
              <Notice
                className="transcript-status"
                tone="warning"
                data-restore-status={restorePrompt.reason}
                actions={[{ label: t`继续加载`, onClick: retryRestore }]}
              >
                {restorePrompt.reason === 'budget' ? t`更早的消息尚未加载完` : t`更早的消息加载失败`}
              </Notice>
            )}

            {noticeSlot === 'jumpNotice' && jumpNotice && jumpNotice.sessionId === activeSessionId && (
              <Notice
                className="transcript-status"
                tone={jumpNotice.reason === 'exhausted' ? 'neutral' : 'warning'}
                data-jump-status={jumpNotice.reason}
                actions={
                  jumpNotice.reason === 'budget'
                    ? [{ label: t`继续加载到该消息`, onClick: retryOutlineJump }]
                    : jumpNotice.reason === 'failed'
                      ? [{ label: t`重试`, onClick: retryOutlineJump }]
                      : undefined
                }
              >
                {jumpNotice.reason === 'budget'
                  ? t`该消息尚未加载`
                  : jumpNotice.reason === 'failed'
                    ? t`无法跳转到该消息`
                    : t`该消息已不存在`}
              </Notice>
            )}

            {showOlderLoading ? (
              <Notice tone="neutral" loading className="older-entry" data-older-state="loading">
                {t`正在加载更早消息…`}
              </Notice>
            ) : showOlderEntry ? (
              <Notice
                tone="warning"
                className="older-entry"
                data-older-state="failure"
                actions={[{ label: t`重试`, onClick: retryOlder }]}
              >
                {t`更早的消息加载失败`}
              </Notice>
            ) : null}
          </div>

          {findOpen && activeSessionId && (
            <FindBar
              sessionId={activeSessionId}
              rows={visibleRows}
              rowKeyOf={rowKeyByItemId}
              noticeRows={noticeRowKeys}
              questionTools={questionTools}
              timeline={timeline}
              foldedReplies={displayPreferences.foldedReplies}
              liveRowKey={liveRowKey}
              abortedTurnIds={abortedTurnIds}
              scrollRef={scrollRef}
              focusRequest={findFocusRequest}
              onClose={closeFind}
              onNavigate={handleFindNavigate}
              onRevealRow={revealFindRow}
            />
          )}

          {(navEntries.length > 0 || outlineRemaining > 0) && (
            <MessageNav
              entries={navEntries}
              rows={visibleRows}
              questionTools={questionTools}
              onJump={(entry) => {
                void performOutlineJump(entry);
              }}
              rowTop={navRowTop}
              outlineTotal={outlineForActive?.total ?? 0}
              outlineLoaded={navEntries.length}
              pendingJumpId={pendingJumpId}
              outlineRemaining={outlineRemaining}
              outlineLoadingMore={outlineMoreLoading}
              outlineCanLoadMore={outlineCanLoadMore}
              onLoadMoreOutline={() => {
                if (activeSessionId) void loadMoreOutline(activeSessionId);
              }}
            />
          )}

          {/* Everything below the transcript: the jump-to-bottom pill is anchored
          to this dock, so it rises with the composer instead of covering it. */}
          <div className="chat-bottom" ref={chatDockRef}>
            {/* The count is announced only when it changes; scrolling itself is
            not a live region. */}
            <span className="hm-sr-only" role="status" aria-live="polite">
              {newContentCount > 0 ? newContentText : ''}
            </span>
            {/* Geometry, not a remembered flag: there is content below the
            viewport to scroll to. Collapsing the transcript removes it. */}
            {moreBelow && rows.length > 0 && (
              <Tip text={t`回到底部`}>
                <button
                  className={`scroll-bottom${newContentCount > 0 ? ' has-count' : ''}`}
                  aria-label={bottomLabel}
                  onClick={() => {
                    const element = scrollRef.current;
                    cancelNavJumpRef.current('reader');
                    // An explicit return owns the viewport and resumes
                    // following: a selection left in the old text must not
                    // make the layout change from revealing the last answer
                    // (or a late row measure) detach again.
                    window.getSelection()?.removeAllRanges();
                    followBottomIntent();
                    if (element) pinToBottom(element, true);
                  }}
                >
                  <ArrowDownIcon size={16} />
                  {newContentCount > 0 && <span className="scroll-bottom-count">{newContentText}</span>}
                </button>
              </Tip>
            )}

            {viewRun && viewRun.approvals.length > 0 && (
              <ApprovalCards approvals={viewRun.approvals} onAnswer={answerApproval} />
            )}
            {viewRun && viewRun.permissions.length > 0 && (
              <PermissionCards permissions={viewRun.permissions} onAnswer={answerPermission} />
            )}
            {planHandoff && (
              <div className="approval-stack">
                <PlanHandoffCard
                  steps={planHandoff.steps}
                  busy={planHandoffCard?.busy ?? false}
                  error={planHandoffCard?.error ?? null}
                  onApprove={() => void approvePlanHandoff(planHandoff)}
                  onDismiss={() => setDismissedPlanHandoff(planHandoffId)}
                />
              </div>
            )}

            <div className={`composer${draftMode ? ' composer-draft' : ''}`}>
              {goal?.active && canGoal && (
                <GoalBar
                  goal={goal}
                  activity={goalBarActivity}
                  editing={goalEditing}
                  control={sessionControl}
                  onStop={stopRun}
                  onContinue={() =>
                    // Claude has no native resume command: nudge the loop with an
                    // ordinary message. Its own key keeps UI labels (queue
                    // continue, tooltips) from changing what gets sent.
                    goalControlFor(backends, capabilitiesBackend) === 'native'
                      ? continueNativeGoal()
                      : sendChat(t`继续完成当前目标`)
                  }
                  onClear={() => setConfirm({ kind: 'clear-goal' })}
                  onEdit={() => {
                    if (goal) composerGoalActionsRef.current?.startGoal(goal.condition);
                  }}
                  onCancelEdit={() => composerGoalActionsRef.current?.cancelGoalEdit()}
                />
              )}
              {controlled && <QueueReadOnlyStrip queue={queue} />}
              {unconfirmedDraft && (
                <DraftUnconfirmedBar
                  state={unconfirmedDraft}
                  checking={draftRechecking}
                  candidates={unconfirmedCandidates}
                  showCandidates={isMobile}
                  onRecheck={recheckDraftRun}
                  onRestore={restoreUnconfirmedDraft}
                  onOpenCandidate={(session) => selectSession(session, 'candidate')}
                />
              )}
              {sessionControl ? (
                <SessionHoldDock
                  control={sessionControl}
                  pending={pendingControlEntry?.action ?? null}
                  onStop={() => void runControlAction('stop')}
                  onRelease={() => void runControlAction('release')}
                  onFork={runSafeFork}
                />
              ) : pendingQuestions ? (
                <QuestionWizard
                  questions={pendingQuestions}
                  canChat={questionActions.chat}
                  onAnswer={answerQuestion}
                  onReject={rejectQuestion}
                />
              ) : (
                <Composer
                  focusRequest={composerFocusRequest}
                  value={inputRef.current}
                  onChange={changeInput}
                  textRequest={composerTextRequest}
                  images={images}
                  imageKeys={imageKeys}
                  attachmentScope={activeSessionId ?? `new:${activeProjectPath ?? ''}`}
                  imagesClearRequest={imagesClearRequest}
                  onAddImages={addImages}
                  onRemoveImage={removeImage}
                  onSend={() => sendChat(inputRef.current)}
                  onStop={stopRun}
                  onInterject={(mode) => interject(mode)}
                  running={working}
                  paused={paused}
                  disabled={!cwd || !projects.length}
                  chatMode={chatMode}
                  onTogglePlan={togglePlan}
                  permissionMode={permissionMode}
                  onPermissionModeChange={changePermissionMode}
                  context={context}
                  onCompact={runCompact}
                  models={models}
                  modelsLoading={capabilitiesLoading}
                  selectedModel={selectedModel}
                  effectiveModel={effectiveModel}
                  onModelChange={(model) => void changeModel(model)}
                  prompt={selectedSystemPrompt}
                  promptUnrecorded={promptUnrecorded}
                  modelsError={capabilitiesError}
                  backend={composerBackend}
                  backends={backends}
                  draftBackend={!activeSessionId && !draftRunId ? draftBackend : null}
                  onSelectBackend={!activeSessionId && !draftRunId ? changeDraftBackend : undefined}
                  pinnedBackends={preferences?.pinnedBackends ?? []}
                  onTogglePinnedBackend={togglePinnedBackend}
                  created={Boolean(activeSessionId || draftRunId)}
                  prompts={systemPrompts?.prompts ?? []}
                  promptLocked={Boolean(activeSessionId || draftRunId)}
                  onPromptChange={changeSystemPrompt}
                  onManagePrompts={openPromptsSettings}
                  selectedEffort={selectedEffort}
                  onEffortChange={(effort) => void changeEffort(effort)}
                  selectedFastMode={selectedFastMode}
                  observedFastMode={observedFastMode}
                  onFastModeChange={(fastMode) => void changeFastMode(fastMode)}
                  selectedUltracode={selectedUltracode}
                  observedUltracode={observedUltracode}
                  observedUltracodeAvailable={viewRun?.ultracodeAvailable}
                  onUltracodeChange={(ultracode) => void changeUltracode(ultracode)}
                  onRefreshModels={refreshModels}
                  refreshingModels={refreshingModels}
                  commands={commands}
                  skills={skills}
                  goal={goal}
                  goalEditing={goalEditing}
                  onGoalEditingChange={setGoalEditing}
                  goalActionsRef={composerGoalActionsRef}
                  onExitPlan={exitPlan}
                  onToast={notifyByView.chat}
                  placeholder={cwd ? t`发消息，/ 调用命令，@ 引用文件或会话` : t`先选择一个项目`}
                  cwd={cwd}
                  currentSessionId={activeSessionId}
                  queue={queue}
                  onEditQueue={editQueueItem}
                  onRemoveQueue={removeQueueItem}
                  onSendQueueNow={sendQueueNow}
                  onResumeQueue={resumeQueue}
                  onPreviewImage={previewImages}
                  draft={draftMode || optimisticDraft}
                />
              )}
            </div>
          </div>

          <BootSplash active={loading && cacheChecked} building={indexBuilding} />
        </div>
      </ProseLinkProvider>
    </CommandCatalogProvider>
  );

  /**
   * Everything both shells pass to the workbench unchanged. Only the phone's
   * open/maximize flags and the bottom-terminal shortcut differ.
   */
  const workbenchSidebar: WorkbenchSidebarProps = {
    tabSetKey: rsbKey,
    tabRequest: rsbTabRequest,
    cwd,
    sessionId: activeSessionId,
    backends,
    backend: composerBackend,
    turns: detail?.turns ?? EMPTY_TURNS,
    turnsLoaded: !activeSessionId || detail?.summary.id === activeSessionId,
    agentVersion: subagentVersion,
    agents: subagents,
    agentsLoading: subagentsLoading,
    showInternalEvents: displayPreferences.showInternalEvents,
    onPreviewImage: previewImages,
    onPreviewFile: previewFile,
    tasks: sessionTasks,
    tasksStale,
    taskRunId: viewRun && !viewRun.ended ? viewRun.runId : null,
    onStopTask: stopTask,
    sideChat: activeSessionId ? (sideChats[activeSessionId] ?? EMPTY_SIDE_CHAT) : null,
    onAskSide: askSide,
    intent: rsbIntent,
    resolvedTheme: appearance.resolved,
    themeFamily: appearance.appearance.themeFamily,
    codeFontSize: appearance.appearance.codeFontSize,
    onOpenTerminal: openRightTerminal,
  };

  // ---------------------------------------------------------------------------
  // Phone shell.
  //
  // The four bottom destinations are roots; a conversation, a settings section
  // and 远程连接 are pushed pages that give the tab bar back to the content.
  // Everything inside them is the same data and the same panes as the desktop
  // shell — only the navigation frame is different.
  // ---------------------------------------------------------------------------
  if (isMobile) {
    const mobileTab: MobileTab = view === 'remote' ? 'settings' : view;
    const mobileDetail =
      view === 'chat'
        ? mobileChatOpen || mobileChatMounted
        : view === 'settings'
          ? effectiveMobileSettingsPage !== null
          : view === 'remote';
    // A draft has no workbench to show; the panel returns with a conversation.
    const mobileRightOpen = view === 'chat' && mobileChatOpen && rightVisible && Boolean(activeSessionId);

    // The list stays mounted while a conversation is pushed so coming back
    // lands at the same place in the same filter, instead of a fresh list.
    const mobileSessionsPage = <div className="mobile-sessions-page">{sidebarNode}</div>;

    const mobileChatPage = (
      <div className={`mobile-chat-page${mobileChatClosing ? ' is-closing' : ''}`}>
        <MobileChatHeader
          title={mobileHeaderTitle}
          pendingCount={totalPendingCount}
          runningTasks={activeSessionId ? runningTasks : 0}
          rightOpen={rightVisible}
          session={sessionSummary}
          backends={backends}
          relocateProjects={sidebarProjectList}
          onRelocate={(projectPath) => {
            if (sessionSummary) void relocateSession(sessionSummary, projectPath);
          }}
          onBack={() => {
            // The workbench sheet sits on top of the conversation: the first
            // back closes it, exactly like the system back gesture.
            if (dismissMobileSurface()) return;
            setMobileChatOpen(false);
            // The back button leaves the pushed conversation; replace its
            // history entry so the system back gesture does not reopen it.
            pushSessionPath(null, true);
          }}
          onToggleRight={toggleRight}
          onOpenTasks={openTasks}
          onOpenPending={openPending}
          onFind={
            activeSessionId
              ? () => {
                  setFindOpen(true);
                  setFindFocusRequest((value) => value + 1);
                }
              : undefined
          }
          onRename={(next) => {
            if (sessionSummary) void renameSession(sessionSummary, next);
          }}
          onCopyId={() => {
            if (sessionSummary) copySessionId(sessionSummary);
          }}
          onOpenInNewWindow={() => openWindow(sessionSummary?.id ?? null)}
          onFork={() => {
            if (sessionSummary) void forkSession(sessionSummary);
          }}
          onExportMarkdown={() => {
            if (sessionSummary) void exportConversation(sessionSummary, 'markdown');
          }}
          onExportHtml={() => {
            if (sessionSummary) void exportConversation(sessionSummary, 'html');
          }}
          onTogglePin={() => {
            if (sessionSummary) void togglePin(sessionSummary);
          }}
          onToggleUnread={() => {
            if (sessionSummary) void toggleUnread(sessionSummary);
          }}
          onToggleArchive={() => {
            if (sessionSummary) void toggleArchive(sessionSummary);
          }}
          onDelete={() => {
            if (sessionSummary) setConfirm({ kind: 'delete-session', session: sessionSummary });
          }}
        />
        <div className="chat-pane">{chatPane}</div>
      </div>
    );

    // One column per bottom-bar destination. The swipe track draws them side
    // by side, so the neighbouring page is part of the slide from the start;
    // each column keeps its own stack (a conversation on the chat column, a
    // settings section and 远程连接 on the settings column).
    const mobileTabPages: Record<MobileTab, ReactNode> = {
      chat: (
        <div className="mobile-page-stack">
          <div
            className="mobile-page-list"
            inert={mobileChatOpen || undefined}
            aria-hidden={mobileChatOpen || undefined}
          >
            {mobileSessionsPage}
          </div>
          {(mobileChatOpen || mobileChatMounted) && mobileChatPage}
        </div>
      ),
      extensions: (
        <div className="mobile-root-page">
          <LazyBoundary fallback={<ExtensionsPageSkeleton phone />}>
            <ExtensionsView
              backend={capabilitiesBackend}
              cwd={cwd}
              revision={settingsRevision}
              projects={projects}
              backends={backends}
              onToast={notifyByView.extensions}
              phone
            />
          </LazyBoundary>
        </div>
      ),
      costs: (
        <div className="mobile-root-page">
          <LazyBoundary fallback={<MobileCostsPageSkeleton />}>
            <MobileCostsView
              projects={projects}
              revision={sessionsRevision}
              onOpenSession={selectSession}
              onToast={notifyByView.costs}
              active={mobileTab === 'costs'}
            />
          </LazyBoundary>
        </div>
      ),
      settings:
        view === 'remote' ? (
          <div className="mobile-remote-page">
            <MobileDetailHeader title={t`远程连接`} onBack={closeRemote} />
            <LazyBoundary fallback={<RemotePageSkeleton />}>
              <RemoteView devicesRevision={devicesRevision} onToast={notifyByView.remote} phoneView />
            </LazyBoundary>
          </div>
        ) : (
          settingsNode
        ),
    };

    return (
      <TerminalEngineProvider
        sessionKey={activeSessionId ?? DRAFT_SESSION_KEY}
        cwd={cwd}
        onToast={notifyByView.chat}
        terminalSocketEnabled={mobileRightOpen}
      >
        <>
          <MobileShell
            tab={mobileTab}
            onTab={switchMobileTab}
            onPreloadTab={(next) => {
              if (next === 'costs') preloadViewOnIntent('mobileCosts');
              else if (next === 'extensions') preloadViewOnIntent('extensions');
              else if (next === 'settings') preloadViewOnIntent('settings');
            }}
            detail={mobileDetail}
            pageForTab={(next) => mobileTabPages[next]}
            rightOpen={mobileRightOpen}
            right={
              // The workbench is a full-screen sheet here: the terminal is a
              // tab inside it, not a second bottom sheet.
              <WorkbenchPane
                sidebar={workbenchSidebar}
                phone
                open={mobileRightOpen}
                maximized={false}
                onToggleMaximize={toggleRightMaximized}
                onClose={closeRight}
                onToast={notifyByView.chat}
              />
            }
          />

          <WorkbenchOverlays
            pickerOpen={pickerOpen}
            onClosePicker={() => setPickerOpen(false)}
            onPickProject={(projectPath) => void addProject(projectPath)}
            lightbox={lightbox}
            onCloseLightbox={() => setLightbox(null)}
            onLightboxIndex={(index) => setLightbox((current) => (current ? { ...current, index } : current))}
            filePreview={filePreview}
            onCloseFilePreview={() => setFilePreview(null)}
            onOpenImage={openImageLightbox}
            onOpenInRightBar={() => {
              openRight();
              setRsbIntent({ kind: 'files', nonce: Date.now() });
            }}
            fileLinkMenu={null}
            onCloseFileLinkMenu={closeFileLinkMenu}
            onCopyFilePath={(path) => void copyFileLinkPath(path)}
            onOpenFileExternally={(path) => openFileExternally(path)}
            onRevealFilePath={(path) => void revealFileLink(path)}
            notify={notifyByView.chat}
          />

          {searchPaletteNode}
          {shortcutHelpDialog}
          {confirmDialog}
          {recoveryDialogNode}
          {toastNode}
          {desktopUpdateDialogs}
        </>
      </TerminalEngineProvider>
    );
  }

  if (view === 'costs' || view === 'extensions' || view === 'remote') {
    return (
      <>
        <AppShell
          // Full-page destinations share the same first sidebar column; only
          // the workspace content swaps. Their header is a page chrome row with
          // the sidebar toggle and drag space, not the conversation controls.
          sidebarOpen={shellSidebarOpen}
          sidebarFloating={leftFloating}
          sidebarPinned={leftPinned}
          sidebarSnap={sidebarSnap}
          rightOpen={false}
          rightMaximized={false}
          terminalOpen={false}
          instant={instantLayout}
          sidebarWidth={layout.sidebarWidth}
          rightWidth={layout.rightWidth}
          terminalHeight={layout.terminalHeight}
          onSidebarWidth={(value) => layoutState.patch({ sidebarWidth: value })}
          onRightWidth={(value) => layoutState.patch({ rightWidth: value })}
          onRightMaximize={() => undefined}
          onTerminalHeight={(value) => layoutState.patch({ terminalHeight: value })}
          onResetSidebar={layoutState.resetSidebar}
          onResetRight={layoutState.resetRight}
          onResetTerminal={layoutState.resetTerminal}
          onSidebarCollapse={closeSidebar}
          onSidebarExpand={expandSidebar}
          sidebar={shellSidebar}
          chat={
            <>
              <WorkspacePageHeader
                sidebarCollapsed={!leftColumnOpen}
                showHistory={!isMobile}
                onToggleSidebar={toggleSidebar}
                onSidebarPeekEnter={!isMobile && leftAutoCollapsed ? onTitlePeekEnter : undefined}
                onSidebarPeekLeave={!isMobile && leftAutoCollapsed ? onTitlePeekLeave : undefined}
              />
              {view === 'costs' ? (
                <LazyBoundary fallback={<CostsPageSkeleton />}>
                  <CostsView
                    projects={projects}
                    revision={sessionsRevision}
                    onOpenSession={selectSession}
                    onToast={notifyByView.costs}
                    onMergeProject={(source) => mergeProject({ path: source.projectPath, name: source.projectName })}
                    active
                  />
                </LazyBoundary>
              ) : view === 'remote' ? (
                <LazyBoundary fallback={<RemotePageSkeleton />}>
                  <RemoteView devicesRevision={devicesRevision} onToast={notifyByView.remote} />
                </LazyBoundary>
              ) : (
                <LazyBoundary fallback={<ExtensionsPageSkeleton />}>
                  <ExtensionsView
                    backend={capabilitiesBackend}
                    cwd={cwd}
                    revision={settingsRevision}
                    projects={projects}
                    backends={backends}
                    onToast={notifyByView.extensions}
                  />
                </LazyBoundary>
              )}
            </>
          }
          right={null}
          terminal={null}
        />
        {searchPaletteNode}
        {shortcutHelpDialog}
        {confirmDialog}
        {recoveryDialogNode}
        {toastNode}
        {desktopUpdateDialogs}
      </>
    );
  }

  if (view === 'settings') {
    return (
      <TerminalEngineProvider sessionKey={activeSessionId ?? DRAFT_SESSION_KEY} cwd={cwd} onToast={notifyByView.chat}>
        <>
          <div className="settings-page" style={{ '--sidebar-width': `${layout.sidebarWidth}px` } as CSSProperties}>
            {settingsNode}
          </div>
          <WorkbenchOverlays
            pickerOpen={pickerOpen}
            onClosePicker={() => setPickerOpen(false)}
            onPickProject={(projectPath) => void addProject(projectPath)}
            lightbox={lightbox}
            onCloseLightbox={() => setLightbox(null)}
            onLightboxIndex={(index) => setLightbox((current) => (current ? { ...current, index } : current))}
            filePreview={filePreview}
            onCloseFilePreview={() => setFilePreview(null)}
            onOpenImage={openImageLightbox}
            onOpenInRightBar={(path) => {
              openRight();
              setRsbIntent({ kind: 'files', nonce: Date.now(), filePath: path, line: filePreview?.line });
            }}
            fileLinkMenu={fileLinkMenu}
            onCloseFileLinkMenu={closeFileLinkMenu}
            onCopyFilePath={(path) => void copyFileLinkPath(path)}
            onOpenFileExternally={(path) => openFileExternally(path)}
            onRevealFilePath={(path) => void revealFileLink(path)}
            notify={notifyByView.chat}
          />
          {searchPaletteNode}
          {shortcutHelpDialog}
          {confirmDialog}
          {recoveryDialogNode}
          {toastNode}
          {desktopUpdateDialogs}
        </>
      </TerminalEngineProvider>
    );
  }

  return (
    <TerminalEngineProvider sessionKey={activeSessionId ?? DRAFT_SESSION_KEY} cwd={cwd} onToast={notifyByView.chat}>
      <>
        <AppShell
          sidebarOpen={shellSidebarOpen}
          sidebarFloating={leftFloating}
          sidebarPinned={leftPinned}
          sidebarSnap={sidebarSnap}
          rightOpen={rightVisible}
          rightMaximized={rightVisible && layout.rightMaximized}
          terminalOpen={layout.terminalOpen}
          instant={instantLayout}
          sidebarWidth={layout.sidebarWidth}
          rightWidth={layout.rightWidth}
          terminalHeight={layout.terminalHeight}
          onSidebarWidth={(value) => layoutState.patch({ sidebarWidth: value })}
          onRightWidth={(value) => layoutState.patch({ rightWidth: value })}
          onRightMaximize={maximizeRight}
          onTerminalHeight={(value) => layoutState.patch({ terminalHeight: value })}
          onResetSidebar={layoutState.resetSidebar}
          onResetRight={layoutState.resetRight}
          onResetTerminal={layoutState.resetTerminal}
          onSidebarCollapse={closeSidebar}
          onRightCollapse={closeRight}
          onTerminalCollapse={closeTerminal}
          onSidebarExpand={expandSidebar}
          onRightExpand={expandRight}
          onTerminalExpand={expandTerminal}
          onRightRestore={restoreRight}
          sidebar={shellSidebar}
          chat={
            <>
              <WorkspaceHeader
                title={headerTitle}
                hideTitle={!headerTitle}
                hideRightToggle={newChatPage || optimisticDraft}
                showHistory={!isMobile && !layout.rightMaximized}
                pendingCount={totalPendingCount}
                runningTasks={runningTasks}
                onOpenTasks={openTasks}
                rightOpen={rightVisible}
                session={sessionSummary}
                backends={backends}
                relocateProjects={sidebarProjectList}
                onRelocate={(projectPath) => {
                  if (sessionSummary) void relocateSession(sessionSummary, projectPath);
                }}
                sidebarCollapsed={!leftColumnOpen}
                onToggleSidebar={toggleSidebar}
                // In the narrow band the click can only pin a floating sheet, so
                // hovering the same button previews it first. A wide-window click
                // docks the column and gets no hover preview.
                onSidebarPeekEnter={!isMobile && leftAutoCollapsed ? onTitlePeekEnter : undefined}
                onSidebarPeekLeave={!isMobile && leftAutoCollapsed ? onTitlePeekLeave : undefined}
                onToggleRight={toggleRight}
                onNewChat={startNewChat}
                onFind={openFind}
                onOpenPending={openPending}
                onRename={(next) => {
                  if (sessionSummary) void renameSession(sessionSummary, next);
                }}
                onCopyId={() => {
                  if (sessionSummary) copySessionId(sessionSummary);
                }}
                onRevealFile={() => {
                  if (sessionSummary) void revealSessionInFileManager(sessionSummary);
                }}
                onOpenInNewWindow={() => openWindow(sessionSummary?.id ?? null)}
                onFork={() => {
                  if (sessionSummary) void forkSession(sessionSummary);
                }}
                onExportMarkdown={() => {
                  if (sessionSummary) void exportConversation(sessionSummary, 'markdown');
                }}
                onExportHtml={() => {
                  if (sessionSummary) void exportConversation(sessionSummary, 'html');
                }}
                onTogglePin={() => {
                  if (sessionSummary) void togglePin(sessionSummary);
                }}
                onToggleUnread={() => {
                  if (sessionSummary) void toggleUnread(sessionSummary);
                }}
                onToggleArchive={() => {
                  if (sessionSummary) void toggleArchive(sessionSummary);
                }}
                onDelete={() => {
                  if (sessionSummary) setConfirm({ kind: 'delete-session', session: sessionSummary });
                }}
              />
              {chatPane}
            </>
          }
          right={
            <WorkbenchPane
              sidebar={workbenchSidebar}
              phone={false}
              // Only a shown workbench may own the window: closing it with the
              // panel shortcut leaves `rightMaximized` behind, and the fixed sheet
              // would then fade out over the whole window instead of collapsing.
              maximized={!isMobile && rightVisible && layout.rightMaximized}
              open={rightVisible}
              // The row's menu and the bottom-terminal shortcut open the bottom
              // panel; the card itself opens a tab inside the workbench.
              onOpenBottomTerminal={openBottomTerminal}
              onToggleMaximize={toggleRightMaximized}
              onClose={closeRight}
              onToast={notifyByView.chat}
            />
          }
          terminal={
            <TerminalPanel
              cwd={cwd}
              sessionId={activeSessionId}
              open={layout.terminalOpen}
              resolvedTheme={appearance.resolved}
              themeFamily={appearance.appearance.themeFamily}
              codeFontSize={appearance.appearance.codeFontSize}
              onClose={closeTerminal}
            />
          }
        />

        <WorkbenchOverlays
          pickerOpen={pickerOpen}
          onClosePicker={() => setPickerOpen(false)}
          onPickProject={(projectPath) => void addProject(projectPath)}
          lightbox={lightbox}
          onCloseLightbox={() => setLightbox(null)}
          onLightboxIndex={(index) => setLightbox((current) => (current ? { ...current, index } : current))}
          filePreview={filePreview}
          onCloseFilePreview={() => setFilePreview(null)}
          onOpenImage={openImageLightbox}
          onOpenInRightBar={(path) => {
            openRight();
            setRsbIntent({ kind: 'files', nonce: Date.now(), filePath: path, line: filePreview?.line });
          }}
          fileLinkMenu={fileLinkMenu}
          onCloseFileLinkMenu={closeFileLinkMenu}
          onCopyFilePath={(path) => void copyFileLinkPath(path)}
          onOpenFileExternally={(path) => openFileExternally(path)}
          onRevealFilePath={(path) => void revealFileLink(path)}
          notify={notifyByView.chat}
        />

        {searchPaletteNode}

        {shortcutHelpDialog}

        {confirmDialog}

        {recoveryDialogNode}

        {toastNode}

        {desktopUpdateDialogs}
      </>
    </TerminalEngineProvider>
  );
}
