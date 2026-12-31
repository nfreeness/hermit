import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHostAdapter, processIdentityOf } from '@hermit/platform';
import { acquireRuntimeOpsLock } from '@hermit/runtime/gc';
import type { ProcessSnapshot } from '../process/tree.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-export-legacy-test-'));
process.env.HERMIT_STATE_DIR = root;
process.env.HERMIT_DATA_DIR = root;

const { exportLegacy } = await import('./export-legacy.js');
const { evaluateLegacyEntryGate, runStartupMigration, stateMigrationFilePath, MigrationError, readMigrationRecord } =
  await import('./migration.js');
const { runCli } = await import('../cli/run.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

let counter = 0;
function tempDir(name: string): string {
  counter += 1;
  return fs.mkdtempSync(path.join(root, `${name}-${counter}-`));
}

function deadLookup() {
  return { isAlive: () => false, groupAlive: () => false, snapshot: async () => new Map() as ProcessSnapshot };
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function migrateIdle(stateDir: string): Promise<string> {
  writeJson(path.join(stateDir, 'queue.json'), { queues: [] });
  writeJson(path.join(stateDir, 'runs.json'), { runs: [] });
  writeJson(path.join(stateDir, 'processes.json'), { processes: [] });
  writeJson(path.join(stateDir, 'task-inventory', 's1.json'), {
    tasks: [],
    updatedAt: '2026-01-01T00:00:00Z',
  });
  const outcome = await runStartupMigration({
    stateDir,
    dataDir: stateDir,
    generation: 1,
    lookup: deadLookup(),
    lockWaitMs: 50,
  });
  assert.equal(outcome.status, 'migrated');
  const record = await readMigrationRecord(stateDir);
  assert.equal(record.kind, 'ok');
  return record.kind === 'ok' ? record.record.stamp : '';
}

function stateOf(stateDir: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(stateMigrationFilePath(stateDir), 'utf8')) as Record<string, unknown>;
}

function genDirOf(stateDir: string): string {
  return path.join(stateDir, 'runner', '1');
}

function injected(code = 'injected_failure'): Error {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function liveProcessFixture(startedAt = '2026-06-01T00:00:00.000Z') {
  const record = {
    id: 'proc-1',
    kind: 'claude',
    pid: 777001,
    pgid: 777001,
    command: 'claude --print',
    startedAt,
  };
  const snapshotMap: ProcessSnapshot = new Map([
    [
      777001,
      {
        pid: 777001,
        ppid: 1,
        groupId: 777001,
        identity: { startToken: 'tok', startedAtMs: Date.parse(startedAt), command: 'claude --print' },
      },
    ],
  ]);
  return {
    record,
    lookup: {
      isAlive: (pid: number) => pid === 777001,
      groupAlive: () => false,
      snapshot: async () => snapshotMap,
    },
  };
}

function criticalOutbox(stateDir: string, generation = 1): void {
  const genDir = path.join(stateDir, 'runner', String(generation));
  const event = {
    v: 1,
    eventId: 'e1',
    generation,
    seq: 1,
    type: 'turn',
    critical: true,
    payload: {},
    createdAt: '2026-01-01T00:00:00Z',
  };
  fs.writeFileSync(path.join(genDir, 'outbox.jsonl'), `${JSON.stringify(event)}\n`);
  writeJson(path.join(genDir, 'outbox.meta.json'), {
    v: 1,
    generation,
    lastSeq: 1,
    compactedThroughSeq: 0,
    updatedAt: '2026-01-01T00:00:00Z',
  });
}

test('export restores current generation files, writes rolled_back and is idempotent', async () => {
  const stateDir = tempDir('export');
  const stamp = await migrateIdle(stateDir);
  const genDir = genDirOf(stateDir);
  const updatedInventory = { tasks: [], updatedAt: '2026-02-02T00:00:00Z' };
  writeJson(path.join(genDir, 'task-inventory', 's1.json'), updatedInventory);

  const events: Array<{ level: string; msg: string; data?: Record<string, unknown> }> = [];
  const result = await exportLegacy({
    stateDir,
    generation: 1,
    lookup: deadLookup(),
    lockWaitMs: 50,
    log: {
      info: (msg, data) => events.push({ level: 'info', msg, data }),
      warn: (msg, data) => events.push({ level: 'warn', msg, data }),
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.result, 'exported');
  assert.equal(result.state, 'rolled_back');
  assert.equal(result.cleanedGeneration, true);
  assert.deepEqual(result.exported, ['queue.json', 'runs.json', 'processes.json', 'task-inventory']);

  assert.equal(stateOf(stateDir).state, 'rolled_back');
  assert.equal(stateOf(stateDir).stamp, stamp);
  assert.equal(fs.existsSync(genDir), false, 'new generation directory is removed');
  assert.equal(fs.existsSync(path.join(stateDir, 'backups', `state-migration-${stamp}`)), true);
  assert.equal(fs.existsSync(path.join(stateDir, 'migrated-legacy', stamp, 'queue.json')), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'queue.json'), 'utf8')), { queues: [] });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'runs.json'), 'utf8')), { runs: [] });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'processes.json'), 'utf8')), { processes: [] });
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(stateDir, 'task-inventory', 's1.json'), 'utf8')),
    updatedInventory,
  );
  assert.deepEqual(
    events.map((event) => event.msg),
    ['state_migration_started', 'state_migration_completed'],
  );
  assert.equal(events[1].data?.state, 'rolled_back');
  assert.equal(events[1].data?.entries, 4);

  const gate = await evaluateLegacyEntryGate(stateDir);
  assert.equal(gate.allowed, true);
  assert.equal(gate.state, 'rolled_back');

  const repeat = await exportLegacy({ stateDir, generation: 1, lookup: deadLookup(), lockWaitMs: 50 });
  assert.equal(repeat.result, 'already_rolled_back');
  assert.equal(repeat.cleanedGeneration, false);
  assert.equal(stateOf(stateDir).state, 'rolled_back');
});

