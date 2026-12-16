import assert from 'node:assert/strict';
import test from 'node:test';
import type { ServerMsg } from '@hermit/protocol';
import { scopeOfFrame } from './session-scope.js';

const sessionForRun = (runId: string) => (runId === 'run-a' ? 'session-a' : runId === 'run-b' ? 'session-b' : null);

test('streaming frames resolve their session from the run when the frame has none', () => {
  const frame: ServerMsg = {
    type: 'block_delta',
    runId: 'run-a',
    itemId: 'item-1',
    blockId: 'item-1:0',
    channel: 'text',
    text: 'hi',
  };
  assert.deepEqual(scopeOfFrame(frame, sessionForRun), { sessionId: 'session-a', runId: 'run-a' });
});

test('session-scoped updates carry their session id directly', () => {
  const frame: ServerMsg = { type: 'goal_update', sessionId: 'session-c', goal: null };
  assert.deepEqual(scopeOfFrame(frame, sessionForRun), { sessionId: 'session-c' });
});

test('a draft run has no session id yet but keeps its run id', () => {
  const frame: ServerMsg = {
    type: 'user_item',
    runId: 'run-draft',
    item: {
      kind: 'user',
      id: 'turn-1',
      turnId: 'turn-1',
      text: 'hello',
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  };
  assert.deepEqual(scopeOfFrame(frame, sessionForRun), { sessionId: null, runId: 'run-draft' });
});

test('global frames are never scoped', () => {
  for (const frame of [
    { type: 'turn_end', runId: 'run-a', sessionId: 'session-a' },
    { type: 'sessions_changed', revision: 1, ids: ['session-a'] },
    { type: 'permission_request', runId: 'run-a', requestId: 'r', toolName: 'Bash', toolUseId: null, input: {} },
    { type: 'side_delta', requestId: 'r', text: 'x' },
    { type: 'session_activity', sessionId: 'session-a', activity: { kind: 'waiting', reason: 'model' } },
    { type: 'ping' },
  ] satisfies ServerMsg[]) {
    assert.equal(scopeOfFrame(frame, sessionForRun), null, frame.type);
  }
});
