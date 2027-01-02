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
  devQuitPromptNeeded,
  downgradeConfirmDetail,
  hasActiveWork,
  manualSwitchDialogSpec,
  normalizeCounts,
  packagedQuitReason,
  restartConfirmDetail,
  stopConfirmDetail,
  stopFailureText,
  stoppedDialogChoice,
  switchConfirmDetail,
  serviceDisableDialogSpec,
  serviceEnableDialogSpec,
  serviceFailureDetail,
  serviceReasonText,
  serviceStartFailureDetail,
  serviceUnavailableText,
  trayServerItems,
  trayServiceItem,
  upgradeFailureText,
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
      'start.noUsableRuntime',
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
      'tray.switchServerNow',
      'tray.retrySwitchServer',
      'tray.switchingServer',
      'tray.downgradeToThisApp',
      'dialog.upgradePendingTitle',
      'dialog.upgradePendingBody',
      'dialog.switchNowTitle',
      'dialog.switchNowBody',
      'dialog.switchNowUnknownBody',
      'dialog.switchNowDetail',
      'dialog.switchNowLegacyDetail',
      'dialog.switchNowTerminalsUnknown',
      'dialog.switchNowNoRollback',
      'dialog.switchNowButton',
      'dialog.upgradeRolledBackTitle',
      'dialog.upgradeRolledBackBody',
      'dialog.upgradeRollbackFailedTitle',
      'dialog.upgradeRollbackFailedBody',
      'dialog.upgradeRollbackFailedDetail',
      'dialog.downgradeTitle',
      'dialog.downgradeBody',
      'dialog.downgradeDetail',
      'dialog.downgradeButton',
      'dialog.upgradeReasonRuntimeCopyFailed',
      'dialog.upgradeReasonRuntimeIncomplete',
      'dialog.upgradeReasonBusyRace',
      'dialog.upgradeReasonUserStopped',
      'dialog.upgradeReasonIdentityChanged',
      'dialog.upgradeReasonLockBusy',
      'dialog.upgradeReasonTokenMismatch',
      'dialog.upgradeReasonLocalOwnerRequired',
      'dialog.upgradeReasonIdentityMismatch',
      'dialog.upgradeReasonUnverifiable',
      'dialog.upgradeReasonStopTimeout',
      'dialog.upgradeReasonDrainTimeout',
      'dialog.upgradeReasonSignalFailed',
      'dialog.upgradeReasonStopUnsupported',
      'dialog.upgradeReasonSpawnFailed',
      'dialog.upgradeReasonExited',
      'dialog.upgradeReasonNotReady',
      'dialog.upgradeReasonWrongInstance',
      'dialog.upgradeReasonRuntimeMismatch',
      'dialog.upgradeReasonInstanceBusy',
      'dialog.upgradeReasonPortForeign',
      'dialog.upgradeReasonPortHermit',
      'dialog.upgradeReasonHealthInvalid',
      'dialog.upgradeReasonRollbackUnavailable',
      'dialog.upgradeReasonRollbackSpawnFailed',
      'dialog.upgradeReasonRollbackNotReady',
      'dialog.upgradeReasonRollbackExited',
      'dialog.upgradeReasonRollbackWrongInstance',
      'dialog.upgradeReasonRollbackRuntimeMismatch',
      'dialog.upgradeReasonServiceStartFailed',
      'dialog.upgradeReasonServiceTargetIncompatible',
      'dialog.upgradeReasonUnknown',
      'tray.enableService',
      'tray.disableService',
      'tray.enableServicePending',
      'dialog.serviceEnableTitle',
      'dialog.serviceEnableBody',
      'dialog.serviceEnableDetail',
      'dialog.serviceEnableButton',
      'dialog.serviceDisableTitle',
      'dialog.serviceDisableBody',
      'dialog.serviceDisableUnknownBody',
      'dialog.serviceDisableDetail',
      'dialog.serviceDisableDetachedDetail',
      'dialog.serviceDisableButton',
      'dialog.serviceInstalled',
      'dialog.serviceInstalledDetail',
      'dialog.serviceUninstalled',
      'dialog.serviceUninstalledDetail',
      'dialog.serviceInstallFailedTitle',
      'dialog.serviceInstallFailedBody',
      'dialog.serviceUninstallFailedTitle',
      'dialog.serviceUninstallFailedBody',
      'dialog.serviceStartFailed',
      'dialog.serviceTargetIncompatible',
      'dialog.serviceUnavailable',
      'dialog.serviceBusyDetail',
      'dialog.serviceReasonAccessDenied',
      'dialog.serviceReasonNoSystemd',
      'dialog.serviceReasonNoLaunchd',
      'dialog.serviceReasonNoSchtasks',
      'dialog.serviceReasonCommandFailed',
      'dialog.serviceReasonWriteFailed',
      'dialog.serviceReasonNotInstalled',
      'dialog.serviceReasonTimeout',
      'dialog.serviceReasonUnsupported',
      'dialog.serviceReasonUnknown',
      'start.gaveUpService',
      'service.startFailed',
      'service.targetIncompatible',
      'count.terminals.one',
      'count.terminals.other',
    ]) {
      assert.notEqual(tr(key, { pid: 42, port: 8787 }), key, `${locale}:${key}`);
    }
    assert.equal(tr('dialog.olderService'), 'dialog.olderService', `${locale}: old notice copy removed`);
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

