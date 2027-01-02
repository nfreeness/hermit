import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  net,
  Notification,
  powerMonitor,
  screen,
  session,
  shell,
} from 'electron';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  CrashLoopGuard,
  MEMORY_EXEC_TIMEOUT_MS,
  MEMORY_SAMPLE_INTERVAL_MS,
  loggedUrl,
  memoryLogDue,
  settleWithin,
  shouldReloadAfterCrash,
} from './crashRecovery.js';
import { installDockIcon } from './dock-icon.js';
import { LocalServer, desktopHost, type ServerHealth } from './localServer.js';
import { ServerUpgradeCoordinator } from './serverUpgrade.js';
import { runRuntimeGc, runtimeGcGraceMs } from '@hermit/runtime/gc';
import {
  alignRuntimeLinks,
  ensureRuntimeAsync,
  layoutFromRuntimeDir,
  layoutIsComplete,
  nodeBinaryPath,
  resolveStageManifest,
  runtimeDirForBuildDir,
  type RuntimeLayout,
} from './runtime.js';
import {
  abortDesktopSession,
  beginDesktopSession,
  logDesktopEvent,
  markDesktopCleanExit,
  markDesktopCrash,
} from './log.js';
import { decideNotification } from './notificationPolicy.js';
import {
  DESKTOP_HOST_PATHS,
  DESKTOP_LOG_FILE,
  DEV_HOME,
  DEV_PORT,
  HERMIT_HOME,
  LOG_DIR,
  LOG_FILE,
  PORT,
  TOKEN_FILE,
  UPDATE_STATE_FILE,
  loginShellPath,
  stageServerDir,
} from './paths.js';
import { createTray, refreshTray } from './tray.js';
import {
  devQuitConfirmDetail,
  devQuitPromptNeeded,
  hasActiveWork,
  manualSwitchDialogSpec,
  normalizeCounts,
  packagedQuitReason,
  restartConfirmDetail,
  serviceDisableDialogSpec,
  serviceEnableDialogSpec,
  serviceFailureDetail,
  stopConfirmDetail,
  stopFailureText,
  stoppedDialogChoice,
  trayServiceItem,
  upgradeFailureText,
} from './shellPolicy.js';
import {
  STARTUP_CACHE_VERSION,
  readStartupCache,
  sanitizeAppearance,
  skeletonDataUrl,
  windowLoadOnCreate,
  writeStartupCache,
  type StartupCache,
} from './startupCache.js';
import { DeferredLoads, replacesDocument } from './startupFlow.js';
import { setDesktopLocale, tr } from './locale.js';
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  cascadeBounds,
  clampBounds,
  sessionIdFromUrl,
  type Rect,
} from './windowGeometry.js';
import { createMockUpdaterAdapter, updateMockMode } from './updateMock.js';
import { preloadArgumentsFor } from './preloadArgs.js';
import { createUiRequestHandler, inspectUiBundle, resolveUiDirectory, servingModeFor } from './uiHost.js';
import type { UpdatePresentation } from './updatePolicy.js';
import {
  changelogFile,
  parseChangelog,
  readChangelog,
  readSeenVersion,
  selectWhatsNew,
  writeSeenVersion,
  type WhatsNew,
} from './whatsNew.js';
import {
  createElectronUpdaterAdapter,
  createUpdateCoordinator,
  feedUrlFromEnv,
  type InstallResult,
  type UpdateAdapter,
  type UpdateCoordinator,
} from './updater.js';

/**
 * Hermit's desktop shell is a thin wrapper around the local server's web UI:
 * each window is a browser, and the native side owns the windows, the tray,
 * the menu, external links and the quit handshake.
 *
 * A window is a viewport, not a state owner. Sessions and runs are broadcast to
 * every window; the conversation a window shows, its layout, its right sidebar
 * and its terminal belong to that window alone. The renderer decides those;
 * main only has to keep windows alive and route native entry points.
 */

/** Module evaluation is close enough to process launch for startup timing. */
const shellStartedAt = Date.now();
let serverReadyAt: number | null = null;

/**
 * Vite dev and the bundled-UI mode are separate: an unpackaged shell with
 * `HERMIT_DESKTOP_URL` loads Vite (no `http` interception); every other run,
 * including the packaged app, serves its own `Resources/ui` from `APP_ORIGIN`.
 */
const servingMode = servingModeFor({ packaged: app.isPackaged, env: process.env });
const isDev = servingMode.mode === 'vite';
const DEV_URL = servingMode.viteUrl;
/**
 * `pnpm dev` spawns this shell with `HERMIT_DEV_SUPERVISOR=1` and stops the
 * server, web and window together when it exits. A standalone `pnpm
 * desktop:dev` shell is not managed by that supervisor and quits on its own.
 */
const DEV_SUPERVISED = isDev && process.env.HERMIT_DEV_SUPERVISOR === '1';
/**
 * The shipped app has no developer tools: the View menu drops the entry and
 * the webContents refuses to open them. The unpackaged dev shell keeps both,
 * including the acceptance runs that start it with an isolated userData.
 */
const allowDevTools = !app.isPackaged;
const APP_ORIGIN = `http://127.0.0.1:${PORT}`;
const TRAY_PORT = isDev ? DEV_PORT : PORT;

/**
 * Two identities, so the dev shell and the packaged app can run side by side.
 * The packaged package.json is still `@hermit/desktop` (electron-builder's
 * productName only names the bundle), so without this both would claim the
 * same userData — and the same single-instance lock.
 */
const APP_NAME = process.env.HERMIT_DESKTOP_APP_NAME || (isDev ? 'Hermit Dev' : 'Hermit');
app.setName(APP_NAME);
// The override exists for isolated acceptance runs: a second dev shell with
// its own userData gets its own single-instance lock instead of exiting(2).
app.setPath('userData', process.env.HERMIT_DESKTOP_USER_DATA || path.join(app.getPath('appData'), APP_NAME));
// An isolated desktop home never reads or writes the user's login keychain:
// Chromium keeps its temporary-profile cookie key in memory instead.
if (process.env.HERMIT_DESKTOP_HOME) app.commandLine.appendSwitch('use-mock-keychain');

type DesktopCommand = 'new-chat' | 'open-settings' | 'shortcut-help';
type PendingChannel = 'hermit:command' | 'hermit:open-session';

/** A clicked notification names its conversation and asks for the newest row. */
interface OpenSessionMessage {
  sessionId: string;
  revealLatest: boolean;
}

interface PendingMessage {
  channel: PendingChannel;
  payload: string | OpenSessionMessage;
}

let primaryWindow: BrowserWindow | null = null;
const windows = new Set<BrowserWindow>();
let lastFocusedWindow: BrowserWindow | null = null;
/** The last conversation each window reported; the URL is the primary source. */
const windowSessions = new Map<number, string | null>();
/** The renderer view each window shows; settings/costs are not "watching". */
const windowViews = new Map<number, string>();
/** A window that has installed its IPC listeners; commands may be delivered. */
const readyWindows = new Set<number>();
/** Menu commands and notification routes that arrived before `renderer-ready`. */
const pendingMessages = new Map<number, PendingMessage[]>();
/** Windows whose last main-frame load failed; recovery has to load them again. */
const pageLoadFailed = new Set<BrowserWindow>();
/** The URL each window should return to after a reload or a server restart. */
const windowTargets = new Map<number, string>();
/** Each window's automatic-reload budget after renderer crashes. */
const crashGuards = new Map<number, CrashLoopGuard>();
/** A crash dialog is up; more crashes wait for its answer instead of stacking. */
const crashDialogs = new Set<number>();
/** An unresponsive dialog is up for this window. */
const unresponsiveDialogs = new Set<number>();

let quitting = false;
/** A Squirrel install is in flight; the quit event labels `desktop_stopped` update. */
let updateQuitting = false;
/** An explicit tray stop is waiting for the server to exit. */
let stoppingService = false;
/** A start/restart action is in flight so double clicks do not race. */
let startingService = false;
/** A manual tray switch/downgrade is confirming or in flight. */
let manualSwitchInFlight = false;
/** The service-stopped dialog is showing; later loss events wait for its answer. */
let serviceDialogOpen = false;
let tray: Electron.Tray | null = null;
/** `server.start()` has finished; a window may now be created and loaded. */
let serverReady = false;
/** `second-instance` / `activate` arrived before the server was ready. */
let pendingShow = false;
/** Theme-only cache read before the first window paints; never holds secrets. */
let startupCache: StartupCache | null = null;
/** Windows created before the server was ready, waiting for their real URL. */
const deferredLoads = new DeferredLoads();
/** Windows the user closed or hid since they were last shown. */
const hiddenWindows = new Set<number>();
/**
 * Windows whose renderer asked for the connection keepalive clock. Hidden
 * windows get throttled timers, so main drives connection deadlines and
 * backoff ticks for them; windows that never declare it receive nothing.
 */
const keepaliveWindows = new Set<number>();
const KEEPALIVE_TICK_MS = 10_000;
let keepaliveTimer: NodeJS.Timeout | null = null;
/** Bounded retry timers for deferred loads that failed once. */
const deferredRetryTimers = new Map<number, NodeJS.Timeout>();
/** Commands waiting for a deferred window to finish loading. */
const pendingWindowCommands = new Map<number, DesktopCommand[]>();
/** Menu clicks that arrived before the primary window could be created. */
const pendingCommands: DesktopCommand[] = [];
let pendingNewWindows = 0;
/** The tray asked for connection settings while the server was still starting. */
let pendingConnectionSettings = false;

/**
 * Application updates belong to the main process: it owns the quit handshake,
 * the local server's lifetime and the Squirrel.Mac install. Windows only see
 * the presentation broadcast below.
 */
const updateMock = app.isPackaged ? null : updateMockMode(process.env.HERMIT_UPDATE_MOCK);
const updateSupported = updateMock !== null || (app.isPackaged && process.platform === 'darwin');
let updater: UpdateCoordinator | null = null;
let updateAdapter: UpdateAdapter | null = null;

const upgradeEnabled = !isDev && !process.env.HERMIT_DESKTOP_STAGE_DIR;
let ownRuntimePromise: Promise<RuntimeLayout> | null = null;
let runtimeGcStartupTimer: NodeJS.Timeout | null = null;
let runtimeGcInterval: NodeJS.Timeout | null = null;

/**
 * Automatic runtime GC only runs in the packaged shell (never dev/external or
 * an explicit stage override); CLI cleanup stays available for explicit runs.
 */
function runtimeGcAutoEnabled(): boolean {
  return app.isPackaged && !isDev && !process.env.HERMIT_DESKTOP_STAGE_DIR;
}

function runShellRuntimeGc(trigger: string): void {
  if (!runtimeGcAutoEnabled() || quitting) return;
  void runRuntimeGc({
    paths: DESKTOP_HOST_PATHS,
    host: desktopHost,
    trigger,
    graceMs: runtimeGcGraceMs(process.env),
    log: (msg, data) => logDesktopEvent(msg, undefined, data),
  }).catch(() => undefined);
}

/** One delayed pass after own-runtime preparation + first attach, plus a 24h cadence. */
function scheduleShellRuntimeGc(): void {
  if (!runtimeGcAutoEnabled()) return;
  if (!runtimeGcStartupTimer) {
    const timer = setTimeout(() => {
      runtimeGcStartupTimer = null;
      runShellRuntimeGc('shell_start');
    }, 60_000);
    timer.unref?.();
    runtimeGcStartupTimer = timer;
  }
  if (!runtimeGcInterval) {
    const interval = setInterval(() => runShellRuntimeGc('periodic'), 24 * 60 * 60 * 1000);
    interval.unref?.();
    runtimeGcInterval = interval;
  }
}

function ownRuntimeReused(buildId: string): boolean {
  try {
    const stageRoot = path.dirname(stageServerDir());
    const manifest = resolveStageManifest(stageRoot, process.platform, process.arch);
    const effectiveBuildId = manifest.version ? `desktop@${manifest.version}` : buildId;
    const safeId = effectiveBuildId.replace(/[^A-Za-z0-9._@-]+/g, '_');
    const name = `${safeId}-${process.platform}-${process.arch}-${manifest.buildKey}`;
    return existsSync(path.join(HERMIT_HOME, 'runtime', name, '.hermit-runtime.json'));
  } catch {
    return false;
  }
}

/** Packaged shell: prepare this app's own runtime off the startup attach path. */
function ensureOwnRuntimeForShell(): Promise<RuntimeLayout> {
  if (ownRuntimePromise) return ownRuntimePromise;
  const buildId = `desktop@${app.getVersion()}`;
  const startedAt = Date.now();
  const reused = ownRuntimeReused(buildId);
  const promise = (async () => {
    const stageRoot = path.dirname(stageServerDir());
    try {
      const layout = await ensureRuntimeAsync({
        stageRoot,
        home: HERMIT_HOME,
        buildId,
      });
      logDesktopEvent('server_runtime_prepared', undefined, {
        buildKey: layout.buildKey,
        buildId: layout.buildId,
        appVersion: app.getVersion(),
        ...(layout.builtAt ? { builtAt: layout.builtAt } : {}),
        platform: layout.platform,
        arch: layout.arch,
        launcher: layout.launcher,
        ...(layout.nodeKey ? { nodeKey: layout.nodeKey } : {}),
        ...(layout.nodeVersion ? { nodeVersion: layout.nodeVersion } : {}),
        durationMs: Math.max(0, Date.now() - startedAt),
        reused,
      });
      return layout;
    } catch (error) {
      const code =
        error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : 'runtime_copy_failed';
      logDesktopEvent('server_runtime_prepare_failed', undefined, { reason: code, buildId });
      throw error;
    }
  })();
  ownRuntimePromise = promise;
  promise.catch(() => {
    if (ownRuntimePromise === promise) ownRuntimePromise = null;
  });
  return promise;
}

const server = new LocalServer({
  dev: isDev,
  holdEventLoop: true,
  envPath: loginShellPath(),
  buildId: `desktop@${app.getVersion()}`,
  appVersion: app.getVersion(),
  ensureOwnRuntime: ensureOwnRuntimeForShell,
  recovery: {
    // A restart must never race the quit handshake: once quitting starts,
    // `before-quit` owns the server's lifetime.
    canRestart: () => !quitting,
    onRestarted: () => {
      refreshTray();
      void reloadAfterRecovery();
      void upgradeCoordinator.observeAttached();
      void refreshServiceStatus();
    },
    onGaveUp: (error, attempts) => void reportServerGaveUp(error, attempts),
    // Another shell (or our own API stop) stopped the service explicitly:
    // show the stopped state and wait for an explicit "Start Service".
    onStopped: () => handleServerStopped(),
  },
});

