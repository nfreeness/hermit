/**
 * Electron's desktop shell, as seen from the renderer.
 *
 * The window is a browser, so the UI must work identically without a bridge.
 * `desktopBridge` is the small optional surface the packaged shell adds: native
 * notifications, the Dock badge and menu commands. Everything else keys off the
 * user agent (traffic-light padding, the drag strip, the missing brand).
 */
export const isDesktopShell = /\bElectron\//.test(navigator.userAgent);
export const isMacDesktopShell = isDesktopShell && /Macintosh/.test(navigator.userAgent);
export const isWindowsDesktopShell = isDesktopShell && /Windows/.test(navigator.userAgent);

/**
 * How a clicked notification opens its conversation: at the newest row and
 * following the tail, not at a remembered reading position.
 */
export interface OpenSessionIntent {
  revealLatest?: boolean;
}

/**
 * File-manager actions run on the machine that owns the files. Only the
 * desktop shell is guaranteed to be showing a window on that machine; a
 * browser — on this computer or another one — cannot promise the user sees
 * the host's Finder/Explorer, so it does not offer the action at all.
 */
export function canShowFileManagerActions(): boolean {
  return isDesktopShell;
}

/**
 * The OS whose file manager the desktop shell can show. The packaged app
 * always loads the local server, so the shell's platform is the host's; null
 * in a browser, and for an older shell without the preload bridge the UA
 * constants are enough.
 */
export function fileManagerPlatform(): string | null {
  if (!isDesktopShell) return null;
  if (desktopBridge) return desktopBridge.platform;
  if (isMacDesktopShell) return 'darwin';
  if (isWindowsDesktopShell) return 'win32';
  return null;
}

type DesktopNotificationKind = 'done' | 'needs-reply' | 'error';

interface DesktopNotification {
  /** Stable across windows, so main can deliver one event exactly once. */
  key: string;
  kind: DesktopNotificationKind;
  title: string;
  body: string;
  sessionId?: string;
  allowSound: boolean;
  allowSystem: boolean;
  /** Settings' test button: bypass focus gates. */
  force?: boolean;
}

interface DesktopNotifyResult {
  /** Play the chime in this window. */
  sound: boolean;
  /** Main showed a native toast; no Web Notification fallback is needed. */
  system: boolean;
  /** The platform cannot show a native toast; use the Web Notification API. */
  fallback: boolean;
  /** Native notifications exist on this platform. */
  supported: boolean;
  /** The OS `show` event fired. A timeout leaves this false and sets `error`. */
  showed: boolean;
  /** The app runs from a packaged bundle (not the dev Electron identity). */
  packaged: boolean;
  /** Bundle identity the OS sees, e.g. `com.github.Electron` in dev. */
  appId: string;
  platform: string;
  /** Failure reason: `unsupported`, `timeout`, or the native error message. */
  error?: string;
}

/** Menu and tray entry points. `hermit:open-session` travels its own channel. */
export type DesktopCommand = 'new-chat' | 'open-settings' | 'shortcut-help';

/**
 * Mirrors `desktop/electron/updatePolicy.ts`. The shell bundles its own copy of
 * the types and the page must keep working without a bridge, so the contract
 * is spelled out here instead of imported across the process boundary.
 */
type DesktopUpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'ready'
  | 'error';

export type DesktopUpdateErrorCode =
  | 'offline'
  | 'check_failed'
  | 'manifest_invalid'
  | 'download_failed'
  | 'checksum'
  | 'disk_full'
  | 'permission'
  | 'install_failed'
  | 'not_in_applications';

export interface DesktopUpdateState {
  phase: DesktopUpdatePhase;
  currentVersion: string;
  version?: string;
  percent?: number;
  error?: DesktopUpdateErrorCode;
  failedOperation?: 'check' | 'download' | 'install';
  revision: number;
  supported: boolean;
}

interface DesktopUpdateBridge {
  getState(): Promise<DesktopUpdateState | null>;
  check(): Promise<DesktopUpdateState | null>;
  download(): Promise<DesktopUpdateState | null>;
  install(): Promise<DesktopUpdateState | null>;
  onState(listener: (state: DesktopUpdateState) => void): () => void;
}

/** Mirrors `desktop/electron/whatsNew.ts`; the renderer only renders it. */
interface DesktopWhatsNewEntry {
  version: string;
  date?: string;
  body: string;
}

export interface DesktopWhatsNew {
  currentVersion: string;
  entries: DesktopWhatsNewEntry[];
}

interface DesktopWhatsNewBridge {
  get(): Promise<DesktopWhatsNew | null>;
  dismiss(): Promise<void>;
}

