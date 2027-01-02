import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item } from '@hermit/protocol';
import {
  createRingState,
  finalizeTailRing,
  pushTailRingItem,
  tailSection,
  trimTailRing,
  TAIL_RING_MAX_BYTES,
  TAIL_RING_MAX_ROWS,
  type TailParseSection,
} from './tail-ring.js';
import {
  certifyTailRing,
  defaultTailUpdatedProvider,
  finalizeTailWindow,
  fitTailHard,
  groupTurnUnits,
  latestTurnUnit,
  normalizeTailWindowRequest,
  selectTailWindow,
  sliceTailWindow,
  tailWireItem,
  TAIL_FRAME_MAX_BYTES,
  TAIL_METADATA_MAX_BYTES,
  TAIL_PROJECTION_MAX_BYTES,
  TAIL_SINGLE_ROW_MAX_BYTES,
  TAIL_WINDOW_DEFAULT_LIMIT,
  TAIL_WINDOW_DEFAULT_MAX_BYTES,
  TAIL_WINDOW_DESKTOP_LIMIT,
  TAIL_WINDOW_DESKTOP_MAX_BYTES,
} from './tail-window.js';
import type { TailCertifyInput } from './tail-window.js';

function user(id: string, text = id, turnId?: string): Item {
  return { id, kind: 'user', text, timestamp: null, ...(turnId ? { turnId } : {}) };
}

function agent(id: string, turnId?: string, text = id): Item {
  return {
    id,
    kind: 'agent_message',
    text,
    fromName: 'peer',
    source: 'session',
    timestamp: null,
    ...(turnId ? { turnId } : {}),
  };
}

function assistant(id: string, turnId?: string, text = id): Item {
  return {
    id,
    kind: 'assistant',
    timestamp: null,
    ...(turnId ? { turnId } : {}),
    blocks: [{ kind: 'text', text }],
  };
}

function internal(id: string, turnId?: string): Item {
  return { id, kind: 'internal', timestamp: null, type: 'system', text: id, ...(turnId ? { turnId } : {}) };
}

function plan(id: string, text = id): Item {
  return { id, kind: 'plan', timestamp: null, plan: { scope: 's', items: [{ content: text, status: 'pending' }] } };
}

function cert(
  items: Item[],
  overrides: Partial<
    Pick<TailCertifyInput, 'ringTruncated' | 'untrackedTruncation' | 'droppedTurnIds' | 'droppedUntaggedVisibleUser'>
  > = {},
): TailCertifyInput {
  return {
    items,
    ringTruncated: overrides.ringTruncated ?? false,
    untrackedTruncation: overrides.untrackedTruncation ?? false,
    droppedTurnIds: overrides.droppedTurnIds ?? new Set<string>(),
    droppedUntaggedVisibleUser: overrides.droppedUntaggedVisibleUser ?? false,
  };
}

function sectionOf(items: Item[], ring = createRingState()): TailParseSection {
  return tailSection(items, [], [], ring);
}

test('groupTurnUnits groups consecutive final turn ids and folds untagged rows into neighbours', () => {
  const items: Item[] = [
    internal('prefix'),
    user('u0', 'q', 't1'),
    internal('i1', 't1'),
    assistant('a0', 't1'),
    user('steer', 's', 't1'),
    assistant('a1', 't1'),
    user('u2', 'q', 't2'),
    assistant('a2', 't2'),
    internal('tail'),
  ];
  const units = groupTurnUnits(items);
  assert.deepEqual(units, [
    { start: 0, end: 6, turnId: 't1' },
    { start: 6, end: 9, turnId: 't2' },
  ]);
  assert.deepEqual(latestTurnUnit(items), { start: 6, end: 9, turnId: 't2' });
  assert.equal(latestTurnUnit([]), null);
});

