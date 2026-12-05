import assert from 'node:assert/strict';
import test from 'node:test';
import { policyForMode } from './policy.js';

test('default asks before leaving the workspace sandbox', () => {
  const policy = policyForMode('default');
  assert.equal(policy.approvalPolicy, 'on-request');
  assert.equal(policy.sandbox, 'workspace-write');
  assert.deepEqual(policy.sandboxPolicy, { type: 'workspaceWrite' });
  assert.equal(policy.autoDecline, false);
});

test('acceptEdits stops the prompts but keeps the workspace sandbox', () => {
  const policy = policyForMode('acceptEdits');
  assert.equal(policy.approvalPolicy, 'never');
  assert.equal(policy.sandbox, 'workspace-write');
});

test('bypassPermissions has no prompts and no sandbox', () => {
  const policy = policyForMode('bypassPermissions');
  assert.equal(policy.approvalPolicy, 'never');
  assert.equal(policy.sandbox, 'danger-full-access');
  assert.deepEqual(policy.sandboxPolicy, { type: 'dangerFullAccess' });
});

test('plan uses the collaboration mode and a read-only sandbox', () => {
  const policy = policyForMode('plan');
  assert.equal(policy.plan, true);
  assert.equal(policy.approvalPolicy, 'on-request');
  assert.equal(policy.sandbox, 'read-only');
  assert.deepEqual(policy.sandboxPolicy, { type: 'readOnly' });
});

test('every other mode states the default collaboration mode', () => {
  for (const mode of ['default', 'acceptEdits', 'bypassPermissions', 'dontAsk', 'auto'] as const) {
    assert.equal(policyForMode(mode).plan, false);
  }
});

test("dontAsk declines the runtime's request instead of showing a card", () => {
  const policy = policyForMode('dontAsk');
  assert.equal(policy.approvalPolicy, 'on-request');
  assert.equal(policy.autoDecline, true);
});
