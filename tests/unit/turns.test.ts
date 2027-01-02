import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item } from '@hermit/protocol';
import { groupTurns, liveTurnStartedAt, rowKey, sameTurnParts } from '../../web/src/utils/turns.ts';

function user(id: string, turnId?: string, timestamp?: string): Item {
  return {
    kind: 'user',
    id,
    text: id,
    timestamp: timestamp ?? null,
    ...(turnId ? { turnId } : {}),
  };
}

function assistant(id: string, turnId?: string): Extract<Item, { kind: 'assistant' }> {
  return {
    kind: 'assistant',
    id,
    timestamp: null,
    blocks: [{ kind: 'text', text: id }],
    ...(turnId ? { turnId } : {}),
  };
}

function notice(id: string, turnId?: string): Item {
  return {
    kind: 'notice',
    id,
    timestamp: null,
    text: id,
    level: 'info',
    ...(turnId ? { turnId } : {}),
  };
}

function agentMessage(id: string, turnId?: string): Item {
  return {
    kind: 'agent_message',
    id,
    timestamp: null,
    text: id,
    fromName: 'peer',
    source: 'session',
    ...(turnId ? { turnId } : {}),
  };
}

function internal(id: string): Item {
  return {
    kind: 'internal',
    id,
    timestamp: null,
    type: 'mode',
    text: id,
  };
}

test('two turns become user row + assistant turn each', () => {
  const entries = groupTurns([user('u1', 't1'), assistant('a1', 't1'), user('u2', 't2'), assistant('a2', 't2')]);

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ['single', 'turn', 'single', 'turn'],
  );
  assert.equal(entries[1].kind === 'turn' && entries[1].turnId, 't1');
  assert.equal(entries[3].kind === 'turn' && entries[3].turnId, 't2');
});

test('a steered message stays inside the running turn', () => {
  const entries = groupTurns([user('u1', 't1'), assistant('a1', 't1'), user('u2', 't1'), assistant('a2', 't1')]);

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ['single', 'turn'],
  );
  const turn = entries[1];
  assert.equal(turn.kind === 'turn' && turn.parts.length, 3);
  assert.equal(turn.kind === 'turn' && turn.parts[1].kind, 'divider');
});

test('an idle peer message opens its own turn and a queued one stays inside the turn', () => {
  const idle = groupTurns([
    agentMessage('peer1', 't1'),
    assistant('a1', 't1'),
    user('u2', 't2'),
    assistant('a2', 't2'),
  ]);
  assert.deepEqual(
    idle.map((entry) => entry.kind),
    ['single', 'turn', 'single', 'turn'],
  );
  assert.equal(idle[0]?.kind === 'single' && idle[0].item.id, 'peer1');
  assert.equal(idle[1]?.kind === 'turn' && idle[1].turnId, 't1');

  const queued = groupTurns([
    user('u1', 't1'),
    assistant('a1', 't1'),
    agentMessage('peer2', 't1'),
    assistant('a2', 't1'),
  ]);
  assert.deepEqual(
    queued.map((entry) => entry.kind),
    ['single', 'turn'],
  );
  const turn = queued[1];
  assert.equal(turn?.kind === 'turn' && turn.parts.length, 3);
  assert.equal(turn?.kind === 'turn' && turn.parts[1].kind, 'divider');
  assert.equal(turn?.kind === 'turn' && turn.parts[1].kind === 'divider' ? turn.parts[1].item.id : '', 'peer2');
});

test('assistant rows without a turn id stay with the current turn', () => {
  const entries = groupTurns([user('u1'), assistant('a1'), assistant('a2')]);
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ['single', 'turn'],
  );
  const turn = entries[1];
  assert.equal(turn.kind === 'turn' && turn.turnId, null);
  assert.equal(turn.kind === 'turn' && turn.parts[0].kind, 'items');
  assert.equal(turn.kind === 'turn' && turn.parts[0].kind === 'items' ? turn.parts[0].items.length : 0, 2);
});

