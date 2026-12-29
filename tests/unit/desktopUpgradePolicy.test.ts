import assert from 'node:assert/strict';
import test from 'node:test';
import {
  UPGRADE_BACKOFF_MAX_MS,
  UPGRADE_MAX_AUTO_ATTEMPTS,
  classifyLockHolder,
  classifyStartFailure,
  classifyStopResult,
  compareRuntime,
  decideRegistration,
  decideStaleLockRecovery,
  detectSwitchInProgress,
  evaluateAutoEligibility,
  isPendingAutoEligible,
  isRollbackFailureReason,
  planManualSwitchConfirm,
  recordAttemptFailure,
  rollbackFailureReason,
  selectStartupLayout,
  serverBuildMismatch,
  upgradeBackoffDelayMs,
  type RuntimeDescriptor,
  type UpgradePendingRecord,
  type UpgradeStateV1,
} from '../../desktop/electron/upgradePolicy.ts';

const own23: RuntimeDescriptor = {
  buildKey: 'k2buildkey000001',
  depsKey: 'deps111111111111',
  buildId: 'desktop@0.2.3',
  appVersion: '0.2.3',
  builtAt: '2026-12-20T02:00:00.000Z',
  platform: 'darwin',
  arch: 'arm64',
  runtimeDir: 'runtime/desktop_0.2.3-darwin-arm64-k2buildkey000001',
};
const active22: RuntimeDescriptor = {
  buildKey: 'k1buildkey000001',
  depsKey: 'deps111111111111',
  buildId: 'desktop@0.2.2',
  appVersion: '0.2.2',
  builtAt: '2026-12-20T01:00:00.000Z',
  platform: 'darwin',
  arch: 'arm64',
  runtimeDir: 'runtime/desktop_0.2.2-darwin-arm64-k1buildkey000001',
};

function pending(overrides: Partial<UpgradePendingRecord> = {}): UpgradePendingRecord {
  return {
    target: own23,
    status: 'pending',
    attempts: 0,
    nextEligibleAt: null,
    registeredAt: '2026-12-20T03:00:00.000Z',
    registeredBy: { appVersion: '0.2.3', pid: 123 },
    notified: false,
    ...overrides,
  };
}

function state(overrides: Partial<UpgradeStateV1> = {}): UpgradeStateV1 {
  return { version: 1, active: null, pending: null, ...overrides };
}

test('compareRuntime matrix: same key, semver, builtAt, platform, missing key', () => {
  assert.equal(compareRuntime(own23, active22), 'newer');
  assert.equal(compareRuntime(active22, own23), 'older');
  assert.equal(compareRuntime(own23, { ...own23, builtAt: '2020-01-01T00:00:00.000Z' }), 'same');
  assert.equal(compareRuntime(own23, { ...own23, platform: 'linux' }), 'unknown');
  assert.equal(compareRuntime(own23, { ...own23, arch: 'x64' }), 'unknown');
  assert.equal(compareRuntime({ ...own23, appVersion: undefined, buildId: 'desktop@0.2.4' }, active22), 'newer');
  assert.equal(compareRuntime({ ...own23, appVersion: 'not-semver', buildId: undefined }, active22), 'unknown');
  // Same version: builtAt decides; missing timestamps are treated as older.
  const rebuilt: RuntimeDescriptor = { ...active22, buildKey: 'k1rebuilt000002', builtAt: '2026-12-21T00:00:00.000Z' };
  assert.equal(compareRuntime(rebuilt, active22), 'newer');
  assert.equal(compareRuntime({ ...rebuilt, builtAt: null }, active22), 'older');
  assert.equal(compareRuntime({ ...rebuilt, builtAt: null }, { ...active22, builtAt: null }), 'unknown');
  assert.equal(compareRuntime(rebuilt, { ...active22, builtAt: null }), 'newer');
  assert.equal(compareRuntime({ ...rebuilt, builtAt: '2026-12-20T01:00:00.000Z' }, active22), 'unknown');
  // Missing buildKey (old record) never auto-compares unless the key is equal.
  assert.equal(compareRuntime({ ...own23, buildKey: undefined }, active22), 'unknown');
  assert.equal(compareRuntime(own23, { ...active22, buildKey: undefined }), 'unknown');
  assert.equal(compareRuntime({ appVersion: '0.2.3' }, { appVersion: '0.2.3' }), 'unknown');
  assert.equal(compareRuntime({ ...own23, platform: undefined, arch: undefined }, active22), 'newer');
});

