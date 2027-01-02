import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Item } from '@hermit/protocol';
import {
  collectUnits,
  extractUnits,
  MAX_SESSION_UNIT_CHARS,
  MAX_SESSION_UNITS,
  trimUnitsToBudget,
  UnitCollector,
} from './extract.js';
import type { SearchUnit } from './session-search.js';

function user(id: string, text: string, extra: Partial<Extract<Item, { kind: 'user' }>> = {}): Item {
  return { kind: 'user', id, text, timestamp: '2026-01-01T00:00:00.000Z', ...extra };
}

function assistant(id: string, texts: string[], extra: Partial<Extract<Item, { kind: 'assistant' }>> = {}): Item {
  return {
    kind: 'assistant',
    id,
    timestamp: '2026-01-01T00:00:01.000Z',
    blocks: texts.map((text) => ({ kind: 'text', text })),
    ...extra,
  };
}

function recap(id: string, text: string, extra: Partial<Extract<Item, { kind: 'recap' }>> = {}): Item {
  return { kind: 'recap', id, text, timestamp: '2026-01-01T00:00:02.000Z', ...extra };
}

function agentMessage(id: string, text: string, extra: Partial<Extract<Item, { kind: 'agent_message' }>> = {}): Item {
  return {
    kind: 'agent_message',
    id,
    text,
    fromName: 'peer',
    source: 'session',
    timestamp: '2026-01-01T00:00:03.000Z',
    ...extra,
  };
}

function totalChars(units: SearchUnit[]): number {
  return units.reduce((sum, unit) => sum + unit.text.length, 0);
}

test('under both caps the collector matches extractUnits', () => {
  const items: Item[] = [
    user('u1', '  hello   world  ', { turnId: 't1' }),
    {
      kind: 'assistant',
      id: 'a1',
      timestamp: '2026-01-01T00:00:01.000Z',
      turnId: 't1',
      blocks: [
        { kind: 'thinking', text: 'internal thoughts', done: true },
        { kind: 'text', text: 'first block' },
        { kind: 'tool', id: 'tool1', name: 'Read', input: {}, running: false },
        { kind: 'text', text: '   ' },
        { kind: 'text', text: 'second block' },
      ],
    },
    user('u2', '   \n\t '),
    assistant('a2', ['reply']),
    recap('r1', 'earlier summary', { turnId: 't1' }),
    user('u3', 'next', { turnId: 't2' }),
  ];
  const expected = extractUnits(items);
  assert.deepEqual(collectUnits(items).units, expected);
  assert.equal(collectUnits(items).truncated, false);
});

test('peer messages become agent-role search units at their turn position', () => {
  const items: Item[] = [
    user('u1', 'hello', { turnId: 't1' }),
    agentMessage('m1', 'please check the tests', { turnId: 't1' }),
    assistant('a1', ['done'], { turnId: 't1' }),
    agentMessage('m2', '   '),
    agentMessage('m3', 'second note', { turnId: 't2', source: 'subagent', fromName: 'scout' }),
  ];
  const units = extractUnits(items);
  assert.deepEqual(
    units.map((unit) => [unit.id, unit.itemId, unit.turnId, unit.role, unit.text]),
    [
      ['user:u1', 'u1', 't1', 'user', 'hello'],
      ['agent:m1', 'm1', 't1', 'agent', 'please check the tests'],
      ['a1:0', 'a1', 't1', 'assistant', 'done'],
      ['agent:m3', 'm3', 't2', 'agent', 'second note'],
    ],
  );
  assert.deepEqual(collectUnits(items).units, units);
});

test('a newer recap replaces the retained one at its stream position', () => {
  const collector = new UnitCollector();
  collector.add('user:u1', 'u1', 't1', 'user', null, 'hello');
  collector.add('user:u2', 'u2', 't1', 'user', null, 'middle');
  collector.replaceRecap('r1', 'r1', undefined, null, 'old recap');
  collector.add('user:u3', 'u3', 't1', 'user', null, 'after recap');
  collector.replaceRecap('r2', 'r2', undefined, null, 'new recap');
  assert.deepEqual(
    collector.result().units.map((unit) => `${unit.id}:${unit.text}`),
    ['user:u1:hello', 'user:u2:middle', 'user:u3:after recap', 'recap:r2:new recap'],
  );
  assert.equal(collector.result().truncated, false);

  // A recap that normalizes to empty still removes the retained one.
  collector.replaceRecap('r3', 'r3', undefined, null, '   ');
  assert.deepEqual(
    collector.result().units.map((unit) => unit.id),
    ['user:u1', 'user:u2', 'user:u3'],
  );
  assert.equal(collector.result().dropped, 0);
});

