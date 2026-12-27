import assert from 'node:assert/strict';
import test from 'node:test';
import type { ServerMsg } from '@hermit/protocol';
import { isHiddenSkippableFrame, isTrimmableRunFrame, scopeOfFrame } from './session-scope.js';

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
    {
      type: 'session_tail_state',
      sessionId: 'session-a',
      epoch: 'E1',
      metaVersion: 'm1',
      contentOrder: { epoch: 'E1', ms: 1, seq: 1 },
      stateOrder: { epoch: 'E1', ms: 2, seq: 1 },
      summary: { id: 'session-a' } as never,
      tasksComplete: true,
    },
    { type: 'ping' },
  ] satisfies ServerMsg[]) {
    assert.equal(scopeOfFrame(frame, sessionForRun), null, frame.type);
  }
});

test('only restorable run frames are trimmable; local_output and other scopes stay', () => {
  for (const type of [
    'user_item',
    'assistant_started',
    'block_started',
    'block_delta',
    'tool_input',
    'tool_result',
    'notice',
    'background_tasks',
  ] as const satisfies ServerMsg['type'][]) {
    assert.equal(isTrimmableRunFrame(type), true, type);
  }
  for (const type of [
    'local_output',
    'turn_end',
    'run_status',
    'run_removed',
    'permission_request',
    'goal_update',
    'session_activity',
    'session_tail_state',
  ] as const satisfies ServerMsg['type'][]) {
    assert.equal(isTrimmableRunFrame(type), false, type);
  }
});

test('hidden connections may skip only restorable high-frequency global frames', () => {
  for (const type of [
    'sessions_changed',
    'session_activity',
    'subagents_changed',
    'session_tail_ack',
    'session_tail',
    'session_tail_skip',
    'session_tail_state',
  ] as const satisfies ServerMsg['type'][]) {
    assert.equal(isHiddenSkippableFrame(type), true, type);
  }
  for (const type of [
    'permission_request',
    'permission_resolved',
    'question_request',
    'question_resolved',
    'approval_request',
    'approval_resolved',
    'session_attention',
    'turn_end',
    'run_status',
    'run_interrupted',
    'error',
    'session_deleted',
    'run_removed',
    'local_output',
    'subagent_event',
    'run_snapshot',
    'hello',
  ] as const satisfies ServerMsg['type'][]) {
    assert.equal(isHiddenSkippableFrame(type), false, type);
  }
});
