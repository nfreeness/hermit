import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEPS_MARKER_FILE,
  NODE_MARKER_FILE,
  RELEASE_MARKER_FILE,
  RUNTIME_MARKER_FILE,
  apiDirName,
  createReleaseManifest,
  nodeBinaryPath,
  nodeKeyFor,
  releaseDirName,
  webDirName,
  type ReleaseManifest,
} from '@hermit/runtime/manifest';
import { RUNTIME_GC_LOCK_FILE } from '@hermit/runtime/gc';
import { ROLE_KEY_ENV } from './role-keys.js';
import { parseSupervisorState, type RollbackTarget } from './schema.js';

const serverRoot = path.resolve(import.meta.dirname, '../..');
const OWNER_TOKEN = 's9-cevo-zmsxirv-epuqr-b4gc-int';
const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-gc-int-')));

test.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

const ROLE_KEYS = {
  supervisorBuildKey: 'supervisorKey0000000001',
  apiBuildKey: 'apiBuildKey00000000001',
  webBuildKey: 'webBuildKey00000000001',
  runnerBuildKey: 'runnerBuildKey00000001',
  releaseBuildKey: 'releaseBuildKey0000001',
};
const DEPS_KEY = 'gcIntDeps0000001';
const NODE_VERSION = '26.13.0';
const PLATFORM = 'darwin';
const ARCH = 'arm64';
const NODE_KEY = nodeKeyFor(NODE_VERSION, PLATFORM, ARCH);
const BUILD_ID = 'desktop@0.2.4';
const BUILT_AT = '2026-01-02T00:00:00.000Z';
const ANCHOR_NAME = releaseDirName(BUILD_ID, PLATFORM, ARCH, ROLE_KEYS.releaseBuildKey);
const API_NAME = apiDirName(BUILD_ID, PLATFORM, ARCH, ROLE_KEYS.apiBuildKey, ROLE_KEYS.releaseBuildKey);
const WEB_NAME = webDirName(ROLE_KEYS.webBuildKey);
const GARBAGE_WEB_KEY = 'garbageWebKey00001';

const MANIFEST: ReleaseManifest = (() => {
  const manifest = createReleaseManifest({
    buildId: BUILD_ID,
    appVersion: '0.2.4',
    builtAt: BUILT_AT,
    platform: PLATFORM,
    arch: ARCH,
    roleKeys: ROLE_KEYS,
    depsKey: DEPS_KEY,
    nodeKey: NODE_KEY,
    runnerPresent: false,
  });
  assert.ok(manifest);
  return manifest;
})();

let counter = 0;
function nextName(name: string): string {
  counter += 1;
  return `${name}-${counter}`;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson<T = Record<string, unknown>>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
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

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server: Server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function deadPid(): number {
  const result = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.ok(result.pid && result.pid > 0, 'dead pid helper must spawn');
  return result.pid;
}

/** Copy the real server source tree into a role/anchor directory (tests excluded). */
function copyServerTree(dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const file of ['package.json', 'tsconfig.json']) {
    fs.copyFileSync(path.join(serverRoot, file), path.join(dest, file));
  }
  fs.cpSync(path.join(serverRoot, 'src'), path.join(dest, 'src'), {
    recursive: true,
    filter: (source) => {
      const base = path.basename(source);
      if (base === 'node_modules' || base === 'testdata') return false;
      if (base.endsWith('.test.ts')) return false;
      return true;
    },
  });
  fs.symlinkSync(path.join(serverRoot, 'node_modules'), path.join(dest, 'node_modules'), 'dir');
}

function replaceNodeModulesLink(serverDir: string, target: string): void {
  const link = path.join(serverDir, 'node_modules');
  fs.rmSync(link, { recursive: true, force: true });
  fs.symlinkSync(target, link, 'dir');
}

