import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item, RunSnapshot, SessionSummary } from '@hermit/protocol';
import {
  DRAFT_EVIDENCE_AFTER_MS,
  DRAFT_EVIDENCE_BEFORE_MS,
  DRAFT_EVIDENCE_MAX_CANDIDATES,
  DRAFT_RECONCILE_RETRY_DELAYS_MS,
  classifyDraftSnapshot,
  draftEvidenceCandidates,
  draftOriginMatches,
  draftRestoreDecision,
  reconcileDraftRun,
  summarizeDraftTitle,
  type DraftOwner,
  type ReconcileDraftDeps,
} from '../../web/src/state/draftRun.ts';

const SENT_AT = Date.parse('2026-12-26T10:00:00.000Z');
const at = (offsetMs: number) => new Date(SENT_AT + offsetMs).toISOString();

function session(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: '/repo',
    backend: 'claude-code',
    title: 'hello',
    createdAt: at(0),
    updatedAt: at(0),
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1,
    ...extra,
  };
}

function owner(extra: Partial<DraftOwner> = {}): DraftOwner {
  return {
    runId: 'run-1',
    cwd: '/repo',
    backend: 'claude-code',
    sentText: 'hello',
    sentImages: [],
    itemId: 'item-1',
    expectsUserRow: true,
    sentAt: SENT_AT,
    knownSessionIds: ['s-old'],
    ...extra,
  };
}

function snapshot(extra: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId: 'run-1',
    sessionId: null,
    cwd: '/repo',
    startedAt: new Date(SENT_AT).toISOString(),
    status: 'idle',
    events: [],
    seq: 1,
    ...extra,
  };
}

function userItem(id: string, text = 'hello'): Item {
  return { kind: 'user', id, text, timestamp: null };
}

interface Harness {
  deps: ReconcileDraftDeps;
  refreshes: Array<{ revision?: number; fresh: true }>;
  detailReads: string[];
  sleeps: number[];
  setCurrent: (value: boolean) => void;
}

function harness(
  draft: DraftOwner,
  lists: Array<{ sessions: SessionSummary[]; indexBuilding: boolean } | null | Error>,
  details: Record<string, Item[] | Error> = {},
  options: { supportsOriginRun?: boolean; retryDelaysMs?: readonly number[]; revision?: number } = {},
): Harness {
  const refreshes: Harness['refreshes'] = [];
  const detailReads: string[] = [];
  const sleeps: number[] = [];
  let current = true;
  const controller = new AbortController();
  const deps: ReconcileDraftDeps = {
    draft,
    ...(options.revision !== undefined ? { revision: options.revision } : {}),
    supportsOriginRun: options.supportsOriginRun ?? true,
    refreshList: async (request) => {
      refreshes.push(request);
      const next = lists.shift();
      if (next === undefined) throw new Error('unexpected list refresh');
      if (next instanceof Error) throw next;
      return next;
    },
    readDetail: async (sessionId) => {
      detailReads.push(sessionId);
      const next = details[sessionId];
      if (next === undefined) throw new Error(`missing detail fixture for ${sessionId}`);
      if (next instanceof Error) throw next;
      return next;
    },
    isCurrent: () => current && !controller.signal.aborted,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    signal: controller.signal,
    ...(options.retryDelaysMs ? { retryDelaysMs: options.retryDelaysMs } : {}),
  };
  return {
    deps,
    refreshes,
    detailReads,
    sleeps,
    setCurrent: (value) => {
      current = value;
    },
  };
}

test('summarizeDraftTitle cleans tags and whitespace and truncates by code point', () => {
  assert.equal(summarizeDraftTitle('  <tag>hello</tag>\n  world  '), 'hello world');
  assert.equal(summarizeDraftTitle('a'.repeat(60)), 'a'.repeat(60));
  const emoji = '😀'.repeat(61);
  assert.equal(summarizeDraftTitle(emoji), `${'😀'.repeat(60)}…`);
  assert.equal(summarizeDraftTitle(''), '');
});

