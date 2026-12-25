import assert from 'node:assert/strict';
import test from 'node:test';
import type { ImageRef, RunResyncPayload, RunSnapshot, ServerMsg } from '@hermit/protocol';
import {
  appendComposerText,
  clearInFlightSends,
  confirmInFlightSend,
  mergeRestoredDraft,
  recordInFlightSend,
  takeInFlightSends,
  type InFlightSend,
} from '../../web/src/state/inFlightSends.ts';
import { emptyRuns, runsReducer, type RunsState } from '../../web/src/state/runs.ts';

const NOW = '2026-01-01T00:00:00.000Z';

function image(id: string): ImageRef {
  return { id, url: `/api/attachments/${id}`, mediaType: 'image/png', byteLength: 10 };
}

function send(runId: string, itemId: string, extra: Partial<InFlightSend> = {}): InFlightSend {
  return {
    runId,
    itemId,
    sessionId: 'session-1',
    text: `text-${runId}`,
    images: [],
    sentAt: 1,
    ...extra,
  };
}

function localRun(
  runId: string,
  turnUuid: string,
  extra: { sessionId?: string | null; delivery?: 'sending'; text?: string; images?: ImageRef[] } = {},
): RunsState {
  return runsReducer(emptyRuns, {
    type: 'local-run',
    runId,
    uuid: turnUuid,
    sessionId: extra.sessionId === undefined ? 'session-1' : extra.sessionId,
    cwd: '/work',
    text: extra.text ?? 'hi',
    images: extra.images ?? [],
    permissionMode: 'default',
    ...(extra.delivery ? { delivery: extra.delivery } : {}),
  });
}

function userItem(runId: string, itemId: string, currentTurnId: string): ServerMsg {
  return {
    type: 'user_item',
    runId,
    item: { kind: 'user', id: itemId, turnId: itemId, text: 'hi', timestamp: NOW },
    currentTurnId,
  };
}

function runStatus(runId: string, sessionId: string | null = 'session-1'): ServerMsg {
  return { type: 'run_status', runId, sessionId, state: 'running' };
}

function turnEnd(runId: string): ServerMsg {
  return { type: 'turn_end', runId, sessionId: 'session-1' };
}

function snapshot(runId: string, extra: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId,
    sessionId: 'session-1',
    cwd: '/work',
    startedAt: NOW,
    status: 'running',
    events: [],
    seq: 1,
    ...extra,
  };
}

test('in-flight records: add, confirm by matching item, take in send order, clear', () => {
  const map = new Map<string, InFlightSend>();
  recordInFlightSend(map, send('run-1', 'turn-1'));
  recordInFlightSend(map, send('run-2', 'turn-2'));
  assert.equal(map.size, 2);

  assert.equal(confirmInFlightSend(map, 'run-1', 'other-turn'), false);
  assert.equal(map.has('run-1'), true, 'a non-matching item keeps the record until run_status');

  assert.equal(confirmInFlightSend(map, 'run-1', 'turn-1'), true);
  assert.equal(map.has('run-1'), false);

  recordInFlightSend(map, send('run-3', 'turn-3'));
  assert.deepEqual(
    takeInFlightSends(map).map((record) => record.runId),
    ['run-2', 'run-3'],
  );
  assert.equal(map.size, 0);
  assert.deepEqual(takeInFlightSends(map), []);

  recordInFlightSend(map, send('run-4', 'turn-4'));
  assert.equal(confirmInFlightSend(map, 'run-4'), true);
  assert.equal(map.size, 0);

  recordInFlightSend(map, send('run-5', 'turn-5'));
  clearInFlightSends(map);
  assert.equal(map.size, 0);
  assert.deepEqual(takeInFlightSends(map), []);
});

test('appendComposerText keeps existing text and joins the pending one on a new line', () => {
  assert.equal(appendComposerText('旧的', ''), '旧的');
  assert.equal(appendComposerText('旧的', '   '), '旧的');
  assert.equal(appendComposerText('', '新的'), '新的');
  assert.equal(appendComposerText('   ', '新的'), '新的');
  assert.equal(appendComposerText('旧的\n\n', '新的'), '旧的\n新的');
  assert.equal(appendComposerText('旧的', '新的'), '旧的\n新的');
});