test('decideRegistration registers a newer own runtime and keeps active observed', () => {
  const decision = decideRegistration({
    own: own23,
    observed: { ...active22, pid: 111, bootId: 'boot-1' },
    state: state(),
    now: '2026-12-20T03:00:00.000Z',
    registeredBy: { appVersion: '0.2.3', pid: 222 },
  });
  assert.equal(decision.action, 'register');
  assert.equal(decision.registered, true);
  assert.equal(decision.relation, 'newer');
  assert.equal(decision.state.pending?.target.buildKey, own23.buildKey);
  assert.equal(decision.state.pending?.status, 'pending');
  assert.equal(decision.state.pending?.attempts, 0);
  assert.equal(decision.state.pending?.nextEligibleAt, null);
  assert.equal(decision.state.active?.pid, 111);
  assert.equal(decision.state.active?.bootId, 'boot-1');
  assert.equal(decision.state.active?.observedAt, '2026-12-20T03:00:00.000Z');
  assert.deepEqual(decision.mismatch, {
    relation: 'older',
    serverBuildId: 'desktop@0.2.2',
    appBuildId: 'desktop@0.2.3',
    serverRuntimeKey: active22.buildKey,
    appRuntimeKey: own23.buildKey,
  });
});

test('decideRegistration does not downgrade or overwrite a newer pending target', () => {
  const olderOwn: RuntimeDescriptor = { ...active22 };
  const observedNewer = { ...own23, pid: 111 };
  const newer24: RuntimeDescriptor = {
    ...own23,
    buildId: 'desktop@0.2.4',
    appVersion: '0.2.4',
    buildKey: 'newbuildkey000024',
    runtimeDir: 'runtime/desktop_0.2.4-darwin-arm64-newbuildkey000024',
  };
  const olderDecision = decideRegistration({
    own: olderOwn,
    observed: observedNewer,
    state: state({ pending: pending({ target: newer24 }) }),
    now: '2026-12-20T03:00:00.000Z',
    registeredBy: { appVersion: '0.2.2', pid: 333 },
  });
  assert.equal(olderDecision.action, 'skip');
  assert.equal(olderDecision.registered, false);
  assert.equal(olderDecision.skipped?.reason, 'active_newer');
  assert.equal(olderDecision.state.pending?.target.buildKey, newer24.buildKey);
  assert.equal(olderDecision.mismatch?.relation, 'newer');

  // Rollback install: older app vs active newer never registers.
  const rollbackInstall = decideRegistration({
    own: olderOwn,
    observed: observedNewer,
    state: state(),
    now: '2026-12-20T03:00:00.000Z',
    registeredBy: { appVersion: '0.2.2', pid: 333 },
  });
  assert.equal(rollbackInstall.registered, false);
  assert.equal(rollbackInstall.state.pending, null);

  // pending newer than own: keep pending, do not overwrite.
  const pending24: RuntimeDescriptor = {
    ...own23,
    buildId: 'desktop@0.2.4',
    appVersion: '0.2.4',
    buildKey: 'newbuildkey000024',
    runtimeDir: 'runtime/desktop_0.2.4-darwin-arm64-newbuildkey000024',
  };
  const keepNewer = decideRegistration({
    own: own23,
    observed: { ...active22, pid: 111 },
    state: state({ pending: pending({ target: pending24 }) }),
    now: '2026-12-20T03:00:00.000Z',
    registeredBy: { appVersion: '0.2.3', pid: 333 },
  });
  assert.equal(keepNewer.action, 'skip');
  assert.equal(keepNewer.skipped?.reason, 'pending_newer');
  assert.equal(keepNewer.state.pending?.target.buildKey, pending24.buildKey);
});