test('export is a no-op for absent or prepared migration state', async () => {
  const absentDir = tempDir('absent');
  const absent = await exportLegacy({ stateDir: absentDir, generation: 1, lookup: deadLookup(), lockWaitMs: 50 });
  assert.equal(absent.result, 'no_export_needed');
  assert.equal(absent.state, 'none');

  const preparedDir = tempDir('prepared');
  writeJson(path.join(preparedDir, 'queue.json'), { queues: [] });
  await assert.rejects(
    runStartupMigration({
      stateDir: preparedDir,
      dataDir: preparedDir,
      generation: 1,
      lookup: deadLookup(),
      lockWaitMs: 50,
      hooks: {
        afterPreparedWritten: () => {
          throw injected();
        },
      },
    }),
  );
  const prepared = await exportLegacy({ stateDir: preparedDir, generation: 1, lookup: deadLookup(), lockWaitMs: 50 });
  assert.equal(prepared.result, 'no_export_needed');
  assert.equal(prepared.state, 'prepared');
  assert.equal(stateOf(preparedDir).state, 'prepared');
});

async function expectBlocked(
  stateDir: string,
  setup: () => void,
  expectedBlocker: string,
  options: {
    lookup?: ReturnType<typeof deadLookup> | ReturnType<typeof liveProcessFixture>['lookup'];
    activeWork?: Record<string, number>;
  } = {},
): Promise<void> {
  setup();
  await assert.rejects(
    exportLegacy({
      stateDir,
      generation: 1,
      lookup: (options.lookup ?? deadLookup()) as ReturnType<typeof deadLookup>,
      lockWaitMs: 50,
      activeWork: options.activeWork,
    }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.equal(error.code, 'export_legacy_failed');
      assert.equal(error.reason, 'active_work');
      const blockers = error.details?.blockers;
      assert.ok(Array.isArray(blockers), `expected blockers list, got ${JSON.stringify(error.details)}`);
      assert.ok(blockers.includes(expectedBlocker), `expected ${expectedBlocker} in ${JSON.stringify(blockers)}`);
      return true;
    },
  );
  assert.equal(stateOf(stateDir).state, 'committed');
  assert.equal(fs.existsSync(genDirOf(stateDir)), true);
  assert.equal(fs.existsSync(path.join(stateDir, 'queue.json')), false, 'blocked export writes no legacy files');
  assert.equal((await evaluateLegacyEntryGate(stateDir)).allowed, false);
}

