import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ADOPTED_WATCH_INTERVAL_MS,
  DRAIN_WAIT_MS,
  STARTUP_GRACE_MS,
  bootIdMatches,
  bootWaitDeadlineMs,
  bootWaitRemainingMs,
  decideAdoptedLoss,
  decideExistingClaim,
  decideUnclaimedPort,
  planStaleCleanup,
  stopSignalTarget,
  withinBootGrace,
  type AttachClaimView,
} from '../../desktop/electron/attachPolicy.ts';
import {
  STOP_MARKER_VERSION as DESKTOP_MARKER_VERSION,
  parseServerStopMarker as desktopParseMarker,
  readServerStopMarker as desktopReadMarker,
  removeServerStopMarker as desktopRemoveMarker,
  stopMarkerMatchesTarget as desktopMarkerMatches,
  writeServerStopMarker as desktopWriteMarker,
  type ServerStopMarker as DesktopStopMarker,
} from '../../desktop/electron/stopMarker.ts';
import {
  STOP_MARKER_VERSION as SERVER_MARKER_VERSION,
  parseServerStopMarker as serverParseMarker,
  readServerStopMarker as serverReadMarker,
  stopMarkerMatchesTarget as serverMarkerMatches,
  writeServerStopMarker as serverWriteMarker,
} from '../../server/src/state/stop-marker.ts';
import { setDesktopLocale, tr } from '../../desktop/electron/localeCore.ts';
import {
  devQuitConfirmDetail,
  hasActiveWork,
  normalizeCounts,
  packagedQuitReason,
  restartConfirmDetail,
  stopConfirmDetail,
  stopFailureText,
  stoppedDialogChoice,
  trayServerItems,
} from '../../desktop/electron/shellPolicy.ts';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-lifecycle-'));
test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

const NOW = Date.parse('2026-12-20T12:00:00.000Z');

function claim(overrides: Partial<AttachClaimView> = {}): AttachClaimView {
  return {
    owner: 'instance',
    status: 'live',
    pid: 4321,
    port: 8787,
    buildId: 'build-1',
    bootId: 'boot-1',
    processStart: 'Sun Dec 20 15:57:01 2026',
    startedAt: '2026-12-20T15:57:02.000Z',
    startedAtMs: NOW - 1_000,
    ...overrides,
  };
}

/* --------------------------- attach decision table -------------------------- */

test('a healthy Hermit with matching identity is adopted without runtime work', () => {
  const decision = decideExistingClaim({ ...claim(), probe: 'hermit', healthPid: 4321, nowMs: NOW });
  assert.equal(decision.action, 'adopt');
  if (decision.action !== 'adopt') return;
  assert.equal(decision.owner, 'instance');
  assert.equal(decision.pid, 4321);
  assert.equal(decision.bootId, 'boot-1');
  assert.equal(decision.buildId, 'build-1');
  assert.equal(decision.processStart, 'Sun Dec 20 15:57:01 2026');

  const fromLock = decideExistingClaim({
    ...claim({ owner: 'lock', startedAt: '2026-12-20T15:57:02.000Z' }),
    probe: 'hermit',
    healthPid: 4321,
    nowMs: NOW,
  });
  assert.equal(fromLock.action, 'adopt');
  if (fromLock.action === 'adopt') assert.equal(fromLock.owner, 'lock');
});

test('a different pid answering on the recorded port is never adopted or killed', () => {
  const decision = decideExistingClaim({ ...claim(), probe: 'hermit', healthPid: 9999, nowMs: NOW });
  assert.deepEqual(decision, { action: 'fail', reason: 'port_hermit', port: 8787, pid: 4321 });
});

test('token mismatch, foreign port and draining are classified before any kill', () => {
  assert.deepEqual(decideExistingClaim({ ...claim(), probe: 'unauthorized', nowMs: NOW }), {
    action: 'fail',
    reason: 'token_mismatch',
    port: 8787,
    pid: 4321,
  });
  assert.deepEqual(decideExistingClaim({ ...claim(), probe: 'foreign', nowMs: NOW }), {
    action: 'fail',
    reason: 'port_foreign',
    port: 8787,
    pid: 4321,
  });
  const drain = decideExistingClaim({ ...claim(), probe: 'shuttingDown', nowMs: NOW });
  assert.equal(drain.action, 'wait');
  if (drain.action === 'wait') {
    assert.equal(drain.reason, 'drain');
    assert.equal(drain.waitMs, DRAIN_WAIT_MS);
    assert.equal(drain.deadlineMs, NOW + DRAIN_WAIT_MS);
  }
});

