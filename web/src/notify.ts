import { DEFAULT_NOTIFICATIONS, type NotificationPreferences } from '@hermit/protocol';
import { desktopBridge, type OpenSessionIntent } from './desktop';
import { getMobileBridge } from './mobile';
import { isAnyWindowFocusedNow, isSessionWatchedNow } from './state/presence';
import { t } from '@lingui/core/macro';

type NotificationKind = 'done' | 'needs-reply' | 'error';

/**
 * Completion sounds are synthesised, not system sounds: they are quiet, work
 * offline, and each event has its own shape so the ear can tell "finished"
 * from "waiting for you" without looking.
 *
 * WebAudio is only unlocked by a user gesture in some engines. Hermit used to
 * create the context inside the first pointer/key handler, but setting up the
 * audio device costs around 85ms on a slow WebView and that landed in the
 * first scroll frame. Create it while the page is idle instead; the first
 * interaction then only resumes a context that is already there, and engines
 * that leave it suspended keep the gesture listener as a fallback.
 */
let audio: AudioContext | null = null;
let unlocked = false;
let warmup: number | null = null;

function audioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!audio) {
    try {
      audio = new Ctor();
    } catch {
      return null;
    }
  }
  return audio;
}

/**
 * Build the context while the page is idle. Setting up the audio device is the
 * expensive part (measured around 85ms on a slow WebView), so keeping it out of
 * the first pointerdown keeps the first scroll frame clear. The gesture
 * listeners below still exist for engines that only resume after a real one.
 */
function warmAudioContext(): void {
  if (audio || warmup !== null || typeof window === 'undefined') return;
  const create = (): void => {
    warmup = null;
    const context = audioContext();
    if (context?.state === 'running') unlocked = true;
  };
  const idle = (window as Window & { requestIdleCallback?: (callback: () => void) => number }).requestIdleCallback;
  if (idle) warmup = idle(create);
  else warmup = window.setTimeout(create, 0);
}

function unlock(): void {
  const context = audioContext();
  if (!context) return;
  if (context.state === 'suspended') void context.resume().catch(() => undefined);
  unlocked = true;
  document.removeEventListener('pointerdown', unlock, true);
  document.removeEventListener('keydown', unlock, true);
}

if (typeof document !== 'undefined') {
  warmAudioContext();
  document.addEventListener('pointerdown', unlock, true);
  document.addEventListener('keydown', unlock, true);
}

interface Note {
  at: number;
  frequency: number;
  duration?: number;
  volume?: number;
}

const PATTERNS: Record<NotificationKind, Note[]> = {
  // Rising two-note chime: "done".
  done: [
    { at: 0, frequency: 660 },
    { at: 0.12, frequency: 880 },
  ],
  // Three short notes, the middle one higher: a gentle call to look.
  'needs-reply': [
    { at: 0, frequency: 740, duration: 0.12, volume: 0.08 },
    { at: 0.16, frequency: 988, duration: 0.12, volume: 0.09 },
    { at: 0.32, frequency: 740, duration: 0.16, volume: 0.07 },
  ],
  // Low falling pair: something went wrong.
  error: [
    { at: 0, frequency: 392, duration: 0.16, volume: 0.08 },
    { at: 0.18, frequency: 294, duration: 0.22, volume: 0.07 },
  ],
};