test('collectUnits handles recap replacement among folded items', () => {
  const units = collectUnits([
    user('u1', 'one'),
    recap('r1', 'old'),
    user('u2', 'two'),
    recap('r2', 'new'),
    assistant('a1', ['reply']),
    recap('r3', '   '),
  ]);
  assert.deepEqual(
    units.units.map((unit) => unit.id),
    ['user:u1', 'user:u2', 'a1:0'],
  );
  assert.equal(units.truncated, false);
});

test('the character cap keeps a head prefix and tail suffix in order', () => {
  const collector = new UnitCollector();
  const count = 100;
  const length = 11_000;
  for (let i = 0; i < count; i += 1) {
    collector.add(
      `user:u${i}`,
      `u${i}`,
      undefined,
      'user',
      null,
      `${String(i).padStart(3, '0')}${'x'.repeat(length - 3)}`,
    );
  }
  const result = collector.result();
  assert.equal(result.truncated, true);
  assert.ok(totalChars(result.units) <= MAX_SESSION_UNIT_CHARS);
  assert.ok(result.units.length < count);
  assert.equal(result.dropped, count - result.units.length);
  const ids = result.units.map((unit) => unit.itemId);
  // A prefix and a suffix, whole units, original order, nothing duplicated.
  let split = 0;
  while (split < result.units.length && ids[split] === `u${split}`) split += 1;
  assert.ok(split > 0, 'keeps a head prefix');
  assert.ok(split < result.units.length, 'keeps a tail suffix');
  const tailCount = result.units.length - split;
  for (let j = 0; j < tailCount; j += 1) {
    assert.equal(ids[split + j], `u${count - tailCount + j}`);
  }
  // Tail stays whole and within its half of the budget.
  assert.ok(totalChars(result.units.slice(split)) <= MAX_SESSION_UNIT_CHARS - Math.floor(MAX_SESSION_UNIT_CHARS / 2));
});

test('the char cap splits exactly at 500k head and 500k tail for 50k units', () => {
  const collector = new UnitCollector();
  const length = 50_000;
  const count = 21;
  for (let i = 0; i < count; i += 1) {
    const prefix = `${String(i).padStart(2, '0')}:`;
    collector.add(`user:u${i}`, `u${i}`, undefined, 'user', null, `${prefix}${'x'.repeat(length - prefix.length)}`);
  }
  const result = collector.result();
  assert.equal(result.truncated, true);
  assert.equal(result.units.length, 20);
  assert.equal(result.dropped, 1);
  assert.equal(result.units[0]?.itemId, 'u0');
  assert.equal(result.units[9]?.itemId, 'u9');
  assert.equal(result.units[10]?.itemId, 'u11');
  assert.equal(result.units[19]?.itemId, 'u20');
  assert.equal(totalChars(result.units), MAX_SESSION_UNIT_CHARS);
});

test('the unit cap bounds many small units and the rolling tail keeps the newest', () => {
  const collector = new UnitCollector();
  const count = 12_000;
  for (let i = 0; i < count; i += 1) {
    collector.add(`user:u${i}`, `u${i}`, undefined, 'user', null, `text-${i}`);
  }
  const first = collector.result();
  assert.equal(first.truncated, true);
  assert.ok(first.units.length <= MAX_SESSION_UNITS);
  assert.equal(first.dropped, count - first.units.length);
  assert.equal(first.units[0]?.itemId, 'u0');
  assert.equal(first.units[first.units.length - 1]?.itemId, `u${count - 1}`);

  // Adding more units moves the tail forward; dropped units are never backfilled.
  for (let i = count; i < count + 500; i += 1) {
    collector.add(`user:u${i}`, `u${i}`, undefined, 'user', null, `text-${i}`);
  }
  const next = collector.result();
  assert.ok(next.units.length <= MAX_SESSION_UNITS);
  assert.equal(next.units[0]?.itemId, 'u0');
  assert.equal(next.units[next.units.length - 1]?.itemId, `u${count + 499}`);
  assert.equal(next.dropped, count + 500 - next.units.length);
  assert.ok(next.dropped > first.dropped);
});

