/**
 * Runs one isolated `LocalServer` scenario in a child process via tsx so that
 * Node's module resolution (`.js` -> `.ts`) and the desktop imports work
 * without Electron. The parent test spawns this with:
 *
 *   HERMIT_DESKTOP_HOME=<tmp> HERMIT_DESKTOP_PORT=<free port>
 *   HERMIT_DESKTOP_STAGE_DIR=<repo>/server
 *
 * `HERMIT_DESKTOP_STAGE_DIR` is the stage's `server/` directory; the stage root
 * is `dirname(stageServerDir)` and the portable layout addresses Node as
 * `dirname(stageServerDir)/node` (`stage/node`, not packaged yet).
 *
 * and reads the single `__RESULT__ <json>` line. Every process started here
 * is tracked and killed on the way out; nothing touches the real state dir.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DESKTOP_LOG_FILE,
  HERMIT_HOME,
  INSTANCE_FILE,
  PORT,
  STOP_MARKER_FILE,
  TOKEN_FILE,
} from '../../../desktop/electron/paths.js';
import { initDesktopLog } from '../../../desktop/electron/log.js';
import { LocalServer } from '../../../desktop/electron/localServer.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const serverRoot = path.join(repoRoot, 'server');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const cleanupPids = new Set<number>();

function track(pid: number | undefined): number | undefined {
  if (typeof pid === 'number' && pid > 0) cleanupPids.add(pid);
  return pid;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function killQuietly(pid: number, signal: NodeJS.Signals = 'SIGKILL'): void {
  try {
    process.kill(pid, signal);
  } catch {
    /* gone */
  }
}

function identityOf(pid: number): { startToken: string; command: string } | null {
  try {
    const raw = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,command='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim();
    // ps pads single-digit days with two spaces (`Jan  1`); parse lstart as a
    // whole so the separator spaces stay out of the token.
    const match = /^(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(raw);
    if (!match) return null;
    return { startToken: match[1].replace(/\s+/g, ' ').trim(), command: match[2].trim() };
  } catch {
    return null;
  }
}

function readDesktopLog(): Array<Record<string, unknown>> {
  if (!existsSync(DESKTOP_LOG_FILE)) return [];
  const lines = readFileSync(DESKTOP_LOG_FILE, 'utf8').split('\n');
  const events: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed) as Record<string, unknown>);
    } catch {
      /* ignore non-JSON */
    }
  }
  return events;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function serverChildEnv(port: number, owner = 'cli'): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ['NODE_TEST_CONTEXT', 'HERMIT_LOG_LEVEL', 'HERMIT_TOKEN', 'ELECTRON_RUN_AS_NODE']) delete env[key];
  env.PORT = String(port);
  env.HOST = '127.0.0.1';
  env.HERMIT_STATE_DIR = HERMIT_HOME;
  env.HERMIT_DATA_DIR = HERMIT_HOME;
  env.HERMIT_CONFIG_FILE = path.join(HERMIT_HOME, 'config.json');
  env.HERMIT_OWNER = owner;
  env.HERMIT_TERMINAL_DISABLED = '1';
  env.CLAUDE_CONFIG_DIR = path.join(HERMIT_HOME, 'claude');
  env.CODEX_HOME = path.join(HERMIT_HOME, 'codex');
  return env;
}

function spawnNodeScript(script: string, env: NodeJS.ProcessEnv, cwd = serverRoot): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', script], {
    cwd,
    env,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  child.unref();
  track(child.pid);
  return child;
}

function startRealServer(port: number, owner = 'cli'): ChildProcess {
  return spawnNodeScript(path.join(serverRoot, 'src', 'index.ts'), serverChildEnv(port, owner), serverRoot);
}

function startSupervisedServer(port: number, owner = 'cli'): ChildProcess {
  const env = serverChildEnv(port, owner);
  env.HERMIT_SUPERVISOR = '1';
  env.HERMIT_RUNNER_STORAGE = '1';
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', path.join(serverRoot, 'src', 'index.ts'), '--role=supervisor'],
    { cwd: serverRoot, env, stdio: ['ignore', 'ignore', 'ignore'] },
  );
  child.unref();
  track(child.pid);
  return child;
}

interface SupervisedHealth {
  pid?: number;
  bootId?: string;
  activeRuns?: number;
  activeTasks?: number;
  supervisor?: { pid?: number; bootId?: string; buildKey?: string };
  api?: { pid?: number; bootId?: string; buildKey?: string; available?: boolean };
}