test('an old late assistant before a new prompt forms the old group, not a split current group', () => {
  const entries = groupTurns([assistant('a_old_late', 'T_old'), user('u_new', 'T_new'), assistant('a_new', 'T_new')]);
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ['turn', 'single', 'turn'],
  );
  assert.equal(entries[0]?.kind === 'turn' && entries[0].turnId, 'T_old');
  assert.equal(entries[2]?.kind === 'turn' && entries[2].turnId, 'T_new');
});

test('a turn-level notice is a divider; a session-level notice is not', () => {
  const entries = groupTurns([
    user('u1', 't1'),
    assistant('a1', 't1'),
    notice('n1', 't1'),
    assistant('a2', 't1'),
    notice('n2'),
  ]);

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ['single', 'turn', 'single'],
  );
  const turn = entries[1];
  assert.equal(turn.kind === 'turn' && turn.parts[1].kind, 'divider');
  assert.equal(entries[2].kind === 'single' && entries[2].item.id, 'n2');
});

test('an unowned notice joins a turn whose opening row a compaction removed', () => {
  const entries = groupTurns([assistant('a1'), notice('n1'), assistant('a2')]);

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ['turn'],
  );
  const turn = entries[0];
  assert.equal(turn.kind === 'turn' && turn.turnId, null);
  assert.equal(turn.kind === 'turn' && turn.parts[1].kind, 'divider');
  assert.equal(turn.kind === 'turn' && turn.parts[1].kind === 'divider' ? turn.parts[1].item.id : '', 'n1');
});

test('a notice naming a turn does not join an unowned group', () => {
  const entries = groupTurns([assistant('a1'), notice('n1', 't1')]);

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ['turn', 'single'],
  );
});

test('an internal event inside a turn is a divider, not a turn split', () => {
  const entries = groupTurns([user('u1', 't1'), assistant('a1', 't1'), internal('i1'), assistant('a2', 't1')]);

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ['single', 'turn'],
  );
  const turn = entries[1];
  assert.equal(turn.kind === 'turn' && turn.parts.length, 3);
  assert.equal(turn.kind === 'turn' && turn.parts[1].kind, 'divider');
  // Before the first assistant row there is no turn to divide.
  const before = groupTurns([user('u1', 't1'), internal('i1'), assistant('a1', 't1')]);
  assert.deepEqual(
    before.map((entry) => entry.kind),
    ['single', 'single', 'turn'],
  );
});

test('an internal event after the last row stays at the end of its turn', () => {
  // A stop-hook summary is written after the reply. The transcript has no
  // turn-end marker to key on, so it belongs to the turn it follows — and it
  // stays visible when that turn folds.
  const entries = groupTurns([user('u1', 't1'), assistant('a1', 't1'), internal('i1')]);
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ['single', 'turn'],
  );
  const turn = entries[1];
  assert.equal(turn.kind === 'turn' && turn.parts.length, 2);
  assert.equal(turn.kind === 'turn' && turn.parts[1].kind, 'divider');
});

test('startedAt comes from the turn metadata, not the first assistant row', () => {
  const turns = new Map([['t1', { startedAt: '2026-01-01T00:00:00.000Z' }]]);
  const entries = groupTurns([user('u1', 't1'), assistant('a1', 't1')], turns);
  const turn = entries[1];
  assert.equal(turn.kind === 'turn' && turn.startedAt, '2026-01-01T00:00:00.000Z');
});

test('a plan card and a wrap-up stay inside their turn', () => {
  const plan: Item = {
    kind: 'plan',
    id: 'p1',
    timestamp: null,
    plan: { scope: 'task', items: [{ content: 'one', status: 'in_progress' }] },
    turnId: 't1',
  };
  const wrap: Item = {
    kind: 'wrap_up',
    id: 'w1',
    timestamp: null,
    recap: 'done',
    turnId: 't1',
  };
  const entries = groupTurns([user('u1', 't1'), assistant('a1', 't1'), plan, assistant('a2', 't1'), wrap]);
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ['single', 'turn'],
  );
  const turn = entries[1];
  assert.equal(turn.kind === 'turn' && turn.parts.length, 4);
  assert.equal(turn.kind === 'turn' && turn.parts[1].kind, 'divider');
  assert.equal(turn.kind === 'turn' && turn.parts[3].kind, 'divider');
});