test('certification accepts a turn unit with leading internal rows before its visible user', () => {
  // The parser can keep queue enqueue/dequeue internal rows at the head of the
  // first/newest unit; the opening prompt is the first visible row.
  const untruncated = certifyTailRing(
    cert([internal('enqueue', 't1'), internal('dequeue', 't1'), user('u1', 'q', 't1'), assistant('a1', 't1')]),
  );
  assert.equal(untruncated.ok, true);
  if (untruncated.ok) assert.equal(untruncated.latest?.turnId, 't1');

  const truncated = certifyTailRing(
    cert([internal('enqueue', 't1'), user('u1', 'q', 't1'), assistant('a1', 't1')], {
      ringTruncated: true,
      droppedTurnIds: new Set(['t0']),
    }),
  );
  assert.equal(truncated.ok, true);

  // Leading internal rows never hide a missing or dropped opening prompt.
  const noUser = certifyTailRing(cert([internal('enqueue', 't1'), assistant('a1', 't1')], { ringTruncated: true }));
  assert.equal(noUser.ok, false);
  if (!noUser.ok) assert.equal(noUser.detail, 'latest-turn-cut');
  const dropped = certifyTailRing(
    cert([internal('enqueue', 't1'), user('u1', 'q', 't1'), assistant('a1', 't1')], {
      ringTruncated: true,
      droppedTurnIds: new Set(['t1']),
    }),
  );
  assert.equal(dropped.ok, false);
  if (!dropped.ok) assert.equal(dropped.detail, 'latest-turn-cut');
});

test('groupTurnUnits falls back to visible user units when no item carries a turn id', () => {
  const items: Item[] = [internal('i0'), user('u0'), internal('i1'), assistant('a0'), user('u1'), assistant('a1')];
  const units = groupTurnUnits(items);
  assert.deepEqual(units, [
    { start: 1, end: 4 },
    { start: 4, end: 6 },
  ]);
  assert.deepEqual(latestTurnUnit(items), { start: 4, end: 6 });
});

test('a peer message counts as a visible turn opener in both grouping modes', () => {
  const fallback: Item[] = [internal('i0'), agent('peer0'), assistant('a0'), agent('peer1'), assistant('a1')];
  assert.deepEqual(groupTurnUnits(fallback), [
    { start: 1, end: 3 },
    { start: 3, end: 5 },
  ]);
  assert.deepEqual(latestTurnUnit(fallback), { start: 3, end: 5 });

  const tagged: Item[] = [agent('peer0', 't1'), assistant('a0', 't1')];
  const certified = certifyTailRing(cert(tagged, { ringTruncated: true, droppedTurnIds: new Set(['t0']) }));
  assert.equal(certified.ok, true);
  if (certified.ok) assert.equal(certified.latest?.turnId, 't1');

  const cut = certifyTailRing(
    cert([agent('peer0', 't1'), assistant('a0', 't1')], { ringTruncated: true, droppedTurnIds: new Set(['t1']) }),
  );
  assert.equal(cut.ok, false);
  if (!cut.ok) assert.equal(cut.detail, 'latest-turn-cut');

  const assistantOnly = certifyTailRing(cert([assistant('a0', 't1')], { ringTruncated: true }));
  assert.equal(assistantOnly.ok, false);
});

test('certification checks untracked truncation before ringTruncated', () => {
  const items = [user('u0', 'q', 't1'), assistant('a0', 't1')];
  for (const ringTruncated of [false, true]) {
    const outcome = certifyTailRing(cert(items, { untrackedTruncation: true, ringTruncated }));
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.equal(outcome.detail, 'unproven-truncation');
  }
  // Even with no visible prompt at all the read-layer loss is reported first.
  const noPrompt = certifyTailRing(cert([internal('only')], { untrackedTruncation: true }));
  assert.equal(noPrompt.ok, false);
  if (!noPrompt.ok) assert.equal(noPrompt.detail, 'unproven-truncation');
});