test('startup grace deadline is startedAt + STARTUP_GRACE_MS, never a shorter poll cap', () => {
  assert.equal(STARTUP_GRACE_MS, 30_000);
  // 25s-old instance: still inside the 30s grace even though an old 20s poll
  // cap would have timed out.
  const startedAtMs = NOW - 25_000;
  const boot = decideExistingClaim({ ...claim({ startedAtMs }), probe: 'down', nowMs: NOW });
  assert.equal(boot.action, 'wait');
  if (boot.action !== 'wait') return;
  assert.equal(boot.reason, 'boot');
  assert.equal(boot.deadlineMs, startedAtMs + STARTUP_GRACE_MS);
  assert.equal(boot.deadlineMs, NOW + 5_000);
  assert.equal(boot.waitMs, 5_000);
  assert.equal(boot.deadlineMs, bootWaitDeadlineMs(startedAtMs));
  assert.equal(bootWaitRemainingMs(startedAtMs, NOW), 5_000);
  assert.equal(withinBootGrace(startedAtMs, NOW), true);

  // One millisecond before the deadline is still inside the grace.
  const almost = decideExistingClaim({
    ...claim({ startedAtMs }),
    probe: 'down',
    nowMs: bootWaitDeadlineMs(startedAtMs) - 1,
  });
  assert.equal(almost.action, 'wait');

  // Exactly at / after the deadline is the first point recovery is allowed.
  const expired = decideExistingClaim({
    ...claim({ startedAtMs }),
    probe: 'down',
    nowMs: bootWaitDeadlineMs(startedAtMs),
  });
  assert.equal(expired.action, 'recover_unresponsive');
  if (expired.action === 'recover_unresponsive') {
    assert.equal(expired.pid, 4321);
    assert.equal(expired.port, 8787);
    assert.equal(expired.processStart, claim().processStart);
  }
  assert.equal(bootWaitRemainingMs(startedAtMs, bootWaitDeadlineMs(startedAtMs) + 5_000), 0);
  assert.equal(withinBootGrace(startedAtMs, bootWaitDeadlineMs(startedAtMs)), false);
});

test('missing start time or unverifiable identity stays conservative', () => {
  const noStart = decideExistingClaim({
    ...claim({ startedAtMs: undefined, processStart: undefined, startedAt: undefined }),
    probe: 'down',
    nowMs: NOW,
  });
  assert.deepEqual(noStart, { action: 'fail', reason: 'unverifiable', port: 8787, pid: 4321 });

  const unverifiableDown = decideExistingClaim({
    ...claim({ status: 'unverifiable' }),
    probe: 'down',
    nowMs: NOW,
  });
  assert.deepEqual(unverifiableDown, { action: 'fail', reason: 'unverifiable', port: 8787, pid: 4321 });

  const unverifiableHermit = decideExistingClaim({
    ...claim({ status: 'unverifiable' }),
    probe: 'hermit',
    healthPid: 4321,
    nowMs: NOW,
  });
  assert.equal(unverifiableHermit.action, 'adopt');
  if (unverifiableHermit.action === 'adopt') assert.equal(unverifiableHermit.owner, 'unverifiable');

  const unverifiableOtherPid = decideExistingClaim({
    ...claim({ status: 'unverifiable' }),
    probe: 'hermit',
    healthPid: 5555,
    nowMs: NOW,
  });
  assert.equal(unverifiableOtherPid.action, 'fail');
  if (unverifiableOtherPid.action === 'fail') assert.equal(unverifiableOtherPid.reason, 'port_hermit');

  // Never recover (kill) an unverifiable process past its grace.
  const unverifiableOld = decideExistingClaim({
    ...claim({ status: 'unverifiable', startedAtMs: NOW - STARTUP_GRACE_MS - 1 }),
    probe: 'down',
    nowMs: NOW,
  });
  assert.equal(unverifiableOld.action, 'fail');
});