const upgradeCoordinator = new ServerUpgradeCoordinator({
  home: HERMIT_HOME,
  localServer: server,
  getOwnRuntime: ensureOwnRuntimeForShell,
  buildId: `desktop@${app.getVersion()}`,
  appVersion: app.getVersion(),
  enabled: upgradeEnabled,
  isQuitting: () => quitting,
  onUpgraded: () => {
    refreshTray();
    void reloadAfterRecovery();
    void refreshServiceStatus();
  },
  onRolledBack: (info) => {
    refreshTray();
    void reloadAfterRecovery();
    void refreshServiceStatus();
    showSwitchRolledBack(info);
  },
  onRollbackFailed: (info) => {
    refreshTray();
    showSwitchRollbackFailed(info);
  },
  onSwitchSettled: (info) => {
    if (info.outcome === 'upgraded' || info.outcome === 'rolled_back') {
      runShellRuntimeGc('upgrade');
    }
  },
  onStateChanged: () => {
    refreshTray();
    maybeNotifyPendingUpgrade();
  },
});

function primaryLoadedNow(): boolean {
  const win = primaryWindow;
  return !!win && alive(win) && !deferredLoads.has(win.id) && !pageLoadFailed.has(win);
}

function focusPrimaryWindow(): void {
  const win = primaryWindow;
  if (!win || !alive(win)) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}

/** Native toast that never blocks startup or the protocol bridge. */
function showUpgradeNotification(title: string, body: string, onClick?: () => void): boolean {
  if (!Notification.isSupported()) return false;
  try {
    // A native modal alert blocks the main process (and the protocol bridge
    // behind the loaded window) on macOS; use a dismissable toast instead.
    const notice = new Notification({ title, body, silent: true });
    liveNotifications.add(notice);
    notice.once('close', () => liveNotifications.delete(notice));
    notice.once('click', () => {
      liveNotifications.delete(notice);
      onClick?.();
    });
    notice.show();
    return true;
  } catch {
    return false;
  }
}

/**
 * Show the pending-switch notice once the primary window has actually loaded
 * a page, and persist `notified` only after the toast was shown. A login-item
 * window that loads much later still gets its one notice; without native
 * notifications the tray item remains the only surface.
 */
function maybeNotifyPendingUpgrade(): void {
  if (quitting || !primaryLoadedNow()) return;
  const status = upgradeCoordinator.status();
  const pending = status.pending;
  if (!pending || pending.notified || !status.targetMatchesOwn || pending.status === 'paused') return;
  const shown = showUpgradeNotification(
    tr('dialog.upgradePendingTitle'),
    tr('dialog.upgradePendingBody'),
    focusPrimaryWindow,
  );
  if (!shown) return;
  upgradeCoordinator.markPendingNotified();
}

function showSwitchRolledBack(info: { manual: boolean; reason: string; startReason?: string }): void {
  const body = tr('dialog.upgradeRolledBackBody', {
    reason: upgradeFailureText(info.startReason ?? info.reason),
    log: DESKTOP_LOG_FILE,
  });
  if (info.manual) {
    void dialog
      .showMessageBox({
        type: 'warning',
        message: tr('dialog.upgradeRolledBackTitle'),
        detail: body,
        buttons: [tr('dialog.ok')],
      })
      .catch(() => undefined);
    return;
  }
  showUpgradeNotification(tr('dialog.upgradeRolledBackTitle'), body, focusPrimaryWindow);
}

function showSwitchRollbackFailed(info: { manual: boolean; reason: string; startReason?: string }): void {
  const detail = `${tr('dialog.upgradeRollbackFailedBody', {
    reason: upgradeFailureText(info.startReason ?? info.reason),
    rollbackReason: upgradeFailureText(info.reason),
  })}\n\n${tr('dialog.upgradeRollbackFailedDetail', { log: DESKTOP_LOG_FILE })}`;
  const options: Electron.MessageBoxOptions = {
    type: 'error',
    message: tr('dialog.upgradeRollbackFailedTitle'),
    detail,
    buttons: [tr('dialog.startService'), tr('dialog.quit')],
    defaultId: 0,
    cancelId: 1,
  };
  // A window-less native alert blocks the main event loop on macOS; attach the
  // error sheet to the primary window when possible so the tray and protocol
  // bridge stay responsive while the user decides.
  const win = primaryWindow && alive(primaryWindow) ? primaryWindow : null;
  const shown = win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
  void shown
    .then(({ response }) => {
      if (response === 0) void startLocalService();
      else app.quit();
    })
    .catch(() => undefined);
}

function switchingInProgress(): boolean {
  return manualSwitchInFlight || upgradeCoordinator.status().switching;
}

/* -------------------------------- window --------------------------------- */

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
}

function stateFile(): string {
  return path.join(app.getPath('userData'), 'window.json');
}

function startupCacheFile(): string {
  return path.join(app.getPath('userData'), 'startup-cache.json');
}

function loadWindowState(): WindowState {
  try {
    const value = JSON.parse(readFileSync(stateFile(), 'utf8')) as WindowState;
    if (typeof value.width === 'number' && typeof value.height === 'number') return value;
  } catch {
    /* first run */
  }
  return { width: 1280, height: 840 };
}

function alive(win: BrowserWindow | null | undefined): win is BrowserWindow {
  return Boolean(win && !win.isDestroyed());
}

function windowList(): BrowserWindow[] {
  return [...windows].filter(alive);
}

/** The focused Hermit window, then the most recent one, then the primary. */
function focusedWindow(): BrowserWindow | null {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && windows.has(focused) && !focused.isDestroyed()) return focused;
  if (alive(lastFocusedWindow)) return lastFocusedWindow;
  if (alive(primaryWindow)) return primaryWindow;
  return windowList()[0] ?? null;
}

/**
 * The window actually in front of the user, or null when the app is in the
 * background. Notification decisions need this, not `focusedWindow()`: its
 * fallback keeps a hidden app looking focused, which would silence the chime,
 * the toast and the Dock bounce for the rest of the process lifetime.
 */
function frontWindow(): BrowserWindow | null {
  const focused = BrowserWindow.getFocusedWindow();
  return focused && windows.has(focused) && !focused.isDestroyed() ? focused : null;
}

/**
 * The conversation a window shows. `pushSessionPath` updates the URL
 * synchronously on every switch, so it is fresher than an IPC report; the
 * report covers a draft that was just promoted and has no path yet.
 */
function sessionIdFromWindow(win: BrowserWindow): string | null {
  const fromUrl = sessionIdFromUrl(win.webContents.getURL());
  if (fromUrl) return fromUrl;
  return windowSessions.get(win.id) ?? null;
}

function windowShowingSession(sessionId: string): BrowserWindow | null {
  const focused = focusedWindow();
  if (focused && sessionIdFromWindow(focused) === sessionId) return focused;
  for (const win of windows) {
    if (alive(win) && sessionIdFromWindow(win) === sessionId) return win;
  }
  return null;
}

function saveWindowState(win: BrowserWindow | null = primaryWindow): void {
  if (!alive(win)) return;
  const bounds = win.getBounds();
  try {
    writeFileSync(stateFile(), JSON.stringify(bounds));
  } catch {
    /* window state is a convenience */
  }
}

/** The saved geometry, kept inside the work area of the display it was on. */
function primaryBounds(): Rect {
  const state = loadWindowState();
  const placed = typeof state.x === 'number' && typeof state.y === 'number';
  const display = placed
    ? screen.getDisplayMatching({
        x: state.x!,
        y: state.y!,
        width: state.width,
        height: state.height,
      })
    : screen.getPrimaryDisplay();
  const area = display.workArea;
  const x = placed ? state.x! : area.x + Math.round((area.width - state.width) / 2);
  const y = placed ? state.y! : area.y + Math.round((area.height - state.height) / 2);
  return clampBounds({ x, y, width: state.width, height: state.height }, area);
}

/**
 * Show a window, creating the primary one if every window was destroyed.
 * Called from the tray, `second-instance` and macOS `activate`; before the
 * server is ready it only records the intent, because a window without a token
 * would land on the token gate.
 */
function showWindow(): void {
  if (!serverReady) {
    pendingShow = true;
    if (alive(primaryWindow) && deferredLoads.has(primaryWindow.id)) {
      deferredLoads.requestShow(primaryWindow.id);
      hiddenWindows.delete(primaryWindow.id);
    }
    return;
  }
  const target = focusedWindow() ?? (alive(primaryWindow) ? primaryWindow : null);
  if (target) {
    if (target.isMinimized()) target.restore();
    if (deferredLoads.has(target.id)) {
      deferredLoads.requestShow(target.id);
      hiddenWindows.delete(target.id);
      void loadDeferredWindow(target, { show: true, reason: 'show' }).then(() => {
        if (alive(target)) target.focus();
      });
      return;
    }
    target.show();
    target.focus();
    return;
  }
  void createWindow({ primary: true, show: true });
}

function allowedNavigation(url: string): boolean {
  if (isDev && DEV_URL && url.startsWith(DEV_URL)) return true;
  return url.startsWith(`${APP_ORIGIN}/`) || url === APP_ORIGIN;
}

interface CreateWindowOptions {
  sessionId?: string | null;
  /** A new window with no conversation should not inherit the last session. */
  fresh?: boolean;
  /**
   * A window the user opened on purpose starts on the conversation alone:
   * the renderer collapses the sidebar, workbench and terminal for it.
   */
  focused?: boolean;
  primary?: boolean;
  show?: boolean;
  /** Created while the server is still starting; the real URL loads later. */
  deferLoad?: boolean;
}

async function createWindow(options: CreateWindowOptions = {}): Promise<BrowserWindow> {
  const primary = options.primary === true;
  const source = focusedWindow() ?? (alive(primaryWindow) ? primaryWindow : null);
  const sourceBounds = source?.getBounds() ?? null;
  const display = sourceBounds ? screen.getDisplayMatching(sourceBounds) : screen.getPrimaryDisplay();
  const bounds = primary ? primaryBounds() : cascadeBounds(sourceBounds, display.workArea, windows.size);

  const win = new BrowserWindow({
    ...bounds,
    show: false,
    title: 'Hermit',
    // The compact desktop shell starts collapsing at the minimum width (see
    // App.tsx and layout.css). The touch/phone layout at 860px only applies to
    // coarse pointers, so a narrow desktop window never becomes a phone.
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    backgroundColor: '#ffffff',
    // No native title bar: the web header is the drag region. macOS draws its
    // traffic lights over the sidebar's top-left corner; Windows uses the
    // native caption buttons at the top-right, and the renderer reserves their
    // width in whichever pane touches that edge. `y` is tuned so the lights
    // sit on the same centre line as the bar's own controls (measured: the
    // light's centre lands at y + 7.75, the bar's centre is 22).
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 14 } }
      : process.platform === 'win32'
        ? {
            titleBarStyle: 'hidden' as const,
            titleBarOverlay: { color: '#ffffff', symbolColor: '#0d0d0d', height: 44 },
          }
        : {}),
    // The app menu stays reachable with Alt, but it no longer occupies a row
    // above the web header on Windows and Linux.
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The only native surface the page gets: notifications, badge, menu
      // commands and window entry points. Everything else stays in the server.
      preload: path.join(__dirname, 'preload.js'),
      // Main marks the primary window so the renderer can keep automatic
      // dialogs (update install, release notes) out of secondary views, and
      // hands local-UI windows their server origin (never in Vite dev).
      additionalArguments: preloadArgumentsFor({ primary, serving: servingMode, appOrigin: APP_ORIGIN }),
      // `devTools: false` also blocks the DevTools API, not just the menu.
      devTools: allowDevTools,
    },
  });

  windows.add(win);
  if (primary) primaryWindow = win;
  attachWindowEvents(win, primary);

  // Register before load: `ready-to-show` can fire as soon as the page paints.
  if (options.show) {
    win.once('ready-to-show', () => {
      logShell('window_ready_to_show', win, {
        sinceStartMs: Date.now() - shellStartedAt,
        skeleton: deferredLoads.has(win.id),
      });
      // The user may close the window while the skeleton is still showing;
      // the real page finishing later must not pop it back up.
      if (!win.isDestroyed() && !hiddenWindows.has(win.id)) win.show();
    });
  }

  const loadPlan = windowLoadOnCreate({ serverReady, showOnStart: options.show === true });
  logShell('window_created', win, {
    sinceStartMs: Date.now() - shellStartedAt,
    loadPlan,
    show: options.show === true,
  });
  if (options.deferLoad || loadPlan !== 'load') {
    deferredLoads.add(win.id, {
      sessionId: options.sessionId ?? null,
      fresh: options.fresh === true,
      focused: options.focused === true,
      createdVisible: options.show === true,
    });
    // A visible first window paints a cached skeleton at once; a hidden one
    // (login item) stays unloaded until the user first shows it.
    if (options.show && loadPlan === 'skeleton') {
      try {
        await win.loadURL(skeletonDataUrl(startupCache));
        logShell('skeleton_loaded', win, { sinceStartMs: Date.now() - shellStartedAt });
      } catch (error) {
        console.warn('[hermit] 启动骨架加载失败', error);
      }
    }
    return win;
  }

  try {
    await loadWindow(win, await windowUrl(options.sessionId ?? null, options.fresh === true, options.focused === true));
    logShell('window_loaded', win, {
      sinceStartMs: Date.now() - shellStartedAt,
      deferred: false,
      ...(serverReadyAt === null ? {} : { serverReadyMs: serverReadyAt - shellStartedAt }),
    });
    if (primary) maybeNotifyPendingUpgrade();
  } catch (error) {
    // Keep the tray alive: the supervisor can still bring the page back.
    pageLoadFailed.add(win);
    console.warn('[hermit] 初始页面加载失败', error);
  }
  return win;
}