test('replacing a recap after a cap does not count the removed recap as dropped', () => {
  // Character overflow with room left in the tail.
  const collector = new UnitCollector();
  const length = 11_000;
  for (let i = 0; i < 100; i += 1) {
    if (i === 2) {
      collector.replaceRecap('r1', 'r1', undefined, null, 'old recap');
      continue;
    }
    const prefix = `${String(i).padStart(3, '0')}:`;
    collector.add(`user:u${i}`, `u${i}`, undefined, 'user', null, `${prefix}${'x'.repeat(length - prefix.length)}`);
  }
  const before = collector.result();
  assert.ok(before.units.some((unit) => unit.id === 'recap:r1'));
  collector.replaceRecap('r2', 'r2', undefined, null, 'new recap');
  const after = collector.result();
  assert.equal(after.dropped, before.dropped);
  assert.equal(
    after.units.some((unit) => unit.id === 'recap:r1'),
    false,
  );
  assert.equal(after.units[after.units.length - 1]?.id, 'recap:r2');
  assert.ok(totalChars(after.units) <= MAX_SESSION_UNIT_CHARS);

  // Unit-count overflow with room in the tail; the recap sits in the tail.
  const many = new UnitCollector();
  for (let i = 0; i < 10_500; i += 1) {
    many.add(`user:u${i}`, `u${i}`, undefined, 'user', null, `text-${i}`);
  }
  many.replaceRecap('r1', 'r1', undefined, null, 'old');
  const beforeMany = many.result();
  const oldRecapPresent = beforeMany.units.some((unit) => unit.id === 'recap:r1');
  many.replaceRecap('r2', 'r2', undefined, null, 'new');
  const afterMany = many.result();
  assert.ok(afterMany.units.length <= MAX_SESSION_UNITS);
  assert.equal(
    afterMany.units.some((unit) => unit.id === 'recap:r1'),
    false,
  );
  assert.equal(afterMany.units[afterMany.units.length - 1]?.id, 'recap:r2');
  // Removing one unit and appending one leaves the dropped count unchanged
  // whether the old recap was retained or already dropped.
  assert.equal(oldRecapPresent, true);
  assert.equal(afterMany.dropped, beforeMany.dropped);
});

test('an empty replacement recap removes the retained recap without counting a drop', () => {
  const collector = new UnitCollector();
  for (let i = 0; i < 10_500; i += 1) {
    collector.add(`user:u${i}`, `u${i}`, undefined, 'user', null, `text-${i}`);
  }
  collector.replaceRecap('r1', 'r1', undefined, null, 'old');
  const before = collector.result();
  assert.ok(before.units.some((unit) => unit.id === 'recap:r1'));
  collector.replaceRecap('r2', 'r2', undefined, null, '  \n ');
  const after = collector.result();
  assert.equal(
    after.units.some((unit) => unit.id === 'recap:r1'),
    false,
  );
  assert.equal(
    after.units.some((unit) => unit.id === 'recap:r2'),
    false,
  );
  assert.equal(after.dropped, before.dropped);
  assert.equal(after.units.length, before.units.length - 1);
});

test('trimUnitsToBudget leaves under-budget lists untouched and splits over-budget ones', () => {
  const units: SearchUnit[] = [
    { id: 'user:u1', itemId: 'u1', role: 'user', timestamp: null, text: 'aaaa' },
    { id: 'user:u2', itemId: 'u2', role: 'user', timestamp: null, text: 'bbbb' },
    { id: 'user:u3', itemId: 'u3', role: 'user', timestamp: null, text: 'cccc' },
  ];
  const under = trimUnitsToBudget(units, 100, 10);
  assert.equal(under.units, units);
  assert.equal(under.dropped, 0);

  const byChars = trimUnitsToBudget(units, 10, 10);
  assert.deepEqual(
    byChars.units.map((unit) => unit.itemId),
    ['u1', 'u3'],
  );
  assert.equal(byChars.dropped, 1);

  const byCount = trimUnitsToBudget(units, 100, 1);
  assert.deepEqual(
    byCount.units.map((unit) => unit.itemId),
    ['u3'],
  );
  assert.equal(byCount.dropped, 2);

  assert.deepEqual(trimUnitsToBudget(units, 0, 10), { units: [], dropped: 3 });
  assert.deepEqual(trimUnitsToBudget(units, 100, 0), { units: [], dropped: 3 });
});
