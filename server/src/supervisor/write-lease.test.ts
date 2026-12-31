import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertEpochMonotonic,
  canActivateLease,
  cloneWriteLease,
  fenceRequest,
  holderChanged,
  initialWriteLease,
  isGrantWritePush,
  isWriterAllowed,
  planRecovery,
  transition,
  writeLeasePush,
  type FenceDeniedReason,
  type LeaseEvent,
  type RecoveryApi,
} from './write-lease.js';
import { classifySupervisorLost } from './api-lifecycle.js';
import type { WriteLease, WriteLeaseHolder, WriteLeaseState } from './schema.js';

const HOLDER: WriteLeaseHolder = { apiBootId: 'api-a', pid: 1001, buildKey: 'build-a' };
const HOLDER_B: WriteLeaseHolder = { apiBootId: 'api-b', pid: 1002, buildKey: 'build-b' };

function lease(state: WriteLeaseState, epoch: number, holder: WriteLeaseHolder | null = null): WriteLease {
  return { epoch, state, holder };
}

function free(e: number): WriteLease {
  return lease('free', e, null);
}
function granted(e: number, h: WriteLeaseHolder = HOLDER): WriteLease {
  return lease('granted', e, h);
}
function held(e: number, h: WriteLeaseHolder = HOLDER): WriteLease {
  return lease('held', e, h);
}
function releasing(e: number, h: WriteLeaseHolder = HOLDER): WriteLease {
  return lease('releasing', e, h);
}

function api(overrides: Partial<RecoveryApi> & { apiBootId: string }): RecoveryApi {
  return {
    pid: 1000,
    alive: true,
    identityMatches: true,
    role: 'active',
    ...overrides,
  };
}

test('initial lease is free epoch 0 without holder', () => {
  assert.deepEqual(initialWriteLease(), { epoch: 0, state: 'free', holder: null });
  assert.deepEqual(cloneWriteLease(held(3)), { epoch: 3, state: 'held', holder: HOLDER });
  assert.notEqual(cloneWriteLease(held(3)).holder, HOLDER);
});

test('full transition matrix: legal edges and epoch rules', () => {
  // Standard sequence: free(0) -> granted(1) -> held(1) -> releasing(1) -> free(2)
  let current = initialWriteLease();
  const g = transition(current, { type: 'grant', holder: HOLDER });
  assert.equal(g.ok, true);
  if (!g.ok) return;
  assert.deepEqual(g.lease, granted(1));
  current = g.lease;

  const a = transition(current, { type: 'activate' });
  assert.equal(a.ok, true);
  if (!a.ok) return;
  assert.deepEqual(a.lease, held(1));
  current = a.lease;

  // held -> releasing keeps epoch
  const d = transition(current, { type: 'drain' });
  assert.equal(d.ok, true);
  if (!d.ok) return;
  assert.deepEqual(d.lease, releasing(1));
  current = d.lease;

  // releasing -> free bumps epoch, clears holder
  const r = transition(current, { type: 'release' });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.lease, free(2));

  // Failure edges: granted -> free bumps, held -> free bumps
  const gf = transition(granted(1), { type: 'grant_failed' });
  assert.equal(gf.ok, true);
  if (gf.ok) assert.deepEqual(gf.lease, free(2));

  const rv = transition(held(1), { type: 'revoke' });
  assert.equal(rv.ok, true);
  if (rv.ok) assert.deepEqual(rv.lease, free(2));

  // Holder change bumps epoch; the new grant from free(2) is 3, never reused.
  const g2 = transition(free(2), { type: 'grant', holder: HOLDER_B });
  assert.equal(g2.ok, true);
  if (g2.ok) assert.deepEqual(g2.lease, granted(3, HOLDER_B));

  // Every other edge is illegal and leaves the input untouched.
  const illegal: Array<[WriteLease, LeaseEvent]> = [
    [free(0), { type: 'activate' }],
    [free(0), { type: 'drain' }],
    [free(0), { type: 'release' }],
    [free(0), { type: 'grant_failed' }],
    [free(0), { type: 'revoke' }],
    [granted(1), { type: 'grant', holder: HOLDER }],
    [granted(1), { type: 'drain' }],
    [granted(1), { type: 'release' }],
    [granted(1), { type: 'revoke' }],
    [held(1), { type: 'grant', holder: HOLDER }],
    [held(1), { type: 'activate' }],
    [held(1), { type: 'release' }],
    [held(1), { type: 'grant_failed' }],
    [releasing(1), { type: 'grant', holder: HOLDER }],
    [releasing(1), { type: 'activate' }],
    [releasing(1), { type: 'drain' }],
    [releasing(1), { type: 'grant_failed' }],
    [releasing(1), { type: 'revoke' }],
    [lease('granted', 1, null), { type: 'activate' }],
    [lease('held', 1, null), { type: 'drain' }],
  ];
  for (const [state, event] of illegal) {
    const result = transition(state, event);
    assert.equal(result.ok, false, `${state.state} + ${event.type}`);
    if (!result.ok) assert.equal(result.reason, 'illegal_transition');
    assert.deepEqual(state, JSON.parse(JSON.stringify(state)));
  }
});