test('export blocks on active runs, queued messages, spool, live processes and in-memory activity', async () => {
  const runsDir = tempDir('runs');
  await migrateIdle(runsDir);
  await expectBlocked(
    runsDir,
    () =>
      writeJson(path.join(genDirOf(runsDir), 'runs.json'), {
        runs: [{ runId: 'r1', sessionId: 's1', cwd: '/tmp', startedAt: '2026-01-01T00:00:00Z' }],
      }),
    'active_runs',
  );

  const queueDir = tempDir('queue');
  await migrateIdle(queueDir);
  await expectBlocked(
    queueDir,
    () =>
      writeJson(path.join(genDirOf(queueDir), 'queue.json'), {
        queues: [{ sessionId: 's1', runId: null, items: [{ id: 'm1' }], paused: false }],
      }),
    'queued_messages',
  );

  const spoolDir = tempDir('spool');
  await migrateIdle(spoolDir);
  await expectBlocked(
    spoolDir,
    () => {
      fs.mkdirSync(path.join(genDirOf(spoolDir), 'run-spool'), { recursive: true });
      fs.writeFileSync(path.join(genDirOf(spoolDir), 'run-spool', 'run-1.bin'), 'data');
    },
    'run_spool_nonempty',
  );

  const processDir = tempDir('process');
  await migrateIdle(processDir);
  const live = liveProcessFixture();
  await expectBlocked(
    processDir,
    () => writeJson(path.join(genDirOf(processDir), 'processes.json'), { processes: [live.record] }),
    'live_processes',
    { lookup: live.lookup },
  );

  const extraDir = tempDir('extra');
  await migrateIdle(extraDir);
  await expectBlocked(extraDir, () => {}, 'terminals', { activeWork: { terminals: 1 } });
  assert.equal(stateOf(extraDir).state, 'committed');
  await assert.rejects(
    exportLegacy({
      stateDir: extraDir,
      generation: 1,
      lookup: deadLookup(),
      lockWaitMs: 50,
      activeWork: { activeExports: 1 },
    }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.equal(error.reason, 'active_work');
      assert.deepEqual(error.details?.blockers, ['active_exports']);
      return true;
    },
  );
  await assert.rejects(
    exportLegacy({
      stateDir: extraDir,
      generation: 1,
      lookup: deadLookup(),
      lockWaitMs: 50,
      activeWork: { activeResyncs: 2, pendingCards: 1 },
    }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.deepEqual(error.details?.blockers, ['pending_cards', 'active_resyncs']);
      return true;
    },
  );

  const revokeDir = tempDir('revoke');
  await migrateIdle(revokeDir);
  await expectBlocked(
    revokeDir,
    () => writeJson(path.join(revokeDir, 'runtime', 'revoke-pending.json'), { pending: [{ deviceId: 'd1' }] }),
    'revoke_pending',
  );
});

test('export blocks on unacked critical outbox events until they are acked', async () => {
  const stateDir = tempDir('unacked');
  await migrateIdle(stateDir);
  await expectBlocked(stateDir, () => criticalOutbox(stateDir, 1), 'unacked_critical_outbox');
  writeJson(path.join(stateDir, 'runner-outbox-ack.json'), {
    v: 1,
    generations: {
      '1': { appliedSeq: 1, appliedCriticalSeq: 1, recentEventIds: [], updatedAt: '2026-01-01T00:00:01Z' },
    },
  });
  const result = await exportLegacy({ stateDir, generation: 1, lookup: deadLookup(), lockWaitMs: 50 });
  assert.equal(result.result, 'exported');
  assert.equal(stateOf(stateDir).state, 'rolled_back');
});

