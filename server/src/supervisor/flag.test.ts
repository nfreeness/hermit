import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ROLE_LAYOUT_ENV,
  featureFlagsInvalidMessage,
  parseSupervisorFlag,
  resetSupervisorFlagForTests,
  resolveSupervisorDecision,
  roleLayoutOn,
  validateRoleLayoutFlags,
  validateSupervisorFlags,
  warnInvalidRoleLayoutFlag,
  warnInvalidSupervisorFlag,
} from './flag.js';

test('HERMIT_SUPERVISOR parses into the documented tri-state', () => {
  assert.deepEqual(parseSupervisorFlag(undefined), { mode: 'auto' });
  assert.deepEqual(parseSupervisorFlag(''), { mode: 'auto' });
  assert.deepEqual(parseSupervisorFlag('   '), { mode: 'auto' });
  assert.deepEqual(parseSupervisorFlag('1'), { mode: 'on' });
  assert.deepEqual(parseSupervisorFlag('true'), { mode: 'on' });
  assert.deepEqual(parseSupervisorFlag(' TRUE '), { mode: 'on' });
  assert.deepEqual(parseSupervisorFlag('0'), { mode: 'off' });
  assert.deepEqual(parseSupervisorFlag('false'), { mode: 'off' });
  assert.deepEqual(parseSupervisorFlag('yes'), { mode: 'off', invalidValue: 'yes' });
  assert.deepEqual(parseSupervisorFlag('2'), { mode: 'off', invalidValue: '2' });
});

test('explicit on requires F1 runner storage; other modes validate cleanly', () => {
  assert.deepEqual(validateSupervisorFlags({ HERMIT_SUPERVISOR: '1' }), {
    ok: false,
    reason: 'supervisor_requires_runner_storage',
    flags: ['HERMIT_SUPERVISOR', 'HERMIT_RUNNER_STORAGE'],
  });
  assert.deepEqual(validateSupervisorFlags({ HERMIT_SUPERVISOR: '1', HERMIT_RUNNER_STORAGE: '0' }), {
    ok: false,
    reason: 'supervisor_requires_runner_storage',
    flags: ['HERMIT_SUPERVISOR', 'HERMIT_RUNNER_STORAGE'],
  });
  assert.deepEqual(validateSupervisorFlags({ HERMIT_SUPERVISOR: '1', HERMIT_RUNNER_STORAGE: 'true' }), { ok: true });
  assert.deepEqual(validateSupervisorFlags({ HERMIT_SUPERVISOR: '0' }), { ok: true });
  assert.deepEqual(validateSupervisorFlags({}), { ok: true });
});

test('resolveSupervisorDecision covers off, on, auto and invalid combinations', () => {
  const none = { migrationCommitted: false, supervisorStateValid: false };
  assert.deepEqual(resolveSupervisorDecision({}, none), { decision: { kind: 'legacy' } });
  assert.deepEqual(
    resolveSupervisorDecision({ HERMIT_SUPERVISOR: '0' }, { migrationCommitted: true, supervisorStateValid: true }),
    {
      decision: { kind: 'legacy' },
    },
  );
  assert.deepEqual(
    resolveSupervisorDecision({ HERMIT_SUPERVISOR: 'false' }, { migrationCommitted: true, supervisorStateValid: true }),
    {
      decision: { kind: 'legacy' },
    },
  );
  assert.deepEqual(resolveSupervisorDecision({ HERMIT_SUPERVISOR: '1', HERMIT_RUNNER_STORAGE: '1' }, none), {
    decision: { kind: 'supervisor' },
  });
  assert.deepEqual(resolveSupervisorDecision({ HERMIT_SUPERVISOR: '1' }, none), {
    decision: {
      kind: 'reject',
      code: 'feature_flags_invalid',
      reason: 'supervisor_requires_runner_storage',
      flags: ['HERMIT_SUPERVISOR', 'HERMIT_RUNNER_STORAGE'],
    },
  });
  assert.deepEqual(resolveSupervisorDecision({}, { migrationCommitted: true, supervisorStateValid: false }), {
    decision: { kind: 'supervisor' },
  });
  assert.deepEqual(resolveSupervisorDecision({}, { migrationCommitted: false, supervisorStateValid: true }), {
    decision: { kind: 'supervisor' },
  });
  assert.deepEqual(
    resolveSupervisorDecision({ HERMIT_SUPERVISOR: 'bogus' }, { migrationCommitted: true, supervisorStateValid: true }),
    {
      decision: { kind: 'legacy' },
      invalidValue: 'bogus',
    },
  );
});