test('only a supervisor-managed dev shell asks before quitting on active work', () => {
  const terminal = { activeRuns: 0, activeTasks: 0, activeTerminals: 1 };
  const idle = { activeRuns: 0, activeTasks: 0, activeTerminals: 0 };
  assert.equal(devQuitPromptNeeded({ supervised: true, counts: terminal }), true);
  assert.equal(devQuitPromptNeeded({ supervised: true, counts: idle }), false);
  assert.equal(devQuitPromptNeeded({ supervised: true, counts: null }), false);
  assert.equal(devQuitPromptNeeded({ supervised: false, counts: terminal }), false);
  assert.equal(devQuitPromptNeeded({ supervised: false, counts: { activeRuns: 2, activeTasks: 1 } }), false);
});

test('tray server items never offer stop in dev and offer start only when stopped', () => {
  const kinds = (input: Parameters<typeof trayServerItems>[0]) => trayServerItems(input).map((item) => item.kind);
  assert.deepEqual(kinds({ dev: true, stopped: false, stopping: false }), ['restart']);
  assert.deepEqual(kinds({ dev: true, stopped: true, stopping: false }), ['restart']);
  assert.deepEqual(kinds({ dev: false, stopped: false, stopping: false }), ['restart', 'stop']);
  assert.deepEqual(kinds({ dev: false, stopped: false, stopping: true }), ['restart', 'stopping']);
  assert.deepEqual(kinds({ dev: false, stopped: true, stopping: false }), ['start']);
});

test('tray upgrade items switch/retry, disable during switching and offer explicit downgrade', () => {
  const items = (input: Parameters<typeof trayServerItems>[0]) => trayServerItems(input);
  assert.deepEqual(items({ dev: false, stopped: false, stopping: false, pendingState: 'pending' }), [
    { kind: 'switch_now', enabled: true },
    { kind: 'stop', enabled: true },
  ]);
  assert.deepEqual(items({ dev: false, stopped: false, stopping: false, pendingState: 'backoff' }), [
    { kind: 'retry_switch', enabled: true },
    { kind: 'stop', enabled: true },
  ]);
  assert.deepEqual(items({ dev: false, stopped: false, stopping: false, pendingState: 'paused' }), [
    { kind: 'retry_switch', enabled: true },
    { kind: 'stop', enabled: true },
  ]);
  // Another shell's pending target is not ours to switch; fall through.
  assert.deepEqual(items({ dev: false, stopped: false, stopping: false, pendingState: 'pending', switchable: false }), [
    { kind: 'restart', enabled: true },
    { kind: 'stop', enabled: true },
  ]);
  assert.deepEqual(items({ dev: false, stopped: false, stopping: false, pendingState: 'pending', switching: true }), [
    { kind: 'switching', enabled: false },
    { kind: 'stop', enabled: false },
  ]);
  assert.deepEqual(items({ dev: false, stopped: false, stopping: false, activeNewer: true }), [
    { kind: 'downgrade', enabled: true },
    { kind: 'stop', enabled: true },
  ]);
  assert.deepEqual(items({ dev: false, stopped: true, stopping: false, pendingState: 'pending', activeNewer: true }), [
    { kind: 'start', enabled: true },
  ]);
});

