import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ROLE_LAYOUT_ENV,
  RUNNER_PROCESS_ENV,
  RUNNER_STORAGE_ENV,
  SUPERVISOR_ENV,
  featureFlagsInvalidMessage,
  resolveSupervisorDecision,
  roleLayoutOn,
  runnerProcessOn,
  validateRunnerProcessFlags,
} from './feature-flags.js';
import {
  resetSupervisorFlagForTests,
  warnInvalidRoleLayoutFlag,
  warnInvalidRunnerProcessFlag,
  warnInvalidSupervisorFlag,
} from './supervisor/flag.js';

test('HERMIT_RUNNER_PROCESS defaults off, accepts boolean literals and treats invalid values as off', () => {
  assert.equal(RUNNER_PROCESS_ENV, 'HERMIT_RUNNER_PROCESS');
  for (const raw of [undefined, '', '  ', '0', 'false', ' FALSE ']) {
    assert.equal(runnerProcessOn({ HERMIT_RUNNER_PROCESS: raw }), false, `raw=${String(raw)}`);
  }
  for (const raw of ['1', 'true', ' TRUE ']) {
    assert.equal(runnerProcessOn({ HERMIT_RUNNER_PROCESS: raw }), true, `raw=${raw}`);
  }
  for (const raw of ['yes', '2', 'on']) {
    assert.equal(runnerProcessOn({ HERMIT_RUNNER_PROCESS: raw }), false, `raw=${raw}`);
  }
  assert.equal(runnerProcessOn({}), false);
});

test('validateRunnerProcessFlags requires resolved Supervisor, F4a on and F1 on only when F2b is explicitly on', () => {
  const legacy = { supervisorDecision: { kind: 'legacy' as const } };
  const supervisor = { supervisorDecision: { kind: 'supervisor' as const } };
  assert.deepEqual(validateRunnerProcessFlags({}, legacy), { ok: true });
  assert.deepEqual(validateRunnerProcessFlags({ HERMIT_RUNNER_PROCESS: '0' }, legacy), { ok: true });
  assert.deepEqual(validateRunnerProcessFlags({ HERMIT_RUNNER_PROCESS: 'yes' }, legacy), { ok: true });
  assert.deepEqual(validateRunnerProcessFlags({ HERMIT_RUNNER_PROCESS: '1' }, legacy), {
    ok: false,
    reason: 'runner_process_requires_supervisor',
    flags: [RUNNER_PROCESS_ENV, SUPERVISOR_ENV],
  });
  assert.deepEqual(validateRunnerProcessFlags({ HERMIT_RUNNER_PROCESS: '1', HERMIT_RUNNER_STORAGE: '1' }, supervisor), {
    ok: false,
    reason: 'runner_process_requires_role_layout',
    flags: [RUNNER_PROCESS_ENV, ROLE_LAYOUT_ENV],
  });
  assert.deepEqual(
    validateRunnerProcessFlags(
      { HERMIT_RUNNER_PROCESS: '1', HERMIT_ROLE_LAYOUT: '1', HERMIT_RUNNER_STORAGE: '0' },
      supervisor,
    ),
    {
      ok: false,
      reason: 'runner_process_requires_runner_storage',
      flags: [RUNNER_PROCESS_ENV, RUNNER_STORAGE_ENV],
    },
  );
  assert.deepEqual(
    validateRunnerProcessFlags(
      { HERMIT_RUNNER_PROCESS: 'true', HERMIT_ROLE_LAYOUT: 'true', HERMIT_RUNNER_STORAGE: 'true' },
      supervisor,
    ),
    { ok: true },
  );
  assert.deepEqual(
    validateRunnerProcessFlags(
      { HERMIT_RUNNER_PROCESS: '1' },
      {
        supervisorDecision: {
          kind: 'reject',
          code: 'feature_flags_invalid',
          reason: 'supervisor_requires_runner_storage',
          flags: [SUPERVISOR_ENV, RUNNER_STORAGE_ENV],
        },
      },
    ),
    { ok: true },
  );
});