test('certification handles untruncated, fallback and turn-id rings in fixed order', () => {
  // Untruncated ring with no prompt or turn id: whole ring is the suffix.
  const noPromptOk = certifyTailRing(cert([internal('x')]));
  assert.deepEqual(noPromptOk, { ok: true, latest: null, noPrompt: true });
  // Truncated ring with nothing to anchor the newest prompt.
  const noPromptCut = certifyTailRing(cert([internal('x')], { ringTruncated: true }));
  assert.equal(noPromptCut.ok, false);
  if (!noPromptCut.ok) assert.equal(noPromptCut.detail, 'latest-prompt-missing');

  // Fallback mode: one visible user retained anywhere proves the newest unit start.
  const fallbackItems = [user('u0'), assistant('a0'), user('u1'), assistant('a1')];
  const fallback = certifyTailRing(cert(fallbackItems, { ringTruncated: true }));
  assert.equal(fallback.ok, true);
  if (fallback.ok) assert.equal(fallback.latest?.start, 2);

  // Turn-id mode: the newest turn whole and starting at a visible user passes.
  const turnItems = [user('u0', 'q', 't0'), assistant('a0', 't0'), user('u1', 'q', 't1'), assistant('a1', 't1')];
  const pass = certifyTailRing(cert(turnItems, { ringTruncated: true, droppedTurnIds: new Set(['t0']) }));
  assert.equal(pass.ok, true);

  // The newest turn's opening prompt was dropped even though a steered user of
  // the same turn remains: the normalized id is in the dropped set.
  const steered = [user('steer', 's', 't1'), assistant('a1', 't1')];
  const cut = certifyTailRing(cert(steered, { ringTruncated: true, droppedTurnIds: new Set(['t1']) }));
  assert.equal(cut.ok, false);
  if (!cut.ok) assert.equal(cut.detail, 'latest-turn-cut');

  // Newest unit does not start at a visible user.
  const noOpening = certifyTailRing(cert([assistant('a1', 't1')], { ringTruncated: true }));
  assert.equal(noOpening.ok, false);
  if (!noOpening.ok) assert.equal(noOpening.detail, 'latest-turn-cut');

  // Dropped untagged visible user can only belong to the first unit if the
  // newest unit starts at index 0.
  const untagged = certifyTailRing(
    cert([user('u1', 'q', 't1'), assistant('a1', 't1')], {
      ringTruncated: true,
      droppedUntaggedVisibleUser: true,
    }),
  );
  assert.equal(untagged.ok, false);
  if (!untagged.ok) assert.equal(untagged.detail, 'latest-turn-cut');
  const olderUntagged = certifyTailRing(
    cert([assistant('a0', 't0'), user('u1', 'q', 't1')], {
      ringTruncated: true,
      droppedUntaggedVisibleUser: true,
    }),
  );
  assert.equal(olderUntagged.ok, true);
});

test('selectTailWindow keeps the newest turn whole beyond soft budgets', () => {
  const items: Item[] = [];
  for (let t = 0; t < 8; t += 1) {
    items.push(user(`u${t}`, t === 7 ? 'q'.repeat(20 * 1024) : `q${t}`, `t${t}`));
    items.push(assistant(`a${t}`, `t${t}`, t === 7 ? 'r'.repeat(20 * 1024) : `r${t}`));
  }
  // The newest turn alone is 2 rows and ~40 KiB: over both 1 row and 32 KiB requests.
  const request = { limit: 1, maxBytes: 32 * 1024 };
  const result = selectTailWindow(cert(items), request);
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.selection.latestStart, 14);
  assert.equal(result.selection.start, 14);
  assert.deepEqual(
    result.selection.items.map((item) => item.id),
    ['u7', 'a7'],
  );
  assert.equal(result.selection.visibleRows, 2);
  assert.equal(result.selection.droppedRows, 14);
  assert.equal(result.selection.trimReason, 'unit-budget');
});

test('selectTailWindow adds whole older turns newest-first and stops before a partial turn', () => {
  const items: Item[] = [];
  for (let t = 0; t < 6; t += 1) {
    items.push(user(`u${t}`, `q${t}`, `t${t}`));
    items.push(assistant(`a${t}`, `t${t}`, `r${t}`));
  }
  const result = selectTailWindow(cert(items), { limit: 5, maxBytes: 32 * 1024 });
  assert.ok(result.ok);
  if (!result.ok) return;
  // Latest turn (2 visible) + newest older turn (2) = 4; adding the next would be 6 > 5.
  assert.deepEqual(
    result.selection.items.map((item) => item.id),
    ['u4', 'a4', 'u5', 'a5'],
  );
  assert.equal(result.selection.start, 8);
  assert.deepEqual(result.selection.unitStarts, [8, 10]);
  assert.equal(result.selection.visibleRows, 4);
});