test('decideRegistration replaces an older pending target and is idempotent for the same target', () => {
  const replaced = decideRegistration({
    own: own23,
    observed: { ...active22, pid: 111 },
    state: state({ pending: pending({ target: { ...active22, buildKey: 'k0olderkey000001' } }) }),
    now: '2026-12-20T03:00:00.000Z',
    registeredBy: { appVersion: '0.2.3', pid: 222 },
  });
  // The pending target equals active, so it is cleared first and a fresh one registered.
  assert.equal(replaced.action, 'register');
  assert.equal(replaced.state.pending?.target.buildKey, own23.buildKey);
  assert.equal(replaced.registered, true);

  const idempotent = decideRegistration({
    own: own23,
    observed: { ...active22, pid: 111 },
    state: state({
      pending: pending({
        status: 'backoff',
        attempts: 2,
        nextEligibleAt: '2026-12-20T03:10:00.000Z',
        notified: true,
        lastAttempt: {
          at: '2026-12-20T03:01:00.000Z',
          result: 'rolled_back',
          reason: 'exited',
          manual: false,
          rolledBack: true,
        },
      }),
    }),
    now: '2026-12-20T03:05:00.000Z',
    registeredBy: { appVersion: '0.2.3', pid: 222 },
  });
  assert.equal(idempotent.action, 'refresh_pending');
  assert.equal(idempotent.registered, false);
  assert.equal(idempotent.state.pending?.status, 'backoff');
  assert.equal(idempotent.state.pending?.attempts, 2);
  assert.equal(idempotent.state.pending?.notified, true);
  assert.equal(idempotent.state.pending?.lastAttempt?.result, 'rolled_back');
});

test('decideRegistration: same content clears stale pending and still reports build mismatch', () => {
  const sameContent: RuntimeDescriptor = { ...active22, buildId: 'desktop@0.2.3', appVersion: '0.2.3' };
  const decision = decideRegistration({
    own: sameContent,
    observed: { ...active22, pid: 111 },
    state: state({ pending: pending({ target: sameContent }) }),
    now: '2026-12-20T03:00:00.000Z',
    registeredBy: { appVersion: '0.2.3', pid: 222 },
  });
  assert.equal(decision.relation, 'same');
  assert.equal(decision.registered, false);
  assert.equal(decision.state.pending, null);
  assert.equal(decision.cleared?.reason, 'active_matches_target');
  assert.equal(decision.mismatch?.relation, 'same');
  assert.equal(decision.mismatch?.serverBuildId, 'desktop@0.2.2');
  assert.equal(decision.mismatch?.appBuildId, 'desktop@0.2.3');

  // Pending target newer than a same-content active is kept.
  const keepNewer = decideRegistration({
    own: sameContent,
    observed: { ...active22, pid: 111 },
    state: state({ pending: pending() }),
    now: '2026-12-20T03:00:00.000Z',
    registeredBy: { appVersion: '0.2.3', pid: 222 },
  });
  assert.equal(keepNewer.state.pending?.target.buildKey, own23.buildKey);
});