test('invalid value warning logs flag + value once per distinct value', () => {
  resetSupervisorFlagForTests();
  const calls: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const log = {
    warn(message: string, data?: Record<string, unknown>) {
      calls.push({ message, ...(data ? { data } : {}) });
    },
  };
  warnInvalidSupervisorFlag(log, 'bogus');
  warnInvalidSupervisorFlag(log, 'bogus');
  warnInvalidSupervisorFlag(log, 'other');
  warnInvalidSupervisorFlag(log, 'other');
  assert.deepEqual(calls, [
    { message: 'feature_flag_invalid', data: { flag: 'HERMIT_SUPERVISOR', value: 'bogus' } },
    { message: 'feature_flag_invalid', data: { flag: 'HERMIT_SUPERVISOR', value: 'other' } },
  ]);
  resetSupervisorFlagForTests();
  warnInvalidSupervisorFlag(log, 'bogus');
  assert.equal(calls.length, 3);
  resetSupervisorFlagForTests();
});

test('feature_flags_invalid stderr message carries codes and flags', () => {
  const message = featureFlagsInvalidMessage({
    kind: 'reject',
    code: 'feature_flags_invalid',
    reason: 'supervisor_requires_runner_storage',
    flags: ['HERMIT_SUPERVISOR', 'HERMIT_RUNNER_STORAGE'],
  });
  assert.match(
    message,
    /^\[hermit\] feature_flags_invalid: HERMIT_SUPERVISOR,HERMIT_RUNNER_STORAGE（supervisor_requires_runner_storage）$/,
  );
  assert.match(
    featureFlagsInvalidMessage({
      kind: 'reject',
      code: 'feature_flags_invalid',
      reason: 'role_layout_requires_supervisor',
      flags: [ROLE_LAYOUT_ENV, 'HERMIT_SUPERVISOR'],
    }),
    /^\[hermit\] feature_flags_invalid: HERMIT_ROLE_LAYOUT,HERMIT_SUPERVISOR（role_layout_requires_supervisor）$/,
  );
});

test('HERMIT_ROLE_LAYOUT defaults off, accepts boolean literals and treats invalid values as off', () => {
  assert.equal(ROLE_LAYOUT_ENV, 'HERMIT_ROLE_LAYOUT');
  for (const raw of [undefined, '', '  ', '0', 'false', ' FALSE ']) {
    assert.equal(roleLayoutOn({ HERMIT_ROLE_LAYOUT: raw }), false, `raw=${String(raw)}`);
  }
  for (const raw of ['1', 'true', ' TRUE ']) {
    assert.equal(roleLayoutOn({ HERMIT_ROLE_LAYOUT: raw }), true, `raw=${raw}`);
  }
  for (const raw of ['yes', '2', 'on']) {
    assert.equal(roleLayoutOn({ HERMIT_ROLE_LAYOUT: raw }), false, `raw=${raw}`);
  }
  assert.equal(roleLayoutOn({}), false);
});

test('validateRoleLayoutFlags requires Supervisor only when F4a is explicitly on', () => {
  assert.deepEqual(validateRoleLayoutFlags({}, false), { ok: true });
  assert.deepEqual(validateRoleLayoutFlags({ HERMIT_ROLE_LAYOUT: '0' }, false), { ok: true });
  assert.deepEqual(validateRoleLayoutFlags({ HERMIT_ROLE_LAYOUT: 'yes' }, false), { ok: true });
  assert.deepEqual(validateRoleLayoutFlags({ HERMIT_ROLE_LAYOUT: '1' }, true), { ok: true });
  assert.deepEqual(validateRoleLayoutFlags({ HERMIT_ROLE_LAYOUT: 'true' }, false), {
    ok: false,
    reason: 'role_layout_requires_supervisor',
    flags: ['HERMIT_ROLE_LAYOUT', 'HERMIT_SUPERVISOR'],
  });
});

