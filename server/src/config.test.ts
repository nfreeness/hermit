import assert from 'node:assert/strict';
import test from 'node:test';
import { THEME_FAMILIES } from '@hermit/protocol';
import {
  normalizeAppearance,
  normalizeDisplay,
  normalizeHiddenProjects,
  normalizeNotifications,
  normalizeProjectVisibility,
  normalizeShortcuts,
} from './config.js';

test('theme family keeps known ids and falls back for unknown values', () => {
  for (const family of THEME_FAMILIES) {
    assert.equal(normalizeAppearance({ themeFamily: family }).themeFamily, family);
  }
  assert.equal(normalizeAppearance({ themeFamily: 'neon' }).themeFamily, 'graphite');
  assert.equal(normalizeAppearance(undefined).themeFamily, 'graphite');
});

test('display preferences default to the standard timeline when absent', () => {
  // Older configs predate `display`; the default is the folded timeline, so a
  // missing value must not silently switch every turn back to full detail.
  assert.deepEqual(normalizeDisplay(undefined), {
    timeline: 'standard',
    foldedReplies: 'final',
    showInternalEvents: false,
    sidebarRuntimeIcons: true,
  });
  assert.deepEqual(normalizeDisplay({}), {
    timeline: 'standard',
    foldedReplies: 'final',
    showInternalEvents: false,
    sidebarRuntimeIcons: true,
  });
});

test('display preferences keep an explicit timeline level', () => {
  for (const timeline of ['concise', 'standard', 'detailed'] as const) {
    assert.deepEqual(normalizeDisplay({ timeline }).timeline, timeline);
  }
});

test('the old compact switch migrates to a timeline level', () => {
  // `compact: false` meant "always expanded", which is the detailed level;
  // `true` matched the standard one. A reader must not lose that choice.
  assert.equal(normalizeDisplay({ compact: false }).timeline, 'detailed');
  assert.equal(normalizeDisplay({ compact: true }).timeline, 'standard');
  // An explicit level wins over the legacy field.
  assert.equal(normalizeDisplay({ compact: false, timeline: 'concise' }).timeline, 'concise');
});

test('display preferences ignore invalid values', () => {
  assert.equal(normalizeDisplay({ timeline: 'everything' }).timeline, 'standard');
  assert.equal(normalizeDisplay({ compact: 'yes' }).timeline, 'standard');
  assert.equal(normalizeDisplay({ compact: 0 }).timeline, 'standard');
  assert.equal(normalizeDisplay(null).timeline, 'standard');
});

test('folded replies default to the final answer and keep an explicit choice', () => {
  assert.equal(normalizeDisplay({}).foldedReplies, 'final');
  assert.equal(normalizeDisplay({ foldedReplies: 'all' }).foldedReplies, 'all');
  assert.equal(normalizeDisplay({ foldedReplies: 'final' }).foldedReplies, 'final');
  assert.equal(normalizeDisplay({ foldedReplies: 'some' }).foldedReplies, 'final');
  assert.equal(normalizeDisplay(null).foldedReplies, 'final');
});

test('internal events are off unless explicitly enabled', () => {
  assert.equal(normalizeDisplay({}).showInternalEvents, false);
  assert.equal(normalizeDisplay({ showInternalEvents: true }).showInternalEvents, true);
  assert.equal(normalizeDisplay({ showInternalEvents: 'yes' }).showInternalEvents, false);
});

test('sidebar runtime icons default to on and keep an explicit choice', () => {
  assert.equal(normalizeDisplay({}).sidebarRuntimeIcons, true);
  assert.equal(normalizeDisplay({ sidebarRuntimeIcons: false }).sidebarRuntimeIcons, false);
  assert.equal(normalizeDisplay({ sidebarRuntimeIcons: true }).sidebarRuntimeIcons, true);
  assert.equal(normalizeDisplay({ sidebarRuntimeIcons: 'no' }).sidebarRuntimeIcons, true);
  assert.equal(normalizeDisplay(null).sidebarRuntimeIcons, true);
});

test('old notification preferences gain the new switches instead of losing them', () => {
  // A config written before `needsReply`/`errors` existed must not turn the new
  // alerts off, and must not drop the user's existing choices.
  assert.deepEqual(normalizeNotifications({ sound: false, system: true }), {
    sound: false,
    system: true,
    needsReply: true,
    done: true,
    errors: true,
  });
});

test('notification switches keep explicit false', () => {
  assert.deepEqual(
    normalizeNotifications({ sound: true, system: false, needsReply: false, done: false, errors: false }),
    { sound: true, system: false, needsReply: false, done: false, errors: false },
  );
});

test('shortcut overrides keep only bindable shapes', () => {
  const normalized = normalizeShortcuts({
    'new-chat': { code: 'KeyN', meta: true, ctrl: false, alt: false, shift: false },
    'toggle-sidebar': null,
    // Malformed: no code.
    'toggle-right': { meta: true },
    // Not a key code; would make matching impossible.
    'open-files': { code: 'not a code', meta: true },
    // Unknown id shapes are structurally fine; the renderer's registry drops
    // them on read, but the server keeps the write honest.
    'future-shortcut': { code: 'KeyK', meta: true, ctrl: true },
    // Invalid id characters never reach disk.
    'Bad Id': { code: 'KeyJ', meta: true },
  });

  assert.deepEqual(normalized['new-chat'], {
    code: 'KeyN',
    meta: true,
    ctrl: false,
    alt: false,
    shift: false,
  });
  assert.equal(normalized['toggle-sidebar'], null);
  assert.equal(normalized['toggle-right'], undefined);
  assert.equal(normalized['open-files'], undefined);
  assert.equal(normalized['future-shortcut']?.code, 'KeyK');
  assert.equal(normalized['Bad Id'], undefined);
});

test('an older list keeps its first valid binding', () => {
  const normalized = normalizeShortcuts({
    'toggle-sidebar': [
      { code: 'KeyJ', meta: true },
      { code: 'KeyK', meta: true },
    ],
  });
  assert.equal(normalized['toggle-sidebar']?.code, 'KeyJ');
});

test('shortcut overrides are bounded', () => {
  const huge: Record<string, unknown> = {};
  for (let index = 0; index < 300; index += 1) {
    huge[`slot-${index}`] = { code: 'KeyA', meta: true };
  }
  assert.ok(Object.keys(normalizeShortcuts(huge)).length <= 128);
});

test('a non-object shortcut value cannot break preferences', () => {
  assert.deepEqual(normalizeShortcuts(null), {});
  assert.deepEqual(normalizeShortcuts('nope'), {});
  assert.deepEqual(normalizeShortcuts([1, 2, 3]), {});
});

test('project visibility defaults to the claimed-only view', () => {
  // A config written before discovery existed must not silently start listing
  // every directory Claude Code ever ran in.
  assert.equal(normalizeProjectVisibility(undefined), 'manual');
  assert.equal(normalizeProjectVisibility('all'), 'all');
  assert.equal(normalizeProjectVisibility('manual'), 'manual');
  assert.equal(normalizeProjectVisibility('everything'), 'manual');
});

test('hidden projects keep absolute paths only, deduplicated', () => {
  assert.deepEqual(normalizeHiddenProjects(['/a', '/a', 'relative', '', 42]), ['/a']);
  assert.deepEqual(normalizeHiddenProjects(null), []);
  assert.deepEqual(normalizeHiddenProjects('nope'), []);
});