test('epoch is monotonic and never reused on same or changed holder', () => {
  const before = held(5);
  assert.equal(assertEpochMonotonic(before, held(5)), true);
  assert.equal(assertEpochMonotonic(before, free(6)), true);
  assert.equal(assertEpochMonotonic(before, held(4)), false);
  assert.equal(assertEpochMonotonic(before, held(6)), false);
  assert.equal(holderChanged(HOLDER, { ...HOLDER }), false);
  assert.equal(holderChanged(HOLDER, HOLDER_B), true);
  assert.equal(holderChanged(null, HOLDER), true);
  assert.equal(holderChanged(HOLDER, null), true);
});

test('push values and grant detection', () => {
  assert.deepEqual(writeLeasePush(granted(4)), {
    type: 'api.writeLease',
    epoch: 4,
    holder: HOLDER,
    state: 'granted',
  });
  assert.equal(isGrantWritePush(writeLeasePush(granted(4))), true);
  assert.equal(isGrantWritePush(writeLeasePush(held(4))), false);
  assert.equal(isGrantWritePush(writeLeasePush(free(4))), false);
  // free never carries a holder
  assert.deepEqual(writeLeasePush(lease('free', 4, HOLDER)).holder, null);
});

test('edge fencing: epoch, holder, activation and held requirement', () => {
  const ident = { apiBootId: 'api-a', writeEpoch: 3 };
  assert.deepEqual(fenceRequest(held(3), ident), { ok: true });
  assert.deepEqual(fenceRequest(releasing(3), ident), { ok: true });
  const denied = (leaseValue: WriteLease, request = ident, options = {}): FenceDeniedReason => {
    const result = fenceRequest(leaseValue, request, options);
    assert.equal(result.ok, false);
    return result.ok ? (undefined as never) : result.reason;
  };
  assert.equal(denied(held(3), { apiBootId: 'api-a', writeEpoch: 2 }), 'stale_epoch');
  assert.equal(denied(granted(3)), 'not_activated');
  assert.equal(denied(free(3)), 'not_holder');
  assert.equal(denied(held(3), { apiBootId: 'api-b', writeEpoch: 3 }), 'not_holder');
  assert.equal(denied(releasing(3), ident, { requireHeld: true }), 'not_activated');
  assert.equal(denied(granted(3), ident, { requireHeld: true }), 'not_activated');
  assert.deepEqual(fenceRequest(held(3), ident, { requireHeld: true }), { ok: true });
});

test('API-side predicates: writer allowed and activation', () => {
  assert.equal(isWriterAllowed(held(3), 'api-a'), true);
  assert.equal(isWriterAllowed(releasing(3), 'api-a'), true);
  assert.equal(isWriterAllowed(held(3), 'api-a', 2), false);
  assert.equal(isWriterAllowed(granted(3), 'api-a'), false);
  assert.equal(isWriterAllowed(free(3), 'api-a'), false);
  assert.equal(isWriterAllowed(held(3), 'api-b'), false);
  assert.equal(canActivateLease(granted(3), 'api-a'), true);
  assert.equal(canActivateLease(granted(3), 'api-a', 3), true);
  assert.equal(canActivateLease(granted(3), 'api-a', 2), false);
  assert.equal(canActivateLease(held(3), 'api-a'), false);
  assert.equal(canActivateLease(granted(3), 'api-b'), false);
});