async function fetchSupervisedHealth(port: number): Promise<SupervisedHealth | null> {
  let token = '';
  try {
    token = readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {
    return null;
  }
  if (!token) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1000),
    });
    if (!response.ok) return null;
    return (await response.json()) as SupervisedHealth;
  } catch {
    return null;
  }
}

async function waitSupervisedHealthy(port: number, timeoutMs = 30_000): Promise<SupervisedHealth> {
  const deadline = Date.now() + timeoutMs;
  let last = 'not ready';
  while (Date.now() < deadline) {
    const health = await fetchSupervisedHealth(port);
    if (health && health.supervisor?.pid && health.api?.available === true && typeof health.api.pid === 'number') {
      track(health.api.pid);
      return health;
    }
    last = health ? `api unavailable: ${JSON.stringify(health.api ?? null)}` : 'no health';
    await sleep(120);
  }
  throw new Error(`supervised server did not become healthy: ${last}`);
}

function processCommandLine(pid: number): string {
  return identityOf(pid)?.command ?? '';
}

async function waitRealServerHealthy(port: number, timeoutMs = 20_000): Promise<{ token: string }> {
  const deadline = Date.now() + timeoutMs;
  let last = 'no attempt';
  while (Date.now() < deadline) {
    try {
      const token = readFileSync(TOKEN_FILE, 'utf8').trim();
      if (token) {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok) {
          const body = (await response.json()) as { app?: string };
          if (body.app === 'hermit') return { token };
        }
        last = `http ${response.status}`;
      } else {
        last = 'no token';
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(100);
  }
  throw new Error(`real server did not become healthy: ${last}`);
}

const FAKE_SERVER_SOURCE = `
import http from 'node:http';
import { appendFileSync, existsSync } from 'node:fs';
const port = Number(process.env.PORT);
const mode = process.env.FAKE_STOP_MODE || 'legacy';
const bootId = process.env.FAKE_BOOT_ID || '';
const signalLog = process.env.FAKE_SIGNAL_LOG || '';
const healthFlag = process.env.FAKE_HEALTH_FLAG || '';
const probeFailure = mode === 'meta-fail-busy' || mode === 'meta-timeout-busy' || mode === 'meta-error-busy';
const busyHealth = mode === 'legacy-busy' || probeFailure;
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const json = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === '/api/health') {
    if (healthFlag && existsSync(healthFlag)) return json(503, { error: 'unavailable' });
    return json(200, {
      app: 'hermit',
      pid: process.pid,
      ...(bootId ? { bootId } : {}),
      activeRuns: busyHealth ? 1 : 0,
      activeTasks: busyHealth ? 2 : 0,
      ...(mode === 'busy' ? { activeTerminals: 0 } : {}),
      ...(probeFailure ? { activeTerminals: 1 } : {}),
    });
  }
  if (url.pathname === '/api/meta') {
    if (mode === 'busy') return json(200, { capabilities: ['server_stop'] });
    if (mode === 'meta-fail-busy') return json(500, { error: 'internal' });
    if (mode === 'meta-error-busy') {
      req.socket.destroy();
      return;
    }
    if (mode === 'meta-timeout-busy') return;
    return json(404, { error: 'not found' });
  }
  if (url.pathname === '/api/server/stop' && req.method === 'POST') {
    if (mode === 'busy') {
      return json(409, {
        error: 'busy',
        code: 'server_busy',
        activeRuns: 1,
        activeTasks: 2,
        activeTerminals: 3,
      });
    }
    return json(404, { error: 'not found' });
  }
  return json(404, { error: 'not found' });
});
server.listen(port, '127.0.0.1');
const stop = (signal) => {
  if (signalLog) appendFileSync(signalLog, signal + '\\n');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
setInterval(() => {}, 1000);
`;

type FakeMode = 'legacy' | 'busy' | 'legacy-busy' | 'meta-fail-busy' | 'meta-timeout-busy' | 'meta-error-busy';

interface FakeOptions {
  mode?: FakeMode;
  bootId?: string;
  writeLock?: boolean;
  signalLog?: string;
  healthFlag?: string;
}

async function startFakeServer(
  port: number,
  options: FakeOptions = {},
): Promise<{ pid: number; processStart: string; startedAt: string }> {
  const script = path.join(HERMIT_HOME, 'fake', 'server', 'src', 'index.ts');
  mkdirSync(path.dirname(script), { recursive: true });
  writeFileSync(script, FAKE_SERVER_SOURCE, 'utf8');
  const env = serverChildEnv(port);
  env.FAKE_STOP_MODE = options.mode ?? 'legacy';
  if (options.bootId) env.FAKE_BOOT_ID = options.bootId;
  if (options.signalLog) env.FAKE_SIGNAL_LOG = options.signalLog;
  if (options.healthFlag) env.FAKE_HEALTH_FLAG = options.healthFlag;
  const child = spawn(process.execPath, ['--import', 'tsx', script], {
    cwd: serverRoot,
    env,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  child.unref();
  track(child.pid);
  if (!child.pid) throw new Error('fake server failed to spawn');
  const pid = child.pid;
  // Wait for the listener (and token/identity).
  const deadline = Date.now() + 10_000;
  let healthy = false;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(500) });
      if (response.ok) {
        healthy = true;
        break;
      }
    } catch {
      /* retry */
    }
    await sleep(100);
  }
  if (!healthy) throw new Error('fake server did not listen');
  // Ensure the probe's token exists.
  writeFileSync(TOKEN_FILE, 'fake-token', { mode: 0o600 });
  const identity = identityOf(pid);
  if (!identity) throw new Error('fake server identity unavailable');
  const startedAt = new Date().toISOString();
  const instance = {
    app: 'hermit',
    pid,
    port,
    version: '0.0.0',
    buildId: 'fake-build',
    owner: 'cli',
    logFile: '',
    processStart: identity.startToken,
    startedAt,
    ...(options.bootId ? { bootId: options.bootId } : {}),
  };
  writeFileSync(INSTANCE_FILE, JSON.stringify(instance));
  if (options.writeLock) {
    writeFileSync(
      path.join(HERMIT_HOME, 'instance.lock'),
      JSON.stringify({
        pid,
        bootId: options.bootId ?? 'fake-boot',
        startedAt,
        processStart: identity.startToken,
      }),
    );
  }
  return { pid, processStart: identity.startToken, startedAt };
}