function attachWindowEvents(win: BrowserWindow, primary: boolean): void {
  // Editable fields get the native text menu; a text selection elsewhere gets
  // the one action the page cannot draw itself: Copy. Right-clicking anything
  // else stays with the renderer's own menus, so no browser-style entries
  // (Back, Reload, Inspect) appear.
  win.webContents.on('context-menu', (_event, params) => {
    if (params.isEditable) {
      const flags = params.editFlags;
      Menu.buildFromTemplate([
        { role: 'undo', label: tr('menu.edit.undo'), enabled: flags.canUndo },
        { role: 'redo', label: tr('menu.edit.redo'), enabled: flags.canRedo },
        { type: 'separator' },
        { role: 'cut', label: tr('menu.edit.cut'), enabled: flags.canCut },
        { role: 'copy', label: tr('menu.edit.copy'), enabled: flags.canCopy },
        { role: 'paste', label: tr('menu.edit.paste'), enabled: flags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', label: tr('menu.edit.selectAll'), enabled: flags.canSelectAll },
      ]).popup({ window: win });
      return;
    }
    if (!params.selectionText.trim()) return;
    Menu.buildFromTemplate([{ role: 'copy', label: tr('menu.edit.copy') }]).popup({ window: win });
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (allowedNavigation(url)) return;
    event.preventDefault();
    if (url.startsWith('http://') || url.startsWith('https://')) void shell.openExternal(url);
  });

  // Closing the primary keeps Hermit running in the tray, phone access
  // included. A secondary window is a view and closes for real.
  win.on('close', (event) => {
    if (!primary) return;
    saveWindowState(win);
    if (quitting) return;
    event.preventDefault();
    hiddenWindows.add(win.id);
    deferredLoads.markHiddenByUser(win.id);
    win.hide();
  });

  win.on('hide', () => {
    hiddenWindows.add(win.id);
    deferredLoads.markHiddenByUser(win.id);
  });

  win.on('show', () => {
    hiddenWindows.delete(win.id);
    deferredLoads.markShown(win.id);
    notifyWindowResume(win, 'window-show');
  });

  win.on('restore', () => {
    notifyWindowResume(win, 'window-restore');
  });

  win.on('focus', () => {
    lastFocusedWindow = win;
    win.flashFrame(false);
    notifyWindowResume(win, 'window-focus');
  });

  win.on('closed', () => {
    windows.delete(win);
    keepaliveWindows.delete(win.id);
    syncKeepaliveTimer();
    if (primaryWindow === win) primaryWindow = null;
    if (lastFocusedWindow === win) lastFocusedWindow = null;
    windowSessions.delete(win.id);
    windowViews.delete(win.id);
    readyWindows.delete(win.id);
    pendingMessages.delete(win.id);
    pageLoadFailed.delete(win);
    windowTargets.delete(win.id);
    crashGuards.delete(win.id);
    crashDialogs.delete(win.id);
    unresponsiveDialogs.delete(win.id);
    rendererMemory.delete(win.id);
    memoryLoggedAt.delete(win.id);
    memoryPeriodicAt.delete(win.id);
    heapReadPending.delete(win.id);
    deferredLoads.remove(win.id);
    hiddenWindows.delete(win.id);
    pendingWindowCommands.delete(win.id);
    const retryTimer = deferredRetryTimers.get(win.id);
    if (retryTimer) {
      clearTimeout(retryTimer);
      deferredRetryTimers.delete(win.id);
    }
  });

  // A load that fails while the server is down leaves a blank window. The
  // supervisor reloads it once the server is back; a page that did load is
  // left alone, because its socket reconnects and keeps the user's draft.
  win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    // -3 is ERR_ABORTED: a superseded navigation, not a failure.
    if (!isMainFrame || code === -3) return;
    pageLoadFailed.add(win);
    const safeUrl = loggedUrl(url);
    logShell('ui_load_failed', win, { code, description, url: safeUrl });
    console.warn(`[hermit] 页面加载失败 ${code} ${description} ${safeUrl}`);
  });

  const rememberTarget = (_event: Electron.Event, url: string): void => {
    // The startup skeleton is a data URL; recovery must never reload it.
    if (!url.startsWith('data:')) windowTargets.set(win.id, url);
  };
  win.webContents.on('did-navigate', rememberTarget);
  win.webContents.on('did-navigate-in-page', rememberTarget);

  // A reload installs a new renderer, so the old readiness claim is stale:
  // menu commands sent in the gap would reach a page with no listener.
  // `did-start-loading` fires for same-document navigations too (every session
  // switch is a pushState), which would drop readiness for good because the
  // page never remounts to call ready() again.
  win.webContents.on('did-start-navigation', (details) => {
    if (!replacesDocument(details)) return;
    readyWindows.delete(win.id);
    keepaliveWindows.delete(win.id);
    syncKeepaliveTimer();
  });
  // A dead renderer leaves a blank window. The page keeps no state the shell
  // owns, so the recovery is another load with a fresh token; the guard keeps
  // a page that dies on every load from turning into a reload loop.
  win.webContents.on('render-process-gone', (_event, details) => {
    readyWindows.delete(win.id);
    keepaliveWindows.delete(win.id);
    syncKeepaliveTimer();
    void recoverCrashedRenderer(win, details.reason, details.exitCode);
  });

  // A hung page still holds the window. Waiting sometimes recovers; otherwise
  // the hung renderer is replaced and the crash path above loads a fresh page.
  win.webContents.on('unresponsive', () => {
    logShell('renderer_unresponsive', win, memoryFields(win));
    void askAboutUnresponsive(win);
  });
  win.webContents.on('responsive', () => {
    logShell('renderer_responsive', win);
  });
}

type DeferredLoadReason = 'server-ready' | 'show' | 'command' | 'settings' | 'retry' | 'recovery';

/**
 * Load the real page for a window created before the server was ready.
 *
 * Never runs against a server that is not listening: a load against a dead
 * URL leaves an error page that the server-ready pass would not revisit. On
 * failure the pending record is restored and a bounded retry is scheduled.
 */
async function loadDeferredWindow(
  win: BrowserWindow,
  options: { show: boolean; reason: DeferredLoadReason },
): Promise<boolean> {
  if (!alive(win)) return false;
  if (!serverReady) {
    if (options.show) {
      deferredLoads.requestShow(win.id);
      hiddenWindows.delete(win.id);
    }
    return false;
  }
  if (!deferredLoads.has(win.id)) {
    if (options.show) {
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) {
        win.show();
        win.focus();
      }
    }
    return true;
  }
  const plan = deferredLoads.begin(win.id, { show: options.show });
  if (!plan) {
    // Another load is already in flight; an explicit show just brings the
    // window (skeleton or blank) in front while it finishes.
    if (options.show && alive(win)) {
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      win.focus();
    }
    return false;
  }
  let loaded = false;
  try {
    loaded = await loadWindow(win, await windowUrl(plan.sessionId, plan.fresh, plan.focused));
  } catch (error) {
    // Keep the tray alive: the supervisor can still bring the page back.
    pageLoadFailed.add(win);
    console.warn('[hermit] 初始页面加载失败', error);
  }
  logShell('window_loaded', win, {
    sinceStartMs: Date.now() - shellStartedAt,
    deferred: true,
    loaded,
    shown: plan.show,
    reason: options.reason,
    ...(serverReadyAt === null ? {} : { serverReadyMs: serverReadyAt - shellStartedAt }),
  });
  if (!loaded) {
    const retry = deferredLoads.fail(win.id);
    logShell('window_load_retry', win, {
      reason: options.reason,
      attempts: retry.attempts,
      retryMs: retry.retryDelayMs ?? -1,
    });
    if (retry.retryDelayMs !== null) scheduleDeferredRetry(win, retry.retryDelayMs);
    return false;
  }
  deferredLoads.complete(win.id);
  const retryTimer = deferredRetryTimers.get(win.id);
  if (retryTimer) {
    clearTimeout(retryTimer);
    deferredRetryTimers.delete(win.id);
  }
  if (plan.show && alive(win) && !win.isVisible() && !hiddenWindows.has(win.id)) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  flushWindowCommands(win);
  if (win === primaryWindow && pendingConnectionSettings) {
    pendingConnectionSettings = false;
    await openConnectionSettingsFor(win);
  }
  if (win === primaryWindow) maybeNotifyPendingUpgrade();
  return true;
}

/**
 * Drive a pending window again after the server came back. A window that
 * never tried its real load, or one the user hid, stays pending; a window
 * whose load failed gets a fresh retry budget even if its bounded retries
 * already ran out while the server was down, so it does not stay on the error
 * page forever.
 */
async function recoverDeferredWindow(win: BrowserWindow): Promise<boolean> {
  const plan = deferredLoads.planRecovery(win.id, { loadFailed: pageLoadFailed.has(win) });
  if (!plan) return false;
  const retryTimer = deferredRetryTimers.get(win.id);
  if (retryTimer) {
    clearTimeout(retryTimer);
    deferredRetryTimers.delete(win.id);
  }
  return loadDeferredWindow(win, { show: plan.show, reason: 'recovery' });
}

function scheduleDeferredRetry(win: BrowserWindow, delayMs: number): void {
  const existing = deferredRetryTimers.get(win.id);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    deferredRetryTimers.delete(win.id);
    if (!alive(win) || !serverReady || !deferredLoads.has(win.id)) return;
    const entry = deferredLoads.get(win.id);
    void loadDeferredWindow(win, { show: entry?.showRequested === true, reason: 'retry' });
  }, delayMs);
  deferredRetryTimers.set(win.id, timer);
}

function queueWindowCommand(win: BrowserWindow, command: DesktopCommand): void {
  const queue = pendingWindowCommands.get(win.id) ?? [];
  if (queue.length >= 20) queue.shift();
  queue.push(command);
  pendingWindowCommands.set(win.id, queue);
}

function flushWindowCommands(win: BrowserWindow): void {
  const queue = pendingWindowCommands.get(win.id);
  if (!queue || queue.length === 0) return;
  pendingWindowCommands.delete(win.id);
  for (const command of queue) sendWhenReady(win, 'hermit:command', command);
}

/**
 * Load a URL and record whether the page actually rendered. `did-finish-load`
 * fires for error pages too, so the promise is the only success signal.
 */
async function loadWindow(win: BrowserWindow, url: string): Promise<boolean> {
  if (!alive(win)) return false;
  pageLoadFailed.add(win);
  windowTargets.set(win.id, url);
  try {
    await win.loadURL(url);
    pageLoadFailed.delete(win);
    return true;
  } catch (error) {
    console.warn(`[hermit] 页面加载失败 ${url}`, error);
    return false;
  }
}

/** A URL with a fresh token, keeping the path and every non-token parameter. */
async function freshUrl(raw: string): Promise<string> {
  let target: URL | null = null;
  try {
    target = new URL(raw);
  } catch {
    target = null;
  }
  const base = isDev ? await devUrl() : await appUrl();
  if (!target || !target.pathname || target.pathname === 'blank') return base;
  const url = new URL(base);
  url.pathname = target.pathname;
  url.hash = target.hash;
  const params = new URLSearchParams(target.search);
  params.delete('token');
  for (const [key, value] of params) url.searchParams.set(key, value);
  return url.toString();
}

/** A recovery load wants a fresh token; the last URL still beats nothing. */
async function recoveryUrl(raw: string): Promise<string> {
  try {
    return await freshUrl(raw);
  } catch (error) {
    // The server may be down. `loadWindow` marks the window for the restart
    // recovery, which loads it again once a fresh token exists.
    console.warn('[hermit] 刷新页面地址失败', error);
    return raw;
  }
}

function crashGuardFor(id: number): CrashLoopGuard {
  let guard = crashGuards.get(id);
  if (!guard) {
    guard = new CrashLoopGuard();
    crashGuards.set(id, guard);
  }
  return guard;
}

/**
 * Load the page again after its renderer died. Two reloads a minute come
 * without asking; past that the window waits for the user, because a page
 * that dies on every load is a bug, not a transient crash.
 */
async function recoverCrashedRenderer(win: BrowserWindow, reason: string, exitCode: number): Promise<void> {
  if (!alive(win)) return;
  const target = windowTargets.get(win.id) ?? win.webContents.getURL();
  if (quitting || !shouldReloadAfterCrash(reason)) return;
  logShell('renderer_gone', win, { reason, exitCode, url: loggedUrl(target), ...memoryFields(win) });
  // A window still waiting for the server reloads through the normal startup
  // path once the server is ready; reloading the skeleton URL would be wrong.
  if (deferredLoads.has(win.id)) return;

  const guard = crashGuardFor(win.id);
  if (guard.record(Date.now())) {
    await loadWindow(win, await recoveryUrl(target));
    return;
  }
  if (crashDialogs.has(win.id)) return;
  crashDialogs.add(win.id);
  const primary = win === primaryWindow;
  try {
    const { response } = await dialog.showMessageBox(win, {
      type: 'error',
      message: tr('dialog.rendererCrashed'),
      detail: tr('dialog.rendererCrashedDetail', { reason, exitCode, log: DESKTOP_LOG_FILE }),
      // Closing the primary only hides it to the tray, so the dialog cannot
      // offer a close that would bring the same blank frame back later.
      buttons: primary ? [tr('dialog.reload')] : [tr('dialog.reload'), tr('dialog.closeWindow')],
      defaultId: 0,
      cancelId: primary ? 0 : 1,
    });
    if (!alive(win)) return;
    if (response !== 0) {
      win.close();
      return;
    }
    guard.reset();
    await loadWindow(win, await recoveryUrl(target));
  } catch (error) {
    console.warn('[hermit] 崩溃恢复对话框失败', error);
  } finally {
    crashDialogs.delete(win.id);
  }
}

/** A hung renderer cannot run a reload, so replacing it is the reload. */
async function askAboutUnresponsive(win: BrowserWindow): Promise<void> {
  if (unresponsiveDialogs.has(win.id)) return;
  unresponsiveDialogs.add(win.id);
  try {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      message: tr('dialog.unresponsive'),
      detail: tr('dialog.unresponsiveDetail'),
      buttons: [tr('dialog.wait'), tr('dialog.reload')],
      defaultId: 0,
      cancelId: 0,
    });
    if (!alive(win) || response !== 1) return;
    // The crash path above then installs a fresh page with a fresh token.
    crashGuardFor(win.id).reset();
    win.webContents.forcefullyCrashRenderer();
  } catch (error) {
    console.warn('[hermit] 无响应对话框失败', error);
  } finally {
    unresponsiveDialogs.delete(win.id);
  }
}

