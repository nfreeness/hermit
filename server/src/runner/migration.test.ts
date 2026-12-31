import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHostAdapter, processIdentityOf } from '@hermit/platform';
import { acquireRuntimeOpsLock } from '@hermit/runtime/gc';
import type { ProcessSnapshot } from '../process/tree.js';
import type { MigrationOptions } from './migration.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-migration-test-'));
process.env.HERMIT_STATE_DIR = root;
process.env.HERMIT_DATA_DIR = root;

const {
  evaluateLegacyEntryGate,
  inspectCommittedMoves,
  readMigrationRecord,
  runStartupMigration,
  stateMigrationFilePath,
  MigrationError,
} = await import('./migration.js');
const { exportLegacy } = await import('./export-legacy.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

let counter = 0;
function tempDir(name: string): string {
  counter += 1;
  return fs.mkdtempSync(path.join(root, `${name}-${counter}-`));
}

function deadLookup() {
  return { isAlive: () => false, groupAlive: () => false, snapshot: async () => new Map() as ProcessSnapshot };
}

function makeLog() {
  const events: Array<{ level: 'info' | 'warn'; msg: string; data?: Record<string, unknown> }> = [];
  return {
    events,
    log: {
      info: (msg: string, data?: Record<string, unknown>) => events.push({ level: 'info', msg, data }),
      warn: (msg: string, data?: Record<string, unknown>) => events.push({ level: 'warn', msg, data }),
    },
  };
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

interface LegacyFixture {
  queue?: unknown;
  runs?: unknown;
  processes?: unknown;
  taskInventory?: Record<string, string>;
  emptyTaskInventory?: boolean;
  spool?: Record<string, string>;
}

function legacyFixture(stateDir: string, dataDir: string, fixture: LegacyFixture = {}): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const queue = 'queue' in fixture ? fixture.queue : { queues: [] };
  const runs = 'runs' in fixture ? fixture.runs : { runs: [] };
  const processes = 'processes' in fixture ? fixture.processes : { processes: [] };
  if (queue !== undefined) writeJson(path.join(stateDir, 'queue.json'), queue);
  if (runs !== undefined) writeJson(path.join(stateDir, 'runs.json'), runs);
  if (processes !== undefined) writeJson(path.join(stateDir, 'processes.json'), processes);
  const inventory = fixture.taskInventory ?? {
    's1.json': JSON.stringify({ tasks: [], updatedAt: '2026-01-01T00:00:00Z' }),
  };
  if (fixture.emptyTaskInventory) {
    fs.mkdirSync(path.join(dataDir, 'task-inventory'), { recursive: true });
  } else if (Object.keys(inventory).length > 0) {
    fs.mkdirSync(path.join(dataDir, 'task-inventory'), { recursive: true });
    for (const [name, content] of Object.entries(inventory)) {
      fs.writeFileSync(path.join(dataDir, 'task-inventory', name), content);
    }
  }
  const spool = fixture.spool ?? { 'run-1.bin': 'spool-data' };
  if (Object.keys(spool).length > 0) {
    fs.mkdirSync(path.join(stateDir, 'run-spool'), { recursive: true });
    for (const [name, content] of Object.entries(spool)) {
      fs.writeFileSync(path.join(stateDir, 'run-spool', name), content);
    }
  }
}

function baseOptions(
  stateDir: string,
  dataDir = stateDir,
  extra: Partial<MigrationOptions> = {},
): { events: ReturnType<typeof makeLog>['events']; options: MigrationOptions } {
  const { log, events } = makeLog();
  return {
    events,
    options: {
      stateDir,
      dataDir,
      generation: 1,
      lookup: deadLookup(),
      log,
      lockWaitMs: 50,
      ...extra,
    },
  };
}

function readState(stateDir: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(stateMigrationFilePath(stateDir), 'utf8')) as Record<string, unknown>;
}

function pathOf(stateDir: string, ...parts: string[]): string {
  return path.join(stateDir, ...parts);
}

function findFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const result: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    result.push(full);
    if (entry.isDirectory()) result.push(...findFiles(full));
  }
  return result;
}

