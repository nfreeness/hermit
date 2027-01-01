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
  __flushStateQueueForTests,
  __resetAppStateForTests,
  __syncExternalStateForTests,
  appStateStats,
  clearSessionOrigin,
  clearUnreadForSessions,
  clearUnreadIfMatches,
  clearWaitingAckForSessions,
  deleteSessionState,
  getSessionState,
  getStateVersion,
  recordSessionOrigin,
  sessionStatesSnapshot,
  setArchived,
  setSessionAppliedEffort,
  setSessionAppliedFastMode,
  setSessionAppliedUltracode,
  setSessionEffort,
  setSessionFastMode,
  setSessionModeState,
  setSessionModel,
  setSessionProjectPath,
  setSessionUltracode,
  setPinned,
  setUnread,
  setWaitingAck,
} = await import('./app-state.js');
const { STATE_FILE } = await import('../config.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

test('concurrent mutations in one batch share a single disk write', async () => {
  const before = appStateStats();
  const versionBefore = getStateVersion();
  await Promise.all([
    setPinned('batch-a', true),
    setUnread('batch-b', true),
    setArchived('batch-c', true),
    setSessionModel('batch-d', 'm1'),
  ]);
  await __flushStateQueueForTests();
  const after = appStateStats();
  assert.equal(after.mutations - before.mutations, 4);
  assert.equal(after.batches - before.batches, 1);
  assert.equal(after.writes - before.writes, 1);
  assert.equal(getStateVersion(), versionBefore + 1);
  assert.ok(getSessionState('batch-a').pinnedAt);
  assert.ok(getSessionState('batch-b').unreadAt);
  assert.ok(getSessionState('batch-c').archivedAt);
  const onDisk = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as {
    sessions: Record<string, Record<string, unknown>>;
  };
  assert.equal(onDisk.sessions['batch-d']?.model, 'm1');
});

test('setSessionProjectPath follows an explicit move only for existing origin records', async () => {
  await recordSessionOrigin('relocate-state', {
    backend: 'claude-code',
    projectPath: '/repo/a',
    titleSeed: 'hello',
    startedAt: '2026-01-01T00:00:00.000Z',
    runId: 'run-relocate',
  });
  const moved = await setSessionProjectPath('relocate-state', '/repo/b');
  assert.equal(moved.projectPath, '/repo/b');
  assert.equal(getSessionState('relocate-state').projectPath, '/repo/b');
  // A session without an origin path is not invented by this helper.
  await setSessionProjectPath('not-an-origin', '/repo/c');
  assert.equal(getSessionState('not-an-origin').projectPath, undefined);
});

test('reads use the committed store and the origin snapshot stays indexed', async () => {
  await recordSessionOrigin('origin-read', {
    backend: 'claude-code',
    projectPath: '/tmp/project',
    titleSeed: 'hello',
    startedAt: '2026-01-01T00:00:00.000Z',
    runId: 'run-test',
  });
  const snapshot = sessionStatesSnapshot();
  assert.equal(snapshot.originIds.has('origin-read'), true);
  assert.equal(snapshot.states['origin-read']?.origin, 'run');
  // A read does not rewrite the file or bump the version.
  const version = getStateVersion();
  assert.equal(getSessionState('origin-read').origin, 'run');
  assert.equal(getStateVersion(), version);
});

test('a conditional write dropped inside the lock does not touch the file', async () => {
  await setSessionModeState('cond-1', {
    permissionMode: 'acceptEdits',
    planBaseMode: null,
    bypassAvailable: false,
  });
  const version = getStateVersion();
  const before = appStateStats().writes;
  const result = await setSessionModeState(
    'cond-1',
    { permissionMode: 'bypassPermissions', planBaseMode: null, bypassAvailable: true },
    () => false,
  );
  assert.equal(result.permissionMode, 'acceptEdits');
  assert.equal(getSessionState('cond-1').permissionMode, 'acceptEdits');
  assert.equal(getStateVersion(), version);
  assert.equal(appStateStats().writes, before);
});

test('external changes are adopted through the serial queue and echoes are ignored', async () => {
  await __flushStateQueueForTests();
  const version = getStateVersion();
  const disk = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as {
    sessions: Record<string, Record<string, unknown>>;
  };
  disk.sessions['external-1'] = { unreadAt: '2026-02-02T00:00:00.000Z' };
  fs.writeFileSync(STATE_FILE, JSON.stringify(disk, null, 2) + '\n');

  const before = appStateStats();
  await __syncExternalStateForTests();
  const after = appStateStats();
  assert.equal(after.externalSyncs - before.externalSyncs, 1);
  assert.equal(getSessionState('external-1').unreadAt, '2026-02-02T00:00:00.000Z');
  assert.equal(getStateVersion(), version + 1);

  // Re-reading the same content is our own echo / a duplicate event.
  const echoesBefore = appStateStats().echoesIgnored;
  await __syncExternalStateForTests();
  assert.equal(appStateStats().echoesIgnored, echoesBefore + 1);
  assert.equal(getStateVersion(), version + 1);

  // A local write's own watcher event is ignored too.
  await setUnread('local-after-external', true);
  const echoesAfterWrite = appStateStats().echoesIgnored;
  await __syncExternalStateForTests();
  assert.ok(appStateStats().echoesIgnored > echoesAfterWrite);
});

test('a corrupt or partial external file keeps the committed store', async () => {
  await setUnread('keep-me', true);
  const version = getStateVersion();
  const good = fs.readFileSync(STATE_FILE, 'utf8');
  fs.writeFileSync(STATE_FILE, '{"sessions":{"keep-me":{"unreadAt":');
  await __syncExternalStateForTests();
  assert.ok(getSessionState('keep-me').unreadAt);
  assert.equal(getStateVersion(), version);

  // A stale/partial event followed by a complete external write adopts the latter.
  const disk = JSON.parse(good) as { sessions: Record<string, Record<string, unknown>> };
  disk.sessions['recovered'] = { pinnedAt: '2026-03-03T00:00:00.000Z' };
  fs.writeFileSync(STATE_FILE, JSON.stringify(disk, null, 2) + '\n');
  await __syncExternalStateForTests();
  assert.ok(getSessionState('recovered').pinnedAt);
});

test('a failed atomic write rolls back the batch and keeps the store', async () => {
  await setUnread('rollback-1', true);
  await __flushStateQueueForTests();
  const version = getStateVersion();
  const before = fs.readFileSync(STATE_FILE, 'utf8');
  // Replace the target with a directory so rename(temp, STATE_FILE) fails.
  fs.rmSync(STATE_FILE);
  fs.mkdirSync(STATE_FILE);
  try {
    await assert.rejects(setUnread('rollback-2', true));
    await assert.rejects(setUnread('rollback-1', false));
    assert.equal(getStateVersion(), version);
    assert.ok(getSessionState('rollback-1').unreadAt);
    assert.equal(getSessionState('rollback-2').unreadAt, undefined);
    assert.equal(fs.existsSync(`${STATE_FILE}.lock`), false);
    const leftovers = fs.readdirSync(stateDir).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmdirSync(STATE_FILE);
    fs.writeFileSync(STATE_FILE, before);
    await __syncExternalStateForTests();
  }
});

test('a leftover temp file from a crash is ignored and the next write is valid', async () => {
  fs.writeFileSync(`${STATE_FILE}.123.456.deadbeef.tmp`, '{"sessions":');
  await __flushStateQueueForTests();
  assert.ok(getSessionState('rollback-1').unreadAt);
  await setPinned('after-crash', true);
  const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as {
    sessions: Record<string, Record<string, unknown>>;
  };
  assert.ok(parsed.sessions['after-crash']?.pinnedAt);
  fs.rmSync(`${STATE_FILE}.123.456.deadbeef.tmp`, { force: true });
});

test('a corrupt state file at startup falls back to empty and heals on the next write', async () => {
  fs.writeFileSync(STATE_FILE, '{"sessions":');
  __resetAppStateForTests();
  assert.deepEqual(getSessionState('anything'), {});
  await setUnread('healed', true);
  const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as {
    sessions: Record<string, Record<string, unknown>>;
  };
  assert.ok(parsed.sessions['healed']?.unreadAt);
});

test('two processes writing concurrently keep each other’s mutations', async () => {
  const { spawn } = await import('node:child_process');
  const moduleUrl = new URL('./app-state.ts', import.meta.url).href;
  const scriptPath = path.join(stateDir, 'writer.mts');
  fs.writeFileSync(
    scriptPath,
    `const { setUnread, setPinned, __flushStateQueueForTests } = await import(${JSON.stringify(moduleUrl)});\n` +
      `const tag = process.argv[2];\n` +
      `await Promise.all(Array.from({ length: 8 }, (_, i) => i % 2 ? setUnread(\`\${tag}-\${i}\`, true) : setPinned(\`\${tag}-\${i}\`, true)));\n` +
      `await __flushStateQueueForTests();\n`,
  );
  const runWriter = (tag: string) =>
    new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', scriptPath, tag], {
        cwd: path.resolve(import.meta.dirname, '../..'),
        env: { ...process.env, HERMIT_STATE_DIR: stateDir },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on('close', (code) => resolve({ code, stderr }));
    });
  const [a, b] = await Promise.all([runWriter('procA'), runWriter('procB')]);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  await __syncExternalStateForTests();
  for (const tag of ['procA', 'procB']) {
    for (let i = 0; i < 8; i += 1) {
      const entry = getSessionState(`${tag}-${i}`);
      assert.ok(i % 2 ? entry.unreadAt : entry.pinnedAt, `${tag}-${i} missing`);
    }
  }
  assert.ok(getSessionState('healed').unreadAt);
});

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
    runId: 'run-test',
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
    runId: 'run-test',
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
    runId: 'run-test',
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
    runId: 'run-test',
  });
  assert.equal(getSessionState('s-origin-fresh').titleSeed, '修一下 标题');

  await recordSessionOrigin('s-origin-fresh', {
    backend: 'claude-code',
    projectPath: '/repo',
    titleSeed: '新的提示词',
    startedAt: '2026-02-02T00:00:00.000Z',
    replaceTitle: true,
    runId: 'run-test',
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
    runId: 'run-test',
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
    runId: 'run-test',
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

test('preferred and applied fast mode and Ultracode persist independently', async () => {
  await setSessionFastMode('s12b', true);
  await setSessionUltracode('s12b', false);
  assert.equal(getSessionState('s12b').preferredFastMode, true);
  assert.equal(getSessionState('s12b').preferredUltracode, false);
  assert.equal('fastMode' in getSessionState('s12b'), false);
  assert.equal('ultracode' in getSessionState('s12b'), false);

  await setSessionAppliedFastMode('s12b', false);
  await setSessionAppliedUltracode('s12b', true);
  assert.equal(getSessionState('s12b').preferredFastMode, true);
  assert.equal(getSessionState('s12b').fastMode, false);
  assert.equal(getSessionState('s12b').preferredUltracode, false);
  assert.equal(getSessionState('s12b').ultracode, true);

  // null means the user cleared the override; the default runtime value applies.
  await setSessionFastMode('s12b', null);
  await setSessionUltracode('s12b', null);
  assert.equal(getSessionState('s12b').preferredFastMode, null);
  assert.equal(getSessionState('s12b').preferredUltracode, null);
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

test('a committed batch serializes the state document once and writes asynchronously', async () => {
  const original = JSON.stringify;
  let stateSerializations = 0;
  JSON.stringify = function patchedStringify(value: unknown, ...rest: unknown[]) {
    if (value && typeof value === 'object' && Object.keys(value).length === 1 && 'sessions' in value) {
      stateSerializations += 1;
    }
    return (original as (...args: unknown[]) => string).call(JSON, value, ...rest);
  } as typeof JSON.stringify;
  try {
    await setUnread('single-serif', true);
    await __flushStateQueueForTests();
  } finally {
    JSON.stringify = original;
  }
  assert.equal(stateSerializations, 1);
  const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as {
    sessions: Record<string, Record<string, unknown>>;
  };
  assert.ok(parsed.sessions['single-serif']?.unreadAt);
});

test('same-value writes are no-ops and do not bump the version or write', async () => {
  await setUnread('noop-a', true);
  await setSessionModel('noop-b', 'm');
  await setSessionModel('noop-c', 'm');
  await setSessionEffort('noop-b', 'high');
  const before = appStateStats();
  const version = getStateVersion();
  await setPinned('noop-a', false);
  await setArchived('noop-a', false);
  await setWaitingAck('noop-a', null);
  await setUnread('noop-c', false);
  await setSessionModel('noop-b', 'm');
  await setSessionEffort('noop-b', 'high');
  await setWaitingAck('noop-b', 'episode-1');
  const afterFirst = appStateStats();
  const versionAfterFirst = getStateVersion();
  assert.equal(afterFirst.writes - before.writes, 1, 'only the first real wait-ack write hit disk');
  assert.equal(versionAfterFirst, version + 1);
  assert.equal(afterFirst.mutations - before.mutations, 7);

  await setWaitingAck('noop-b', 'episode-1');
  await __flushStateQueueForTests();
  const final = appStateStats();
  assert.equal(final.writes, afterFirst.writes, 'repeating the same acknowledgement stays a no-op');
  assert.equal(getStateVersion(), versionAfterFirst);
});

test('an origin record persists the adopting run id, keeps the first write, replaces on fresh and clears with origin', async () => {
  await recordSessionOrigin('s-origin-run', {
    backend: 'claude-code',
    projectPath: '/repo',
    titleSeed: '第一条',
    startedAt: '2026-01-02T00:00:00.000Z',
    runId: 'run-first',
  } as never);
  assert.equal(getSessionState('s-origin-run').originRunId, 'run-first');
  const onDisk = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as {
    sessions: Record<string, Record<string, unknown>>;
  };
  assert.equal(onDisk.sessions['s-origin-run']?.originRunId, 'run-first');

  await recordSessionOrigin('s-origin-run', {
    backend: 'claude-code',
    projectPath: '/repo',
    titleSeed: '第二条',
    startedAt: '2026-01-03T00:00:00.000Z',
    runId: 'run-second',
  } as never);
  assert.equal(getSessionState('s-origin-run').originRunId, 'run-first');

  await recordSessionOrigin('s-origin-run', {
    backend: 'claude-code',
    projectPath: '/repo',
    titleSeed: '新的',
    startedAt: '2026-02-03T00:00:00.000Z',
    runId: 'run-second',
    replaceTitle: true,
  } as never);
  assert.equal(getSessionState('s-origin-run').originRunId, 'run-second');

  assert.equal(await clearSessionOrigin('s-origin-run'), true);
  assert.equal(getSessionState('s-origin-run').originRunId, undefined);
  await deleteSessionState('s-origin-run');
});