/**
 * One structured JSONL event per native-shell event in `logs/desktop.log`.
 * macOS writes its own crash report, but nothing there says which window and
 * URL were lost. The writer is installed by `initDesktopLog()` after the
 * single-instance lock is held.
 */
function logShell(event: string, win: BrowserWindow, fields: Record<string, string | number | boolean> = {}): void {
  logDesktopEvent(event, win.id, fields);
}

/** The last sample per window, kept so a crash can say how large the page was. */
interface RendererMemorySample {
  workingSetKb: number;
  heapMb?: number;
  at: number;
}

const rendererMemory = new Map<number, RendererMemorySample>();
/** Last `renderer-memory` line per window; the cooldown between them. */
const memoryLoggedAt = new Map<number, number>();
/** Last soak-periodic sample per window (`HERMIT_MEMORY_SOAK=1`). */
const memoryPeriodicAt = new Map<number, number>();

/** Sample cadence; the soak runner may shorten it for short verification runs. */
function memorySampleIntervalMs(): number {
  const raw = Number(process.env.HERMIT_MEMORY_SAMPLE_INTERVAL_MS);
  if (Number.isFinite(raw) && raw >= 1_000) return Math.round(raw);
  return MEMORY_SAMPLE_INTERVAL_MS;
}
/** Windows that already wrote the opt-in heap snapshot. */
const heapSnapshotted = new Set<number>();

/** The last sample as log fields, empty until the first sample lands. */
function memoryFields(win: BrowserWindow): Record<string, number> {
  const sample = rendererMemory.get(win.id);
  if (!sample) return {};
  return {
    workingSetMb: Math.round(sample.workingSetKb / 1024),
    ...(sample.heapMb !== undefined ? { heapMb: sample.heapMb } : {}),
    sampledSecAgo: Math.round((Date.now() - sample.at) / 1000),
  };
}

/**
 * Sample every live renderer once a minute. A line is only written when the
 * window is in the trouble zone (and at most every ten minutes), so a healthy
 * app leaves no trace; every sample is kept for the crash line. This watches,
 * it never kills or reloads — the crash guard owns recovery.
 *
 * `HERMIT_HEAP_SNAPSHOT=1` writes one `.heapsnapshot` per window on the first
 * line, so the retaining graph can be read offline.
 */
async function sampleRendererMemory(): Promise<void> {
  const metrics = app.getAppMetrics();
  // A page that stopped answering must not delay the other windows' samples.
  await Promise.all([...windows].map((win) => sampleWindowMemory(win, metrics)));
}

/** Window ids whose heap read has not settled; a hung page keeps its one read. */
const heapReadPending = new Set<number>();

/**
 * The page's JS heap in MiB. A hung renderer never answers `executeJavaScript`,
 * so the read is raced against a deadline and a window whose earlier read is
 * still pending is skipped: one stuck page leaves one pending call behind, not
 * one per minute.
 */
async function rendererHeapMb(win: BrowserWindow): Promise<number | undefined> {
  if (heapReadPending.has(win.id)) return undefined;
  heapReadPending.add(win.id);
  try {
    const read = win.webContents
      .executeJavaScript('globalThis.performance?.memory?.usedJSHeapSize ?? 0', true)
      .finally(() => heapReadPending.delete(win.id));
    const used = await settleWithin(read as Promise<unknown>, MEMORY_EXEC_TIMEOUT_MS);
    return typeof used === 'number' && used > 0 ? Math.round(used / (1024 * 1024)) : undefined;
  } catch {
    // A destroyed webContents throws before there is a promise to settle.
    heapReadPending.delete(win.id);
    return undefined;
  }
}

async function sampleWindowMemory(win: BrowserWindow, metrics: ReturnType<typeof app.getAppMetrics>): Promise<void> {
  if (!alive(win) || win.webContents.isDestroyed()) return;
  try {
    const pid = win.webContents.getOSProcessId();
    if (pid <= 0) return;
    const metric = metrics.find((entry) => entry.pid === pid);
    if (!metric) return;
    const at = Date.now();
    const heapMb = await rendererHeapMb(win);
    const workingSetKb = metric.memory.workingSetSize;
    rendererMemory.set(win.id, { workingSetKb, ...(heapMb !== undefined ? { heapMb } : {}), at });
    // Trouble-zone lines keep the 10-minute cooldown. A soak run
    // (`HERMIT_MEMORY_SOAK=1`) also writes one periodic line per sample so
    // the memory gate has a real series to check for drift; those lines are
    // marked `periodic=true` and do not count toward the cooldown.
    const troubleDue = memoryLogDue(workingSetKb, at, memoryLoggedAt.get(win.id) ?? null);
    const lastPeriodic = memoryPeriodicAt.get(win.id) ?? null;
    const periodicDue =
      process.env.HERMIT_MEMORY_SOAK === '1' &&
      (lastPeriodic === null || at - lastPeriodic >= memorySampleIntervalMs());
    if (!troubleDue && !periodicDue) return;
    if (troubleDue) memoryLoggedAt.set(win.id, at);
    if (periodicDue) memoryPeriodicAt.set(win.id, at);
    const periodic = !troubleDue;
    logShell('renderer_memory', win, {
      // The renderer's own pid: the memory figure belongs to that process.
      pid,
      workingSetMb: Math.round(workingSetKb / 1024),
      peakWorkingSetMb: Math.round(metric.memory.peakWorkingSetSize / 1024),
      ...(heapMb !== undefined ? { heapMb } : {}),
      ...(periodic ? { periodic: true } : {}),
    });
    // A heap read that timed out means the page is hung; the snapshot would
    // wait on the same renderer and hold the pass open. Skip it and try on the
    // next healthy sample.
    if (process.env.HERMIT_HEAP_SNAPSHOT === '1' && heapMb !== undefined && !heapSnapshotted.has(win.id)) {
      heapSnapshotted.add(win.id);
      await writeHeapSnapshot(win);
    }
  } catch {
    /* the window may be closing; the next pass skips it */
  }
}

async function writeHeapSnapshot(win: BrowserWindow): Promise<void> {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `heap-window${win.id}-${Date.now()}.heapsnapshot`);
    await win.webContents.takeHeapSnapshot(file);
    logShell('renderer_heap_snapshot', win, { file });
  } catch (error) {
    console.warn('[hermit] 堆快照写入失败', error);
  }
}

async function windowUrl(sessionId: string | null, fresh: boolean, focused = false): Promise<string> {
  const base = isDev ? await devUrl() : await appUrl();
  const url = new URL(base);
  if (sessionId) {
    url.pathname = `/session/${encodeURIComponent(sessionId)}`;
  } else if (fresh) {
    // Tell the renderer not to restore the shared "last session" default.
    url.searchParams.set('new', '1');
  }
  // The renderer starts with every panel collapsed and does not store that as
  // anyone's default, so the source window keeps its own layout.
  if (focused) url.searchParams.set('focus', '1');
  return url.toString();
}

/** Reload only windows whose page never rendered; a live page reconnects. */
async function reloadAfterRecovery(): Promise<void> {
  for (const win of [...pageLoadFailed]) {
    if (!alive(win)) {
      pageLoadFailed.delete(win);
      continue;
    }
    // A window still waiting for its first real load, or one the user hid,
    // stays pending. A deferred window whose load failed (even after its
    // retries ran out) is driven again now that the server is back.
    if (deferredLoads.has(win.id)) {
      await recoverDeferredWindow(win);
      continue;
    }
    const target = windowTargets.get(win.id) ?? win.webContents.getURL();
    await loadWindow(win, await freshUrl(target));
  }
}

function reportServerGaveUp(error: Error, attempts: number): void {
  void dialog
    .showMessageBox({
      type: 'error',
      message: tr('dialog.serverStopped'),
      detail: tr('dialog.serverRestartFailed', {
        attempts,
        error: error.message,
        log: LOG_FILE,
      }),
      buttons: [tr('dialog.ok')],
    })
    .catch(() => undefined);
}

/* -------------------------------- quit ----------------------------------- */

/**
 * Health of the `pnpm dev` server, reached through Vite's proxy. The shell does
 * not own that process, so `server.health()` refuses to answer for it.
 */