test('resolveSupervisorDecision chains F2b dependency validation after F2a and F4a', () => {
  const none = { migrationCommitted: false, supervisorStateValid: false };
  assert.deepEqual(resolveSupervisorDecision({ HERMIT_RUNNER_PROCESS: '1' }, none), {
    decision: {
      kind: 'reject',
      code: 'feature_flags_invalid',
      reason: 'runner_process_requires_supervisor',
      flags: [RUNNER_PROCESS_ENV, SUPERVISOR_ENV],
    },
  });
  assert.deepEqual(
    resolveSupervisorDecision({ HERMIT_RUNNER_PROCESS: '1', HERMIT_SUPERVISOR: '1', HERMIT_RUNNER_STORAGE: '1' }, none),
    {
      decision: {
        kind: 'reject',
        code: 'feature_flags_invalid',
        reason: 'runner_process_requires_role_layout',
        flags: [RUNNER_PROCESS_ENV, ROLE_LAYOUT_ENV],
      },
    },
  );
  assert.deepEqual(
    resolveSupervisorDecision(
      {
        HERMIT_RUNNER_PROCESS: '1',
        HERMIT_SUPERVISOR: '1',
        HERMIT_RUNNER_STORAGE: '1',
        HERMIT_ROLE_LAYOUT: '1',
      },
      none,
    ),
    { decision: { kind: 'supervisor' } },
  );
  // F2b off leaves existing F2a/F4a decisions untouched.
  assert.deepEqual(resolveSupervisorDecision({ HERMIT_RUNNER_PROCESS: '0' }, none), {
    decision: { kind: 'legacy' },
  });
  for (const raw of [undefined, '0', 'false', 'yes']) {
    assert.deepEqual(
      resolveSupervisorDecision({ HERMIT_RUNNER_PROCESS: raw }, none),
      { decision: { kind: 'legacy' } },
      `raw=${String(raw)}`,
    );
  }
  assert.equal(roleLayoutOn({ HERMIT_ROLE_LAYOUT: '1' }), true);
});

test('invalid HERMIT_RUNNER_PROCESS warning logs once per distinct value', () => {
  resetSupervisorFlagForTests();
  const calls: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const log = {
    warn(message: string, data?: Record<string, unknown>) {
      calls.push({ message, ...(data ? { data } : {}) });
    },
  };
  warnInvalidRunnerProcessFlag(log, 'on');
  warnInvalidRunnerProcessFlag(log, 'on');
  warnInvalidRunnerProcessFlag(log, 'maybe');
  warnInvalidRoleLayoutFlag(log, 'yes');
  warnInvalidSupervisorFlag(log, 'bogus');
  assert.deepEqual(calls, [
    { message: 'feature_flag_invalid', data: { flag: RUNNER_PROCESS_ENV, value: 'on' } },
    { message: 'feature_flag_invalid', data: { flag: RUNNER_PROCESS_ENV, value: 'maybe' } },
    { message: 'feature_flag_invalid', data: { flag: ROLE_LAYOUT_ENV, value: 'yes' } },
    { message: 'feature_flag_invalid', data: { flag: SUPERVISOR_ENV, value: 'bogus' } },
  ]);
  resetSupervisorFlagForTests();
  warnInvalidRunnerProcessFlag(log, 'on');
  assert.equal(calls.length, 5);
  resetSupervisorFlagForTests();
});

test('feature_flags_invalid stderr message covers F2b dependency reasons', () => {
  assert.equal(
    featureFlagsInvalidMessage({
      kind: 'reject',
      code: 'feature_flags_invalid',
      reason: 'runner_process_requires_role_layout',
      flags: [RUNNER_PROCESS_ENV, ROLE_LAYOUT_ENV],
    }),
    '[hermit] feature_flags_invalid: HERMIT_RUNNER_PROCESS,HERMIT_ROLE_LAYOUT（runner_process_requires_role_layout）',
  );
});