test('draftRestoreDecision restores only into an owned, still-empty draft', () => {
  assert.deepEqual(
    draftRestoreDecision({
      owned: false,
      sentText: 'old',
      sentImageCount: 1,
      currentText: '',
      currentImageCount: 0,
    }),
    { restoreText: false, restoreImages: false },
  );
  assert.deepEqual(
    draftRestoreDecision({
      owned: true,
      sentText: 'old',
      sentImageCount: 1,
      currentText: 'new draft',
      currentImageCount: 0,
    }),
    { restoreText: false, restoreImages: false },
  );
  assert.deepEqual(
    draftRestoreDecision({
      owned: true,
      sentText: 'old',
      sentImageCount: 2,
      currentText: '',
      currentImageCount: 1,
    }),
    { restoreText: false, restoreImages: false },
  );
  assert.deepEqual(
    draftRestoreDecision({
      owned: true,
      sentText: '/goal clear',
      sentImageCount: 0,
      currentText: '',
      currentImageCount: 0,
    }),
    { restoreText: false, restoreImages: false },
  );
  assert.deepEqual(
    draftRestoreDecision({
      owned: true,
      sentText: '',
      sentImageCount: 2,
      currentText: '',
      currentImageCount: 0,
    }),
    { restoreText: false, restoreImages: true },
  );
  assert.deepEqual(
    draftRestoreDecision({
      owned: true,
      sentText: 'old',
      sentImageCount: 0,
      currentText: '',
      currentImageCount: 2,
    }),
    { restoreText: true, restoreImages: false },
  );
});

test('classifyDraftSnapshot promotes a session id, waits on live runs, and rolls back finished idle runs', () => {
  assert.deepEqual(classifyDraftSnapshot(undefined), { kind: 'missing' });
  assert.deepEqual(classifyDraftSnapshot(snapshot({ sessionId: 's-1' })), { kind: 'promote', sessionId: 's-1' });
  assert.deepEqual(classifyDraftSnapshot(snapshot({ sessionId: 's-1', status: 'idle' })), {
    kind: 'promote',
    sessionId: 's-1',
  });
  assert.deepEqual(classifyDraftSnapshot(snapshot({ status: 'running' })), { kind: 'wait' });
  assert.deepEqual(classifyDraftSnapshot(snapshot({ status: 'requires_action' })), { kind: 'wait' });
  assert.deepEqual(classifyDraftSnapshot(snapshot({ status: 'idle', error: 'boom', aborted: true })), {
    kind: 'rollback',
    reason: 'turn_end_error',
    error: 'boom',
  });
  assert.deepEqual(classifyDraftSnapshot(snapshot({ status: 'idle', aborted: true })), {
    kind: 'rollback',
    reason: 'aborted',
  });
  assert.deepEqual(classifyDraftSnapshot(snapshot({ status: 'idle' })), {
    kind: 'rollback',
    reason: 'connection_lost',
  });
});

test('origin matches are exact run ids, never titles, goal state, timestamps or extra user rows', () => {
  const sessions = [
    session('renamed', {
      originRunId: 'run-1',
      title: '改名后的标题',
      updatedAt: at(-30 * 60_000),
      createdAt: at(-30 * 60_000),
      goal: { condition: 'done', active: true, paused: false },
      messageCount: 12,
    }),
    session('other-window', {
      originRunId: 'run-2',
      title: 'hello',
      createdAt: at(0),
    }),
    session('same-title', { title: 'hello' }),
  ];
  assert.deepEqual(
    draftOriginMatches(sessions, 'run-1').map((row) => row.id),
    ['renamed'],
  );
  assert.equal(draftOriginMatches(sessions, 'run-missing').length, 0);
});

test('new server promotes a unique origin match even when title, time, goal and user rows changed', async () => {
  const fake = owner();
  const h = harness(
    fake,
    [
      {
        indexBuilding: false,
        sessions: [
          session('s-new', {
            originRunId: 'run-1',
            title: '完全不同的标题',
            updatedAt: at(-60 * 60_000),
            createdAt: at(-60 * 60_000),
            goal: { condition: '完成', active: false, met: true },
            messageCount: 9,
          }),
          session('s-other', { originRunId: 'run-2', title: 'hello', createdAt: at(0) }),
          session('s-same', { title: 'hello', createdAt: at(0) }),
        ],
      },
    ],
    {},
    { revision: 42 },
  );
  const outcome = await reconcileDraftRun(h.deps);
  assert.deepEqual(outcome, { kind: 'promoted', sessionId: 's-new' });
  assert.deepEqual(h.refreshes, [{ revision: 42, fresh: true }]);
  assert.deepEqual(h.detailReads, []);
});

test('new server reports multiple_origins without reading details', async () => {
  const h = harness(owner(), [
    {
      indexBuilding: false,
      sessions: [session('a', { originRunId: 'run-1' }), session('b', { originRunId: 'run-1' })],
    },
  ]);
  assert.deepEqual(await reconcileDraftRun(h.deps), { kind: 'unconfirmed', reason: 'multiple_origins' });
  assert.deepEqual(h.detailReads, []);
});