async function externalHealth(): Promise<ServerHealth | null> {
  for (const file of [path.join(DEV_HOME, 'token'), TOKEN_FILE]) {
    let token = '';
    try {
      token = readFileSync(file, 'utf8').trim();
    } catch {
      continue;
    }
    if (!token) continue;
    try {
      const response = await fetch(new URL('/api/health', DEV_URL), {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(800),
      });
      if (!response.ok) continue;
      const body = (await response.json()) as Record<string, unknown>;
      if (body.app !== 'hermit') continue;
      return {
        activeRuns: typeof body.activeRuns === 'number' ? body.activeRuns : 0,
        activeTasks: typeof body.activeTasks === 'number' ? body.activeTasks : 0,
        activeTerminals: typeof body.activeTerminals === 'number' ? body.activeTerminals : 0,
      };
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/**
 * The last dev-server reading. A confirm dialog has to decide synchronously
 * inside `before-quit`, so a timer keeps this fresh instead of the quit path
 * waiting on the network.
 */
let devBusy: ServerHealth = { activeRuns: 0, activeTasks: 0, activeTerminals: 0 };

async function refreshDevBusy(): Promise<void> {
  const health = await externalHealth();
  if (health) devBusy = health;
}

/** The supervised dev shell's quit question, answered from the cached reading. */
function confirmDevQuit(): boolean {
  if (!devQuitPromptNeeded({ supervised: DEV_SUPERVISED, counts: devBusy })) return true;
  const choice = dialog.showMessageBoxSync({
    type: 'warning',
    buttons: [tr('dialog.cancel'), tr('dialog.quit')],
    defaultId: 0,
    cancelId: 0,
    message: tr('dialog.devQuitTitle'),
    detail: devQuitConfirmDetail(devBusy),
  });
  return choice === 1;
}

/** Explicit restart asks before stopping: only this path interrupts tasks. */
async function confirmStopIfBusy(): Promise<boolean> {
  if (server.external) return true;
  let health: ServerHealth | null = null;
  try {
    health = await server.health();
  } catch {
    return true;
  }
  if (!health) return true;
  if (!hasActiveWork(health)) return true;

  const { response } = await dialog.showMessageBox({
    type: 'warning',
    buttons: [tr('dialog.cancel'), tr('dialog.restartService')],
    defaultId: 0,
    cancelId: 0,
    message: tr('dialog.busyTitle'),
    detail: restartConfirmDetail(health),
  });
  return response === 1;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function reloadAllWindows(): Promise<void> {
  // Every window gets a fresh token and keeps its own path; a reload that
  // went through `appUrl()` would reset a secondary window to `/`.
  for (const win of windowList()) {
    if (deferredLoads.has(win.id)) {
      await recoverDeferredWindow(win);
      continue;
    }
    const target = windowTargets.get(win.id) ?? win.webContents.getURL();
    await loadWindow(win, await freshUrl(target));
  }
}

async function startLocalService(): Promise<boolean> {
  if (server.external) {
    await dialog.showMessageBox({
      type: 'info',
      message: tr('dialog.devManaged'),
      detail: tr('dialog.devManagedDetail'),
    });
    return false;
  }
  if (startingService || stoppingService || switchingInProgress()) return false;
  startingService = true;
  try {
    await server.start();
    await upgradeCoordinator.observeAttached();
    await reloadAllWindows();
    void refreshServiceStatus();
    return true;
  } catch (error) {
    await dialog.showMessageBox({
      type: 'error',
      message: tr('dialog.restartFailed'),
      detail: `${errorMessage(error)}\n\n${tr('dialog.startFailedHint', { log: DESKTOP_LOG_FILE })}`,
    });
    return false;
  } finally {
    startingService = false;
    refreshTray();
  }
}

function handleServerStopped(): void {
  if (quitting || serviceDialogOpen) return;
  serviceDialogOpen = true;
  refreshTray();
  void dialog
    .showMessageBox({
      type: 'info',
      message: tr('dialog.serviceStopped'),
      detail: tr('dialog.serviceStoppedDetail'),
      buttons: [tr('dialog.startService'), tr('dialog.quit')],
      defaultId: 0,
      cancelId: 1,
    })
    .then(async ({ response }) => {
      if (stoppedDialogChoice(response) === 'start') {
        await startLocalService();
      } else {
        app.quit();
      }
    })
    .catch(() => undefined)
    .finally(() => {
      serviceDialogOpen = false;
    });
}

function stopFailureDetail(result: { reason?: string }): string {
  return tr('dialog.stopServiceFailedDetail', {
    error: stopFailureText(result.reason),
    log: DESKTOP_LOG_FILE,
  });
}

/**
 * Explicit tray stop. The user's click is the only place the packaged shell
 * signals the server to stop: ask when tasks are running, then let the
 * server's own API drain it and exit the shell afterwards.
 */
async function stopLocalService(): Promise<void> {
  if (server.external) {
    await dialog.showMessageBox({
      type: 'info',
      message: tr('dialog.devManaged'),
      detail: tr('dialog.devManagedDetail'),
    });
    return;
  }
  if (stoppingService || startingService || switchingInProgress()) return;
  if (server.stopped) {
    handleServerStopped();
    return;
  }
  stoppingService = true;
  refreshTray();
  try {
    let result = await server.stop({ confirm: false });
    if (!result.ok && result.reason === 'busy') {
      const hasCounts =
        result.activeRuns !== undefined || result.activeTasks !== undefined || result.activeTerminals !== undefined;
      const counts = hasCounts ? normalizeCounts(result) : null;
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        buttons: [tr('dialog.cancel'), tr('dialog.stopService')],
        defaultId: 0,
        cancelId: 0,
        message: tr('dialog.stopServiceTitle'),
        detail: stopConfirmDetail(counts),
      });
      if (response !== 1) return;
      result = await server.stop({ confirm: true });
    }
    if (!result.ok) {
      if (result.reason === 'external') return;
      await dialog.showMessageBox({
        type: 'error',
        message: tr('dialog.stopServiceFailed'),
        detail: stopFailureDetail(result),
      });
      return;
    }
    quitting = true;
    upgradeCoordinator.dispose();
    server.detach('stop-service');
    markDesktopCleanExit('stop-service');
    app.quit();
  } catch (error) {
    await dialog.showMessageBox({
      type: 'error',
      message: tr('dialog.stopServiceFailed'),
      detail: stopFailureDetail({ reason: errorMessage(error) }),
    });
  } finally {
    stoppingService = false;
    refreshTray();
  }
}

type ServiceUiState =
  | 'unknown'
  | 'checking'
  | 'unsupported'
  | 'not_installed'
  | 'installed_disabled'
  | 'installed_enabled'
  | 'unavailable';

let serviceUiState: ServiceUiState = 'unknown';
let servicePending = false;

function serviceAvailable(): boolean {
  return !isDev && app.isPackaged;
}

async function readServiceStatus() {
  try {
    const status = await desktopHost.service.status();
    serviceUiState = status.state;
    return status;
  } catch {
    serviceUiState = 'unavailable';
    return null;
  }
}

async function refreshServiceStatus(): Promise<void> {
  if (!serviceAvailable()) return;
  await readServiceStatus();
  refreshTray();
}

function showServiceNotice(title: string, body: string): void {
  const shown = showUpgradeNotification(title, body, focusPrimaryWindow);
  if (shown) return;
  void dialog
    .showMessageBox({
      type: 'info',
      message: title,
      detail: body,
      buttons: [tr('dialog.ok')],
    })
    .catch(() => undefined);
}

function currentRuntimeLayout(): RuntimeLayout | null {
  try {
    const resolved = realpathSync(path.join(HERMIT_HOME, 'runtime', 'current'));
    const runtimeDir = runtimeDirForBuildDir(HERMIT_HOME, resolved);
    if (!runtimeDir) return null;
    return layoutFromRuntimeDir(HERMIT_HOME, runtimeDir, { platform: process.platform, arch: process.arch });
  } catch {
    return null;
  }
}

function desktopServiceDefinition() {
  return {
    nodePath: path.join(HERMIT_HOME, 'runtime', 'node', 'current', nodeBinaryPath(process.platform)),
    entryPath: path.join(HERMIT_HOME, 'runtime', 'current', 'server', 'src', 'index.ts'),
    workingDirectory: path.join(HERMIT_HOME, 'runtime', 'current', 'server'),
    logsDir: LOG_DIR,
    env: {
      PATH: loginShellPath(),
      PORT: String(PORT),
      HOST: '::',
      HERMIT_STATE_DIR: HERMIT_HOME,
      HERMIT_CONFIG_FILE: path.join(HERMIT_HOME, 'config.json'),
      HERMIT_OWNER: 'cli',
      HERMIT_KEEP_AWAKE: '1',
      HERMIT_SERVICE_MANAGED: '1',
      HERMIT_LOG_FILE: LOG_FILE,
    },
    description: 'Hermit Local Server',
  };
}

async function enableSystemService(): Promise<void> {
  if (!serviceAvailable() || servicePending) return;
  servicePending = true;
  refreshTray();
  try {
    const status = await readServiceStatus();
    const kind = status?.kind ?? desktopHost.service.kind ?? 'unknown';
    const label = status?.label || desktopHost.service.label;
    logDesktopEvent('service_install_requested', undefined, { kind, label });
    if (!status || status.state === 'unsupported' || status.state === 'unavailable') {
      const reason = status?.reason ?? status?.state ?? 'status_failed';
      logDesktopEvent('service_install_failed', undefined, { kind, label, reason });
      await dialog.showMessageBox({
        type: 'warning',
        message: tr('dialog.serviceInstallFailedTitle'),
        detail: serviceFailureDetail(reason, DESKTOP_LOG_FILE),
        buttons: [tr('dialog.ok')],
      });
      return;
    }
    const health = await server.health().catch(() => null);
    const serverRunning = !!health;
    if (status.state === 'installed_enabled') {
      logDesktopEvent('service_installed', undefined, { kind, label });
      if (serverRunning && status.managedRunning !== true) {
        logDesktopEvent('service_handover_deferred', undefined, { reason: 'server_running' });
      }
      showServiceNotice(tr('dialog.serviceInstalled'), tr('dialog.serviceInstalledDetail'));
      return;
    }
    const serviceManaged = server.managedBy === 'service' && server.mode === 'spawned';
    const spec = serviceEnableDialogSpec({ serverRunning, serviceManaged });
    const { response } = await dialog.showMessageBox({
      type: 'question',
      message: spec.message,
      detail: spec.detail,
      buttons: [...spec.buttons],
      defaultId: spec.defaultId,
      cancelId: spec.cancelId,
    });
    if (response !== spec.confirmIndex) return;
    let layout = currentRuntimeLayout();
    if (!layout || !layoutIsComplete(layout)) {
      try {
        layout = await ensureOwnRuntimeForShell();
      } catch (error) {
        logDesktopEvent('service_install_failed', undefined, { kind, label, reason: 'runtime_incomplete' });
        await dialog.showMessageBox({
          type: 'error',
          message: tr('dialog.serviceInstallFailedTitle'),
          detail: `${errorMessage(error)}\n\n${serviceFailureDetail('runtime_incomplete', DESKTOP_LOG_FILE)}`,
          buttons: [tr('dialog.ok')],
        });
        return;
      }
    }
    if (layout.launcher !== 'node') {
      logDesktopEvent('service_target_incompatible', undefined, {
        launcher: layout.launcher,
        activeBuildKey: layout.buildKey,
      });
      await dialog.showMessageBox({
        type: 'info',
        message: tr('dialog.serviceInstallFailedTitle'),
        detail: tr('dialog.serviceTargetIncompatible'),
        buttons: [tr('dialog.ok')],
      });
      return;
    }
    const links = alignRuntimeLinks(layout, {
      platform: layout.platform,
      log: (msg, data) => logDesktopEvent(msg, undefined, data),
    });
    if (links.failed.length > 0) {
      logDesktopEvent('service_install_failed', undefined, { kind, label, reason: 'link_failed' });
      await dialog.showMessageBox({
        type: 'error',
        message: tr('dialog.serviceInstallFailedTitle'),
        detail: serviceFailureDetail('link_failed', DESKTOP_LOG_FILE),
        buttons: [tr('dialog.ok')],
      });
      return;
    }
    const result = await desktopHost.service.install(desktopServiceDefinition());
    if (!result.ok) {
      const reason = result.reason ?? 'command_failed';
      logDesktopEvent('service_install_failed', undefined, { kind, label, reason });
      await dialog.showMessageBox({
        type: 'error',
        message: tr('dialog.serviceInstallFailedTitle'),
        detail: serviceFailureDetail(reason, DESKTOP_LOG_FILE),
        buttons: [tr('dialog.ok')],
      });
      return;
    }
    const next = result.status ?? { state: 'installed_enabled' as const, kind: status.kind, label };
    serviceUiState = next.state;
    logDesktopEvent('service_installed', undefined, { kind, label });
    if (next.state === 'installed_enabled' && serverRunning && next.managedRunning !== true) {
      logDesktopEvent('service_handover_deferred', undefined, { reason: 'server_running' });
    }
    showServiceNotice(tr('dialog.serviceInstalled'), tr('dialog.serviceInstalledDetail'));
    if (server.stopped) void startLocalService();
  } finally {
    servicePending = false;
    refreshTray();
  }
}

async function disableSystemService(): Promise<void> {
  if (!serviceAvailable() || servicePending) return;
  servicePending = true;
  refreshTray();
  try {
    const status = await readServiceStatus();
    const kind = status?.kind ?? desktopHost.service.kind ?? 'unknown';
    const label = status?.label || desktopHost.service.label;
    logDesktopEvent('service_uninstall_requested', undefined, { kind, label });
    if (!status || status.state === 'unsupported' || status.state === 'unavailable') {
      const reason = status?.reason ?? status?.state ?? 'status_failed';
      logDesktopEvent('service_uninstall_failed', undefined, { kind, label, reason });
      await dialog.showMessageBox({
        type: 'warning',
        message: tr('dialog.serviceUninstallFailedTitle'),
        detail: serviceFailureDetail(reason, DESKTOP_LOG_FILE),
        buttons: [tr('dialog.ok')],
      });
      return;
    }
    if (status.state === 'not_installed') {
      logDesktopEvent('service_uninstalled', undefined, { kind, label, result: 'not_installed' });
      showServiceNotice(tr('dialog.serviceUninstalled'), tr('dialog.serviceUninstalledDetail'));
      return;
    }
    const health = await server.health().catch(() => null);
    const serverRunning = !!health;
    const serviceManaged =
      status.managedRunning === true || (server.mode === 'spawned' && server.managedBy === 'service');
    const initialSpec = serviceDisableDialogSpec({ serviceManaged, serverRunning, counts: health });
    const initial = await dialog.showMessageBox({
      type: 'warning',
      message: initialSpec.message,
      detail: initialSpec.detail,
      buttons: [...initialSpec.buttons],
      defaultId: initialSpec.defaultId,
      cancelId: initialSpec.cancelId,
    });
    if (initial.response !== initialSpec.confirmIndex) return;
    let stoppedServer = false;
    if (serviceManaged) {
      let result = await server.stop({ confirm: false });
      if (!result.ok && result.reason === 'busy') {
        const hasCounts =
          result.activeRuns !== undefined || result.activeTasks !== undefined || result.activeTerminals !== undefined;
        const counts = hasCounts ? normalizeCounts(result) : health;
        const spec = serviceDisableDialogSpec({ serviceManaged: true, serverRunning: true, counts });
        const { response } = await dialog.showMessageBox({
          type: 'warning',
          message: spec.message,
          detail: spec.detail,
          buttons: [...spec.buttons],
          defaultId: spec.defaultId,
          cancelId: spec.cancelId,
        });
        if (response !== spec.confirmIndex) return;
        result = await server.stop({ confirm: true });
      }
      if (!result.ok && result.reason !== 'external') {
        const reason = result.reason ?? 'stop_failed';
        logDesktopEvent('service_uninstall_failed', undefined, { kind, label, reason });
        await dialog.showMessageBox({
          type: 'error',
          message: tr('dialog.serviceUninstallFailedTitle'),
          detail: serviceFailureDetail(reason, DESKTOP_LOG_FILE),
          buttons: [tr('dialog.ok')],
        });
        return;
      }
      stoppedServer = result.ok && (result.method ?? 'none') !== 'none';
    }
    const result = await desktopHost.service.uninstall();
    if (!result.ok) {
      const reason = result.reason ?? 'command_failed';
      logDesktopEvent('service_uninstall_failed', undefined, { kind, label, reason });
      await dialog.showMessageBox({
        type: 'error',
        message: tr('dialog.serviceUninstallFailedTitle'),
        detail: serviceFailureDetail(reason, DESKTOP_LOG_FILE),
        buttons: [tr('dialog.ok')],
      });
      return;
    }
    const next = result.status ?? { state: 'not_installed' as const, kind: status.kind, label };
    serviceUiState = next.state;
    logDesktopEvent('service_uninstalled', undefined, { kind, label, ...(stoppedServer ? { stopped: true } : {}) });
    showServiceNotice(tr('dialog.serviceUninstalled'), tr('dialog.serviceUninstalledDetail'));
    if (stoppedServer) handleServerStopped();
  } finally {
    servicePending = false;
    refreshTray();
  }
}

function quitApp(): void {
  app.quit();
}

/* ------------------------------- updates --------------------------------- */

/** Every window shows the same rail entry; the state itself lives in main. */
function broadcastUpdate(state: UpdatePresentation): void {
  for (const win of windows) {
    if (win.isDestroyed()) continue;
    win.webContents.send('hermit:update-state', state);
  }
  // Squirrel.Mac reports a failed installation asynchronously, after
  // `quitAndInstall()` has already returned. If the process is still alive,
  // release the install guard so the user can retry; the server was never
  // stopped, so it stays online.
  if (updateQuitting && state.phase === 'error' && state.failedOperation === 'install') {
    updateQuitting = false;
    quitting = false;
  }
}

/**
 * The install half of the update. The coordinator has already validated that a
 * package is ready; this owns the parts only the shell can do: handing off to
 * Squirrel.Mac. Quitting for an update only detaches the shell — the server
 * and its running tasks keep going.
 */
async function installUpdate(): Promise<InstallResult> {
  // The quit handshake already owns the app; do not start an install in the
  // middle of it.
  if (quitting || updateQuitting) return 'cancelled';
  if (updateMock) {
    // A dev shell can be in the background when the update finishes; without
    // focus macOS resolves the message box immediately instead of showing it.
    app.focus({ steal: true });
    await dialog.showMessageBox({
      type: 'info',
      message: tr('dialog.updateMockTitle'),
      detail: tr('dialog.updateMockDetail', { version: updater?.state().version ?? '' }),
      buttons: [tr('dialog.ok')],
    });
    return 'cancelled';
  }
  if (process.platform === 'darwin' && !app.isInApplicationsFolder()) {
    await dialog.showMessageBox({
      type: 'warning',
      message: tr('dialog.updateMoveToApplications'),
      buttons: [tr('dialog.ok')],
    });
    return 'cancelled';
  }
  updateQuitting = true;
  try {
    if (!updateAdapter) throw new Error('updater unavailable');
    updateAdapter.install();
    return 'installed';
  } catch {
    updateQuitting = false;
    return 'failed';
  }
}

function setupUpdater(): void {
  if (updateSupported) {
    try {
      updateAdapter = updateMock
        ? createMockUpdaterAdapter(updateMock)
        : createElectronUpdaterAdapter({
            feedUrl: feedUrlFromEnv(),
            onError: (error) => updater?.reportError(error),
          });
    } catch (error) {
      // A broken updater must never stop the app from opening a window.
      updateAdapter = null;
      console.error(`[updater] setup failed: ${String(error)}`);
    }
  }
  updater = createUpdateCoordinator({
    adapter: updateAdapter ?? {
      check: async () => null,
      download: async () => undefined,
      install: () => undefined,
    },
    currentVersion: app.getVersion(),
    supported: updateSupported,
    install: installUpdate,
    broadcast: broadcastUpdate,
    log: (message) => console.log(`[updater] ${message}`),
  });
  updater.start();
}

/**
 * The renderer never names a URL or a version: every action returns the
 * main-process state, and only a ready package can be installed.
 */
function setupUpdateBridge(): void {
  ipcMain.handle('hermit:update-get', (event) => {
    if (!trustedSender(event)) return null;
    return updater?.state() ?? null;
  });
  ipcMain.handle('hermit:update-check', (event) => {
    if (!trustedSender(event)) return null;
    return updater?.check(true) ?? null;
  });
  ipcMain.handle('hermit:update-download', (event) => {
    if (!trustedSender(event)) return null;
    return updater?.download() ?? null;
  });
  ipcMain.handle('hermit:update-install', (event) => {
    if (!trustedSender(event)) return null;
    return updater?.install() ?? null;
  });
  // Release notes belong to the window the user actually launched; secondary
  // windows are views and must not ask for (or advance) the seen marker.
  ipcMain.handle('hermit:whats-new-get', (event) => {
    if (!trustedSender(event) || !isPrimaryWindow(event)) return null;
    return currentWhatsNew();
  });
  ipcMain.handle('hermit:whats-new-dismiss', (event) => {
    if (!trustedSender(event) || !isPrimaryWindow(event)) return;
    writeSeenVersion(UPDATE_STATE_FILE, app.getVersion());
    whatsNewCache = null;
  });
}

function isPrimaryWindow(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  const win = BrowserWindow.fromWebContents(event.sender);
  return win !== null && win === primaryWindow;
}

/**
 * Notes for the version that just replaced the one the user last ran.
 *
 * The first launch on a machine has no baseline, so it only records the
 * version. A missing section or unreadable changelog also moves the marker:
 * otherwise every launch would read the same file again and still show
 * nothing.
 */
let whatsNewCache: WhatsNew | null | undefined;

function currentWhatsNew(): WhatsNew | null {
  if (whatsNewCache !== undefined) return whatsNewCache;
  const current = app.getVersion();
  const seen = readSeenVersion(UPDATE_STATE_FILE);
  if (seen === null || seen === current) {
    if (seen === null) writeSeenVersion(UPDATE_STATE_FILE, current);
    whatsNewCache = null;
    return null;
  }
  const markdown = readChangelog(
    changelogFile({
      packaged: app.isPackaged,
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath,
    }),
  );
  const entries = markdown ? selectWhatsNew(parseChangelog(markdown), seen, current) : [];
  if (entries.length === 0) {
    writeSeenVersion(UPDATE_STATE_FILE, current);
    whatsNewCache = null;
    return null;
  }
  whatsNewCache = { currentVersion: current, entries };
  return whatsNewCache;
}

/* -------------------------------- menu ----------------------------------- */

/**
 * Deliver a command to a window once its renderer has installed the IPC
 * listeners. `loadURL` resolving is not enough: the React effect that
 * registers `onCommand` runs after the first paint, and a `send` before that
 * is silently lost.
 */
function sendWhenReady(win: BrowserWindow, channel: PendingChannel, payload: string | OpenSessionMessage): void {
  if (!alive(win)) return;
  if (readyWindows.has(win.id)) {
    win.webContents.send(channel, payload);
    return;
  }
  const queue = pendingMessages.get(win.id) ?? [];
  if (queue.length >= 20) queue.shift();
  queue.push({ channel, payload });
  pendingMessages.set(win.id, queue);
}

/** A notification click opens the conversation at its newest row. */
function sendOpenSession(win: BrowserWindow, sessionId: string): void {
  sendWhenReady(win, 'hermit:open-session', { sessionId, revealLatest: true });
}

function sendCommand(command: DesktopCommand): void {
  const target = focusedWindow() ?? (alive(primaryWindow) ? primaryWindow : null);
  if (!serverReady) {
    // The server is still starting: queue the command and the show intent.
    // Touching a deferred window here would load an unreachable URL and leave
    // it on an error page the server-ready pass would not revisit.
    pendingShow = true;
    if (pendingCommands.length < 20) pendingCommands.push(command);
    if (target && deferredLoads.has(target.id)) {
      deferredLoads.requestShow(target.id);
      hiddenWindows.delete(target.id);
    }
    return;
  }
  if (target) {
    if (deferredLoads.has(target.id)) {
      deferredLoads.requestShow(target.id);
      hiddenWindows.delete(target.id);
      void loadDeferredWindow(target, { show: true, reason: 'command' }).then((loaded) => {
        if (!alive(target)) return;
        if (loaded) sendWhenReady(target, 'hermit:command', command);
        else queueWindowCommand(target, command);
      });
      return;
    }
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
    sendWhenReady(target, 'hermit:command', command);
    return;
  }
  void createWindow({ primary: true, show: true }).then((win) => {
    sendWhenReady(win, 'hermit:command', command);
  });
}

/** A second window on the source's conversation, or a fresh chat. */
function newWindow(): void {
  if (!serverReady) {
    pendingShow = true;
    if (pendingNewWindows < 5) pendingNewWindows += 1;
    return;
  }
  const source = focusedWindow() ?? (alive(primaryWindow) ? primaryWindow : null);
  if (!source) {
    void createWindow({ primary: true, focused: true, show: true });
    return;
  }
  const sessionId = sessionIdFromWindow(source);
  void createWindow({
    sessionId,
    fresh: !sessionId,
    focused: true,
    primary: false,
    show: true,
  });
}

/**
 * Native menus mirror the renderer's shortcut registry. They deliberately carry
 * no accelerators: the page owns key dispatch (including user rebinds), and a
 * menu accelerator would fire a second time on platforms where the key also
 * reaches the page. The menu is the discoverable path; ⌘/ shows the keys.
 */
function buildMenu(): Menu {
  const newWindowItem: Electron.MenuItemConstructorOptions = {
    label: tr('tray.newWindow'),
    click: () => newWindow(),
  };
  const newChat: Electron.MenuItemConstructorOptions = {
    label: tr('tray.newChat'),
    click: () => sendCommand('new-chat'),
  };
  const settings: Electron.MenuItemConstructorOptions = {
    label: tr('menu.settings'),
    click: () => sendCommand('open-settings'),
  };
  const shortcuts: Electron.MenuItemConstructorOptions = {
    label: tr('tray.shortcuts'),
    click: () => sendCommand('shortcut-help'),
  };
  const fileMenu: Electron.MenuItemConstructorOptions = {
    label: tr('menu.file'),
    submenu: [newWindowItem, newChat, { type: 'separator' }, { role: 'close' }],
  };
  // Same items as Electron's `viewMenu` role, minus Toggle Developer Tools in
  // the packaged app. The role builds its submenu internally, so production
  // needs an explicit list to drop the entry.
  const viewMenu: Electron.MenuItemConstructorOptions = {
    label: tr('menu.view'),
    submenu: [
      { role: 'reload' },
      { role: 'forceReload' },
      ...(allowDevTools ? ([{ role: 'toggleDevTools' }] as Electron.MenuItemConstructorOptions[]) : []),
      { type: 'separator' },
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  };
  const helpMenu: Electron.MenuItemConstructorOptions = {
    role: 'help',
    submenu: [shortcuts],
  };
  const template: Electron.MenuItemConstructorOptions[] =
    process.platform === 'darwin'
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              settings,
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
          fileMenu,
          { role: 'editMenu' },
          viewMenu,
          { role: 'windowMenu' },
          helpMenu,
        ]
      : [
          {
            label: tr('menu.file'),
            submenu: [newWindowItem, newChat, { type: 'separator' }, settings, { type: 'separator' }, { role: 'quit' }],
          },
          { role: 'editMenu' },
          viewMenu,
          { role: 'windowMenu' },
          helpMenu,
        ];
  return Menu.buildFromTemplate(template);
}

/* ----------------------------- notifications ----------------------------- */

interface NotifyPayload {
  key: string;
  kind: 'done' | 'needs-reply' | 'error';
  title: string;
  body: string;
  sessionId?: string;
  allowSound: boolean;
  allowSystem: boolean;
  force: boolean;
}

interface NotifyResult {
  /** Play the chime in the renderer. */
  sound: boolean;
  /** The OS accepted the toast (we called show() successfully). */
  system: boolean;
  /** No native toast; the renderer should use the Web Notification API. */
  fallback: boolean;
  supported: boolean;
  /** The `show` event fired (false on timeout, where `error` is 'timeout'). */
  showed: boolean;
  packaged: boolean;
  /** Bundle identity the OS sees; dev builds are not the packaged app. */
  appId: string;
  platform: NodeJS.Platform;
  error?: string;
}

const liveNotifications = new Set<Notification>();
const notifiedAt = new Map<string, number>();
const NOTIFY_TTL = 30_000;

function clip(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function validSessionId(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value) ? value : null;
}

/**
 * Every window receives the same broadcast and calls `hermit:notify` with the
 * same key. Main is the only place that sees all windows, so it is the only
 * place that can deliver one toast and decide whether the user is looking.
 */
function claimNotification(key: string): boolean {
  const now = Date.now();
  for (const [candidate, at] of notifiedAt) {
    if (now - at > NOTIFY_TTL) notifiedAt.delete(candidate);
  }
  if (notifiedAt.has(key)) return false;
  notifiedAt.set(key, now);
  return true;
}

/**
 * The renderer is not trusted with IPC shape: a toast body becomes a system
 * surface, so cap it and drop anything that is not a string.
 */
function validNotification(value: unknown): NotifyPayload | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const key = clip(raw.key, 200);
  const title = clip(raw.title, 120);
  const body = clip(raw.body, 500);
  if (!key || !title || !body) return null;
  const sessionId = validSessionId(raw.sessionId);
  const kind = raw.kind === 'needs-reply' || raw.kind === 'error' ? raw.kind : 'done';
  return {
    key,
    kind,
    title,
    body,
    ...(sessionId ? { sessionId } : {}),
    allowSound: raw.allowSound !== false,
    allowSystem: raw.allowSystem !== false,
    force: raw.force === true,
  };
}

function focusFromNotification(sessionId?: string): void {
  const reveal = (win: BrowserWindow): void => {
    if (win.isMinimized()) win.restore();
    if (deferredLoads.has(win.id)) {
      deferredLoads.requestShow(win.id);
      hiddenWindows.delete(win.id);
      void loadDeferredWindow(win, { show: true, reason: 'show' });
      return;
    }
    win.show();
    win.focus();
  };
  const target = sessionId ? windowShowingSession(sessionId) : null;
  if (target) {
    reveal(target);
    if (sessionId) sendOpenSession(target, sessionId);
    return;
  }
  const fallback = focusedWindow() ?? (alive(primaryWindow) ? primaryWindow : null);
  if (fallback) {
    reveal(fallback);
    if (sessionId) sendOpenSession(fallback, sessionId);
    return;
  }
  showWindow();
  // A notification that arrives while every window is gone still has to land
  // on its conversation, not on whatever the last session happened to be.
  if (sessionId && alive(primaryWindow)) {
    sendOpenSession(primaryWindow, sessionId);
  }
}

/**
 * Only the app's own page may call the bridge. `will-navigate` already keeps
 * foreign documents out of the window; this closes the smaller hole of a
 * subframe or a redirected page reaching IPC.
 */
function trustedSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  const url = event.senderFrame?.url ?? event.sender.getURL();
  if (allowedNavigation(url)) return true;
  // Fail closed, but leave a trace: a wrong guard here would silently disable
  // notifications, and the renderer would fall back without saying why.
  console.warn(`[hermit] refused IPC from ${url}`);
  return false;
}

