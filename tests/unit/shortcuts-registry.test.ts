import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SHORTCUT_DEFINITIONS,
  SHORTCUT_IDS,
  SESSION_SLOT_IDS,
  combosEqual,
  effectiveShortcuts,
  findShortcutConflict,
  formatCombo,
  getShortcutDefinition,
  isBindableCombo,
  isReservedCombo,
  matchesKeyboardEvent,
  normalizeShortcutOverrides,
  scopesOverlap,
  type ShortcutCombo,
  type ShortcutId,
} from '../../web/src/shortcuts/registry.ts';

/** A keydown as the browser would report it on a US layout. */
function key(code: string, value: string, modifiers: Partial<Record<'meta' | 'ctrl' | 'alt' | 'shift', boolean>> = {}) {
  return {
    code,
    key: value,
    metaKey: Boolean(modifiers.meta),
    ctrlKey: Boolean(modifiers.ctrl),
    altKey: Boolean(modifiers.alt),
    shiftKey: Boolean(modifiers.shift),
  };
}

function comboFor(id: ShortcutId, overrides = {}, platform: 'darwin' | 'win32' = 'darwin') {
  return effectiveShortcuts(overrides, platform).get(id) ?? null;
}

const MOD = { code: 'KeyB', meta: true, ctrl: false, alt: false, shift: false } as ShortcutCombo;

test('every id has exactly one definition and the slots cover 1–9', () => {
  assert.equal(new Set(SHORTCUT_IDS).size, SHORTCUT_IDS.length);
  assert.equal(SHORTCUT_DEFINITIONS.length, SHORTCUT_IDS.length);
  assert.equal(SESSION_SLOT_IDS.length, 9);
  for (const id of SHORTCUT_IDS) assert.equal(getShortcutDefinition(id).id, id);
});

test('defaults follow the platform modifier', () => {
  assert.equal(formatCombo(comboFor('toggle-sidebar')!, 'darwin'), '⌘B');
  assert.equal(formatCombo(comboFor('toggle-sidebar', {}, 'win32')!, 'win32'), 'Ctrl+B');
  assert.equal(formatCombo(comboFor('toggle-terminal')!, 'darwin'), '⌘J');
  assert.equal(formatCombo(comboFor('toggle-terminal', {}, 'win32')!, 'win32'), 'Ctrl+J');
  assert.equal(formatCombo(comboFor('new-chat')!, 'darwin'), '⌘N');
  // ⌘⇧Delete on macOS; the browser owns Ctrl+Shift+Delete elsewhere.
  assert.equal(formatCombo(comboFor('delete-session')!, 'darwin'), '⇧⌘Delete');
  assert.equal(formatCombo(comboFor('delete-session', {}, 'win32')!, 'win32'), 'Ctrl+Shift+Backspace');
  assert.equal(formatCombo(comboFor('find-next')!, 'darwin'), '⌘G');
  assert.equal(formatCombo(comboFor('find-previous')!, 'darwin'), '⇧⌘G');
  assert.equal(formatCombo(comboFor('mark-session-unread')!, 'darwin'), '⇧⌘U');
  assert.equal(formatCombo(comboFor('next-pending-session')!, 'darwin'), '⌥⌘G');
  assert.equal(formatCombo(comboFor('toggle-activity-view')!, 'darwin'), '⌥⌘A');
  // The workbench full screen key. ⌃⌘F and F11 belong to the OS/browser.
  assert.equal(formatCombo(comboFor('toggle-right-maximize')!, 'darwin'), '⇧⌘F');
  assert.equal(formatCombo(comboFor('toggle-right-maximize', {}, 'win32')!, 'win32'), 'Ctrl+Shift+F');
  // Ctrl+Shift+G already opens the changes panel there.
  assert.equal(formatCombo(comboFor('find-next', {}, 'win32')!, 'win32'), 'F3');
  assert.equal(formatCombo(comboFor('find-previous', {}, 'win32')!, 'win32'), 'Shift+F3');
});