function injected(code = 'injected_failure'): Error {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

test('fresh migration builds gen0, writes 0600 files, moves legacy entries and logs completion', async () => {
  const stateDir = tempDir('full');
  const dataDir = path.join(stateDir, 'data');
  legacyFixture(stateDir, dataDir);
  const { options, events } = baseOptions(stateDir, dataDir);
  const outcome = await runStartupMigration(options);
  assert.equal(outcome.status, 'migrated');
  assert.equal(outcome.state, 'committed');
  assert.equal(outcome.entries, 5);

  const record = readState(stateDir);
  assert.equal(record.version, 1);
  assert.equal(record.state, 'committed');
  assert.deepEqual(record.entries, ['queue.json', 'runs.json', 'processes.json', 'task-inventory', 'run-spool']);
  assert.equal((fs.statSync(stateMigrationFilePath(stateDir)).mode & 0o777).toString(8), '600');

  const stamp = String(record.stamp);
  const backupDir = pathOf(stateDir, 'backups', `state-migration-${stamp}`);
  assert.equal(record.backupDir, path.join('backups', `state-migration-${stamp}`));
  assert.equal((fs.statSync(backupDir).mode & 0o777).toString(8), '700');
  assert.equal((fs.statSync(path.join(backupDir, 'queue.json')).mode & 0o777).toString(8), '600');

  for (const legacy of [
    pathOf(stateDir, 'queue.json'),
    pathOf(stateDir, 'runs.json'),
    pathOf(stateDir, 'processes.json'),
    pathOf(dataDir, 'task-inventory'),
    pathOf(stateDir, 'run-spool'),
  ]) {
    assert.equal(fs.existsSync(legacy), false, `legacy path must be gone: ${legacy}`);
  }
  for (const entry of ['queue.json', 'runs.json', 'processes.json', 'task-inventory', 'run-spool']) {
    assert.equal(fs.existsSync(pathOf(stateDir, 'migrated-legacy', stamp, entry)), true, `migrated target ${entry}`);
  }
  const genDir = pathOf(stateDir, 'runner', '1');
  assert.deepEqual(fs.readdirSync(genDir).sort(), ['processes.json', 'queue.json', 'runs.json', 'task-inventory']);
  assert.equal(fs.existsSync(path.join(genDir, 'task-inventory', 's1.json')), true);
  assert.equal(fs.existsSync(path.join(genDir, 'run-spool')), false, 'spool is legacy-only, not copied into gen0');
  assert.deepEqual(
    events.map((event) => event.msg),
    ['state_migration_started', 'state_migration_completed'],
  );
  assert.equal(events[1].data?.entries, 5);
  assert.equal(
    findFiles(stateDir).some((file) => file.endsWith('.migrated')),
    false,
    'no .migrated placeholder may be left behind',
  );

  const second = await runStartupMigration(options);
  assert.equal(second.status, 'already_committed');
  assert.equal(second.migratedNow, false);
  assert.equal(events.length, 2, 'a verified committed state does not log again');
});

test('entries only list items that existed at preparation (S-d)', async () => {
  const stateDir = tempDir('sd');
  const dataDir = path.join(stateDir, 'data');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  writeJson(path.join(stateDir, 'queue.json'), { queues: [] });
  fs.mkdirSync(path.join(dataDir, 'task-inventory'), { recursive: true }); // empty: not listed
  const { options } = baseOptions(stateDir, dataDir);
  const outcome = await runStartupMigration(options);
  assert.equal(outcome.status, 'migrated');
  const record = readState(stateDir);
  assert.deepEqual(record.entries, ['queue.json']);
  assert.deepEqual(Object.keys(record.checksums as Record<string, string>), ['queue.json']);
  const genDir = pathOf(stateDir, 'runner', '1');
  assert.deepEqual(fs.readdirSync(genDir), ['queue.json']);
  const stamp = String(record.stamp);
  assert.deepEqual(fs.readdirSync(pathOf(stateDir, 'backups', `state-migration-${stamp}`)), ['queue.json']);
  assert.equal(fs.existsSync(pathOf(stateDir, 'migrated-legacy', stamp, 'queue.json')), true);
  assert.equal(fs.existsSync(pathOf(stateDir, 'migrated-legacy', stamp, 'runs.json')), false);

  // Empty state dir still commits an empty migration.
  const emptyState = tempDir('empty');
  const empty = baseOptions(emptyState);
  const emptyOutcome = await runStartupMigration(empty.options);
  assert.equal(emptyOutcome.status, 'migrated');
  assert.deepEqual(readState(emptyState).entries, []);
  assert.equal(fs.existsSync(pathOf(emptyState, 'runner', '1')), true);
});

test('committed is written before any legacy file moves', async () => {
  const stateDir = tempDir('order');
  legacyFixture(stateDir, stateDir);
  let sawCommittedFirst = false;
  let movedAfterCommit = 0;
  const { options } = baseOptions(stateDir, stateDir, {
    hooks: {
      afterCommitWritten: () => {
        const state = readState(stateDir);
        assert.equal(state.state, 'committed');
        assert.equal(fs.existsSync(pathOf(stateDir, 'queue.json')), true);
        assert.equal(fs.existsSync(pathOf(stateDir, 'runs.json')), true);
        assert.equal(fs.existsSync(pathOf(stateDir, 'migrated-legacy')), false);
        sawCommittedFirst = true;
      },
      beforeMoveEntry: () => {
        assert.equal(sawCommittedFirst, true);
      },
      afterMoveEntry: () => {
        movedAfterCommit += 1;
      },
    },
  });
  await runStartupMigration(options);
  assert.equal(sawCommittedFirst, true);
  assert.equal(movedAfterCommit, 5);
});

test('crash after prepared keeps old files untouched and rerun completes', async () => {
  const stateDir = tempDir('prepared-crash');
  const dataDir = path.join(stateDir, 'data');
  legacyFixture(stateDir, dataDir);
  const before = fs.readFileSync(path.join(stateDir, 'queue.json'), 'utf8');
  const first = baseOptions(stateDir, dataDir, {
    hooks: {
      afterPreparedWritten: () => {
        throw injected();
      },
    },
  });
  await assert.rejects(runStartupMigration(first.options), (error: unknown) => {
    assert.ok(error instanceof MigrationError);
    assert.equal(error.code, 'state_migration_failed');
    assert.equal(error.reason, 'injected_failure');
    return true;
  });
  const prepared = readState(stateDir);
  assert.equal(prepared.state, 'prepared');
  assert.equal(fs.readFileSync(path.join(stateDir, 'queue.json'), 'utf8'), before);
  assert.equal(fs.existsSync(pathOf(stateDir, 'backups')), false);
  assert.equal(fs.existsSync(pathOf(stateDir, 'runner')), false);
  assert.deepEqual(
    first.events.map((event) => event.msg),
    ['state_migration_started', 'state_migration_failed'],
  );
  assert.equal(first.events[1].data?.state, 'prepared');
  assert.equal(first.events[1].data?.reason, 'injected_failure');

  // A leftover temp generation directory from an incomplete run is cleaned up.
  fs.mkdirSync(pathOf(stateDir, 'runner', '.tmp-1-junk'), { recursive: true });
  fs.writeFileSync(pathOf(stateDir, 'runner', '.tmp-1-junk', 'partial'), 'x');

  const second = baseOptions(stateDir, dataDir);
  const outcome = await runStartupMigration(second.options);
  assert.equal(outcome.status, 'migrated');
  assert.equal(readState(stateDir).state, 'committed');
  assert.equal(fs.existsSync(pathOf(stateDir, 'runner', '.tmp-1-junk')), false);
  assert.equal(
    fs.readFileSync(pathOf(stateDir, 'migrated-legacy', String(prepared.stamp), 'queue.json'), 'utf8'),
    before,
  );
});

test('backup failure cleans partial backup, keeps prepared and old files intact', async () => {
  const stateDir = tempDir('backup-fail');
  legacyFixture(stateDir, stateDir);
  const before = fs.readFileSync(path.join(stateDir, 'queue.json'), 'utf8');
  const first = baseOptions(stateDir, stateDir, {
    hooks: {
      duringBackup: () => {
        throw injected('ENOSPC');
      },
    },
  });
  await assert.rejects(runStartupMigration(first.options), (error: unknown) => {
    assert.ok(error instanceof MigrationError);
    assert.equal(error.reason, 'ENOSPC');
    return true;
  });
  const prepared = readState(stateDir);
  assert.equal(prepared.state, 'prepared');
  assert.equal(fs.readFileSync(path.join(stateDir, 'queue.json'), 'utf8'), before);
  const backups = pathOf(stateDir, 'backups');
  const entries = fs.existsSync(backups) ? fs.readdirSync(backups) : [];
  assert.deepEqual(entries, [], 'no partial/temp backup may remain');
  assert.equal(fs.existsSync(pathOf(stateDir, 'runner')), false);

  const second = baseOptions(stateDir, stateDir);
  const outcome = await runStartupMigration(second.options);
  assert.equal(outcome.status, 'migrated');
  assert.equal(readState(stateDir).stamp, prepared.stamp);
  assert.equal(fs.existsSync(path.join(stateDir, String(prepared.backupDir))), true);
});

test('build failure removes incomplete new generation and rerun reuses the valid backup', async () => {
  const stateDir = tempDir('build-fail');
  const dataDir = path.join(stateDir, 'data');
  legacyFixture(stateDir, dataDir);
  const first = baseOptions(stateDir, dataDir, {
    hooks: {
      duringBuild: () => {
        throw injected('ENOSPC');
      },
    },
  });
  await assert.rejects(runStartupMigration(first.options), (error: unknown) => {
    assert.ok(error instanceof MigrationError);
    assert.equal(error.reason, 'ENOSPC');
    return true;
  });
  const prepared = readState(stateDir);
  assert.equal(prepared.state, 'prepared');
  assert.equal(fs.existsSync(pathOf(stateDir, 'runner')), false, 'temp gen dir removed');
  assert.equal(fs.existsSync(path.join(stateDir, String(prepared.backupDir))), true);
  assert.equal(fs.existsSync(path.join(stateDir, 'queue.json')), true);
  const backupQueueFile = path.join(stateDir, String(prepared.backupDir), 'queue.json');
  const backupQueue = fs.readFileSync(backupQueueFile, 'utf8');

  // Tamper with the backup: rerun must notice and rebuild it from the legacy source.
  fs.writeFileSync(backupQueueFile, JSON.stringify({ queues: [{ sessionId: 'tampered', items: [] }] }));
  const second = baseOptions(stateDir, dataDir);
  const outcome = await runStartupMigration(second.options);
  assert.equal(outcome.status, 'migrated');
  assert.equal(readState(stateDir).stamp, prepared.stamp);
  assert.equal(fs.readFileSync(backupQueueFile, 'utf8'), backupQueue);
});

test('invalid task-inventory content fails after prepared and leaves prepared for diagnostics', async () => {
  const stateDir = tempDir('invalid-inventory');
  const dataDir = path.join(stateDir, 'data');
  legacyFixture(stateDir, dataDir, { taskInventory: { 'broken.json': '{not json' } });
  const { options, events } = baseOptions(stateDir, dataDir);
  await assert.rejects(runStartupMigration(options), (error: unknown) => {
    assert.ok(error instanceof MigrationError);
    assert.equal(error.reason, 'invalid_content');
    assert.equal(error.state, 'prepared');
    return true;
  });
  const record = readState(stateDir);
  assert.equal(record.state, 'prepared');
  assert.equal(fs.existsSync(pathOf(stateDir, 'runner')), false);
  assert.equal(fs.existsSync(path.join(stateDir, 'queue.json')), true);
  assert.equal(events.at(-1)?.data?.reason, 'invalid_content');

  const gate = await evaluateLegacyEntryGate(stateDir, { dataDir });
  assert.equal(gate.allowed, true);
  assert.equal(gate.state, 'prepared');

  // Rerunning with the corrected content re-prepares from the current layout
  // instead of reusing the stale backup.
  fs.writeFileSync(path.join(dataDir, 'task-inventory', 'broken.json'), JSON.stringify({ tasks: [] }));
  const retry = baseOptions(stateDir, dataDir, { now: () => Date.parse('2026-07-01T00:00:00.000Z') });
  const outcome = await runStartupMigration(retry.options);
  assert.equal(outcome.status, 'migrated');
  const committed = readState(stateDir);
  assert.equal(committed.state, 'committed');
  assert.notEqual(committed.stamp, record.stamp);
  const genInventory = JSON.parse(
    fs.readFileSync(pathOf(stateDir, 'runner', '1', 'task-inventory', 'broken.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.deepEqual(genInventory, { tasks: [] });
  const stampedBackups = fs.readdirSync(pathOf(stateDir, 'backups'));
  assert.deepEqual(stampedBackups, [`state-migration-${String(committed.stamp)}`]);
});

test('source changed after backup re-prepares from the current layout instead of reusing the stale snapshot', async () => {
  const stateDir = tempDir('source-changed');
  legacyFixture(stateDir, stateDir);
  await assert.rejects(
    runStartupMigration(
      baseOptions(stateDir, stateDir, {
        hooks: {
          afterBuildVerified: () => {
            throw injected();
          },
        },
      }).options,
    ),
  );
  const prepared = readState(stateDir);
  assert.equal(prepared.state, 'prepared');
  const oldBackupDir = String(prepared.backupDir);
  const oldStamp = String(prepared.stamp);
  assert.equal(fs.existsSync(pathOf(stateDir, oldBackupDir, 'queue.json')), true);

  // A legacy entry (allowed during prepared) writes new data after the old
  // snapshot was captured.
  const changedQueue = JSON.stringify({ queues: [{ sessionId: 'changed', items: [{ id: 'm1' }] }] });
  fs.writeFileSync(path.join(stateDir, 'queue.json'), changedQueue);

  const retry = baseOptions(stateDir, stateDir, { now: () => Date.parse('2026-07-01T00:00:00.000Z') });
  const outcome = await runStartupMigration(retry.options);
  assert.equal(outcome.status, 'migrated');
  const committed = readState(stateDir);
  assert.equal(committed.state, 'committed');
  assert.notEqual(committed.stamp, oldStamp);
  assert.notEqual(committed.backupDir, oldBackupDir);
  assert.equal(fs.existsSync(pathOf(stateDir, oldBackupDir)), false, 'stale backup is dropped');
  const genDir = pathOf(stateDir, 'runner', '1');
  assert.equal(fs.existsSync(genDir), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(genDir, 'queue.json'), 'utf8')), JSON.parse(changedQueue));
  const newBackupDir = String(committed.backupDir);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(pathOf(stateDir, newBackupDir, 'queue.json'), 'utf8')),
    JSON.parse(changedQueue),
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(pathOf(stateDir, 'migrated-legacy', String(committed.stamp), 'queue.json'), 'utf8')),
    JSON.parse(changedQueue),
  );
});