function onlyTurn(entries: ReturnType<typeof groupTurns>) {
  const turn = entries.find((entry) => entry.kind === 'turn');
  if (turn?.kind !== 'turn') assert.fail('expected a turn entry');
  return turn;
}

test('rebuilt turns compare equal while their items keep identity', () => {
  const items = [user('u1', 't1'), assistant('a1', 't1')];
  const a = onlyTurn(groupTurns(items));
  const b = onlyTurn(groupTurns(items));
  // groupTurns allocates new arrays, so identity is not the test.
  assert.notEqual(a.parts, b.parts);
  assert.equal(sameTurnParts(a.parts, b.parts), true);
});

test('a changed assistant item makes the turn differ', () => {
  const a = onlyTurn(groupTurns([user('u1', 't1'), assistant('a1', 't1')]));
  const c = onlyTurn(
    groupTurns([user('u1', 't1'), { ...assistant('a1', 't1'), blocks: [{ kind: 'text', text: 'changed' }] }]),
  );
  assert.equal(sameTurnParts(a.parts, c.parts), false);
});

test('a divider change or a different part count makes the turn differ', () => {
  const items = [user('u1', 't1'), assistant('a1', 't1'), user('u2', 't1')];
  const a = onlyTurn(groupTurns(items));
  const b = onlyTurn(groupTurns(items));
  assert.equal(sameTurnParts(a.parts, b.parts), true);
  const divider = a.parts[1];
  if (divider?.kind !== 'divider') assert.fail('expected a divider');
  // A fresh user row object is a new divider reference.
  assert.equal(sameTurnParts(a.parts, [a.parts[0]!, { kind: 'divider', item: { ...divider.item } }]), false);
  const longer = onlyTurn(
    groupTurns([user('u1', 't1'), assistant('a1', 't1'), user('u2', 't1'), assistant('a2', 't1')]),
  );
  assert.equal(sameTurnParts(a.parts, longer.parts), false);
});

function turnKeys(entries: ReturnType<typeof groupTurns>): string[] {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.kind === 'turn' && entry.turnId) {
      counts.set(entry.turnId, (counts.get(entry.turnId) ?? 0) + 1);
    }
  }
  return entries.flatMap((entry) => (entry.kind === 'turn' ? [rowKey(entry, counts)] : []));
}

test('a turn keeps its row key when an older page prepends rows to it', () => {
  // The tail window and the window after loading one older page describe the
  // same turn, so React must reuse the group instead of remounting it (which
  // resets `content-visibility`'s measured height and collapses the list).
  assert.deepEqual(turnKeys(groupTurns([assistant('a2', 't1')])), ['turn:t1']);
  assert.deepEqual(turnKeys(groupTurns([assistant('a1', 't1'), assistant('a2', 't1')])), ['turn:t1']);
  // Separate turns still get separate keys.
  assert.deepEqual(turnKeys(groupTurns([assistant('a1', 't1'), assistant('a2', 't2')])), ['turn:t1', 'turn:t2']);
});

test('two groups sharing a turn id keep distinct row keys', () => {
  // A legacy user row without a turn id splits the turn without clearing the
  // turn id; keying both groups by `turn:t1` would make React share one DOM
  // subtree between them.
  const entries = groupTurns([assistant('a1', 't1'), user('u1'), assistant('a2', 't1')]);
  assert.equal(entries.filter((entry) => entry.kind === 'turn').length, 2);
  assert.deepEqual(turnKeys(entries), ['turn:a1', 'turn:a2']);
});

test('a live turn uses its own start, not the run start', () => {
  const startedAt = Date.UTC(2026, 0, 1, 10, 0, 0);
  assert.equal(liveTurnStartedAt(startedAt), new Date(startedAt).toISOString());
});

test('a live turn without its own start gets no clock origin', () => {
  // The run's start is not a substitute: a run can host several turns, and
  // borrowing it is what made a message sent after the last turn ended show
  // the whole run's age.
  assert.equal(liveTurnStartedAt(undefined), null);
});