async function waitDead(pid: number, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(100);
  }
  return !isAlive(pid);
}

function makeServer(
  overrides: { recovery?: ConstructorParameters<typeof LocalServer>[0]['recovery'] } = {},
): LocalServer {
  return new LocalServer({
    dev: false,
    envPath: process.env.PATH ?? '',
    buildId: 'build-harness',
    appVersion: '1.2.3',
    ...overrides,
  });
}

async function scenarioAdoptReal(): Promise<unknown> {
  const child = startRealServer(PORT);
  await waitRealServerHealthy(PORT);
  const externalPid = child.pid as number;
  const server = makeServer();
  const mode = await server.start();
  const health = await server.health();
  const runtimeExists = existsSync(path.join(HERMIT_HOME, 'runtime'));
  const result = await server.stop({ confirm: true });
  const dead = await waitDead(externalPid);
  return {
    mode,
    port: PORT,
    health,
    runtimeExists,
    stopResult: result,
    dead,
    modeAfter: server.mode,
    serverPid: externalPid,
    log: readDesktopLog(),
    marker: readJson(STOP_MARKER_FILE),
    markerMode: existsSync(STOP_MARKER_FILE) ? statSync(STOP_MARKER_FILE).mode & 0o777 : null,
  };
}

async function scenarioSpawnedStop(): Promise<unknown> {
  const server = makeServer();
  const mode = await server.start();
  const health = await server.health();
  const pid = health?.pid ?? null;
  if (pid) track(pid);
  const result = await server.stop({ confirm: true });
  await sleep(600);
  const aliveAfter = pid !== null ? isAlive(pid) : false;
  const runtimeRoot = path.join(HERMIT_HOME, 'runtime');
  const runtimeEntries = existsSync(runtimeRoot) ? readdirSync(runtimeRoot).filter((name) => name !== '.locks') : [];
  return {
    mode,
    port: PORT,
    health,
    stopResult: result,
    modeAfter: server.mode,
    aliveAfter,
    runtimeExists: runtimeEntries.length > 0,
    log: readDesktopLog(),
    marker: readJson(STOP_MARKER_FILE),
  };
}

async function scenarioConcurrentStop(): Promise<unknown> {
  const child = startRealServer(PORT);
  await waitRealServerHealthy(PORT);
  const externalPid = child.pid as number;
  const a = makeServer();
  const b = makeServer();
  const modeA = await a.start();
  const modeB = await b.start();
  const [resA, resB] = await Promise.all([a.stop({ confirm: true }), b.stop({ confirm: true })]);
  const dead = await waitDead(externalPid);
  return {
    modeA,
    modeB,
    port: PORT,
    resA,
    resB,
    dead,
    modeAAfter: a.mode,
    modeBAfter: b.mode,
    serverPid: externalPid,
    log: readDesktopLog(),
    marker: readJson(STOP_MARKER_FILE),
  };
}