test('decideRegistration: unknown runtime skips without touching pending; pending equal to active is cleared', () => {
  const unknown = decideRegistration({
    own: own23,
    observed: { runtimeDir: 'runtime/legacy' },
    state: state({ pending: pending() }),
    now: '2026-12-20T03:00:00.000Z',
    registeredBy: { appVersion: '0.2.3', pid: 222 },
  });
  assert.equal(unknown.action, 'skip');
  assert.equal(unknown.skipped?.reason, 'unknown_runtime');
  assert.equal(unknown.state.pending?.target.buildKey, own23.buildKey);

  const stalePending = decideRegistration({
    own: {
      ...active22,
      buildKey: 'k0otherkey000001',
      buildId: 'desktop@0.2.0',
      appVersion: '0.2.0',
      runtimeDir: 'runtime/old',
    },
    observed: { ...own23, pid: 111 },
    state: state({ pending: pending({ target: own23 }) }),
    now: '2026-12-20T03:00:00.000Z',
    registeredBy: { appVersion: '0.2.0', pid: 222 },
  });
  assert.equal(stalePending.state.pending, null);
  assert.equal(stalePending.cleared?.reason, 'active_matches_target');
  assert.equal(stalePending.skipped?.reason, 'active_newer');
});

test('idle criterion and auto eligibility cover runs/tasks/terminals and legacy servers', () => {
  assert.equal(
    evaluateAutoEligibility({ activeRuns: 0, activeTasks: 0, activeTerminals: 0 }, { supportsServerStop: true }),
    'eligible',
  );
  assert.equal(
    evaluateAutoEligibility({ activeRuns: 1, activeTasks: 0, activeTerminals: 0 }, { supportsServerStop: true }),
    'busy',
  );
  assert.equal(
    evaluateAutoEligibility({ activeRuns: 0, activeTasks: 2, activeTerminals: 0 }, { supportsServerStop: true }),
    'busy',
  );
  assert.equal(
    evaluateAutoEligibility({ activeRuns: 0, activeTasks: 0, activeTerminals: 1 }, { supportsServerStop: true }),
    'busy',
  );
  assert.equal(
    evaluateAutoEligibility({ activeRuns: 0, activeTasks: 0 }, { supportsServerStop: false }),
    'legacy_server',
  );
  assert.equal(
    evaluateAutoEligibility({ activeRuns: 0, activeTasks: 0 }, { supportsServerStop: true }),
    'terminals_unknown',
  );
  assert.equal(evaluateAutoEligibility(null, { supportsServerStop: true }), 'health_unavailable');
  assert.equal(
    evaluateAutoEligibility({ activeRuns: 'x', activeTasks: 0, activeTerminals: 0 }, { supportsServerStop: true }),
    'health_unavailable',
  );

  const idle = planManualSwitchConfirm({
    health: { activeRuns: 0, activeTasks: 0, activeTerminals: 0 },
    supportsServerStop: true,
    rollbackAvailable: true,
  });
  assert.equal(idle.needsConfirm, false);
  const legacy = planManualSwitchConfirm({
    health: { activeRuns: 0, activeTasks: 0 },
    supportsServerStop: false,
    rollbackAvailable: true,
  });
  assert.equal(legacy.needsConfirm, true);
  assert.equal(legacy.legacyServer, true);
  assert.equal(legacy.terminalsUnknown, true);
  const noRollback = planManualSwitchConfirm({
    health: { activeRuns: 0, activeTasks: 0, activeTerminals: 0 },
    supportsServerStop: true,
    rollbackAvailable: false,
  });
  assert.equal(noRollback.needsConfirm, true);
  assert.equal(noRollback.rollbackUnavailable, true);
  const busy = planManualSwitchConfirm({
    health: { activeRuns: 1, activeTasks: 2, activeTerminals: 3 },
    supportsServerStop: true,
    rollbackAvailable: true,
  });
  assert.equal(busy.needsConfirm, true);
  assert.deepEqual(busy.counts, { activeRuns: 1, activeTasks: 2, activeTerminals: 3 });
});

