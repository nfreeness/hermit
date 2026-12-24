import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundTaskInfo, Branch, Item, SessionSummary, TurnInfo } from '@hermit/protocol';
import { resolvePageWindow } from '../http/session-page.js';
import { transformDetailItem } from './detail-pipeline.js';
import * as tailProjection from './tail-projection.js';
import { fitTailMetadata, overlayTailData, projectTail } from './tail-projection.js';
import { tailSection, type TailParseSection } from './tail-ring.js';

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
  opts: Partial<Pick<TailParseSection, 'ringTruncated' | 'visibleCount' | 'turns' | 'branches' | 'tasks'>> & {
    tasks?: BackgroundTaskInfo[];
  } = {},
): TailParseSection {
  const base = tailSection(
    items,
    opts.turns ?? [turn('t1')],
    opts.branches ?? ([{ id: 'main', createdAt: null, lastAt: null, turnIds: ['t1'] }] as unknown as Branch[]),
    { bytes: 0, dropped: opts.ringTruncated === true },
    opts.tasks ? { tasks: opts.tasks } : {},
  );
  return { ...base, ...(opts.visibleCount !== undefined ? { visibleCount: opts.visibleCount } : {}) };
}

function presenceHelper(): (tail: unknown, turnId?: string | null) => 'present' | 'absent' | 'unknown' {
  const candidate = (tailProjection as unknown as Record<string, unknown>).tailTargetPresence;
  assert.equal(typeof candidate, 'function', 'tailTargetPresence helper must be exported');
  return candidate as (tail: unknown, turnId?: string | null) => 'present' | 'absent' | 'unknown';
}

test('an untruncated ring window matches resolvePageWindow over the full source', () => {
  const items: Item[] = [];
  for (let i = 0; i < 140; i += 1) {
    items.push(user(`u${i}`, `question ${i}`));
    items.push(internal(`i${i}`, '{"raw":"big"}'));
    items.push(assistant(`a${i}`, `t${i}`));
  }
  const tail = section(items);
  const result = projectTail({ summary: summary(), tail });
  assert.ok(result.ok);
  if (!result.ok) return;
  const window = resolvePageWindow(
    {
      length: items.length,
      idAt: (i) => items[i]!.id,
      kindAt: (i) => items[i]!.kind,
      bytesAt: (i) => Buffer.byteLength(JSON.stringify(items[i]!)),
      slice: (s, e) => items.slice(s, e),
    },
    { limit: 80, maxBytes: 128 * 1024 },
  );
  const expected = items.slice(window.start, window.end).map((item) => transformDetailItem(item, false, null));
  assert.deepEqual(result.tail.items, expected);
  assert.equal(result.tail.before, window.before);
  assert.equal(result.tail.updatedItemsComplete, true);
  assert.equal(result.tail.ringTruncated, false);
  // Internal raw payloads are stripped from the versioned window.
  for (const item of result.tail.items) {
    if (item.kind === 'internal') assert.equal(item.raw, undefined);
  }
});

test('a truncated ring short of the horizon is incomplete, never a guessed window', () => {
  const items = Array.from({ length: 40 }, (_, i) => user(`u${i}`));
  const tail = section(items, { ringTruncated: true, visibleCount: 40 });
  const result = projectTail({ summary: summary(), tail });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, 'incomplete');
  assert.equal(result.detail, 'ring-horizon');
});

test('a >512 KiB row is rejected as oversized-row', () => {
  const items = [user('big', 'x'.repeat(600 * 1024))];
  const result = projectTail({ summary: summary(), tail: section(items) });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, 'oversized');
  assert.equal(result.detail, 'oversized-row');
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

test('P1-1: an oversized window plus updated baseline items fails as oversized-frame', () => {
  const items: Item[] = [];
  items.push(assistant('base-assistant', 't0', 'a'.repeat(400 * 1024)));
  items.push(planItem('base-plan', 'p'.repeat(400 * 1024)));
  for (let i = 0; i < 100; i += 1) items.push(user(`u${i}`, `short ${i}`));
  items.push(assistant('newest', 't1', 'n'.repeat(400 * 1024)));
  const result = projectTail({ summary: summary(), tail: section(items) });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, 'oversized');
  assert.equal(result.detail, 'oversized-frame');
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