test('recovery table: held keeps live verified holder', () => {
  const live = [api({ apiBootId: 'api-a', pid: 1001, buildKey: 'build-a' })];
  const plan = planRecovery(held(3), live, {
    recordedActiveApi: { apiBootId: 'api-a', pid: 1001, buildKey: 'build-a' },
  });
  assert.equal(plan.action, 'keep_held');
  assert.deepEqual(plan.lease, held(3));
  assert.equal(plan.targetApiBootId, 'api-a');
  assert.equal(plan.resendGrantWrite, false);
  assert.equal(plan.resendDrainWrite, false);
  assert.deepEqual(plan.cleanup, []);

  // dead / mismatch / wedged / unresponsive all revoke to free E+1 then free branch
  for (const bad of [
    { alive: false },
    { identityMatches: false },
    { responsive: false },
    { alive: false, identityMatches: false, responsive: false },
  ]) {
    const plan2 = planRecovery(held(3), [api({ apiBootId: 'api-a', pid: 1001, ...bad })], {
      recordedActiveApi: { apiBootId: 'api-a', pid: 1001 },
    });
    assert.equal(plan2.action, 'start_new_api');
    assert.deepEqual(plan2.lease, free(4));
  }

  // cleanup terminates only other identity-matching APIs and skips mismatches
  const plan3 = planRecovery(
    held(3),
    [
      api({ apiBootId: 'api-a', pid: 1001, buildKey: 'build-a' }),
      api({ apiBootId: 'api-x', pid: 2001, identityMatches: true }),
      api({ apiBootId: 'api-y', pid: 2002, identityMatches: false }),
    ],
    { recordedActiveApi: { apiBootId: 'api-a', pid: 1001, buildKey: 'build-a' } },
  );
  assert.deepEqual(plan3.cleanup, [
    { apiBootId: 'api-x', pid: 2001, action: 'terminate' },
    { apiBootId: 'api-y', pid: 2002, action: 'skip_identity_mismatch' },
  ]);
});

test('recovery table: releasing re-drains live holder, else free E+1', () => {
  const live = [api({ apiBootId: 'api-a', pid: 1001, buildKey: 'build-a' })];
  const plan = planRecovery(releasing(3), live, {});
  assert.equal(plan.action, 'resume_releasing');
  assert.deepEqual(plan.lease, releasing(3));
  assert.equal(plan.resendDrainWrite, true);
  assert.equal(plan.resendGrantWrite, false);
  assert.equal(plan.targetApiBootId, 'api-a');

  const deadPlan = planRecovery(releasing(3), [api({ apiBootId: 'api-a', pid: 1001, alive: false })], {});
  assert.equal(deadPlan.action, 'start_new_api');
  assert.deepEqual(deadPlan.lease, free(4));
});

test('recovery table: granted resumes live usable holder with A1 resend', () => {
  const live = [api({ apiBootId: 'api-b', pid: 1002, buildKey: 'build-b' })];
  const plan = planRecovery(granted(4, HOLDER_B), live, {
    recordedActiveApi: { apiBootId: 'api-a', pid: 1001, buildKey: 'build-a' },
    attempt: { apiBootId: 'api-b', usable: true },
  });
  assert.equal(plan.action, 'resume_granted');
  assert.deepEqual(plan.lease, granted(4, HOLDER_B));
  assert.equal(plan.targetApiBootId, 'api-b');
  assert.equal(plan.resendGrantWrite, true);
  assert.equal(plan.resendDrainWrite, false);

  // Old active API alive as read-only fallback is preserved during A1.
  const liveWithOld = [
    api({ apiBootId: 'api-a', pid: 1001, buildKey: 'build-a' }),
    api({ apiBootId: 'api-b', pid: 1002, buildKey: 'build-b' }),
  ];
  const plan2 = planRecovery(granted(4, HOLDER_B), liveWithOld, {
    recordedActiveApi: { apiBootId: 'api-a', pid: 1001, buildKey: 'build-a' },
    attempt: { apiBootId: 'api-b', usable: true },
  });
  assert.equal(plan2.action, 'resume_granted');
  assert.deepEqual(plan2.cleanup, [], 'old active API is preserved as read-only fallback');

  // Holder dead / mismatch / unusable attempt -> free G+1 then free branch
  const failedCases: Array<[RecoveryApi | null, { apiBootId?: string; usable?: boolean } | undefined]> = [
    [null, { usable: true }],
    [api({ apiBootId: 'api-b', pid: 1002, alive: false }), { usable: true }],
    [api({ apiBootId: 'api-b', pid: 1002, identityMatches: false }), { usable: true }],
    [api({ apiBootId: 'api-b', pid: 1002, responsive: false }), { usable: true }],
    [api({ apiBootId: 'api-b', pid: 1002 }), { apiBootId: 'api-b', usable: false }],
  ];
  for (const [holderApi, attempt] of failedCases) {
    const failed = planRecovery(granted(4, HOLDER_B), holderApi ? [holderApi] : [], {
      recordedActiveApi: { apiBootId: 'api-b', pid: 1002, buildKey: 'build-b' },
      attempt,
    });
    assert.equal(failed.action, 'start_new_api');
    assert.deepEqual(failed.lease, free(5), 'failed grant advances to free G+1');
  }
});