test('selectTailWindow treats a >512 KiB older row as a barrier for itself and older turns', () => {
  const items: Item[] = [
    user('u0', 'q', 't0'),
    assistant('a0', 't0'),
    user('u1', 'b'.repeat(520 * 1024), 't1'),
    assistant('a1', 't1'),
    user('u2', 'q', 't2'),
    assistant('a2', 't2'),
    user('u3', 'q', 't3'),
    assistant('a3', 't3'),
  ];
  const result = selectTailWindow(cert(items));
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.deepEqual(
    result.selection.items.map((item) => item.id),
    ['u2', 'a2', 'u3', 'a3'],
  );
  assert.equal(result.selection.start, 4);
  assert.equal(result.selection.trimReason, 'barrier');
});

test('selectTailWindow enforces single-row limits in the newest turn with the last visible row exempt', () => {
  const lastOk = selectTailWindow(cert([user('big', 'x'.repeat(520 * 1024))]));
  assert.equal(lastOk.ok, true);

  const nonFinal = selectTailWindow(cert([user('big', 'x'.repeat(520 * 1024)), assistant('a', undefined)]));
  assert.equal(nonFinal.ok, false);
  if (!nonFinal.ok) {
    assert.equal(nonFinal.reason, 'oversized');
    assert.equal(nonFinal.detail, 'latest-row-oversized');
  }

  // Internal rows are never the "last visible row", so a large internal row fails.
  const bigInternal = selectTailWindow(
    cert(
      [user('u', 'q', 't1'), internal('i', 't1'), assistant('a', 't1')].map((item, index) =>
        index === 1 ? { ...item, text: 'x'.repeat(520 * 1024) } : item,
      ),
    ),
  );
  assert.equal(bigInternal.ok, false);
  if (!bigInternal.ok) assert.equal(bigInternal.detail, 'latest-row-oversized');

  // Too large for the newest turn alone: oversized, no partial rows.
  const huge = selectTailWindow(
    cert([
      user('u1', 'q', 't1'),
      assistant('a1', 't1', 'x'.repeat(520 * 1024)),
      assistant('a2', 't1', 'x'.repeat(520 * 1024)),
    ]),
  );
  assert.equal(huge.ok, false);
  if (!huge.ok) assert.equal(huge.reason, 'oversized');
});

test('selectTailWindow rejects read-layer truncation before any size rule', () => {
  const result = selectTailWindow(cert([user('big', 'x'.repeat(520 * 1024))], { untrackedTruncation: true }));
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, 'incomplete');
    assert.equal(result.detail, 'unproven-truncation');
  }
});

test('selectTailWindow returns the whole untruncated no-prompt ring or rejects a truncated one', () => {
  const items = [internal('i0'), internal('i1')];
  const ok = selectTailWindow(cert(items));
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.deepEqual(
      ok.selection.items.map((item) => item.id),
      ['i0', 'i1'],
    );
    assert.equal(ok.selection.start, 0);
  }
  const truncated = selectTailWindow(cert(items, { ringTruncated: true }));
  assert.equal(truncated.ok, false);
  if (!truncated.ok) assert.equal(truncated.detail, 'latest-prompt-missing');
});

