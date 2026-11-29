import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item } from '@hermit/protocol';
import { mutatedItems } from './delta-items.js';

/**
 * A delta appends from the client's cursor, but some rows change in place: the
 * plan card on every update_plan, and the newest assistant row as tool results
 * fold into it. Those rows sit before the cursor and their id never changes, so
 * without an explicit re-send a device keeps showing a call as running after it
 * returned.
 */

function assistant(id: string): Item {
  return {
    id,
    kind: 'assistant',
    blocks: [
      {
        kind: 'tool',
        id: `call_${id}`,
        name: 'Bash',
        input: {},
        running: true,
      },
    ],
  } as unknown as Item;
}

function plan(id: string): Item {
  return { id, kind: 'plan', steps: [] } as unknown as Item;
}

function internal(id: string): Item {
  return { id, kind: 'internal', blocks: [] } as unknown as Item;
}

test('the newest assistant row is re-sent, an older one is not', () => {
  const items = [assistant('a1'), internal('i1'), assistant('a2'), internal('i2')];
  assert.deepEqual(
    mutatedItems(items, 3).map((item) => item.id),
    ['a2'],
  );
});

test('the plan card is re-sent alongside the assistant row', () => {
  const items = [plan('p1'), assistant('a1'), internal('i1')];
  assert.deepEqual(
    mutatedItems(items, 2).map((item) => item.id),
    ['p1', 'a1'],
  );
});

test('a row at the cursor needs no re-send — it is already in the delta', () => {
  const items = [internal('i0'), plan('p1'), assistant('a1')];
  assert.deepEqual(mutatedItems(items, 1), []);
});

test('only the newest plan card counts; an older one never changes', () => {
  const items = [plan('p1'), internal('i1'), plan('p2'), assistant('a1'), internal('i2')];
  assert.deepEqual(
    mutatedItems(items, 4).map((item) => item.id),
    ['p2', 'a1'],
  );
});
