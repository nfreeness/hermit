import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isAnyWindowFocused,
  isSessionWatched,
  parsePresence,
  prunePresence,
  STALE_MS,
  type PresenceMap,
} from '../../web/src/state/presenceCore.ts';

const NOW = 1_000_000;

function entry(overrides: Partial<PresenceMap[string]> = {}) {
  return {
    sessionId: 'a',
    view: 'chat',
    visible: true,
    focused: true,
    at: NOW,
    ...overrides,
  };
}

test('malformed presence entries are ignored', () => {
  assert.deepEqual(parsePresence(null), {});
  assert.deepEqual(parsePresence([]), {});
  assert.deepEqual(parsePresence({ a: { at: 'soon' }, b: { at: NOW } }), {
    b: { sessionId: null, view: 'chat', visible: false, focused: false, at: NOW },
  });
});

test('a window that stopped heartbeating does not vote', () => {
  const map: PresenceMap = {
    old: entry({ at: NOW - STALE_MS - 1 }),
    live: entry({ at: NOW - STALE_MS }),
  };
  assert.deepEqual(Object.keys(prunePresence(map, NOW)), ['live']);
});

test('watching requires the conversation, the chat view, visibility and focus', () => {
  assert.equal(isSessionWatched({ w: entry() }, 'a', NOW), true);
  assert.equal(isSessionWatched({ w: entry({ sessionId: 'b' }) }, 'a', NOW), false);
  assert.equal(isSessionWatched({ w: entry({ view: 'settings' }) }, 'a', NOW), false);
  assert.equal(isSessionWatched({ w: entry({ visible: false }) }, 'a', NOW), false);
  assert.equal(isSessionWatched({ w: entry({ focused: false }) }, 'a', NOW), false);
});

test('any focused window suppresses system notifications', () => {
  assert.equal(isAnyWindowFocused({ w: entry() }, NOW), true);
  assert.equal(isAnyWindowFocused({ w: entry({ focused: false }) }, NOW), false);
  assert.equal(isAnyWindowFocused({ w: entry({ at: NOW - STALE_MS - 1 }) }, NOW), false);
});