async function scenarioStopBusy(): Promise<unknown> {
  const fake = await startFakeServer(PORT, { mode: 'busy', bootId: 'busy-boot' });
  const server = makeServer();
  const mode = await server.start();
  const result = await server.stop({ confirm: false });
  const alive = isAlive(fake.pid);
  return {
    mode,
    port: PORT,
    result,
    alive,
    modeAfter: server.mode,
    markerExists: existsSync(STOP_MARKER_FILE),
    serverPid: fake.pid,
    log: readDesktopLog(),
  };
}

async function scenarioStopFallbackOld(): Promise<unknown> {
  const fake = await startFakeServer(PORT, { mode: 'legacy' });
  const a = makeServer();
  const b = makeServer();
  const modeA = await a.start();
  const modeB = await b.start();
  const resultA = await a.stop({ confirm: true });
  const dead = await waitDead(fake.pid);
  const marker = readJson(STOP_MARKER_FILE) as Record<string, unknown> | null;
  // Drive the other shell's adopted watcher after the server is gone: it must
  // see the marker and enter `stopped` without scheduling a restart.
  (b as unknown as { checkAdopted(): void }).checkAdopted();
  await sleep(300);
  const bChild = (b as unknown as { child: unknown }).child;
  return {
    modeA,
    modeB,
    port: PORT,
    resultA,
    dead,
    marker,
    markerMode: existsSync(STOP_MARKER_FILE) ? statSync(STOP_MARKER_FILE).mode & 0o777 : null,
    bModeAfter: b.mode,
    bHasChild: bChild !== null,
    log: readDesktopLog(),
  };
}

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

async function runStopFallbackBusy(mode: FakeMode): Promise<unknown> {
  const signalLog = path.join(HERMIT_HOME, 'fake-signals.log');
  const fake = await startFakeServer(PORT, { mode, signalLog });
  const server = makeServer();
  const started = await server.start();
  const first = await server.stop({ confirm: false });
  await sleep(300);
  const aliveAfterBusy = isAlive(fake.pid);
  const markerAfterBusy = existsSync(STOP_MARKER_FILE);
  const signalsAfterBusy = readText(signalLog);
  const modeAfterBusy = server.mode;
  const second = await server.stop({ confirm: true });
  const dead = await waitDead(fake.pid);
  return {
    mode: started,
    port: PORT,
    first,
    aliveAfterBusy,
    markerAfterBusy,
    signalsAfterBusy,
    modeAfterBusy,
    second,
    dead,
    signalsAfterConfirm: readText(signalLog),
    modeAfter: server.mode,
    marker: readJson(STOP_MARKER_FILE),
    serverPid: fake.pid,
    log: readDesktopLog(),
  };
}

async function scenarioStopHealthUnavailable(): Promise<unknown> {
  const signalLog = path.join(HERMIT_HOME, 'fake-signals.log');
  const healthFlag = path.join(HERMIT_HOME, 'fail-health');
  const fake = await startFakeServer(PORT, { mode: 'legacy', signalLog, healthFlag });
  const server = makeServer();
  const started = await server.start();
  writeFileSync(healthFlag, '1');
  const first = await server.stop({ confirm: false });
  await sleep(300);
  const aliveAfterBusy = isAlive(fake.pid);
  const markerAfterBusy = existsSync(STOP_MARKER_FILE);
  const signalsAfterBusy = readText(signalLog);
  const modeAfterBusy = server.mode;
  const second = await server.stop({ confirm: true });
  const dead = await waitDead(fake.pid);
  return {
    mode: started,
    port: PORT,
    first,
    aliveAfterBusy,
    markerAfterBusy,
    signalsAfterBusy,
    modeAfterBusy,
    second,
    dead,
    signalsAfterConfirm: readText(signalLog),
    modeAfter: server.mode,
    marker: readJson(STOP_MARKER_FILE),
    serverPid: fake.pid,
    log: readDesktopLog(),
  };
}