test('recovery table: free re-grants live recorded active API or spawns new', () => {
  const live = [api({ apiBootId: 'api-a', pid: 1001, buildKey: 'build-a', role: 'active' })];
  const plan = planRecovery(free(5), live, {
    recordedActiveApi: { apiBootId: 'api-a', pid: 1001, buildKey: 'build-a' },
  });
  assert.equal(plan.action, 'regrant_active');
  assert.deepEqual(plan.lease, free(5));
  assert.equal(plan.targetApiBootId, 'api-a');
  assert.equal(plan.resendGrantWrite, false);

  // Alive but trial/draining or missing recorded active -> spawn new
  for (const role of ['trial', 'draining'] as const) {
    const plan2 = planRecovery(free(5), [api({ apiBootId: 'api-a', pid: 1001, role })], {
      recordedActiveApi: { apiBootId: 'api-a', pid: 1001 },
    });
    assert.equal(plan2.action, 'start_new_api');
    assert.deepEqual(plan2.lease, free(5));
  }
  const plan3 = planRecovery(free(5), [api({ apiBootId: 'api-t', pid: 1003, role: 'trial' })], {});
  assert.equal(plan3.action, 'start_new_api');
  // trial API is cleaned (terminate if identity matches)
  assert.deepEqual(plan3.cleanup, [{ apiBootId: 'api-t', pid: 1003, action: 'terminate' }]);

  // Missing recorded lease behaves like initial free(0)
  const plan4 = planRecovery(null, [], {});
  assert.equal(plan4.action, 'start_new_api');
  assert.deepEqual(plan4.lease, free(0));

  // unusable activeRelease changes releaseSource but not the lease epoch
  const plan5 = planRecovery(free(5), [], { activeReleaseUsable: false });
  assert.equal(plan5.releaseSource, 'anchor');
  assert.deepEqual(plan5.lease, free(5));
});

test('S-e classification covers trial, draining, holder and free active API', () => {
  assert.equal(
    classifySupervisorLost({ lease: null, apiBootId: 'api-t', role: 'trial', draining: false }),
    'retry_exit',
  );
  assert.equal(
    classifySupervisorLost({
      lease: releasing(3),
      apiBootId: 'api-old',
      role: 'active',
      draining: true,
    }),
    'retry_exit',
  );
  assert.equal(
    classifySupervisorLost({
      lease: held(3, HOLDER_B),
      apiBootId: 'api-old',
      role: 'active',
      draining: true,
    }),
    'retry_exit',
  );
  for (const state of [held(3), releasing(3), granted(3)]) {
    assert.equal(
      classifySupervisorLost({ lease: state, apiBootId: 'api-a', role: 'active', draining: false }),
      'wait_bounded',
    );
  }
  assert.equal(
    classifySupervisorLost({ lease: granted(3), apiBootId: 'api-a', role: 'active', draining: true }),
    'wait_bounded',
    'granted holder waits to finish reload/activate rather than self-downgrading',
  );
  assert.equal(
    classifySupervisorLost({ lease: free(4), apiBootId: 'api-free', role: 'active', draining: false }),
    'wait_bounded',
  );
  assert.equal(
    classifySupervisorLost({ lease: free(4), apiBootId: 'api-free', role: 'active', draining: true }),
    'retry_exit',
  );
  assert.equal(
    classifySupervisorLost({ lease: null, apiBootId: 'api-x', role: 'active', draining: false }),
    'retry_exit',
  );
});