test('a legacy change between resume scan and commit never enters committed', async () => {
  const stateDir = tempDir('source-changed-before-commit');
  legacyFixture(stateDir, stateDir);
  await assert.rejects(
    runStartupMigration(
      baseOptions(stateDir, stateDir, {
        hooks: {
          afterPreparedWritten: () => {
            throw injected();
          },
        },
      }).options,
    ),
  );
  const prepared = readState(stateDir);
  assert.equal(prepared.state, 'prepared');
  const changedQueue = JSON.stringify({ queues: [{ sessionId: 'late', items: [] }] });
  let mutated = false;
  await assert.rejects(
    runStartupMigration(
      baseOptions(stateDir, stateDir, {
        now: () => Date.parse('2026-07-01T00:00:00.000Z'),
        hooks: {
          duringBuild: () => {
            if (mutated) return;
            mutated = true;
            fs.writeFileSync(path.join(stateDir, 'queue.json'), changedQueue);
          },
        },
      }).options,
    ),
    (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.equal(error.reason, 'source_changed');
      assert.equal(error.state, 'prepared');
      return true;
    },
  );
  assert.equal(readState(stateDir).state, 'prepared');
  assert.equal(readState(stateDir).stamp, prepared.stamp);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'queue.json'), 'utf8')), JSON.parse(changedQueue));
  assert.equal(fs.existsSync(pathOf(stateDir, 'migrated-legacy')), false);

  // The next run sees the changed layout, drops the stale snapshot and
  // re-prepares from the current files.
  const retry = await runStartupMigration(
    baseOptions(stateDir, stateDir, { now: () => Date.parse('2026-07-02T00:00:00.000Z') }).options,
  );
  assert.equal(retry.status, 'migrated');
  const committed = readState(stateDir);
  assert.equal(committed.state, 'committed');
  assert.notEqual(committed.stamp, prepared.stamp);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(pathOf(stateDir, 'runner', '1', 'queue.json'), 'utf8')),
    JSON.parse(changedQueue),
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(pathOf(stateDir, 'migrated-legacy', String(committed.stamp), 'queue.json'), 'utf8')),
    JSON.parse(changedQueue),
  );
});

