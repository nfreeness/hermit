import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ProcessSnapshot } from '../process/tree.js';
import type { MigrationOptions } from './migration.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-migration-entry-test-'));
process.env.HERMIT_STATE_DIR = root;
process.env.HERMIT_DATA_DIR = root;
const serverRoot = path.resolve(import.meta.dirname, '../..');
const serverEntry = path.join(serverRoot, 'src', 'index.ts');
const OWNER_TOKEN = 'migration-entry-mhsg-krdpi-bqpvk-zmdrr';

const { runStartupMigration, stateMigrationFilePath } = await import('./migration.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

let counter = 0;
function tempDir(name: string): string {
  counter += 1;
  return fs.mkdtempSync(path.join(root, `${name}-${counter}-`));
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeLegacy(stateDir: string): void {
  writeJson(path.join(stateDir, 'queue.json'), { queues: [] });
  writeJson(path.join(stateDir, 'runs.json'), { runs: [] });
  writeJson(path.join(stateDir, 'processes.json'), { processes: [] });
  writeJson(path.join(stateDir, 'task-inventory', 's1.json'), {
    tasks: [],
    updatedAt: '2026-01-01T00:00:00Z',
  });
}

function deadLookup() {
  return { isAlive: () => false, groupAlive: () => false, snapshot: async () => new Map() as ProcessSnapshot };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function childEnv(stateDir: string, port: number, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HERMIT_STATE_DIR: stateDir,
    HERMIT_DATA_DIR: stateDir,
    HERMIT_TOKEN: OWNER_TOKEN,
    PORT: String(port),
    HERMIT_OWNER: 'cli',
    HERMIT_TERMINAL_DISABLED: '1',
    CLAUDE_CONFIG_DIR: path.join(stateDir, 'claude'),
    CODEX_HOME: path.join(stateDir, 'codex'),
    ...extra,
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.HERMIT_LOG_LEVEL;
  if (!('HERMIT_RUNNER_STORAGE' in extra)) delete env.HERMIT_RUNNER_STORAGE;
  return env;
}

interface ExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

function waitExit(child: ChildProcess, timeoutMs = 30_000): Promise<ExitResult> {
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`child did not exit in ${timeoutMs}ms: ${stderr}`));
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      setTimeout(() => resolve({ code, signal, stderr }), 20);
    });
  });
}

async function waitHealthy(port: number, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
        signal: AbortSignal.timeout(400),
      });
      if (response.ok) return true;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function spawnRejected(stateDir: string, extra: Record<string, string> = {}): Promise<ExitResult> {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
    cwd: serverRoot,
    env: childEnv(stateDir, port, extra),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  return waitExit(child, 30_000);
}

async function spawnHealthyAndStop(stateDir: string, extra: Record<string, string> = {}): Promise<void> {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
    cwd: serverRoot,
    env: childEnv(stateDir, port, extra),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = waitExit(child, 30_000);
  const healthy = await waitHealthy(port);
  if (!healthy) {
    child.kill('SIGKILL');
    const result = await exited;
    assert.fail(`server did not become healthy: ${result.stderr}`);
  }
  child.kill('SIGTERM');
  const result = await exited;
  assert.equal(result.code, 0, result.stderr);
}

test('M2: legacy entry starts with prepared state unchanged and rejects committed state', {
  timeout: 90_000,
}, async () => {
  const preparedDir = tempDir('prepared');
  writeLegacy(preparedDir);
  await assert.rejects(
    runStartupMigration({
      stateDir: preparedDir,
      dataDir: preparedDir,
      generation: 1,
      lookup: deadLookup(),
      lockWaitMs: 50,
      hooks: {
        afterPreparedWritten: () => {
          throw Object.assign(new Error('stop'), { code: 'injected_stop' });
        },
      },
    } satisfies MigrationOptions),
  );
  const preparedStateBefore = fs.readFileSync(stateMigrationFilePath(preparedDir), 'utf8');
  await spawnHealthyAndStop(preparedDir);
  assert.equal(fs.readFileSync(stateMigrationFilePath(preparedDir), 'utf8'), preparedStateBefore);
  assert.equal(fs.existsSync(path.join(preparedDir, 'queue.json')), true);
  assert.equal(fs.existsSync(path.join(preparedDir, 'runner')), false);

  const committedDir = tempDir('committed');
  writeLegacy(committedDir);
  await runStartupMigration({
    stateDir: committedDir,
    dataDir: committedDir,
    generation: 1,
    lookup: deadLookup(),
    lockWaitMs: 50,
  });
  const committedStateBefore = fs.readFileSync(stateMigrationFilePath(committedDir), 'utf8');
  const rejected = await spawnRejected(committedDir);
  assert.equal(rejected.code, 1, rejected.stderr);
  assert.match(rejected.stderr, /state_migration_committed/);
  assert.match(rejected.stderr, /hermit export-legacy/);
  assert.equal(fs.readFileSync(stateMigrationFilePath(committedDir), 'utf8'), committedStateBefore);
  assert.equal(fs.existsSync(path.join(committedDir, 'queue.json')), false);
});

