import assert from 'node:assert/strict';
import test from 'node:test';
import type { Preferences, SessionSummary } from '@hermit/protocol';
import { unreadClearTimestamp } from '../../web/src/state/unreadAck.ts';
import {
  OptimisticSessionQueue,
  type OptimisticSessionHost,
  type SessionMutationKind,
  type SessionMutationResponse,
} from '../../web/src/state/optimisticSessionMutations.ts';
import {
  applySessionPatch,
  applyServerFullList,
  keepStickyOverlays,
  mergeLocalPatchOverlay,
  mergeLocalReplaceOverlay,
  resolveServerDelta,
  type LocalOverlay,
} from '../../web/src/state/sessionListSync.ts';

function summary(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: '/repo',
    title: id,
    createdAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1,
    ...extra,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

class FakeHost implements OptimisticSessionHost {
  rows = new Map<string, SessionSummary>();
  serverRows = new Map<string, SessionSummary>();
  overlays = new Map<string, LocalOverlay>();
  blocked = new Set<string>();
  epoch = 0;
  errors: Array<{ error: unknown; sessionId: string; kind: SessionMutationKind }> = [];
  refreshes: Array<{ id: string; immediate: boolean }> = [];
  preferenceRefreshes = 0;
  refreshedPreferenceTickets: number[] = [];
  tickets = 0;
  openTickets = new Set<number>();
  settledPreferences: Array<{ ticket: number; preferences: Preferences }> = [];

  getRow(id: string): SessionSummary | undefined {
    return this.rows.get(id);
  }
  getServerRow(id: string): SessionSummary | undefined {
    return this.serverRows.get(id);
  }
  showSticky(id: string, base: SessionSummary | undefined, patch: Partial<SessionSummary>): void {
    if (!this.rows.has(id)) return;
    this.epoch += 1;
    this.overlays.set(id, { kind: 'patch', epoch: this.epoch, patch, sticky: true });
    if (base) this.rows.set(id, applySessionPatch(base, patch));
  }
  setServerRow(id: string, row: SessionSummary): void {
    this.serverRows.set(id, row);
  }
  confirmRow(id: string, row: SessionSummary): void {
    this.serverRows.set(id, row);
    this.epoch += 1;
    this.overlays.set(id, { kind: 'replace', epoch: this.epoch, session: row });
    if (this.rows.has(id)) this.rows.set(id, row);
  }
  confirmServerPatch(id: string, patch: Partial<SessionSummary>): void {
    const server = this.serverRows.get(id);
    if (server) this.serverRows.set(id, applySessionPatch(server, patch));
    this.epoch += 1;
    this.overlays.set(id, { kind: 'patch', epoch: this.epoch, patch });
    const row = this.rows.get(id);
    if (row) this.rows.set(id, applySessionPatch(row, patch));
  }
  confirmLocalPatch(id: string, patch: Partial<SessionSummary>): void {
    this.epoch += 1;
    this.overlays.set(id, { kind: 'patch', epoch: this.epoch, patch });
    const row = this.rows.get(id);
    if (row) this.rows.set(id, applySessionPatch(row, patch));
  }
  rollback(id: string, restore: Partial<SessionSummary>): void {
    this.epoch += 1;
    this.overlays.set(id, { kind: 'patch', epoch: this.epoch, patch: restore });
    const row = this.rows.get(id);
    if (row) this.rows.set(id, applySessionPatch(row, restore));
  }
  onSessionMissing(id: string): void {
    this.rows.delete(id);
    this.serverRows.delete(id);
    this.blocked.delete(id);
  }
  onStickyCleared(id: string): boolean {
    if (!this.blocked.has(id)) return false;
    this.blocked.delete(id);
    this.refreshes.push({ id, immediate: true });
    return true;
  }
  requestRefresh(id: string): void {
    this.refreshes.push({ id, immediate: false });
  }
  onError(error: unknown, sessionId: string, kind: SessionMutationKind): void {
    this.errors.push({ error, sessionId, kind });
  }
  isNotFound(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as { status?: number }).status === 404;
  }
  beginPreferenceWrite(): number {
    this.tickets += 1;
    this.openTickets.add(this.tickets);
    return this.tickets;
  }
  settlePreferenceWrite(ticket: number, preferences: Preferences): void {
    this.settledPreferences.push({ ticket, preferences });
  }
  endPreferenceWrite(ticket: number): void {
    this.openTickets.delete(ticket);
  }
  refreshPreferencesOnFailure(ticket: number): void {
    this.preferenceRefreshes += 1;
    this.refreshedPreferenceTickets.push(ticket);
  }
}

