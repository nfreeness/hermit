import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item } from '@hermit/protocol';
import { mergeItems } from '../../web/src/state/runs.ts';
import { groupTurns } from '../../web/src/utils/turns.ts';

/**
 * The client half of the turn-identity contract. The server-side conformance
 * suite (`server/src/agent/turn-identity.test.ts`) proves every harness names a
 * turn with the id Hermit minted for the prompt; these tests prove the merge
 * and grouping then keep one turn while the transcript refresh lands.
 */

function user(id: string, turnId: string): Item {
  return { kind: 'user', id, text: id, timestamp: null, turnId };
}

function assistant(id: string, turnId: string, text: string): Extract<Item, { kind: 'assistant' }> {
  return { kind: 'assistant', id, timestamp: null, blocks: [{ kind: 'text', text }], turnId };
}

function turnEntries(items: Item[]) {
  return groupTurns(items).filter((entry) => entry.kind === 'turn');
}

test('a stale transcript and the live tail of one turn render as one turn', () => {
  const turnId = 'client-turn-1';
  // The transcript is one row behind; the run still carries the final answer.
  const detail = [user('u1', turnId), assistant('a1', turnId, 'working')];
  const live = [user('u1', turnId), assistant('a1', turnId, 'working'), assistant('a2', turnId, 'done')];

  const turns = turnEntries(mergeItems(detail, live));
  assert.equal(turns.length, 1);
  assert.equal(turns[0].kind === 'turn' ? turns[0].turnId : null, turnId);

  const items =
    turns[0].kind === 'turn' ? turns[0].parts.flatMap((part) => (part.kind === 'items' ? part.items : [])) : [];
  assert.deepEqual(
    items.map((item) => item.id),
    ['a1', 'a2'],
  );
});

test('grouping stays strict about turn ids instead of hiding a harness mismatch', () => {
  // Two ids that a runtime failed to alias must stay two groups: guessing here
  // would hide the read-model bug that the turn-identity suite exists to catch.
  const turns = turnEntries([
    user('u1', 'client-turn-1'),
    assistant('a1', 'native-turn-1', 'working'),
    assistant('a2', 'client-turn-1', 'done'),
  ]);
  assert.equal(turns.length, 2);
});