test('unclaimed port: another Hermit or foreign listener fails, drain waits, free port spawns', () => {
  assert.deepEqual(decideUnclaimedPort({ probe: 'hermit', port: 8787, healthPid: 10, nowMs: NOW }), {
    action: 'fail',
    reason: 'port_hermit',
    port: 8787,
    pid: 10,
  });
  assert.deepEqual(decideUnclaimedPort({ probe: 'unauthorized', port: 8787, nowMs: NOW }), {
    action: 'fail',
    reason: 'port_hermit',
    port: 8787,
  });
  assert.deepEqual(decideUnclaimedPort({ probe: 'foreign', port: 8787, nowMs: NOW }), {
    action: 'fail',
    reason: 'port_foreign',
    port: 8787,
  });
  const drain = decideUnclaimedPort({ probe: 'shuttingDown', port: 8787, healthPid: 10, nowMs: NOW });
  assert.equal(drain.action, 'wait');
  if (drain.action === 'wait') {
    assert.equal(drain.reason, 'drain');
    assert.equal(drain.deadlineMs, NOW + DRAIN_WAIT_MS);
    assert.equal(drain.waitMs, DRAIN_WAIT_MS);
  }
  assert.deepEqual(decideUnclaimedPort({ probe: 'down', port: 8787, nowMs: NOW }), {
    action: 'spawn',
    port: 8787,
  });
});

test('stale ownership cleanup only removes proven-stale claims', () => {
  assert.deepEqual(planStaleCleanup({ instanceStatus: 'stale', lockStatus: 'stale' }), {
    clearInstance: true,
    clearLock: true,
  });
  assert.deepEqual(planStaleCleanup({ instanceStatus: 'stale', lockStatus: 'live' }), {
    clearInstance: true,
    clearLock: false,
  });
  assert.deepEqual(planStaleCleanup({ instanceStatus: 'unverifiable', lockStatus: 'unverifiable' }), {
    clearInstance: false,
    clearLock: false,
  });
  assert.deepEqual(planStaleCleanup({ instanceStatus: null, lockStatus: 'live' }), {
    clearInstance: false,
    clearLock: false,
  });
});

test('adopted watch: marker wins over crash recovery and unverifiable keeps watching', () => {
  assert.equal(decideAdoptedLoss('live', false), 'keep_watching');
  assert.equal(decideAdoptedLoss('live', true), 'keep_watching');
  assert.equal(decideAdoptedLoss('unverifiable', true), 'warn_unverifiable');
  assert.equal(decideAdoptedLoss('unverifiable', false), 'warn_unverifiable');
  assert.equal(decideAdoptedLoss('stale', true), 'stopped');
  assert.equal(decideAdoptedLoss('stale', false), 'recover');
  assert.equal(ADOPTED_WATCH_INTERVAL_MS, 10_000);
});

test('signals only target the recorded pid unless it is its own group leader', () => {
  assert.equal(stopSignalTarget(4321, 4321), -4321);
  assert.equal(stopSignalTarget(4321, 4000), 4321);
  assert.equal(stopSignalTarget(4321, null), 4321);
  assert.equal(stopSignalTarget(4321, undefined), 4321);
  assert.equal(bootIdMatches('boot-1', 'boot-1'), true);
  assert.equal(bootIdMatches('boot-1', 'boot-2'), false);
  assert.equal(bootIdMatches(undefined, 'boot-2'), true);
});

/* ------------------------- marker schema parity (B2) ------------------------ */

function marker(overrides: Partial<DesktopStopMarker> = {}): DesktopStopMarker {
  return {
    version: 1,
    pid: 4321,
    bootId: 'boot-1',
    processStart: 'Sun Dec 20 15:57:01 2026',
    startedAt: '2026-12-20T15:57:02.000Z',
    requestedAt: '2026-12-20T16:00:00.000Z',
    reason: 'SIGTERM',
    ...overrides,
  };
}