test('manual switch and downgrade confirms default to cancel and include risk details', () => {
  for (const locale of ['zh-CN', 'en', 'zh-TW'] as const) {
    setDesktopLocale(locale);
    const counts = { activeRuns: 2, activeTasks: 1, activeTerminals: 3 };
    const baseline = switchConfirmDetail({ counts: { activeRuns: 0, activeTasks: 0, activeTerminals: 0 } });
    const risky = switchConfirmDetail({
      counts,
      terminalsUnknown: true,
      legacyServer: true,
      rollbackUnavailable: true,
    });
    assert.notEqual(risky, baseline);
    assert.ok(risky.length > baseline.length, `${locale}: risk lines append even with counts`);
    assert.match(risky, /2/);
    assert.match(risky, /1/);
    assert.match(risky, /3/);
    assert.notEqual(switchConfirmDetail({ counts: null }), '');
    const unknownTerminals = switchConfirmDetail({
      counts: { activeRuns: 0, activeTasks: 0, activeTerminals: null },
      terminalsUnknown: true,
    });
    assert.notEqual(unknownTerminals, baseline);
    assert.equal(/undefined|NaN/.test(unknownTerminals), false);

    const upgrade = manualSwitchDialogSpec({ kind: 'upgrade', counts });
    assert.equal(upgrade.defaultId, 0);
    assert.equal(upgrade.cancelId, 0);
    assert.equal(upgrade.confirmIndex, 1);
    assert.equal(upgrade.buttons.length, 2);
    assert.notEqual(upgrade.message, 'dialog.switchNowTitle');
    assert.notEqual(upgrade.buttons[1], 'dialog.switchNowButton');
    assert.equal(upgrade.detail, switchConfirmDetail({ counts }));

    const downgrade = manualSwitchDialogSpec({ kind: 'downgrade', counts });
    assert.equal(downgrade.defaultId, 0);
    assert.equal(downgrade.cancelId, 0);
    assert.equal(downgrade.confirmIndex, 1);
    assert.equal(downgrade.detail, downgradeConfirmDetail(counts));
    assert.notEqual(downgradeConfirmDetail(null), '');
  }
  setDesktopLocale('zh-CN');
  assert.match(downgradeConfirmDetail({ activeRuns: 1, activeTasks: 0, activeTerminals: 2 }), /1/);
});

test('upgradeFailureText maps every stable reason in all locales and never echoes raw text', () => {
  const reasons = [
    'runtime_copy_failed',
    'runtime_incomplete',
    'busy_race',
    'user_stopped',
    'identity_changed',
    'lock_busy',
    'token_mismatch',
    'local_owner_required',
    'identity_mismatch',
    'unverifiable',
    'stop_timeout',
    'drain_timeout',
    'signal_failed',
    'stop_unsupported',
    'spawn_failed',
    'exited',
    'not_ready',
    'wrong_instance',
    'runtime_mismatch',
    'instance_busy',
    'port_foreign',
    'port_hermit',
    'health_invalid',
    'rollback_unavailable',
    'rollback_spawn_failed',
    'rollback_not_ready',
    'rollback_exited',
    'rollback_wrong_instance',
    'rollback_runtime_mismatch',
  ];
  for (const locale of ['zh-CN', 'en', 'zh-TW'] as const) {
    setDesktopLocale(locale);
    const unknown = upgradeFailureText('not_a_real_reason');
    assert.notEqual(unknown, 'not_a_real_reason');
    assert.notEqual(unknown, 'dialog.upgradeReasonUnknown');
    for (const reason of reasons) {
      const text = upgradeFailureText(reason);
      assert.notEqual(text, reason, `${locale}:${reason}`);
      assert.notEqual(text, unknown, `${locale}:${reason}`);
      assert.equal(/undefined|NaN/.test(text), false);
    }
    assert.equal(upgradeFailureText(undefined), unknown);
    assert.equal(upgradeFailureText('Error: raw message 500'), unknown);
  }
  setDesktopLocale('zh-CN');
  assert.match(upgradeFailureText('token_mismatch'), /令牌/);
  setDesktopLocale('en');
  assert.match(upgradeFailureText('token_mismatch'), /token/i);
  setDesktopLocale('zh-CN');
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
    assert.notEqual(devQuitConfirmDetail({ activeRuns: 2, activeTasks: 1, activeTerminals: 3 }), '');
    assert.match(devQuitConfirmDetail(counts), /3/);
    for (const reason of ['busy', 'identity_mismatch', 'token_mismatch', 'timeout', 'signal_failed']) {
      assert.notEqual(stopFailureText(reason), reason, `${locale}:${reason}`);
    }
    assert.equal(stopFailureText('custom_reason'), 'custom_reason');
  }
  setDesktopLocale('zh-CN');
  assert.match(stopConfirmDetail({ activeRuns: 1, activeTasks: 2, activeTerminals: 3 }), /终端/);
  assert.match(devQuitConfirmDetail({ activeRuns: 1, activeTasks: 2, activeTerminals: 3 }), /退出会停止/);
  assert.match(
    devQuitConfirmDetail({ activeRuns: 0, activeTasks: 0, activeTerminals: 1 }),
    /0 个会话.*0 个后台任务.*1 个终端/,
  );
  assert.match(tr('dialog.devQuitTitle'), /任务/);
});

