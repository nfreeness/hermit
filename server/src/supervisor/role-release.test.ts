import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  RELEASE_MARKER_FILE,
  apiDirName,
  createReleaseManifest,
  nodeKeyFor,
  releaseDirName,
  webDirName,
  type ReleaseManifest,
} from '@hermit/runtime/manifest';
import { RUNTIME_GC_LOCK_FILE } from '@hermit/runtime/gc';
import { processIdentityOf } from '../process/tree.js';
import { ROLE_KEY_ENV } from './role-keys.js';
import { parseSupervisorState, type RollbackTarget } from './schema.js';

const serverRoot = path.resolve(import.meta.dirname, '../..');
const repoRoot = path.resolve(serverRoot, '..');
const workerPath = path.join(repoRoot, 'tests', 'fixtures', 'gcLockWorker.mjs');
const OWNER_TOKEN = 'b3-role-release-token-4f8a2c9d';
const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-role-release-')));

test.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

const ROLE_KEYS = {
  supervisorBuildKey: 'supervisorKey0000000001',
  apiBuildKey: 'apiBuildKey000000000001',
  webBuildKey: 'webBuildKey000000000001',
  runnerBuildKey: 'runnerBuildKey000000001',
  releaseBuildKey: 'releaseBuildKey0000001',
};
const DEPS_KEY = 'depsKey000000000000001';
const NODE_VERSION = '26.13.0';
const PLATFORM = 'darwin';
const ARCH = 'arm64';
const NODE_KEY = nodeKeyFor(NODE_VERSION, PLATFORM, ARCH);
const MANIFEST_BUILD_ID = 'desktop@0.2.4';
const BUILT_AT = '2026-01-02T00:00:00.000Z';
const ANCHOR_NAME = releaseDirName(MANIFEST_BUILD_ID, PLATFORM, ARCH, ROLE_KEYS.releaseBuildKey);
const API_NAME = apiDirName(MANIFEST_BUILD_ID, PLATFORM, ARCH, ROLE_KEYS.apiBuildKey, ROLE_KEYS.releaseBuildKey);
const WEB_NAME = webDirName(ROLE_KEYS.webBuildKey);