test('crash after generation rename reuses a verified generation on prepared rerun', async () => {
  const stateDir = tempDir('after-build');
  legacyFixture(stateDir, stateDir);
  const first = baseOptions(stateDir, stateDir, {
    hooks: {
      afterBuildVerified: () => {
        throw injected();
      },
    },
  });
  await assert.rejects(runStartupMigration(first.options));
  assert.equal(readState(stateDir).state, 'prepared');
  const genDir = pathOf(stateDir, 'runner', '1');
  assert.equal(fs.existsSync(path.join(genDir, 'queue.json')), true);
  const second = baseOptions(stateDir, stateDir);
  const outcome = await runStartupMigration(second.options);
  assert.equal(outcome.status, 'migrated');
  assert.equal(fs.existsSync(path.join(genDir, 'queue.json')), true);
});

test('crash after committed write resumes idempotently without new backup or rebuild', async () => {
  const stateDir = tempDir('after-commit');
  legacyFixture(stateDir, stateDir);
  let backupDirBefore = '';
  let genMtimeBefore = 0;
  const first = baseOptions(stateDir, stateDir, {
    hooks: {
      afterCommitWritten: () => {
        throw injected();
      },
    },
  });
  await assert.rejects(runStartupMigration(first.options));
  const committed = readState(stateDir);
  assert.equal(committed.state, 'committed');
  assert.deepEqual(committed.entries, ['queue.json', 'runs.json', 'processes.json', 'task-inventory', 'run-spool']);
  backupDirBefore = pathOf(stateDir, 'backups', `state-migration-${String(committed.stamp)}`);
  genMtimeBefore = fs.statSync(path.join(stateDir, 'runner', '1', 'queue.json')).mtimeMs;
  assert.equal(fs.existsSync(path.join(stateDir, 'queue.json')), true, 'old files still in place before resume');
  assert.equal(fs.existsSync(pathOf(stateDir, 'migrated-legacy')), false);
  assert.equal(fs.readdirSync(pathOf(stateDir, 'backups')).length, 1);

  const second = baseOptions(stateDir, stateDir);
  const outcome = await runStartupMigration(second.options);
  assert.equal(outcome.status, 'migrated');
  assert.equal(readState(stateDir).state, 'committed');
  assert.equal(fs.existsSync(path.join(stateDir, 'queue.json')), false);
  assert.equal(fs.readdirSync(pathOf(stateDir, 'backups')).length, 1);
  assert.equal(fs.existsSync(backupDirBefore), true);
  assert.equal(fs.statSync(path.join(stateDir, 'runner', '1', 'queue.json')).mtimeMs, genMtimeBefore);
  assert.deepEqual(
    second.events.map((event) => event.msg),
    ['state_migration_started', 'state_migration_completed'],
  );
});