test('export blocks while a live server owns the state directory', async () => {
  const stateDir = tempDir('server-live');
  await migrateIdle(stateDir);
  const identity = processIdentityOf(process.pid);
  assert.ok(identity, 'test requires process identity');
  writeJson(path.join(stateDir, 'instance.lock'), {
    pid: process.pid,
    bootId: 'boot-test',
    startedAt: new Date().toISOString(),
    processStart: identity.startToken,
  });
  await assert.rejects(
    exportLegacy({ stateDir, generation: 1, lookup: deadLookup(), lockWaitMs: 50 }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.equal(error.reason, 'active_work');
      assert.ok(Array.isArray(error.details?.blockers) && error.details?.blockers.includes('server_running'));
      return true;
    },
  );
  assert.equal(stateOf(stateDir).state, 'committed');
  fs.rmSync(path.join(stateDir, 'instance.lock'));
  const result = await exportLegacy({ stateDir, generation: 1, lookup: deadLookup(), lockWaitMs: 50 });
  assert.equal(result.result, 'exported');
});

test('export failure before the state write keeps committed; retry succeeds', async () => {
  const stateDir = tempDir('fail');
  await migrateIdle(stateDir);
  const events: Array<{ msg: string; data?: Record<string, unknown> }> = [];
  await assert.rejects(
    exportLegacy({
      stateDir,
      generation: 1,
      lookup: deadLookup(),
      lockWaitMs: 50,
      log: {
        info: (msg, data) => events.push({ msg, data }),
        warn: (msg, data) => events.push({ msg, data }),
      },
      hooks: {
        beforeStateWrite: () => {
          throw injected();
        },
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.equal(error.code, 'export_legacy_failed');
      assert.equal(error.reason, 'injected_failure');
      assert.equal(error.state, 'committed');
      return true;
    },
  );
  assert.equal(stateOf(stateDir).state, 'committed');
  assert.equal(fs.existsSync(genDirOf(stateDir)), true);
  assert.equal((await evaluateLegacyEntryGate(stateDir)).allowed, false);
  assert.ok(
    events.some((event) => event.msg === 'state_migration_failed' && event.data?.reason === 'injected_failure'),
  );

  const retry = await exportLegacy({ stateDir, generation: 1, lookup: deadLookup(), lockWaitMs: 50 });
  assert.equal(retry.result, 'exported');
  assert.equal(stateOf(stateDir).state, 'rolled_back');
  assert.equal((await evaluateLegacyEntryGate(stateDir)).allowed, true);
});

test('export honors ops.lock and leaves committed untouched when busy', async () => {
  const stateDir = tempDir('lock');
  await migrateIdle(stateDir);
  const host = createHostAdapter({ home: stateDir, defaultHome: stateDir });
  const held = await acquireRuntimeOpsLock({ home: stateDir }, host, { waitMs: 0 });
  assert.ok(held);
  try {
    await assert.rejects(
      exportLegacy({ stateDir, generation: 1, lookup: deadLookup(), lockWaitMs: 30 }),
      (error: unknown) => {
        assert.ok(error instanceof MigrationError);
        assert.equal(error.reason, 'ops_lock_busy');
        assert.equal(error.state, 'committed');
        return true;
      },
    );
    assert.equal(stateOf(stateDir).state, 'committed');
    assert.equal(fs.existsSync(path.join(stateDir, 'queue.json')), false);
    assert.equal(fs.existsSync(genDirOf(stateDir)), true);
  } finally {
    held.release();
  }
  const result = await exportLegacy({ stateDir, generation: 1, lookup: deadLookup(), lockWaitMs: 50 });
  assert.equal(result.result, 'exported');
});

interface CliRun {
  code: number;
  stdout: string[];
  stderr: string[];
}

async function runExportCli(args: string[], env: NodeJS.ProcessEnv): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    env: { ...process.env, ...env },
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout, stderr };
}