test('partial origin matches promote immediately', async () => {
  const h = harness(owner(), [
    {
      indexBuilding: true,
      sessions: [session('s-new', { originRunId: 'run-1', title: 'partial' })],
    },
  ]);
  assert.deepEqual(await reconcileDraftRun(h.deps), { kind: 'promoted', sessionId: 's-new' });
  assert.equal(h.refreshes.length, 1);
  assert.deepEqual(h.detailReads, []);
});

test('partial without origin retries with bounded backoff, then promotes when origin appears', async () => {
  const h = harness(
    owner(),
    [
      { indexBuilding: true, sessions: [] },
      { indexBuilding: false, sessions: [session('s-new', { originRunId: 'run-1' })] },
    ],
    {},
    { retryDelaysMs: [17, 23] },
  );
  assert.deepEqual(await reconcileDraftRun(h.deps), { kind: 'promoted', sessionId: 's-new' });
  assert.deepEqual(h.sleeps, [17]);
  assert.equal(h.refreshes.length, 2);
  assert.deepEqual(h.detailReads, []);
});

test('persistent partial becomes partial_timeout after bounded retries', async () => {
  const partial = { indexBuilding: true, sessions: [] };
  const h = harness(owner(), [partial, partial, partial, partial], {}, { retryDelaysMs: [5, 10, 20] });
  assert.deepEqual(await reconcileDraftRun(h.deps), { kind: 'unconfirmed', reason: 'partial_timeout' });
  assert.deepEqual(h.sleeps, [5, 10, 20]);
  assert.equal(h.refreshes.length, 1 + DRAFT_RECONCILE_RETRY_DELAYS_MS.length);
  assert.deepEqual(h.detailReads, []);
});

test('a list failure or discarded stale/superseded result becomes list_failed, never silent', async () => {
  const failed = harness(owner(), [null]);
  assert.deepEqual(await reconcileDraftRun(failed.deps), { kind: 'unconfirmed', reason: 'list_failed' });
  const thrown = harness(owner(), [new Error('network')]);
  assert.deepEqual(await reconcileDraftRun(thrown.deps), { kind: 'unconfirmed', reason: 'list_failed' });
});

test('new server without origin never rolls back unprovable drafts', async () => {
  const plain = harness(owner({ expectsUserRow: false }), [{ indexBuilding: false, sessions: [] }]);
  assert.deepEqual(await reconcileDraftRun(plain.deps), { kind: 'unconfirmed', reason: 'no_provable_item' });
  assert.deepEqual(plain.detailReads, []);

  const noItem = harness(owner({ itemId: undefined }), [{ indexBuilding: false, sessions: [] }]);
  assert.deepEqual(await reconcileDraftRun(noItem.deps), { kind: 'unconfirmed', reason: 'no_provable_item' });
  assert.deepEqual(noItem.detailReads, []);

  const emptyItem = harness(owner({ itemId: '   ' }), [{ indexBuilding: false, sessions: [] }]);
  assert.deepEqual(await reconcileDraftRun(emptyItem.deps), { kind: 'unconfirmed', reason: 'no_provable_item' });
  assert.deepEqual(emptyItem.detailReads, []);
});

test('evidence candidates follow project, backend normalization, known ids, createdAt window and ordering', () => {
  const draft = owner({ knownSessionIds: ['s-known'] });
  const result = draftEvidenceCandidates(
    [
      session('ok-tie-b', { createdAt: at(DRAFT_EVIDENCE_BEFORE_MS) }),
      session('ok-tie-a', { createdAt: at(DRAFT_EVIDENCE_BEFORE_MS) }),
      session('ok-after', { createdAt: at(DRAFT_EVIDENCE_AFTER_MS), backend: undefined }),
      session('s-known', { createdAt: at(0) }),
      session('wrong-project', { projectPath: '/other', createdAt: at(0) }),
      session('wrong-backend', { backend: 'codex', createdAt: at(0) }),
      session('too-early', { createdAt: at(-DRAFT_EVIDENCE_BEFORE_MS - 1) }),
      session('too-late', { createdAt: at(DRAFT_EVIDENCE_AFTER_MS + 1) }),
      session('null-created', { createdAt: null }),
      session('bad-created', { createdAt: 'not-a-date' }),
    ],
    draft,
  );
  assert.equal(result.incomplete, false);
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.id),
    ['ok-tie-a', 'ok-tie-b', 'ok-after'],
  );
  assert.equal(result.total, 3);
  // Missing backend normalizes to claude-code; a Codex draft only matches Codex.
  const codexCandidates = draftEvidenceCandidates(
    [
      session('codex', { backend: 'codex', createdAt: at(0) }),
      session('legacy', { backend: undefined, createdAt: at(0) }),
    ],
    owner({ backend: 'codex' }),
  );
  assert.deepEqual(
    codexCandidates.candidates.map((candidate) => candidate.id),
    ['codex'],
  );
});