test('partial move crash resumes remaining entries idempotently', async () => {
  const stateDir = tempDir('partial-move');
  legacyFixture(stateDir, stateDir);
  const first = baseOptions(stateDir, stateDir, {
    hooks: {
      afterMoveEntry: (entry: string) => {
        if (entry === 'queue.json') throw injected();
      },
    },
  });
  await assert.rejects(runStartupMigration(first.options));
  const committed = readState(stateDir);
  const stamp = String(committed.stamp);
  assert.equal(committed.state, 'committed');
  assert.equal(fs.existsSync(pathOf(stateDir, 'migrated-legacy', stamp, 'queue.json')), true);
  assert.equal(fs.existsSync(pathOf(stateDir, 'queue.json')), false);
  assert.equal(fs.existsSync(pathOf(stateDir, 'runs.json')), true);

  const gate = await evaluateLegacyEntryGate(stateDir);
  assert.equal(gate.allowed, false);
  assert.equal(gate.code, 'state_migration_committed');
  assert.equal(gate.reason, 'move_incomplete');

  // Simulate an interrupted cross-volume copy: target exists and source still exists.
  const runsSource = path.join(stateDir, 'runs.json');
  const runsTarget = pathOf(stateDir, 'migrated-legacy', stamp, 'runs.json');
  fs.copyFileSync(runsSource, runsTarget);

  const second = baseOptions(stateDir, stateDir);
  const outcome = await runStartupMigration(second.options);
  assert.equal(outcome.status, 'migrated');
  assert.equal(fs.existsSync(runsSource), false);
  assert.equal(fs.existsSync(runsTarget), true);
  for (const entry of ['queue.json', 'runs.json', 'processes.json', 'task-inventory', 'run-spool']) {
    assert.equal(fs.existsSync(pathOf(stateDir, 'migrated-legacy', stamp, entry)), true);
    assert.equal(
      fs.existsSync(
        entry === 'task-inventory' || entry === 'run-spool' ? path.join(stateDir, entry) : path.join(stateDir, entry),
      ),
      false,
    );
  }
});