test('resolveSupervisorDecision rejects F4a on when F2a does not resolve to Supervisor', () => {
  const none = { migrationCommitted: false, supervisorStateValid: false };
  const rejectRoleLayout = {
    decision: {
      kind: 'reject',
      code: 'feature_flags_invalid',
      reason: 'role_layout_requires_supervisor',
      flags: ['HERMIT_ROLE_LAYOUT', 'HERMIT_SUPERVISOR'],
    },
  };
  assert.deepEqual(resolveSupervisorDecision({ HERMIT_ROLE_LAYOUT: '1' }, none), rejectRoleLayout);
  assert.deepEqual(
    resolveSupervisorDecision(
      { HERMIT_ROLE_LAYOUT: '1', HERMIT_SUPERVISOR: '0' },
      { migrationCommitted: true, supervisorStateValid: true },
    ),
    rejectRoleLayout,
  );
  assert.deepEqual(
    resolveSupervisorDecision(
      { HERMIT_ROLE_LAYOUT: '1', HERMIT_SUPERVISOR: 'bogus' },
      { migrationCommitted: true, supervisorStateValid: true },
    ),
    rejectRoleLayout,
  );
  assert.deepEqual(
    resolveSupervisorDecision({ HERMIT_ROLE_LAYOUT: '1' }, { migrationCommitted: true, supervisorStateValid: false }),
    {
      decision: { kind: 'supervisor' },
    },
  );
  assert.deepEqual(
    resolveSupervisorDecision({ HERMIT_ROLE_LAYOUT: '1' }, { migrationCommitted: false, supervisorStateValid: true }),
    {
      decision: { kind: 'supervisor' },
    },
  );
  assert.deepEqual(
    resolveSupervisorDecision({ HERMIT_ROLE_LAYOUT: '1', HERMIT_SUPERVISOR: '1', HERMIT_RUNNER_STORAGE: '1' }, none),
    { decision: { kind: 'supervisor' } },
  );
  assert.deepEqual(
    resolveSupervisorDecision(
      { HERMIT_ROLE_LAYOUT: '1', HERMIT_SUPERVISOR: 'true', HERMIT_RUNNER_STORAGE: 'true' },
      none,
    ),
    { decision: { kind: 'supervisor' } },
  );
  // F2a's own F1 rejection keeps precedence over the F4a dependency check.
  assert.deepEqual(resolveSupervisorDecision({ HERMIT_ROLE_LAYOUT: '1', HERMIT_SUPERVISOR: '1' }, none), {
    decision: {
      kind: 'reject',
      code: 'feature_flags_invalid',
      reason: 'supervisor_requires_runner_storage',
      flags: ['HERMIT_SUPERVISOR', 'HERMIT_RUNNER_STORAGE'],
    },
  });
  // Off/invalid F4a does not affect legacy resolution.
  for (const raw of [undefined, '0', 'false', 'yes']) {
    assert.deepEqual(
      resolveSupervisorDecision({ HERMIT_ROLE_LAYOUT: raw }, none),
      { decision: { kind: 'legacy' } },
      `raw=${String(raw)}`,
    );
  }
});

test('invalid HERMIT_ROLE_LAYOUT warning logs once per distinct value', () => {
  resetSupervisorFlagForTests();
  const calls: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const log = {
    warn(message: string, data?: Record<string, unknown>) {
      calls.push({ message, ...(data ? { data } : {}) });
    },
  };
  warnInvalidRoleLayoutFlag(log, 'yes');
  warnInvalidRoleLayoutFlag(log, 'yes');
  warnInvalidRoleLayoutFlag(log, 'bogus');
  warnInvalidSupervisorFlag(log, 'yes');
  assert.deepEqual(calls, [
    { message: 'feature_flag_invalid', data: { flag: 'HERMIT_ROLE_LAYOUT', value: 'yes' } },
    { message: 'feature_flag_invalid', data: { flag: 'HERMIT_ROLE_LAYOUT', value: 'bogus' } },
    { message: 'feature_flag_invalid', data: { flag: 'HERMIT_SUPERVISOR', value: 'yes' } },
  ]);
  const long = 'x'.repeat(100);
  warnInvalidRoleLayoutFlag(log, long);
  assert.deepEqual(calls[3], {
    message: 'feature_flag_invalid',
    data: { flag: 'HERMIT_ROLE_LAYOUT', value: 'x'.repeat(64) },
  });
  resetSupervisorFlagForTests();
  warnInvalidRoleLayoutFlag(log, 'yes');
  assert.equal(calls.length, 5);
  resetSupervisorFlagForTests();
});
