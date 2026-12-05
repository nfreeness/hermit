import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPlanApprovalOptions,
  normalizeStartMode,
  planResumeMode,
  resolveSessionMode,
  startBypassAvailable,
} from './mode-policy.js';

const open = { autoDisabled: false, bypassDisabled: false };
const autoOff = { autoDisabled: true, bypassDisabled: false };
const bypassOff = { autoDisabled: false, bypassDisabled: true };

test('the live mode wins over a stale file and the client request', () => {
  // A mode change was accepted but its write has not landed. The next send
  // must not relaunch under the plan mode still stored on disk.
  const resolved = resolveSessionMode({
    stored: { permissionMode: 'plan', planBaseMode: 'default', bypassAvailable: false },
    known: 'acceptEdits',
    observed: { mode: 'plan', planBaseMode: 'default' },
    requested: 'default',
    availability: open,
  });
  assert.deepEqual(resolved, { mode: 'acceptEdits', base: null, bypassAvailable: false });
});

test('a plan request after leaving plan uses the live mode as its base', () => {
  const resolved = resolveSessionMode({
    stored: { permissionMode: 'plan', planBaseMode: 'default', bypassAvailable: false },
    known: 'acceptEdits',
    requested: 'plan',
    availability: open,
  });
  assert.deepEqual(resolved, { mode: 'plan', base: 'acceptEdits', bypassAvailable: false });
});

test('a stored mode wins over the transcript and the client request', () => {
  const resolved = resolveSessionMode({
    stored: { permissionMode: 'acceptEdits', planBaseMode: null, bypassAvailable: false },
    observed: { mode: 'bypassPermissions' },
    requested: 'default',
    availability: open,
  });
  assert.deepEqual(resolved, { mode: 'acceptEdits', base: null, bypassAvailable: false });
});

test('a plan request is honored before its set_session_mode write lands', () => {
  const resolved = resolveSessionMode({
    stored: { permissionMode: 'auto', planBaseMode: null, bypassAvailable: false },
    requested: 'plan',
    requestedBase: 'bypassPermissions',
    availability: open,
  });
  assert.deepEqual(resolved, { mode: 'plan', base: 'auto', bypassAvailable: false });
});

test('a stored plan keeps its base across a restart', () => {
  const resolved = resolveSessionMode({
    stored: { permissionMode: 'plan', planBaseMode: 'acceptEdits', bypassAvailable: true },
    observed: { mode: 'plan', planBaseMode: 'default' },
    requested: 'plan',
    availability: open,
  });
  assert.deepEqual(resolved, { mode: 'plan', base: 'acceptEdits', bypassAvailable: true });
});

test('a transcript-only plan uses the base observed beside plan', () => {
  const resolved = resolveSessionMode({
    observed: { mode: 'plan', planBaseMode: 'acceptEdits' },
    requested: 'plan',
    requestedBase: 'default',
    availability: open,
  });
  assert.deepEqual(resolved, { mode: 'plan', base: 'acceptEdits', bypassAvailable: false });
});

test('a stored mode the runtime dropped is treated as absent', () => {
  // An upgraded session can still carry `auto` after its backend stopped
  // offering it. The client's current choice must win, and the corrected value
  // is what the manager persists.
  const resolved = resolveSessionMode({
    stored: { permissionMode: 'auto', planBaseMode: null, bypassAvailable: false },
    requested: 'acceptEdits',
    availability: open,
    supportedModes: ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk'],
  });
  assert.deepEqual(resolved, { mode: 'acceptEdits', base: null, bypassAvailable: false });
});

test('an unsupported observed mode is ignored too', () => {
  const resolved = resolveSessionMode({
    observed: { mode: 'auto', planBaseMode: 'auto' },
    requested: 'default',
    availability: open,
    supportedModes: ['default', 'acceptEdits'],
  });
  assert.equal(resolved.mode, 'default');
});

test('start normalization uses the launch table, not the plan-exit table', () => {
  assert.equal(normalizeStartMode('bypassPermissions', bypassOff), 'auto');
  assert.equal(normalizeStartMode('bypassPermissions', { autoDisabled: true, bypassDisabled: true }), 'default');
  assert.equal(normalizeStartMode('auto', autoOff), 'default');
  assert.equal(normalizeStartMode('acceptEdits', autoOff), 'acceptEdits');
});

test('leaving plan prefers bypass, then auto, then acceptEdits', () => {
  assert.equal(planResumeMode(true, open), 'bypassPermissions');
  assert.equal(planResumeMode(false, open), 'auto');
  assert.equal(planResumeMode(false, autoOff), 'acceptEdits');
  assert.equal(planResumeMode(true, bypassOff), 'auto');
});

test('a plan base of bypass keeps the bypass fact for a draft', () => {
  assert.equal(startBypassAvailable('plan', 'bypassPermissions'), true);
  assert.equal(startBypassAvailable('plan', 'auto'), false);
  assert.equal(startBypassAvailable('bypassPermissions', null), true);
});

test('an empty plan only offers the default target', () => {
  assert.deepEqual(buildPlanApprovalOptions(true, true, open), [{ id: 'primary', targetMode: 'default' }]);
});

test('a normal plan offers the CLI primary target and manual approval', () => {
  assert.deepEqual(buildPlanApprovalOptions(false, true, open), [
    { id: 'primary', targetMode: 'bypassPermissions' },
    { id: 'secondary', targetMode: 'default' },
  ]);
  assert.deepEqual(buildPlanApprovalOptions(false, false, autoOff), [
    { id: 'primary', targetMode: 'acceptEdits' },
    { id: 'secondary', targetMode: 'default' },
  ]);
});