test('backup retention keeps only the newest two backups', async () => {
  const stateDir = tempDir('retention');
  legacyFixture(stateDir, stateDir);
  for (const old of ['20200101T000000000Z', '20210101T000000000Z']) {
    fs.mkdirSync(pathOf(stateDir, 'backups', `state-migration-${old}`), { recursive: true });
  }
  const { options } = baseOptions(stateDir, stateDir, { now: () => Date.parse('2026-06-01T12:00:00.000Z') });
  await runStartupMigration(options);
  const stamp = String(readState(stateDir).stamp);
  assert.equal(stamp, '20260601T120000000Z');
  const names = fs.readdirSync(pathOf(stateDir, 'backups')).sort();
  assert.deepEqual(names, ['state-migration-20210101T000000000Z', `state-migration-${stamp}`]);
});

test('live process record aborts migration before writing state or moving files', async () => {
  const stateDir = tempDir('live-process');
  const startedAt = '2026-06-01T00:00:00.000Z';
  const record = {
    id: 'proc-1',
    kind: 'claude',
    pid: 424242,
    pgid: 424242,
    command: 'claude --print',
    startedAt,
  };
  legacyFixture(stateDir, stateDir, { processes: { processes: [record] } });
  const snapshotMap: ProcessSnapshot = new Map([
    [
      424242,
      {
        pid: 424242,
        ppid: 1,
        groupId: 424242,
        identity: { startToken: 'tok', startedAtMs: Date.parse(startedAt), command: 'claude --print' },
      },
    ],
  ]);
  const lookup = {
    isAlive: (pid: number) => pid === 424242,
    groupAlive: () => false,
    snapshot: async () => snapshotMap,
  };
  const { options, events } = baseOptions(stateDir, stateDir, { lookup });
  await assert.rejects(runStartupMigration(options), (error: unknown) => {
    assert.ok(error instanceof MigrationError);
    assert.equal(error.reason, 'live_processes');
    return true;
  });
  assert.equal(fs.existsSync(stateMigrationFilePath(stateDir)), false);
  assert.equal(fs.existsSync(path.join(stateDir, 'queue.json')), true);
  assert.equal(fs.existsSync(pathOf(stateDir, 'runner')), false);
  assert.equal(events.at(-1)?.msg, 'state_migration_failed');
  assert.equal(events.at(-1)?.data?.reason, 'live_processes');

  const dead = baseOptions(stateDir, stateDir);
  assert.equal((await runStartupMigration(dead.options)).status, 'migrated');
});

test('active work precondition rejects migration', async () => {
  const stateDir = tempDir('active-work');
  legacyFixture(stateDir, stateDir);
  const { options } = baseOptions(stateDir, stateDir, { activeWork: { terminals: 1 } });
  await assert.rejects(runStartupMigration(options), (error: unknown) => {
    assert.ok(error instanceof MigrationError);
    assert.equal(error.reason, 'active_work');
    return true;
  });
  assert.equal(fs.existsSync(stateMigrationFilePath(stateDir)), false);
  assert.equal(fs.existsSync(path.join(stateDir, 'queue.json')), true);
});

test('ops.lock serializes migration attempts', async () => {
  const stateDir = tempDir('ops-lock');
  legacyFixture(stateDir, stateDir);
  const host = createHostAdapter({ home: stateDir, defaultHome: stateDir });
  const held = await acquireRuntimeOpsLock({ home: stateDir }, host, { waitMs: 0 });
  assert.ok(held);
  try {
    const { options, events } = baseOptions(stateDir, stateDir, { lockWaitMs: 30 });
    await assert.rejects(runStartupMigration(options), (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.equal(error.reason, 'ops_lock_busy');
      return true;
    });
    assert.equal(fs.existsSync(stateMigrationFilePath(stateDir)), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'queue.json')), true);
    assert.equal(events.at(-1)?.data?.reason, 'ops_lock_busy');
  } finally {
    held.release();
  }
  const retry = baseOptions(stateDir, stateDir);
  assert.equal((await runStartupMigration(retry.options)).status, 'migrated');
});

