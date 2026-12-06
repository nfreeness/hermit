import assert from 'node:assert/strict';
import test from 'node:test';
import { appendLocalNotice, keepRunAfterSnapshot, pruneSettledRuns, type RunView } from '../../web/src/state/runs.ts';

function run(runId: string, sessionId: string, ended: boolean): RunView {
  return {
    runId,
    sessionId,
    cwd: '/tmp',
    startedAt: 0,
    status: ended ? 'idle' : 'running',
    items: [],
    permissions: [],
    questions: [],
    approvals: [],
    tasks: [],
    paused: false,
    ended,
    aborted: false,
  };
}

test('older ended runs of the same session are dropped', () => {
  const runs = { a: run('a', 's', true), b: run('b', 's', true), d: run('d', 't', true) };
  const kept = pruneSettledRuns(runs, ['a', 'b', 'd'], 's', 'b');
  assert.deepEqual(Object.keys(kept.runs).sort(), ['b', 'd']);
  assert.deepEqual(kept.order, ['b', 'd']);
});

test('a running run and other sessions survive', () => {
  const runs = { a: run('a', 's', true), live: run('live', 's', false), d: run('d', 't', true) };
  const kept = pruneSettledRuns(runs, ['a', 'live', 'd'], 's', 'a');
  assert.deepEqual(Object.keys(kept.runs).sort(), ['a', 'd', 'live']);
  assert.deepEqual(kept.order, ['a', 'live', 'd']);
});

test('nothing to drop keeps the same maps', () => {
  const runs = { a: run('a', 's', false) };
  const order = ['a'];
  const kept = pruneSettledRuns(runs, order, 's', 'a');
  assert.equal(kept.runs, runs);
  assert.equal(kept.order, order);
});

test('a runtime error becomes a local notice the transcript can keep', () => {
  const next = appendLocalNotice(run('a', 's', false), { text: '失败', level: 'error', code: 'execution_failed' });
  const notice = next.items[next.items.length - 1];
  assert.equal(notice?.kind, 'notice');
  assert.deepEqual(notice?.kind === 'notice' ? { local: notice.local, text: notice.text, code: notice.code } : null, {
    local: true,
    text: '失败',
    code: 'execution_failed',
  });
});

test('the same failure arriving twice is kept once', () => {
  const once = appendLocalNotice(run('a', 's', false), { text: '失败', level: 'error' });
  assert.equal(appendLocalNotice(once, { text: '失败', level: 'error' }), once);
});

test('a failed run of a session outlives the server snapshot', () => {
  const failed = { ...run('a', 's', true), error: '失败' };
  assert.equal(keepRunAfterSnapshot(failed), true);
});

test('a background run with a client-only notice outlives the snapshot', () => {
  const noticed = appendLocalNotice(run('a', 's', true), { text: '进入审查模式', level: 'info' });
  assert.equal(keepRunAfterSnapshot(noticed), true);
});

test('a run that never got a session is dropped with its snapshot', () => {
  const draft = { ...run('a', '', true), sessionId: null, error: '失败' };
  assert.equal(keepRunAfterSnapshot(draft), false);
});

test('an ordinary finished run is dropped with its snapshot', () => {
  assert.equal(keepRunAfterSnapshot(run('a', 's', true)), false);
});
