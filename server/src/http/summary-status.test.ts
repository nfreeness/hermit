import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeRunStatus, mergeWaitingState } from './summary-status.js';

/**
 * `running` and `held` answer different questions. `running` gates sending and
 * the sidebar dot: a CLI blocked on a permission prompt is not generating, so
 * a message may be queued. `held` is the turn still being open, which the
 * transcript fold follows — folding under a reader while the CLI waits for
 * their answer is the bug this split exists to prevent.
 *
 * `heldBy` is what the client may turn into a yellow waiting dot: only an
 * interactive writer (terminal / Claude Desktop) is a person's turn to act on.
 */

test('a Hermit run is both running and held, and owns the turn', () => {
  assert.deepEqual(mergeRunStatus(true, true, undefined), {
    running: true,
    held: true,
    runningSource: 'hermit',
    heldBy: 'hermit',
  });
});

test('a paused Hermit run is held but not running, and still owns the turn', () => {
  assert.deepEqual(mergeRunStatus(false, true, undefined), {
    running: false,
    held: true,
    heldBy: 'hermit',
  });
});

test('a Hermit run wins over a stale external row', () => {
  assert.deepEqual(mergeRunStatus(true, true, { busy: true, held: true, source: 'desktop' }), {
    running: true,
    held: true,
    runningSource: 'hermit',
    heldBy: 'hermit',
  });
});

test('an external CLI generating is running, held, and named', () => {
  assert.deepEqual(mergeRunStatus(false, false, { busy: true, held: true, source: 'terminal' }), {
    running: true,
    held: true,
    runningSource: 'terminal',
    heldBy: 'terminal',
  });
});

test('a CLI waiting on the reader holds the turn without running', () => {
  assert.deepEqual(mergeRunStatus(false, false, { busy: false, held: true, source: 'desktop' }), {
    running: false,
    held: true,
    runningSource: 'desktop',
    heldBy: 'desktop',
  });
});

test('a registry row we cannot classify stays generic and is never waiting', () => {
  assert.deepEqual(mergeRunStatus(false, false, { busy: true, held: true, source: 'unknown' }), {
    running: true,
    held: true,
    runningSource: 'external',
  });
  assert.deepEqual(mergeRunStatus(false, false, { busy: true, held: true }), {
    running: true,
    held: true,
    runningSource: 'external',
  });
});

test('an idle session carries no live fields at all', () => {
  const status = mergeRunStatus(false, false, undefined);
  assert.deepEqual(status, { running: false, held: false });
  assert.equal('runningSource' in status, false);
  assert.equal('heldBy' in status, false);
});

/* ------------------------- transcript turn end -------------------------- */

test('an ended SDK turn stops the spinner but stays held', () => {
  const status = mergeRunStatus(false, false, { busy: true, held: true, source: 'external' }, true);
  assert.equal(status.running, false);
  assert.equal(status.held, true);
});

test('an open SDK turn keeps running', () => {
  const status = mergeRunStatus(false, false, { busy: true, held: true, source: 'external' }, false);
  assert.equal(status.running, true);
});

test('an interactive writer is left to its own turn tracker', () => {
  // A terminal row is per-turn already; the transcript marker could belong to
  // a turn this server has not observed yet.
  const status = mergeRunStatus(false, false, { busy: true, held: true, source: 'terminal' }, true);
  assert.equal(status.running, true);
  assert.equal(status.heldBy, 'terminal');
});

test('a local run owns the session regardless of the transcript marker', () => {
  const status = mergeRunStatus(true, true, { busy: true, held: true, source: 'external' }, true);
  assert.equal(status.running, true);
  assert.equal(status.heldBy, 'hermit');
});

/* --------------------------- waiting reminder --------------------------- */

const waitingRow = {
  source: 'terminal',
  held: true,
  busy: false,
  pid: 42,
  statusUpdatedAt: 1_000,
  waitingFor: 'permission prompt',
};

test('a CLI waiting on the reader gets a reminder carrying its episode', () => {
  const status = mergeRunStatus(false, false, waitingRow);
  assert.deepEqual(mergeWaitingState(status, waitingRow, undefined), {
    waitingEpisode: '42:1000:permission prompt',
    waitingAcked: false,
  });
});

test('the stored acknowledgement for the same episode marks it seen', () => {
  const status = mergeRunStatus(false, false, waitingRow);
  assert.deepEqual(mergeWaitingState(status, waitingRow, '42:1000:permission prompt'), {
    waitingEpisode: '42:1000:permission prompt',
    waitingAcked: true,
  });
  // A stale acknowledgement must not silence the next prompt.
  assert.equal(mergeWaitingState(status, waitingRow, '42:900:permission prompt').waitingAcked, false);
});

test('a generating writer, an SDK row, or a completed turn has no reminder', () => {
  assert.deepEqual(
    mergeWaitingState(
      mergeRunStatus(false, false, { ...waitingRow, busy: true }),
      { ...waitingRow, busy: true },
      undefined,
    ),
    {},
  );
  assert.deepEqual(
    mergeWaitingState(
      mergeRunStatus(false, false, { ...waitingRow, source: 'external' }),
      { ...waitingRow, source: 'external' },
      undefined,
    ),
    {},
  );
  assert.deepEqual(mergeWaitingState(mergeRunStatus(false, false, undefined), undefined, undefined), {});
});

test('a local run does not inherit a stale external waiting row', () => {
  const status = mergeRunStatus(false, true, waitingRow);
  assert.equal(status.heldBy, 'hermit');
  assert.deepEqual(mergeWaitingState(status, waitingRow, undefined), {});
});