const MANIFEST: ReleaseManifest = (() => {
  const manifest = createReleaseManifest({
    buildId: MANIFEST_BUILD_ID,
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
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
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

interface RoleFixture {
  stateDir: string;
  anchorDir: string;
  anchorEntry: string;
  apiDir: string;
  webDir: string;
  target: RollbackTarget;
}

function makeRoleFixture(name: string): RoleFixture {
  const stateDir = path.join(tempRoot, nextName(name));
  fs.mkdirSync(stateDir, { recursive: true });
  writeLegacy(stateDir);
  const runtimeRoot = path.join(stateDir, 'runtime');
  const anchorDir = path.join(runtimeRoot, ANCHOR_NAME);
  copyServerTree(path.join(anchorDir, 'server'));
  fs.mkdirSync(path.join(anchorDir, 'web', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(anchorDir, 'web', 'dist', 'index.html'), '<html></html>');
  writeJson(path.join(anchorDir, '.hermit-runtime.json'), {
    format: 1,
    buildKey: ROLE_KEYS.releaseBuildKey,
    depsKey: DEPS_KEY,
    buildId: MANIFEST_BUILD_ID,
    platform: PLATFORM,
    arch: ARCH,
    builtAt: BUILT_AT,
    launcher: 'node',
    nodeKey: NODE_KEY,
    nodeVersion: NODE_VERSION,
  });
  writeJson(path.join(anchorDir, RELEASE_MARKER_FILE), MANIFEST);

  const apiDir = path.join(runtimeRoot, 'api', API_NAME);
  copyServerTree(path.join(apiDir, 'server'));
  writeJson(path.join(apiDir, '.hermit-runtime.json'), {
    format: 1,
    role: 'api',
    apiBuildKey: ROLE_KEYS.apiBuildKey,
    depsKey: DEPS_KEY,
    nodeKey: NODE_KEY,
    buildId: MANIFEST_BUILD_ID,
    appVersion: '0.2.4',
    builtAt: BUILT_AT,
    releaseBuildKey: ROLE_KEYS.releaseBuildKey,
    platform: PLATFORM,
    arch: ARCH,
    nodeVersion: NODE_VERSION,
  });

  const webDir = path.join(runtimeRoot, 'web', WEB_NAME);
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, 'index.html'), '<html></html>');

  return {
    stateDir,
    anchorDir,
    anchorEntry: path.join(anchorDir, 'server', 'src', 'index.ts'),
    apiDir,
    webDir,
    target: {
      releaseAnchor: `runtime/${ANCHOR_NAME}`,
      releaseBuildKey: ROLE_KEYS.releaseBuildKey,
      buildId: MANIFEST_BUILD_ID,
      apiDir: `runtime/api/${API_NAME}`,
      webDir: `runtime/web/${WEB_NAME}`,
    },
  };
}

function roleRecordedRelease(fx: RoleFixture): Record<string, unknown> {
  return {
    releaseAnchor: fx.anchorDir,
    releaseBuildKey: ROLE_KEYS.releaseBuildKey,
    buildId: MANIFEST_BUILD_ID,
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

interface PreviousOptions {
  target?: RollbackTarget | null;
  trial?: Record<string, unknown> | null;
  apiPid?: number;
  apiBootId?: string;
  activeRelease?: Record<string, unknown>;
}

function writePreviousState(fx: RoleFixture, options: PreviousOptions = {}): Record<string, unknown> {
  const dead = deadPid();
  const state: Record<string, unknown> = {
    version: 1,
    owner: { pid: dead, bootId: 'previousboot1', startedAt: '2026-01-01T00:00:00.000Z' },
    supervisorBuildKey: ROLE_KEYS.supervisorBuildKey,
    activeRelease: options.activeRelease ?? roleRecordedRelease(fx),
    api: {
      apiBootId: options.apiBootId ?? 'oldapiboot0001',
      pid: options.apiPid ?? dead,
      buildKey: ROLE_KEYS.apiBuildKey,
      state: 'ready',
      rollbackTarget: options.target ?? null,
      startedAt: '2026-01-01T00:00:01.000Z',
    },
    runners: [],
    nextGeneration: 2,
    writeLease: { epoch: 0, state: 'free', holder: null },
    attempt: null,
    trial: options.trial ?? null,
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: 'run/ipc-old0000000000.sock',
    apiSocketPath: null,
  };
  writeJson(path.join(fx.stateDir, 'runtime', 'supervisor.json'), state);
  return state;
}

interface Spawned {
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
}

interface SpawnOptions {
  roleFlag?: boolean;
  roleLayout?: boolean;
  extraEnv?: Record<string, string | undefined>;
}

function spawnSupervisor(fx: RoleFixture, port: number, options: SpawnOptions = {}): Spawned {
  const args = ['--import', 'tsx', fx.anchorEntry, ...(options.roleFlag ? ['--role=supervisor'] : [])];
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

async function waitHealthy(
  port: number,
  options: { requireApi?: boolean; timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  const requireApi = options.requireApi !== false;
  const deadline = Date.now() + (options.timeoutMs ?? 40_000);
  let last: Record<string, unknown> | null = null;
  while (Date.now() < deadline) {
    const health = await fetchHealth(port);
    if (health) {
      last = health;
      const api = health.api as Record<string, unknown> | undefined;
      if (!requireApi || api?.available === true) return health;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`supervisor did not become healthy: ${JSON.stringify(last)}`);
}

interface StopResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

async function stopViaApi(port: number, spawned: Spawned): Promise<StopResult> {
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

function apiLog(fx: RoleFixture, apiBootId: string): string {
  return path.join(fx.stateDir, 'logs', `api-${apiBootId}.jsonl`);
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

function cmdlineOf(pid: number): string {
  return processIdentityOf(pid)?.command ?? '';
}

interface WorkerHandle {
  child: ChildProcess;
  result: Promise<{ code: number | null; out: string; err: string }>;
  out: () => string;
}

function startWorker(args: string[]): WorkerHandle {
  const child = spawn(process.execPath, ['--import', 'tsx', workerPath, ...args], {
    cwd: serverRoot,
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    out += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    err += chunk.toString();
  });
  const result = new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`worker timed out: ${args.join(' ')}\nout:\n${out}\nerr:\n${err}`));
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
  result.catch(() => undefined);
  return { child, result, out: () => out };
}

test('F4a role anchor: health/server.json identity, role API entry, stop ordering and no gc.lock', {
  timeout: 120_000,
}, async () => {
  const fx = makeRoleFixture('role-identity');
  const port = await freePort();
  const spawned = spawnSupervisor(fx, port, { roleLayout: true });
  try {
    const health = await waitHealthy(port);
    assert.equal(health.version, '0.2.4');
    assert.equal(health.buildId, MANIFEST_BUILD_ID);
    assert.equal(health.runtimeBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(health.runtimeBuiltAt, BUILT_AT);
    assert.equal(health.runtimePlatform, PLATFORM);
    assert.equal(health.runtimeArch, ARCH);
    assert.equal(health.runtimeLauncher, 'node');
    assert.equal(health.pid, spawned.child.pid);
    assert.equal(typeof health.bootId, 'string');
    const bootId = health.bootId as string;
    const sup = health.supervisor as Record<string, unknown>;
    assert.equal(sup.pid, spawned.child.pid);
    assert.equal(sup.bootId, bootId);
    assert.equal(sup.buildKey, ROLE_KEYS.supervisorBuildKey);
    const apiView = health.api as Record<string, unknown>;
    assert.equal(apiView.available, true);
    assert.equal(apiView.buildKey, ROLE_KEYS.apiBuildKey);
    assert.equal(typeof apiView.pid, 'number');
    assert.deepEqual(health.runners, []);
    const apiPid = apiView.pid as number;
    const apiBootId = apiView.bootId as string;

    const serverJson = readJson<Record<string, unknown>>(path.join(fx.stateDir, 'server.json'));
    assert.equal(serverJson.version, health.version);
    assert.equal(serverJson.buildId, health.buildId);
    assert.equal(serverJson.runtimeBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(serverJson.runtimeBuiltAt, BUILT_AT);
    assert.equal(serverJson.runtimePlatform, PLATFORM);
    assert.equal(serverJson.runtimeArch, ARCH);
    assert.equal(serverJson.runtimeLauncher, 'node');
    assert.equal(serverJson.pid, spawned.child.pid);
    assert.equal(serverJson.bootId, bootId);
    assert.deepEqual(serverJson.supervisor, { pid: spawned.child.pid, bootId, buildKey: ROLE_KEYS.supervisorBuildKey });
    assert.deepEqual(serverJson.api, { pid: apiPid, bootId: apiBootId, buildKey: ROLE_KEYS.apiBuildKey });

    const state = parseSupervisorState(readJson(path.join(fx.stateDir, 'runtime', 'supervisor.json')));
    assert.ok(state);
    assert.equal(state.supervisorBuildKey, ROLE_KEYS.supervisorBuildKey);
    assert.equal(state.activeRelease.releaseAnchor, fx.anchorDir);
    assert.equal(state.activeRelease.apiDir, fx.apiDir);
    assert.equal(state.activeRelease.webDir, fx.webDir);
    assert.equal(state.activeRelease.releaseBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(state.activeRelease.buildId, MANIFEST_BUILD_ID);
    assert.equal(state.activeRelease.runtimeBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(state.api?.buildKey, ROLE_KEYS.apiBuildKey);
    assert.equal(state.api?.rollbackTarget, null);

    const supCmd = cmdlineOf(spawned.child.pid as number);
    assert.ok(supCmd.includes(fx.anchorEntry), `supervisor cmdline: ${supCmd}`);
    assert.equal(/\s--role=supervisor(\s|$)/.test(supCmd), false);
    const apiCmd = cmdlineOf(apiPid);
    assert.ok(apiCmd.includes(path.join(fx.apiDir, 'server', 'src', 'roles', 'api-main.ts')), apiCmd);
    assert.ok(apiCmd.includes('--role=api'), apiCmd);
    assert.ok(apiCmd.includes('--import') && apiCmd.includes('tsx'), apiCmd);
    assert.equal(apiCmd.includes(path.join(fx.anchorDir, 'server', 'src', 'roles', 'api-main.ts')), false);

    assert.equal(fs.existsSync(gcLockFile(fx.stateDir)), false, 'no rollbackTarget keeps gc.lock absent');

    const beforeStop = readLogLines(supervisorLog(fx, bootId));
    const started = events(beforeStop, 'supervisor_started')[0];
    assert.ok(started?.data);
    assert.equal(started.data.reason, 'legacy_entry_bootstrap');
    assert.equal(started.data.buildKey, ROLE_KEYS.supervisorBuildKey);
    assert.equal(started.data.supervisorBuildKey, ROLE_KEYS.supervisorBuildKey);
    assert.equal(started.data.releaseBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(started.data.apiBuildKey, ROLE_KEYS.apiBuildKey);
    assert.equal(started.data.runtimeBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(started.data.activeReleasePath, 'b_release');
    for (const field of ['supervisorBuildKey', 'releaseBuildKey', 'apiBuildKey', 'runtimeBuildKey']) {
      assert.equal(String(started.data[field]).includes('/'), false, `${field} must be relative identity`);
      assert.equal(String(started.data[field]).includes(fx.stateDir), false);
    }

    const stopResult = await stopViaApi(port, spawned);
    assert.equal(stopResult.code, 0, stopResult.stderr);
    assert.equal(fs.existsSync(path.join(fx.stateDir, 'server.json')), false);
    assert.equal(fs.existsSync(gcLockFile(fx.stateDir)), false);

    const supLines = readLogLines(supervisorLog(fx, bootId));
    const stopRequestedIndex = supLines.findIndex((line) => line.msg === 'server_stop_requested');
    const apiExitedIndex = supLines.findIndex((line) => line.msg === 'api_exited');
    const stoppedIndex = supLines.findIndex((line) => line.msg === 'supervisor_stopped');
    assert.ok(stopRequestedIndex >= 0 && apiExitedIndex > stopRequestedIndex);
    assert.ok(stoppedIndex > apiExitedIndex);
    assert.equal(events(supLines, 'server_stop_requested')[0]?.data?.reason, 'switch');
    assert.equal(events(supLines, 'server_stop_requested')[0]?.data?.intent, 'switch');
    const exitedEvent = events(supLines, 'api_exited')[0];
    assert.equal(exitedEvent?.data?.role, 'api');
    assert.equal(exitedEvent?.data?.apiPid, apiPid);
    assert.equal(exitedEvent?.data?.reason, 'requested');
    const stopped = events(supLines, 'supervisor_stopped')[0];
    assert.ok(stopped?.data);
    assert.equal(stopped.data.reason, 'switch');
    assert.equal(stopped.data.result, 'stopped');
    assert.equal(stopped.data.supervisorBuildKey, ROLE_KEYS.supervisorBuildKey);
    assert.equal(stopped.data.releaseBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(stopped.data.apiBuildKey, ROLE_KEYS.apiBuildKey);
    for (const field of ['supervisorBuildKey', 'releaseBuildKey', 'apiBuildKey']) {
      assert.equal(String(stopped.data[field]).includes('/'), false);
      assert.equal(String(stopped.data[field]).includes(fx.stateDir), false);
    }

    const apiLines = readLogLines(apiLog(fx, apiBootId));
    const apiStopped = events(apiLines, 'server_stopped')[0];
    assert.ok(apiStopped, 'API log must contain server_stopped');
    assert.equal(apiLines[0]?.bindings?.role, 'api');
    assert.equal(apiStopped.bindings?.supervisorBootId, bootId);
    assert.equal(apiStopped.bindings?.role, 'api');
    // Cross-log stop ordering: request -> API stop -> API exit -> Supervisor stopped.
    const supRequested = events(supLines, 'server_stop_requested')[0];
    const supApiExited = events(supLines, 'api_exited')[0];
    const supStopped = events(supLines, 'supervisor_stopped')[0];
    assert.ok(supRequested && apiStopped && supApiExited && supStopped);
    assert.ok(Date.parse(supRequested.ts) <= Date.parse(apiStopped.ts) + 5);
    assert.ok(Date.parse(apiStopped.ts) <= Date.parse(supApiExited.ts) + 5);
    assert.ok(Date.parse(supApiExited.ts) <= Date.parse(supStopped.ts) + 5);
    await waitForAsync(() => !isPidAlive(apiPid), 3000);
  } finally {
    await cleanupSupervisor(spawned, fx.stateDir);
  }
});

test('carried rollbackTarget holds gc.lock under --role=supervisor and releases it on switch stop', {
  timeout: 120_000,
}, async () => {
  const fx = makeRoleFixture('role-gc-lock');
  writePreviousState(fx, { target: fx.target });
  const port = await freePort();
  const beforeSpawn = Date.now();
  const spawned = spawnSupervisor(fx, port, { roleFlag: true, roleLayout: true });
  try {
    const health = await waitHealthy(port);
    const bootId = health.bootId as string;
    assert.equal(
      events(readLogLines(supervisorLog(fx, bootId)), 'supervisor_started')[0]?.data?.reason,
      'role_supervisor',
    );

    const lock = readLockOwner(fx.stateDir);
    assert.ok(lock, 'gc.lock must exist while rollbackTarget is non-empty');
    assert.equal(lock.pid, spawned.child.pid);
    assert.ok(typeof lock.nonce === 'string' && lock.nonce.length > 0);
    const lockMode = fs.statSync(gcLockFile(fx.stateDir)).mode & 0o777;
    assert.equal(lockMode, 0o600);
    const startedAtMs = Date.parse(lock.startedAt);
    assert.ok(Number.isFinite(startedAtMs));
    const procStartMs = processIdentityOf(spawned.child.pid as number)?.startedAtMs ?? beforeSpawn - 1000;
    assert.ok(startedAtMs >= procStartMs, `startedAt ${lock.startedAt} predates process start ${procStartMs}`);
    assert.ok(startedAtMs >= beforeSpawn - 1000);

    const state = parseSupervisorState(readJson(path.join(fx.stateDir, 'runtime', 'supervisor.json')));
    assert.ok(state);
    assert.deepEqual(state.api?.rollbackTarget, fx.target);
    assert.equal(state.activeRelease.releaseBuildKey, ROLE_KEYS.releaseBuildKey);

    const linesBefore = readLogLines(supervisorLog(fx, bootId));
    const acquired = events(linesBefore, 'gc_lock_acquired')[0];
    assert.ok(acquired);
    assert.equal(acquired.data?.pid, spawned.child.pid);
    assert.equal(acquired.data?.result, 'acquired');

    const stop = await stopViaApi(port, spawned);
    assert.equal(stop.code, 0, stop.stderr);
    assert.equal(fs.existsSync(gcLockFile(fx.stateDir)), false, 'normal stop must release our nonce lock');
    const persisted = parseSupervisorState(readJson(path.join(fx.stateDir, 'runtime', 'supervisor.json')));
    assert.deepEqual(persisted?.api?.rollbackTarget, fx.target);

    const linesAfter = readLogLines(supervisorLog(fx, bootId));
    const released = events(linesAfter, 'gc_lock_released')[0];
    assert.equal(released?.data?.reason, 'switch');
    assert.equal(released?.data?.result, 'released');
    assert.equal(released?.data?.pid, spawned.child.pid);
  } finally {
    await cleanupSupervisor(spawned, fx.stateDir);
  }
});

test('invalid or unusable rollbackTarget is ignored with a warning and creates no gc.lock', {
  timeout: 120_000,
}, async () => {
  const badTargetFx = makeRoleFixture('role-bad-target');
  const missingKey = 'missingReleaseKey0001';
  const missingApiKey = 'missingApiKey00000001';
  const badTarget: RollbackTarget = {
    releaseAnchor: `runtime/${releaseDirName(MANIFEST_BUILD_ID, PLATFORM, ARCH, missingKey)}`,
    releaseBuildKey: missingKey,
    buildId: MANIFEST_BUILD_ID,
    apiDir: `runtime/api/${apiDirName(MANIFEST_BUILD_ID, PLATFORM, ARCH, missingApiKey, missingKey)}`,
    webDir: `runtime/web/${ROLE_KEYS.webBuildKey}`,
  };
  writePreviousState(badTargetFx, { target: badTarget });
  const port = await freePort();
  const spawned = spawnSupervisor(badTargetFx, port, { roleLayout: true });
  try {
    const health = await waitHealthy(port);
    const bootId = health.bootId as string;
    const lines = readLogLines(supervisorLog(badTargetFx, bootId));
    const invalid = events(lines, 'supervisor_state_invalid')[0];
    assert.equal(invalid?.level, 'warn');
    assert.equal(invalid?.data?.reason, 'rollback_anchor_missing');
    assert.equal(invalid?.data?.result, 'ignored');
    assert.equal(fs.existsSync(gcLockFile(badTargetFx.stateDir)), false);
    const state = parseSupervisorState(readJson(path.join(badTargetFx.stateDir, 'runtime', 'supervisor.json')));
    assert.equal(state?.api?.rollbackTarget, null);
    assert.equal(state?.supervisorBuildKey, ROLE_KEYS.supervisorBuildKey);
    assert.equal(events(lines, 'supervisor_started')[0]?.data?.activeReleasePath, 'b_release');
    const stop = await stopViaApi(port, spawned);
    assert.equal(stop.code, 0, stop.stderr);
  } finally {
    await cleanupSupervisor(spawned, badTargetFx.stateDir);
  }

  const corruptFx = makeRoleFixture('role-corrupt-state');
  writeJson(path.join(corruptFx.stateDir, 'runtime', 'supervisor.json'), {});
  fs.writeFileSync(path.join(corruptFx.stateDir, 'runtime', 'supervisor.json'), '{not json');
  const corruptPort = await freePort();
  const corruptSpawned = spawnSupervisor(corruptFx, corruptPort, { roleLayout: true });
  try {
    const health = await waitHealthy(corruptPort);
    const lines = readLogLines(supervisorLog(corruptFx, health.bootId as string));
    const invalid = events(lines, 'supervisor_state_invalid')[0];
    assert.equal(invalid?.level, 'warn');
    assert.equal(invalid?.data?.reason, 'state_invalid');
    assert.equal(invalid?.data?.result, 'ignored');
    assert.equal(fs.existsSync(gcLockFile(corruptFx.stateDir)), false);
    const state = parseSupervisorState(readJson(path.join(corruptFx.stateDir, 'runtime', 'supervisor.json')));
    assert.equal(state?.api?.rollbackTarget, null);
    const stop = await stopViaApi(corruptPort, corruptSpawned);
    assert.equal(stop.code, 0, stop.stderr);
  } finally {
    await cleanupSupervisor(corruptSpawned, corruptFx.stateDir);
  }
});

test('startup failure cleans its own gc.lock and restores the previous state', {
  timeout: 120_000,
}, async () => {
  const fx = makeRoleFixture('role-start-fail');
  const previous = writePreviousState(fx, { target: fx.target });
  const blocker: Server = createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not hermit"}');
  });
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (blocker.address() as AddressInfo).port;
  const spawned = spawnSupervisor(fx, port, { roleLayout: true, extraEnv: { HERMIT_GC_LOCK_RETRY_MS: '100' } });
  try {
    const result = await exitOf(spawned, 40_000);
    assert.equal(result.code, 1, result.stderr);
    assert.equal(fs.existsSync(gcLockFile(fx.stateDir)), false, 'failed startup must not leave its gc.lock');
    const restored = parseSupervisorState(readJson(path.join(fx.stateDir, 'runtime', 'supervisor.json')));
    assert.deepEqual(restored, parseSupervisorState(previous));
    const logs = fs.readdirSync(path.join(fx.stateDir, 'logs')).filter((name) => name.startsWith('supervisor-'));
    const lines = readLogLines(path.join(fx.stateDir, 'logs', logs[0] as string));
    assert.equal(events(lines, 'gc_lock_acquired').length, 1);
    const released = events(lines, 'gc_lock_released')[0];
    assert.equal(released?.data?.reason, 'start_failed');
    assert.equal(released?.data?.result, 'released');
    assert.equal(events(lines, 'supervisor_start_failed')[0]?.data?.result, 'failed');
  } finally {
    await cleanupSupervisor(spawned, fx.stateDir);
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
});

test('SIGKILL keeps gc.lock; restart reclaims the dead owner and SIGTERM releases it', {
  timeout: 120_000,
}, async () => {
  const fx = makeRoleFixture('role-sigkill');
  writePreviousState(fx, { target: fx.target });
  const port = await freePort();
  const first = spawnSupervisor(fx, port, { roleLayout: true });
  let second: Spawned | null = null;
  try {
    const health = await waitHealthy(port);
    const firstBootId = health.bootId as string;
    const apiPid = (health.api as Record<string, unknown>).pid as number;
    const firstLock = readLockOwner(fx.stateDir);
    assert.ok(firstLock);
    assert.equal(firstLock.pid, first.child.pid);

    first.child.kill('SIGKILL');
    await exitOf(first, 10_000);
    try {
      process.kill(apiPid, 'SIGKILL');
    } catch {
      /* already gone */
    }
    await waitForAsync(() => !isPidAlive(apiPid), 5000);
    await waitForAsync(async () => (await fetchHealth(port)) === null, 5000);

    const staleLock = readLockOwner(fx.stateDir);
    assert.ok(staleLock, 'SIGKILL must leave the gc.lock behind');
    assert.equal(staleLock.pid, first.child.pid);
    assert.equal(staleLock.nonce, firstLock.nonce);
    assert.equal(isPidAlive(firstLock.pid), false);

    second = spawnSupervisor(fx, port, { roleLayout: true });
    const health2 = await waitHealthy(port);
    const secondBootId = health2.bootId as string;
    assert.notEqual(secondBootId, firstBootId);
    const reclaimed = readLockOwner(fx.stateDir);
    assert.ok(reclaimed);
    assert.equal(reclaimed.pid, second.child.pid);
    assert.notEqual(reclaimed.nonce, staleLock.nonce);
    const lines2 = readLogLines(supervisorLog(fx, secondBootId));
    assert.equal(events(lines2, 'gc_lock_acquired').length, 1);
    assert.equal(events(lines2, 'supervisor_state_invalid').length, 0);

    second.child.kill('SIGTERM');
    const result = await exitOf(second, 20_000);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(fs.existsSync(gcLockFile(fx.stateDir)), false, 'SIGTERM stop must release our gc.lock');
    const linesFinal = readLogLines(supervisorLog(fx, secondBootId));
    assert.equal(events(linesFinal, 'server_stop_requested')[0]?.data?.reason, 'SIGTERM');
    const released = events(linesFinal, 'gc_lock_released')[0];
    assert.equal(released?.data?.reason, 'SIGTERM');
    assert.equal(released?.data?.result, 'released');
  } finally {
    await cleanupSupervisor(first, fx.stateDir);
    if (second) await cleanupSupervisor(second, fx.stateDir);
  }
});

test('live gc.lock is not stolen, startup stays unblocked and retries until free', {
  timeout: 120_000,
}, async () => {
  const fx = makeRoleFixture('role-lock-busy');
  writePreviousState(fx, { target: fx.target });
  const worker = startWorker(['hold', path.join(fx.stateDir, 'runtime')]);
  const port = await freePort();
  let spawned: Spawned | null = null;
  try {
    await waitForAsync(() => worker.out().includes('__ACQUIRED__'), 20_000);
    const workerLock = readLockOwner(fx.stateDir);
    assert.ok(workerLock);
    assert.equal(workerLock.pid, worker.child.pid);
    const foreignOwnerText = fs.readFileSync(gcLockFile(fx.stateDir), 'utf8');

    spawned = spawnSupervisor(fx, port, {
      roleLayout: true,
      extraEnv: { HERMIT_GC_LOCK_RETRY_MS: '100' },
    });
    const health = await waitHealthy(port);
    const bootId = health.bootId as string;
    assert.equal(fs.readFileSync(gcLockFile(fx.stateDir), 'utf8'), foreignOwnerText, 'live foreign lock untouched');
    const busyLines = readLogLines(supervisorLog(fx, bootId));
    const busy = events(busyLines, 'gc_lock_busy');
    assert.equal(busy.length, 1);
    assert.equal(busy[0]?.level, 'warn');
    assert.equal(busy[0]?.data?.reason, 'lock_busy');
    assert.equal(busy[0]?.data?.result, 'deferred');
    assert.equal(events(busyLines, 'gc_lock_acquired').length, 0);

    worker.child.stdin?.write('release\n');
    const workerExit = await worker.result;
    assert.equal(workerExit.code, 0, workerExit.err);
    await waitForAsync(() => readLockOwner(fx.stateDir)?.pid === spawned?.child.pid, 10_000);
    const acquiredOwner = readLockOwner(fx.stateDir);
    assert.ok(acquiredOwner);
    assert.equal(acquiredOwner.pid, spawned.child.pid);
    await waitForAsync(() => events(readLogLines(supervisorLog(fx, bootId)), 'gc_lock_acquired').length === 1, 5000);
    const acquired = events(readLogLines(supervisorLog(fx, bootId)), 'gc_lock_acquired')[0];
    assert.equal(acquired?.data?.retried, true);

    const stop = await stopViaApi(port, spawned);
    assert.equal(stop.code, 0, stop.stderr);
    assert.equal(fs.existsSync(gcLockFile(fx.stateDir)), false);
  } finally {
    try {
      if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    if (spawned) await cleanupSupervisor(spawned, fx.stateDir);
  }
});

test('previous.trial settles dead, mismatched, stopped, and live-verified trials', {
  timeout: 180_000,
}, async () => {
  const decoys: ChildProcess[] = [];
  const startDecoy = (args: string[]): ChildProcess => {
    const child = spawn(process.execPath, args, { stdio: 'ignore' });
    decoys.push(child);
    return child;
  };
  try {
    // 1. Dead trial pid.
    {
      const fx = makeRoleFixture('trial-dead');
      const trialPid = deadPid();
      writePreviousState(fx, {
        trial: {
          attemptId: 'attempt-dead',
          targetApiBuildKey: 'oldApiKey0000000001',
          state: 'ready',
          startedAt: '2026-01-01T00:00:00.000Z',
          pid: trialPid,
          apiBootId: 'trialbootdead01',
        },
      });
      const port = await freePort();
      const spawned = spawnSupervisor(fx, port, { roleLayout: true });
      try {
        const health = await waitHealthy(port);
        const state = parseSupervisorState(readJson(path.join(fx.stateDir, 'runtime', 'supervisor.json')));
        const trial = state?.trial as Record<string, unknown> | null;
        assert.equal(trial?.state, 'stopped');
        assert.equal(trial?.reason, 'trial_takeover');
        assert.equal(typeof trial?.endedAt, 'string');
        assert.equal(trial?.attemptId, 'attempt-dead');
        assert.equal(trial?.targetApiBuildKey, 'oldApiKey0000000001');
        assert.equal(trial?.pid, trialPid);
        assert.equal(trial?.apiBootId, 'trialbootdead01');
        const lines = readLogLines(supervisorLog(fx, health.bootId as string));
        const settled = events(lines, 'api_trial_failed').find((line) => line.data?.reason === 'trial_takeover');
        assert.equal(settled?.data?.result, 'stopped');
        assert.equal(settled?.data?.attemptId, 'attempt-dead');
        assert.equal(settled?.data?.apiPid, trialPid);
        assert.equal(fs.existsSync(gcLockFile(fx.stateDir)), false);
        const stop = await stopViaApi(port, spawned);
        assert.equal(stop.code, 0, stop.stderr);
      } finally {
        await cleanupSupervisor(spawned, fx.stateDir);
      }
    }

    // 2. Identity mismatch trial: settled but the decoy process is never signalled.
    {
      const fx = makeRoleFixture('trial-mismatch');
      const decoy = startDecoy(['-e', 'setInterval(() => {}, 1000);']);
      assert.ok(decoy.pid);
      writePreviousState(fx, {
        trial: {
          attemptId: 'attempt-mismatch',
          targetApiBuildKey: 'oldApiKey0000000002',
          state: 'starting',
          startedAt: '2026-01-01T00:00:00.000Z',
          pid: decoy.pid,
          apiBootId: 'trialbootmism01',
        },
      });
      const port = await freePort();
      const spawned = spawnSupervisor(fx, port, { roleLayout: true });
      try {
        const health = await waitHealthy(port);
        const state = parseSupervisorState(readJson(path.join(fx.stateDir, 'runtime', 'supervisor.json')));
        const trial = state?.trial as Record<string, unknown> | null;
        assert.equal(trial?.state, 'stopped');
        assert.equal(trial?.reason, 'trial_takeover');
        assert.equal(trial?.attemptId, 'attempt-mismatch');
        assert.equal(isPidAlive(decoy.pid as number), true, 'mismatched trial pid must not be signalled');
        const lines = readLogLines(supervisorLog(fx, health.bootId as string));
        assert.equal(
          events(lines, 'api_trial_failed').some((line) => line.data?.reason === 'trial_takeover'),
          true,
        );
        assert.equal(
          events(lines, 'api_residual_cleanup').some((line) => line.data?.result === 'skipped'),
          true,
        );
        const stop = await stopViaApi(port, spawned);
        assert.equal(stop.code, 0, stop.stderr);
      } finally {
        await cleanupSupervisor(spawned, fx.stateDir);
      }
    }

    // 3. Already-stopped trial is idempotent (no rewrite, no duplicate log).
    {
      const fx = makeRoleFixture('trial-stopped');
      const trialPid = deadPid();
      const recorded = {
        attemptId: 'attempt-prior',
        targetApiBuildKey: 'oldApiKey0000000003',
        state: 'stopped',
        startedAt: '2026-01-01T00:00:00.000Z',
        endedAt: '2026-01-01T00:00:02.000Z',
        reason: 'prior_stop',
        pid: trialPid,
        apiBootId: 'trialbootstop01',
      };
      writePreviousState(fx, { trial: recorded });
      const port = await freePort();
      const spawned = spawnSupervisor(fx, port, { roleLayout: true });
      try {
        const health = await waitHealthy(port);
        const state = parseSupervisorState(readJson(path.join(fx.stateDir, 'runtime', 'supervisor.json')));
        assert.deepEqual(state?.trial, recorded);
        const lines = readLogLines(supervisorLog(fx, health.bootId as string));
        assert.equal(
          events(lines, 'api_trial_failed').some((line) => line.data?.reason === 'trial_takeover'),
          false,
        );
        const stop = await stopViaApi(port, spawned);
        assert.equal(stop.code, 0, stop.stderr);
      } finally {
        await cleanupSupervisor(spawned, fx.stateDir);
      }
    }

    // 4. Live identity-verified trial is terminated, then settled to stopped.
    {
      const fx = makeRoleFixture('trial-live');
      const scriptDir = path.join(tempRoot, nextName('hermit-trial-live'));
      const scriptPath = path.join(scriptDir, 'server', 'src', 'index.ts');
      fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
      fs.writeFileSync(scriptPath, 'setInterval(() => {}, 1000);\n');
      const live = startDecoy([scriptPath, '--role=api']);
      assert.ok(live.pid);
      writePreviousState(fx, {
        trial: {
          attemptId: 'attempt-live',
          targetApiBuildKey: 'oldApiKey0000000004',
          state: 'ready',
          startedAt: '2026-01-01T00:00:00.000Z',
          pid: live.pid,
          apiBootId: 'trialbootlive01',
        },
      });
      const port = await freePort();
      const spawned = spawnSupervisor(fx, port, { roleLayout: true });
      try {
        const health = await waitHealthy(port);
        const state = parseSupervisorState(readJson(path.join(fx.stateDir, 'runtime', 'supervisor.json')));
        const trial = state?.trial as Record<string, unknown> | null;
        assert.equal(trial?.state, 'stopped');
        assert.equal(trial?.reason, 'trial_takeover');
        assert.equal(typeof trial?.endedAt, 'string');
        assert.equal(trial?.attemptId, 'attempt-live');
        assert.equal(trial?.pid, live.pid);
        assert.equal(isPidAlive(live.pid as number), false, 'live verified trial must be terminated');
        const lines = readLogLines(supervisorLog(fx, health.bootId as string));
        const settled = events(lines, 'api_trial_failed').find(
          (line) => line.data?.reason === 'trial_takeover' && line.data?.apiPid === live.pid,
        );
        assert.equal(settled?.data?.result, 'stopped');
        const stop = await stopViaApi(port, spawned);
        assert.equal(stop.code, 0, stop.stderr);
      } finally {
        await cleanupSupervisor(spawned, fx.stateDir);
      }
    }
  } finally {
    for (const child of decoys) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }
});

test('F4a off keeps P2a placeholder identity and ignores pre-existing role layout and target', {
  timeout: 120_000,
}, async () => {
  // Plain F4a-off start with role dirs and release manifest present: the
  // legacy layout and placeholder keys must stay exactly as P2a.
  const fx = makeRoleFixture('role-off');
  const port = await freePort();
  const spawned = spawnSupervisor(fx, port, { roleLayout: false });
  try {
    const health = await waitHealthy(port);
    const bootId = health.bootId as string;
    assert.equal(health.version, '0.2.4');
    assert.equal(health.buildId, MANIFEST_BUILD_ID);
    assert.equal(health.runtimeBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(health.runtimeBuiltAt, BUILT_AT);
    assert.equal(health.runtimePlatform, PLATFORM);
    assert.equal(health.runtimeArch, ARCH);
    assert.equal(health.runtimeLauncher, 'node');
    const sup = health.supervisor as Record<string, unknown>;
    assert.equal(sup.buildKey, ROLE_KEYS.releaseBuildKey);
    const apiView = health.api as Record<string, unknown>;
    assert.equal(apiView.available, true);
    assert.equal(apiView.buildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(apiView.buildKey === ROLE_KEYS.apiBuildKey, false);
    const apiPid = apiView.pid as number;
    assert.equal(typeof apiView.bootId, 'string');

    const serverJson = readJson<Record<string, unknown>>(path.join(fx.stateDir, 'server.json'));
    assert.equal(serverJson.runtimeBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.deepEqual(serverJson.supervisor, {
      pid: spawned.child.pid,
      bootId,
      buildKey: ROLE_KEYS.releaseBuildKey,
    });
    assert.equal((serverJson.api as Record<string, unknown>).buildKey, ROLE_KEYS.releaseBuildKey);

    const state = parseSupervisorState(readJson(path.join(fx.stateDir, 'runtime', 'supervisor.json')));
    assert.equal(state?.supervisorBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(state?.activeRelease.apiDir, fx.anchorDir);
    assert.equal(state?.activeRelease.webDir, path.join(fx.anchorDir, 'web', 'dist'));
    assert.equal(state?.activeRelease.releaseBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(state?.api?.buildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(state?.api?.rollbackTarget, null);
    assert.equal(fs.existsSync(gcLockFile(fx.stateDir)), false);

    const lines = readLogLines(supervisorLog(fx, bootId));
    const started = events(lines, 'supervisor_started')[0];
    assert.equal(started?.data?.activeReleasePath, 'b_legacy');
    assert.equal(started?.data?.supervisorBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(started?.data?.apiBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(started?.data?.releaseBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(events(lines, 'gc_lock_acquired').length, 0);

    const apiCmd = cmdlineOf(apiPid);
    assert.ok(apiCmd.includes(path.join(fx.anchorDir, 'server', 'src', 'roles', 'api-main.ts')), apiCmd);
    assert.equal(apiCmd.includes(path.join(fx.apiDir, 'server', 'src', 'roles', 'api-main.ts')), false);

    const stop = await stopViaApi(port, spawned);
    assert.equal(stop.code, 0, stop.stderr);
    assert.equal(fs.existsSync(gcLockFile(fx.stateDir)), false);
  } finally {
    await cleanupSupervisor(spawned, fx.stateDir);
  }

  // F4a off with a recorded non-null target: state is conservatively ignored
  // with a warning, no gc.lock is taken and the legacy layout is used.
  const targetFx = makeRoleFixture('role-off-target');
  writePreviousState(targetFx, { target: targetFx.target });
  const targetPort = await freePort();
  const targetSpawned = spawnSupervisor(targetFx, targetPort, { roleLayout: false });
  try {
    const health = await waitHealthy(targetPort);
    const lines = readLogLines(supervisorLog(targetFx, health.bootId as string));
    const invalid = events(lines, 'supervisor_state_invalid')[0];
    assert.equal(invalid?.level, 'warn');
    assert.equal(invalid?.data?.reason, 'rollback_target_requires_role_layout');
    assert.equal(invalid?.data?.result, 'ignored');
    assert.equal(fs.existsSync(gcLockFile(targetFx.stateDir)), false);
    const state = parseSupervisorState(readJson(path.join(targetFx.stateDir, 'runtime', 'supervisor.json')));
    assert.equal(state?.api?.rollbackTarget, null);
    assert.equal(state?.supervisorBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(state?.activeRelease.apiDir, targetFx.anchorDir);
    assert.equal(events(lines, 'supervisor_started')[0]?.data?.activeReleasePath, 'b_legacy');
    assert.equal(events(lines, 'gc_lock_acquired').length, 0);
    const stop = await stopViaApi(targetPort, targetSpawned);
    assert.equal(stop.code, 0, stop.stderr);
  } finally {
    await cleanupSupervisor(targetSpawned, targetFx.stateDir);
  }
});
