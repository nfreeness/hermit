import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';
import {
  applyServerDeltaList,
  applyServerFullList,
  compareSessions,
  isStaleRevision,
  nextAppliedRevision,
  pruneConfirmedOverlays,
  type LocalOverlay,
} from '../../web/src/state/sessionListSync.ts';

function summary(
  id: string,
  updatedAt = '2026-01-01T00:00:00.000Z',
  extra: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: '/repo',
    title: id,
    createdAt: null,
    updatedAt,
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1,
    ...extra,
  };
}

test('revision guards compare only known numeric revisions', () => {
  assert.equal(isStaleRevision(3, 4), true);
  assert.equal(isStaleRevision(4, 4), false);
  assert.equal(isStaleRevision(5, 4), false);
  assert.equal(isStaleRevision(null, 4), false);
  assert.equal(isStaleRevision(undefined, 4), false);
  assert.equal(isStaleRevision(1, -1), false);
  assert.equal(nextAppliedRevision(4, 3), 4);
  assert.equal(nextAppliedRevision(4, 7), 7);
  assert.equal(nextAppliedRevision(4, null), 4);
});

test('sessions sort pinned first, newest pin first, then newest update', () => {
  const rows = [
    summary('old', '2026-01-01T00:00:00.000Z'),
    summary('new', '2026-02-01T00:00:00.000Z'),
    summary('pin-old', '2026-01-01T00:00:00.000Z', { pinnedAt: '2026-01-01T00:00:00.000Z' }),
    summary('pin-new', '2026-01-01T00:00:00.000Z', { pinnedAt: '2026-03-01T00:00:00.000Z' }),
  ];
  assert.deepEqual(
    rows.sort(compareSessions).map((row) => row.id),
    ['pin-new', 'pin-old', 'new', 'old'],
  );
});

test('a full list keeps newer local edits and drops confirmed ones', () => {
  const current = [summary('a', '2026-01-01T00:00:00.000Z'), summary('b', '2026-01-02T00:00:00.000Z')];
  const incoming = [summary('a', '2026-01-03T00:00:00.000Z'), summary('b', '2026-01-03T00:00:00.000Z')];
  const overlays = new Map<string, LocalOverlay>([
    ['a', { kind: 'patch', epoch: 2, patch: { title: '本地新标题' } }],
    ['b', { kind: 'patch', epoch: 1, patch: { title: '已过期' } }],
  ]);
  const merged = applyServerFullList({ current, incoming, overlays, requestEpoch: 1, partial: false });
  assert.equal(merged.sessions.find((row) => row.id === 'a')?.title, '本地新标题');
  assert.equal(merged.sessions.find((row) => row.id === 'b')?.title, 'b');
  assert.equal(merged.overlays.has('a'), true);
  assert.equal(merged.overlays.has('b'), false);
});

test('a full list removes a newer local delete and restores a row introduced after the request', () => {
  const current = [summary('removed-local'), summary('created-local')];
  const incoming = [summary('removed-local')];
  const overlays = new Map<string, LocalOverlay>([
    ['removed-local', { kind: 'remove', epoch: 2 }],
    ['created-local', { kind: 'replace', epoch: 2, session: summary('created-local', '2026-02-01T00:00:00.000Z') }],
  ]);
  const merged = applyServerFullList({ current, incoming, overlays, requestEpoch: 1, partial: false });
  assert.deepEqual(
    merged.sessions.map((row) => row.id),
    ['created-local'],
  );
});

test('a partial list never treats absent rows as deletions and keeps overlays', () => {
  const current = [summary('old'), summary('local', '2026-01-01T00:00:00.000Z')];
  const incoming = [summary('old', '2026-01-02T00:00:00.000Z'), summary('fresh')];
  const overlays = new Map<string, LocalOverlay>([
    ['local', { kind: 'patch', epoch: 1, patch: { title: '本地' } }],
    ['fresh', { kind: 'remove', epoch: 1 }],
  ]);
  const merged = applyServerFullList({ current, incoming, overlays, requestEpoch: 5, partial: true });
  assert.deepEqual(merged.sessions.map((row) => row.id).sort(), ['local', 'old']);
  assert.equal(merged.sessions.find((row) => row.id === 'local')?.title, '本地');
  assert.equal(merged.overlays.size, 2, 'a partial answer never confirms an overlay');
});

