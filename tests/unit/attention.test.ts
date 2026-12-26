import assert from 'node:assert/strict';
import test from 'node:test';
import {
  attentionSessionIds,
  hiddenGroupAttention,
  invisibleSessionIds,
  isExternalWaiting,
  isUnseenExternalWaiting,
  notificationGate,
  sessionStatus,
} from '../../web/src/state/attention.ts';

const base = {
  sessionId: 'a',
  activeSessionId: 'a',
  view: 'chat' as const,
  documentHidden: false,
  windowBlurred: false,
};

function session(id: string, extra: Record<string, unknown> = {}) {
  return { id, ...extra } as unknown as import('@hermit/protocol').SessionSummary;
}

test('watching a conversation is not worth interrupting', () => {
  assert.deepEqual(notificationGate(base), { hidden: false, away: false });
});

test('being on the settings page counts as not looking', () => {
  // The transcript is unmounted while settings is open, so the result is not
  // on screen even though the session is still the active one.
  assert.deepEqual(notificationGate({ ...base, view: 'settings' }), {
    hidden: false,
    away: true,
  });
});

test('a phone conversation list is not reading the active transcript', () => {
  // The chat view stays selected underneath the list on a phone, but the
  // transcript is unmounted: the reader is not looking at the conversation.
  assert.deepEqual(notificationGate({ ...base, transcriptVisible: false }), {
    hidden: false,
    away: true,
  });
});

test('another conversation only earns a chime, not a toast', () => {
  assert.deepEqual(notificationGate({ ...base, sessionId: 'b' }), {
    hidden: false,
    away: true,
  });
});

test('a background window earns both', () => {
  assert.deepEqual(notificationGate({ ...base, documentHidden: true }), {
    hidden: true,
    away: true,
  });
  assert.deepEqual(notificationGate({ ...base, windowBlurred: true }), {
    hidden: true,
    away: true,
  });
});

test('a run without a session is watched when nothing else is open', () => {
  assert.equal(notificationGate({ ...base, sessionId: null, activeSessionId: null }).away, false);
  assert.equal(notificationGate({ ...base, sessionId: null }).away, true);
});

test('attention is a set of conversations, not a sum of requests', () => {
  const ids = attentionSessionIds({
    sessions: [session('a'), session('b'), session('c')],
    unread: ['a', 'b'],
    // Two pending questions in `b` is still one place to go.
    pendingCounts: { b: 2, c: 1, d: 0 },
    running: new Set(),
    invisible: new Set(),
  });
  assert.deepEqual(ids.sort(), ['a', 'b', 'c']);
});

test('conversations the sidebar cannot show never hold the badge', () => {
  const ids = attentionSessionIds({
    sessions: [session('archived'), session('live'), session('gone')],
    unread: ['archived', 'live'],
    pendingCounts: { archived: 3, gone: 1 },
    running: new Set(),
    invisible: new Set(['archived', 'gone']),
  });
  assert.deepEqual(ids, ['live']);
});

test('a running turn is not attention, unless it is also waiting', () => {
  const ids = attentionSessionIds({
    sessions: [session('running'), session('waiting')],
    unread: ['running', 'waiting'],
    pendingCounts: { waiting: 1 },
    running: new Set(['running', 'waiting']),
    invisible: new Set(),
  });
  assert.deepEqual(ids, ['waiting']);
});

test('marks that arrive before their session is listed still count', () => {
  // The read model can lag, and a visibility filter can drop a project from
  // the list while its mark is already known. Neither should under-count the
  // badge the user sees.
  const ids = attentionSessionIds({
    sessions: [session('listed')],
    unread: ['late'],
    pendingCounts: { waiting: 1, listed: 0 },
    running: new Set(),
    invisible: new Set(),
  });
  assert.deepEqual(ids.sort(), ['late', 'waiting']);
});

test('an unlisted id follows the same priority and visibility rules', () => {
  const ids = attentionSessionIds({
    sessions: [],
    unread: ['running', 'hidden'],
    pendingCounts: { waiting: 1 },
    running: new Set(['running', 'waiting']),
    invisible: new Set(['hidden']),
  });
  // Pending beats running; a hidden unread id points at nothing.
  assert.deepEqual(ids, ['waiting']);
});

test('only an interactive external writer is waiting', () => {
  assert.equal(isExternalWaiting(session('a', { held: true, heldBy: 'terminal' })), true);
  assert.equal(isExternalWaiting(session('a', { held: true, heldBy: 'desktop' })), true);
  // SDK rows cannot distinguish Hermit from another SDK app.
  assert.equal(isExternalWaiting(session('a', { held: true, heldBy: 'hermit' })), false);
  assert.equal(isExternalWaiting(session('a', { held: true, running: true })), false);
  assert.equal(isExternalWaiting(session('a', { held: true })), false);
});

test('an acknowledged waiting episode is no longer a reminder', () => {
  const waiting = { held: true, heldBy: 'terminal', waitingEpisode: '42:100:x' };
  // The status line and the turn fold still see waiting; only the reminder
  // layer goes quiet.
  assert.equal(isExternalWaiting(session('a', waiting)), true);
  assert.equal(isUnseenExternalWaiting(session('a', waiting)), true);
  assert.equal(isUnseenExternalWaiting(session('a', { ...waiting, waitingAcked: true })), false);
  // A prompt the user has not seen asks for attention again.
  assert.equal(isUnseenExternalWaiting(session('a', { held: true, heldBy: 'terminal' })), true);
});