/**
 * The key the page authenticates with. It reaches the renderer through preload
 * instead of the window URL or localStorage; the server's file stays the one
 * source, so a rotation is picked up by asking again.
 *
 * A dev shell can be pointed at either instance by Vite's proxy, and
 * `devToken()` is the only code that probes which one answers. Its result is
 * cached here so preload never guesses between two files.
 */
let bridgedToken: string | null = null;

function readTokenFile(): string {
  if (bridgedToken) return bridgedToken;
  const candidates = isDev ? [path.join(DEV_HOME, 'token'), TOKEN_FILE] : [TOKEN_FILE];
  for (const file of candidates) {
    try {
      const token = readFileSync(file, 'utf8').trim();
      if (token) return token;
    } catch {
      /* try the next candidate */
    }
  }
  return '';
}

function setupTokenBridge(): void {
  // `sendSync` is deliberate: the preload exposes a synchronous `getToken()`
  // because the API client reads the key synchronously on every request.
  ipcMain.on('hermit:get-token', (event) => {
    event.returnValue = tokenBridgeSender(event) ? readTokenFile() : '';
  });
  // A rotation rewrote the file; forget the probed value and read it again.
  ipcMain.on('hermit:refresh-token', (event) => {
    if (!tokenBridgeSender(event)) {
      event.returnValue = '';
      return;
    }
    bridgedToken = null;
    event.returnValue = readTokenFile();
  });
  ipcMain.on('hermit:app-version', (event) => {
    event.returnValue = tokenBridgeSender(event) ? app.getVersion() : '';
  });
}

/**
 * The preload's first key read runs before the first navigation commits: its
 * frame URL is still empty or `about:blank`. Only the main frame of a window
 * this app created can ask; after navigation the URL must be the app origin.
 */
function tokenBridgeSender(event: Electron.IpcMainEvent): boolean {
  const frame = event.senderFrame;
  if (!frame || frame.parent) return false;
  const url = frame.url;
  if (!url || url === 'about:blank') return true;
  return allowedNavigation(url);
}

interface TitleBarOverlay {
  color: string;
  symbolColor: string;
}

function validTitleBarOverlay(raw: unknown): TitleBarOverlay | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as { color?: unknown; symbolColor?: unknown };
  if (typeof value.color !== 'string' || typeof value.symbolColor !== 'string') return null;
  // CSS colours are short; anything long is a malformed or hostile payload.
  if (value.color.length > 64 || value.symbolColor.length > 64) return null;
  return { color: value.color, symbolColor: value.symbolColor };
}

/**
 * Windows draws the native caption buttons over the page. The renderer sends
 * the current header surface and ink so they match light/dark and both theme
 * families; macOS has its own traffic lights and Linux has no overlay.
 */
function setupTitleBarOverlay(): void {
  ipcMain.handle('hermit:set-titlebar-overlay', (event, raw: unknown) => {
    if (!trustedSender(event)) return false;
    if (process.platform !== 'win32') return false;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!alive(win)) return false;
    const value = validTitleBarOverlay(raw);
    if (!value) return false;
    win.setTitleBarOverlay({
      color: value.color,
      symbolColor: value.symbolColor,
      height: 44,
    });
    return true;
  });
}