interface HermitDesktopBridge {
  /** `process.platform`: 'darwin' | 'win32' | 'linux'. */
  platform: string;
  /** Optional: the app version, used only to describe the socket in server logs. */
  appVersion?: string;
  /**
   * Optional: origin serving this window's API/WS when it is not the document
   * origin. Local-UI shells pass APP_ORIGIN; Vite dev and older shells omit it.
   */
  serverOrigin?: string;
  /** False for secondary windows: automatic dialogs stay in the main one. */
  isPrimaryWindow: boolean;
  notify(payload: DesktopNotification): Promise<DesktopNotifyResult>;
  /** Open the OS notification settings panel; false where unsupported. */
  openNotificationSettings(): Promise<boolean>;
  /** Open another window on a conversation, or a fresh chat when null. */
  openWindow(sessionId?: string | null): Promise<boolean>;
  /** Tell main which conversation this window shows; the URL is primary. */
  reportSession(sessionId: string | null, view: string): void;
  /** The renderer's IPC listeners are installed; flush queued commands. */
  ready(): void;
  /** Optional: older packaged shells do not know this channel. */
  setLocale?(locale: string): void;
  /** Optional: theme-only startup skeleton hint (never contains tokens). */
  reportAppearance?(appearance: {
    mode: string;
    family: string;
    resolved: 'light' | 'dark';
    surface?: string;
    tone?: 'light' | 'dark';
  }): void;
  /**
   * Optional: keep a hidden window running at full speed while a turn streams.
   * Older shells ignore the channel and keep Chromium's default throttling.
   */
  setBackgroundBusy?(busy: boolean): void;
  /**
   * Optional: declare that this window holds an active chat connection. Main
   * then ticks it on a timer that survives hidden-window throttling. Older
   * shells ignore the channel.
   */
  setConnectionKeepalive?(active: boolean): void;
  /** Optional: main's connection keepalive clock, carrying its wall time. */
  onKeepaliveTick?(listener: (now: number) => void): () => void;
  /**
   * Optional: system resume / unlock / window restore wake-ups. The bridge
   * normalises them to `hermit:resume`, which chat and terminal sockets share.
   */
  onResume?(listener: (reason?: string) => void): () => void;
  /** Resolves false where the platform has no numeric badge (Windows). */
  setBadge(count: number): Promise<boolean>;
  /** Windows only: match the native caption buttons to the current theme. */
  setTitleBarOverlay(options: { color: string; symbolColor: string }): Promise<boolean>;
  /** Native folder chooser; resolves the absolute path, or null if cancelled. */
  pickDirectory(): Promise<string | null>;
  /** Optional: open the local logs directory; older packaged shells do not know this channel. */
  openLogDirectory?(): Promise<boolean>;
  /** Optional: the absolute path of a file dropped from the OS. */
  pathForFile?(file: File): string;
  /** Optional: older packaged shells do not know this channel. */
  update?: DesktopUpdateBridge;
  /** Optional: older packaged shells do not know this channel. */
  whatsNew?: DesktopWhatsNewBridge;
  /** A toast was clicked; the shell already focused the window. */
  onOpenSession(listener: (sessionId: string, intent?: OpenSessionIntent) => void): () => void;
  /** Menu items and other native entry points. */
  onCommand(listener: (command: DesktopCommand) => void): () => void;
}

const bridge = (window as unknown as { hermitDesktop?: HermitDesktopBridge }).hermitDesktop;

export const desktopBridge: HermitDesktopBridge | null = bridge ?? null;

/**
 * The absolute path of a file dragged from the OS.
 *
 * The browser withholds it; the packaged shell asks Chromium, which already
 * knows the dropped file's location. An older shell has no lookup, and the
 * empty answer keeps callers on their browser behavior.
 * @param file - a file from a drop or paste.
 * @returns the absolute path, or an empty string.
 */
export function desktopPathForFile(file: File): string {
  try {
    return desktopBridge?.pathForFile?.(file) ?? '';
  } catch {
    return '';
  }
}

/**
 * Normalise desktop shell wake-ups (sleep resume, unlock, window restore/focus)
 * onto the same `hermit:resume` event mobile shells already fire. A browser or
 * an older shell without `onResume` is a silent no-op.
 */
export function installDesktopResumeBridge(): () => void {
  if (typeof window === 'undefined') return () => {};
  try {
    return (
      desktopBridge?.onResume?.(() => {
        window.dispatchEvent(new Event('hermit:resume'));
      }) ?? (() => {})
    );
  } catch {
    return () => {};
  }
}