test('mergeRestoredDraft appends text and images, keeps existing keys, and caps images', () => {
  const existing = [image('a'), image('b'), image('c'), image('d'), image('e')];
  const keys = ['k-a', 'k-b', 'k-c', 'k-d', 'k-e'];
  const merged = mergeRestoredDraft(
    { text: '旧草稿', images: existing, imageKeys: keys },
    { text: '未确认', images: [image('x'), image('y'), image('z')] },
  );
  assert.equal(merged.text, '旧草稿\n未确认');
  assert.equal(merged.images.length, 6);
  assert.deepEqual(
    merged.images.map((item) => item.id),
    ['a', 'b', 'c', 'd', 'e', 'x'],
  );
  assert.deepEqual(merged.imageKeys.slice(0, 5), keys);
  assert.equal(new Set(merged.imageKeys).size, 6);
  assert.deepEqual(
    existing.map((item) => item.id),
    ['a', 'b', 'c', 'd', 'e'],
  );

  const empty = mergeRestoredDraft({ text: '', images: [], imageKeys: [] }, { text: '新的', images: [image('x')] });
  assert.equal(empty.text, '新的');
  assert.deepEqual(
    empty.images.map((item) => item.id),
    ['x'],
  );
  assert.equal(empty.imageKeys.length, 1);
});

test('local-run keeps delivery only when the action carries it', () => {
  const tracked = localRun('run-sending', 'turn-1', { delivery: 'sending' });
  assert.equal(tracked.runs['run-sending']?.delivery, 'sending');

  const plain = localRun('run-plain', 'turn-2');
  assert.equal(Object.hasOwn(plain.runs['run-plain'] ?? {}, 'delivery'), false);
});

test('user_item clears delivery only when the echoed item matches the local turn', () => {
  let state = localRun('run-1', 'turn-1', { delivery: 'sending' });
  state = runsReducer(state, { type: 'event', message: userItem('run-1', 'another-item', 'turn-1') });
  assert.equal(state.runs['run-1']?.delivery, 'sending');

  state = runsReducer(state, { type: 'event', message: userItem('run-1', 'turn-1', 'turn-1') });
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'delivery'), false);
});

test('run_status clears delivery for any state, including a draft with sessionId null', () => {
  let state = localRun('run-1', 'turn-1', { sessionId: null, delivery: 'sending' });
  state = runsReducer(state, { type: 'event', message: runStatus('run-1', null) });
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'delivery'), false);
  assert.equal(state.runs['run-1']?.sessionId, null);

  let other = localRun('run-2', 'turn-2', { delivery: 'sending' });
  other = runsReducer(other, {
    type: 'event',
    message: { type: 'run_status', runId: 'run-2', sessionId: 'session-1', state: 'idle' },
  });
  assert.equal(Object.hasOwn(other.runs['run-2'] ?? {}, 'delivery'), false);
});

test('turn_end explicitly drops delivery from the settled run', () => {
  let state = localRun('run-1', 'turn-1', { delivery: 'sending' });
  state = runsReducer(state, { type: 'event', message: turnEnd('run-1') });
  assert.equal(state.runs['run-1']?.ended, true);
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'delivery'), false);
});

test('snapshot merge, resync, hello and new snapshots never carry delivery', () => {
  let state = localRun('run-1', 'turn-1', { delivery: 'sending' });
  state = runsReducer(state, { type: 'run-snapshot', runs: [snapshot('run-1')] });
  assert.equal(state.runs['run-1']?.local, true);
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'delivery'), false);

  let resynced = localRun('run-2', 'turn-2', { delivery: 'sending' });
  const payload: RunResyncPayload = { version: 1, run: snapshot('run-2'), items: [] };
  resynced = runsReducer(resynced, { type: 'run-resync', payload });
  assert.equal(Object.hasOwn(resynced.runs['run-2'] ?? {}, 'delivery'), false);

  let hello = localRun('run-3', 'turn-3', { delivery: 'sending' });
  hello = runsReducer(hello, {
    type: 'hello',
    message: {
      type: 'hello',
      serverTime: NOW,
      timeZone: 'UTC',
      runs: [snapshot('run-3')],
      approvals: [],
      questions: [],
      models: {},
    } as unknown as Extract<ServerMsg, { type: 'hello' }>,
  });
  assert.equal(Object.hasOwn(hello.runs['run-3'] ?? {}, 'delivery'), false);

  let fresh = localRun('run-4', 'turn-4', { delivery: 'sending' });
  fresh = runsReducer(fresh, { type: 'run-snapshot', runs: [snapshot('run-new')] });
  assert.equal(Object.hasOwn(fresh.runs['run-new'] ?? {}, 'delivery'), false);
});

test('error rejected and drop-run remove the run and its delivery', () => {
  let state = localRun('run-1', 'turn-1', { delivery: 'sending' });
  state = runsReducer(state, {
    type: 'event',
    message: { type: 'error', runId: 'run-1', rejected: true, message: '被拒绝' },
  });
  assert.equal(state.runs['run-1'], undefined);

  let dropped = localRun('run-2', 'turn-2', { delivery: 'sending' });
  dropped = runsReducer(dropped, { type: 'drop-run', runId: 'run-2' });
  assert.equal(dropped.runs['run-2'], undefined);
});