test('restore is captured from the server row before the optimistic patch, rollback restores it', async () => {
  const host = new FakeHost();
  const row = summary('s1', { pinnedAt: '2026-01-01T00:00:00.000Z' });
  host.rows.set('s1', row);
  host.serverRows.set('s1', row);
  const queue = new OptimisticSessionQueue(host);
  const request = deferred<SessionMutationResponse>();
  const pending = queue.enqueue({
    sessionId: 's1',
    kind: 'pin',
    patch: { pinnedAt: undefined },
    request: () => request.promise,
  });
  assert.equal(host.rows.get('s1')?.pinnedAt, undefined, 'optimistic patch applies immediately');
  const overlay = host.overlays.get('s1');
  assert.equal(overlay?.kind === 'patch' && overlay.sticky, true);
  request.reject(new Error('boom'));
  const result = await pending;
  assert.deepEqual(result, { ok: false, superseded: false });
  assert.equal(host.rows.get('s1')?.pinnedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(host.errors.length, 1);
  assert.deepEqual(host.refreshes, [{ id: 's1', immediate: false }]);
  const rolled = host.overlays.get('s1');
  assert.equal(rolled?.kind === 'patch' && rolled.sticky === undefined, true, 'rollback overlay is non-sticky');
});

test('without serverRows the restore comes from the visible row, not from an absent key', async () => {
  const host = new FakeHost();
  host.rows.set('s1', summary('s1', { pinnedAt: '2026-01-02T00:00:00.000Z' }));
  const queue = new OptimisticSessionQueue(host);
  const request = deferred<SessionMutationResponse>();
  const pending = queue.enqueue({
    sessionId: 's1',
    kind: 'pin',
    patch: { pinnedAt: undefined },
    request: () => request.promise,
  });
  request.reject(new Error('boom'));
  await pending;
  assert.equal(host.rows.get('s1')?.pinnedAt, '2026-01-02T00:00:00.000Z');
});

test('a cold-start session with no local row still sends the request and never creates a row', async () => {
  const host = new FakeHost();
  const queue = new OptimisticSessionQueue(host);
  let calls = 0;
  const pending = queue.enqueue({
    sessionId: 'cold',
    kind: 'unread',
    patch: { unreadAt: undefined },
    request: async () => {
      calls += 1;
      return { session: summary('cold') };
    },
  });
  const result = await pending;
  assert.equal(calls, 1);
  assert.deepEqual(result, { ok: true, superseded: false });
  assert.equal(host.rows.has('cold'), false);
  assert.equal(host.serverRows.get('cold')?.id, 'cold');
  assert.equal(host.errors.length, 0);
});

test('a no-row success before another pending op is kept as the baseline (no stale server row flash)', async () => {
  const host = new FakeHost();
  const base = summary('s1', { pinnedAt: '2026-01-01T00:00:00.000Z' });
  host.rows.set('s1', base);
  host.serverRows.set('s1', base);
  const queue = new OptimisticSessionQueue(host);
  const first = deferred<SessionMutationResponse>();
  const p1 = queue.enqueue({
    sessionId: 's1',
    kind: 'move',
    patch: { pinnedAt: undefined },
    request: () => first.promise,
  });
  const p2 = queue.enqueue({
    sessionId: 's1',
    kind: 'rename',
    patch: { title: 'new' },
    request: async () => ({ title: 'new' }),
  });
  first.resolve({ preferences: { preferencesRevision: 1, preferencesEpoch: 'e' } });
  await flush();
  await p1;
  await p2;
  assert.equal(host.rows.get('s1')?.pinnedAt, undefined, 'rename replay must not resurrect the stale pin');
  assert.equal(host.rows.get('s1')?.title, 'new');
  assert.equal(host.errors.length, 0);
});

test('queued intent promotion restores the confirmed value after a failure of the promoted intent', async () => {
  const host = new FakeHost();
  const base = summary('s1', { pinnedAt: '2026-01-01T00:00:00.000Z' });
  host.rows.set('s1', base);
  host.serverRows.set('s1', base);
  const queue = new OptimisticSessionQueue(host);
  const first = deferred<SessionMutationResponse>();
  const second = deferred<SessionMutationResponse>();
  const p1 = queue.enqueue({
    sessionId: 's1',
    kind: 'pin',
    patch: { pinnedAt: '2026-02-01T00:00:00.000Z' },
    request: () => first.promise,
  });
  const p2 = queue.enqueue({
    sessionId: 's1',
    kind: 'pin',
    patch: { pinnedAt: undefined },
    request: () => second.promise,
  });
  first.resolve({ session: summary('s1', { pinnedAt: '2026-02-02T00:00:00.000Z' }) });
  await flush();
  // Promotion kept the unpin patch sticky over the confirmed row.
  assert.equal(host.rows.get('s1')?.pinnedAt, undefined);
  second.reject(new Error('unpin failed'));
  assert.deepEqual(await p1, { ok: true, superseded: false });
  assert.deepEqual(await p2, { ok: false, superseded: false });
  assert.equal(host.rows.get('s1')?.pinnedAt, '2026-02-02T00:00:00.000Z');
});

test('same-kind waiting intents coalesce and superseded callers resolve as superseded', async () => {
  const host = new FakeHost();
  const base = summary('s1');
  host.rows.set('s1', base);
  host.serverRows.set('s1', base);
  const queue = new OptimisticSessionQueue(host);
  const first = deferred<SessionMutationResponse>();
  const last = deferred<SessionMutationResponse>();
  let calls = 0;
  const p1 = queue.enqueue({
    sessionId: 's1',
    kind: 'pin',
    patch: { pinnedAt: '2026-02-01T00:00:00.000Z' },
    request: () => {
      calls += 1;
      return first.promise;
    },
  });
  const p2 = queue.enqueue({
    sessionId: 's1',
    kind: 'pin',
    patch: { pinnedAt: undefined },
    request: () => {
      calls += 1;
      return Promise.resolve({ session: summary('s1') });
    },
  });
  const p3 = queue.enqueue({
    sessionId: 's1',
    kind: 'pin',
    patch: { pinnedAt: '2026-03-01T00:00:00.000Z' },
    request: () => {
      calls += 1;
      return last.promise;
    },
  });
  assert.deepEqual(await p2, { ok: true, superseded: true });
  assert.equal(calls, 1);
  assert.equal(host.rows.get('s1')?.pinnedAt, '2026-03-01T00:00:00.000Z');
  first.resolve({ session: summary('s1', { pinnedAt: '2026-02-01T00:00:00.000Z' }) });
  await flush();
  assert.equal(calls, 2);
  last.resolve({ session: summary('s1', { pinnedAt: '2026-03-01T00:00:00.000Z' }) });
  assert.deepEqual(await p1, { ok: true, superseded: false });
  assert.deepEqual(await p3, { ok: true, superseded: false });
  assert.equal(host.rows.get('s1')?.pinnedAt, '2026-03-01T00:00:00.000Z');
});

test('a superseded failure does not toast; different-kind queued failures still do', async () => {
  const host = new FakeHost();
  host.rows.set('s1', summary('s1'));
  host.serverRows.set('s1', summary('s1'));
  const queue = new OptimisticSessionQueue(host);
  const first = deferred<SessionMutationResponse>();
  const second = deferred<SessionMutationResponse>();
  const p1 = queue.enqueue({
    sessionId: 's1',
    kind: 'pin',
    patch: { pinnedAt: '2026-02-01T00:00:00.000Z' },
    request: () => first.promise,
  });
  const p2 = queue.enqueue({
    sessionId: 's1',
    kind: 'pin',
    patch: { pinnedAt: '2026-02-03T00:00:00.000Z' },
    request: () => second.promise,
  });
  first.reject(new Error('stale failure'));
  assert.deepEqual(await p1, { ok: false, superseded: true });
  assert.equal(host.errors.length, 0);
  second.resolve({ session: summary('s1', { pinnedAt: '2026-02-03T00:00:00.000Z' }) });
  assert.deepEqual(await p2, { ok: true, superseded: false });
});

test('no-row move success confirms the patch non-sticky without writing serverRows and settles preferences', async () => {
  const host = new FakeHost();
  const base = summary('s1', { pinnedAt: '2026-01-01T00:00:00.000Z' });
  host.rows.set('s1', base);
  host.serverRows.set('s1', base);
  host.blocked.add('s1');
  const queue = new OptimisticSessionQueue(host);
  const prefs: Preferences = { preferencesRevision: 5, preferencesEpoch: 'e1' };
  let calls = 0;
  const pending = queue.enqueue({
    sessionId: 's1',
    kind: 'move',
    patch: { pinnedAt: undefined },
    preferences: {},
    request: async () => {
      calls += 1;
      return { preferences: prefs };
    },
  });
  assert.deepEqual(await pending, { ok: true, superseded: false });
  assert.equal(calls, 1);
  assert.equal(host.rows.get('s1')?.pinnedAt, undefined);
  // No row payload: serverRows is untouched (still the previous server row).
  assert.equal(host.serverRows.get('s1')?.pinnedAt, '2026-01-01T00:00:00.000Z');
  const overlay = host.overlays.get('s1');
  assert.equal(overlay?.kind, 'patch');
  assert.equal(overlay?.kind === 'patch' && overlay.sticky, undefined);
  assert.deepEqual(host.settledPreferences, [{ ticket: 1, preferences: prefs }]);
  assert.equal(host.openTickets.size, 0);
  assert.deepEqual(host.refreshes, [{ id: 's1', immediate: true }], 'blocked id refreshes immediately');
});

test('move failure rolls back pinnedAt, refreshes preferences and the session, and toasts once', async () => {
  const host = new FakeHost();
  const base = summary('s1', { pinnedAt: '2026-01-01T00:00:00.000Z' });
  host.rows.set('s1', base);
  host.serverRows.set('s1', base);
  const queue = new OptimisticSessionQueue(host);
  const pending = queue.enqueue({
    sessionId: 's1',
    kind: 'move',
    patch: { pinnedAt: undefined },
    preferences: { refreshOnFailure: true },
    request: async () => {
      throw new Error('move failed');
    },
  });
  assert.deepEqual(await pending, { ok: false, superseded: false });
  assert.equal(host.rows.get('s1')?.pinnedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(host.preferenceRefreshes, 1);
  assert.equal(host.openTickets.size, 0);
  assert.deepEqual(host.refreshes, [{ id: 's1', immediate: false }]);
  assert.equal(host.errors.length, 1);
});

test('a 404 on a pending write drops the row silently without toast or refresh', async () => {
  const host = new FakeHost();
  host.rows.set('s1', summary('s1'));
  host.serverRows.set('s1', summary('s1'));
  const queue = new OptimisticSessionQueue(host);
  const pending = queue.enqueue({
    sessionId: 's1',
    kind: 'pin',
    patch: { pinnedAt: '2026-02-01T00:00:00.000Z' },
    request: async () => {
      throw Object.assign(new Error('missing'), { status: 404 });
    },
  });
  assert.deepEqual(await pending, { ok: false, superseded: true });
  assert.equal(host.rows.has('s1'), false);
  assert.equal(host.serverRows.has('s1'), false);
  assert.equal(host.errors.length, 0);
  assert.deepEqual(host.refreshes, []);
});

test('forget drops pending intents, ignores an in-flight response and closes its preference ticket', async () => {
  const host = new FakeHost();
  host.rows.set('s1', summary('s1'));
  host.serverRows.set('s1', summary('s1'));
  const queue = new OptimisticSessionQueue(host);
  const response = deferred<SessionMutationResponse>();
  const active = queue.enqueue({
    sessionId: 's1',
    kind: 'pin',
    patch: { pinnedAt: '2026-02-01T00:00:00.000Z' },
    preferences: {},
    request: () => response.promise,
  });
  const waiting = queue.enqueue({
    sessionId: 's1',
    kind: 'rename',
    patch: { title: 'new' },
    request: async () => ({ title: 'new' }),
  });
  assert.equal(host.openTickets.size, 1);
  queue.forget('s1');
  assert.deepEqual(await waiting, { ok: false, superseded: true });
  host.rows.delete('s1');
  response.resolve({ session: summary('s1', { pinnedAt: '2026-02-01T00:00:00.000Z' }) });
  assert.deepEqual(await active, { ok: false, superseded: true });
  await flush();
  assert.equal(host.openTickets.size, 0, 'ticket is ended when the forgotten request settles');
  assert.equal(host.rows.has('s1'), false, 'a forgotten response writes nothing');
  assert.equal(host.errors.length, 0);
});

test('auto-read requests the authoritative unread timestamp captured at send time', async () => {
  const host = new FakeHost();
  const base = summary('s1');
  host.rows.set('s1', base);
  host.serverRows.set('s1', base);
  const queue = new OptimisticSessionQueue(host);
  const markUnread = deferred<SessionMutationResponse>();
  const seen: Array<string | undefined> = [];
  const p1 = queue.enqueue({
    sessionId: 's1',
    kind: 'unread',
    patch: { unreadAt: 'client-now' },
    request: () => markUnread.promise,
  });
  const p2 = queue.enqueue({
    sessionId: 's1',
    kind: 'unread',
    replaceKey: '',
    dedupeKey: 'unread-read:client-now',
    patch: { unreadAt: undefined },
    request: (ctx) => {
      seen.push(ctx.getAuthoritative()?.unreadAt);
      return Promise.resolve({ session: summary('s1') });
    },
  });
  const duplicate = queue.enqueue({
    sessionId: 's1',
    kind: 'unread',
    replaceKey: '',
    dedupeKey: 'unread-read:client-now',
    patch: { unreadAt: undefined },
    request: () => {
      throw new Error('must not run');
    },
  });
  assert.deepEqual(await duplicate, { ok: true, superseded: true });
  // The server assigns its own timestamp; the auto clear must send that one.
  markUnread.resolve({ session: summary('s1', { unreadAt: 'server-at' }) });
  await flush();
  await p1;
  await p2;
  assert.deepEqual(seen, ['server-at']);
});

test('auto-read falls back to the cached row timestamp when no server row exists yet', async () => {
  const host = new FakeHost();
  const cached = summary('s1', { unreadAt: 'cached-mark' });
  // Cold start paints from the list cache: the row is visible, serverRows is empty.
  host.rows.set('s1', cached);
  const queue = new OptimisticSessionQueue(host);
  const seen: Array<string | undefined> = [];
  const pending = queue.enqueue({
    sessionId: 's1',
    kind: 'unread',
    replaceKey: '',
    dedupeKey: 'unread-read:cached-mark',
    patch: { unreadAt: undefined },
    request: (ctx) => {
      seen.push(unreadClearTimestamp(ctx, cached));
      return Promise.resolve({
        session: summary('s1', { unreadAt: 'newer-mark' }),
      });
    },
  });
  await pending;
  assert.deepEqual(seen, ['cached-mark'], 'the cache-painted unread mark guards the clear');

  const authoritative = summary('s1', { unreadAt: 'server-mark' });
  host.serverRows.set('s1', authoritative);
  const context = { getAuthoritative: () => host.getServerRow('s1'), getRow: () => host.getRow('s1') };
  assert.equal(
    unreadClearTimestamp(context, { unreadAt: 'stale-cached-mark' }),
    'server-mark',
    'the authoritative row wins when it exists',
  );
});

test('rename confirms the server title patch without overwriting other fields', async () => {
  const host = new FakeHost();
  const base = summary('s1', { title: 'old' });
  host.rows.set('s1', base);
  host.serverRows.set('s1', base);
  const queue = new OptimisticSessionQueue(host);
  const pending = queue.enqueue({
    sessionId: 's1',
    kind: 'rename',
    patch: { title: 'new' },
    request: async () => ({ title: 'normalized' }),
  });
  assert.equal(host.rows.get('s1')?.title, 'new');
  await pending;
  assert.equal(host.rows.get('s1')?.title, 'normalized');
  assert.equal(host.serverRows.get('s1')?.title, 'normalized');
  assert.equal(host.errors.length, 0);
});

test('rename confirmation uses the title the server actually wrote, not the optimistic text', async () => {
  const host = new FakeHost();
  const base = summary('s1', { title: '旧标题' });
  host.rows.set('s1', base);
  host.serverRows.set('s1', base);
  const queue = new OptimisticSessionQueue(host);
  const response = deferred<SessionMutationResponse>();
  const pending = queue.enqueue({
    sessionId: 's1',
    kind: 'rename',
    patch: { title: '乐观标题' },
    request: () => response.promise,
  });
  assert.equal(host.rows.get('s1')?.title, '乐观标题', 'optimistic title while the PATCH is in flight');
  response.resolve({ title: '服务端实际写入标题' });
  assert.deepEqual(await pending, { ok: true, superseded: false });
  assert.equal(host.rows.get('s1')?.title, '服务端实际写入标题');
  assert.equal(host.serverRows.get('s1')?.title, '服务端实际写入标题');
  assert.equal(host.rows.get('s1')?.title === '乐观标题', false);
  assert.equal(host.errors.length, 0);
});

test('sticky overlay survives a later-epoch full list and reports blocked ids', () => {
  const current = [summary('a', { pinnedAt: '2026-01-01T00:00:00.000Z' })];
  const incoming = [summary('a')];
  const overlays = new Map<string, LocalOverlay>([
    ['a', { kind: 'patch', epoch: 1, patch: { pinnedAt: undefined }, sticky: true }],
  ]);
  const merged = applyServerFullList({ current, incoming, overlays, requestEpoch: 99, partial: false });
  assert.equal(merged.sessions[0]?.pinnedAt, undefined, 'sticky wins over a newer request epoch');
  assert.equal(merged.overlays.has('a'), true);
  assert.deepEqual(merged.blockedStickyIds, ['a']);
});

test('a complete list missing a sticky row keeps it and reports it blocked; partial does not report missing', () => {
  const overlays: Map<string, LocalOverlay> = new Map([
    ['a', { kind: 'patch', epoch: 1, patch: { pinnedAt: '2026-01-02T00:00:00.000Z' }, sticky: true }],
  ]);
  const full = applyServerFullList({
    current: [summary('a')],
    incoming: [summary('b')],
    overlays,
    requestEpoch: 5,
    partial: false,
  });
  assert.equal(
    full.sessions.some((row) => row.id === 'a'),
    true,
  );
  assert.deepEqual(full.blockedStickyIds, ['a']);
  const partial = applyServerFullList({
    current: [summary('a')],
    incoming: [summary('b')],
    overlays,
    requestEpoch: 5,
    partial: true,
  });
  assert.equal(
    partial.sessions.some((row) => row.id === 'a'),
    true,
  );
  assert.deepEqual(partial.blockedStickyIds, []);
  const partialHit = applyServerFullList({
    current: [summary('a')],
    incoming: [summary('a')],
    overlays,
    requestEpoch: 5,
    partial: true,
  });
  assert.deepEqual(partialHit.blockedStickyIds, ['a']);
});

test('a sticky patch blocks delta rows and removals and reports the id', () => {
  const overlays: Map<string, LocalOverlay> = new Map([
    ['a', { kind: 'patch', epoch: 1, patch: { pinnedAt: undefined }, sticky: true }],
    ['b', { kind: 'patch', epoch: 1, patch: { title: 'local' }, sticky: true }],
  ]);
  const plan = resolveServerDelta({
    sessions: [summary('a', { pinnedAt: '2026-02-01T00:00:00.000Z' })],
    removed: ['b'],
    overlays,
    requestEpoch: 10,
  });
  const a = plan.upserts.find((row) => row.id === 'a');
  assert.equal(a?.pinnedAt, undefined);
  assert.equal(plan.removed.includes('b'), false);
  assert.deepEqual(plan.blockedStickyIds.sort(), ['a', 'b']);
  assert.equal(plan.overlays.has('a'), true);
  assert.equal(plan.overlays.has('b'), true);
});

test('applySessionPatch deletes keys set to undefined; local overlay helpers preserve sticky', () => {
  const row = summary('a', { pinnedAt: '2026-01-01T00:00:00.000Z', unreadAt: 'u1' });
  const patched = applySessionPatch(row, { pinnedAt: undefined, permissionMode: 'plan' });
  assert.equal(Object.hasOwn(patched, 'pinnedAt'), false);
  assert.equal(patched.permissionMode, 'plan');
  assert.equal(patched.unreadAt, 'u1');

  const sticky: LocalOverlay = {
    kind: 'patch',
    epoch: 1,
    patch: { pinnedAt: '2026-02-01T00:00:00.000Z' },
    sticky: true,
  };
  const merged = mergeLocalPatchOverlay(sticky, { permissionMode: 'plan', planBaseMode: null }, 2);
  assert.equal(merged?.kind, 'patch');
  if (merged?.kind === 'patch') {
    assert.equal(merged.sticky, true, 'session_mode merge keeps sticky');
    assert.equal(merged.patch.pinnedAt, '2026-02-01T00:00:00.000Z');
    assert.equal(merged.patch.permissionMode, 'plan');
  }
  const replaced = mergeLocalReplaceOverlay(sticky, summary('a', { title: 'server' }), 3);
  assert.equal(replaced.overlay.kind, 'patch');
  assert.equal(replaced.overlay.kind === 'patch' && replaced.overlay.sticky, true);
  assert.equal(replaced.row.pinnedAt, '2026-02-01T00:00:00.000Z', 'sticky keys cover the incoming row');
  assert.equal(replaced.row.title, 'server');

  const reset = keepStickyOverlays(
    new Map<string, LocalOverlay>([
      ['a', sticky],
      ['b', { kind: 'patch', epoch: 2, patch: { title: 'plain' } }],
      ['c', { kind: 'remove', epoch: 3 }],
    ]),
  );
  assert.deepEqual([...reset.keys()], ['a']);
});

test('relocate applies the target immediately, confirms the server patch, and rolls back on failure', async () => {
  const host = new FakeHost();
  const base = summary('s1', { projectPath: '/repo/a', projectId: 'a' });
  host.rows.set('s1', base);
  host.serverRows.set('s1', base);
  const queue = new OptimisticSessionQueue(host);
  const first = deferred<SessionMutationResponse>();
  const p1 = queue.enqueue({
    sessionId: 's1',
    kind: 'relocate',
    patch: { projectPath: '/repo/b', projectId: 'b' },
    request: () => first.promise,
  });
  assert.equal(host.rows.get('s1')?.projectPath, '/repo/b', 'optimistic relocation is visible before the response');
  assert.equal(host.rows.get('s1')?.projectId, 'b');
  first.resolve({ patch: { projectPath: '/repo/b-real', projectId: 'b-real' } });
  assert.deepEqual(await p1, { ok: true, superseded: false });
  assert.equal(host.rows.get('s1')?.projectPath, '/repo/b-real');
  assert.equal(host.rows.get('s1')?.projectId, 'b-real');
  assert.equal(host.serverRows.get('s1')?.projectPath, '/repo/b-real');

  const second = deferred<SessionMutationResponse>();
  const p2 = queue.enqueue({
    sessionId: 's1',
    kind: 'relocate',
    patch: { projectPath: '/repo/c', projectId: 'c' },
    request: () => second.promise,
  });
  assert.equal(host.rows.get('s1')?.projectPath, '/repo/c');
  second.reject(new Error('relocate failed'));
  assert.deepEqual(await p2, { ok: false, superseded: false });
  assert.equal(host.rows.get('s1')?.projectPath, '/repo/b-real');
  assert.equal(host.rows.get('s1')?.projectId, 'b-real');
  assert.equal(host.errors.length, 1);
});