test('finalizeTailWindow recomputes the cursor, continuation and updated baseline', () => {
  const source: Item[] = [
    assistant('base-a', 't0', 'answer'),
    plan('base-p', 'the plan'),
    user('u1', 'q', 't1'),
    assistant('a1', 't1'),
  ];
  const finalized = finalizeTailWindow({ sourceItems: source, start: 2, end: 4, ringTruncated: false });
  assert.equal(finalized.before, 'u1');
  assert.equal(finalized.hasMoreBefore, true);
  assert.equal(finalized.updatedItemsComplete, true);
  assert.deepEqual(
    finalized.updatedItems?.map((item) => item.id),
    ['base-p', 'base-a'],
  );

  const fromRing = finalizeTailWindow({ sourceItems: source, start: 0, end: 4, ringTruncated: true });
  assert.equal(fromRing.hasMoreBefore, true);
  assert.equal(fromRing.updatedItems, undefined);
  assert.equal(fromRing.updatedItemsComplete, false);

  const continuing = finalizeTailWindow({
    sourceItems: source,
    start: 0,
    end: 4,
    ringTruncated: false,
    sourceHasMoreBefore: true,
  });
  assert.equal(continuing.hasMoreBefore, true);
  assert.equal(continuing.before, 'base-a');

  const oversizedUpdated = finalizeTailWindow({
    sourceItems: source,
    start: 2,
    end: 4,
    ringTruncated: false,
    updatedProvider: () => ({ items: [plan('huge', 'x'.repeat(520 * 1024))], complete: true }),
  });
  assert.equal(oversizedUpdated.updatedItems, undefined);
  assert.equal(oversizedUpdated.updatedItemsComplete, false);

  const dropped = finalizeTailWindow({
    sourceItems: source,
    start: 2,
    end: 4,
    ringTruncated: false,
    dropUpdated: true,
  });
  assert.equal(dropped.updatedItems, undefined);
  assert.equal(dropped.updatedItemsComplete, false);
});

test('defaultTailUpdatedProvider proves both kinds only when the ring has no truncation', () => {
  const source: Item[] = [assistant('a', 't0'), plan('p'), user('u', 'q', 't1')];
  const complete = defaultTailUpdatedProvider(source, false)(2);
  assert.equal(complete.complete, true);
  assert.deepEqual(
    complete.items?.map((item) => item.id),
    ['p', 'a'],
  );
  const missingKind = defaultTailUpdatedProvider([assistant('a', 't0'), user('u', 'q', 't1')], true)(1);
  assert.deepEqual(missingKind, { items: [], complete: false });
});

test('fitTailHard drops optional evidence, then whole older turns, and never the newest turn', () => {
  const selection = { start: 0, end: 6, latestStart: 4, unitStarts: [0, 2, 4] };
  // Per-unit item bytes: 100k + 300k + 200k = 600k; optional evidence 180k.
  const itemBytes = (start: number) => {
    if (start === 0) return 600 * 1024;
    if (start === 2) return 500 * 1024;
    return 200 * 1024;
  };
  const baseMeasure = (state: { start: number; dropUpdated: boolean; dropDigests: boolean }) => ({
    staticBytes: itemBytes(state.start) + (state.dropUpdated ? 0 : 100 * 1024) + (state.dropDigests ? 0 : 80 * 1024),
  });

  // Optional evidence alone brings it back under 704 KiB.
  const evidenceFit = fitTailHard(selection, baseMeasure);
  assert.ok(evidenceFit.ok);
  if (evidenceFit.ok) {
    assert.equal(evidenceFit.start, 0);
    assert.equal(evidenceFit.dropUpdated, true);
    assert.equal(evidenceFit.dropDigests, true);
    assert.equal(evidenceFit.fitReason, 'updated-dropped');
  }

  // Without enough optional evidence, the oldest turn is dropped as a whole unit.
  const heavyItems = fitTailHard(selection, (state) => ({
    staticBytes: itemBytes(state.start) + (state.dropUpdated ? 0 : 40 * 1024) + 150 * 1024,
  }));
  assert.ok(heavyItems.ok);
  if (heavyItems.ok) {
    assert.equal(heavyItems.start, 2);
    assert.equal(heavyItems.droppedOldUnits, 1);
    assert.equal(heavyItems.fitReason, 'hard-bytes');
  }

  // A newest turn that cannot fit is reported oversized without cutting it.
  const latestTooBig = fitTailHard(selection, () => ({ staticBytes: 760 * 1024 }));
  assert.equal(latestTooBig.ok, false);
  if (!latestTooBig.ok) {
    assert.equal(latestTooBig.reason, 'oversized');
    assert.equal(latestTooBig.detail, 'latest-unit-over-limit');
  }

  // Static bytes fit but the final frame limit is exceeded.
  const frameTooBig = fitTailHard(selection, (state) => ({
    staticBytes: itemBytes(state.start) + (state.dropUpdated ? 0 : 40 * 1024),
    frameBytes: 800 * 1024,
  }));
  assert.equal(frameTooBig.ok, false);
  if (!frameTooBig.ok) assert.equal(frameTooBig.detail, 'oversized-frame');
});

