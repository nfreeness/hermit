import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * End-to-end `LocalServer` lifecycle checks in an isolated state directory.
 * Each scenario runs in a child tsx process (tests/unit/fixtures/localServerHarness.ts)
 * against a real isolated Hermit server or a fake listener with a Hermit
 * command line. No Electron is started and the real ~/.hermit-ai is untouched.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const harness = fileURLToPath(new URL('./fixtures/localServerHarness.ts', import.meta.url));
const tsxCli = path.join(repoRoot, 'server', 'node_modules', 'tsx', 'dist', 'cli.mjs');

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

interface LogLine {
  level?: string;
  msg?: string;
  data?: Record<string, unknown>;
}

interface ScenarioOutput {
  raw: string;
  result: Record<string, any>;
  log: LogLine[];
}

function isolatedEnv(home: string, port: number, extraEnv: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'NODE_TEST_CONTEXT',
    'HERMIT_TOKEN',
    'HERMIT_STATE_DIR',
    'HERMIT_DATA_DIR',
    'HERMIT_CONFIG_FILE',
    'HERMIT_OWNER',
    'HERMIT_BUILD_ID',
    'HERMIT_LOG_FILE',
    'HERMIT_LOG_LEVEL',
    'HERMIT_REMOTE',
    'HERMIT_ALLOWED_ORIGINS',
    'HERMIT_HTTPS_ORIGIN',
    'HERMIT_KEEP_AWAKE',
    'HERMIT_SUPERVISOR',
    'HERMIT_RUNNER_STORAGE',
    'HERMIT_SUPERVISED',
    'HERMIT_SUPERVISOR_BOOT_ID',
    'HERMIT_DESKTOP_DEV_HOME',
    'HERMIT_DESKTOP_DEV_PORT',
    'PORT',
    'HOST',
  ]) {
    delete env[key];
  }
  env.HERMIT_DESKTOP_HOME = home;
  env.HERMIT_DESKTOP_PORT = String(port);
  env.HERMIT_DESKTOP_STAGE_DIR = path.join(repoRoot, 'server');
  env.HERMIT_LOG_LEVEL = 'info';
  env.HERMIT_TERMINAL_DISABLED = '1';
  env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
  env.CODEX_HOME = path.join(home, 'codex');
  return { ...env, ...extraEnv };
}

const F2A_ON_ENV: NodeJS.ProcessEnv = { HERMIT_SUPERVISOR: '1', HERMIT_RUNNER_STORAGE: '1' };