test('B3: export-legacy --state-dir triggers after legacy gate refusal, is idempotent and unlocks the old entry', async () => {
  const stateDir = tempDir('cli');
  await migrateIdle(stateDir);
  const env = { HERMIT_STATE_DIR: stateDir, HERMIT_DESKTOP_HOME: stateDir, HERMIT_DATA_DIR: stateDir };
  const blockedGate = await evaluateLegacyEntryGate(stateDir);
  assert.equal(blockedGate.allowed, false);
  assert.equal(blockedGate.code, 'state_migration_committed');

  const first = await runExportCli(['export-legacy', '--state-dir', stateDir, '--json'], env);
  assert.equal(first.code, 0, `stderr: ${first.stderr.join('\n')}`);
  const payload = JSON.parse(first.stdout.join('\n')) as Record<string, unknown>;
  assert.equal(payload.ok, true);
  assert.equal(payload.command, 'export-legacy');
  assert.equal(payload.result, 'exported');
  assert.equal(payload.state, 'rolled_back');
  assert.deepEqual(payload.exported, ['queue.json', 'runs.json', 'processes.json', 'task-inventory']);
  assert.equal(stateOf(stateDir).state, 'rolled_back');
  assert.equal(fs.existsSync(genDirOf(stateDir)), false);
  assert.equal((await evaluateLegacyEntryGate(stateDir)).allowed, true);

  const second = await runExportCli(['export-legacy', '--state-dir', stateDir, '--json'], env);
  assert.equal(second.code, 0);
  const secondPayload = JSON.parse(second.stdout.join('\n')) as Record<string, unknown>;
  assert.equal(secondPayload.result, 'already_rolled_back');
  assert.equal(secondPayload.state, 'rolled_back');

  const human = await runExportCli(['export-legacy', '--state-dir', stateDir], env);
  assert.equal(human.code, 0);
  assert.match(human.stdout.join('\n'), /已回退|无需/);
});

test('B3: export-legacy refuses active work, keeps committed and succeeds after work clears', async () => {
  const stateDir = tempDir('cli-blocked');
  await migrateIdle(stateDir);
  const env = { HERMIT_STATE_DIR: stateDir, HERMIT_DESKTOP_HOME: stateDir, HERMIT_DATA_DIR: stateDir };
  writeJson(path.join(genDirOf(stateDir), 'runs.json'), {
    runs: [{ runId: 'r1', sessionId: 's1', cwd: '/tmp', startedAt: '2026-01-01T00:00:00Z' }],
  });
  const blocked = await runExportCli(['export-legacy', '--state-dir', stateDir, '--json'], env);
  assert.equal(blocked.code, 1);
  const payload = JSON.parse(blocked.stdout.join('\n')) as Record<string, unknown>;
  assert.equal(payload.ok, false);
  assert.equal(payload.command, 'export-legacy');
  assert.equal(payload.code, 'export_legacy_failed');
  assert.equal(payload.reason, 'active_work');
  assert.equal(payload.state, 'committed');
  assert.ok(Array.isArray(payload.blockers) && payload.blockers.includes('active_runs'));
  assert.equal(stateOf(stateDir).state, 'committed');
  assert.equal((await evaluateLegacyEntryGate(stateDir)).allowed, false);

  writeJson(path.join(genDirOf(stateDir), 'runs.json'), { runs: [] });
  const ok = await runExportCli(['export-legacy', '--state-dir', stateDir, '--json'], env);
  assert.equal(ok.code, 0);
  const okPayload = JSON.parse(ok.stdout.join('\n')) as Record<string, unknown>;
  assert.equal(okPayload.result, 'exported');
  assert.equal((await evaluateLegacyEntryGate(stateDir)).allowed, true);
});

