import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundTaskInfo, Branch, Item, SessionSummary, TurnInfo } from '@hermit/protocol';
import { transformDetailItem } from './detail-pipeline.js';
import * as tailProjection from './tail-projection.js';
import { fitTailMetadata, overlayTailData, projectTail, type ProjectedTail } from './tail-projection.js';
import { createRingState, tailSection, type TailParseSection } from './tail-ring.js';
import { normalizeTailWindowRequest, sliceTailWindow, type TailSliceResult } from './tail-window.js';

function summary(id = 's1'): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: '/tmp/p',
    title: id,
    createdAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1024,
  };
}

function user(id: string, text = id): Item {
  return { id, kind: 'user', text, timestamp: null };
}

function assistant(id: string, turnId = 't1', text = id): Item {
  return {
    id,
    kind: 'assistant',
    timestamp: null,
    turnId,
    blocks: [{ kind: 'text', text }],
  };
}

function planItem(id: string, text: string): Item {
  return {
    id,
    kind: 'plan',
    timestamp: null,
    plan: { scope: 's', items: [{ content: text, status: 'pending' }] },
  };
}

function internal(id: string, raw = '{"type":"system"}', kind = 'internal'): Item {
  return { id, kind: 'internal', timestamp: null, type: kind, text: id, raw };
}

function turn(id: string, nativeId?: string): TurnInfo {
  return { id, ...(nativeId ? { nativeId } : {}), startedAt: null, endedAt: null, source: 'span' };
}

function section(
  items: Item[],
  opts: Omit<
    Partial<
      Pick<
        TailParseSection,
        | 'ringTruncated'
        | 'visibleCount'
        | 'turns'
        | 'branches'
        | 'tasks'
        | 'droppedTurnIds'
        | 'droppedVisibleUser'
        | 'droppedUntaggedVisibleUser'
        | 'untrackedTruncation'
        | 'historyTruncated'
      >
    >,
    'droppedTurnIds' | 'tasks'
  > & {
    droppedTurnIds?: Iterable<string>;
    tasks?: BackgroundTaskInfo[];
  } = {},
): TailParseSection {
  const ring = createRingState();
  if (opts.ringTruncated === true) ring.dropped = true;
  if (opts.untrackedTruncation === true) ring.untrackedTruncation = true;
  if (opts.droppedVisibleUser === true) ring.droppedVisibleUser = true;
  if (opts.droppedUntaggedVisibleUser === true) ring.droppedUntaggedVisibleUser = true;
  for (const id of opts.droppedTurnIds ?? []) ring.droppedTurnIds.add(id);
  const base = tailSection(
    items,
    opts.turns ?? [turn('t1')],
    opts.branches ?? ([{ id: 'main', createdAt: null, lastAt: null, turnIds: ['t1'] }] as unknown as Branch[]),
    ring,
    {
      ...(opts.tasks ? { tasks: opts.tasks } : {}),
      ...(opts.historyTruncated ? { historyTruncated: true } : {}),
    },
  );
  return {
    ...base,
    ...(opts.visibleCount !== undefined ? { visibleCount: opts.visibleCount } : {}),
  };
}

function presenceHelper(): (tail: unknown, turnId?: string | null) => 'present' | 'absent' | 'unknown' {
  const candidate = (tailProjection as unknown as Record<string, unknown>).tailTargetPresence;
  assert.equal(typeof candidate, 'function', 'tailTargetPresence helper must be exported');
  return candidate as (tail: unknown, turnId?: string | null) => 'present' | 'absent' | 'unknown';
}