/* ---------------------------- system service tray --------------------------- */

test('tray service item appears only in packaged non-dev shells and derives from manager state', () => {
  assert.equal(trayServiceItem({ dev: true, packaged: true, state: 'installed_enabled', pending: false }), null);
  assert.equal(trayServiceItem({ dev: false, packaged: false, state: 'installed_enabled', pending: false }), null);
  assert.deepEqual(trayServiceItem({ dev: false, packaged: true, state: 'unknown', pending: false }), {
    kind: 'enable_service',
    enabled: true,
  });
  assert.deepEqual(trayServiceItem({ dev: false, packaged: true, state: 'checking', pending: false }), {
    kind: 'enable_service',
    enabled: false,
  });
  for (const state of ['unsupported', 'not_installed', 'installed_disabled', 'unavailable'] as const) {
    assert.deepEqual(
      trayServiceItem({ dev: false, packaged: true, state, pending: false }),
      { kind: 'enable_service', enabled: true },
      state,
    );
  }
  assert.deepEqual(trayServiceItem({ dev: false, packaged: true, state: 'installed_enabled', pending: false }), {
    kind: 'disable_service',
    enabled: true,
  });
  assert.deepEqual(trayServiceItem({ dev: false, packaged: true, state: 'installed_enabled', pending: true }), {
    kind: 'service_pending',
    enabled: false,
  });
  assert.deepEqual(trayServiceItem({ dev: false, packaged: true, state: 'not_installed', pending: true }), {
    kind: 'service_pending',
    enabled: false,
  });
  // The service item never duplicates a server item kind.
  for (const locale of ['zh-CN', 'en', 'zh-TW'] as const) {
    setDesktopLocale(locale);
    for (const kind of ['enable_service', 'disable_service', 'service_pending'] as const) {
      const service = trayServiceItem({
        dev: false,
        packaged: true,
        state: 'not_installed',
        pending: kind === 'service_pending',
      });
      assert.ok(service);
      assert.notEqual(
        tr(
          `tray.${kind === 'enable_service' ? 'enableService' : kind === 'disable_service' ? 'disableService' : 'enableServicePending'}`,
        ),
        '',
      );
    }
    const serverKinds = trayServerItems({
      dev: false,
      stopped: false,
      stopping: false,
      switching: false,
      pendingState: null,
    }).map((item) => item.kind);
    assert.equal(serverKinds.includes('enable_service' as never), false);
    assert.equal(serverKinds.includes('disable_service' as never), false);
    assert.equal(serverKinds.includes('service_pending' as never), false);
  }
  setDesktopLocale('zh-CN');
});