test('evidence candidates cap at five and flag overflow for evidence_incomplete', async () => {
  const rows = Array.from({ length: DRAFT_EVIDENCE_MAX_CANDIDATES + 1 }, (_, index) =>
    session(`s-${String(index).padStart(2, '0')}`, { createdAt: at(index * 1000) }),
  );
  const result = draftEvidenceCandidates(rows, owner({ knownSessionIds: [] }));
  assert.equal(result.candidates.length, DRAFT_EVIDENCE_MAX_CANDIDATES);
  assert.equal(result.total, DRAFT_EVIDENCE_MAX_CANDIDATES + 1);
  assert.equal(result.incomplete, true);
  // Closest candidate to sentAt sorts first.
  assert.equal(result.candidates[0]?.id, 's-00');

  const h = harness(owner({ knownSessionIds: [] }), [{ indexBuilding: false, sessions: rows }]);
  assert.deepEqual(await reconcileDraftRun(h.deps), { kind: 'unconfirmed', reason: 'evidence_incomplete' });
  assert.deepEqual(h.detailReads, []);
});

test('new server missing origin reads bounded candidate details and promotes a unique itemId hit', async () => {
  const draft = owner();
  const h = harness(
    draft,
    [
      {
        indexBuilding: false,
        sessions: [
          session('s-near', { createdAt: at(1000) }),
          session('s-far', { createdAt: at(-2000) }),
          session('s-other-project', { projectPath: '/other', createdAt: at(0) }),
        ],
      },
    ],
    {
      's-near': [userItem('other-item'), userItem('item-1')],
      's-far': [userItem('item-2')],
    },
  );
  assert.deepEqual(await reconcileDraftRun(h.deps), { kind: 'promoted', sessionId: 's-near' });
  assert.deepEqual(h.detailReads, ['s-near', 's-far']);
});

test('new server evidence detects multiple itemId hits and reads every bounded candidate', async () => {
  const h = harness(
    owner(),
    [
      {
        indexBuilding: false,
        sessions: [session('a', { createdAt: at(0) }), session('b', { createdAt: at(1000) })],
      },
    ],
    { a: [userItem('item-1')], b: [userItem('item-1')] },
  );
  assert.deepEqual(await reconcileDraftRun(h.deps), { kind: 'unconfirmed', reason: 'multiple_items' });
  assert.deepEqual(h.detailReads, ['a', 'b']);
});

test('new server evidence detail error becomes detail_failed with only a stable code', async () => {
  const statusError = Object.assign(new Error('409 secret body'), { status: 409 });
  const h = harness(owner(), [{ indexBuilding: false, sessions: [session('a', { createdAt: at(0) })] }], {
    a: statusError,
  });
  const outcome = await reconcileDraftRun(h.deps);
  assert.equal(outcome.kind, 'unconfirmed');
  if (outcome.kind === 'unconfirmed') {
    assert.equal(outcome.reason, 'detail_failed');
    assert.equal(outcome.code, 'http_409');
  }

  const timeout = Object.assign(new Error('request timeout'), { code: 'timeout' });
  const timed = harness(owner(), [{ indexBuilding: false, sessions: [session('a', { createdAt: at(0) })] }], {
    a: timeout,
  });
  const timedOutcome = await reconcileDraftRun(timed.deps);
  assert.equal(timedOutcome.kind, 'unconfirmed');
  if (timedOutcome.kind === 'unconfirmed') {
    assert.equal(timedOutcome.reason, 'detail_failed');
    assert.equal(timedOutcome.code, 'timeout');
  }
});

test('new server evidence all successful with no hit rolls back connection_lost', async () => {
  const h = harness(owner(), [{ indexBuilding: false, sessions: [session('a', { createdAt: at(0) })] }], {
    a: [userItem('someone-else')],
  });
  assert.deepEqual(await reconcileDraftRun(h.deps), { kind: 'rollback', reason: 'connection_lost' });
  assert.deepEqual(h.detailReads, ['a']);
});

test('createdAt outside the evidence window yields rollback when no candidate remains', async () => {
  const h = harness(owner(), [{ indexBuilding: false, sessions: [session('old', { createdAt: at(-600_000) })] }]);
  assert.deepEqual(await reconcileDraftRun(h.deps), { kind: 'rollback', reason: 'connection_lost' });
  assert.deepEqual(h.detailReads, []);
});