const GC_ENTRY = `import './bootstrap.js';
import { setProcessLogRole } from './logging/role.js';
setProcessLogRole('supervisor');
const { runSupervisor } = await import('./supervisor/main.js');
const startupDelayMs = Number(process.env.HERMIT_TEST_GC_DELAY_MS ?? '80');
const intervalMs = Number(process.env.HERMIT_TEST_GC_INTERVAL_MS ?? '60000');
const bootstrapReason =
  process.env.HERMIT_TEST_BOOTSTRAP_REASON === 'role_supervisor' ? 'role_supervisor' : 'legacy_entry_bootstrap';
await runSupervisor({ bootstrapReason, gc: { startupDelayMs, intervalMs } });
`;

interface RoleFixture {
  stateDir: string;
  runtimeRoot: string;
  anchorDir: string;
  anchorEntry: string;
  apiDir: string;
  webDir: string;
  garbageWebDir: string;
  target: RollbackTarget;
}

function makeRoleFixture(name: string): RoleFixture {
  const stateDir = path.join(tempRoot, nextName(name));
  fs.mkdirSync(stateDir, { recursive: true });
  writeLegacy(stateDir);
  const runtimeRoot = path.join(stateDir, 'runtime');

  // Legacy top-level deps/node used by the anchor (and legacy top-level GC scan).
  writeJson(path.join(runtimeRoot, 'deps', DEPS_KEY, DEPS_MARKER_FILE), { format: 1, depsKey: DEPS_KEY });
  fs.mkdirSync(path.join(runtimeRoot, 'deps', DEPS_KEY), { recursive: true });
  fs.symlinkSync(
    path.join(serverRoot, 'node_modules'),
    path.join(runtimeRoot, 'deps', DEPS_KEY, 'node_modules'),
    'dir',
  );
  writeJson(path.join(runtimeRoot, 'node', NODE_KEY, NODE_MARKER_FILE), {
    format: 1,
    nodeKey: NODE_KEY,
    nodeVersion: NODE_VERSION,
    platform: PLATFORM,
    arch: ARCH,
  });
  fs.mkdirSync(path.join(runtimeRoot, 'node', NODE_KEY, path.dirname(nodeBinaryPath(PLATFORM))), {
    recursive: true,
  });
  fs.writeFileSync(path.join(runtimeRoot, 'node', NODE_KEY, nodeBinaryPath(PLATFORM)), '#!/bin/sh\n');

  // Anchor release directory.
  const anchorDir = path.join(runtimeRoot, ANCHOR_NAME);
  copyServerTree(path.join(anchorDir, 'server'));
  replaceNodeModulesLink(path.join(anchorDir, 'server'), `../../deps/${DEPS_KEY}/node_modules`);
  fs.mkdirSync(path.join(anchorDir, 'web', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(anchorDir, 'web', 'dist', 'index.html'), '<html></html>');
  writeJson(path.join(anchorDir, RUNTIME_MARKER_FILE), {
    format: 1,
    buildKey: ROLE_KEYS.releaseBuildKey,
    depsKey: DEPS_KEY,
    buildId: BUILD_ID,
    platform: PLATFORM,
    arch: ARCH,
    builtAt: BUILT_AT,
    launcher: 'node',
    nodeKey: NODE_KEY,
    nodeVersion: NODE_VERSION,
  });
  writeJson(path.join(anchorDir, RELEASE_MARKER_FILE), MANIFEST);
  fs.writeFileSync(path.join(anchorDir, 'server', 'src', 'test-gc-entry.ts'), GC_ENTRY);

  // Role deps/node namespaces (independent keys).
  writeJson(path.join(runtimeRoot, 'roles', 'deps', DEPS_KEY, DEPS_MARKER_FILE), {
    format: 1,
    depsKey: DEPS_KEY,
  });
  fs.mkdirSync(path.join(runtimeRoot, 'roles', 'deps', DEPS_KEY), { recursive: true });
  fs.symlinkSync(
    path.join(serverRoot, 'node_modules'),
    path.join(runtimeRoot, 'roles', 'deps', DEPS_KEY, 'node_modules'),
    'dir',
  );
  writeJson(path.join(runtimeRoot, 'roles', 'node', NODE_KEY, NODE_MARKER_FILE), {
    format: 1,
    nodeKey: NODE_KEY,
    nodeVersion: NODE_VERSION,
    platform: PLATFORM,
    arch: ARCH,
  });
  fs.mkdirSync(path.join(runtimeRoot, 'roles', 'node', NODE_KEY, path.dirname(nodeBinaryPath(PLATFORM))), {
    recursive: true,
  });
  fs.writeFileSync(path.join(runtimeRoot, 'roles', 'node', NODE_KEY, nodeBinaryPath(PLATFORM)), '#!/bin/sh\n');

  // API role directory.
  const apiDir = path.join(runtimeRoot, 'api', API_NAME);
  copyServerTree(path.join(apiDir, 'server'));
  replaceNodeModulesLink(path.join(apiDir, 'server'), `../../../roles/deps/${DEPS_KEY}/node_modules`);
  writeJson(path.join(apiDir, RUNTIME_MARKER_FILE), {
    format: 1,
    role: 'api',
    apiBuildKey: ROLE_KEYS.apiBuildKey,
    depsKey: DEPS_KEY,
    nodeKey: NODE_KEY,
    buildId: BUILD_ID,
    appVersion: '0.2.4',
    builtAt: BUILT_AT,
    releaseBuildKey: ROLE_KEYS.releaseBuildKey,
    platform: PLATFORM,
    arch: ARCH,
    nodeVersion: NODE_VERSION,
  });

  // Web role directory (with the F4a web role marker GC validates).
  const webDir = path.join(runtimeRoot, 'web', WEB_NAME);
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, 'index.html'), '<html></html>');
  writeJson(path.join(webDir, RUNTIME_MARKER_FILE), {
    format: 1,
    role: 'web',
    webBuildKey: ROLE_KEYS.webBuildKey,
    buildId: BUILD_ID,
    appVersion: '0.2.4',
    builtAt: BUILT_AT,
    releaseBuildKey: ROLE_KEYS.releaseBuildKey,
    platform: PLATFORM,
    arch: ARCH,
  });

  // Unreferenced garbage web role; GC should reclaim it when a round runs.
  const garbageWebDir = path.join(runtimeRoot, 'web', GARBAGE_WEB_KEY);
  fs.mkdirSync(garbageWebDir, { recursive: true });
  fs.writeFileSync(path.join(garbageWebDir, 'index.html'), '<html></html>');
  writeJson(path.join(garbageWebDir, RUNTIME_MARKER_FILE), {
    format: 1,
    role: 'web',
    webBuildKey: GARBAGE_WEB_KEY,
    buildId: 'desktop@0.1.0',
    appVersion: '0.1.0',
    builtAt: BUILT_AT,
    releaseBuildKey: 'garbageReleaseKey1',
    platform: PLATFORM,
    arch: ARCH,
  });

  return {
    stateDir,
    runtimeRoot,
    anchorDir,
    anchorEntry: path.join(anchorDir, 'server', 'src', 'index.ts'),
    apiDir,
    webDir,
    garbageWebDir,
    target: {
      releaseAnchor: `runtime/${ANCHOR_NAME}`,
      releaseBuildKey: ROLE_KEYS.releaseBuildKey,
      buildId: BUILD_ID,
      apiDir: `runtime/api/${API_NAME}`,
      webDir: `runtime/web/${WEB_NAME}`,
    },
  };
}