test('backoff table, pause at three attempts and manual bypass', () => {
  assert.equal(upgradeBackoffDelayMs(1), 60_000);
  assert.equal(upgradeBackoffDelayMs(2), 120_000);
  assert.equal(upgradeBackoffDelayMs(3), 240_000);
  assert.equal(upgradeBackoffDelayMs(10), UPGRADE_BACKOFF_MAX_MS);
  assert.equal(UPGRADE_MAX_AUTO_ATTEMPTS, 3);

  const nowMs = Date.parse('2026-12-20T03:00:00.000Z');
  let record = pending();
  record = recordAttemptFailure(record, {
    nowMs,
    reason: 'exited',
    manual: false,
    result: 'rolled_back',
    rolledBack: true,
    fallback: null,
  });
  assert.equal(record.status, 'backoff');
  assert.equal(record.attempts, 1);
  assert.equal(record.nextEligibleAt, '2026-12-20T03:01:00.000Z');
  assert.equal(record.lastAttempt?.rolledBack, true);
  assert.equal(record.fallback, undefined);
  assert.equal(isPendingAutoEligible(record, nowMs + 59_000), false);
  assert.equal(isPendingAutoEligible(record, nowMs + 60_000), true);

  record = recordAttemptFailure(record, {
    nowMs: nowMs + 60_000,
    reason: 'exited',
    manual: false,
    result: 'rolled_back',
    rolledBack: true,
  });
  assert.equal(record.attempts, 2);
  assert.equal(record.status, 'backoff');
  assert.equal(record.nextEligibleAt, '2026-12-20T03:03:00.000Z');

  record = recordAttemptFailure(record, {
    nowMs: nowMs + 180_000,
    reason: 'exited',
    manual: false,
    result: 'rolled_back',
    rolledBack: true,
  });
  assert.equal(record.attempts, 3);
  assert.equal(record.status, 'paused');
  assert.equal(isPendingAutoEligible(record, nowMs + 10_000_000), false);

  const rollbackFailed = recordAttemptFailure(pending(), {
    nowMs,
    reason: 'rollback_exited',
    manual: true,
    result: 'failed',
    rolledBack: false,
    pause: true,
    fallback: active22,
  });
  assert.equal(rollbackFailed.status, 'paused');
  assert.equal(rollbackFailed.lastAttempt?.result, 'failed');
  assert.equal(rollbackFailed.fallback?.buildKey, active22.buildKey);

  const rolledBackAgain = recordAttemptFailure(rollbackFailed, {
    nowMs,
    reason: 'exited',
    manual: false,
    result: 'rolled_back',
    rolledBack: true,
    fallback: null,
  });
  assert.equal(rolledBackAgain.fallback, undefined);
});

test('failure classification maps stop/start/rollback reasons', () => {
  assert.deepEqual(classifyStopResult({ ok: true, stopped: true, reason: undefined }), { outcome: 'stopped' });
  assert.deepEqual(classifyStopResult({ ok: false, stopped: false, reason: 'busy' }), {
    outcome: 'deferred',
    reason: 'busy_race',
  });
  assert.deepEqual(classifyStopResult({ ok: false, stopped: false, reason: 'external' }), {
    outcome: 'ignored',
    reason: 'external',
  });
  assert.deepEqual(classifyStopResult({ ok: false, stopped: false, reason: 'local_owner_required' }), {
    outcome: 'failed',
    phase: 'stop',
    reason: 'local_owner_required',
  });
  assert.deepEqual(classifyStopResult({ ok: false, stopped: false, reason: 'timeout' }), {
    outcome: 'failed',
    phase: 'stop',
    reason: 'stop_timeout',
  });
  assert.deepEqual(classifyStopResult({ ok: false, stopped: false, reason: 'signal_failed' }), {
    outcome: 'failed',
    phase: 'stop',
    reason: 'signal_failed',
  });
  assert.deepEqual(classifyStartFailure(Object.assign(new Error('x'), { code: 'exited' })), {
    phase: 'start',
    reason: 'exited',
  });
  assert.deepEqual(classifyStartFailure(Object.assign(new Error('x'), { code: 'unknown_thing' })), {
    phase: 'start',
    reason: 'spawn_failed',
  });
  assert.equal(rollbackFailureReason('not_ready'), 'rollback_not_ready');
  assert.equal(rollbackFailureReason('exited'), 'rollback_exited');
  assert.equal(rollbackFailureReason('wrong_instance'), 'rollback_wrong_instance');
  assert.equal(rollbackFailureReason('runtime_mismatch'), 'rollback_runtime_mismatch');
  assert.equal(rollbackFailureReason('spawn_failed'), 'rollback_spawn_failed');
  assert.equal(isRollbackFailureReason('rollback_not_ready'), true);
  assert.equal(isRollbackFailureReason('rollback_unavailable'), true);
  assert.equal(isRollbackFailureReason('not_ready'), false);
});

