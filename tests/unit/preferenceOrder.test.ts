import assert from 'node:assert/strict';
import test from 'node:test';
import type { Preferences } from '@hermit/protocol';
import {
  failurePreferenceAction,
  preferenceRevision,
  settlePreferenceAction,
  shouldAcceptPreference,
  shouldDeferForPending,
  shouldReplaceDeferred,
} from '../../web/src/state/preferenceOrder.ts';

function prefs(revision: number, epoch = 'e1', extra: Partial<Preferences> = {}): Preferences {
  return { preferencesRevision: revision, preferencesEpoch: epoch, ...extra };
}

test('command response before its broadcast applies once and the echo is skipped', () => {
  const snapshot = prefs(5);
  assert.equal(shouldAcceptPreference('command', preferenceRevision(snapshot), undefined, -1), true);
  assert.equal(shouldAcceptPreference('external', preferenceRevision(snapshot), 'e1', 5), false);
  assert.equal(shouldAcceptPreference('refresh', preferenceRevision(snapshot), 'e1', 5), false);
});

test('broadcast before its command response is accepted once; same-revision command is allowed but not duplicated', () => {
  const snapshot = prefs(5);
  assert.equal(shouldAcceptPreference('external', preferenceRevision(snapshot), undefined, -1), true);
  // The command echo at the same revision is accepted (the caller skips the
  // render when account fields already match) so neither arrival order loses data.
  assert.equal(shouldAcceptPreference('command', preferenceRevision(snapshot), 'e1', 5), true);
  assert.equal(shouldAcceptPreference('command', preferenceRevision(prefs(4)), 'e1', 5), false);
});

test('a failure refetch applies at the same revision to roll back an optimistic edit', () => {
  const snapshot = prefs(5);
  assert.equal(shouldAcceptPreference('failure', preferenceRevision(snapshot), 'e1', 5), true);
  assert.equal(shouldAcceptPreference('failure', preferenceRevision(prefs(4)), 'e1', 5), false);
  assert.equal(shouldDeferForPending('failure', 1), false);
});

test('a new epoch resets the revision guard', () => {
  assert.equal(shouldAcceptPreference('external', preferenceRevision(prefs(1, 'e2')), 'e1', 50), true);
});

test('legacy snapshots without a revision are not deduplicated', () => {
  const legacy: Preferences = { preferencesEpoch: 'e1' };
  assert.equal(preferenceRevision(legacy).revision, -1);
  assert.equal(shouldAcceptPreference('external', preferenceRevision(legacy), 'e1', 10), true);
  assert.equal(shouldAcceptPreference('external', preferenceRevision(legacy), 'e1', -1), true);
  assert.equal(shouldAcceptPreference('command', preferenceRevision(legacy), 'e1', 10), true);
});

test('non-command snapshots defer only while a write is pending', () => {
  assert.equal(shouldDeferForPending('external', 1), true);
  assert.equal(shouldDeferForPending('hello', 1), true);
  assert.equal(shouldDeferForPending('command', 1), false);
  assert.equal(shouldDeferForPending('refresh', 0), false);
});

test('deferred snapshots keep the newest epoch/revision', () => {
  const older = prefs(4);
  const newer = prefs(6);
  assert.equal(shouldReplaceDeferred(null, older), true);
  assert.equal(shouldReplaceDeferred(older, prefs(3)), false);
  assert.equal(shouldReplaceDeferred(older, newer), true);
  assert.equal(shouldReplaceDeferred(older, prefs(4)), true);
  assert.equal(shouldReplaceDeferred(older, prefs(1, 'e2')), true);
});

test('settling an older optimistic ticket defers instead of overwriting a newer optimistic write', () => {
  assert.equal(settlePreferenceAction(true, 1, 2, true), 'defer');
  assert.equal(settlePreferenceAction(true, 2, 2, true), 'apply');
  assert.equal(settlePreferenceAction(false, 1, 2, true), 'defer');
  assert.equal(settlePreferenceAction(false, 1, 2, false), 'apply');
});

test('a failed write applies its fresh snapshot only when no newer optimistic write is in flight', () => {
  assert.equal(failurePreferenceAction(2, 2, false), 'apply');
  assert.equal(failurePreferenceAction(2, 2, true), 'defer');
  assert.equal(failurePreferenceAction(1, 2, false), 'defer');
});