test('the untruncated ring projection returns the newest turn units in full', () => {
  const items: Item[] = [];
  for (let i = 0; i < 140; i += 1) {
    items.push({ ...user(`u${i}`, `question ${i}`), turnId: `t${i}` });
    items.push({ ...internal(`i${i}`, '{"raw":"big"}'), turnId: `t${i}` });
    items.push(assistant(`a${i}`, `t${i}`));
  }
  const tail = section(items);
  const result = projectTail({ summary: summary(), tail });
  assert.ok(result.ok);
  if (!result.ok) return;
  // 140 small turns fit the canonical desktop soft budget whole.
  const expected = items.map((item) => transformDetailItem(item, false, null));
  assert.deepEqual(result.tail.items, expected);
  assert.equal(result.tail.before, 'u0');
  assert.equal(result.tail.hasMoreBefore, false);
  assert.equal(result.tail.updatedItemsComplete, true);
  assert.equal(result.tail.ringTruncated, false);
  assert.equal(result.tail.ringRows, items.length);
  // Internal raw payloads are stripped from the versioned window.
  for (const item of result.tail.items) {
    if (item.kind === 'internal') assert.equal(item.raw, undefined);
  }

  // A smaller request keeps whole older turns newest-first until the budget fills.
  const small = projectTail({
    summary: summary(),
    tail,
    request: { limit: 9, maxBytes: 32 * 1024 },
  });
  assert.ok(small.ok);
  if (!small.ok) return;
  // Newest turn t139 is whole; no partial older turn is ever included.
  const ids = small.tail.items.map((item) => item.id);
  assert.ok(ids.includes('u139') && ids.includes('i139') && ids.includes('a139'));
  assert.equal(ids.length % 3, 0);
  assert.equal(ids.at(-1), 'a139');
  assert.equal(small.tail.before, ids[0]);
  assert.equal(small.tail.hasMoreBefore, ids[0] !== 'u0');
});

test('a truncated ring without a turn boundary uses the latest visible user unit', () => {
  const items = Array.from({ length: 40 }, (_, i) => user(`u${i}`));
  const result = projectTail({ summary: summary(), tail: section(items, { ringTruncated: true }) });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.tail.ringTruncated, true);
  assert.equal(result.tail.hasMoreBefore, true);
  // All 40 user rows fit the soft budget; historic trimming is not a horizon rejection.
  assert.equal(result.tail.items.length, 40);
  assert.equal(result.tail.before, 'u0');
  assert.equal(result.tail.updatedItemsComplete, false);
});

test('the latest visible row may exceed 512 KiB only while the hard limits fit', () => {
  const allowed = projectTail({
    summary: summary(),
    tail: section([user('big', 'x'.repeat(600 * 1024))]),
  });
  assert.ok(allowed.ok);
  if (!allowed.ok) return;
  assert.equal(allowed.tail.items.length, 1);
  assert.equal(allowed.tail.items[0]!.id, 'big');

  // A non-final row of the newest unit cannot be the exempt latest row.
  const nonFinal = projectTail({
    summary: summary(),
    tail: section([user('big', 'x'.repeat(600 * 1024)), assistant('a1', 't1')]),
  });
  assert.equal(nonFinal.ok, false);
  if (nonFinal.ok) return;
  assert.equal(nonFinal.reason, 'oversized');
  assert.equal(nonFinal.detail, 'latest-row-oversized');

  // The exempt latest row still has to fit the 704 KiB static projection limit.
  const tooLarge = projectTail({
    summary: summary(),
    tail: section([user('big', 'x'.repeat(760 * 1024))]),
  });
  assert.equal(tooLarge.ok, false);
  if (tooLarge.ok) return;
  assert.equal(tooLarge.reason, 'oversized');
  assert.equal(tooLarge.detail, 'latest-unit-over-limit');
});

test('a truncated ring with no provable plan/assistant baseline marks updatedItems incomplete', () => {
  const items: Item[] = [];
  const total = 300;
  // Keep a 260-row suffix (>= horizon) of only user rows. The window exists,
  // but there is no baseline row before it in the retained ring.
  for (let i = 0; i < total; i += 1) items.push(user(`u${i}`));
  const tail = section(items.slice(-260), { ringTruncated: true, visibleCount: 260 });
  const result = projectTail({ summary: summary(), tail });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.tail.updatedItemsComplete, false);
  assert.equal(result.tail.updatedItems, undefined);
  assert.equal(result.tail.hasMoreBefore, true);
  assert.equal(result.tail.ringTruncated, true);
});