test('a newer local edit wins over an older incremental response, older edits are replaced', () => {
  const current = [summary('a'), summary('b')];
  const incoming = [
    summary('a', '2026-01-05T00:00:00.000Z', { title: '服务端新标题' }),
    summary('b', '2026-01-05T00:00:00.000Z', { title: '服务端新标题' }),
  ];
  const overlays = new Map<string, LocalOverlay>([
    ['a', { kind: 'patch', epoch: 3, patch: { title: '本地新标题' } }],
    ['b', { kind: 'patch', epoch: 1, patch: { title: '本地旧标题' } }],
  ]);
  const merged = applyServerDeltaList({ current, sessions: incoming, removed: [], overlays, requestEpoch: 2 });
  assert.equal(merged.sessions.find((row) => row.id === 'a')?.title, '本地新标题');
  assert.equal(merged.sessions.find((row) => row.id === 'b')?.title, '服务端新标题');
  assert.equal(merged.overlays.has('a'), true);
  assert.equal(merged.overlays.has('b'), false);
});

test('a newer local delete stays deleted when an older delta still reports it', () => {
  const current = [summary('a'), summary('b')];
  const overlays = new Map<string, LocalOverlay>([
    ['a', { kind: 'remove', epoch: 3 }],
    ['b', { kind: 'remove', epoch: 3 }],
  ]);
  const merged = applyServerDeltaList({
    current,
    sessions: [summary('a')],
    removed: ['b'],
    overlays,
    requestEpoch: 2,
  });
  assert.deepEqual(merged.sessions, []);
  assert.equal(merged.overlays.has('a'), true);
  assert.equal(merged.overlays.has('b'), true);
});

test('a delta sorts rows by the sidebar order and prunes old overlay entries for removed rows', () => {
  const current = [summary('a', '2026-01-01T00:00:00.000Z'), summary('b', '2026-01-02T00:00:00.000Z')];
  const overlays = new Map<string, LocalOverlay>([['b', { kind: 'patch', epoch: 1, patch: { title: '旧' } }]]);
  const merged = applyServerDeltaList({
    current,
    sessions: [summary('a', '2026-01-05T00:00:00.000Z')],
    removed: ['b'],
    overlays,
    requestEpoch: 1,
  });
  assert.deepEqual(
    merged.sessions.map((row) => row.id),
    ['a'],
  );
  assert.equal(merged.overlays.has('b'), false);
  assert.equal(pruneConfirmedOverlays(overlays, 1).size, 0);
});

test('a post-request activity frame overrides an older full or partial list response', () => {
  const old = { kind: 'thinking', text: '旧步骤' } as const;
  const fresh = { kind: 'waiting', reason: 'user' } as const;
  const overrides = new Map<string, { kind: 'waiting'; reason: 'user' } | null>([
    ['a', fresh],
    ['b', null],
  ]);
  for (const partial of [false, true]) {
    const current = [summary('a', '2026-01-01T00:00:00.000Z', { activity: old })];
    const incoming = [
      summary('a', '2026-01-03T00:00:00.000Z', { activity: old }),
      summary('b', '2026-01-03T00:00:00.000Z', { activity: old }),
    ];
    const merged = applyServerFullList({
      current,
      incoming,
      overlays: new Map(),
      requestEpoch: 1,
      partial,
      activityOverrides: overrides,
    });
    assert.deepEqual(merged.sessions.find((row) => row.id === 'a')?.activity, fresh);
    assert.equal(merged.sessions.find((row) => row.id === 'b')?.activity, undefined);
  }
});

test('a post-request cleared activity frame removes an activity from an older delta response', () => {
  const old = { kind: 'tool', name: 'Bash', input: { command: 'pnpm test' } } as const;
  const current = [summary('a', '2026-01-01T00:00:00.000Z', { activity: old })];
  const merged = applyServerDeltaList({
    current,
    sessions: [summary('a', '2026-01-05T00:00:00.000Z', { activity: old })],
    removed: [],
    overlays: new Map(),
    requestEpoch: 1,
    activityOverrides: new Map([['a', null]]),
  });
  assert.equal(merged.sessions[0]?.activity, undefined);
  assert.equal(Object.hasOwn(merged.sessions[0] ?? {}, 'activity'), false);
});

test('delta list rows without a newer activity frame keep the response activity', () => {
  const old = { kind: 'thinking', text: '旧步骤' } as const;
  const newer = { kind: 'waiting', reason: 'model' } as const;
  const merged = applyServerDeltaList({
    current: [summary('a')],
    sessions: [summary('a', '2026-01-05T00:00:00.000Z', { activity: newer })],
    removed: [],
    overlays: new Map(),
    requestEpoch: 1,
    activityOverrides: new Map(),
  });
  assert.deepEqual(merged.sessions[0]?.activity, newer);
  assert.notDeepEqual(merged.sessions[0]?.activity, old);
});