function roleRecordedRelease(fx: RoleFixture): Record<string, unknown> {
  return {
    releaseAnchor: fx.anchorDir,
    releaseBuildKey: ROLE_KEYS.releaseBuildKey,
    buildId: BUILD_ID,
    version: '0.2.4',
    apiDir: fx.apiDir,
    webDir: fx.webDir,
    runtimeBuildKey: ROLE_KEYS.releaseBuildKey,
    runtimeBuiltAt: BUILT_AT,
    runtimePlatform: PLATFORM,
    runtimeArch: ARCH,
    runtimeLauncher: 'node',
  };
}

function writePreviousState(fx: RoleFixture, options: { target?: RollbackTarget | null } = {}): void {
  const dead = deadPid();
  writeJson(path.join(fx.stateDir, 'runtime', 'supervisor.json'), {
    version: 1,
    owner: { pid: dead, bootId: 'previousboot1', startedAt: '2026-01-01T00:00:00.000Z' },
    supervisorBuildKey: ROLE_KEYS.supervisorBuildKey,
    activeRelease: roleRecordedRelease(fx),
    api: {
      apiBootId: 'oldapiboot0001',
      pid: dead,
      buildKey: ROLE_KEYS.apiBuildKey,
      state: 'ready',
      rollbackTarget: options.target ?? null,
      startedAt: '2026-01-01T00:00:01.000Z',
    },
    runners: [],
    nextGeneration: 2,
    writeLease: { epoch: 0, state: 'free', holder: null },
    attempt: null,
    trial: null,
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: 'run/ipc-old0000000000.sock',
    apiSocketPath: null,
  });
}