/**
 * The renderer cannot turn a folder chosen by `<input type="file">` into an
 * absolute path (Chromium no longer exposes `File.path`), so the desktop shell
 * asks the OS directly. The browser build keeps the in-app FsPicker, which is
 * also the only option when Hermit is used from a phone.
 */
function setupDirectoryPicker(): void {
  ipcMain.handle('hermit:pick-directory', async (event) => {
    if (!trustedSender(event)) return null;
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      title: tr('dialog.addProject'),
      buttonLabel: tr('dialog.add'),
      properties: ['openDirectory', 'createDirectory'],
    };
    const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    if (result.canceled) return null;
    return result.filePaths[0] ?? null;
  });
}

/**
 * Open the structured-log directory in the OS file manager. The renderer
 * never passes a path: the target is always the shell's own LOG_DIR. An empty
 * result means success; any failure message or exception becomes false.
 */
function setupLogDirectoryOpener(): void {
  ipcMain.handle('hermit:open-log-dir', async (event): Promise<boolean> => {
    if (!trustedSender(event)) return false;
    try {
      const result = await shell.openPath(LOG_DIR);
      return result === '';
    } catch {
      return false;
    }
  });
}

/**
 * Native notifications live in main, not the page: they survive a hidden
 * window, carry the app's identity, focus the right window on click and can
 * route straight to the conversation that finished. A browser build keeps
 * using the Web Notification API instead.
 */