test('lock holder staleness, stale lock recovery and switch detection', () => {
  const lookup = {
    alive: (pid: number) => pid === 10 || pid === 20,
    identityOf: (pid: number) =>
      pid === 10
        ? { startToken: 'Sun Dec 20 10:00:00 2026' }
        : pid === 20
          ? { startToken: 'Mon Dec 21 10:00:00 2026' }
          : null,
  };
  assert.equal(classifyLockHolder({ pid: 10, processStart: 'Sun Dec 20 10:00:00 2026' }, lookup), 'live');
  assert.equal(classifyLockHolder({ pid: 10, processStart: 'Sun Dec 20 11:00:00 2026' }, lookup), 'stale');
  assert.equal(classifyLockHolder({ pid: 99 }, lookup), 'stale');
  assert.equal(classifyLockHolder({ pid: 10 }, lookup), 'unverifiable');
  assert.equal(classifyLockHolder({ pid: 20 }, lookup), 'unverifiable');
  assert.equal(classifyLockHolder({ pid: 20, processStart: 'Mon Dec 21 10:00:00 2026' }, lookup), 'live');
  const blind = { alive: () => true, identityOf: () => null };
  assert.equal(classifyLockHolder({ pid: 10, processStart: 'x' }, blind), 'unverifiable');

  const lock = { target: { buildKey: 'k2buildkey000001' }, previous: { pid: 111 } };
  assert.equal(decideStaleLockRecovery({ lock, server: null }), 'no_server');
  assert.equal(
    decideStaleLockRecovery({ lock, server: { pid: 222, runtimeBuildKey: 'k2buildkey000001' } }),
    'completed',
  );
  assert.equal(decideStaleLockRecovery({ lock, server: { pid: 111, runtimeBuildKey: 'k1buildkey000001' } }), 'aborted');
  assert.equal(decideStaleLockRecovery({ lock, server: { pid: 333, runtimeBuildKey: 'k9otherkey000001' } }), 'aborted');

  assert.deepEqual(
    detectSwitchInProgress({
      serverPid: 111,
      marker: { reason: 'switch', matches: true },
      lock: null,
      lockHolder: null,
    }),
    { switching: true, reason: 'marker_switch' },
  );
  assert.deepEqual(
    detectSwitchInProgress({ serverPid: 111, marker: { reason: 'api', matches: true }, lock, lockHolder: 'live' }),
    { switching: true, reason: 'lock' },
  );
  assert.deepEqual(detectSwitchInProgress({ serverPid: 111, marker: null, lock, lockHolder: 'unverifiable' }), {
    switching: true,
    reason: 'lock',
  });
  assert.deepEqual(detectSwitchInProgress({ serverPid: 111, marker: null, lock, lockHolder: 'stale' }), {
    switching: false,
  });
  assert.deepEqual(detectSwitchInProgress({ serverPid: 222, marker: null, lock, lockHolder: 'live' }), {
    switching: false,
  });
  assert.deepEqual(
    detectSwitchInProgress({
      serverPid: 111,
      marker: { reason: 'switch', matches: false },
      lock: null,
      lockHolder: null,
    }),
    { switching: false },
  );
});