interface Spawned {
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
}

interface SpawnOptions {
  roleFlag?: boolean;
  roleLayout?: boolean;
  startupDelayMs?: number;
  intervalMs?: number;
  extraEnv?: Record<string, string | undefined>;
}

function spawnSupervisor(fx: RoleFixture, port: number, options: SpawnOptions = {}): Spawned {
  const entry = path.join(fx.anchorDir, 'server', 'src', 'test-gc-entry.ts');
  const args = ['--import', 'tsx', entry, ...(options.roleFlag ? ['--role=supervisor'] : [])];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HERMIT_STATE_DIR: fx.stateDir,
    HERMIT_DATA_DIR: fx.stateDir,
    HERMIT_TOKEN: OWNER_TOKEN,
    PORT: String(port),
    HOST: '127.0.0.1',
    HERMIT_OWNER: 'cli',
    HERMIT_TERMINAL_DISABLED: '1',
    HERMIT_SUPERVISOR: '1',
    HERMIT_RUNNER_STORAGE: '1',
    HERMIT_RUNTIME_BUILD_KEY: 'test-runtime-key',
    HERMIT_RUNTIME_GC_GRACE_MS: '0',
    HERMIT_TEST_GC_DELAY_MS: String(options.startupDelayMs ?? 80),
    HERMIT_TEST_GC_INTERVAL_MS: String(options.intervalMs ?? 60_000),
    HERMIT_TEST_BOOTSTRAP_REASON: options.roleFlag ? 'role_supervisor' : 'legacy_entry_bootstrap',
    CLAUDE_CONFIG_DIR: path.join(fx.stateDir, 'claude'),
    CODEX_HOME: path.join(fx.stateDir, 'codex'),
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.HERMIT_LOG_LEVEL;
  delete env.HERMIT_PROTOCOL_V2;
  delete env.HERMIT_ROLE_LAYOUT;
  delete env.HERMIT_GC_LOCK_RETRY_MS;
  for (const name of Object.values(ROLE_KEY_ENV)) delete env[name];
  if (options.roleLayout) env.HERMIT_ROLE_LAYOUT = '1';
  for (const [key, value] of Object.entries(options.extraEnv ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const child = spawn(process.execPath, args, {
    cwd: path.join(fx.anchorDir, 'server'),
    env,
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
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal, stdout: out, stderr: err }));
    },
  );
  exited.catch(() => undefined);
  return { child, exited };
}