async function runScenario(
  name: string,
  timeoutMs = 45_000,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<ScenarioOutput> {
  const home = mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-stop-'));
  tempDirs.push(home);
  const port = await freePort();
  const child = spawn(process.execPath, [tsxCli, harness, name], {
    cwd: repoRoot,
    env: isolatedEnv(home, port, extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`scenario ${name} timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });
  if (code !== 0) {
    throw new Error(`scenario ${name} exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  }
  const line = stdout.split('\n').find((entry) => entry.startsWith('__RESULT__'));
  if (!line) throw new Error(`scenario ${name} produced no result\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  const result = JSON.parse(line.slice('__RESULT__'.length)) as Record<string, any>;
  return { raw: line, result, log: Array.isArray(result.log) ? (result.log as LogLine[]) : [] };
}

function events(log: LogLine[], msg: string): LogLine[] {
  return log.filter((line) => line.msg === msg);
}

test('adopting a healthy isolated server skips runtime copy and stops it through the owner API', async () => {
  const { raw, result, log } = await runScenario('adopt-real');
  const home = tempDirs.at(-1) as string;
  assert.equal(result.mode, 'adopted');
  assert.equal(result.runtimeExists, false);
  assert.equal(typeof result.health.pid, 'number');
  assert.equal(typeof result.health.bootId, 'string');
  assert.equal(result.health.activeTerminals, 0);
  assert.equal(result.stopResult.ok, true);
  assert.equal(result.stopResult.stopped, true);
  assert.equal(result.stopResult.method, 'api');
  assert.equal(result.stopResult.pid, result.serverPid);
  assert.equal(result.dead, true);
  assert.equal(result.modeAfter, 'stopped');

  const attach = events(log, 'server_attach');
  assert.equal(attach.length, 1);
  assert.equal(attach[0]?.data?.mode, 'adopted');
  assert.equal(attach[0]?.data?.serverPort, result.port);
  assert.equal(attach[0]?.data?.appVersion, '1.2.3');
  assert.equal(attach[0]?.data?.serverPid, result.serverPid);

  assert.equal(events(log, 'server_stop_requested').length, 1);
  const stopResult = events(log, 'server_stop_result');
  assert.equal(stopResult.length, 1);
  assert.equal(stopResult[0]?.data?.ok, true);
  assert.equal(stopResult[0]?.data?.method, 'api');
  assert.equal(events(log, 'server_lost').length, 0);
  assert.equal(events(log, 'server_recovered').length, 0);

  assert.equal(result.marker.reason, 'api');
  assert.equal(result.marker.pid, result.serverPid);
  assert.equal(result.markerMode, 0o600);

  const token = readFileSync(path.join(home, 'token'), 'utf8').trim();
  assert.ok(token.length > 0);
  assert.equal(raw.includes(token), false);
  assert.equal(JSON.stringify(result).includes(token), false);
});

test('spawned shell stops the child through the API, enters stopped and never restarts', async () => {
  const { result, log } = await runScenario('spawned-stop');
  assert.equal(result.mode, 'spawned');
  assert.equal(typeof result.health.pid, 'number');
  assert.equal(result.stopResult.ok, true);
  assert.equal(result.stopResult.method, 'api');
  assert.equal(result.stopResult.stopped, true);
  assert.equal(result.modeAfter, 'stopped');
  assert.equal(result.aliveAfter, false);
  assert.equal(result.runtimeExists, false);
  assert.equal(result.marker.reason, 'api');

  const attach = events(log, 'server_attach');
  assert.equal(attach.length, 1);
  assert.equal(attach[0]?.data?.mode, 'spawned');
  assert.equal(attach[0]?.data?.serverPort, result.port);
  assert.equal(attach[0]?.data?.appVersion, '1.2.3');
  assert.equal(events(log, 'server_stop_result').length, 1);
  assert.equal(events(log, 'server_lost').length, 0);
  assert.equal(events(log, 'server_recovered').length, 0);
});

test('two shells stopping at once both succeed without restarting', async () => {
  const { result, log } = await runScenario('concurrent-stop');
  assert.equal(result.modeA, 'adopted');
  assert.equal(result.modeB, 'adopted');
  assert.equal(result.resA.ok, true);
  assert.equal(result.resB.ok, true);
  assert.equal(result.resA.stopped, true);
  assert.equal(result.resB.stopped, true);
  assert.equal(result.dead, true);
  assert.equal(result.modeAAfter, 'stopped');
  assert.equal(result.modeBAfter, 'stopped');
  assert.equal(result.marker.reason, 'api');
  assert.equal(events(log, 'server_stop_result').filter((line) => line.data?.ok === false).length, 0);
  assert.equal(events(log, 'server_lost').length, 0);
  assert.equal(events(log, 'server_recovered').length, 0);
});

test('busy server answers 409 and LocalServer keeps it running without a marker or signal', async () => {
  const { result, log } = await runScenario('stop-busy');
  assert.equal(result.mode, 'adopted');
  assert.equal(result.result.ok, false);
  assert.equal(result.result.stopped, false);
  assert.equal(result.result.reason, 'busy');
  assert.equal(result.result.method, 'api');
  assert.equal(result.result.activeRuns, 1);
  assert.equal(result.result.activeTasks, 2);
  assert.equal(result.result.activeTerminals, 3);
  assert.equal(result.alive, true);
  assert.equal(result.modeAfter, 'adopted');
  assert.equal(result.markerExists, false);

  const stopResult = events(log, 'server_stop_result');
  assert.equal(stopResult.length, 1);
  assert.equal(stopResult[0]?.level, 'info');
  assert.equal(stopResult[0]?.data?.reason, 'busy');
  assert.equal(events(log, 'server_stop_marker_failed').length, 0);
});

test('legacy server without server_stop falls back to marker + SIGTERM; another shell sees the marker and stops', async () => {
  const { result, log } = await runScenario('stop-fallback-old');
  assert.equal(result.modeA, 'adopted');
  assert.equal(result.modeB, 'adopted');
  assert.equal(result.resultA.ok, true);
  assert.equal(result.resultA.method, 'signal');
  assert.equal(result.resultA.stopped, true);
  assert.equal(result.dead, true);
  assert.equal(result.marker.reason, 'SIGTERM');
  assert.equal(result.marker.pid, result.resultA.pid);
  assert.equal('bootId' in result.marker, false);
  assert.equal(typeof result.marker.processStart, 'string');
  assert.equal(typeof result.marker.startedAt, 'string');
  assert.equal(result.markerMode, 0o600);

  assert.equal(result.bModeAfter, 'stopped');
  assert.equal(result.bHasChild, false);
  const intentional = events(log, 'server_intentional_stop_detected');
  assert.equal(intentional.length, 1);
  assert.equal(intentional[0]?.data?.reason, 'SIGTERM');
  assert.equal(events(log, 'server_lost').length, 0);
  assert.equal(events(log, 'server_recovered').length, 0);
  assert.equal(events(log, 'server_stop_result').filter((line) => line.data?.ok === true).length, 1);
});

test('legacy busy server refuses unconfirmed signal stop and only stops after confirmation', async () => {
  const { result, log } = await runScenario('stop-fallback-busy');
  assert.equal(result.mode, 'adopted');
  assert.equal(result.first.ok, false);
  assert.equal(result.first.stopped, false);
  assert.equal(result.first.reason, 'busy');
  assert.equal(result.first.method, undefined);
  assert.equal(result.first.activeRuns, 1);
  assert.equal(result.first.activeTasks, 2);
  assert.equal(result.first.activeTerminals, 0);
  assert.equal(result.aliveAfterBusy, true);
  assert.equal(result.markerAfterBusy, false);
  assert.equal(result.signalsAfterBusy, '');
  assert.equal(result.modeAfterBusy, 'adopted');

  assert.equal(result.second.ok, true);
  assert.equal(result.second.stopped, true);
  assert.equal(result.second.method, 'signal');
  assert.equal(result.dead, true);
  assert.equal(result.modeAfter, 'stopped');
  assert.equal(result.signalsAfterConfirm, 'SIGTERM\n');
  assert.equal(result.marker.reason, 'SIGTERM');
  assert.equal(result.marker.pid, result.serverPid);

  const stopResult = events(log, 'server_stop_result');
  assert.equal(stopResult.length, 2);
  assert.equal(stopResult[0]?.data?.reason, 'busy');
  assert.equal(stopResult[0]?.data?.ok, false);
  assert.equal(stopResult[1]?.data?.ok, true);
  assert.equal(stopResult[1]?.data?.method, 'signal');
});

for (const scenario of ['stop-meta-fail-busy', 'stop-meta-timeout-busy', 'stop-meta-error-busy']) {
  test(`${scenario}: capability probe failure never bypasses busy confirmation`, async () => {
    const { result } = await runScenario(scenario, 60_000);
    assert.equal(result.mode, 'adopted');
    assert.equal(result.first.ok, false);
    assert.equal(result.first.reason, 'busy');
    assert.equal(result.first.stopped, false);
    assert.equal(result.first.activeRuns, 1);
    assert.equal(result.first.activeTasks, 2);
    assert.equal(result.first.activeTerminals, 1);
    assert.equal(result.aliveAfterBusy, true);
    assert.equal(result.markerAfterBusy, false);
    assert.equal(result.signalsAfterBusy, '');
    assert.equal(result.modeAfterBusy, 'adopted');

    assert.equal(result.second.ok, true);
    assert.equal(result.second.stopped, true);
    assert.equal(result.second.method, 'signal');
    assert.equal(result.dead, true);
    assert.equal(result.signalsAfterConfirm, 'SIGTERM\n');
    assert.equal(result.marker.reason, 'SIGTERM');
  });
}

test('unreadable health on a legacy server asks for confirmation without inventing counts', async () => {
  const { result, log } = await runScenario('stop-health-unavailable');
  assert.equal(result.mode, 'adopted');
  assert.equal(result.first.ok, false);
  assert.equal(result.first.reason, 'busy');
  assert.equal(result.first.stopped, false);
  assert.equal(result.first.activeRuns, undefined);
  assert.equal(result.first.activeTasks, undefined);
  assert.equal(result.first.activeTerminals, undefined);
  assert.equal(result.aliveAfterBusy, true);
  assert.equal(result.markerAfterBusy, false);
  assert.equal(result.signalsAfterBusy, '');
  assert.equal(result.modeAfterBusy, 'adopted');

  assert.equal(result.second.ok, true);
  assert.equal(result.second.method, 'signal');
  assert.equal(result.dead, true);
  assert.equal(result.signalsAfterConfirm, 'SIGTERM\n');
  assert.equal(result.marker.reason, 'SIGTERM');
  const stopResult = events(log, 'server_stop_result');
  assert.equal(stopResult[0]?.data?.reason, 'busy');
});

test('idle legacy server still stops directly with confirm:false', async () => {
  const { result } = await runScenario('stop-fallback-old-idle');
  assert.equal(result.mode, 'adopted');
  assert.equal(result.result.ok, true);
  assert.equal(result.result.stopped, true);
  assert.equal(result.result.method, 'signal');
  assert.equal(result.dead, true);
  assert.equal(result.signals, 'SIGTERM\n');
  assert.equal(result.modeAfter, 'stopped');
  assert.equal(result.marker.reason, 'SIGTERM');
  assert.equal(result.marker.pid, result.serverPid);
});

test('detach releases the shell without stopping the server or writing a stop marker', async () => {
  const { result, log } = await runScenario('detach');
  assert.equal(result.mode, 'adopted');
  assert.equal(result.aliveAfterDetach, true);
  assert.equal(result.markerExists, false);
  assert.equal(result.modeAfter, 'detached');
  const detached = events(log, 'server_detached');
  assert.equal(detached.length, 1);
  assert.equal(detached[0]?.data?.mode, 'adopted');
  assert.equal(detached[0]?.data?.reason, 'quit');
  assert.equal(detached[0]?.data?.serverPid, result.serverPid);
  assert.equal(events(log, 'server_stop_requested').length, 0);
  assert.equal(events(log, 'server_stop_result').length, 0);
  assert.equal(existsSync(path.join(tempDirs.at(-1) as string, 'server.stop.json')), false);
});

test('dev mode stays external and is never stopped, detached, or logged as a managed server', async () => {
  const { result, log } = await runScenario('dev-external');
  assert.equal(result.mode, 'external');
  assert.equal(result.health, null);
  assert.equal(result.stopResult.ok, true);
  assert.equal(result.stopResult.stopped, false);
  assert.equal(result.stopResult.reason, 'external');
  assert.equal(result.modeAfterStop, 'external');
  assert.equal(result.modeAfterDetach, 'external');
  assert.equal(result.external, true);
  assert.equal(result.stopped, false);
  assert.equal(result.markerExists, false);
  assert.equal(events(log, 'server_attach').length, 0);
  assert.equal(events(log, 'server_stop_requested').length, 0);
  assert.equal(events(log, 'server_detached').length, 0);
});

test('desktop LocalServer spawns Supervisor with F2a on, reads health and stops both roles', async () => {
  const { result, log } = await runScenario('supervised-spawned-stop', 90_000, F2A_ON_ENV);
  assert.equal(result.mode, 'spawned');
  assert.equal(typeof result.supervisorPid, 'number');
  assert.equal(typeof result.apiPid, 'number');
  assert.notEqual(result.apiPid, result.supervisorPid);
  assert.equal(result.startupHealth.supervisor.pid, result.supervisorPid);
  assert.equal(result.startupHealth.api.pid, result.apiPid);
  assert.equal(result.startupHealth.api.available, true);
  assert.equal(result.health.pid, result.supervisorPid);
  assert.equal(result.health.bootId, result.startupHealth.bootId);
  assert.equal(result.health.activeRuns, 0);
  assert.equal(result.health.activeTasks, 0);
  assert.equal(result.instance.pid, result.supervisorPid);
  assert.equal(result.instance.supervisor.pid, result.supervisorPid);
  assert.equal(result.instance.supervisor.bootId, result.startupHealth.supervisor.bootId);
  assert.equal(result.instance.api.pid, result.apiPid);
  assert.equal(result.instance.api.bootId, result.startupHealth.api.bootId);
  assert.match(result.supervisorCommand, /server\/src\/index\.ts/);
  assert.match(result.supervisorCommand, /--role=supervisor/);
  assert.match(result.apiCommand, /server\/src\/roles\/api-main\.ts/);
  assert.match(result.apiCommand, /--role=api/);

  assert.equal(result.stopResult.ok, true);
  assert.equal(result.stopResult.stopped, true);
  assert.equal(result.stopResult.method, 'api');
  assert.equal(result.stopResult.pid, result.supervisorPid);
  assert.equal(result.dead, true);
  assert.equal(result.apiDead, true);
  assert.equal(result.modeAfter, 'stopped');
  assert.equal(result.marker.reason, 'api');
  assert.equal(result.marker.pid, result.supervisorPid);

  const attach = events(log, 'server_attach');
  assert.equal(attach.length, 1);
  assert.equal(attach[0]?.data?.mode, 'spawned');
  assert.equal(attach[0]?.data?.serverPid, result.supervisorPid);
  const stopResult = events(log, 'server_stop_result');
  assert.equal(stopResult.length, 1);
  assert.equal(stopResult[0]?.data?.ok, true);
  assert.equal(stopResult[0]?.data?.method, 'api');
  assert.equal(events(log, 'server_lost').length, 0);
  assert.equal(events(log, 'server_recovered').length, 0);
});

test('desktop LocalServer adopts an external F2a Supervisor and stops both roles through it', async () => {
  const { result, log } = await runScenario('supervised-adopt-stop', 90_000, F2A_ON_ENV);
  assert.equal(result.mode, 'adopted');
  assert.equal(result.childPid, result.supervisorPid);
  assert.equal(result.startupHealth.api.pid, result.apiPid);
  assert.equal(result.health.pid, result.supervisorPid);
  assert.equal(result.health.bootId, result.startupHealth.bootId);
  assert.equal(result.stopResult.ok, true);
  assert.equal(result.stopResult.stopped, true);
  assert.equal(result.stopResult.method, 'api');
  assert.equal(result.stopResult.pid, result.supervisorPid);
  assert.equal(result.dead, true);
  assert.equal(result.apiDead, true);
  assert.equal(result.modeAfter, 'stopped');
  assert.equal(result.marker.reason, 'api');
  assert.equal(result.marker.pid, result.supervisorPid);

  const attach = events(log, 'server_attach');
  assert.equal(attach.length, 1);
  assert.equal(attach[0]?.data?.mode, 'adopted');
  assert.equal(attach[0]?.data?.serverPid, result.supervisorPid);
  assert.equal(events(log, 'server_recovered').length, 0);
});

test('detaching from a supervised server leaves supervisor and API alive without a stop marker', async () => {
  const { result, log } = await runScenario('supervised-detach', 90_000, F2A_ON_ENV);
  assert.equal(result.mode, 'adopted');
  assert.equal(result.aliveAfterDetach, true);
  assert.equal(result.apiAliveAfterDetach, true);
  assert.equal(result.markerExists, false);
  assert.equal(result.modeAfter, 'detached');
  const detached = events(log, 'server_detached');
  assert.equal(detached.length, 1);
  assert.equal(detached[0]?.data?.mode, 'adopted');
  assert.equal(detached[0]?.data?.reason, 'quit');
  assert.equal(detached[0]?.data?.serverPid, result.supervisorPid);
  assert.equal(events(log, 'server_stop_requested').length, 0);
  assert.equal(events(log, 'server_stop_result').length, 0);
});

test('reapRegistered only handles legacy STATE_DIR/processes.json and leaves migration and product state alone', async () => {
  const { result, log } = await runScenario('reap-scope', 45_000);
  assert.equal(result.result.ok, true);
  assert.equal(result.result.method, 'none');
  assert.equal(result.topDead, true);
  assert.equal(result.nestedRunnerAlive, true);
  assert.equal(result.nestedMigratedAlive, true);
  assert.equal(result.runnerFileUnchanged, true);
  assert.equal(result.migratedFileUnchanged, true);
  assert.equal(result.supervisorUnchanged, true);
  assert.equal(events(log, 'server_stop_requested').length, 0);
  assert.equal(events(log, 'server_recovered').length, 0);
});