test('no two defaults collide on the same platform', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const seen: { id: ShortcutId; combo: ShortcutCombo; scope: string }[] = [];
    for (const [id, combo] of effectiveShortcuts({}, platform)) {
      if (!combo) continue;
      const clash = seen.find(
        (entry) =>
          combosEqual(entry.combo, combo) && scopesOverlap(entry.scope as never, getShortcutDefinition(id).scope),
      );
      assert.equal(clash, undefined, `${platform}: ${id} collides with ${clash?.id}`);
      seen.push({ id, combo, scope: getShortcutDefinition(id).scope });
    }
  }
});

test('an override replaces the default and null unbinds', () => {
  const overrides = { 'toggle-sidebar': { ...MOD, code: 'KeyY' } };
  assert.equal(formatCombo(comboFor('toggle-sidebar', overrides)!, 'darwin'), '⌘Y');

  assert.equal(comboFor('toggle-sidebar', { 'toggle-sidebar': null }), null);
});

test('a list from an older client keeps its first valid binding', () => {
  const normalized = normalizeShortcutOverrides(
    {
      'toggle-sidebar': [
        { ...MOD, code: 'KeyY' },
        { ...MOD, code: 'KeyU' },
      ],
    },
    'darwin',
  );
  assert.equal(normalized['toggle-sidebar']?.code, 'KeyY');
});

test('a session slot default steps aside for the key the user bound', () => {
  // The slots are hidden from settings, so a visible row must win: binding
  // "toggle-sidebar" to ⌘3 takes ⌘3 away from slot 3 instead of failing.
  const overrides = { 'toggle-sidebar': { ...MOD, code: 'Digit3' } };
  assert.equal(comboFor('switch-session-3', overrides), null);
  assert.notEqual(comboFor('switch-session-4', overrides), null);
  // ...and the settings page must not report a conflict against a hidden row.
  assert.equal(findShortcutConflict('toggle-sidebar', { ...MOD, code: 'Digit3' }, {}, 'darwin'), null);
});

test('conflicts name the shortcut that already owns the combo', () => {
  const taken = { ...MOD, code: 'KeyN' };
  assert.equal(findShortcutConflict('toggle-sidebar', taken, {}, 'darwin'), 'new-chat');
  // The same combo in an unrelated slot is still a conflict: both fire.
  assert.equal(findShortcutConflict('open-files', taken, {}, 'darwin'), 'new-chat');
  // Its own current binding is not a conflict with itself.
  assert.equal(findShortcutConflict('toggle-sidebar', MOD, {}, 'darwin'), null);
});

test('reserved and unbindable combos are refused', () => {
  assert.equal(isReservedCombo({ ...MOD, code: 'KeyC' }, 'darwin'), true); // Edit menu
  assert.equal(isReservedCombo({ ...MOD, code: 'KeyR' }, 'darwin'), true); // View menu reload
  assert.equal(isReservedCombo({ ...MOD, code: 'KeyJ' }, 'darwin'), false);
  assert.equal(isReservedCombo({ ...MOD, code: 'KeyG' }, 'darwin'), false);
  assert.equal(isReservedCombo({ ...MOD, code: 'KeyU', shift: true }, 'darwin'), false);
  assert.equal(isReservedCombo({ ...MOD, code: 'KeyA', alt: true }, 'darwin'), false);
  assert.equal(isReservedCombo({ code: 'KeyC', ctrl: true, meta: false, alt: false, shift: false }, 'win32'), true);

  assert.equal(isBindableCombo({ ...MOD, code: 'KeyJ' }, 'darwin'), true);
  // A bare letter would be typed into the composer.
  assert.equal(isBindableCombo({ code: 'KeyJ', meta: false, ctrl: false, alt: false, shift: false }, 'darwin'), false);
  // Shift+Tab is the permission cycle; Shift+A is just a capital letter.
  assert.equal(isBindableCombo({ code: 'Tab', meta: false, ctrl: false, alt: false, shift: true }, 'darwin'), true);
  assert.equal(isBindableCombo({ code: 'KeyA', meta: false, ctrl: false, alt: false, shift: true }, 'darwin'), false);
});

