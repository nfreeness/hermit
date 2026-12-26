import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeStorage } from './fakeStorage.ts';

type GlobalWithStorage = typeof globalThis & { localStorage?: Storage };

const globalStore = globalThis as GlobalWithStorage;

function install(initial: Record<string, string> = {}): ReturnType<typeof fakeStorage> {
  const storage = fakeStorage(initial);
  globalStore.localStorage = storage as unknown as Storage;
  return storage;
}

async function loadStore() {
  const store = await import('../../web/src/prefs/store.ts');
  store.resetDevicePrefsForTests();
  return store;
}

test('migrates legacy appearance and locale into the device store', async () => {
  const storage = install({
    'hermit.appearance.v1': JSON.stringify({
      themeFamily: 'clay',
      themeMode: 'dark',
      uiFontSize: 15,
      codeFontSize: 18,
    }),
    'hermit.locale.v1': 'en',
  });
  const store = await loadStore();
  const values = store.getDevicePrefsSnapshot().values;
  assert.deepEqual(values.appearance, {
    themeFamily: 'clay',
    themeMode: 'dark',
    uiFontSize: 15,
    codeFontSize: 18,
  });
  assert.equal(values.locale, 'en');
  assert.ok(storage.getItem(store.DEVICE_PREFS_KEY), 'writes the new key during migration');
});

test('adopts server defaults once per field and never over a local edit', async () => {
  install();
  const store = await loadStore();
  store.setDisplay({
    timeline: 'concise',
    foldedReplies: 'final',
    showInternalEvents: false,
    sidebarRuntimeIcons: true,
  });
  store.adoptServerDefaults({
    appearance: {
      themeFamily: 'clay',
      themeMode: 'dark',
      uiFontSize: 16,
      codeFontSize: 20,
    },
    display: { timeline: 'detailed', foldedReplies: 'final', showInternalEvents: true, sidebarRuntimeIcons: true },
    notifications: {
      sound: false,
      system: false,
      needsReply: false,
      done: false,
      errors: false,
    },
    primaryNumberShortcutTarget: 'tabs',
  });

  const values = store.getDevicePrefsSnapshot().values;
  assert.equal(values.display?.timeline, 'concise', 'local display wins');
  assert.equal(values.appearance?.themeFamily, 'clay', 'missing appearance is seeded');
  assert.equal(values.notifications?.sound, false);
  assert.equal(values.primaryNumberShortcutTarget, 'tabs');

  // A later server value may not overwrite a field the device already owns.
  store.adoptServerDefaults({
    appearance: {
      themeFamily: 'graphite',
      themeMode: 'light',
      uiFontSize: 11,
      codeFontSize: 8,
    },
    notifications: {
      sound: true,
      system: true,
      needsReply: true,
      done: true,
      errors: true,
    },
  });
  const after = store.getDevicePrefsSnapshot().values;
  assert.equal(after.appearance?.themeFamily, 'clay');
  assert.equal(after.notifications?.sound, false);
});

test('a write keeps a field another window stored after this one loaded', async () => {
  const storage = install();
  const store = await loadStore();
  // The other window knows only the locale; this one has not heard yet.
  storage.setItem(store.DEVICE_PREFS_KEY, JSON.stringify({ version: 1, values: { locale: 'en' } }));
  store.setDisplay({
    timeline: 'detailed',
    foldedReplies: 'final',
    showInternalEvents: false,
    sidebarRuntimeIcons: true,
  });

  const written = JSON.parse(storage.getItem(store.DEVICE_PREFS_KEY) ?? '{}') as {
    values: Record<string, unknown>;
  };
  assert.equal(written.values.locale, 'en');
  assert.deepEqual(written.values.display, {
    timeline: 'detailed',
    foldedReplies: 'final',
    showInternalEvents: false,
    sidebarRuntimeIcons: true,
  });
  assert.equal(store.getDevicePrefsSnapshot().values.locale, 'en');
});

test('keeps working in memory when localStorage writes fail', async () => {
  const storage = fakeStorage();
  storage.setItem = () => {
    throw new Error('quota');
  };
  globalStore.localStorage = storage as unknown as Storage;
  const store = await loadStore();

  store.setNotifications({
    sound: false,
    system: false,
    needsReply: true,
    done: true,
    errors: true,
  });
  assert.equal(store.getDevicePrefsSnapshot().values.notifications?.sound, false);

  // The failed persist must not let a later seed overwrite the user's edit.
  store.adoptServerDefaults({
    notifications: {
      sound: true,
      system: true,
      needsReply: true,
      done: true,
      errors: true,
    },
  });
  assert.equal(store.getDevicePrefsSnapshot().values.notifications?.sound, false);

  // Only fields this window actually holds are protected. A field it never
  // touched still inherits the server default for this session.
  store.adoptServerDefaults({
    display: { timeline: 'detailed', foldedReplies: 'final', showInternalEvents: true, sidebarRuntimeIcons: true },
  });
  assert.equal(store.getDevicePrefsSnapshot().values.display?.timeline, 'detailed');
});

test('display readiness is true once a display value exists', async () => {
  install();
  const store = await loadStore();
  store.setDisplay({
    timeline: 'detailed',
    foldedReplies: 'final',
    showInternalEvents: false,
    sidebarRuntimeIcons: true,
  });
  assert.equal(store.isDeviceDisplayReady(), true);
});

test('display readiness falls back after the one-shot timeout', async (t) => {
  install();
  const store = await loadStore();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(store.isDeviceDisplayReady(), false);
  t.mock.timers.tick(800);
  assert.equal(store.isDeviceDisplayReady(), true);
  // Fixed for this session: a later mount must not wait again.
  assert.equal(store.isDeviceDisplayReady(), true);
  t.mock.timers.reset();
});