async function scenarioStopFallbackOldIdle(): Promise<unknown> {
  const signalLog = path.join(HERMIT_HOME, 'fake-signals.log');
  const fake = await startFakeServer(PORT, { mode: 'legacy', signalLog });
  const server = makeServer();
  const started = await server.start();
  const result = await server.stop({ confirm: false });
  const dead = await waitDead(fake.pid);
  return {
    mode: started,
    port: PORT,
    result,
    dead,
    signals: readText(signalLog),
    modeAfter: server.mode,
    marker: readJson(STOP_MARKER_FILE),
    serverPid: fake.pid,
    log: readDesktopLog(),
  };
}

async function scenarioDetach(): Promise<unknown> {
  const child = startRealServer(PORT);
  await waitRealServerHealthy(PORT);
  const externalPid = child.pid as number;
  const server = makeServer();
  const mode = await server.start();
  server.detach('quit');
  await sleep(300);
  const aliveAfterDetach = isAlive(externalPid);
  const markerExists = existsSync(STOP_MARKER_FILE);
  const modeAfter = server.mode;
  return {
    mode,
    port: PORT,
    aliveAfterDetach,
    markerExists,
    modeAfter,
    serverPid: externalPid,
    log: readDesktopLog(),
  };
}

async function scenarioDevExternal(): Promise<unknown> {
  const server = new LocalServer({
    dev: true,
    envPath: process.env.PATH ?? '',
    buildId: 'build-harness',
    appVersion: '1.2.3',
  });
  const mode = await server.start();
  const health = await server.health();
  const stopResult = await server.stop({ confirm: true });
  const modeAfterStop = server.mode;
  server.detach('quit');
  return {
    mode,
    port: PORT,
    health,
    stopResult,
    modeAfterStop,
    modeAfterDetach: server.mode,
    external: server.external,
    stopped: server.stopped,
    log: readDesktopLog(),
    markerExists: existsSync(STOP_MARKER_FILE),
  };
}

async function scenarioSupervisedSpawnedStop(): Promise<unknown> {
  const server = makeServer();
  const mode = await server.start();
  const startupHealth = await waitSupervisedHealthy(PORT);
  const supervisorPid = startupHealth.supervisor?.pid as number;
  const apiPid = startupHealth.api?.pid as number;
  track(supervisorPid);
  track(apiPid);
  const health = await server.health();
  const instance = readJson(INSTANCE_FILE) as Record<string, unknown> | null;
  const supervisorCommand = processCommandLine(supervisorPid);
  const apiCommand = processCommandLine(apiPid);
  const result = await server.stop({ confirm: true });
  const dead = await waitDead(supervisorPid);
  const apiDead = await waitDead(apiPid);
  return {
    mode,
    port: PORT,
    startupHealth,
    health,
    instance,
    supervisorPid,
    apiPid,
    supervisorCommand,
    apiCommand,
    stopResult: result,
    dead,
    apiDead,
    modeAfter: server.mode,
    log: readDesktopLog(),
    marker: readJson(STOP_MARKER_FILE),
  };
}

async function scenarioSupervisedAdoptStop(): Promise<unknown> {
  const child = startSupervisedServer(PORT);
  const externalHealth = await waitSupervisedHealthy(PORT);
  const supervisorPid = externalHealth.supervisor?.pid as number;
  const apiPid = externalHealth.api?.pid as number;
  const server = makeServer();
  const mode = await server.start();
  const health = await server.health();
  const result = await server.stop({ confirm: true });
  const dead = await waitDead(supervisorPid);
  const apiDead = await waitDead(apiPid);
  return {
    mode,
    port: PORT,
    externalHealth,
    startupHealth: externalHealth,
    health,
    supervisorPid,
    apiPid,
    childPid: child.pid,
    stopResult: result,
    dead,
    apiDead,
    modeAfter: server.mode,
    log: readDesktopLog(),
    marker: readJson(STOP_MARKER_FILE),
  };
}

async function scenarioSupervisedDetach(): Promise<unknown> {
  startSupervisedServer(PORT);
  const externalHealth = await waitSupervisedHealthy(PORT);
  const supervisorPid = externalHealth.supervisor?.pid as number;
  const apiPid = externalHealth.api?.pid as number;
  const server = makeServer();
  const mode = await server.start();
  server.detach('quit');
  await sleep(300);
  return {
    mode,
    port: PORT,
    supervisorPid,
    apiPid,
    aliveAfterDetach: isAlive(supervisorPid),
    apiAliveAfterDetach: isAlive(apiPid),
    markerExists: existsSync(STOP_MARKER_FILE),
    modeAfter: server.mode,
    log: readDesktopLog(),
  };
}

