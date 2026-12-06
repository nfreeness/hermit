import assert from 'node:assert/strict';
import test from 'node:test';

import { formatSessionReferenceMention } from '../../packages/protocol/src/session-reference.ts';
import {
  readSessionDrag,
  SESSION_DRAG_MIME,
  sessionDropDecision,
  writeSessionDrag,
} from '../../web/src/utils/sessionDrag.ts';

function fakeTransfer(): DataTransfer {
  const data = new Map<string, string>();
  return {
    get types() {
      return [...data.keys()];
    },
    getData: (type: string) => data.get(type) ?? '',
    setData: (type: string, value: string) => void data.set(type, value),
  } as unknown as DataTransfer;
}

function mention(sessionId: string): string {
  return formatSessionReferenceMention({ sessionId, label: sessionId });
}

test('a session drag survives the transfer', () => {
  const transfer = fakeTransfer();
  writeSessionDrag(transfer, { id: 's1', title: '会话一' });
  assert.deepEqual(readSessionDrag(transfer), { sessionId: 's1', label: '会话一' });
  assert.equal(transfer.getData(SESSION_DRAG_MIME), '{"sessionId":"s1","label":"会话一"}');
});

test('another drag or a broken payload is not a session', () => {
  const fileTransfer = fakeTransfer();
  fileTransfer.setData('text/plain', '');
  assert.equal(readSessionDrag(fileTransfer), null);

  const broken = fakeTransfer();
  broken.setData(SESSION_DRAG_MIME, 'not json');
  assert.equal(readSessionDrag(broken), null);

  const empty = fakeTransfer();
  empty.setData(SESSION_DRAG_MIME, '{"sessionId":"","label":"x"}');
  assert.equal(readSessionDrag(empty), null);
});

test('the drop inserts only a usable, new reference', () => {
  assert.equal(sessionDropDecision('', 's1', null), 'insert');
  assert.equal(sessionDropDecision(mention('s1'), 's2', null), 'insert');
});

test('a conversation cannot reference itself', () => {
  assert.equal(sessionDropDecision('', 'self', 'self'), 'self');
  assert.equal(sessionDropDecision(mention('self'), 'self', 'self'), 'self');
});

test('an already referenced conversation is not inserted twice', () => {
  assert.equal(sessionDropDecision(mention('s1'), 's1', null), 'duplicate');
  const full = [mention('s1'), mention('s2'), mention('s3')].join(' ');
  assert.equal(sessionDropDecision(full, 's2', null), 'duplicate');
});

test('a fourth distinct conversation is refused', () => {
  const full = [mention('s1'), mention('s2'), mention('s3')].join(' ');
  assert.equal(sessionDropDecision(full, 's4', null), 'limit');
});