test('fitTailHard accepts a fitted projection without dropping anything', () => {
  const selection = { start: 0, end: 4, latestStart: 2, unitStarts: [0, 2] };
  const fit = fitTailHard(selection, () => ({ staticBytes: 100 * 1024, frameBytes: 120 * 1024 }));
  assert.ok(fit.ok);
  if (fit.ok) {
    assert.equal(fit.start, 0);
    assert.equal(fit.dropUpdated, false);
    assert.equal(fit.dropDigests, false);
    assert.equal(fit.droppedOldUnits, 0);
  }
});

test('ring trimming records original turn ids and visible user evidence in one place', () => {
  const ring = createRingState();
  const items: Item[] = [];
  const dropped: string[] = [];
  const total = 20;
  for (let i = 0; i < total; i += 1) {
    const item = user(`u${i}`, 'x'.repeat(600 * 1024), `native-${i}`);
    items.push(item);
  }
  finalizeTailRing(ring, items, (item) => dropped.push(item.id));
  assert.equal(ring.dropped, true);
  assert.equal(ring.droppedVisibleUser, true);
  assert.equal(ring.droppedUntaggedVisibleUser, false);
  assert.equal(dropped.length, total - items.length);
  assert.ok(items.length > 0);
  assert.ok(ring.bytes <= TAIL_RING_MAX_BYTES);
  for (const item of dropped) {
    const index = Number(item.slice(1));
    assert.ok(ring.droppedTurnIds.has(`native-${index}`));
  }
  const section = tailSection(items, [], [], ring, {
    resolveTurnId: (id) => (id === 'native-3' ? 'client-3' : id),
  });
  assert.ok(section.droppedTurnIds.has('client-3'));
  assert.equal(section.droppedTurnIds.has('native-3'), false);
  assert.equal(section.droppedVisibleUser, true);
  assert.equal(section.untrackedTruncation, false);
});

test('ring trimming by rows and push eviction record untagged visible users', () => {
  const ring = createRingState();
  const items: Item[] = [];
  for (let i = 0; i < TAIL_RING_MAX_ROWS + 40; i += 1) {
    const item = i % 2 === 0 ? user(`u${i}`) : assistant(`a${i}`, `t${i}`);
    pushTailRingItem(ring, items, item);
  }
  assert.ok(items.length <= TAIL_RING_MAX_ROWS);
  assert.equal(ring.dropped, true);
  assert.equal(ring.droppedVisibleUser, true);
  assert.equal(ring.droppedUntaggedVisibleUser, true);
  assert.ok(ring.droppedTurnIds.size > 0);

  const peerRing = createRingState();
  const peerItems: Item[] = [agent('peer0', 't-peer')];
  for (let i = 0; i < TAIL_RING_MAX_ROWS + 20; i += 1) {
    pushTailRingItem(peerRing, peerItems, assistant(`a${i}`, `t-${i}`));
  }
  assert.equal(peerRing.droppedVisibleUser, true);
  assert.equal(peerRing.droppedUntaggedVisibleUser, false);
  assert.ok(peerRing.droppedTurnIds.has('t-peer'));
});

test('ring trimming without a callback still records evidence', () => {
  const ring = createRingState();
  const items: Item[] = [];
  for (let i = 0; i < TAIL_RING_MAX_ROWS + 10; i += 1) {
    items.push(i === 0 ? user('u0') : assistant(`a${i}`, `t${i}`));
  }
  trimTailRing(ring, items);
  assert.equal(ring.droppedVisibleUser, true);
  assert.equal(ring.droppedUntaggedVisibleUser, true);
});

