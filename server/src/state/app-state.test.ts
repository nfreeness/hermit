import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// app-state binds STATE_FILE at import time; keep the developer's real
// ~/.hermit-ai state out of the test.
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-app-state-test-'));
process.env.HERMIT_STATE_DIR = stateDir;

const {
  clearSessionOrigin,
  clearUnreadForSessions,
  clearUnreadIfMatches,
  clearWaitingAckForSessions,
  deleteSessionState,
  getSessionState,
  recordSessionOrigin,
  setArchived,
  setSessionAppliedEffort,
  setSessionEffort,
  setSessionModeState,
  setUnread,
  setWaitingAck,
} = await import('./app-state.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

test('an unread mark is set and cleared', async () => {
  await setUnread('s1', true);
  assert.ok(getSessionState('s1').unreadAt);
  await setUnread('s1', false);
  assert.equal(getSessionState('s1').unreadAt, undefined);
});

test('archiving clears the mark; restoring does not bring it back', async () => {
  await setUnread('s2', true);
  await setArchived('s2', true);
  assert.equal(getSessionState('s2').unreadAt, undefined);
  assert.ok(getSessionState('s2').archivedAt);
  await setArchived('s2', false);
  assert.equal(getSessionState('s2').unreadAt, undefined);
});

test('a conditional clear leaves a newer mark alone', async () => {
  await setUnread('s7', true);
  assert.equal(await clearUnreadIfMatches('s7', '2000-01-01T00:00:00.000Z'), false);
  const at = getSessionState('s7').unreadAt;
  assert.ok(at);
  assert.equal(await clearUnreadIfMatches('s7', at), true);
  assert.equal(getSessionState('s7').unreadAt, undefined);
  // The same acknowledgement must not clear a mark that arrived afterwards.
  assert.equal(await clearUnreadIfMatches('s7', at), false);
});

test('clearing many marks leaves the others alone', async () => {
  await setUnread('s3', true);
  await setUnread('s4', true);
  await setUnread('s5', true);
  await clearUnreadForSessions(['s3', 's4', 'missing']);
  assert.equal(getSessionState('s3').unreadAt, undefined);
  assert.equal(getSessionState('s4').unreadAt, undefined);
  assert.ok(getSessionState('s5').unreadAt);
});

test('deleting a session removes its state', async () => {
  await setUnread('s6', true);
  await deleteSessionState('s6');
  assert.deepEqual(getSessionState('s6'), {});
});

test('a session origin record keeps its first start time and can fill its title later', async () => {
  await recordSessionOrigin('s-origin', {
    backend: 'codex',
    projectPath: '/repo',
    titleSeed: '',
    startedAt: '2026-01-02T00:00:00.000Z',
  });
  const first = getSessionState('s-origin');
  assert.equal(first.origin, 'run');
  assert.equal(first.backend, 'codex');
  assert.equal(first.projectPath, '/repo');
  assert.equal(first.createdAt, '2026-01-02T00:00:00.000Z');
  assert.equal(first.titleSeed, '');

  await recordSessionOrigin('s-origin', {
    backend: 'codex',
    projectPath: '/repo',
    titleSeed: '第一条消息',
    startedAt: '2026-01-03T00:00:00.000Z',
  });
  const second = getSessionState('s-origin');
  assert.equal(second.titleSeed, '第一条消息');
  assert.equal(second.createdAt, '2026-01-02T00:00:00.000Z');

  // A non-empty seed is not overwritten by a later adoption.
  await recordSessionOrigin('s-origin', {
    backend: 'codex',
    projectPath: '/repo',
    titleSeed: '后面的消息',
    startedAt: '2026-01-04T00:00:00.000Z',
  });
  assert.equal(getSessionState('s-origin').titleSeed, '第一条消息');

  await deleteSessionState('s-origin');
  assert.deepEqual(getSessionState('s-origin'), {});
});

test('an origin record stores the cleaned one-line title and can replace it on a fresh start', async () => {
  await recordSessionOrigin('s-origin-fresh', {
    backend: 'claude-code',
    projectPath: '/repo',
    titleSeed: '  修一下 <tag>标题</tag>  ',
    startedAt: '2026-01-02T00:00:00.000Z',
  });
  assert.equal(getSessionState('s-origin-fresh').titleSeed, '修一下 标题');

  await recordSessionOrigin('s-origin-fresh', {
    backend: 'claude-code',
    projectPath: '/repo',
    titleSeed: '新的提示词',
    startedAt: '2026-02-02T00:00:00.000Z',
    replaceTitle: true,
  });
  const replaced = getSessionState('s-origin-fresh');
  assert.equal(replaced.titleSeed, '新的提示词');
  assert.equal(replaced.createdAt, '2026-02-02T00:00:00.000Z');
  await deleteSessionState('s-origin-fresh');
});

test('clearing an origin drops only the origin fields and keeps other session state', async () => {
  await setUnread('s-origin-keep', true);
  await recordSessionOrigin('s-origin-keep', {
    backend: 'claude-code',
    projectPath: '/repo',
    titleSeed: '标题',
    startedAt: '2026-01-02T00:00:00.000Z',
  });
  assert.equal(await clearSessionOrigin('s-origin-keep'), true);
  const kept = getSessionState('s-origin-keep');
  assert.ok(kept.unreadAt);
  assert.equal(kept.origin, undefined);
  assert.equal(kept.projectPath, undefined);
  assert.equal(kept.titleSeed, undefined);
  assert.equal(kept.createdAt, undefined);

  await recordSessionOrigin('s-origin-only', {
    backend: 'codex',
    projectPath: '/repo',
    titleSeed: '标题',
    startedAt: '2026-01-02T00:00:00.000Z',
  });
  assert.equal(await clearSessionOrigin('s-origin-only'), true);
  const cleared = getSessionState('s-origin-only');
  assert.equal(cleared.origin, undefined);
  assert.equal(cleared.backend, 'codex');
  assert.equal(await clearSessionOrigin('s-origin-only'), false);
  await deleteSessionState('s-origin-keep');
  await deleteSessionState('s-origin-only');
});

test('a waiting acknowledgement is stored per episode and can be cleared', async () => {
  await setWaitingAck('s8', '42:1000:permission prompt');
  assert.equal(getSessionState('s8').waitingAck, '42:1000:permission prompt');
  // A new prompt replaces the old acknowledgement.
  await setWaitingAck('s8', '42:2000:input needed');
  assert.equal(getSessionState('s8').waitingAck, '42:2000:input needed');
  await setWaitingAck('s8', null);
  assert.equal(getSessionState('s8').waitingAck, undefined);
});

test('archiving clears a waiting acknowledgement', async () => {
  await setWaitingAck('s9', '42:1000:permission prompt');
  await setArchived('s9', true);
  assert.equal(getSessionState('s9').waitingAck, undefined);
});

test('clearing waiting acknowledgements leaves other state alone', async () => {
  await setUnread('s10', true);
  await setWaitingAck('s10', '42:1000:permission prompt');
  await setWaitingAck('s11', '42:2000:input needed');
  await clearWaitingAckForSessions(['s10', 'missing']);
  assert.equal(getSessionState('s10').waitingAck, undefined);
  assert.ok(getSessionState('s10').unreadAt);
  assert.equal(getSessionState('s11').waitingAck, '42:2000:input needed');
});

test('preferred and applied effort persist independently', async () => {
  await setSessionEffort('s12', 'high');
  assert.equal(getSessionState('s12').preferredEffort, 'high');
  assert.equal('effort' in getSessionState('s12'), false);

  await setSessionAppliedEffort('s12', 'medium');
  assert.equal(getSessionState('s12').preferredEffort, 'high');
  assert.equal(getSessionState('s12').effort, 'medium');

  // null is a value here: "user chose no override" / "CLI applies none", not
  // "unknown".
  await setSessionEffort('s12', null);
  await setSessionAppliedEffort('s12', null);
  assert.equal(getSessionState('s12').preferredEffort, null);
  assert.equal(getSessionState('s12').effort, null);
});

test('the session mode is stored as one atomic record', async () => {
  await setSessionModeState('s13', {
    permissionMode: 'plan',
    planBaseMode: 'acceptEdits',
    bypassAvailable: false,
  });
  assert.deepEqual(
    {
      permissionMode: getSessionState('s13').permissionMode,
      planBaseMode: getSessionState('s13').planBaseMode,
      bypassAvailable: getSessionState('s13').bypassAvailable,
    },
    { permissionMode: 'plan', planBaseMode: 'acceptEdits', bypassAvailable: false },
  );

  await setSessionModeState('s13', {
    permissionMode: 'bypassPermissions',
    planBaseMode: null,
    bypassAvailable: true,
  });
  assert.equal(getSessionState('s13').permissionMode, 'bypassPermissions');
  assert.equal(getSessionState('s13').planBaseMode, null);
  assert.equal(getSessionState('s13').bypassAvailable, true);
});
