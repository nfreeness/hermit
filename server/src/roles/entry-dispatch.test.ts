import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';

const serverRoot = path.resolve(import.meta.dirname, '../..');
const serverEntry = path.join(serverRoot, 'src', 'index.ts');
const apiMainEntry = path.join(serverRoot, 'src', 'roles', 'api-main.ts');
const OWNER_TOKEN = '{{SECRET_d3027299}}';
const tempRoot = fs.mkdtempSync(path.join('/tmp', 'hermit-entry-'));

test.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

let counter = 0;
function tempStateDir(name: string): string {
  counter += 1;
  return path.join(tempRoot, `${name}-${counter}`);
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

function writeMigrationState(stateDir: string, state: 'committed' | 'rolled_back' | 'prepared'): void {
  writeJson(path.join(stateDir, 'state-migration.json'), {
    version: 1,
    stamp: '20260601T000000000Z',
    state,
    backupDir: 'backups/state-migration-20260601T000000000Z',
    checksums: {},
    entries: [],
  });
}

function writeValidSupervisorState(stateDir: string): void {
  writeJson(path.join(stateDir, 'runtime', 'supervisor.json'), {
    version: 1,
    owner: { pid: 999999, bootId: 'previousboot1', startedAt: '2026-01-01T00:00:00.000Z' },
    supervisorBuildKey: 'placeholder',
    activeRelease: {
      releaseAnchor: serverRoot,
      releaseBuildKey: 'placeholder',
      buildId: '',
      version: '0.2.4',
      apiDir: serverRoot,
      webDir: path.join(path.dirname(serverRoot), 'web', 'dist'),
    },
    api: null,
    runners: [],
    nextGeneration: 2,
    writeLease: { epoch: 0, state: 'free', holder: null },
    attempt: null,
    trial: null,
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: 'run/ipc-000000000000.sock',
    apiSocketPath: null,
  });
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

function childEnv(
  stateDir: string,
  port: number | null,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HERMIT_STATE_DIR: stateDir,
    HERMIT_DATA_DIR: stateDir,
    HERMIT_TOKEN: OWNER_TOKEN,
    HERMIT_OWNER: 'cli',
    HERMIT_TERMINAL_DISABLED: '1',
    HERMIT_RUNTIME_BUILD_KEY: 'test-runtime-key',
    CLAUDE_CONFIG_DIR: path.join(stateDir, 'claude'),
    CODEX_HOME: path.join(stateDir, 'codex'),
    ...(port !== null ? { PORT: String(port) } : {}),
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.HERMIT_LOG_LEVEL;
  delete env.HERMIT_SUPERVISOR;
  delete env.HERMIT_RUNNER_STORAGE;
  delete env.HERMIT_ROLE_LAYOUT;
  delete env.HERMIT_RUNNER_PROCESS;
  delete env.HERMIT_PROTOCOL_V2;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

interface ExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface Spawned {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<ExitResult>;
}

function spawnServer(
  args: string[],
  stateDir: string,
  port: number | null,
  extra: Record<string, string | undefined> = {},
  entry = serverEntry,
): Spawned {
  const child = spawn(process.execPath, ['--import', 'tsx', entry, ...args], {
    cwd: serverRoot,
    env: childEnv(stateDir, port, extra),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    out += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    err += chunk.toString();
  });
  const exited = new Promise<ExitResult>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, stdout: out, stderr: err }));
  });
  exited.catch(() => undefined);
  return { child, stdout: () => out, stderr: () => err, exited };
}

async function waitExit(spawned: Spawned, timeoutMs = 30_000): Promise<ExitResult> {
  const timer = setTimeout(() => {
    spawned.child.kill('SIGKILL');
  }, timeoutMs);
  try {
    return await spawned.exited;
  } finally {
    clearTimeout(timer);
  }
}