test('normalizing drops what cannot work and keeps an explicit unbind', () => {
  const normalized = normalizeShortcutOverrides(
    {
      'toggle-sidebar': { code: 'KeyJ', meta: true, ctrl: false, alt: false, shift: false },
      'toggle-right': null,
      'no-such-shortcut': { code: 'KeyK', meta: true, ctrl: false, alt: false, shift: false },
      'open-files': { code: 'KeyC', meta: true, ctrl: false, alt: false, shift: false },
      'new-chat': { code: 'MetaLeft', meta: true, ctrl: false, alt: false, shift: false },
    },
    'darwin',
  );
  assert.equal(normalized['toggle-sidebar']?.code, 'KeyJ');
  assert.equal(normalized['toggle-right'], null);
  assert.equal(normalized['no-such-shortcut'], undefined);
  assert.equal(normalized['open-files'], undefined, 'reserved combo must not be stored');
  assert.equal(normalized['new-chat'], undefined, 'a modifier-only code is not a key');
});

test('matching is exact on a US layout', () => {
  const sidebar = comboFor('toggle-sidebar')!;
  assert.equal(matchesKeyboardEvent(key('KeyB', 'b', { meta: true }), sidebar), true);
  // ⇧⌘B is not the sidebar binding; the right pane uses ⌥⌘B.
  assert.equal(matchesKeyboardEvent(key('KeyB', 'B', { meta: true, shift: true }), sidebar), false);
  assert.equal(matchesKeyboardEvent(key('KeyB', 'b', { ctrl: true }), sidebar), false);
});

test('a Shift the layout requires does not break digits or punctuation', () => {
  const slot1 = comboFor('switch-session-1')!;
  const help = comboFor('shortcut-help')!;

  // AZERTY: the number row is unshifted `&é"'(`, so ⌘1 arrives with Shift.
  assert.equal(matchesKeyboardEvent(key('Digit1', '1', { meta: true, shift: true }), slot1), true);
  // German: `/` is Shift+7, so ⌘/ arrives with Shift.
  assert.equal(matchesKeyboardEvent(key('Slash', '/', { meta: true, shift: true }), help), true);

  // ...but a different character on the same physical key is still a miss:
  // ⇧⌘1 is `!` on a US layout, not the first slot.
  assert.equal(matchesKeyboardEvent(key('Digit1', '!', { meta: true, shift: true }), slot1), false);
  assert.equal(matchesKeyboardEvent(key('Slash', '?', { meta: true, shift: true }), help), false);
});

test('letters keep the strict Shift compare', () => {
  // The relaxation must not leak to letters, or ⇧⌘N would fire ⌘N too.
  const newChat = comboFor('new-chat')!;
  assert.equal(matchesKeyboardEvent(key('KeyN', 'N', { meta: true, shift: true }), newChat), false);
});

test('formatting uses Apple symbols on macOS and words elsewhere', () => {
  const combo: ShortcutCombo = {
    code: 'KeyB',
    meta: true,
    ctrl: false,
    alt: false,
    shift: true,
  };
  assert.equal(formatCombo(combo, 'darwin'), '⇧⌘B');
  // The Windows/Linux default carries Ctrl, not Meta (which is the Win key).
  assert.equal(
    formatCombo({ code: 'KeyB', meta: false, ctrl: true, alt: false, shift: true }, 'win32'),
    'Ctrl+Shift+B',
  );
  assert.equal(formatCombo({ code: 'Comma', meta: true, ctrl: false, alt: false, shift: false }, 'darwin'), '⌘,');
  assert.equal(formatCombo({ code: 'Digit3', meta: true, ctrl: false, alt: false, shift: false }, 'darwin'), '⌘3');
});
