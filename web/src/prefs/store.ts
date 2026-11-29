import {
  DEFAULT_APPEARANCE,
  DEFAULT_DISPLAY,
  DEFAULT_NOTIFICATIONS,
  LOCALES,
  normalizeAppearance,
  normalizeDisplay,
  normalizeNotifications,
  normalizeNumberShortcutTarget,
  type AppLocale,
  type AppearancePreferences,
  type DeviceDefaults,
  type DisplayPreferences,
  type NotificationPreferences,
  type NumberShortcutTarget,
} from '@hermit/protocol';

/**
 * Device-scoped preferences.
 *
 * One key, synchronously readable before the first paint. A field that exists
 * here is owned by this device; the server value is only a seed for fields this
 * device has never written. Writes merge per field so two windows editing
 * different settings do not overwrite each other.
 */

export const DEVICE_PREFS_KEY = 'hermit.prefs.v1';
const LEGACY_APPEARANCE_KEY = 'hermit.appearance.v1';
const LEGACY_THEME_KEY = 'hermit.theme';
const LEGACY_LOCALE_KEY = 'hermit.locale.v1';
const CHANNEL = 'hermit.prefs.v1';
const DISPLAY_READY_TIMEOUT_MS = 800;

export interface DevicePrefsValues {
  locale?: AppLocale;
  appearance?: AppearancePreferences;
  display?: DisplayPreferences;
  notifications?: NotificationPreferences;
  primaryNumberShortcutTarget?: NumberShortcutTarget;
}

export interface DevicePrefsSnapshot {
  values: Readonly<DevicePrefsValues>;
}

const FIELDS = ['locale', 'appearance', 'display', 'notifications', 'primaryNumberShortcutTarget'] as const;

let initialized = false;
let values: DevicePrefsValues = {};
let snapshot: DevicePrefsSnapshot = { values };
const listeners = new Set<() => void>();
const seededThisSession = new Set<keyof DevicePrefsValues>();
let memoryOnly = false;
let displayReady = false;
let displayTimer: ReturnType<typeof setTimeout> | null = null;
let syncInstalled = false;
let channel: BroadcastChannel | null = null;
/**
 * Stamp of the last write this window accepted. Concurrent windows write the
 * same key, and localStorage has no compare-and-swap, so a snapshot that
 * arrives late must not overwrite a newer one. Revision is wall-clock based;
 * the source id only breaks ties inside the same millisecond.
 */
let revision = 0;
let revisionSource = '';
const sourceId =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);

interface PersistedDevicePrefs {
  values: DevicePrefsValues;
  revision: number;
  source: string;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function isLocale(value: unknown): value is AppLocale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

function normalizeValues(raw: unknown): DevicePrefsValues {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const input = raw as Record<string, unknown>;
  const next: DevicePrefsValues = {};
  if (isLocale(input.locale)) next.locale = input.locale;
  if (input.appearance !== undefined) next.appearance = normalizeAppearance(input.appearance);
  if (input.display !== undefined) next.display = normalizeDisplay(input.display);
  if (input.notifications !== undefined) {
    next.notifications = normalizeNotifications(input.notifications);
  }
  if (input.primaryNumberShortcutTarget !== undefined) {
    next.primaryNumberShortcutTarget = normalizeNumberShortcutTarget(input.primaryNumberShortcutTarget);
  }
  return next;
}

function sameValues(a: DevicePrefsValues, b: DevicePrefsValues): boolean {
  return FIELDS.every((field) => JSON.stringify(a[field]) === JSON.stringify(b[field]));
}

function readPersisted(): PersistedDevicePrefs | null {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(DEVICE_PREFS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      version?: unknown;
      revision?: unknown;
      source?: unknown;
      values?: unknown;
    };
    if (parsed?.version !== 1) return null;
    return {
      values: normalizeValues(parsed.values),
      revision: typeof parsed.revision === 'number' && Number.isFinite(parsed.revision) ? parsed.revision : 0,
      source: typeof parsed.source === 'string' ? parsed.source : '',
    };
  } catch {
    return null;
  }
}

function readLegacyAppearance(): AppearancePreferences | undefined {
  const store = storage();
  if (!store) return undefined;
  try {
    const raw = store.getItem(LEGACY_APPEARANCE_KEY);
    if (raw) return normalizeAppearance(JSON.parse(raw));
  } catch {
    /* corrupt cache */
  }
  try {
    const theme = store.getItem(LEGACY_THEME_KEY);
    if (theme === 'light' || theme === 'dark' || theme === 'system') {
      return normalizeAppearance({ ...DEFAULT_APPEARANCE, themeMode: theme });
    }
  } catch {
    /* private mode */
  }
  return undefined;
}