test('selectStartupLayout honors explicit, fallback and valid-layout rules without picking a failed target', () => {
  const valid = new Set<string>([active22.runtimeDir!, own23.runtimeDir!]);
  const isValid = (descriptor: RuntimeDescriptor): boolean =>
    !!descriptor.runtimeDir && valid.has(descriptor.runtimeDir);

  const untried = selectStartupLayout({
    pending: pending(),
    active: active22,
    own: active22,
    isValid,
  });
  assert.equal(untried.source, 'target');
  assert.equal(untried.descriptor.buildKey, own23.buildKey);

  const backoff = selectStartupLayout({
    pending: pending({
      status: 'backoff',
      attempts: 1,
      nextEligibleAt: '2026-12-20T04:00:00.000Z',
      lastAttempt: {
        at: '2026-12-20T03:00:00.000Z',
        result: 'rolled_back',
        reason: 'exited',
        manual: false,
        rolledBack: true,
      },
    }),
    active: active22,
    own: active22,
    isValid,
  });
  assert.equal(backoff.source, 'active');
  assert.equal(backoff.descriptor.buildKey, active22.buildKey);

  const paused = selectStartupLayout({
    pending: pending({ status: 'paused', attempts: 3, nextEligibleAt: null }),
    active: active22,
    own: active22,
    isValid,
  });
  assert.equal(paused.source, 'active');
  assert.notEqual(paused.descriptor.buildKey, own23.buildKey);

  // Fallback wins when recorded and valid (rollback failed state).
  const fallback = selectStartupLayout({
    pending: pending({
      status: 'paused',
      lastAttempt: {
        at: '2026-12-20T03:00:00.000Z',
        result: 'failed',
        reason: 'rollback_exited',
        manual: false,
        rolledBack: false,
      },
      fallback: active22,
    }),
    active: null,
    own: { ...own23, runtimeDir: 'runtime/missing' },
    isValid,
  });
  assert.equal(fallback.source, 'fallback');
  assert.equal(fallback.descriptor.buildKey, active22.buildKey);

  // When active is invalid and only the failed target (own) is complete, it is
  // still excluded: no valid candidate is reported instead of retrying it.
  const ownOnly = selectStartupLayout({
    pending: pending({ status: 'paused', fallback: { ...active22, runtimeDir: 'runtime/gone' } }),
    active: { ...active22, runtimeDir: 'runtime/gone' },
    own: own23,
    isValid,
  });
  assert.equal(ownOnly.source, 'own');
  assert.equal(ownOnly.descriptor.buildKey, own23.buildKey);
  assert.equal(ownOnly.valid, false);

  // No valid candidate returns own with valid:false.
  const noneValid = selectStartupLayout({
    pending: null,
    active: null,
    own: { ...own23, runtimeDir: 'runtime/gone' },
    isValid,
  });
  assert.equal(noneValid.source, 'own');
  assert.equal(noneValid.valid, false);
});