test('old server without origin capability never rolls back and only promotes on exact itemId evidence', async () => {
  const noEvidence = harness(
    owner({ itemId: undefined }),
    [{ indexBuilding: false, sessions: [session('a', { createdAt: at(0) })] }],
    {},
    { supportsOriginRun: false },
  );
  assert.deepEqual(await reconcileDraftRun(noEvidence.deps), {
    kind: 'unconfirmed',
    reason: 'legacy_no_evidence',
  });

  const completeMiss = harness(
    owner(),
    [{ indexBuilding: false, sessions: [session('a', { createdAt: at(0) })] }],
    { a: [userItem('other-user-row')] },
    { supportsOriginRun: false },
  );
  assert.deepEqual(await reconcileDraftRun(completeMiss.deps), {
    kind: 'unconfirmed',
    reason: 'legacy_no_evidence',
  });

  const unique = harness(
    owner(),
    [{ indexBuilding: false, sessions: [session('a', { createdAt: at(0) })] }],
    { a: [userItem('other-window-row'), userItem('item-1')] },
    { supportsOriginRun: false },
  );
  assert.deepEqual(await reconcileDraftRun(unique.deps), { kind: 'promoted', sessionId: 'a' });
});

test('old server evidence errors and overflow stay unconfirmed like the new server', async () => {
  const failed = harness(
    owner(),
    [{ indexBuilding: false, sessions: [session('a', { createdAt: at(0) })] }],
    { a: new Error('boom') },
    { supportsOriginRun: false },
  );
  const outcome = await reconcileDraftRun(failed.deps);
  assert.equal(outcome.kind, 'unconfirmed');
  if (outcome.kind === 'unconfirmed') assert.equal(outcome.reason, 'detail_failed');

  const rows = Array.from({ length: DRAFT_EVIDENCE_MAX_CANDIDATES + 1 }, (_, index) =>
    session(`s-${index}`, { createdAt: at(index * 1000) }),
  );
  const overflow = harness(
    owner({ knownSessionIds: [] }),
    [{ indexBuilding: false, sessions: rows }],
    {},
    { supportsOriginRun: false },
  );
  assert.deepEqual(await reconcileDraftRun(overflow.deps), {
    kind: 'unconfirmed',
    reason: 'evidence_incomplete',
  });
});

test('old server partial hit promotes, misses retry to partial_timeout, and complete retry ends legacy_no_evidence', async () => {
  const partialHit = harness(
    owner(),
    [{ indexBuilding: true, sessions: [session('a', { createdAt: at(0) })] }],
    { a: [userItem('item-1')] },
    { supportsOriginRun: false },
  );
  assert.deepEqual(await reconcileDraftRun(partialHit.deps), { kind: 'promoted', sessionId: 'a' });

  const missThenComplete = harness(
    owner(),
    [
      { indexBuilding: true, sessions: [] },
      { indexBuilding: false, sessions: [] },
    ],
    {},
    { supportsOriginRun: false, retryDelaysMs: [3] },
  );
  assert.deepEqual(await reconcileDraftRun(missThenComplete.deps), {
    kind: 'unconfirmed',
    reason: 'legacy_no_evidence',
  });
  assert.deepEqual(missThenComplete.sleeps, [3]);

  const partials = { indexBuilding: true, sessions: [] };
  const timeout = harness(
    owner(),
    [partials, partials, partials],
    {},
    { supportsOriginRun: false, retryDelaysMs: [1, 2] },
  );
  assert.deepEqual(await reconcileDraftRun(timeout.deps), { kind: 'unconfirmed', reason: 'partial_timeout' });
});

test('discards late results after navigation, input, new hello or abort', async () => {
  const afterList = harness(owner(), [
    { indexBuilding: false, sessions: [session('s-new', { originRunId: 'run-1' })] },
  ]);
  const originalRefresh = afterList.deps.refreshList;
  afterList.deps.refreshList = async (request) => {
    const result = await originalRefresh(request);
    afterList.setCurrent(false);
    return result;
  };
  assert.deepEqual(await reconcileDraftRun(afterList.deps), { kind: 'discarded' });

  const afterDetail = harness(owner(), [{ indexBuilding: false, sessions: [session('a', { createdAt: at(0) })] }], {
    a: [userItem('item-1')],
  });
  const originalRead = afterDetail.deps.readDetail;
  afterDetail.deps.readDetail = async (sessionId, signal) => {
    const result = await originalRead(sessionId, signal);
    afterDetail.setCurrent(false);
    return result;
  };
  assert.deepEqual(await reconcileDraftRun(afterDetail.deps), { kind: 'discarded' });
});