function readLegacyLocale(): AppLocale | undefined {
  try {
    const raw = storage()?.getItem(LEGACY_LOCALE_KEY);
    return isLocale(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fields this window actually holds are the ones a failed persist must protect
 * from a server seed. Marking every field would also freeze untouched fields
 * that should still inherit their server default.
 */
function markKnownSeeded(): void {
  for (const field of FIELDS) {
    if (values[field] !== undefined) seededThisSession.add(field);
  }
}

function persist(): void {
  if (memoryOnly) return;
  const store = storage();
  if (!store) {
    memoryOnly = true;
    markKnownSeeded();
    return;
  }
  // Merge with disk one last time: a concurrent window may have written a
  // field this one does not know about. Values win for the same field.
  const disk = readPersisted();
  if (disk && !sameValues(values, disk.values)) values = { ...disk.values, ...values };
  const serialized = JSON.stringify({
    version: 1,
    revision,
    source: revisionSource,
    values,
  });
  try {
    if (store.getItem(DEVICE_PREFS_KEY) === serialized) return;
    store.setItem(DEVICE_PREFS_KEY, serialized);
    mirrorLegacy(store);
  } catch {
    // Private mode or quota: keep the in-memory value and stop the server from
    // seeding over a user edit in this session.
    memoryOnly = true;
    markKnownSeeded();
  }
}

/** Old clients and the first-paint boot script still read these keys. */
function mirrorLegacy(store: Storage): void {
  if (values.appearance) {
    try {
      store.setItem(LEGACY_APPEARANCE_KEY, JSON.stringify(values.appearance));
      store.setItem(LEGACY_THEME_KEY, values.appearance.themeMode);
    } catch {
      /* best effort */
    }
  }
  if (values.locale) {
    try {
      store.setItem(LEGACY_LOCALE_KEY, values.locale);
    } catch {
      /* best effort */
    }
  }
}

function refreshSnapshot(): void {
  snapshot = { values: { ...values } };
  for (const listener of listeners) listener();
}

function updateDisplayReady(): void {
  if (displayReady) return;
  if (values.display !== undefined) {
    displayReady = true;
    if (displayTimer) {
      clearTimeout(displayTimer);
      displayTimer = null;
    }
  }
}

function broadcastState(): void {
  if (!channel) return;
  try {
    channel.postMessage({ source: sourceId, revision, values });
  } catch {
    /* closed channel */
  }
}

/** Order two writes: revision first, source id only breaks a same-ms tie. */
function compareStamp(
  incomingRevision: number,
  incomingSource: string,
  currentRevision: number,
  currentSource: string,
): number {
  if (incomingRevision !== currentRevision) {
    return incomingRevision > currentRevision ? 1 : -1;
  }
  if (incomingSource === currentSource) return 0;
  return incomingSource > currentSource ? 1 : -1;
}

function nextRevision(floor: number): number {
  return Math.max(Date.now(), revision + 1, floor + 1);
}

function commit(next: DevicePrefsValues): void {
  // Field-level merge with what is already on disk: two windows editing
  // different settings can both be one broadcast behind, and the one that
  // wrote first must not be dropped. There is no delete operation, so a field
  // absent from `next` means "this window does not know it", not "remove it".
  const disk = readPersisted();
  const merged = { ...(disk?.values ?? {}), ...next };
  if (sameValues(values, merged)) {
    // Memory is already right, but a concurrent write may have dropped a
    // field from disk. Rewrite the merged copy under our stamp.
    if (disk && !sameValues(disk.values, merged)) persist();
    return;
  }
  values = merged;
  revision = nextRevision(disk?.revision ?? 0);
  revisionSource = sourceId;
  persist();
  updateDisplayReady();
  refreshSnapshot();
  broadcastState();
}

function applyExternal(incoming: PersistedDevicePrefs): void {
  const order = compareStamp(incoming.revision, incoming.source, revision, revisionSource);
  if (order === 0) return;
  if (order < 0) {
    // A late snapshot from a window that read disk before our write. Its own
    // write may have dropped one of our fields; rewrite ours to repair disk,
    // while the newer stamp keeps both windows convergent.
    persist();
    return;
  }
  const disk = readPersisted();
  // Newer fields win; this window and the disk fill in fields the sender did
  // not know about. Since there is no delete, filling is always safe.
  values = { ...(disk?.values ?? {}), ...values, ...incoming.values };
  revision = incoming.revision;
  revisionSource = incoming.source;
  persist();
  updateDisplayReady();
  refreshSnapshot();
}

function onStorage(event: StorageEvent): void {
  if (event.key === DEVICE_PREFS_KEY) {
    const persisted = readPersisted();
    if (persisted) applyExternal(persisted);
    return;
  }
  if (event.key === LEGACY_APPEARANCE_KEY || event.key === LEGACY_THEME_KEY) {
    const legacy = readLegacyAppearance();
    if (!legacy) return;
    if (sameValues(values, { ...values, appearance: legacy })) return;
    commit({ ...values, appearance: legacy });
    return;
  }
  if (event.key === LEGACY_LOCALE_KEY) {
    const legacy = readLegacyLocale();
    if (!legacy || legacy === values.locale) return;
    commit({ ...values, locale: legacy });
  }
}

function installSync(): void {
  if (syncInstalled || typeof window === 'undefined') return;
  syncInstalled = true;
  window.addEventListener('storage', onStorage);
  try {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (event: MessageEvent<{ source?: unknown; revision?: unknown; values?: unknown }>) => {
      const data = event.data;
      if (data?.source === sourceId) return;
      applyExternal({
        values: normalizeValues(data?.values),
        revision: typeof data?.revision === 'number' && Number.isFinite(data.revision) ? data.revision : 0,
        source: typeof data?.source === 'string' ? data.source : '',
      });
    };
  } catch {
    channel = null;
  }
}

function initialize(): void {
  if (initialized) return;
  initialized = true;
  const stored = readPersisted();
  values = stored?.values ?? {};
  revision = stored?.revision ?? 0;
  revisionSource = stored?.source ?? '';
  let changed = false;
  // Field-level fallback: a store may exist but have been written before one
  // of the legacy fields was migrated.
  if (values.appearance === undefined) {
    const legacy = readLegacyAppearance();
    if (legacy) {
      values.appearance = legacy;
      changed = true;
    }
  }
  if (values.locale === undefined) {
    const legacy = readLegacyLocale();
    if (legacy) {
      values.locale = legacy;
      changed = true;
    }
  }
  if (changed) {
    revision = nextRevision(0);
    revisionSource = sourceId;
    persist();
  }
  snapshot = { values: { ...values } };
  installSync();
}

function commitField<K extends keyof DevicePrefsValues>(key: K, value: DevicePrefsValues[K]): void {
  seededThisSession.add(key);
  commit({ ...values, [key]: value });
}

export function getDevicePrefsSnapshot(): DevicePrefsSnapshot {
  initialize();
  return snapshot;
}

export function subscribeDevicePrefs(listener: () => void): () => void {
  initialize();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setLocalePreference(locale: AppLocale): void {
  initialize();
  commitField('locale', locale);
}

export function setAppearance(next: AppearancePreferences): void {
  initialize();
  commitField('appearance', normalizeAppearance(next));
}

export function setDisplay(next: DisplayPreferences): void {
  initialize();
  commitField('display', normalizeDisplay(next));
}

export function updateDisplay(patch: Partial<DisplayPreferences>): void {
  initialize();
  setDisplay({ ...(values.display ?? DEFAULT_DISPLAY), ...patch });
}

export function setNotifications(next: NotificationPreferences): void {
  initialize();
  commitField('notifications', normalizeNotifications(next));
}

export function updateNotifications(patch: Partial<NotificationPreferences>): void {
  initialize();
  setNotifications({ ...(values.notifications ?? DEFAULT_NOTIFICATIONS), ...patch });
}

export function setPrimaryNumberShortcutTarget(target: NumberShortcutTarget): void {
  initialize();
  commitField('primaryNumberShortcutTarget', normalizeNumberShortcutTarget(target));
}

/**
 * Apply the server's device defaults to fields this device has never written.
 * Idempotent and synchronous; the caller is the web sessions layer, never the
 * protocol package.
 */
export function adoptServerDefaults(device: DeviceDefaults): void {
  initialize();
  const next: DevicePrefsValues = { ...values };
  let changed = false;
  if (device.appearance !== undefined && next.appearance === undefined && !seededThisSession.has('appearance')) {
    next.appearance = normalizeAppearance(device.appearance);
    changed = true;
  }
  if (device.display !== undefined && next.display === undefined && !seededThisSession.has('display')) {
    next.display = normalizeDisplay(device.display);
    changed = true;
  }
  if (
    device.notifications !== undefined &&
    next.notifications === undefined &&
    !seededThisSession.has('notifications')
  ) {
    next.notifications = normalizeNotifications(device.notifications);
    changed = true;
  }
  if (
    device.primaryNumberShortcutTarget !== undefined &&
    next.primaryNumberShortcutTarget === undefined &&
    !seededThisSession.has('primaryNumberShortcutTarget')
  ) {
    next.primaryNumberShortcutTarget = normalizeNumberShortcutTarget(device.primaryNumberShortcutTarget);
    changed = true;
  }
  if (!changed) return;
  commit(next);
}

/**
 * True once `display` is known. Starts one store-wide 800ms timer; a later
 * seed clears it, and a timeout keeps this session ready so a missing value
 * never blocks cached paint forever.
 */
export function isDeviceDisplayReady(): boolean {
  initialize();
  if (displayReady || values.display !== undefined) {
    updateDisplayReady();
    return true;
  }
  if (!displayTimer) {
    displayTimer = setTimeout(() => {
      displayTimer = null;
      displayReady = true;
      refreshSnapshot();
    }, DISPLAY_READY_TIMEOUT_MS);
  }
  return false;
}

export function resetDevicePrefsForTests(): void {
  initialized = false;
  values = {};
  snapshot = { values };
  listeners.clear();
  seededThisSession.clear();
  memoryOnly = false;
  displayReady = false;
  revision = 0;
  revisionSource = '';
  if (displayTimer) clearTimeout(displayTimer);
  displayTimer = null;
}

// Read the device copy as soon as this module is evaluated: i18n and the first
// React commit both depend on it being available synchronously.
initialize();