test('normalizeTailWindowRequest clamps to the existing hard budgets', () => {
  assert.deepEqual(normalizeTailWindowRequest(), {
    limit: TAIL_WINDOW_DEFAULT_LIMIT,
    maxBytes: TAIL_WINDOW_DEFAULT_MAX_BYTES,
  });
  assert.deepEqual(normalizeTailWindowRequest({ limit: 9999, maxBytes: 9999 * 1024 }), {
    limit: TAIL_WINDOW_DESKTOP_LIMIT,
    maxBytes: TAIL_WINDOW_DESKTOP_MAX_BYTES,
  });
  assert.deepEqual(normalizeTailWindowRequest({ limit: 0, maxBytes: 1 }), { limit: 1, maxBytes: 32 * 1024 });
  assert.deepEqual(normalizeTailWindowRequest({ limit: Number.NaN, maxBytes: Number.POSITIVE_INFINITY }), {
    limit: TAIL_WINDOW_DEFAULT_LIMIT,
    maxBytes: TAIL_WINDOW_DEFAULT_MAX_BYTES,
  });
});

test('sliceTailWindow keeps canonical metadata and recomputes the sliced cursor and baseline', () => {
  const source: Item[] = [
    assistant('base-a', 't0', 'answer'),
    plan('base-p', 'plan text'),
    user('u1', 'q', 't1'),
    assistant('a1', 't1', 'one'),
    user('u2', 'q', 't2'),
    assistant('a2', 't2', 'two'),
  ];
  const ring = createRingState();
  const canonicalSection = sectionOf(source.slice(2), ring);
  const canonicalItems = source.slice(2).map(tailWireItem);
  const canonical = {
    ...canonicalSection,
    items: canonicalItems,
    updatedItems: [tailWireItem(source[1]!), tailWireItem(source[3]!)],
    updatedItemsComplete: true,
    turnIdDigests: 'AAAA',
    turnIdsComplete: true,
    metadataComplete: true,
    metadataPartial: false,
    before: 'u1',
    hasMoreBefore: false,
    staticBytes: 0,
    ringRows: canonicalItems.length,
    turns: [{ id: 't1', startedAt: null, endedAt: null, source: 'span' as const }],
  };
  const request = normalizeTailWindowRequest({ limit: 2, maxBytes: 32 * 1024 });
  const sliced = sliceTailWindow(canonical, request);
  assert.ok(sliced.ok);
  if (!sliced.ok) return;
  assert.deepEqual(
    sliced.tail.items.map((item) => item.id),
    ['u2', 'a2'],
  );
  assert.equal(sliced.tail.before, 'u2');
  assert.equal(sliced.tail.hasMoreBefore, true);
  assert.equal(sliced.tail.turns?.length, 1);
  assert.equal(sliced.tail.metadataComplete, true);
  assert.equal(sliced.tail.updatedItemsComplete, true);
  // The plan is no longer in the canonical item prefix, so it comes from the canonical baseline;
  // the assistant baseline is the newest one in the canonical prefix.
  assert.deepEqual(
    sliced.tail.updatedItems?.map((item) => item.id),
    ['base-p', 'a1'],
  );
  assert.equal(Object.hasOwn(sliced.tail, 'windowKey'), false);
});

test('hard limits and window budgets stay at their specified values', () => {
  assert.equal(TAIL_SINGLE_ROW_MAX_BYTES, 512 * 1024);
  assert.equal(TAIL_PROJECTION_MAX_BYTES, 704 * 1024);
  assert.equal(TAIL_FRAME_MAX_BYTES, 768 * 1024);
  assert.equal(TAIL_METADATA_MAX_BYTES, 48 * 1024);
  assert.equal(TAIL_WINDOW_DESKTOP_LIMIT, 400);
  assert.equal(TAIL_WINDOW_DESKTOP_MAX_BYTES, 384 * 1024);
  assert.equal(TAIL_WINDOW_DEFAULT_LIMIT, 80);
  assert.equal(TAIL_WINDOW_DEFAULT_MAX_BYTES, 128 * 1024);
  assert.equal(TAIL_RING_MAX_ROWS, 1500);
  assert.equal(TAIL_RING_MAX_BYTES, 8 * 1024 * 1024);
});