test('oversized metadata is trimmed newest-first only with explicit opt-in', () => {
  const turns = Array.from({ length: 700 }, (_, i) => turn(`t${i}`, 'n'.repeat(120)));
  const project = (accept: boolean) => {
    const tail = projectTail({
      summary: summary(),
      tail: section([user('u1'), assistant('a1')], { turns }),
    });
    assert.ok(tail.ok);
    return fitTailMetadata(tail.tail, accept);
  };
  assert.equal(project(false), null);
  const partial = project(true);
  assert.ok(partial);
  assert.equal(partial.metadataPartial, true);
  assert.equal(partial.metadataComplete, false);
  assert.ok(partial.metadata.turns && partial.metadata.turns.length > 0);
  assert.ok(partial.metadata.turns.length < turns.length);
  // Newest suffix: the last turn stays, the oldest omitted count is reported.
  assert.equal(partial.metadata.turns.at(-1)?.id, turns.at(-1)!.id);
  assert.equal(partial.metadataOmitted?.turns, turns.length - partial.metadata.turns.length);
  // Real serialized payload (including omitted envelope) stays within budget.
  assert.ok(partial.bytes <= 48 * 1024);
});

test('metadataIncomplete never claims complete metadata and requires opt-in for partial', () => {
  const tail = projectTail({
    summary: summary(),
    tail: section([user('u1'), assistant('a1')], { turns: [turn('t1', 'small')] }),
    metadataIncomplete: true,
  });
  assert.ok(tail.ok);
  if (!tail.ok) return;
  assert.equal(tail.tail.metadataIncomplete, true);
  // Old clients must not receive an unproven "complete" metadata object.
  assert.equal(fitTailMetadata(tail.tail, false), null);
  const partial = fitTailMetadata(tail.tail, true);
  assert.ok(partial);
  assert.equal(partial.metadataPartial, true);
  assert.equal(partial.metadataComplete, false);
  assert.equal(partial.metadata.turns?.length, 1);
});