test('legacy entry gate allows absent/prepared/rolled_back and rejects committed or inconsistent', async () => {
  assert.deepEqual(await evaluateLegacyEntryGate(tempDir('gate-absent')), { allowed: true, state: 'none' });

  const preparedDir = tempDir('gate-prepared');
  legacyFixture(preparedDir, preparedDir);
  await assert.rejects(
    runStartupMigration(
      baseOptions(preparedDir, preparedDir, {
        hooks: {
          afterPreparedWritten: () => {
            throw injected();
          },
        },
      }).options,
    ),
  );
  const preparedGate = await evaluateLegacyEntryGate(preparedDir);
  assert.equal(preparedGate.allowed, true);
  assert.equal(preparedGate.state, 'prepared');

  const committedDir = tempDir('gate-committed');
  legacyFixture(committedDir, committedDir);
  await runStartupMigration(baseOptions(committedDir, committedDir).options);
  const completeGate = await evaluateLegacyEntryGate(committedDir);
  assert.equal(completeGate.allowed, false);
  assert.equal(completeGate.code, 'state_migration_committed');
  assert.equal(completeGate.reason, 'legacy_moved');
  assert.match(completeGate.message ?? '', /state_migration_committed/);
  assert.match(completeGate.message ?? '', /hermit export-legacy/);
  assert.match(completeGate.message ?? '', /HERMIT_RUNNER_STORAGE/);

  // Tampering with a migrated target is inconsistent and stays rejected.
  const record = await readMigrationRecord(committedDir);
  assert.equal(record.kind, 'ok');
  if (record.kind === 'ok') {
    const target = pathOf(committedDir, 'migrated-legacy', record.record.stamp, 'runs.json');
    fs.writeFileSync(target, JSON.stringify({ runs: [{ runId: 'tampered' }] }));
    const inspection = await inspectCommittedMoves(committedDir, committedDir, record.record);
    assert.equal(inspection.classification, 'inconsistent');
    assert.deepEqual(inspection.inconsistentEntries, ['runs.json']);
    const tamperedGate = await evaluateLegacyEntryGate(committedDir);
    assert.equal(tamperedGate.allowed, false);
    assert.equal(tamperedGate.reason, 'move_inconsistent');
    await assert.rejects(runStartupMigration(baseOptions(committedDir, committedDir).options), (error: unknown) => {
      assert.ok(error instanceof MigrationError);
      assert.equal(error.reason, 'move_inconsistent');
      return true;
    });
  }

  // Missing source and target is also inconsistent.
  const missingDir = tempDir('gate-missing');
  legacyFixture(missingDir, missingDir);
  await runStartupMigration(baseOptions(missingDir, missingDir).options);
  const missingRecord = await readMigrationRecord(missingDir);
  assert.equal(missingRecord.kind, 'ok');
  if (missingRecord.kind === 'ok') {
    fs.rmSync(pathOf(missingDir, 'migrated-legacy', missingRecord.record.stamp, 'queue.json'));
    const missingGate = await evaluateLegacyEntryGate(missingDir);
    assert.equal(missingGate.allowed, false);
    assert.equal(missingGate.reason, 'move_inconsistent');
  }

  // Invalid state file fails closed with the same stable code.
  const invalidDir = tempDir('gate-invalid');
  fs.writeFileSync(stateMigrationFilePath(invalidDir), '{broken');
  const invalidGate = await evaluateLegacyEntryGate(invalidDir);
  assert.equal(invalidGate.allowed, false);
  assert.equal(invalidGate.code, 'state_migration_committed');
  assert.equal(invalidGate.reason, 'state_file_invalid');

  // rolled_back allows the legacy entry again.
  const rolledDir = tempDir('gate-rolled');
  legacyFixture(rolledDir, rolledDir, {
    taskInventory: {},
    spool: {},
  });
  await runStartupMigration(baseOptions(rolledDir, rolledDir).options);
  const exported = await exportLegacy({
    stateDir: rolledDir,
    generation: 1,
    lookup: deadLookup(),
    lockWaitMs: 50,
  });
  assert.equal(exported.result, 'exported');
  const rolledGate = await evaluateLegacyEntryGate(rolledDir);
  assert.equal(rolledGate.allowed, true);
  assert.equal(rolledGate.state, 'rolled_back');
});

function writeLiveInstanceLock(stateDir: string): void {
  const identity = processIdentityOf(process.pid);
  assert.ok(identity, 'test requires process identity');
  writeJson(path.join(stateDir, 'instance.lock'), {
    pid: process.pid,
    bootId: 'boot-live-test',
    startedAt: new Date().toISOString(),
    processStart: identity.startToken,
  });
}

