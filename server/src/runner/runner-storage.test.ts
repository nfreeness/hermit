import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-runner-storage-test-'));
const dataDir = path.join(stateDir, 'data');
fs.mkdirSync(dataDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');
delete process.env.HERMIT_RUNNER_STORAGE;
delete process.env.HERMIT_RUNNER_GENERATION;

const { Logger } = await import('../logging/logger.js');
const { RUNNER_STORAGE_ENV, resetRunnerStorageFlagForTests, runnerStorageEnabled } = await import('./flag.js');
const {
  OUTBOX_ACK_FILE_NAME,
  RUNNER_GENERATION_ENV,
  outboxAckFilePath,
  outboxFilePath,
  outboxMetaFilePath,
  processesFilePath,
  queueFilePath,
  runSpoolStateDir,
  runnerGeneration,
  runnerGenerationDir,
  runsFilePath,
  sessionRuntimeFilePath,
  taskInventoryDirPath,
} = await import('./paths.js');
const { DATA_DIR, PROCESSES_FILE, QUEUE_FILE, RUNS_FILE, STATE_DIR } = await import('../config.js');
const { RunnerDomain, createLegacyRunnerWriteback } = await import('./writeback.js');
const { RunManager } = await import('../agent/run-manager.js');
const { RUN_SPOOL_GLOBAL_LIMIT_BYTES, RUN_SPOOL_MEMORY_LIMIT_BYTES, RUN_SPOOL_RUN_LIMIT_BYTES, RunSpoolManager } =
  await import('../agent/run-spool.js');
const {
  clearTaskInventory,
  flushTaskInventory,
  readTaskInventory,
  recordTaskInventory,
  setTaskInventoryChangeListener,
} = await import('../state/task-inventory.js');
const { PromptStore } = await import('../agent/system-prompts.js');

test.after(() => {
  delete process.env.HERMIT_RUNNER_STORAGE;
  delete process.env.HERMIT_RUNNER_GENERATION;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function setRunnerEnv(storage: string | undefined, generation: string | undefined): void {
  if (storage === undefined) delete process.env.HERMIT_RUNNER_STORAGE;
  else process.env.HERMIT_RUNNER_STORAGE = storage;
  if (generation === undefined) delete process.env.HERMIT_RUNNER_GENERATION;
  else process.env.HERMIT_RUNNER_GENERATION = generation;
}

test('HERMIT_RUNNER_STORAGE defaults off, accepts booleans, and logs invalid values once', async () => {
  resetRunnerStorageFlagForTests();
  const dir = fs.mkdtempSync(path.join(stateDir, 'flag-'));
  const logFile = path.join(dir, 'flag.jsonl');
  const log = new Logger({ file: logFile, level: 'debug', scope: 'server', console: false });
  try {
    assert.equal(RUNNER_STORAGE_ENV, 'HERMIT_RUNNER_STORAGE');
    assert.equal(runnerStorageEnabled(log, {}), false);
    assert.equal(runnerStorageEnabled(log, { HERMIT_RUNNER_STORAGE: undefined }), false);
    for (const value of ['0', 'false', '', '  ']) {
      assert.equal(runnerStorageEnabled(log, { HERMIT_RUNNER_STORAGE: value }), false, JSON.stringify(value));
    }
    for (const value of ['1', 'true', ' TRUE ', 'True']) {
      assert.equal(runnerStorageEnabled(log, { HERMIT_RUNNER_STORAGE: value }), true, JSON.stringify(value));
    }
    for (const value of ['yes', '2', 'on']) {
      assert.equal(runnerStorageEnabled(log, { HERMIT_RUNNER_STORAGE: value }), false, JSON.stringify(value));
      assert.equal(runnerStorageEnabled(log, { HERMIT_RUNNER_STORAGE: value }), false);
    }
    await log.flush();
    const lines = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { msg: string; data?: Record<string, unknown> });
    const invalid = lines.filter((line) => line.msg === 'feature_flag_invalid');
    assert.equal(invalid.length, 3, 'one log line per distinct invalid value');
    assert.deepEqual(
      invalid.map((line) => line.data),
      [
        { flag: RUNNER_STORAGE_ENV, value: 'yes' },
        { flag: RUNNER_STORAGE_ENV, value: '2' },
        { flag: RUNNER_STORAGE_ENV, value: 'on' },
      ],
    );
    resetRunnerStorageFlagForTests();
    assert.equal(runnerStorageEnabled(log, { HERMIT_RUNNER_STORAGE: 'yes' }), false);
    await log.flush();
    const again = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .filter((line) => (JSON.parse(line) as { msg: string }).msg === 'feature_flag_invalid');
    assert.equal(again.length, 4);
  } finally {
    resetRunnerStorageFlagForTests();
  }
});

test('generation defaults to 1 and rejects non-positive or malformed values', () => {
  assert.equal(RUNNER_GENERATION_ENV, 'HERMIT_RUNNER_GENERATION');
  assert.equal(runnerGeneration({}), 1);
  assert.equal(runnerGeneration({ HERMIT_RUNNER_GENERATION: '5' }), 5);
  for (const value of ['0', '-1', 'abc', '1.5', '01', '', '  ', '9007199254740993']) {
    assert.equal(runnerGeneration({ HERMIT_RUNNER_GENERATION: value }), 1, JSON.stringify(value));
  }
});

test('F1 off keeps every legacy path; F1 on moves Runner state under runner/<gen>/', () => {
  setRunnerEnv(undefined, undefined);
  assert.equal(queueFilePath(), QUEUE_FILE);
  assert.equal(runsFilePath(), RUNS_FILE);
  assert.equal(processesFilePath(), PROCESSES_FILE);
  assert.equal(taskInventoryDirPath(), path.join(DATA_DIR, 'task-inventory'));
  assert.equal(runSpoolStateDir(), STATE_DIR);
  assert.equal(outboxAckFilePath(), path.join(STATE_DIR, OUTBOX_ACK_FILE_NAME));

  setRunnerEnv('1', '3');
  const genDir = path.join(STATE_DIR, 'runner', '3');
  assert.equal(runnerGenerationDir(), genDir);
  assert.equal(queueFilePath(), path.join(genDir, 'queue.json'));
  assert.equal(runsFilePath(), path.join(genDir, 'runs.json'));
  assert.equal(processesFilePath(), path.join(genDir, 'processes.json'));
  assert.equal(taskInventoryDirPath(), path.join(genDir, 'task-inventory'));
  assert.equal(runSpoolStateDir(), genDir);
  assert.equal(sessionRuntimeFilePath(), path.join(genDir, 'session-runtime.json'));
  assert.equal(outboxFilePath(), path.join(genDir, 'outbox.jsonl'));
  assert.equal(outboxMetaFilePath(), path.join(genDir, 'outbox.meta.json'));
  assert.equal(outboxAckFilePath(), path.join(STATE_DIR, 'runner-outbox-ack.json'));

  setRunnerEnv(undefined, undefined);
});

test('run-spool cleanup only touches the generation directory under F1 and keeps per-generation quotas', () => {
  const gen1Spool = path.join(STATE_DIR, 'runner', '1', 'run-spool');
  const gen2Spool = path.join(STATE_DIR, 'runner', '2', 'run-spool');
  const legacySpool = path.join(STATE_DIR, 'run-spool');
  fs.mkdirSync(gen1Spool, { recursive: true });
  fs.mkdirSync(gen2Spool, { recursive: true });
  fs.mkdirSync(legacySpool, { recursive: true });
  fs.writeFileSync(path.join(gen1Spool, 'a.spool'), 'a');
  fs.writeFileSync(path.join(gen2Spool, 'b.spool'), 'b');
  fs.writeFileSync(path.join(legacySpool, 'legacy.spool'), 'l');

  setRunnerEnv('1', '1');
  const manager = new RunSpoolManager({ stateDir: runSpoolStateDir() });
  try {
    assert.equal(fs.existsSync(path.join(gen1Spool, 'a.spool')), false);
    assert.equal(fs.existsSync(path.join(gen2Spool, 'b.spool')), true);
    assert.equal(fs.existsSync(path.join(legacySpool, 'legacy.spool')), true);
    assert.equal(manager.memoryLimitBytes, RUN_SPOOL_MEMORY_LIMIT_BYTES);
    assert.deepEqual(manager.limitsConfig, {
      memoryLimitBytes: 8 * 1024 * 1024,
      runLimitBytes: RUN_SPOOL_RUN_LIMIT_BYTES,
      globalLimitBytes: RUN_SPOOL_GLOBAL_LIMIT_BYTES,
      softWatermarkBytes: manager.limitsConfig.softWatermarkBytes,
      writeChunkBytes: manager.limitsConfig.writeChunkBytes,
    });
    assert.equal(RUN_SPOOL_MEMORY_LIMIT_BYTES, 8 * 1024 * 1024);
    assert.equal(RUN_SPOOL_RUN_LIMIT_BYTES, 32 * 1024 * 1024);
    assert.equal(RUN_SPOOL_GLOBAL_LIMIT_BYTES, 128 * 1024 * 1024);
  } finally {
    manager.close();
  }

  // F1 off restores the legacy cleanup path and leaves generation dirs alone.
  setRunnerEnv(undefined, undefined);
  fs.writeFileSync(path.join(gen2Spool, 'c.spool'), 'c');
  fs.writeFileSync(path.join(legacySpool, 'legacy2.spool'), 'l2');
  const legacyManager = new RunSpoolManager({ stateDir: runSpoolStateDir() });
  try {
    assert.equal(fs.existsSync(path.join(legacySpool, 'legacy2.spool')), false);
    assert.equal(fs.existsSync(path.join(gen2Spool, 'c.spool')), true);
  } finally {
    legacyManager.close();
  }
});

test('task inventory follows the F1 path and still notifies the change listener', () => {
  const notifications: string[] = [];
  setTaskInventoryChangeListener((sessionId) => notifications.push(sessionId));
  try {
    setRunnerEnv('1', '3');
    const task = {
      taskId: 't1',
      taskType: 'local_bash' as const,
      description: 'task',
      status: 'running' as const,
      startedAt: '2026-01-01T00:00:00.000Z',
    };
    recordTaskInventory('f1-inventory', [task]);
    flushTaskInventory();
    const f1File = path.join(STATE_DIR, 'runner', '3', 'task-inventory', 'f1-inventory.json');
    assert.equal(fs.existsSync(f1File), true);
    assert.equal(fs.existsSync(path.join(DATA_DIR, 'task-inventory', 'f1-inventory.json')), false);
    assert.ok(notifications.includes('f1-inventory'));
    clearTaskInventory('f1-inventory');
    assert.equal(fs.existsSync(f1File), false);
    assert.equal(readTaskInventory('f1-inventory'), null);

    setRunnerEnv(undefined, undefined);
    recordTaskInventory('legacy-inventory', [task]);
    flushTaskInventory();
    const legacyFile = path.join(DATA_DIR, 'task-inventory', 'legacy-inventory.json');
    assert.equal(fs.existsSync(legacyFile), true);
    assert.equal(fs.existsSync(path.join(STATE_DIR, 'runner', '3', 'task-inventory', 'legacy-inventory.json')), false);
    clearTaskInventory('legacy-inventory');
  } finally {
    setTaskInventoryChangeListener(null);
    setRunnerEnv(undefined, undefined);
  }
});

test('RunManager pauses new runs when the writeback outbox is backpressured and routes task inventory through its entry', async () => {
  setRunnerEnv('1', '3');
  const dir = fs.mkdtempSync(path.join(stateDir, 'paused-'));
  const domain = new RunnerDomain({ generation: 3, dir, maxEvents: 1 });
  domain.recordTurn('s1', 0.1, 10);
  domain.recordTurn('s1', 0.2, 20);
  assert.equal(domain.isDispatchPaused(), true);

  const promptStore = new PromptStore();
  const manager = new RunManager(
    { broadcast: () => {}, onSessionChanged: () => {} } as never,
    () => {
      throw new Error('must not dispatch while backpressured');
    },
    promptStore,
    undefined,
    { writeback: domain },
  );
  try {
    const result = manager.start({
      runId: 'run-paused',
      sessionId: 'session-paused',
      cwd: dir,
      text: 'hello',
      permissionMode: 'default',
      images: [],
    });
    assert.deepEqual(result, {
      ok: false,
      error: '写回队列已满，暂时无法开始新的运行',
      code: 'server_busy',
    });

    const stale = manager.markStaleTasks([
      {
        taskId: 't1',
        taskType: 'local_bash',
        description: 'task',
        status: 'running',
        startedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    assert.equal(stale[0]!.status, 'unknown');
    assert.equal(stale[0]!.terminalReason, 'unknown');

    recordTaskInventory('owned-inventory', [
      {
        taskId: 't2',
        taskType: 'local_bash',
        description: 'task',
        status: 'running',
        startedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    flushTaskInventory();
    const inventoryFile = path.join(STATE_DIR, 'runner', '3', 'task-inventory', 'owned-inventory.json');
    assert.equal(fs.existsSync(inventoryFile), true);
    manager.clearTaskInventory('owned-inventory');
    assert.equal(fs.existsSync(inventoryFile), false);
  } finally {
    manager.shutdown();
    setRunnerEnv(undefined, undefined);
  }
});

test('RunManager resumes pending queues when outbox backpressure clears', async () => {
  setRunnerEnv('1', '3');
  const dir = fs.mkdtempSync(path.join(stateDir, 'resume-'));
  const domain = new RunnerDomain({ generation: 3, dir, maxEvents: 1 });
  domain.recordTurn('s1', 0.1, 10);
  domain.recordTurn('s1', 0.2, 20);
  assert.equal(domain.isDispatchPaused(), true);

  const started: string[] = [];
  const handle = {
    runId: 'run',
    sessionId: 'session',
    abort: () => {},
    interrupt: () => {},
    steer: () => null,
    setPermissionMode: async () => {},
    setModel: async () => {},
    getContextUsage: async () => null,
    reinitialize: async () => null,
    answerPermission: () => false,
    answerQuestion: () => false,
    rejectQuestion: () => false,
    answerApproval: () => false,
  };
  const manager = new RunManager(
    {
      broadcast: () => {},
      onSessionChanged: () => {},
      resolveBackend: () => 'claude-code',
    } as never,
    ((options: { runId: string }) => {
      started.push(options.runId);
      return handle;
    }) as never,
    new PromptStore(),
    undefined,
    { writeback: domain },
  );
  try {
    const queued = await manager.interject({
      sessionId: 'session-resume',
      cwd: dir,
      text: 'queued while backpressured',
      mode: 'queue',
      permissionMode: 'default',
      images: [],
    });
    assert.equal(queued.ok, true);
    assert.equal(started.length, 0, 'dispatch is skipped while backpressured');

    const refused = manager.start({
      runId: 'run-refused',
      sessionId: 'session-other',
      cwd: dir,
      text: 'hello',
      permissionMode: 'default',
      images: [],
    });
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.code, 'server_busy');

    // Compaction clears the backpressure (acked prefix removed) and must
    // resume the queue that was waiting.
    domain.outbox.compact(2);
    assert.equal(domain.isDispatchPaused(), false);
    await Promise.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(started.length, 1);
  } finally {
    manager.shutdown();
    setRunnerEnv(undefined, undefined);
  }
});

test('F1 off legacy writeback keeps direct behavior and never pauses dispatch', () => {
  setRunnerEnv(undefined, undefined);
  const promptStore = new PromptStore();
  const writeback = createLegacyRunnerWriteback(promptStore);
  assert.equal(writeback.isDispatchPaused(), false);
  writeback.persistEffort('s1', { preferredEffort: 'high' });
  writeback.flush();
  assert.equal(runnerStorageEnabled(undefined, {}), false);
});