function setupNotifications(): void {
  const notificationAppId = app.isPackaged
    ? process.platform === 'darwin'
      ? 'dev.hermitai.hermit'
      : 'dev.hermitai.hermit'
    : process.platform === 'darwin'
      ? 'com.github.Electron'
      : 'com.github.Electron';

  ipcMain.handle('hermit:notify', async (event, raw: unknown): Promise<NotifyResult> => {
    const base: NotifyResult = {
      sound: false,
      system: false,
      fallback: false,
      supported: Notification.isSupported(),
      showed: false,
      packaged: app.isPackaged,
      appId: notificationAppId,
      platform: process.platform,
    };
    if (!trustedSender(event)) return base;
    const payload = validNotification(raw);
    if (!payload) return base;
    if (!claimNotification(payload.key)) return base;

    const focused = frontWindow();
    const anyFocused = Boolean(focused);
    // Only the window in front counts as reading: another window showing the
    // same conversation in the background must not silence the chime.
    const watching = Boolean(
      focused &&
        payload.sessionId &&
        sessionIdFromWindow(focused) === payload.sessionId &&
        (windowViews.get(focused.id) ?? 'chat') === 'chat',
    );
    let { sound, system } = decideNotification({
      allowSound: payload.allowSound,
      allowSystem: payload.allowSystem,
      force: payload.force,
      front: anyFocused,
      watching,
    });

    let fallback = false;
    let error: string | undefined;
    let showed = false;
    if (system) {
      if (!Notification.isSupported()) {
        // Chromium's own notification still works on a platform without a
        // native toast (an unsigned dev build, for example).
        fallback = true;
        system = false;
        error = 'unsupported';
      } else {
        // One live toast per conversation: a newer event replaces the older
        // one instead of stacking a queue of identical-looking banners.
        const group = payload.sessionId ? `hermit:${payload.sessionId}` : `hermit:${payload.key}`;
        const notification = new Notification({
          title: payload.title,
          body: payload.body,
          silent: true,
          id: group,
          groupId: group,
        });
        // Electron may collect the instance while the toast is still on
        // screen, which loses the click handler; hold a reference until it
        // settles.
        liveNotifications.add(notification);
        const release = () => {
          liveNotifications.delete(notification);
        };
        notification.on('click', () => {
          release();
          focusFromNotification(payload.sessionId);
        });
        notification.on('close', release);
        if (payload.force) {
          // The settings test reports what the OS did, so it is worth waiting
          // for the only positive acknowledgement Electron offers.
          const outcome = await new Promise<{ showed: boolean; error?: string }>((resolve) => {
            let settled = false;
            let timer: NodeJS.Timeout | undefined;
            const finish = (value: { showed: boolean; error?: string }) => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              resolve(value);
            };
            timer = setTimeout(() => finish({ showed: false, error: 'timeout' }), 2_000);
            timer.unref?.();
            notification.once('show', () => finish({ showed: true }));
            notification.once('failed', (_failed, failure) => {
              finish({ showed: false, error: String(failure) });
            });
            notification.show();
          });
          showed = outcome.showed;
          error = outcome.error;
          if (outcome.error && outcome.error !== 'timeout') {
            // A failed native toast can still be delivered by the browser
            // notification API; ask the renderer to fall back.
            system = false;
            fallback = true;
            release();
          }
        } else {
          // A real event must not make the renderer wait on the OS: the chime
          // is decided above, and the toast can settle by itself. Keeping the
          // reference until close preserves the click handler.
          notification.once('failed', release);
          notification.show();
          const timer = setTimeout(release, NOTIFY_TTL * 2);
          timer.unref?.();
        }
      }
    }

    if (!anyFocused && payload.allowSystem && payload.kind !== 'done') {
      // A finished turn is information; a blocked turn is a request. Only the
      // latter earns a Dock bounce, so a long batch does not keep bouncing.
      if (process.platform === 'darwin') {
        app.dock?.bounce('informational');
      } else {
        const target = (payload.sessionId ? windowShowingSession(payload.sessionId) : null) ?? primaryWindow;
        if (alive(target)) target.flashFrame(true);
      }
    }

    return {
      ...base,
      sound,
      system: showed ? true : system,
      fallback,
      showed,
      ...(error ? { error } : {}),
    };
  });

  ipcMain.handle('hermit:open-notification-settings', async (event): Promise<boolean> => {
    if (!trustedSender(event)) return false;
    const target =
      process.platform === 'darwin'
        ? 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'
        : process.platform === 'win32'
          ? 'ms-settings:notifications'
          : '';
    if (!target) return false;
    try {
      await shell.openExternal(target);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('hermit:set-badge', (event, raw: unknown) => {
    if (!trustedSender(event)) return false;
    const count = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
    // Electron's numeric badge is macOS (Dock) and Linux (LauncherEntry) only —
    // `app.setBadgeCount` is documented `@platform linux,darwin`. Windows has no
    // equivalent: its taskbar signal is `flashFrame`, which the notification
    // handler already sets. The tray tooltip carries the count everywhere, so
    // the number is never lost on Windows, it is just not on the icon.
    let applied = false;
    if (process.platform === 'darwin') {
      // The Dock badge is the number the user sees when Hermit is hidden; the
      // renderer decides what counts as attention (pending + unread sessions).
      app.setBadgeCount(count);
      try {
        // `setBadgeCount` needs notification permission; `dock.setBadge` does
        // not, so both are written and the badge survives a denied permission.
        app.dock?.setBadge(count > 0 ? String(count) : '');
        applied = true;
      } catch {
        /* badge is a convenience */
      }
    } else if (process.platform === 'linux') {
      applied = app.setBadgeCount(count);
    }
    tray?.setToolTip(count > 0 ? tr('tray.pending', { count }) : `Hermit · ${TRAY_PORT}`);
    return applied;
  });
}

/** Main's single external clock for renderers whose own timers are throttled. */
function syncKeepaliveTimer(): void {
  if (keepaliveWindows.size === 0) {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    return;
  }
  if (keepaliveTimer) return;
  keepaliveTimer = setInterval(() => {
    const now = Date.now();
    for (const win of windows) {
      if (!keepaliveWindows.has(win.id)) continue;
      if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
      win.webContents.send('hermit:keepalive-tick', now);
    }
  }, KEEPALIVE_TICK_MS);
  keepaliveTimer.unref?.();
}

function notifyWindowResume(win: BrowserWindow, reason: string): void {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send('hermit:desktop-resume', reason);
}

/** Tell every live renderer that the machine or window just came back. */
function notifyDesktopResume(reason: string): void {
  for (const win of windows) notifyWindowResume(win, reason);
}

/**
 * Window-scoped IPC: the renderer reports when it is ready for commands and
 * which conversation it shows, and asks for another window. The URL is still
 * the primary session source; the report only covers a promoted draft.
 */
function setupRendererBridge(): void {
  ipcMain.on('hermit:set-locale', (event, raw: unknown) => {
    if (!trustedSender(event)) return;
    if (!setDesktopLocale(raw)) return;
    Menu.setApplicationMenu(buildMenu());
    refreshTray();
  });

  ipcMain.on('hermit:renderer-ready', (event) => {
    if (!trustedSender(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || !windows.has(win)) return;
    readyWindows.add(win.id);
    const queue = pendingMessages.get(win.id);
    if (!queue) return;
    pendingMessages.delete(win.id);
    for (const message of queue) {
      if (win.isDestroyed()) return;
      win.webContents.send(message.channel, message.payload);
    }
  });

  ipcMain.on('hermit:window-session', (event, raw: unknown) => {
    if (!trustedSender(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    windowSessions.set(win.id, validSessionId(value.sessionId));
    windowViews.set(win.id, typeof value.view === 'string' ? value.view.slice(0, 32) : 'chat');
  });

  // Chromium pauses timers for a hidden window. That is the right default, but
  // a running turn would then arrive as one burst when the window returns;
  // the renderer turns throttling off only while its model is generating.
  ipcMain.on('hermit:report-appearance', (event, raw: unknown) => {
    if (!trustedSender(event)) return;
    const appearance = sanitizeAppearance(raw);
    if (!appearance) return;
    startupCache = { version: STARTUP_CACHE_VERSION, appearance };
    writeStartupCache(startupCacheFile(), startupCache);
  });

  ipcMain.on('hermit:background-busy', (event, raw: unknown) => {
    if (!trustedSender(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    win.webContents.setBackgroundThrottling(raw !== true);
  });

  ipcMain.on('hermit:connection-keepalive', (event, raw: unknown) => {
    if (!trustedSender(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    if (raw === true) keepaliveWindows.add(win.id);
    else keepaliveWindows.delete(win.id);
    syncKeepaliveTimer();
  });

  ipcMain.handle('hermit:open-window', (event, raw: unknown) => {
    if (!trustedSender(event)) return false;
    const sessionId = validSessionId(raw);
    void createWindow({
      sessionId,
      fresh: !sessionId,
      focused: true,
      primary: false,
      show: true,
    });
    return true;
  });
}

/* ------------------------------- actions --------------------------------- */

async function openInBrowser(): Promise<void> {
  if (isDev) {
    // No preload in a system browser: it needs the one-time link.
    await shell.openExternal(await devUrl('', true));
    return;
  }
  try {
    const token = await server.readToken(1000);
    await shell.openExternal(`${APP_ORIGIN}/?token=${encodeURIComponent(token)}`);
  } catch {
    await shell.openExternal(APP_ORIGIN);
  }
}

/**
 * The URL a Hermit window loads. The key reaches the page through preload, so
 * nothing long-lived belongs in the URL a window keeps in its history.
 */
async function appUrl(query = ''): Promise<string> {
  // Cache the key the page will use; the URL itself carries none.
  try {
    bridgedToken = await server.readToken(2000);
  } catch {
    bridgedToken = null;
  }
  const params = new URLSearchParams();
  for (const [key, value] of new URLSearchParams(query)) params.set(key, value);
  const search = params.toString();
  return search ? `${APP_ORIGIN}/?${search}` : `${APP_ORIGIN}/`;
}

/**
 * The dev page is served by Vite, and the API still demands a token (loopback
 * is not exempt). Hand it over in the URL like the packaged shell does; the
 * page stores it and strips the query.
 *
 * Vite's proxy decides which server the page actually talks to, so ask the
 * proxy: the `pnpm dev` instance (~/.hermit-ai-dev) and a plain `pnpm dev:fast`
 * instance (~/.hermit-ai) both land here depending on how Vite was started.
 */
async function devToken(): Promise<string | null> {
  // Vite and the dev server come up alongside this window. When the first
  // probe lands before either is listening, opening the window without a
  // token leaves it on the token gate — and a stale key looks exactly like a
  // wrong one. Retry while nothing answers. Only a 401 is the server saying
  // the key is wrong; a 5xx is Vite proxying to a backend that has not
  // started, which is the very case this loop exists for.
  const deadline = Date.now() + 10_000;
  /** When the dev page started answering without a token file in sight. */
  let pageUpAt: number | null = null;
  for (;;) {
    let answered = false;
    for (const file of [path.join(DEV_HOME, 'token'), TOKEN_FILE]) {
      let token: string;
      try {
        token = readFileSync(file, 'utf8').trim();
      } catch {
        continue;
      }
      if (!token) continue;
      try {
        const response = await fetch(new URL('/api/health', DEV_URL), {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(800),
        });
        if (response.ok) return token;
        if (response.status === 401) answered = true;
      } catch {
        /* try the next candidate */
      }
    }
    if (answered) return null;
    // No token file yet. Give the server a moment to write one (a first
    // `pnpm dev`), but a dev instance may keep its key in `HERMIT_TOKEN` or
    // another state dir: once the page has been answering for a few seconds,
    // waiting out the full deadline would only delay the window.
    try {
      const response = await fetch(DEV_URL, { signal: AbortSignal.timeout(800) });
      if (response.ok) {
        pageUpAt ??= Date.now();
        if (Date.now() - pageUpAt > 3_000) return null;
      }
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
}

async function devUrl(query = '', forBrowser = false): Promise<string> {
  const url = new URL(DEV_URL);
  // Wait for the dev server so the first window load is not a token-gate
  // flash. Only a system browser needs the key in the URL; a Hermit window
  // reads it through preload.
  const token = await devToken();
  if (token) bridgedToken = token;
  if (forBrowser && token) url.searchParams.set('token', token);
  for (const [key, value] of new URLSearchParams(query)) url.searchParams.set(key, value);
  return url.toString();
}

async function switchServerNow(kind: 'upgrade' | 'downgrade' = 'upgrade'): Promise<void> {
  if (server.external) {
    await dialog.showMessageBox({
      type: 'info',
      message: tr('dialog.devManaged'),
      detail: tr('dialog.devManagedDetail'),
    });
    return;
  }
  if (startingService || stoppingService || manualSwitchInFlight || upgradeCoordinator.status().switching) return;
  if (server.stopped || server.mode === 'detached') return;
  manualSwitchInFlight = true;
  try {
    const plan = await upgradeCoordinator.prepareManualSwitch({ downgrade: kind === 'downgrade' });
    if (!plan || plan.kind !== kind) return;
    if (plan.confirm.needsConfirm) {
      const spec = manualSwitchDialogSpec({
        kind: plan.kind,
        counts: plan.confirm.counts,
        terminalsUnknown: plan.confirm.terminalsUnknown,
        legacyServer: plan.confirm.legacyServer,
        rollbackUnavailable: plan.confirm.rollbackUnavailable,
      });
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        message: spec.message,
        detail: spec.detail,
        buttons: spec.buttons,
        defaultId: spec.defaultId,
        cancelId: spec.cancelId,
      });
      if (response !== spec.confirmIndex) {
        logDesktopEvent('server_upgrade_deferred', undefined, {
          reason: 'cancelled',
          manual: true,
          kind: plan.kind,
          ...(plan.activePid !== null ? { activePid: plan.activePid } : {}),
        });
        return;
      }
    }
    await upgradeCoordinator.requestSwitch({
      manual: true,
      confirmed: plan.confirm.needsConfirm,
      kind: plan.kind,
      target: plan.target,
    });
  } finally {
    manualSwitchInFlight = false;
    refreshTray();
  }
}

async function restartServer(): Promise<void> {
  if (server.external) {
    await dialog.showMessageBox({
      type: 'info',
      message: tr('dialog.devManaged'),
      detail: tr('dialog.devManagedDetail'),
    });
    return;
  }
  if (startingService || stoppingService || switchingInProgress()) return;
  // A stopped service has no tasks to interrupt; the explicit tray action is
  // just the start the user asked for.
  if (server.stopped || server.mode === 'detached') {
    await startLocalService();
    return;
  }
  if (!(await confirmStopIfBusy())) return;
  startingService = true;
  try {
    await server.restart();
    await upgradeCoordinator.observeAttached();
    await reloadAllWindows();
  } catch (error) {
    await dialog.showMessageBox({
      type: 'error',
      message: tr('dialog.restartFailed'),
      detail: `${errorMessage(error)}\n\n${tr('dialog.startFailedHint', { log: DESKTOP_LOG_FILE })}`,
    });
  } finally {
    startingService = false;
    refreshTray();
  }
}

async function openConnectionSettingsFor(win: BrowserWindow): Promise<void> {
  // 远程连接 is a page of its own beside the conversation now, so the tray
  // navigates this window there instead of deep-linking a settings section.
  const base = isDev ? await devUrl() : await freshUrl(win.webContents.getURL());
  const url = new URL(base);
  url.pathname = '/remote';
  url.searchParams.delete('settings');
  await loadWindow(win, url.toString());
}

async function openConnectionSettings(): Promise<void> {
  const win = focusedWindow() ?? (alive(primaryWindow) ? primaryWindow : null);
  if (!serverReady) {
    pendingShow = true;
    pendingConnectionSettings = true;
    if (win && deferredLoads.has(win.id)) {
      deferredLoads.requestShow(win.id);
      hiddenWindows.delete(win.id);
    }
    return;
  }
  if (win) {
    if (win.isMinimized()) win.restore();
    if (deferredLoads.has(win.id)) {
      deferredLoads.requestShow(win.id);
      hiddenWindows.delete(win.id);
      if (!(await loadDeferredWindow(win, { show: true, reason: 'settings' }))) return;
      await openConnectionSettingsFor(win);
      return;
    }
    win.show();
    win.focus();
    await openConnectionSettingsFor(win);
    return;
  }
  const created = await createWindow({ primary: true, show: true });
  await openConnectionSettingsFor(created);
}

/* -------------------------------- startup -------------------------------- */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Exit code 2 tells the dev supervisor this was a second window, not the
  // user quitting: the instance already running still owns the environment.
  app.exit(2);
} else {
  // Log migration and writes belong to the single primary instance only.
  beginDesktopSession({ version: app.getVersion() });

  // The shell never keeps running after an uncaught exception: record the
  // crash marker, then exit explicitly (registering a handler would otherwise
  // replace Node's default terminate behavior).
  process.on('uncaughtException', (error) => {
    try {
      console.error('[uncaught]', error);
    } catch {
      /* the console may already be gone */
    }
    markDesktopCrash('uncaught');
    process.exit(1);
  });

  // The installer and system stop the shell with SIGTERM. Only the shell
  // exits: detach clears our timers/listeners without signalling the server.
  process.on('SIGTERM', () => {
    if (quitting) return;
    quitting = true;
    upgradeCoordinator.dispose();
    if (server.external) {
      markDesktopCleanExit('SIGTERM');
    } else {
      server.detach(updateQuitting ? 'update' : 'quit');
      markDesktopCleanExit('SIGTERM');
    }
    app.quit();
  });

  app.on('second-instance', () => showWindow());

  app.on('activate', () => showWindow());

  app.on('browser-window-focus', (_event, win) => {
    if (windows.has(win)) lastFocusedWindow = win;
    // A focused window is the cheapest evidence that the machine is in use and
    // the network is worth a check; the coordinator throttles it.
    updater?.noteActivity();
  });

  app.on('window-all-closed', () => {
    // macOS: the tray owns the app's lifetime.
  });

  app.on('before-quit', (event) => {
    if (quitting) return;
    // Dev: the server belongs to `pnpm dev`, so there is nothing to stop here
    // and the quit must stay synchronous — an async chain made Cmd+Q and the
    // Dock's quit look unresponsive. Ask the running-tasks question from the
    // cached reading, then let the supervisor stop everything.
    if (server.external) {
      if (!confirmDevQuit()) {
        event.preventDefault();
        return;
      }
      quitting = true;
      markDesktopCleanExit('quit');
      return;
    }
    // Packaged/ordinary exit only leaves the shell: the server belongs to the
    // state directory and keeps running for the next launch or the browser.
    quitting = true;
    upgradeCoordinator.dispose();
    if (runtimeGcStartupTimer) {
      clearTimeout(runtimeGcStartupTimer);
      runtimeGcStartupTimer = null;
    }
    if (runtimeGcInterval) {
      clearInterval(runtimeGcInterval);
      runtimeGcInterval = null;
    }
    const reason = packagedQuitReason(updateQuitting);
    server.detach(reason);
    markDesktopCleanExit(reason);
  });

  void app.whenReady().then(async () => {
    // Windows uses this to attach toasts to the installed shortcut; the value
    // matches `appId` in electron-builder.yml.
    app.setAppUserModelId('dev.hermitai.hermit');
    Menu.setApplicationMenu(buildMenu());
    setupNotifications();
    setupTokenBridge();
    setupRendererBridge();
    setupUpdateBridge();
    setupTitleBarOverlay();
    setupDirectoryPicker();
    setupLogDirectoryOpener();
    installDockIcon(isDev);

    // Watch renderer growth for the whole app life; the first pass runs after
    // a minute, so a window that is still booting is not sampled mid-load.
    setInterval(() => void sampleRendererMemory(), memorySampleIntervalMs());

    powerMonitor.on('resume', () => {
      updater?.noteActivity();
      notifyDesktopResume('power-resume');
    });
    powerMonitor.on('unlock-screen', () => {
      updater?.noteActivity();
      notifyDesktopResume('unlock-screen');
    });

    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => {
      // `clipboard-sanitized-write` backs `navigator.clipboard.writeText()`;
      // denying it made copy buttons fall back to execCommand or fail outright.
      callback(permission === 'notifications' || permission === 'clipboard-sanitized-write');
    });

    // The bundled UI is the window's document source. Check it before any
    // window exists; a missing or damaged bundle is an installation problem,
    // not something to paper over with the server's own UI.
    if (!isDev) {
      const uiDir = resolveUiDirectory({
        packaged: app.isPackaged,
        appPath: app.getAppPath(),
        resourcesPath: process.resourcesPath,
        env: process.env,
      });
      const inspection = inspectUiBundle(uiDir);
      if (!inspection.ok) {
        const missing = inspection.problem === 'missing';
        logDesktopEvent(missing ? 'ui_bundle_missing' : 'ui_bundle_invalid', undefined, {
          uiDir,
          reason: inspection.reason,
        });
        const title = tr(missing ? 'dialog.uiBundleMissing' : 'dialog.uiBundleInvalid');
        const detail = app.isPackaged
          ? missing
            ? tr('dialog.uiBundleMissingDetail', { uiDir, log: DESKTOP_LOG_FILE })
            : tr('dialog.uiBundleInvalidDetail', { uiDir, reason: inspection.reason, log: DESKTOP_LOG_FILE })
          : missing
            ? tr('dialog.uiBundleMissingDevDetail', { uiDir, log: DESKTOP_LOG_FILE })
            : tr('dialog.uiBundleInvalidDevDetail', { uiDir, reason: inspection.reason, log: DESKTOP_LOG_FILE });
        dialog.showErrorBox(title, detail);
        abortDesktopSession();
        app.exit(1);
        return;
      }
      const handleUiRequest = createUiRequestHandler({
        bundle: inspection.bundle,
        appOrigin: APP_ORIGIN,
        fetch: (request, init) => net.fetch(request, init),
        log: (event, data) => logDesktopEvent(event, undefined, data),
      });
      session.defaultSession.protocol.handle('http', (request) => handleUiRequest(request));
    }

    // Read the theme-only cache before the first window paints. Window geometry
    // keeps its own `window.json` file; neither cache stores a token.
    startupCache = readStartupCache(startupCacheFile());
    const openedAtLogin = app.getLoginItemSettings().wasOpenedAtLogin;
    const showOnStart = !openedAtLogin || pendingShow;
    // Create the window in parallel with the server start: a visible window
    // paints the cached skeleton immediately; a login-item window stays blank
    // and unloaded until the user first shows it.
    const primaryPromise = createWindow({ primary: true, show: showOnStart, deferLoad: true });
    if (upgradeEnabled) void ensureOwnRuntimeForShell().catch(() => undefined);

    try {
      await server.start();
      if (DEV_SUPERVISED) {
        // Keep the quit confirmation's answer warm; the dev server is not ours
        // to ask synchronously.
        void refreshDevBusy();
        setInterval(() => void refreshDevBusy(), 2_000);
      }
      upgradeCoordinator.start();
      await upgradeCoordinator.observeAttached();
    } catch (error) {
      dialog.showErrorBox(
        tr('dialog.cannotStart'),
        `${errorMessage(error)}\n\n${tr('dialog.startFailedHint', { log: DESKTOP_LOG_FILE })}`,
      );
      abortDesktopSession();
      app.exit(1);
      return;
    }

    serverReady = true;
    serverReadyAt = Date.now();
    scheduleShellRuntimeGc();
    // After the server is up: a check should never compete with the first
    // window's boot, and the install path only detaches the shell.
    setupUpdater();
    const primary = await primaryPromise;
    logShell('server_ready', primary, { sinceStartMs: serverReadyAt - shellStartedAt });
    if (pendingShow) {
      pendingShow = false;
      if (deferredLoads.has(primary.id)) {
        deferredLoads.requestShow(primary.id);
        hiddenWindows.delete(primary.id);
      } else if (alive(primary)) {
        primary.show();
        primary.focus();
      }
    }
    let primaryLoaded = true;
    if (deferredLoads.has(primary.id)) {
      const action = deferredLoads.planServerReady(primary.id);
      if (action === 'stay-pending') {
        // A hidden login-item window stays unloaded until the user first
        // shows it; loading the full app here would defeat the whole point.
        primaryLoaded = false;
        logShell('window_load_deferred', primary, { sinceStartMs: Date.now() - shellStartedAt });
      } else {
        primaryLoaded = await loadDeferredWindow(primary, {
          show: action === 'load-and-show',
          reason: 'server-ready',
        });
      }
    }
    maybeNotifyPendingUpgrade();
    // Menu clicks that landed while the server was starting must not vanish.
    const queuedCommands = pendingCommands.splice(0);
    if (queuedCommands.length > 0) {
      for (const command of queuedCommands) {
        if (primaryLoaded) sendWhenReady(primary, 'hermit:command', command);
        // The load failed and a retry is already scheduled; the command is
        // flushed by loadDeferredWindow when the retry succeeds.
        else queueWindowCommand(primary, command);
      }
    }
    if (pendingConnectionSettings && primaryLoaded) {
      pendingConnectionSettings = false;
      await openConnectionSettingsFor(primary);
    }
    for (let index = 0; index < pendingNewWindows; index += 1) newWindow();
    pendingNewWindows = 0;

    tray = createTray(
      {
        showWindow,
        newWindow,
        newChat: () => sendCommand('new-chat'),
        shortcutHelp: () => sendCommand('shortcut-help'),
        openInBrowser: () => void openInBrowser(),
        openConnectionSettings: () => void openConnectionSettings(),
        restartServer: () => void restartServer(),
        switchServerNow: () => void switchServerNow('upgrade'),
        downgradeServer: () => void switchServerNow('downgrade'),
        serverUpgrade: () => {
          const status = upgradeCoordinator.status();
          return {
            switching: status.switching,
            pendingState: status.pending?.status ?? null,
            activeNewer: status.activeNewer,
            switchable: status.targetMatchesOwn && !status.switching,
          };
        },
        stopService: () => void stopLocalService(),
        serverStopped: () => server.stopped,
        stoppingService: () => stoppingService,
        trayServiceItem: () =>
          trayServiceItem({
            dev: isDev,
            packaged: app.isPackaged,
            state: serviceUiState,
            pending: servicePending,
          }),
        enableSystemService: () => void enableSystemService(),
        disableSystemService: () => void disableSystemService(),
        quit: quitApp,
        port: TRAY_PORT,
      },
      isDev,
    );
    void refreshServiceStatus();

    // Start at login unless the user turned it off in the tray menu. The dev
    // shell is `electron .`, not an installed app: registering it would add
    // "Electron" to the login items.
    if (!isDev && !existsSync(path.join(app.getPath('userData'), 'login-item-setup'))) {
      app.setLoginItemSettings({ openAtLogin: true });
      try {
        writeFileSync(path.join(app.getPath('userData'), 'login-item-setup'), '1');
      } catch {
        /* preference file is best effort */
      }
    }
  });
}