test('M2: legacy entry starts with rolled_back state', { timeout: 60_000 }, async () => {
  const stateDir = tempDir('rolled');
  writeLegacy(stateDir);
  writeJson(stateMigrationFilePath(stateDir), {
    version: 1,
    stamp: '20260601T000000000Z',
    state: 'rolled_back',
    backupDir: 'backups/state-migration-20260601T000000000Z',
    checksums: {},
    entries: [],
  });
  const stateBefore = fs.readFileSync(stateMigrationFilePath(stateDir), 'utf8');
  await spawnHealthyAndStop(stateDir);
  assert.equal(fs.readFileSync(stateMigrationFilePath(stateDir), 'utf8'), stateBefore);
  assert.equal(fs.existsSync(path.join(stateDir, 'queue.json')), true);
});

test('F1: first start migrates legacy files, then the legacy entry refuses', { timeout: 90_000 }, async () => {
  const stateDir = tempDir('f1');
  writeLegacy(stateDir);
  await spawnHealthyAndStop(stateDir, { HERMIT_RUNNER_STORAGE: '1' });
  const state = JSON.parse(fs.readFileSync(stateMigrationFilePath(stateDir), 'utf8')) as Record<string, unknown>;
  assert.equal(state.state, 'committed');
  assert.deepEqual(state.entries, ['queue.json', 'runs.json', 'processes.json', 'task-inventory']);
  assert.equal(fs.existsSync(path.join(stateDir, 'queue.json')), false);
  assert.equal(fs.existsSync(path.join(stateDir, 'runner', '1', 'queue.json')), true);
  assert.equal(fs.existsSync(path.join(stateDir, 'runner', '1', 'task-inventory', 's1.json')), true);
  const logText = fs.readFileSync(path.join(stateDir, 'logs', 'server.jsonl'), 'utf8');
  assert.match(logText, /"msg":"state_migration_started"/);
  assert.match(logText, /"msg":"state_migration_completed"/);

  const rejected = await spawnRejected(stateDir);
  assert.equal(rejected.code, 1, rejected.stderr);
  assert.match(rejected.stderr, /state_migration_committed/);
});

test('F1: the single-instance guard rejects before migration reads or writes anything', {
  timeout: 60_000,
}, async () => {
  const stateDir = tempDir('guard-before-migration');
  writeLegacy(stateDir);
  const fakeHealthy = createServer((req, res) => {
    if (req.url?.startsWith('/api/health')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: 'hermit' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await new Promise<number>((resolve, reject) => {
    fakeHealthy.once('error', reject);
    fakeHealthy.listen(0, '127.0.0.1', () => resolve((fakeHealthy.address() as AddressInfo).port));
  });
  try {
    const result = await spawnRejected(stateDir, { HERMIT_RUNNER_STORAGE: '1', PORT: String(port) });
    assert.equal(result.code, 75, result.stderr);
  } finally {
    await new Promise<void>((resolve) => fakeHealthy.close(() => resolve()));
  }
  assert.equal(fs.existsSync(stateMigrationFilePath(stateDir)), false);
  for (const name of ['queue.json', 'runs.json', 'processes.json', 'task-inventory']) {
    assert.equal(fs.existsSync(path.join(stateDir, name)), true, `${name} must remain untouched`);
  }
  assert.equal(fs.existsSync(path.join(stateDir, 'migrated-legacy')), false);
  assert.equal(fs.existsSync(path.join(stateDir, 'backups')), false);
  assert.equal(fs.existsSync(path.join(stateDir, 'runner')), false);
  const logFile = path.join(stateDir, 'logs', 'server.jsonl');
  const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  assert.doesNotMatch(logText, /state_migration_(started|completed|failed)/);
});