async function spawnSleeper(): Promise<{ pid: number; startedAt: string }> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  if (!child.pid) throw new Error('sleeper failed to spawn');
  track(child.pid);
  const pid = child.pid;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !identityOf(pid)) await sleep(50);
  return { pid, startedAt: new Date().toISOString() };
}

async function scenarioReapScope(): Promise<unknown> {
  const top = await spawnSleeper();
  const nestedRunner = await spawnSleeper();
  const nestedMigrated = await spawnSleeper();
  const runtimeDir = path.join(HERMIT_HOME, 'runtime');
  const runnerDir = path.join(HERMIT_HOME, 'runner', '1');
  const migratedDir = path.join(HERMIT_HOME, 'migrated-legacy', 'state');
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(runnerDir, { recursive: true });
  mkdirSync(migratedDir, { recursive: true });

  const record = (target: { pid: number; startedAt: string }) => ({
    kind: 'terminal',
    pid: target.pid,
    pgid: target.pid,
    startedAt: target.startedAt,
  });
  writeFileSync(path.join(HERMIT_HOME, 'processes.json'), JSON.stringify({ processes: [record(top)] }, null, 2));
  const runnerFile = path.join(runnerDir, 'processes.json');
  writeFileSync(runnerFile, JSON.stringify({ processes: [record(nestedRunner)] }, null, 2));
  const migratedFile = path.join(migratedDir, 'processes.json');
  writeFileSync(migratedFile, JSON.stringify({ processes: [record(nestedMigrated)] }, null, 2));
  const supervisorFile = path.join(runtimeDir, 'supervisor.json');
  const supervisorRaw = JSON.stringify(
    {
      version: 1,
      owner: { pid: nestedMigrated.pid, bootId: 'sentinel-boot', startedAt: new Date().toISOString() },
      sentinel: 'do-not-touch',
    },
    null,
    2,
  );
  writeFileSync(supervisorFile, `${supervisorRaw}\n`);

  const server = makeServer();
  const result = await server.stop({ confirm: true });
  const topDead = await waitDead(top.pid);
  await sleep(200);
  return {
    result,
    topDead,
    nestedRunnerAlive: isAlive(nestedRunner.pid),
    nestedMigratedAlive: isAlive(nestedMigrated.pid),
    runnerFileUnchanged: readFileSync(runnerFile, 'utf8').includes(`"pid": ${nestedRunner.pid}`),
    migratedFileUnchanged: readFileSync(migratedFile, 'utf8').includes(`"pid": ${nestedMigrated.pid}`),
    supervisorUnchanged: readFileSync(supervisorFile, 'utf8') === `${supervisorRaw}\n`,
    log: readDesktopLog(),
  };
}

const scenarios: Record<string, () => Promise<unknown>> = {
  'adopt-real': scenarioAdoptReal,
  'spawned-stop': scenarioSpawnedStop,
  'concurrent-stop': scenarioConcurrentStop,
  'stop-busy': scenarioStopBusy,
  'stop-fallback-old': scenarioStopFallbackOld,
  'stop-fallback-old-idle': scenarioStopFallbackOldIdle,
  'stop-fallback-busy': () => runStopFallbackBusy('legacy-busy'),
  'stop-meta-fail-busy': () => runStopFallbackBusy('meta-fail-busy'),
  'stop-meta-timeout-busy': () => runStopFallbackBusy('meta-timeout-busy'),
  'stop-meta-error-busy': () => runStopFallbackBusy('meta-error-busy'),
  'stop-health-unavailable': scenarioStopHealthUnavailable,
  detach: scenarioDetach,
  'dev-external': scenarioDevExternal,
  'supervised-spawned-stop': scenarioSupervisedSpawnedStop,
  'supervised-adopt-stop': scenarioSupervisedAdoptStop,
  'supervised-detach': scenarioSupervisedDetach,
  'reap-scope': scenarioReapScope,
};

async function main(): Promise<void> {
  const name = process.argv[2];
  if (!name || !scenarios[name]) throw new Error(`unknown scenario: ${name}`);
  // Keep a small amount of OWNER env contract explicit: the harness itself
  // never passes a token to the child; the server generates or fakes it.
  initDesktopLog();
  let result: unknown;
  try {
    result = await scenarios[name]();
  } finally {
    for (const pid of cleanupPids) {
      if (isAlive(pid)) killQuietly(pid);
    }
  }
  process.stdout.write(`__RESULT__${JSON.stringify(result)}\n`);
}

main().catch((error) => {
  for (const pid of cleanupPids) {
    if (isAlive(pid)) killQuietly(pid);
  }
  console.error(error);
  process.exit(1);
});