test('a live instance lock blocks prepared and committed migration without moving or changing files', async () => {
  // Prepared with a valid backup and generation already built.
  const preparedDir = tempDir('live-prepared');
  legacyFixture(preparedDir, preparedDir);
  await assert.rejects(
    runStartupMigration(
      baseOptions(preparedDir, preparedDir, {
        hooks: {
          afterBuildVerified: () => {
            throw injected();
          },
        },
      }).options,
    ),
  );
  const preparedStateBefore = fs.readFileSync(stateMigrationFilePath(preparedDir), 'utf8');
  const preparedQueueBefore = fs.readFileSync(path.join(preparedDir, 'queue.json'), 'utf8');
  const preparedGenBefore = fs.readFileSync(pathOf(preparedDir, 'runner', '1', 'queue.json'), 'utf8');
  const preparedBackupsBefore = fs.readdirSync(pathOf(preparedDir, 'backups')).sort();
  writeLiveInstanceLock(preparedDir);
  await assert.rejects(runStartupMigration(baseOptions(preparedDir, preparedDir).options), (error: unknown) => {
    assert.ok(error instanceof MigrationError);
    assert.equal(error.reason, 'instance_running');
    assert.equal(error.state, 'prepared');
    return true;
  });
  assert.equal(fs.readFileSync(stateMigrationFilePath(preparedDir), 'utf8'), preparedStateBefore);
  assert.equal(fs.readFileSync(path.join(preparedDir, 'queue.json'), 'utf8'), preparedQueueBefore);
  assert.equal(fs.readFileSync(pathOf(preparedDir, 'runner', '1', 'queue.json'), 'utf8'), preparedGenBefore);
  assert.deepEqual(fs.readdirSync(pathOf(preparedDir, 'backups')).sort(), preparedBackupsBefore);
  assert.equal(fs.existsSync(pathOf(preparedDir, 'migrated-legacy')), false);
  // Once the lock is gone the prepared migration resumes and completes.
  fs.rmSync(path.join(preparedDir, 'instance.lock'));
  assert.equal((await runStartupMigration(baseOptions(preparedDir, preparedDir).options)).status, 'migrated');

  // Committed half state: one entry moved, the rest still at legacy paths.
  const committedDir = tempDir('live-committed');
  legacyFixture(committedDir, committedDir);
  await assert.rejects(
    runStartupMigration(
      baseOptions(committedDir, committedDir, {
        hooks: {
          afterMoveEntry: (entry: string) => {
            if (entry === 'queue.json') throw injected();
          },
        },
      }).options,
    ),
  );
  const halfStateBefore = fs.readFileSync(stateMigrationFilePath(committedDir), 'utf8');
  const halfRunsBefore = fs.readFileSync(path.join(committedDir, 'runs.json'), 'utf8');
  const halfMovedBefore = findFiles(pathOf(committedDir, 'migrated-legacy')).sort();
  writeLiveInstanceLock(committedDir);
  await assert.rejects(runStartupMigration(baseOptions(committedDir, committedDir).options), (error: unknown) => {
    assert.ok(error instanceof MigrationError);
    assert.equal(error.reason, 'instance_running');
    assert.equal(error.state, 'committed');
    return true;
  });
  assert.equal(fs.readFileSync(stateMigrationFilePath(committedDir), 'utf8'), halfStateBefore);
  assert.equal(fs.readFileSync(path.join(committedDir, 'runs.json'), 'utf8'), halfRunsBefore);
  assert.deepEqual(findFiles(pathOf(committedDir, 'migrated-legacy')).sort(), halfMovedBefore);
  assert.equal(
    fs.existsSync(pathOf(committedDir, 'migrated-legacy', String(readState(committedDir).stamp), 'runs.json')),
    false,
  );
  fs.rmSync(path.join(committedDir, 'instance.lock'));
  assert.equal((await runStartupMigration(baseOptions(committedDir, committedDir).options)).status, 'migrated');

  // Committed complete state: a live instance still blocks the silent path.
  writeLiveInstanceLock(committedDir);
  const completeStateBefore = fs.readFileSync(stateMigrationFilePath(committedDir), 'utf8');
  const completeGenBefore = fs.readFileSync(pathOf(committedDir, 'runner', '1', 'runs.json'), 'utf8');
  await assert.rejects(runStartupMigration(baseOptions(committedDir, committedDir).options), (error: unknown) => {
    assert.ok(error instanceof MigrationError);
    assert.equal(error.reason, 'instance_running');
    assert.equal(error.state, 'committed');
    return true;
  });
  assert.equal(fs.readFileSync(stateMigrationFilePath(committedDir), 'utf8'), completeStateBefore);
  assert.equal(fs.readFileSync(pathOf(committedDir, 'runner', '1', 'runs.json'), 'utf8'), completeGenBefore);
  fs.rmSync(path.join(committedDir, 'instance.lock'));
  const quiet = await runStartupMigration(baseOptions(committedDir, committedDir).options);
  assert.equal(quiet.status, 'already_committed');
});