test('service enable/disable dialogs list activity, cancel by default and explain impact', () => {
  for (const locale of ['zh-CN', 'en', 'zh-TW'] as const) {
    setDesktopLocale(locale);
    const enableRunning = serviceEnableDialogSpec({ serverRunning: true, serviceManaged: false });
    assert.equal(enableRunning.defaultId, 0);
    assert.equal(enableRunning.cancelId, 0);
    assert.equal(enableRunning.confirmIndex, 1);
    assert.notEqual(enableRunning.message, '');
    assert.ok(enableRunning.detail.includes(tr('dialog.serviceEnableDetail')));
    const enableIdle = serviceEnableDialogSpec({ serverRunning: true, serviceManaged: true });
    assert.equal(enableIdle.detail.includes(tr('dialog.serviceEnableDetail')), false);

    const busy = serviceDisableDialogSpec({
      serviceManaged: true,
      serverRunning: true,
      counts: { activeRuns: 2, activeTasks: 1, activeTerminals: 3 },
    });
    assert.equal(busy.defaultId, 0);
    assert.equal(busy.cancelId, 0);
    assert.equal(busy.confirmIndex, 1);
    assert.match(busy.detail, /2/);
    assert.match(busy.detail, /1/);
    assert.match(busy.detail, /3/);
    assert.ok(busy.detail.includes(tr('dialog.serviceDisableDetail')));
    const unknownCounts = serviceDisableDialogSpec({
      serviceManaged: true,
      serverRunning: true,
      counts: null,
    });
    assert.ok(unknownCounts.detail.includes(tr('dialog.serviceDisableUnknownBody')));
    const idle = serviceDisableDialogSpec({
      serviceManaged: true,
      serverRunning: true,
      counts: { activeRuns: 0, activeTasks: 0, activeTerminals: 0 },
    });
    assert.equal(
      idle.detail.includes(tr('dialog.serviceDisableBody', { sessions: '', tasks: '', terminals: '' })),
      false,
    );
    assert.ok(idle.detail.includes(tr('dialog.serviceDisableDetail')));
    const detached = serviceDisableDialogSpec({
      serviceManaged: false,
      serverRunning: true,
      counts: { activeRuns: 2, activeTasks: 0, activeTerminals: 0 },
    });
    assert.ok(detached.detail.includes(tr('dialog.serviceDisableDetachedDetail')));
    assert.equal(
      detached.detail.includes(tr('dialog.serviceDisableBody', { sessions: '', tasks: '', terminals: '' })),
      false,
    );

    for (const reason of [
      'access_denied',
      'no_systemd',
      'no_launchd',
      'no_schtasks',
      'command_failed',
      'write_failed',
      'not_installed',
      'timeout',
      'unsupported',
    ]) {
      const text = serviceReasonText(reason);
      assert.notEqual(text, reason, `${locale}:${reason}`);
      assert.equal(/undefined|NaN/.test(text), false, `${locale}:${reason}`);
    }
    assert.notEqual(serviceReasonText('mystery_failure'), 'mystery_failure');
    assert.ok(serviceFailureDetail('access_denied', '/tmp/desktop.log').includes('/tmp/desktop.log'));
    assert.ok(serviceStartFailureDetail('timeout', '/tmp/desktop.log').includes('/tmp/desktop.log'));
    assert.ok(serviceUnavailableText('no_systemd').length > 0);
    assert.notEqual(upgradeFailureText('service_start_failed'), upgradeFailureText('not_a_real_reason'));
    assert.notEqual(upgradeFailureText('service_target_incompatible'), upgradeFailureText('not_a_real_reason'));
  }
  setDesktopLocale('zh-CN');
  // Chinese copy must not fall back to untranslated English sentences.
  for (const text of [
    serviceEnableDialogSpec({ serverRunning: true, serviceManaged: false }).message,
    serviceDisableDialogSpec({ serviceManaged: true, serverRunning: true, counts: null }).detail,
    serviceUnavailableText('no_systemd'),
    upgradeFailureText('service_start_failed'),
    upgradeFailureText('service_target_incompatible'),
  ]) {
    assert.match(text, /[\u4e00-\u9fff]/, text);
    assert.equal(/undefined|NaN/.test(text), false);
  }
});