test('control does not add or remove the legacy waiting reminder', () => {
  // The reminder layer keeps reading the compatibility fields; a control-only
  // summary is not treated as an interactive wait, and the old wait still is.
  const controlOnly = session('a', {
    control: { holder: 'external', phase: 'waiting', revision: 'r' },
  });
  assert.equal(isExternalWaiting(controlOnly), false);
  assert.equal(isUnseenExternalWaiting(controlOnly), false);

  const waiting = session('a', {
    held: true,
    heldBy: 'terminal',
    control: { holder: 'external', phase: 'waiting', revision: 'r' },
  });
  assert.equal(isExternalWaiting(waiting), true);
  assert.equal(isUnseenExternalWaiting(waiting), true);
});

test('an acknowledged external wait leaves the badge and title count', () => {
  const waiting = {
    held: true,
    heldBy: 'terminal',
    waitingEpisode: '42:100:x',
    waitingAcked: true,
  };
  const ids = attentionSessionIds({
    sessions: [
      session('seen', waiting),
      session('unseen', {
        held: true,
        heldBy: 'terminal',
        waitingEpisode: '43:200:y',
      }),
    ],
    unread: [],
    pendingCounts: {},
    running: new Set(),
    invisible: new Set(),
  });
  assert.deepEqual(ids, ['unseen']);
});

test('one state slot, in priority order', () => {
  assert.equal(sessionStatus({ waiting: true, running: true, queued: true, unread: true }), 'waiting');
  assert.equal(sessionStatus({ waiting: false, running: true, queued: true, unread: true }), 'running');
  assert.equal(sessionStatus({ waiting: false, running: false, queued: true, unread: true }), 'queued');
  assert.equal(sessionStatus({ waiting: false, running: false, queued: false, unread: true }), 'unread');
  assert.equal(sessionStatus({ waiting: false, running: false, queued: false, unread: false }), 'idle');
});

test('invisible ids are the ones the sidebar does not render', () => {
  const hidden = invisibleSessionIds(['a', 'b', 'c'], ['a']);
  assert.deepEqual([...hidden].sort(), ['b', 'c']);
  assert.equal(invisibleSessionIds(['a'], ['a', 'b']).size, 0);
});

test('a group badge only reports the rows it is hiding', () => {
  const input = { unread: new Set(['a', 'b']), pending: {}, running: new Set<string>() };
  assert.equal(hiddenGroupAttention([session('a'), session('b')], input), 'unread');
  // Nothing hidden, nothing to badge: a visible row already carries its dot.
  assert.equal(hiddenGroupAttention([], input), null);
  assert.equal(hiddenGroupAttention([session('c')], input), null);
});

test('waiting outranks unread inside the hidden tail', () => {
  const input = {
    unread: new Set(['a', 'b']),
    pending: { b: 1 },
    running: new Set<string>(),
  };
  // Order must not matter: the actionable state wins wherever it sits.
  assert.equal(hiddenGroupAttention([session('a'), session('b')], input), 'waiting');
  assert.equal(hiddenGroupAttention([session('b'), session('a')], input), 'waiting');
});

test('a running writer never becomes a group badge it would not show', () => {
  // The expanded row shows a spinner instead of the unread dot, so the head
  // above must not claim a dot the list itself would not draw.
  const input = {
    unread: new Set(['running']),
    pending: {},
    running: new Set(['running']),
  };
  assert.equal(hiddenGroupAttention([session('running')], input), null);
  // Pending beats running, exactly as on the row.
  assert.equal(hiddenGroupAttention([session('running')], { ...input, pending: { running: 1 } }), 'waiting');
});

test('the hidden tail reads only the resolved running set, not the legacy summary flag', () => {
  const legacy = session('legacy', { running: true });
  // Not in the set: the row is unread, so the collapsed head still reports it.
  assert.equal(
    hiddenGroupAttention([legacy], { unread: new Set(['legacy']), pending: {}, running: new Set() }),
    'unread',
  );
  // Pending still outranks a resolved running member.
  assert.equal(
    hiddenGroupAttention([session('live'), session('ask')], {
      unread: new Set(['live', 'ask']),
      pending: { ask: 1 },
      running: new Set(['live']),
    }),
    'waiting',
  );
});

test('a queued conversation is not a group badge either', () => {
  // The expanded row has a queue instead of an unread dot, so the collapsed
  // head must stay quiet for it.
  const input = {
    unread: new Set(['paused']),
    pending: {},
    queued: { paused: 1 },
    running: new Set<string>(),
  };
  assert.equal(hiddenGroupAttention([session('paused')], input), null);
  // A sibling with no queue still counts.
  assert.equal(
    hiddenGroupAttention([session('paused'), session('quiet')], { ...input, unread: new Set(['paused', 'quiet']) }),
    'unread',
  );
});

test('an external wait the reader has acknowledged is not a group badge', () => {
  const waiting = { held: true, heldBy: 'terminal', waitingAcked: true };
  assert.equal(
    hiddenGroupAttention([session('seen', waiting)], {
      unread: new Set(),
      pending: {},
      running: new Set(),
    }),
    null,
  );
  assert.equal(
    hiddenGroupAttention([session('unseen', { ...waiting, waitingAcked: false })], {
      unread: new Set(),
      pending: {},
      running: new Set(),
    }),
    'waiting',
  );
});