test('desktop and server stop marker implementations share one schema', () => {
  assert.equal(DESKTOP_MARKER_VERSION, SERVER_MARKER_VERSION);
  assert.equal(DESKTOP_MARKER_VERSION, 1);

  const legacy = marker();
  delete legacy.bootId;
  const samples: unknown[] = [
    marker(),
    legacy,
    marker({ reason: 'api' }),
    marker({ reason: 'switch' }),
    marker({ reason: 'SIGINT' }),
    { ...marker(), version: 2 },
    { ...marker(), reason: 'stdio' },
    { ...marker(), requestedAt: 'nope' },
    { ...marker(), pid: 0 },
    { ...marker(), bootId: '' },
    { ...marker(), processStart: 3 },
    { ...marker(), startedAt: 'bad-date' },
    null,
    [],
    'text',
  ];
  for (const sample of samples) {
    assert.deepEqual(desktopParseMarker(sample), serverParseMarker(sample), JSON.stringify(sample));
  }

  const dir = mkdtempSync(path.join(root, 'marker-'));
  const desktopFile = path.join(dir, 'from-desktop.json');
  desktopWriteMarker(desktopFile, marker());
  assert.equal(statSync(desktopFile).mode & 0o777, 0o600);
  assert.deepEqual(serverReadMarker(desktopFile), marker());
  const serverFile = path.join(dir, 'from-server.json');
  serverWriteMarker(serverFile, marker({ reason: 'api' }));
  assert.deepEqual(desktopReadMarker(serverFile), marker({ reason: 'api' }));

  const targets = [
    { pid: 4321, bootId: 'boot-1', processStart: 'Sun Dec 20 15:57:01 2026' },
    { pid: 4321, bootId: 'boot-2', processStart: 'Sun Dec 20 15:57:01 2026' },
    { pid: 4322, bootId: 'boot-1' },
    { pid: 4321, processStart: 'Fri Dec 19 00:00:00 2025' },
    { pid: 4321, startedAt: '2026-12-20T15:57:09.000Z' },
    { pid: 4321, startedAt: '2026-12-20T15:57:30.000Z' },
    { pid: 4321 },
  ];
  for (const value of [marker(), legacy, marker({ bootId: undefined, processStart: undefined })]) {
    for (const target of targets) {
      assert.equal(
        desktopMarkerMatches(value, target),
        serverMarkerMatches(value, target),
        `${JSON.stringify(value)} vs ${JSON.stringify(target)}`,
      );
    }
  }

  // Removal semantics match too: a mismatched marker stays, a matching one goes.
  const keepFile = path.join(dir, 'keep.json');
  desktopWriteMarker(keepFile, marker());
  assert.equal(
    desktopRemoveMarker(keepFile, (current) => current.pid === 9999),
    false,
  );
  assert.equal(existsSync(keepFile), true);
  assert.deepEqual(JSON.parse(readFileSync(keepFile, 'utf8')), marker());
  assert.equal(
    desktopRemoveMarker(keepFile, (current) => current.pid === 4321),
    true,
  );
  assert.equal(existsSync(keepFile), false);
});

/* -------------------------------- locale ----------------------------------- */

test('new lifecycle copy exists in all three desktop locales', () => {
  for (const locale of ['zh-CN', 'en', 'zh-TW'] as const) {
    assert.equal(setDesktopLocale(locale), true);
    for (const key of [
      'start.unverifiable',
      'start.drainTimeout',
      'tray.stopService',
      'tray.startService',
      'tray.stoppingService',
      'dialog.stopServiceTitle',
      'dialog.stopServiceBody',
      'dialog.stopServiceUnknownBody',
      'dialog.stopServiceDetail',
      'dialog.stopServiceFailed',
      'dialog.stopServiceFailedDetail',
      'dialog.serviceStopped',
      'dialog.serviceStoppedDetail',
      'dialog.startService',
      'dialog.startFailedHint',
      'dialog.devQuitTitle',
      'dialog.devQuitBody',
      'dialog.busyTitle',
      'dialog.busyBody',
      'dialog.stopReasonBusy',
      'count.terminals.one',
      'count.terminals.other',
    ]) {
      assert.notEqual(tr(key, { pid: 42, port: 8787 }), key, `${locale}:${key}`);
    }
    assert.match(tr('start.unverifiable', { pid: 42 }), /42/);
    assert.match(tr('start.drainTimeout', { port: 8787 }), /8787/);
  }
  setDesktopLocale('zh-CN');
  assert.match(tr('start.unverifiable', { pid: 42 }), /无法核对/);
  setDesktopLocale('zh-TW');
  assert.match(tr('start.unverifiable', { pid: 42 }), /無法核對/);
  setDesktopLocale('en');
  assert.match(tr('start.unverifiable', { pid: 42 }), /Could not verify/);
  setDesktopLocale('zh-CN');
});