function playNotificationSound(kind: NotificationKind = 'done'): boolean {
  const context = audioContext();
  if (!context) return false;
  if (context.state === 'suspended') void context.resume().catch(() => undefined);
  if (!unlocked && context.state !== 'running') return false;
  try {
    const start = context.currentTime;
    for (const note of PATTERNS[kind]) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const duration = note.duration ?? 0.22;
      const volume = note.volume ?? 0.09;
      oscillator.type = 'sine';
      oscillator.frequency.value = note.frequency;
      gain.gain.setValueAtTime(0.0001, start + note.at);
      gain.gain.exponentialRampToValueAtTime(volume, start + note.at + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + note.at + duration);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(start + note.at);
      oscillator.stop(start + note.at + duration + 0.02);
    }
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------ permission ------------------------------- */

/**
 * What this client can actually deliver. Capability, not platform: it must
 * match the delivery path in `notifyEvent`, not merely the presence of a
 * bridge method. Mobile shells have no `notify` today; when one grows it,
 * wiring `notifyEvent`/`sendTestNotification` to it is what makes this return
 * 'native', not the bridge alone.
 */
type NotificationCapability = 'native' | 'web' | 'unsupported';

export function notificationCapability(): NotificationCapability {
  if (desktopBridge?.notify) return 'native';
  if (getMobileBridge()) return 'unsupported';
  if (typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function') {
    return 'web';
  }
  return 'unsupported';
}

/** A platform without a system channel keeps the preference but never delivers. */
function effectiveNotifications(preferences: NotificationPreferences | undefined): NotificationPreferences {
  const base = preferences ?? DEFAULT_NOTIFICATIONS;
  return notificationCapability() === 'unsupported' ? { ...base, system: false } : base;
}

export function notificationPermission(): NotificationPermission | 'desktop' | 'unsupported' {
  if (desktopBridge?.notify) return 'desktop';
  if (notificationCapability() === 'unsupported') return 'unsupported';
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

export async function requestNotificationPermission(): Promise<NotificationPermission | 'desktop' | 'unsupported'> {
  if (desktopBridge?.notify) return 'desktop';
  if (notificationCapability() === 'unsupported') return 'unsupported';
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission !== 'default') return Notification.permission;
  try {
    return await Notification.requestPermission();
  } catch {
    return 'denied';
  }
}

/* -------------------------------- routing -------------------------------- */

type OpenSession = (sessionId: string, intent?: OpenSessionIntent) => void;
let openSessionHandler: OpenSession | null = null;

/** App installs this so a notification click lands on the right conversation. */
export function setNotificationOpenHandler(handler: OpenSession | null): void {
  openSessionHandler = handler;
}

function openSession(sessionId: string | undefined): void {
  if (!sessionId) {
    try {
      window.focus();
    } catch {
      /* ignore */
    }
    return;
  }
  openSessionHandler?.(sessionId, { revealLatest: true });
}

/* ------------------------------- delivery -------------------------------- */

const CLAIM_PREFIX = 'hermit.notify.';
const CLAIM_TTL = 60_000;

/**
 * Claim a notification key across tabs. `localStorage` is synchronous and
 * same-origin, so the first tab to write the key wins; the previous
 * BroadcastChannel "remember, then post" let both tabs remember before either
 * heard the other. The check and the write are not one atomic step, but the
 * only cost of losing that tiny race is a duplicate toast.
 */
function claimNotification(key: string): boolean {
  try {
    const storage = window.localStorage;
    const claimKey = `${CLAIM_PREFIX}${key}`;
    if (storage.getItem(claimKey) !== null) return false;
    const now = Date.now();
    storage.setItem(claimKey, String(now));
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const candidate = storage.key(index);
      if (!candidate?.startsWith(CLAIM_PREFIX)) continue;
      const at = Number(storage.getItem(candidate));
      if (!Number.isFinite(at) || now - at > CLAIM_TTL) storage.removeItem(candidate);
    }
    return true;
  } catch {
    return true;
  }
}

interface NotificationOptions {
  /** Stable identity so a replayed snapshot cannot notify twice. */
  key: string;
  kind: NotificationKind;
  title: string;
  body: string;
  sessionId?: string;
  preferences: NotificationPreferences | undefined;
  /** The caller's local focus gate; presence may narrow it further. */
  system: boolean;
  sound: boolean;
  /** Settings' test button: bypass every gate. */
  force?: boolean;
}

/**
 * One entry point for every desktop notification: de-duplicates, plays the
 * event's chime, and hands the OS toast to the Electron shell when present.
 * The shell can focus the window, badge the Dock and route the click; a plain
 * browser falls back to the Web Notification API.
 *
 * Electron decides sound/system in main, because only main sees every window.
 * A browser has no main process, so the shared presence map stands in: a
 * conversation another tab is reading does not chime, and a system toast waits
 * until no Hermit tab is in front.
 */
export function notifyEvent(options: NotificationOptions): void {
  const preferences = effectiveNotifications(options.preferences);
  const allowSound = options.force ? true : preferences.sound;
  const allowSystem = options.force ? true : preferences.system;

  if (desktopBridge) {
    void desktopBridge
      .notify({
        key: options.key,
        kind: options.kind,
        title: options.title,
        body: options.body,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        allowSound,
        allowSystem,
        ...(options.force ? { force: true } : {}),
      })
      .then((result) => {
        if (result.sound && allowSound) playNotificationSound(options.kind);
        // The shell says "fallback" when the OS cannot show a native toast (an
        // unsigned dev build, a platform without support). Chromium's own
        // notification still works there, so use it instead of going silent.
        if (result.fallback && allowSystem) showWebNotification(options);
      })
      .catch(() => {
        if (allowSound && options.sound !== false) playNotificationSound(options.kind);
        if (allowSystem && options.system !== false) showWebNotification(options);
      });
    return;
  }

  if (!claimNotification(options.key)) return;
  const watched = options.sessionId ? isSessionWatchedNow(options.sessionId) : false;
  const anyFocused = isAnyWindowFocusedNow();
  const sound = options.force ? allowSound : allowSound && options.sound !== false && !watched;
  const system = options.force ? allowSystem : allowSystem && options.system !== false && !anyFocused;
  if (sound) playNotificationSound(options.kind);
  if (system) showWebNotification(options);
}