async function cleanupSpawned(spawned: Spawned, stateDir: string): Promise<void> {
  if (spawned.child.exitCode !== null || spawned.child.signalCode !== null) return;
  spawned.child.kill('SIGTERM');
  const exited = await Promise.race([
    spawned.exited.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
  if (!exited) spawned.child.kill('SIGKILL');
  const supervisorFile = path.join(stateDir, 'runtime', 'supervisor.json');
  if (fs.existsSync(supervisorFile)) {
    try {
      const state = JSON.parse(fs.readFileSync(supervisorFile, 'utf8')) as { api?: { pid?: number } | null };
      const apiPid = state.api?.pid;
      if (typeof apiPid === 'number' && apiPid > 0) {
        try {
          process.kill(apiPid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    } catch {
      /* ignore */
    }
  }
}

async function waitHealthy(port: number, timeoutMs = 25_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) return response.headers.get('x-hermit-shutting-down') !== '1';
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

async function stopHealthy(spawned: Spawned, port: number): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/api/server/stop`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  const result = await waitExit(spawned, 30_000);
  assert.equal(result.code, 0, result.stderr);
}

async function withHealthy(
  stateDir: string,
  extra: Record<string, string | undefined>,
  args: string[],
  run: (ctx: { spawned: Spawned; port: number; health: Record<string, unknown> }) => Promise<void>,
): Promise<void> {
  const port = await freePort();
  const spawned = spawnServer(args, stateDir, port, extra);
  try {
    const healthy = await waitHealthy(port);
    if (!healthy) {
      spawned.child.kill('SIGKILL');
      const result = await spawned.exited;
      assert.fail(`server did not become healthy: ${result.stderr}`);
    }
    const healthResponse = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
    });
    const health = (await healthResponse.json()) as Record<string, unknown>;
    await run({ spawned, port, health });
  } finally {
    await cleanupSpawned(spawned, stateDir);
  }
}

function readJsonFile<T = Record<string, unknown>>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

test('role/arg validation rejects unknown roles and unsupervised role entries', { timeout: 30_000 }, async () => {
  const stateDir = tempStateDir('roles');
  const unknown = spawnServer(['--role=bogus'], stateDir, null);
  const unknownResult = await waitExit(unknown, 15_000);
  assert.equal(unknownResult.code, 1);
  assert.match(unknownResult.stderr, /unknown_role/);
  assert.equal(fs.existsSync(stateDir), false);

  for (const role of ['api', 'runner']) {
    const result = await waitExit(spawnServer([`--role=${role}`], stateDir, null), 15_000);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /role_requires_supervised/);
    assert.equal(fs.existsSync(stateDir), false);
  }

  const runner = spawnServer(['--role=runner'], stateDir, null, { HERMIT_SUPERVISED: '1' });
  const runnerResult = await waitExit(runner, 15_000);
  assert.equal(runnerResult.code, 1);
  assert.match(runnerResult.stderr, /runner_role_not_enabled/);
  assert.equal(fs.existsSync(stateDir), false);

  const apiMainWrongRole = spawnServer(['--role=runner'], stateDir, null, {}, apiMainEntry);
  const wrongRoleResult = await waitExit(apiMainWrongRole, 15_000);
  assert.equal(wrongRoleResult.code, 1);
  assert.match(wrongRoleResult.stderr, /unknown_role/);

  const apiMainUnsupervised = spawnServer(['--role=api'], stateDir, null, {}, apiMainEntry);
  const unsupervisedResult = await waitExit(apiMainUnsupervised, 15_000);
  assert.equal(unsupervisedResult.code, 1);
  assert.match(unsupervisedResult.stderr, /role_requires_supervised/);
  assert.equal(fs.existsSync(stateDir), false);
});

test('--handoff-candidate is recognized and stays strictly read-only', { timeout: 30_000 }, async () => {
  const absentDir = tempStateDir('handoff-absent');
  const absent = spawnServer(['--handoff-candidate'], absentDir, null);
  const absentResult = await waitExit(absent, 15_000);
  assert.equal(absentResult.code, 0, absentResult.stderr);
  assert.match(absentResult.stderr, /handoff_candidate/);
  assert.equal(fs.existsSync(absentDir), false);

  const existingDir = tempStateDir('handoff-existing');
  fs.mkdirSync(existingDir, { recursive: true });
  fs.writeFileSync(path.join(existingDir, 'sentinel.txt'), 'keep');
  const existing = spawnServer(['--handoff-candidate'], existingDir, await freePort());
  const existingResult = await waitExit(existing, 15_000);
  assert.equal(existingResult.code, 0, existingResult.stderr);
  assert.deepEqual(fs.readdirSync(existingDir), ['sentinel.txt']);
});

test('F2a explicit on with F1 off refuses startup and writes no state files', { timeout: 30_000 }, async () => {
  const stateDir = tempStateDir('f2a-requires-f1');
  const result = await waitExit(
    spawnServer([], stateDir, await freePort(), { HERMIT_SUPERVISOR: '1', HERMIT_RUNNER_STORAGE: undefined }),
    15_000,
  );
  assert.equal(result.code, 1);
  assert.match(result.stderr, /feature_flags_invalid/);
  assert.match(result.stderr, /HERMIT_SUPERVISOR,HERMIT_RUNNER_STORAGE/);
  assert.equal(fs.existsSync(stateDir), false);
});

test('F2b explicit on without Supervisor, F4a or F1 refuses startup with stable reasons and no state', {
  timeout: 30_000,
}, async () => {
  const cases: Array<{
    name: string;
    prepare?: (dir: string) => void;
    extra: Record<string, string | undefined>;
    flags: string;
    reason: string;
  }> = [
    {
      name: 'missing-supervisor',
      extra: { HERMIT_RUNNER_PROCESS: '1' },
      flags: 'HERMIT_RUNNER_PROCESS,HERMIT_SUPERVISOR',
      reason: 'runner_process_requires_supervisor',
    },
    {
      name: 'missing-role-layout',
      extra: { HERMIT_RUNNER_PROCESS: '1', HERMIT_SUPERVISOR: '1', HERMIT_RUNNER_STORAGE: '1' },
      flags: 'HERMIT_RUNNER_PROCESS,HERMIT_ROLE_LAYOUT',
      reason: 'runner_process_requires_role_layout',
    },
    {
      name: 'missing-runner-storage',
      prepare: (dir) => writeValidSupervisorState(dir),
      extra: { HERMIT_RUNNER_PROCESS: '1', HERMIT_ROLE_LAYOUT: '1', HERMIT_RUNNER_STORAGE: undefined },
      flags: 'HERMIT_RUNNER_PROCESS,HERMIT_RUNNER_STORAGE',
      reason: 'runner_process_requires_runner_storage',
    },
  ];
  for (const testCase of cases) {
    const stateDir = tempStateDir(`f2b-${testCase.name}`);
    testCase.prepare?.(stateDir);
    const result = await waitExit(spawnServer([], stateDir, await freePort(), testCase.extra), 15_000);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /feature_flags_invalid/);
    assert.ok(result.stderr.includes(testCase.flags), result.stderr);
    assert.match(result.stderr, new RegExp(testCase.reason));
    if (!testCase.prepare) assert.equal(fs.existsSync(stateDir), false);
  }
});

test('F2b invalid value warns once and runs legacy; F2b off keeps the legacy single process', {
  timeout: 60_000,
}, async () => {
  const invalidDir = tempStateDir('f2b-invalid-legacy');
  writeLegacy(invalidDir);
  await withHealthy(
    invalidDir,
    { HERMIT_RUNNER_PROCESS: 'bogus', HERMIT_SUPERVISOR: '0', HERMIT_RUNNER_STORAGE: '1' },
    [],
    async ({ spawned, port, health }) => {
      assert.equal(health.pid, spawned.child.pid);
      const serverLog = fs.readFileSync(path.join(invalidDir, 'logs', 'server.jsonl'), 'utf8');
      const lines = serverLog.split('\n').filter((line) => line.includes('"msg":"feature_flag_invalid"'));
      assert.equal(lines.length, 1, serverLog);
      assert.match(lines[0] ?? '', /"flag":"HERMIT_RUNNER_PROCESS"/);
      assert.match(lines[0] ?? '', /"value":"bogus"/);
      await stopHealthy(spawned, port);
    },
  );
});

test('F4a explicit on with F2a off/unset refuses startup and writes no state files', { timeout: 30_000 }, async () => {
  const cases: Array<Record<string, string | undefined>> = [
    { HERMIT_ROLE_LAYOUT: '1', HERMIT_SUPERVISOR: '0' },
    { HERMIT_ROLE_LAYOUT: 'true', HERMIT_SUPERVISOR: undefined },
    { HERMIT_ROLE_LAYOUT: '1', HERMIT_SUPERVISOR: 'false' },
  ];
  for (const extra of cases) {
    const stateDir = tempStateDir('f4a-requires-f2a');
    const result = await waitExit(spawnServer([], stateDir, await freePort(), extra), 15_000);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /feature_flags_invalid/);
    assert.match(result.stderr, /HERMIT_ROLE_LAYOUT,HERMIT_SUPERVISOR/);
    assert.match(result.stderr, /role_layout_requires_supervisor/);
    assert.equal(fs.existsSync(stateDir), false);
  }
});

test('F4a invalid value warns once and runs legacy; F4a off keeps the legacy single process', {
  timeout: 60_000,
}, async () => {
  const invalidDir = tempStateDir('f4a-invalid-legacy');
  writeLegacy(invalidDir);
  await withHealthy(
    invalidDir,
    { HERMIT_ROLE_LAYOUT: 'yes', HERMIT_SUPERVISOR: '0', HERMIT_RUNNER_STORAGE: '1' },
    [],
    async ({ spawned, port, health }) => {
      assert.equal(health.pid, spawned.child.pid);
      const serverLog = fs.readFileSync(path.join(invalidDir, 'logs', 'server.jsonl'), 'utf8');
      const lines = serverLog.split('\n').filter((line) => line.includes('"feature_flag_invalid"'));
      assert.equal(lines.length, 1, serverLog);
      assert.match(lines[0] ?? '', /"flag":"HERMIT_ROLE_LAYOUT"/);
      assert.match(lines[0] ?? '', /"value":"yes"/);
      await stopHealthy(spawned, port);
    },
  );

  const offDir = tempStateDir('f4a-off-legacy');
  writeLegacy(offDir);
  await withHealthy(
    offDir,
    { HERMIT_ROLE_LAYOUT: '0', HERMIT_SUPERVISOR: '0', HERMIT_RUNNER_STORAGE: '1' },
    [],
    async ({ spawned, port, health }) => {
      assert.equal(health.pid, spawned.child.pid);
      assert.equal(readJsonFile<{ pid: number }>(path.join(offDir, 'server.json')).pid, spawned.child.pid);
      assert.equal(fs.existsSync(path.join(offDir, 'runtime', 'supervisor.json')), false);
      await stopHealthy(spawned, port);
    },
  );
});

test('F2a off/unset without new state runs the legacy single process', { timeout: 60_000 }, async () => {
  for (const flag of [undefined, '0', 'false']) {
    const stateDir = tempStateDir('legacy');
    writeLegacy(stateDir);
    await withHealthy(
      stateDir,
      { HERMIT_SUPERVISOR: flag, HERMIT_RUNNER_STORAGE: '1' },
      [],
      async ({ spawned, port, health }) => {
        assert.equal(health.pid, spawned.child.pid);
        const serverJson = readJsonFile<{ pid: number; bootId: string }>(path.join(stateDir, 'server.json'));
        assert.equal(serverJson.pid, spawned.child.pid);
        assert.equal(fs.existsSync(path.join(stateDir, 'runtime', 'supervisor.json')), false);
        assert.equal(fs.existsSync(path.join(stateDir, 'logs', 'server.jsonl')), true);
        const logs = fs.readdirSync(path.join(stateDir, 'logs'));
        assert.equal(
          logs.some((name) => name.startsWith('api-') || name.startsWith('supervisor-')),
          false,
        );
        assert.equal(fs.existsSync(path.join(stateDir, 'instance.lock')), true);
        assert.equal(fs.existsSync(path.join(stateDir, 'logs', 'last-run.json')), true);
        if (process.platform !== 'win32') {
          const { execFileSync } = await import('node:child_process');
          const table = execFileSync('ps', ['-ax', '-o', 'pid=,ppid='], { encoding: 'utf8' });
          const children = table
            .split('\n')
            .map((line) => line.trim().split(/\s+/))
            .filter((parts) => Number(parts[1]) === spawned.child.pid)
            .map((parts) => parts[0]);
          assert.deepEqual(children, []);
        }
        await stopHealthy(spawned, port);
        assert.equal(fs.existsSync(path.join(stateDir, 'server.json')), false);
        assert.equal(fs.existsSync(path.join(stateDir, 'instance.lock')), false);
        assert.equal(fs.existsSync(path.join(stateDir, 'logs', 'last-run.json')), false);
      },
    );
  }
});

test('--role=supervisor falls back to the legacy single process when F2a is off and no new state exists', {
  timeout: 60_000,
}, async () => {
  const stateDir = tempStateDir('role-supervisor-off');
  writeLegacy(stateDir);
  await withHealthy(
    stateDir,
    { HERMIT_SUPERVISOR: '0', HERMIT_RUNNER_STORAGE: '1' },
    ['--role=supervisor'],
    async ({ spawned, port, health }) => {
      assert.equal(health.pid, spawned.child.pid);
      const serverJson = readJsonFile<{ pid: number }>(path.join(stateDir, 'server.json'));
      assert.equal(serverJson.pid, spawned.child.pid);
      assert.equal(fs.existsSync(path.join(stateDir, 'logs', 'server.jsonl')), true);
      const logs = fs.readdirSync(path.join(stateDir, 'logs'));
      assert.equal(
        logs.some((name) => name.startsWith('supervisor-') || name.startsWith('api-')),
        false,
      );
      await stopHealthy(spawned, port);
    },
  );
});

test('legacy migration gate allows rolled_back and refuses committed', { timeout: 60_000 }, async () => {
  const rolledDir = tempStateDir('legacy-rolled');
  writeLegacy(rolledDir);
  writeMigrationState(rolledDir, 'rolled_back');
  await withHealthy(rolledDir, { HERMIT_SUPERVISOR: '0' }, [], async ({ spawned, port, health }) => {
    assert.equal(health.pid, spawned.child.pid);
    assert.equal(readJsonFile<{ pid: number }>(path.join(rolledDir, 'server.json')).pid, spawned.child.pid);
    await stopHealthy(spawned, port);
  });

  const committedDir = tempStateDir('legacy-committed');
  writeLegacy(committedDir);
  writeMigrationState(committedDir, 'committed');
  const result = await waitExit(spawnServer([], committedDir, await freePort(), { HERMIT_SUPERVISOR: '0' }), 20_000);
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /state_migration_committed/);
});

test('auto mode with committed migration marker boots Supervisor and delegates the gate to API', {
  timeout: 60_000,
}, async () => {
  const stateDir = tempStateDir('auto-committed');
  writeLegacy(stateDir);
  writeMigrationState(stateDir, 'committed');
  const result = await waitExit(
    spawnServer([], stateDir, await freePort(), { HERMIT_RUNNER_STORAGE: undefined }),
    30_000,
  );
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /state_migration_committed/);
  const logs = fs.readdirSync(path.join(stateDir, 'logs'));
  const supervisorLog = logs.find((name) => name.startsWith('supervisor-'));
  assert.ok(supervisorLog, `logs: ${logs.join(', ')}`);
  const text = fs.readFileSync(path.join(stateDir, 'logs', supervisorLog), 'utf8');
  assert.match(text, /"msg":"supervisor_started"/);
  assert.match(text, /"msg":"api_started"/);
  assert.match(text, /"msg":"api_exited"/);
});

test('F2a explicit on with F1 on and auto mode with valid supervisor.json start the Supervisor skeleton', {
  timeout: 90_000,
}, async () => {
  const cases: Array<{
    name: string;
    prepare: (dir: string) => void;
    extra: Record<string, string | undefined>;
    expectedNextGeneration: number;
    expectInvalidRoleLayoutLog?: boolean;
  }> = [
    {
      name: 'explicit',
      prepare: (dir) => writeLegacy(dir),
      extra: { HERMIT_SUPERVISOR: '1', HERMIT_RUNNER_STORAGE: '1' },
      expectedNextGeneration: 1,
    },
    {
      name: 'f4a-on',
      prepare: (dir) => writeLegacy(dir),
      extra: { HERMIT_SUPERVISOR: '1', HERMIT_RUNNER_STORAGE: '1', HERMIT_ROLE_LAYOUT: '1' },
      expectedNextGeneration: 1,
    },
    {
      name: 'f4a-invalid',
      prepare: (dir) => writeLegacy(dir),
      extra: { HERMIT_SUPERVISOR: '1', HERMIT_RUNNER_STORAGE: '1', HERMIT_ROLE_LAYOUT: 'bogus' },
      expectedNextGeneration: 1,
      expectInvalidRoleLayoutLog: true,
    },
    {
      name: 'auto-state',
      prepare: (dir) => {
        writeLegacy(dir);
        writeValidSupervisorState(dir);
      },
      extra: { HERMIT_SUPERVISOR: undefined, HERMIT_RUNNER_STORAGE: '1' },
      expectedNextGeneration: 2,
    },
  ];
  for (const testCase of cases) {
    const stateDir = tempStateDir(testCase.name);
    testCase.prepare(stateDir);
    await withHealthy(stateDir, testCase.extra, [], async ({ spawned, port, health }) => {
      assert.equal(health.pid, spawned.child.pid);
      assert.equal(health.app, 'hermit');
      const serverJson = readJsonFile<{
        pid: number;
        bootId: string;
        version: string;
        runtimeBuildKey?: string;
      }>(path.join(stateDir, 'server.json'));
      assert.equal(serverJson.pid, spawned.child.pid);
      assert.equal(serverJson.version, '0.2.4');
      assert.equal(typeof serverJson.runtimeBuildKey, 'string');

      const supervisorFile = path.join(stateDir, 'runtime', 'supervisor.json');
      const ready = await waitFor(() => {
        try {
          const state = readJsonFile<{ api?: { state?: string } | null }>(supervisorFile);
          return state.api?.state === 'ready';
        } catch {
          return false;
        }
      });
      assert.equal(ready, true);
      const state = readJsonFile<{
        version: number;
        owner: { pid: number; bootId: string };
        supervisorBuildKey: string;
        activeRelease: { releaseAnchor: string; releaseBuildKey: string };
        api: {
          apiBootId: string;
          pid: number;
          state: string;
          rollbackTarget: null;
          socketPath?: string;
        };
        runners: unknown[];
        nextGeneration: number;
        writeLease: { epoch: number; state: string; holder: { apiBootId: string; pid: number } | null };
        attempt: unknown;
        trial: unknown;
        handoff: { state: string };
        lastRollback: unknown;
        ipcSocketPath: string;
        apiSocketPath: string;
      }>(supervisorFile);
      assert.equal(state.version, 1);
      assert.equal(state.owner.pid, spawned.child.pid);
      assert.equal(state.owner.bootId, serverJson.bootId);
      assert.equal(state.supervisorBuildKey, serverJson.runtimeBuildKey);
      assert.equal(state.activeRelease.releaseAnchor, path.resolve(serverRoot, '..'));
      assert.equal(state.api.rollbackTarget, null);
      assert.equal(state.api.state, 'ready');
      assert.notEqual(state.api.pid, spawned.child.pid);
      assert.equal(state.api.socketPath, `run/api-${state.api.apiBootId}.sock`);
      assert.equal(state.writeLease.epoch, 1);
      assert.equal(state.writeLease.state, 'held');
      assert.equal(state.writeLease.holder?.apiBootId, state.api.apiBootId);
      assert.equal(state.writeLease.holder?.pid, state.api.pid);
      assert.deepEqual(state.runners, []);
      assert.equal(state.nextGeneration, testCase.expectedNextGeneration);
      assert.equal(state.attempt, null);
      assert.equal(state.trial, null);
      assert.equal(state.handoff.state, 'stable');
      assert.equal(state.lastRollback, null);
      assert.match(state.ipcSocketPath, /^run\/ipc-[0-9a-f]{12}\.sock$/);
      assert.equal(state.apiSocketPath, state.api.socketPath);
      assert.equal(fs.statSync(supervisorFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(stateDir, state.ipcSocketPath)).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(stateDir, state.apiSocketPath ?? '')).mode & 0o777, 0o600);
      assert.equal(typeof health.activeRuns, 'number');

      const logs = fs.readdirSync(path.join(stateDir, 'logs'));
      const supervisorLog = logs.find((name) => name.startsWith('supervisor-'));
      const apiLog = logs.find((name) => name.startsWith('api-'));
      assert.ok(supervisorLog);
      assert.ok(apiLog);
      assert.equal(supervisorLog, `supervisor-${serverJson.bootId}.jsonl`);
      assert.equal(apiLog, `api-${state.api.apiBootId}.jsonl`);
      const supervisorText = fs.readFileSync(path.join(stateDir, 'logs', supervisorLog), 'utf8');
      assert.match(supervisorText, /"msg":"supervisor_started"/);
      assert.match(supervisorText, /"msg":"api_started"/);
      if (testCase.expectInvalidRoleLayoutLog) {
        const invalidLines = supervisorText.split('\n').filter((line) => line.includes('"feature_flag_invalid"'));
        assert.equal(invalidLines.length, 1, supervisorText);
        assert.match(invalidLines[0] ?? '', /"flag":"HERMIT_ROLE_LAYOUT"/);
        assert.match(invalidLines[0] ?? '', /"value":"bogus"/);
      } else {
        assert.equal(supervisorText.includes('feature_flag_invalid'), false, supervisorText);
      }
      const apiText = fs.readFileSync(path.join(stateDir, 'logs', apiLog), 'utf8');
      assert.match(apiText, /"role":"api"/);
      assert.match(apiText, /"pid":\d+/);
      assert.equal(fs.existsSync(path.join(stateDir, 'logs', 'last-run.json')), true);

      await stopHealthy(spawned, port);
      assert.equal(fs.existsSync(path.join(stateDir, 'server.json')), false);
      assert.equal(fs.existsSync(path.join(stateDir, 'instance.lock')), false);
      assert.equal(fs.existsSync(path.join(stateDir, 'logs', 'last-run.json')), false);
      assert.equal(fs.existsSync(path.join(stateDir, state.ipcSocketPath)), false);
      assert.equal(fs.existsSync(path.join(stateDir, state.apiSocketPath ?? '')), false);
      assert.equal(fs.existsSync(supervisorFile), true);
      const marker = readJsonFile<{ pid: number; bootId: string; reason: string }>(
        path.join(stateDir, 'server.stop.json'),
      );
      assert.equal(marker.pid, spawned.child.pid);
      assert.equal(marker.bootId, serverJson.bootId);
      assert.equal(marker.reason, 'api');
      const finalSupervisorText = fs.readFileSync(path.join(stateDir, 'logs', supervisorLog), 'utf8');
      assert.match(finalSupervisorText, /"msg":"api_exited"/);
      assert.match(finalSupervisorText, /"msg":"supervisor_stopped"/);
    });
  }
});