async function exitOf(
  spawned: Spawned,
  timeoutMs = 20_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        spawned.child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      reject(new Error('supervisor exit timed out'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([spawned.exited, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function cleanupSupervisor(spawned: Spawned, stateDir: string): Promise<void> {
  if (spawned.child.exitCode === null && spawned.child.signalCode === null) {
    spawned.child.kill('SIGKILL');
    await Promise.race([spawned.exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
  }
  try {
    const raw = readJson<Record<string, unknown>>(path.join(stateDir, 'runtime', 'supervisor.json'));
    const api = raw.api as { pid?: number } | null | undefined;
    if (typeof api?.pid === 'number') {
      try {
        process.kill(api.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    const trial = raw.trial as { pid?: number } | null | undefined;
    if (typeof trial?.pid === 'number') {
      try {
        process.kill(trial.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* state unreadable */
  }
}

async function waitForAsync(predicate: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(await predicate(), 'condition not reached in time');
}

async function fetchHealth(port: number): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
      signal: AbortSignal.timeout(800),
    });
    if (!response.ok) return null;
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function waitHealthy(port: number, spawned?: Spawned): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 20_000;
  let last: Record<string, unknown> | null = null;
  while (Date.now() < deadline) {
    const health = await fetchHealth(port);
    if (health) {
      last = health;
      const api = health.api as Record<string, unknown> | undefined;
      if (api?.available === true) return health;
    }
    if (spawned && (spawned.child.exitCode !== null || spawned.child.signalCode !== null)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  let detail = '';
  if (spawned) {
    const exit = await Promise.race([
      spawned.exited,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
    ]);
    detail = exit
      ? `\nexit=${exit.code} signal=${exit.signal}\nstdout:\n${exit.stdout.slice(-2000)}\nstderr:\n${exit.stderr.slice(-2000)}`
      : `\nstill running pid=${spawned.child.pid}`;
  }
  throw new Error(`supervisor did not become healthy: ${JSON.stringify(last)}${detail}`);
}

async function stopViaApi(
  port: number,
  spawned: Spawned,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  const response = await fetch(`http://127.0.0.1:${port}/api/server/stop`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ intent: 'switch' }),
  });
  assert.equal(response.status, 200);
  return exitOf(spawned);
}

interface LogLine {
  ts: string;
  level: string;
  msg: string;
  bindings?: Record<string, unknown>;
  data?: Record<string, unknown>;
}

function readLogLines(file: string): LogLine[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogLine);
}

function supervisorLog(fx: RoleFixture, bootId: string): string {
  return path.join(fx.stateDir, 'logs', `supervisor-${bootId}.jsonl`);
}

function events(lines: LogLine[], msg: string): LogLine[] {
  return lines.filter((line) => line.msg === msg);
}

function gcLockFile(stateDir: string): string {
  return path.join(stateDir, 'runtime', '.locks', RUNTIME_GC_LOCK_FILE);
}

interface LockOwner {
  pid: number;
  startedAt: string;
  nonce: string;
}

function readLockOwner(stateDir: string): LockOwner | null {
  const file = gcLockFile(stateDir);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as LockOwner;
}

interface CliRunResult {
  code: number | null;
  out: string;
  err: string;
}

function runCliCleanup(fx: RoleFixture, port: number, extra: string[] = []): Promise<CliRunResult> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HERMIT_ROLE_LAYOUT: '1',
    HERMIT_RUNTIME_GC_GRACE_MS: '0',
    NODE_NO_WARNINGS: '1',
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.HERMIT_STATE_DIR;
  delete env.HERMIT_DATA_DIR;
  delete env.HERMIT_SUPERVISOR;
  delete env.HERMIT_RUNNER_STORAGE;
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      path.join(serverRoot, 'src', 'cli', 'index.ts'),
      '--home',
      fx.stateDir,
      '--port',
      String(port),
      'cleanup',
      ...extra,
    ],
    { cwd: serverRoot, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    out += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    err += chunk.toString();
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`cli cleanup timed out\nout:\n${out}\nerr:\n${err}`));
    }, 20_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

/**
 * Run a dry-run CLI cleanup that expects no other GC pass to hold `gc.lock`.
 * Periodic Supervisor GC can still acquire the lock while the CLI process is
 * booting, in which case cleanup exits `cleanup_locked`/`lock_busy`; retry that
 * expected outcome a bounded number of times and fail fast on any other error.
 */
async function runCliCleanupWhenUnlocked(fx: RoleFixture, port: number, timeoutMs = 15_000): Promise<CliRunResult> {
  const deadline = Date.now() + timeoutMs;
  let last: CliRunResult | null = null;
  while (Date.now() < deadline) {
    const cli = await runCliCleanup(fx, port, ['--dry-run', '--json']);
    last = cli;
    if (cli.code === 0) return cli;
    let payload: { code?: unknown; reason?: unknown } | null = null;
    try {
      payload = JSON.parse(cli.out.trim()) as { code?: unknown; reason?: unknown };
    } catch {
      payload = null;
    }
    if (payload?.code !== 'cleanup_locked' || payload.reason !== 'lock_busy') return cli;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(last, 'cli cleanup never ran');
  return last;
}

test('Supervisor hosted GC runs on startup with self-held rollback gc.lock, keeps it, and CLI cleanup skips lock_busy', {
  timeout: 120_000,
}, async () => {
  const fx = makeRoleFixture('gc-rollback-held');
  writePreviousState(fx, { target: fx.target });
  const port = await freePort();
  const spawned = spawnSupervisor(fx, port, {
    roleFlag: true,
    roleLayout: true,
    startupDelayMs: 120,
    intervalMs: 60_000,
  });
  try {
    const health = await waitHealthy(port, spawned);
    const bootId = health.bootId as string;
    const lockBefore = readLockOwner(fx.stateDir);
    assert.ok(lockBefore, 'carried rollbackTarget must hold gc.lock before GC runs');
    assert.equal(lockBefore.pid, spawned.child.pid);

    await waitForAsync(
      () => events(readLogLines(supervisorLog(fx, bootId)), 'runtime_gc_completed').length >= 1,
      10_000,
    );
    const lines = readLogLines(supervisorLog(fx, bootId));
    for (const line of lines.filter((line) => line.msg.startsWith('runtime_gc_'))) {
      assert.equal(line.bindings?.role, 'supervisor');
    }
    const started = events(lines, 'runtime_gc_started')[0];
    assert.equal(started?.data?.trigger, 'supervisor_startup');
    assert.equal(started?.data?.roleLayout, true);
    const completed = events(lines, 'runtime_gc_completed')[0];
    assert.equal(completed?.data?.roleLayout, true);
    assert.ok(Number(completed?.data?.removedWebRoles) >= 1, 'garbage web role should be reclaimed');
    assert.equal(fs.existsSync(fx.garbageWebDir), false);
    // GC never re-acquired or released the Supervisor's lock.
    const lockAfter = readLockOwner(fx.stateDir);
    assert.deepEqual(lockAfter, lockBefore);
    assert.equal(events(lines, 'gc_lock_acquired').length, 1);
    assert.equal(events(lines, 'gc_lock_released').length, 0);

    // A concurrent CLI cleanup sees the live Supervisor lock + rollbackTarget
    // and skips lock_busy without touching the lock or role dirs.
    const cli = await runCliCleanup(fx, port, ['--json']);
    assert.notEqual(cli.code, 0);
    const payload = JSON.parse(cli.out.trim()) as Record<string, unknown>;
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'cleanup_locked');
    assert.equal(payload.reason, 'lock_busy');
    assert.deepEqual(readLockOwner(fx.stateDir), lockBefore);
    assert.equal(fs.existsSync(path.join(fx.runtimeRoot, 'api', API_NAME)), true);

    const stop = await stopViaApi(port, spawned);
    assert.equal(stop.code, 0, stop.stderr);
    const afterStop = readLogLines(supervisorLog(fx, bootId));
    assert.equal(events(afterStop, 'gc_lock_released')[0]?.data?.result, 'released');
    assert.equal(fs.existsSync(gcLockFile(fx.stateDir)), false);
  } finally {
    await cleanupSupervisor(spawned, fx.stateDir);
  }
});

test('Supervisor hosted GC self-acquires/releases gc.lock when rollbackTarget is null and repeats on the periodic trigger', {
  timeout: 120_000,
}, async () => {
  const fx = makeRoleFixture('gc-periodic');
  writePreviousState(fx, { target: null });
  const port = await freePort();
  const spawned = spawnSupervisor(fx, port, {
    roleFlag: true,
    roleLayout: true,
    startupDelayMs: 120,
    intervalMs: 1_200,
  });
  try {
    const health = await waitHealthy(port, spawned);
    const bootId = health.bootId as string;
    await waitForAsync(
      () => events(readLogLines(supervisorLog(fx, bootId)), 'runtime_gc_completed').length >= 1,
      10_000,
    );
    await waitForAsync(() => fs.existsSync(gcLockFile(fx.stateDir)) === false, 10_000);
    assert.equal(fs.existsSync(fx.garbageWebDir), false);
    const firstLines = readLogLines(supervisorLog(fx, bootId));
    const starts = events(firstLines, 'runtime_gc_started');
    assert.equal(starts[0]?.data?.trigger, 'supervisor_startup');
    assert.equal(events(firstLines, 'gc_lock_acquired').length, 0, 'no rollbackTarget means no Supervisor-held lock');
    assert.equal(events(firstLines, 'gc_lock_released').length, 0);

    await waitForAsync(
      () =>
        events(readLogLines(supervisorLog(fx, bootId)), 'runtime_gc_started').some(
          (line) => line.data?.trigger === 'supervisor_periodic',
        ),
      10_000,
    );
    const periodicLines = events(readLogLines(supervisorLog(fx, bootId)), 'runtime_gc_started');
    assert.ok(periodicLines.some((line) => line.data?.trigger === 'supervisor_periodic'));
    await waitForAsync(
      () =>
        events(readLogLines(supervisorLog(fx, bootId)), 'runtime_gc_completed').some(
          (line) => line.data?.trigger === 'supervisor_periodic',
        ),
      10_000,
    );
    await waitForAsync(() => fs.existsSync(gcLockFile(fx.stateDir)) === false, 10_000);

    // CLI cleanup runs cleanly once no GC pass or Supervisor lock is active;
    // a periodic pass may start while the CLI boots, so retry lock_busy.
    const cli = await runCliCleanupWhenUnlocked(fx, port);
    assert.equal(cli.code, 0, `code=${cli.code} out=${cli.out} err=${cli.err}`);
    const payload = JSON.parse(cli.out.trim()) as Record<string, unknown>;
    assert.equal(payload.ok, true);
    assert.equal(payload.roleLayout, true);
    assert.equal(payload.dryRun, true);
    assert.equal(fs.existsSync(fx.apiDir), true);
    assert.equal(fs.existsSync(fx.webDir), true);

    const stop = await stopViaApi(port, spawned);
    assert.equal(stop.code, 0, stop.stderr);
    assert.equal(fs.existsSync(gcLockFile(fx.stateDir)), false);
  } finally {
    await cleanupSupervisor(spawned, fx.stateDir);
  }
});

test('F4a off does not schedule Supervisor GC even when the wrapper offers gc options', {
  timeout: 120_000,
}, async () => {
  const fx = makeRoleFixture('gc-f4a-off');
  const port = await freePort();
  const spawned = spawnSupervisor(fx, port, {
    roleLayout: false,
    startupDelayMs: 40,
    intervalMs: 120,
  });
  try {
    const health = await waitHealthy(port, spawned);
    const bootId = health.bootId as string;
    await new Promise((resolve) => setTimeout(resolve, 450));
    const lines = readLogLines(supervisorLog(fx, bootId));
    assert.equal(
      lines.some((line) => line.msg.startsWith('runtime_gc_')),
      false,
      'F4a off must not schedule runtime GC',
    );
    assert.equal(fs.existsSync(fx.garbageWebDir), true);
    assert.equal(fs.existsSync(gcLockFile(fx.stateDir)), false);
    const state = parseSupervisorState(readJson(path.join(fx.stateDir, 'runtime', 'supervisor.json')));
    assert.ok(state);
    assert.equal(state.api?.rollbackTarget, null);
    const stop = await stopViaApi(port, spawned);
    assert.equal(stop.code, 0, stop.stderr);
  } finally {
    await cleanupSupervisor(spawned, fx.stateDir);
  }
});