function showWebNotification(options: NotificationOptions): boolean {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    return false;
  }
  try {
    const notification = new Notification(options.title, {
      body: options.body,
      icon: '/icon-192.png',
      silent: true,
      // One live toast per conversation: a newer event replaces the older one.
      tag: options.sessionId ? `hermit:${options.sessionId}` : 'hermit',
    });
    notification.onclick = () => {
      try {
        window.focus();
      } catch {
        /* ignore */
      }
      openSession(options.sessionId);
      notification.close();
    };
    return true;
  } catch {
    return false;
  }
}

/* --------------------------------- badge --------------------------------- */

/** Dock / app-icon badge; zero clears it. The tab title is App's business. */
export function setAttentionBadge(count: number): void {
  const value = Math.max(0, Math.trunc(count));
  if (desktopBridge) {
    void desktopBridge.setBadge(value).catch(() => undefined);
    return;
  }
  const navigatorWithBadge = navigator as Navigator & {
    setAppBadge?: (value?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };
  try {
    if (value > 0) void navigatorWithBadge.setAppBadge?.(value).catch(() => undefined);
    else void navigatorWithBadge.clearAppBadge?.().catch(() => undefined);
  } catch {
    /* badge support is optional */
  }
}

/** Settings' "send a test notification" button. Always bypasses focus gates. */
export interface TestNotificationResult {
  capability: NotificationCapability;
  /** The chime channel ran in this window. */
  sound: boolean;
  /** The chime was actually scheduled (WebAudio was usable). */
  sounded: boolean;
  system: boolean;
  fallback: boolean;
  supported: boolean;
  showed: boolean;
  packaged: boolean;
  appId: string;
  platform: string;
  error?: string;
}

export async function sendTestNotification(
  preferences: NotificationPreferences | undefined,
): Promise<TestNotificationResult> {
  const capability = notificationCapability();
  const effective = effectiveNotifications(preferences);
  const payload = {
    key: `test:${Date.now()}`,
    kind: 'needs-reply' as const,
    title: 'Hermit',
    body: t`通知已开启。任务完成或需要你处理时，会这样提醒。`,
  };
  // The preferences the user just set are the thing under test; only the
  // window-focus gate is bypassed, so a test from a focused window still tells
  // the truth about what will happen while they are away.
  const allowSound = effective.sound;
  const allowSystem = effective.system;
  if (capability === 'native' && desktopBridge) {
    try {
      const result = await desktopBridge.notify({
        ...payload,
        allowSound,
        allowSystem,
        force: true,
      });
      const sounded = result.sound ? playNotificationSound(payload.kind) : false;
      if (result.fallback && allowSystem) {
        showWebNotification({
          ...payload,
          preferences,
          sound: false,
          system: true,
          force: true,
        });
      }
      return { ...result, sounded, capability };
    } catch (error) {
      return {
        capability,
        sound: false,
        sounded: false,
        system: false,
        fallback: false,
        supported: true,
        showed: false,
        packaged: false,
        appId: 'unknown',
        platform: 'unknown',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  // No system channel on this platform: the test is about the chime.
  const granted = capability === 'web' && typeof Notification !== 'undefined' && Notification.permission === 'granted';
  const sounded = allowSound && playNotificationSound(payload.kind);
  const showed =
    allowSystem &&
    granted &&
    showWebNotification({
      ...payload,
      preferences,
      sound: false,
      system: true,
      force: true,
    });
  return {
    capability,
    sound: allowSound,
    sounded,
    system: allowSystem && granted,
    fallback: allowSystem && !granted,
    supported: capability === 'web',
    showed,
    packaged: false,
    appId: 'browser',
    platform: 'web',
  };
}

/** Open the OS notifications panel; false when the browser cannot. */
export function openNotificationSettings(): Promise<boolean> {
  return desktopBridge?.openNotificationSettings() ?? Promise.resolve(false);
}
