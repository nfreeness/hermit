import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { parsePreloadArgs } from './preloadArgs.js';

/**
 * The key the page authenticates with. Main reads it from the server's state
 * file; the page gets it here instead of from the window URL or localStorage,
 * so a window URL/history never carries a long-lived credential.
 *
 * `sendSync` is the only synchronous bridge available, and the page's API
 * client reads the key synchronously. The first read happens once at preload
 * time; `refreshToken` re-reads after a rotation.
 */
function readToken(refresh = false): string {
  try {
    const value = ipcRenderer.sendSync(refresh ? 'hermit:refresh-token' : 'hermit:get-token');
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

let token = readToken();

/** The app version, read synchronously once; empty when the shell cannot tell. */
function readAppVersion(): string {
  try {
    const value = ipcRenderer.sendSync('hermit:app-version');
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

const appVersion = readAppVersion();
const preloadArgs = parsePreloadArgs(process.argv);

/**
 * The renderer's only native surface.
 *
 * The page is ordinary web code and must keep working in a browser, so this
 * bridge is additive: native notifications (which focus the window and route
 * the click), the Dock badge, menu commands, and the key handoff. Dropped-file
 * path lookup is the one file-related exception: Chromium already resolved the
 * path, and the page reads it to write an `@` reference; the shell still never
 * opens, reads or lists a file. No filesystem, no shell, no node — those stay
 * in the local server, which is the single execution point.
 */
contextBridge.exposeInMainWorld('hermitDesktop', {
  platform: process.platform,
  /** False for secondary windows: automatic dialogs stay in the main window. */
  isPrimaryWindow: preloadArgs.primary,
  /** The app version, reported only to describe sockets and logs. */
  appVersion,
  /**
   * Present only when this window is served by the bundled local UI; Vite dev
   * and older shells omit it so the page stays on its document origin.
   */
  ...(preloadArgs.serverOrigin ? { serverOrigin: preloadArgs.serverOrigin } : {}),
  /** The current key, from main's view of the server's state file. */
  getToken: (): string => token,
  /** Read the state file again; a token rotation replaced the value there. */
  refreshToken: (): string => {
    token = readToken(true);
    return token;
  },
  notify: (payload: unknown) => ipcRenderer.invoke('hermit:notify', payload),
  /** Open the OS notification settings panel (macOS / Windows). */
  openNotificationSettings: (): Promise<boolean> => ipcRenderer.invoke('hermit:open-notification-settings'),
  /** Open another window on a conversation, or a fresh chat when null. */
  openWindow: (sessionId: unknown) => ipcRenderer.invoke('hermit:open-window', sessionId),
  /** Which conversation and view this window shows; main uses the URL first. */
  reportSession: (sessionId: unknown, view: unknown) => ipcRenderer.send('hermit:window-session', { sessionId, view }),
  /** The renderer's IPC listeners are installed; flush queued commands. */
  ready: () => ipcRenderer.send('hermit:renderer-ready'),
  /** Keep native menus and dialogs in the language the renderer is showing. */
  setLocale: (locale: unknown) => ipcRenderer.send('hermit:set-locale', locale),
  /** Theme-only hint so the next launch's skeleton paints the right surface. */
  reportAppearance: (appearance: unknown) => ipcRenderer.send('hermit:report-appearance', appearance),
  /** Whether a streamed turn needs this window to keep its timer cadence. */
  setBackgroundBusy: (busy: unknown) => ipcRenderer.send('hermit:background-busy', busy),
  /** Whether the connection layer needs an external clock while this window is hidden. */
  setConnectionKeepalive: (active: unknown) => ipcRenderer.send('hermit:connection-keepalive', active),
  /** External clock ticks from main; only windows that declared keepalive receive them. */
  onKeepaliveTick: (listener: (now: number) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, now: unknown) => {
      listener(typeof now === 'number' ? now : Date.now());
    };
    ipcRenderer.on('hermit:keepalive-tick', handler);
    return () => ipcRenderer.removeListener('hermit:keepalive-tick', handler);
  },
  /** The machine resumed, unlocked, or the window was restored/shown/focused. */
  onResume: (listener: (reason?: string) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, reason: unknown) => {
      listener(typeof reason === 'string' ? reason : undefined);
    };
    ipcRenderer.on('hermit:desktop-resume', handler);
    return () => ipcRenderer.removeListener('hermit:desktop-resume', handler);
  },
  setBadge: (count: unknown) => ipcRenderer.invoke('hermit:set-badge', count),
  setTitleBarOverlay: (options: unknown) => ipcRenderer.invoke('hermit:set-titlebar-overlay', options),
  /** Native folder chooser; resolves the absolute path, or null if cancelled. */
  pickDirectory: (): Promise<string | null> => ipcRenderer.invoke('hermit:pick-directory'),
  /** Open the logs directory in the OS file manager; false when it cannot be shown. */
  openLogDirectory: (): Promise<boolean> => ipcRenderer.invoke('hermit:open-log-dir'),
  /**
   * The absolute path of a file dropped from the OS. Only files Chromium
   * handed to the page resolve; an unreadable one answers with an empty
   * string so the page falls back to the name-only behavior.
   */
  pathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  /**
   * Application updates. The renderer sees a presentation only; the main
   * process owns the feed, the downloaded package and the install handshake.
   */
  update: {
    getState: (): Promise<unknown> => ipcRenderer.invoke('hermit:update-get'),
    check: (): Promise<unknown> => ipcRenderer.invoke('hermit:update-check'),
    download: (): Promise<unknown> => ipcRenderer.invoke('hermit:update-download'),
    install: (): Promise<unknown> => ipcRenderer.invoke('hermit:update-install'),
    onState: (listener: (state: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: unknown) => listener(state);
      ipcRenderer.on('hermit:update-state', handler);
      return () => ipcRenderer.removeListener('hermit:update-state', handler);
    },
  },
  /** Release notes for the version that replaced the last one the user ran. */
  whatsNew: {
    get: (): Promise<unknown> => ipcRenderer.invoke('hermit:whats-new-get'),
    dismiss: (): Promise<void> => ipcRenderer.invoke('hermit:whats-new-dismiss'),
  },
  /**
   * A clicked notification. Older shells sent only the id on this channel; it
   * is still a notification click, so both spellings reveal the newest row.
   */
  onOpenSession: (listener: (sessionId: string, intent?: { revealLatest?: boolean }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
      if (typeof raw === 'string') {
        listener(raw, { revealLatest: true });
        return;
      }
      if (!raw || typeof raw !== 'object') return;
      const value = raw as { sessionId?: unknown; revealLatest?: unknown };
      if (typeof value.sessionId !== 'string') return;
      listener(value.sessionId, { revealLatest: value.revealLatest === true });
    };
    ipcRenderer.on('hermit:open-session', handler);
    return () => ipcRenderer.removeListener('hermit:open-session', handler);
  },
  /** The main process sends only the command name; see `sendCommand`. */
  onCommand: (listener: (command: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, command: string) => listener(command);
    ipcRenderer.on('hermit:command', handler);
    return () => ipcRenderer.removeListener('hermit:command', handler);
  },
});