test('export-legacy CLI validates usage and missing state-dir value', async () => {
  const extra = await runExportCli(['export-legacy', 'extra'], {});
  assert.equal(extra.code, 64);
  assert.match(extra.stderr.join('\n'), /不接受位置参数/);
  const missing = await runExportCli(['export-legacy', '--state-dir'], {});
  assert.equal(missing.code, 64);
  assert.match(missing.stderr.join('\n'), /参数缺少值/);
});

test('export refuses to overwrite a legacy target that changed after migration', async () => {
  const stateDir = tempDir('target-changed');
  await migrateIdle(stateDir);
  const legacyWrite = { queues: [{ sessionId: 'legacy-writer', items: [{ id: 'new' }] }] };
  writeJson(path.join(stateDir, 'queue.json'), legacyWrite);
  const events: Array<{ msg: string; data?: Record<string, unknown> }> = [];
  await assert.rejects(
    exportLegacy({
      stateDir,
      generation: 1,
      lookup: deadLookup(),
      lockWaitMs: 50,
      log: {
        info: (msg, data) => events.push({ msg, data }),
        warn: (msg, data) => events.push({ msg, data }),
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.equal(error.code, 'export_legacy_failed');
      assert.equal(error.reason, 'legacy_target_changed');
      assert.equal(error.state, 'committed');
      assert.equal(error.details?.entry, 'queue.json');
      return true;
    },
  );
  assert.equal(stateOf(stateDir).state, 'committed');
  assert.equal(fs.existsSync(genDirOf(stateDir)), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'queue.json'), 'utf8')), legacyWrite);
  assert.ok(
    events.some((event) => event.msg === 'state_migration_failed' && event.data?.reason === 'legacy_target_changed'),
  );
});

test('export replaces a legacy target that still holds the migration snapshot with newer generation data', async () => {
  const stateDir = tempDir('target-snapshot');
  const stamp = await migrateIdle(stateDir);
  const newerQueue = { queues: [], revision: 2 };
  writeJson(path.join(genDirOf(stateDir), 'queue.json'), newerQueue);
  // The target holds the original migrated snapshot (record checksum).
  const snapshot = path.join(stateDir, 'migrated-legacy', stamp, 'queue.json');
  fs.copyFileSync(snapshot, path.join(stateDir, 'queue.json'));
  const result = await exportLegacy({ stateDir, generation: 1, lookup: deadLookup(), lockWaitMs: 50 });
  assert.equal(result.result, 'exported');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'queue.json'), 'utf8')), newerQueue);
});

test('startup migration waits for ops.lock while an export is mid-flight (no unlocked committed fast path)', async () => {
  const stateDir = tempDir('export-lock-race');
  await migrateIdle(stateDir);
  let releaseExport!: () => void;
  const exportGate = new Promise<void>((resolve) => {
    releaseExport = resolve;
  });
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const exportPromise = exportLegacy({
    stateDir,
    generation: 1,
    lookup: deadLookup(),
    lockWaitMs: 50,
    hooks: {
      beforeStateWrite: async () => {
        markEntered();
        await exportGate;
      },
    },
  });
  await entered; // export holds ops.lock mid-flight
  await assert.rejects(
    runStartupMigration({
      stateDir,
      dataDir: stateDir,
      generation: 1,
      lookup: deadLookup(),
      lockWaitMs: 50,
    }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.equal(error.code, 'state_migration_failed');
      assert.equal(error.reason, 'ops_lock_busy');
      return true;
    },
  );
  assert.equal(stateOf(stateDir).state, 'committed');
  assert.equal(fs.existsSync(genDirOf(stateDir)), true);
  releaseExport();
  const result = await exportPromise;
  assert.equal(result.result, 'exported');
  assert.equal(fs.existsSync(genDirOf(stateDir)), false);
  assert.equal(stateOf(stateDir).state, 'rolled_back');
});