/* ------------------------------ shell policy ------------------------------- */

test('busy counts cover runs, tasks and terminals', () => {
  assert.equal(hasActiveWork(null), false);
  assert.equal(hasActiveWork({ activeRuns: 0, activeTasks: 0, activeTerminals: 0 }), false);
  assert.equal(hasActiveWork({ activeRuns: 1, activeTasks: 0 }), true);
  assert.equal(hasActiveWork({ activeRuns: 0, activeTasks: 1 }), true);
  assert.equal(hasActiveWork({ activeRuns: 0, activeTasks: 0, activeTerminals: 1 }), true);
  assert.deepEqual(normalizeCounts({ activeRuns: 2 }), { activeRuns: 2, activeTasks: 0, activeTerminals: 0 });
});

test('tray server items never offer stop in dev and offer start only when stopped', () => {
  assert.deepEqual(trayServerItems({ dev: true, stopped: false, stopping: false }), ['restart']);
  assert.deepEqual(trayServerItems({ dev: true, stopped: true, stopping: false }), ['restart']);
  assert.deepEqual(trayServerItems({ dev: false, stopped: false, stopping: false }), ['restart', 'stop']);
  assert.deepEqual(trayServerItems({ dev: false, stopped: false, stopping: true }), ['restart', 'stopping']);
  assert.deepEqual(trayServerItems({ dev: false, stopped: true, stopping: false }), ['start']);
});

test('packaged quit reason separates updates from ordinary quits and stopped dialog defaults to start', () => {
  assert.equal(packagedQuitReason(false), 'quit');
  assert.equal(packagedQuitReason(true), 'update');
  assert.equal(stoppedDialogChoice(0), 'start');
  assert.equal(stoppedDialogChoice(1), 'quit');
  assert.equal(stoppedDialogChoice(-1), 'quit');
});

test('stop confirmation copy lists sessions, tasks and terminals and names the interruption', () => {
  for (const locale of ['zh-CN', 'en', 'zh-TW'] as const) {
    setDesktopLocale(locale);
    const counts = { activeRuns: 2, activeTasks: 1, activeTerminals: 3 };
    const stop = stopConfirmDetail(counts);
    assert.match(stop, /2/);
    assert.match(stop, /1/);
    assert.match(stop, /3/);
    assert.notEqual(stop, '');
    const unknown = stopConfirmDetail(null);
    assert.notEqual(unknown, '');
    assert.equal(/undefined|NaN/.test(unknown), false);
    assert.notEqual(unknown, stopConfirmDetail({ activeRuns: 0, activeTasks: 0, activeTerminals: 0 }));
    assert.notEqual(restartConfirmDetail(counts), '');
    assert.notEqual(devQuitConfirmDetail({ activeRuns: 2, activeTasks: 1 }), '');
    for (const reason of ['busy', 'identity_mismatch', 'token_mismatch', 'timeout', 'signal_failed']) {
      assert.notEqual(stopFailureText(reason), reason, `${locale}:${reason}`);
    }
    assert.equal(stopFailureText('custom_reason'), 'custom_reason');
  }
  setDesktopLocale('zh-CN');
  assert.match(stopConfirmDetail({ activeRuns: 1, activeTasks: 2, activeTerminals: 3 }), /终端/);
  assert.match(devQuitConfirmDetail({ activeRuns: 1, activeTasks: 2 }), /退出会停止/);
});