test('selectStartupLayout never treats a failed pending target as an ordinary startup layout', () => {
  const valid = new Set<string>([active22.runtimeDir!, own23.runtimeDir!]);
  const isValid = (descriptor: RuntimeDescriptor): boolean =>
    !!descriptor.runtimeDir && valid.has(descriptor.runtimeDir);
  const rolledBack = {
    at: '2026-12-20T03:00:00.000Z',
    result: 'rolled_back' as const,
    reason: 'exited',
    manual: false,
    rolledBack: true,
  };
  const rollbackFailed = {
    at: '2026-12-20T03:00:00.000Z',
    result: 'failed' as const,
    reason: 'rollback_exited',
    manual: true,
    rolledBack: false,
  };
  const cases: Array<{ name: string; pending: Partial<UpgradePendingRecord> }> = [
    { name: 'backoff rolled back', pending: { status: 'backoff', attempts: 1, lastAttempt: rolledBack } },
    { name: 'paused rolled back', pending: { status: 'paused', attempts: 3, lastAttempt: rolledBack } },
    { name: 'paused rollback failed', pending: { status: 'paused', attempts: 1, lastAttempt: rollbackFailed } },
    {
      name: 'backoff stop failed',
      pending: { status: 'backoff', attempts: 1, lastAttempt: { ...rollbackFailed, reason: 'stop_timeout' } },
    },
    { name: 'pending status with rolled_back attempt', pending: { status: 'pending', lastAttempt: rolledBack } },
  ];
  for (const entry of cases) {
    // own is the failed target K2; active K1 is healthy → ordinary start picks K1.
    const ownIsTarget = selectStartupLayout({
      pending: pending(entry.pending),
      active: active22,
      own: own23,
      isValid,
    });
    assert.equal(ownIsTarget.source, 'active', entry.name);
    assert.equal(ownIsTarget.descriptor.buildKey, active22.buildKey, entry.name);
    assert.equal(ownIsTarget.valid, true, entry.name);

    // Same failed state with own=K1 (old shell) still picks active K1.
    const ownIsOld = selectStartupLayout({
      pending: pending(entry.pending),
      active: active22,
      own: active22,
      isValid,
    });
    assert.equal(ownIsOld.source, 'active', entry.name);
    assert.equal(ownIsOld.descriptor.buildKey, active22.buildKey, entry.name);

    // A valid fallback always wins over active/own.
    const withFallback = selectStartupLayout({
      pending: pending({ ...entry.pending, fallback: active22 }),
      active: null,
      own: own23,
      isValid,
    });
    assert.equal(withFallback.source, 'fallback', entry.name);
    assert.equal(withFallback.descriptor.buildKey, active22.buildKey, entry.name);

    // active is also the failed target → excluded; own=K1 remains usable.
    const activeIsTarget = selectStartupLayout({
      pending: pending(entry.pending),
      active: own23,
      own: active22,
      isValid,
    });
    assert.equal(activeIsTarget.source, 'own', entry.name);
    assert.equal(activeIsTarget.descriptor.buildKey, active22.buildKey, entry.name);
    assert.equal(activeIsTarget.valid, true, entry.name);

    // No other valid layout → own is the failed target, so no valid selection.
    const noFallback = selectStartupLayout({
      pending: pending(entry.pending),
      active: { ...active22, runtimeDir: 'runtime/gone' },
      own: own23,
      isValid,
    });
    assert.equal(noFallback.source, 'own', entry.name);
    assert.equal(noFallback.valid, false, entry.name);
  }

  // An untried pending target is still a legitimate startup candidate.
  const untried = selectStartupLayout({
    pending: pending({ status: 'pending', attempts: 0 }),
    active: active22,
    own: own23,
    isValid,
  });
  assert.equal(untried.source, 'target');
  assert.equal(untried.descriptor.buildKey, own23.buildKey);
  assert.equal(untried.valid, true);

  // Explicit layout (manual switch / downgrade / rollback) bypasses exclusion.
  const explicit = selectStartupLayout({
    explicit: own23,
    pending: pending({ status: 'paused', lastAttempt: rollbackFailed }),
    active: active22,
    own: own23,
    isValid,
  });
  assert.equal(explicit.source, 'explicit');
  assert.equal(explicit.descriptor.buildKey, own23.buildKey);
});

test('selectStartupLayout explicit descriptor is returned even if invalid', () => {
  const selection = selectStartupLayout({
    explicit: active22,
    pending: pending(),
    active: active22,
    own: own23,
    isValid: () => false,
  });
  assert.equal(selection.source, 'explicit');
  assert.equal(selection.valid, false);
});

test('serverBuildMismatch reports relation and runtime keys', () => {
  assert.deepEqual(serverBuildMismatch(active22, own23), {
    relation: 'older',
    serverBuildId: 'desktop@0.2.2',
    appBuildId: 'desktop@0.2.3',
    serverRuntimeKey: active22.buildKey,
    appRuntimeKey: own23.buildKey,
  });
  assert.equal(
    serverBuildMismatch({ ...active22, buildId: 'desktop@0.2.3' }, { ...own23, buildId: 'desktop@0.2.3' }),
    undefined,
  );
  assert.equal(serverBuildMismatch(active22, { buildId: undefined }), undefined);
});