test('P1-1: long metadata projects only fitted partial metadata, exact static bytes and bounded turn digests', () => {
  const turns = Array.from({ length: 20_000 }, (_, i) => turn(`turn-${String(i).padStart(5, '0')}-${'x'.repeat(32)}`));
  const result = projectTail({
    summary: summary(),
    tail: section([user('u1'), assistant('a1', turns.at(-1)!.id)], { turns }),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const tail = result.tail as unknown as Record<string, unknown>;
  const raw = JSON.stringify(tail);
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  assert.equal('turnIds' in parsed, false, 'the full turn-id array must not be part of the projection');
  assert.equal(typeof parsed.turnIdDigests, 'string');
  assert.equal(parsed.turnIdsComplete, true);
  assert.equal((parsed.turnIdDigests as string).length, Math.ceil((20_000 * 8) / 3) * 4);
  assert.equal(parsed.metadataPartial, true);
  assert.equal(parsed.metadataComplete, false);
  assert.ok(parsed.metadataOmitted && typeof parsed.metadataOmitted === 'object');
  const omitted = (parsed.metadataOmitted as { turns?: number }).turns ?? 0;
  const fittedTurns = parsed.turns as TurnInfo[] | undefined;
  assert.ok(fittedTurns && fittedTurns.length > 0 && fittedTurns.length < turns.length);
  assert.equal(omitted, turns.length - fittedTurns.length);
  assert.equal(fittedTurns.at(-1)?.id, turns.at(-1)!.id);
  assert.ok(Buffer.byteLength(JSON.stringify(fittedTurns)) <= 48 * 1024);
  assert.ok(Buffer.byteLength(raw) < 1024 * 1024, 'full metadata must not be stored in tail_json');
  assert.equal(parsed.staticBytes, Buffer.byteLength(raw));
  assert.ok((parsed.staticBytes as number) <= 704 * 1024);

  const presence = presenceHelper();
  assert.equal(presence(result.tail, turns[0]!.id), 'present');
  assert.equal(presence(result.tail, turns.at(-1)!.id), 'present');
  assert.equal(presence(result.tail, 'not-a-turn'), 'absent');

  // The wire payload never carries internal digest fields or the full history.
  const fit = fitTailMetadata(result.tail, true);
  assert.ok(fit);
  const wire = overlayTailData(result.tail, fit, false);
  const wireText = JSON.stringify(wire);
  assert.equal(wireText.includes('turnIdDigest'), false);
  assert.equal(wireText.includes('turnIdsComplete'), false);
  assert.equal(wireText.includes('staticBytes'), false);
  assert.equal('turnIds' in wire, false);
});

test('hard fitting drops optional updated evidence before touching the newest unit', () => {
  const items: Item[] = [];
  items.push(assistant('base-assistant', 't0', 'a'.repeat(400 * 1024)));
  items.push(planItem('base-plan', 'p'.repeat(400 * 1024)));
  for (let i = 0; i < 100; i += 1) items.push(user(`u${i}`, `short ${i}`));
  items.push({ ...user('newest-u'), turnId: 't1' });
  items.push(assistant('newest', 't1', 'n'.repeat(400 * 1024)));
  const result = projectTail({ summary: summary(), tail: section(items) });
  assert.ok(result.ok);
  if (!result.ok) return;
  // The newest turn is intact; only the optional baseline is dropped to fit.
  assert.deepEqual(
    result.tail.items.map((item) => item.id),
    ['newest-u', 'newest'],
  );
  assert.equal(result.tail.updatedItems, undefined);
  assert.equal(result.tail.updatedItemsComplete, false);
  assert.equal(result.tail.before, 'newest-u');
  assert.equal(result.tail.hasMoreBefore, true);
  assert.equal(result.tail.turnIdsComplete, false);
});

test('hard fitting drops whole older turns before giving up on the newest turn', () => {
  const items: Item[] = [];
  // Two old turns (~360 KiB total) fit the 384 KiB soft budget before metadata.
  for (let t = 0; t < 2; t += 1) {
    items.push({ ...user(`uo${t}`, 'u'.repeat(90 * 1024)), turnId: `old${t}` });
    items.push(assistant(`ao${t}`, `old${t}`, 'a'.repeat(90 * 1024)));
  }
  items.push({ ...user('unew'), turnId: 'new' });
  items.push(assistant('anew', 'new', 'final'));
  // A large summary forces projection bytes past 704 KiB even after optional
  // evidence and digests are dropped; the oldest turns must go first.
  const bigSummary = { ...summary(), title: 'T'.repeat(380 * 1024) };
  const metadata = {
    turns: [turn('old0'), turn('old1'), turn('new')],
  };
  const result = projectTail({ summary: bigSummary, tail: section(items, metadata) });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.deepEqual(
    result.tail.items.map((item) => item.id),
    ['uo1', 'ao1', 'unew', 'anew'],
  );
  assert.equal(result.tail.before, 'uo1');
  assert.equal(result.tail.hasMoreBefore, true);
  assert.ok(result.tail.staticBytes <= 704 * 1024);
});

test('older turns are added whole newest-first and stop at the soft budget', () => {
  const items: Item[] = [];
  for (let t = 0; t < 5; t += 1) {
    items.push({ ...user(`u${t}`, `q${t}`.repeat(t === 4 ? 1 : 2)), turnId: `t${t}` });
    items.push(assistant(`a${t}`, `t${t}`, `r${t}`));
  }
  const tail = section(items);
  const base = projectTail({ summary: summary(), tail });
  assert.ok(base.ok);
  if (!base.ok) return;
  const baseIds = base.tail.items.map((item) => item.id);
  const result = projectTail({
    summary: summary(),
    tail,
    request: { limit: 4, maxBytes: 32 * 1024 },
  });
  assert.ok(result.ok);
  if (!result.ok) return;
  // Latest turn is whole even when it exceeds the requested row soft budget.
  const ids = result.tail.items.map((item) => item.id);
  assert.deepEqual(ids.slice(-2), ['u4', 'a4']);
  for (const id of baseIds) assert.ok(id);
  // Selected older turns are complete: every selected unit appears with both rows.
  const byTurn = new Map<string, string[]>();
  for (const item of result.tail.items) {
    if (!item.turnId) continue;
    const bucket = byTurn.get(item.turnId) ?? [];
    bucket.push(item.id);
    byTurn.set(item.turnId, bucket);
  }
  for (const [turnId, bucket] of byTurn) {
    const index = Number(turnId.slice(1));
    assert.deepEqual(bucket, [`u${index}`, `a${index}`]);
  }
  assert.equal(result.tail.before, ids[0]);
});

test('the 512 KiB barrier excludes itself and all older turns without failing', () => {
  const items: Item[] = [
    { ...user('old-u', 'old'), turnId: 'old' },
    assistant('old-a', 'old', 'old answer'),
    { ...user('barrier-u', 'b'.repeat(520 * 1024)), turnId: 'barrier' },
    assistant('barrier-a', 'barrier', 'answer'),
    { ...user('new-u', 'new'), turnId: 'new' },
    assistant('new-a', 'new', 'new answer'),
  ];
  const result = projectTail({ summary: summary(), tail: section(items) });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.deepEqual(
    result.tail.items.map((item) => item.id),
    ['new-u', 'new-a'],
  );
  assert.equal(result.tail.before, 'new-u');
  assert.equal(result.tail.hasMoreBefore, true);
});

test('oversized updated baseline rows are dropped and marked incomplete', () => {
  const items: Item[] = [
    assistant('huge-plan-source', 't0', 'base'),
    planItem('huge-plan', 'p'.repeat(520 * 1024)),
    { ...user('new-u'), turnId: 'new' },
    assistant('new-a', 'new', 'answer'),
  ];
  const result = projectTail({ summary: summary(), tail: section(items) });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.tail.updatedItems, undefined);
  assert.equal(result.tail.updatedItemsComplete, false);
  assert.deepEqual(
    result.tail.items.map((item) => item.id),
    ['new-u', 'new-a'],
  );
});

test('truncated rings never claim complete updated baseline evidence', () => {
  const items: Item[] = [
    { ...user('u0'), turnId: 't0' },
    assistant('a0', 't0', 'first'),
    { ...user('u1'), turnId: 't1' },
    assistant('a1', 't1', 'second'),
  ];
  const result = projectTail({
    summary: summary(),
    tail: section(items, { ringTruncated: true, droppedTurnIds: ['t0'] }),
  });
  assert.ok(result.ok);
  if (!result.ok) return;
  // The plan kind is absent from the ring, so completeness cannot be proven.
  assert.equal(result.tail.updatedItems, undefined);
  assert.equal(result.tail.updatedItemsComplete, false);
  assert.equal(result.tail.hasMoreBefore, true);
});

test('P1-2: turn presence is a three-state proof and incomplete digests never prove absence', () => {
  const presence = presenceHelper();
  const complete = projectTail({
    summary: summary(),
    tail: section([user('u1'), assistant('a1', 't1')], { turns: [turn('t1'), turn('t2')] }),
  });
  assert.equal(complete.ok, true);
  if (!complete.ok) return;
  assert.equal(presence(complete.tail, 't1'), 'present');
  assert.equal(presence(complete.tail, 'missing'), 'absent');
  assert.equal(presence(complete.tail, undefined), 'present');

  const incomplete = projectTail({
    summary: summary(),
    tail: section([user('u1'), assistant('a1', 't1')], { turns: [turn('t1'), turn('t2')] }),
    metadataIncomplete: true,
  });
  assert.equal(incomplete.ok, true);
  if (!incomplete.ok) return;
  assert.equal((incomplete.tail as unknown as { turnIdsComplete?: boolean }).turnIdsComplete, false);
  assert.equal(presence(incomplete.tail, 't1'), 'unknown');
  assert.equal(presence(incomplete.tail, 'missing'), 'unknown');

  const truncated = projectTail({
    summary: summary(),
    tail: section(
      Array.from({ length: 260 }, (_, i) => user(`u${i}`)),
      { turns: [turn('t1'), turn('t2')], ringTruncated: true, visibleCount: 260 },
    ),
  });
  assert.equal(truncated.ok, true);
  if (!truncated.ok) return;
  assert.equal(presence(truncated.tail, 't1'), 'present');
  assert.equal(presence(truncated.tail, 'missing'), 'unknown');

  // A complete projected tail without a digest cannot prove absence either.
  assert.equal(
    presence({ turnIdDigests: undefined, turnIdsComplete: false, ringTruncated: false }, 'missing'),
    'unknown',
  );
});

test('P1-1/P1-2: digest budget overflow drops digests, keeps items usable and never claims complete turns', () => {
  const turns = Array.from({ length: 70_000 }, (_, i) => turn(`turn-${String(i).padStart(6, '0')}`));
  const result = projectTail({
    summary: summary(),
    tail: section([user('u1'), assistant('a1', turns.at(-1)!.id)], { turns }),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const parsed = result.tail as unknown as Record<string, unknown>;
  assert.equal(parsed.turnIdDigests, undefined);
  assert.equal(parsed.turnIdsComplete, false);
  assert.equal((parsed.items as Item[]).length, 2);
  assert.equal(parsed.staticBytes, Buffer.byteLength(JSON.stringify(result.tail)));
  assert.ok((parsed.staticBytes as number) <= 704 * 1024);
  const presence = presenceHelper();
  assert.equal(presence(result.tail, turns.at(-1)!.id), 'unknown');
  assert.equal(presence(result.tail, 'missing'), 'unknown');
});

test('projectTail emits schemaVersion 3 and keeps ring evidence out of the wire', () => {
  const items: Item[] = [
    { ...user('u0'), turnId: 't0' },
    assistant('a0', 't0', 'first'),
    { ...user('u1'), turnId: 't1' },
    assistant('a1', 't1', 'second'),
  ];
  const result = projectTail({
    summary: summary(),
    tail: section(items, {
      ringTruncated: true,
      droppedTurnIds: ['t0'],
      droppedVisibleUser: true,
      droppedUntaggedVisibleUser: true,
    }),
  });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.tail.schemaVersion, 3);
  const raw = JSON.stringify(result.tail);
  for (const key of ['droppedTurnIds', 'droppedVisibleUser', 'droppedUntaggedVisibleUser', 'untrackedTruncation']) {
    assert.equal(raw.includes(key), false, `${key} must not serialize into a projection`);
  }
  const wire = JSON.stringify(overlayTailData(result.tail, fitTailMetadata(result.tail, true)!, false));
  for (const key of ['droppedTurnIds', 'droppedVisibleUser', 'droppedUntaggedVisibleUser', 'untrackedTruncation']) {
    assert.equal(wire.includes(key), false, `${key} must not serialize onto the wire`);
  }
});

test('read-layer truncation rejects even when the ring itself was not trimmed', () => {
  const result = projectTail({
    summary: summary(),
    tail: section([user('u0'), assistant('a0', 't0')], { untrackedTruncation: true }),
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, 'incomplete');
  assert.equal(result.detail, 'unproven-truncation');
});

test('turns metadata is independent of a row window that starts after the ring head', () => {
  const items: Item[] = [];
  const turns: TurnInfo[] = [];
  for (let i = 0; i < 30; i += 1) {
    turns.push(turn(`t${i}`));
    items.push({ ...user(`u${i}`, `question ${i}`), turnId: `t${i}` });
    items.push(assistant(`a${i}`, `t${i}`, `answer ${i}`));
  }
  const result = projectTail({
    summary: summary(),
    tail: section(items, { turns }),
    request: normalizeTailWindowRequest({ limit: 2, maxBytes: 40 * 1024 }),
  });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.deepEqual(
    result.tail.items.map((item) => item.id),
    ['u29', 'a29'],
  );
  assert.equal(result.tail.before, 'u29');
  assert.equal(result.tail.hasMoreBefore, true);
  assert.equal(result.tail.metadataComplete, true);
  assert.equal(result.tail.turns?.length, 30);

  // Metadata over 48 KiB is fitted independently, newest-first, with an explicit partial flag.
  const longTurns = Array.from({ length: 400 }, (_, i) =>
    turn(`turn-${String(i).padStart(4, '0')}-${'x'.repeat(200)}`),
  );
  const partial = projectTail({
    summary: summary(),
    tail: section([{ ...user('u0', 'q'), turnId: 't1' }, assistant('a1', 't1', 'a')], {
      turns: [...longTurns, turn('t1')],
    }),
    request: normalizeTailWindowRequest({ limit: 2, maxBytes: 40 * 1024 }),
  });
  assert.ok(partial.ok);
  if (!partial.ok) return;
  assert.equal(partial.tail.metadataPartial, true);
  assert.equal(partial.tail.metadataComplete, false);
  assert.ok((partial.tail.metadataOmitted?.turns ?? 0) > 0);
  assert.ok(partial.tail.turns && partial.tail.turns.length > 0);
  assert.equal(partial.tail.turns.at(-1)?.id, 't1');
  assert.equal(partial.tail.items.length, 2);
});

test('sliceTailWindow equals a direct projection for every smaller request', () => {
  const items: Item[] = [];
  const turns: TurnInfo[] = [];
  const turnSizes = [3, 1, 5, 2, 4, 2, 6, 1, 3, 2, 4, 3, 1, 5, 2, 3, 4, 2, 1, 3];
  for (let t = 0; t < turnSizes.length; t += 1) {
    turns.push(turn(`t${t}`));
    const rows = turnSizes[t]!;
    items.push({ ...user(`u${t}`, `question ${t} ${'q'.repeat((t % 5) * 120)}`), turnId: `t${t}` });
    for (let r = 1; r < rows; r += 1) {
      if (r % 2 === 1) {
        items.push({ ...assistant(`a${t}-${r}`, `t${t}`, `answer ${t}-${r} ${'x'.repeat((r * 700) % 2000)}`) });
      } else {
        items.push({ ...user(`steer-${t}-${r}`, `steer text ${r}`), turnId: `t${t}` });
      }
    }
  }
  const source = section(items, { turns });
  const canonical = projectTail({ summary: summary(), tail: source });
  assert.ok(canonical.ok);
  if (!canonical.ok) return;
  const requests = [
    normalizeTailWindowRequest(),
    normalizeTailWindowRequest({ limit: 400, maxBytes: 384 * 1024 }),
    normalizeTailWindowRequest({ limit: 9, maxBytes: 32 * 1024 }),
    normalizeTailWindowRequest({ limit: 17, maxBytes: 40 * 1024 }),
    normalizeTailWindowRequest({ limit: 80, maxBytes: 64 * 1024 }),
  ];
  for (const request of requests) {
    const direct = projectTail({ summary: summary(), tail: source, request });
    const sliced: TailSliceResult<ProjectedTail> = sliceTailWindow<ProjectedTail>(canonical.tail, request);
    assert.ok(direct.ok);
    assert.ok(sliced.ok);
    if (!direct.ok || !sliced.ok) continue;
    assert.deepEqual(sliced.tail, direct.tail);
    assert.equal(Object.hasOwn(sliced.tail as unknown as object, 'windowKey'), false);
  }

  // Same equivalence over a ring that lost older turns.
  const truncatedSource = section(items.slice(14), {
    turns,
    ringTruncated: true,
    droppedTurnIds: ['t0', 't1', 't2'],
    droppedVisibleUser: true,
  });
  const truncatedCanonical = projectTail({ summary: summary(), tail: truncatedSource });
  assert.ok(truncatedCanonical.ok);
  if (!truncatedCanonical.ok) return;
  for (const request of requests) {
    const direct = projectTail({ summary: summary(), tail: truncatedSource, request });
    const sliced: TailSliceResult<ProjectedTail> = sliceTailWindow<ProjectedTail>(truncatedCanonical.tail, request);
    assert.ok(direct.ok);
    assert.ok(sliced.ok);
    if (!direct.ok || !sliced.ok) continue;
    assert.deepEqual(sliced.tail, direct.tail);
  }
});
