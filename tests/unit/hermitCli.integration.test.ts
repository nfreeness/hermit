import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  buildStage,
  cliEnv,
  cloneStage,
  fixtureNodeKey,
  parseJsonOutput,
  prepareCliHome,
  readDesktopLog,
  readJsonFile,
  refreshStageManifest,
  runCliCommand,
  type CliRunResult,
} from './fixtures/hermitCliFixture.ts';

const baseRoot = mkdtempSync(path.join(os.tmpdir(), 'hermit-cli-int-'));
const stageRoot = path.join(baseRoot, '共享 归档 目录');
const k1BuiltAt = '2026-12-01T00:00:00.000Z';
const k2BuiltAt = '2026-12-02T00:00:00.000Z';
const kbadBuiltAt = '2026-12-03T00:00:00.000Z';

const stageK1 = buildStage({
  root: path.join(stageRoot, 'K1 0.2.2'),
  version: '0.2.2',
  builtAt: k1BuiltAt,
  extraNote: 'build k1',
});
const stageK2Path = path.join(stageRoot, 'K2 0.2.3');
cloneStage(stageK1.root, stageK2Path, (root) => {
  writeFileSync(path.join(root, 'server', 'runtime-build-note.txt'), 'build k2\n');
});
const k2Manifest = refreshStageManifest(stageK2Path, { version: '0.2.3', builtAt: k2BuiltAt });
const stageK2 = { root: stageK2Path, manifest: k2Manifest };
const stageKunknownPath = path.join(stageRoot, 'Kunknown 0.2.2');
cloneStage(stageK1.root, stageKunknownPath, (root) => {
  writeFileSync(path.join(root, 'server', 'runtime-build-note.txt'), 'unknown variant\n');
});
const kunknownManifest = refreshStageManifest(stageKunknownPath, { version: '0.2.2', builtAt: k1BuiltAt });
const stageKunknown = { root: stageKunknownPath, manifest: kunknownManifest };
const stageKbadPath = path.join(stageRoot, 'Kbad 0.2.4');
cloneStage(stageK1.root, stageKbadPath, (root) => {
  writeFileSync(path.join(root, 'server', 'src', 'index.ts'), 'process.exit(1);\n');
});
const kbadManifest = refreshStageManifest(stageKbadPath, { version: '0.2.4', builtAt: kbadBuiltAt });
const stageKbad = { root: stageKbadPath, manifest: kbadManifest };

const depsKey = stageK1.manifest.depsKey;
assert.equal(stageK2.manifest.depsKey, depsKey);
assert.equal(stageKunknown.manifest.depsKey, depsKey);
assert.equal(stageKbad.manifest.depsKey, depsKey);
assert.notEqual(stageK2.manifest.buildKey, stageK1.manifest.buildKey);
assert.notEqual(stageKunknown.manifest.buildKey, stageK1.manifest.buildKey);
assert.notEqual(stageKbad.manifest.buildKey, stageK1.manifest.buildKey);

const cleanupPids = new Set<number>();
const openSockets: WebSocket[] = [];
const tempHomes: string[] = [];

function pidBelongsToBase(pid: number): boolean {
  if (process.platform === 'win32') return true;
  const result = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  return result.status === 0 && result.stdout.includes(baseRoot);
}

after(() => {
  for (const ws of openSockets) {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
  for (const pid of cleanupPids) {
    if (!isAlive(pid) || !pidBelongsToBase(pid)) continue;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
  rmSync(baseRoot, { recursive: true, force: true });
  for (const dir of tempHomes) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 20_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ''}`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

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

function makeHome(label: string): { root: string; home: string } {
  const root = mkdtempSync(path.join(baseRoot, `case-${label}-`));
  const home = path.join(root, '数据 目录', 'home 中文 空格');
  prepareCliHome(home, depsKey);
  tempHomes.push(root);
  return { root, home };
}

function readToken(home: string): string {
  return readFileSync(path.join(home, 'token'), 'utf8').trim();
}

interface StatusData {
  ok: boolean;
  running: boolean;
  state: string;
  pid: number | null;
  buildId: string | null;
  buildKey: string | null;
  launcher: string | null;
  platform: string | null;
  arch: string | null;
  nodeKey: string | null;
  nodeVersion: string | null;
  activeRuns: number | null;
  activeTasks: number | null;
  activeTerminals: number | null;
  installed: Record<string, unknown> | null;
  active: Record<string, unknown> | null;
  pending: Record<string, unknown> | null;
  upgrade: { active: Record<string, unknown> | null; pending: Record<string, unknown> | null };
}

function run(
  home: string,
  port: number,
  args: string[],
  options: { timeout?: number; env?: Record<string, string> } = {},
): CliRunResult {
  const result = runCliCommand(home, port, args, options);
  const pid = result.json?.pid;
  if (
    typeof pid === 'number' &&
    pid > 0 &&
    result.json?.ok &&
    (args[0] === 'start' || args[0] === 'restart' || args[0] === 'upgrade')
  ) {
    cleanupPids.add(pid);
  }
  return result;
}

function statusOf(home: string, port: number): StatusData {
  const result = run(home, port, ['status', '--json']);
  const parsed = result.json as unknown as StatusData | undefined;
  assert.ok(parsed, `status json missing: ${result.stdout} ${result.stderr}`);
  return parsed;
}

async function waitServerSettled(home: string): Promise<void> {
  const instanceFile = path.join(home, 'server.json');
  if (!existsSync(instanceFile)) return;
  const bootId = readJsonFile<{ bootId?: string }>(instanceFile).bootId;
  if (!bootId) return;
  const logFile = path.join(home, 'logs', 'server.log');
  await waitFor(
    () =>
      existsSync(logFile) &&
      readFileSync(logFile, 'utf8')
        .split('\n')
        .some((line) => line.includes('session_index_refresh') && line.includes(`bootId=${bootId}`)),
    30_000,
    'server startup settled',
  );
}

function safeStop(home: string, port: number): void {
  if (!existsSync(path.join(home, 'token')) && !existsSync(path.join(home, 'server.json'))) return;
  run(home, port, ['stop', '--force', '--json'], { timeout: 60_000 });
  try {
    const instance = readJsonFile<{ pid?: number }>(path.join(home, 'server.json'));
    if (typeof instance.pid === 'number' && isAlive(instance.pid) && pidBelongsToBase(instance.pid)) {
      process.kill(instance.pid, 'SIGKILL');
    }
  } catch {
    /* already stopped */
  }
}

async function apiRequest(
  port: number,
  token: string,
  pathname: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: any; text: string }> {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: options.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(3000),
  });
  const text = await response.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, body, text };
}

async function fetchHealth(port: number, token: string): Promise<any> {
  const response = await apiRequest(port, token, '/api/health');
  if (response.status !== 200) throw new Error(`health ${response.status}: ${response.text}`);
  return response.body;
}

async function startFakeRun(
  home: string,
  port: number,
  runId: string,
  sessionId: string,
  projectDir: string,
): Promise<{ ws: WebSocket }> {
  const token = readToken(home);
  const canonical = realpathSync(projectDir);
  mkdirSync(path.join(home, 'claude'), { recursive: true });
  writeFileSync(
    path.join(home, 'claude', 'fake-claude.json'),
    `${JSON.stringify({ mode: 'long', label: runId, sessionId })}\n`,
  );
  const registered = await apiRequest(port, token, '/api/projects', {
    method: 'POST',
    body: { path: canonical },
  });
  assert.equal(registered.status, 200, `register project: ${registered.text}`);
  await waitFor(
    async () => {
      const listed = await apiRequest(port, token, '/api/projects');
      return listed.text.includes(canonical);
    },
    15_000,
    'project listed',
  );
  await sleep(600);
  const ticket = await apiRequest(port, token, '/api/ws-ticket', { method: 'POST', body: {} });
  assert.equal(ticket.status, 200, `ws ticket: ${ticket.text}`);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(ticket.body.ticket)}`);
  openSockets.push(ws);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws connect timeout')), 5000);
    ws.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(new Error('ws connect error'));
      },
      { once: true },
    );
  });
  ws.send(
    JSON.stringify({
      type: 'run',
      runId,
      sessionId: null,
      cwd: canonical,
      text: 'long task for CLI lifecycle test',
      permissionMode: 'default',
      backend: 'claude-code',
    }),
  );
  await waitFor(
    async () => {
      const health = await fetchHealth(port, token);
      return health.activeRuns >= 1;
    },
    15_000,
    'activeRuns >= 1',
  );
  await waitFor(
    () => {
      const eventsFile = path.join(home, 'claude', 'fake-claude', 'events.jsonl');
      if (!existsSync(eventsFile)) return false;
      return readFileSync(eventsFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .some((line) => {
          try {
            return (JSON.parse(line) as { event?: string }).event === 'init';
          } catch {
            return false;
          }
        });
    },
    15_000,
    'fake init',
  );
  await waitFor(() => fakeRunningMarkers(home).length > 0, 15_000, 'fake running marker');
  return { ws };
}

function fakeRunningMarkers(home: string): string[] {
  const dir = path.join(home, 'claude', 'fake-claude', 'running');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith('.json'));
}

function linkTarget(home: string, link: string): string {
  return path.basename(realpathSync(path.join(home, 'runtime', link)));
}

function readLinkOrNull(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

function listDirOrEmpty(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function runtimeStateSnapshot(home: string): Record<string, unknown> {
  const runtimeRoot = path.join(home, 'runtime');
  const upgradePath = path.join(runtimeRoot, 'upgrade.json');
  const serverPath = path.join(home, 'server.json');
  return {
    upgrade: existsSync(upgradePath) ? readFileSync(upgradePath, 'utf8') : null,
    server: existsSync(serverPath) ? readFileSync(serverPath, 'utf8') : null,
    current: readLinkOrNull(path.join(runtimeRoot, 'current')),
    nodeCurrent: readLinkOrNull(path.join(runtimeRoot, 'node', 'current')),
    runtime: listDirOrEmpty(runtimeRoot),
    node: listDirOrEmpty(path.join(runtimeRoot, 'node')),
    deps: listDirOrEmpty(path.join(runtimeRoot, 'deps')),
  };
}

function runtimeDirName(buildId: string, buildKey: string): string {
  return `${buildId}-${process.platform}-${process.arch}-${buildKey}`;
}

function wrapperRun(
  wrapper: string,
  cwd: string,
  home: string,
  port: number,
  args: string[],
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(wrapper, ['--home', home, '--port', String(port), ...args], {
    cwd,
    env: cliEnv(home, port),
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('install, installed wrappers, start/status/open/logs/stop/restart in spaces+Chinese paths', async () => {
  const { root, home } = makeHome('basic');
  const port = await freePort();
  const archiveCopy = path.join(root, '临时 归档');
  cpSync(stageK1.root, archiveCopy, { recursive: true, verbatimSymlinks: true });
  try {
    const install = run(home, port, ['install', archiveCopy, '--json']);
    assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
    const installed = install.json!;
    assert.equal(installed.ok, true);
    assert.equal(installed.buildId, 'desktop@0.2.2');
    assert.equal(installed.buildKey, stageK1.manifest.buildKey);
    assert.equal(installed.launcher, 'node');
    assert.equal(installed.nodeKey, fixtureNodeKey());
    assert.equal(installed.runtimeDir, `runtime/${runtimeDirName('desktop@0.2.2', stageK1.manifest.buildKey!)}`);

    const runtimeDir = path.join(home, installed.runtimeDir as string);
    assert.ok(existsSync(path.join(runtimeDir, '.hermit-runtime.json')));
    assert.ok(existsSync(path.join(runtimeDir, 'server', 'src', 'cli', 'index.ts')));
    assert.ok(existsSync(path.join(runtimeDir, 'server', 'node_modules')));
    assert.ok(existsSync(path.join(runtimeDir, 'web', 'dist', 'index.html')));
    const nodeDir = path.join(home, 'runtime', 'node', fixtureNodeKey());
    assert.ok(existsSync(path.join(nodeDir, '.hermit-node.json')));
    assert.ok(existsSync(path.join(nodeDir, 'bin', 'node')));
    assert.equal(linkTarget(home, 'current'), runtimeDirName('desktop@0.2.2', stageK1.manifest.buildKey!));
    const nodeCurrent = path.join(home, 'runtime', 'node', 'current');
    assert.equal(realpathSync(nodeCurrent), realpathSync(nodeDir));

    const wrapper = path.join(home, 'runtime', 'bin', 'hermit');
    const wrapperCmd = path.join(home, 'runtime', 'bin', 'hermit.cmd');
    assert.ok(existsSync(wrapper));
    assert.ok(existsSync(wrapperCmd));
    const wrapperText = readFileSync(wrapper, 'utf8');
    assert.ok(wrapperText.includes('../node/current/bin/node') || wrapperText.includes('node/current'));
    assert.ok(wrapperText.includes('../current/server/src/cli/index.ts') || wrapperText.includes('current/server'));
    assert.ok(readFileSync(wrapperCmd, 'utf8').includes('%DIR%..\\node\\current\\node.exe'));

    // Installed wrapper keeps working after the archive is removed, from another cwd and via symlink.
    rmSync(archiveCopy, { recursive: true, force: true });
    const otherCwd = path.join(root, '其他 工作 目录');
    mkdirSync(otherCwd, { recursive: true });
    const viaWrapper = wrapperRun(wrapper, otherCwd, home, port, ['status', '--json']);
    assert.equal(viaWrapper.status, 1, `${viaWrapper.stdout}\n${viaWrapper.stderr}`);
    const stoppedStatus = JSON.parse(viaWrapper.stdout.trim()) as StatusData;
    assert.equal(stoppedStatus.running, false);
    assert.equal(stoppedStatus.buildKey, stageK1.manifest.buildKey);

    const link = path.join(root, 'bin 链接', 'hermit-link');
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(wrapper, link);
    const viaLink = wrapperRun(link, root, home, port, ['--help']);
    assert.equal(viaLink.status, 0, viaLink.stderr);
    assert.ok(viaLink.stdout.includes('hermit <command>'));

    const started = run(home, port, ['start', '--json']);
    assert.equal(started.status, 0, `${started.stdout}\n${started.stderr}`);
    assert.equal(started.json?.ok, true);
    assert.equal(started.json?.mode, 'spawned');
    assert.equal(started.json?.buildId, 'desktop@0.2.2');
    assert.equal(started.json?.buildKey, stageK1.manifest.buildKey);
    assert.equal(started.json?.launcher, 'node');
    const pid = started.json!.pid as number;
    assert.ok(pid > 0 && isAlive(pid));

    const token = readToken(home);
    const health = await fetchHealth(port, token);
    await waitServerSettled(home);
    assert.equal(health.pid, pid);
    assert.equal(health.buildId, 'desktop@0.2.2');
    assert.equal(health.runtimeBuildKey, stageK1.manifest.buildKey);
    assert.equal(health.runtimeLauncher, 'node');
    assert.equal(health.runtimePlatform, process.platform);
    assert.equal(health.runtimeArch, process.arch);
    const instance = readJsonFile<{ pid: number; buildId: string; runtimeBuildKey: string }>(
      path.join(home, 'server.json'),
    );
    assert.equal(instance.pid, pid);
    assert.equal(instance.buildId, 'desktop@0.2.2');
    assert.equal(instance.runtimeBuildKey, stageK1.manifest.buildKey);

    const status = statusOf(home, port);
    assert.equal(status.ok, true);
    assert.equal(status.running, true);
    assert.equal(status.state, 'running');
    assert.equal(status.pid, pid);
    assert.equal(status.buildId, 'desktop@0.2.2');
    assert.equal(status.buildKey, stageK1.manifest.buildKey);
    assert.equal(status.launcher, 'node');
    assert.equal(status.nodeKey, fixtureNodeKey());
    assert.equal(status.activeRuns, 0);
    assert.equal(status.activeTasks, 0);
    assert.equal(status.activeTerminals, 0);

    const adopted = run(home, port, ['start', '--json']);
    assert.equal(adopted.status, 0);
    assert.equal(adopted.json?.mode, 'adopted');
    assert.equal(adopted.json?.pid, pid);

    const open = run(home, port, ['open', '--json']);
    assert.equal(open.status, 0);
    assert.equal(open.json?.url, `http://127.0.0.1:${port}`);
    assert.equal(open.json?.tokenExists, true);
    assert.equal(open.stdout.includes(token), false);

    const logs = run(home, port, ['logs', '--lines', '20']);
    assert.equal(logs.status, 0);
    assert.equal(logs.stdout.includes(token), false);
    assert.ok(logs.stdout.includes('server.log'));

    const stopped = run(home, port, ['stop', '--json']);
    assert.equal(stopped.status, 0, `${stopped.stdout}\n${stopped.stderr}`);
    assert.equal(stopped.json?.stopped, true);
    assert.equal(stopped.json?.method, 'api');
    assert.equal(stopped.json?.pid, pid);
    await waitFor(() => !isAlive(pid), 5000, 'old server exit');
    const afterStop = statusOf(home, port);
    assert.equal(afterStop.running, false);
    assert.equal(afterStop.state, 'stopped');

    const restarted = run(home, port, ['restart', '--json']);
    assert.equal(restarted.status, 0, `${restarted.stdout}\n${restarted.stderr}`);
    assert.equal(restarted.json?.restarted, true);
    const restartedPid = restarted.json!.pid as number;
    assert.ok(restartedPid > 0 && restartedPid !== pid && isAlive(restartedPid));
    assert.equal(statusOf(home, port).pid, restartedPid);
    await waitServerSettled(home);

    const events = readDesktopLog(home);
    for (const msg of ['cli_install', 'cli_start', 'cli_stop', 'cli_command']) {
      assert.ok(
        events.some((event) => event.msg === msg),
        `missing log event ${msg}`,
      );
    }
    const rawLog = readFileSync(path.join(home, 'logs', 'desktop.log'), 'utf8');
    assert.equal(rawLog.includes(token), false);
    const commandEvents = events.filter((event) => event.msg === 'cli_command');
    for (const event of commandEvents) {
      for (const key of Object.keys(event.data ?? {})) {
        assert.ok(
          [
            'command',
            'ok',
            'reason',
            'buildKey',
            'pid',
            'removedBuilds',
            'removedDeps',
            'removedNodes',
            'removedTemps',
            'removedLocks',
            'freedBytes',
            'deferred',
          ].includes(key),
          `unexpected cli_command key ${key}`,
        );
      }
      const serialized = JSON.stringify(event.data);
      assert.equal(serialized.includes(home), false);
      assert.equal(serialized.includes(token), false);
    }
  } finally {
    safeStop(home, port);
  }
});

test('busy stop refuses with counts, --force drains; upgrade busy / --if-idle / --force', async () => {
  const { home } = makeHome('busy');
  const port = await freePort();
  const projectDir = path.join(home, 'project 工作 目录');
  mkdirSync(projectDir, { recursive: true });
  try {
    const install = run(home, port, ['install', stageK1.root, '--json']);
    assert.equal(install.status, 0, install.stderr);
    const start = run(home, port, ['start', '--json']);
    assert.equal(start.status, 0, start.stderr);
    const pid1 = start.json!.pid as number;
    await waitServerSettled(home);

    await startFakeRun(home, port, 'run-busy-1', 'session-busy-1', projectDir);

    const refused = run(home, port, ['stop', '--json']);
    assert.equal(refused.status, 1, `${refused.stdout}\n${refused.stderr}`);
    assert.equal(refused.json?.ok, false);
    assert.equal(refused.json?.code, 'busy');
    assert.equal(refused.json?.reason, 'busy');
    assert.ok((refused.json?.activeRuns as number) >= 1);
    assert.equal(typeof refused.json?.activeTasks, 'number');
    assert.equal(typeof refused.json?.activeTerminals, 'number');
    assert.equal(statusOf(home, port).pid, pid1);
    assert.ok(fakeRunningMarkers(home).length > 0);

    const upgradeBusy = run(home, port, ['upgrade', stageK2.root, '--json']);
    assert.equal(upgradeBusy.status, 1);
    assert.equal(upgradeBusy.json?.code, 'busy');
    assert.equal(upgradeBusy.json?.reason, 'busy');
    assert.ok((upgradeBusy.json?.activeRuns as number) >= 1);
    assert.equal(statusOf(home, port).buildKey, stageK1.manifest.buildKey);
    assert.equal(statusOf(home, port).pid, pid1);
    assert.equal(
      existsSync(path.join(home, 'runtime', runtimeDirName('desktop@0.2.3', stageK2.manifest.buildKey!))),
      false,
    );

    const upgradeIdle = run(home, port, ['upgrade', stageK2.root, '--if-idle', '--json']);
    assert.equal(upgradeIdle.status, 0, `${upgradeIdle.stdout}\n${upgradeIdle.stderr}`);
    assert.equal(upgradeIdle.json?.ok, true);
    assert.equal(upgradeIdle.json?.outcome, 'skipped');
    assert.equal(upgradeIdle.json?.reason, 'busy');
    assert.ok((upgradeIdle.json?.activeRuns as number) >= 1);
    assert.equal(statusOf(home, port).buildKey, stageK1.manifest.buildKey);
    assert.equal(statusOf(home, port).pid, pid1);
    assert.equal(
      existsSync(path.join(home, 'runtime', runtimeDirName('desktop@0.2.3', stageK2.manifest.buildKey!))),
      false,
    );

    const upgradeForce = run(home, port, ['upgrade', stageK2.root, '--force', '--json']);
    assert.equal(upgradeForce.status, 0, `${upgradeForce.stdout}\n${upgradeForce.stderr}`);
    assert.equal(upgradeForce.json?.outcome, 'upgraded');
    assert.equal(upgradeForce.json?.buildKey, stageK2.manifest.buildKey);
    assert.equal(upgradeForce.json?.oldPid, pid1);
    const pid2 = upgradeForce.json!.pid as number;
    assert.ok(pid2 !== pid1 && isAlive(pid2));
    await waitFor(() => !isAlive(pid1), 5000, 'old server exited after force upgrade');
    await waitServerSettled(home);
    const statusAfter = statusOf(home, port);
    assert.equal(statusAfter.buildKey, stageK2.manifest.buildKey);
    assert.equal(statusAfter.pid, pid2);
    assert.equal(statusAfter.activeRuns, 0);
    assert.equal(linkTarget(home, 'current'), runtimeDirName('desktop@0.2.3', stageK2.manifest.buildKey!));
    assert.ok(existsSync(path.join(home, 'runtime', runtimeDirName('desktop@0.2.2', stageK1.manifest.buildKey!))));
    await waitFor(() => fakeRunningMarkers(home).length === 0, 10_000, 'fake run interrupted');

    await startFakeRun(home, port, 'run-busy-2', 'session-busy-2', projectDir);
    const forcedStop = run(home, port, ['stop', '--force', '--json']);
    assert.equal(forcedStop.status, 0, `${forcedStop.stdout}\n${forcedStop.stderr}`);
    assert.equal(forcedStop.json?.stopped, true);
    assert.equal(forcedStop.json?.method, 'api');
    assert.equal(forcedStop.json?.pid, pid2);
    await waitFor(() => !isAlive(pid2), 5000, 'server exited after forced stop');
    await waitFor(() => fakeRunningMarkers(home).length === 0, 10_000, 'fake run interrupted by stop --force');
    assert.equal(statusOf(home, port).running, false);

    const events = readDesktopLog(home);
    const stopBusy = events.find((event) => event.msg === 'cli_stop' && event.data?.ok === false);
    assert.equal(stopBusy?.data?.reason, 'busy');
    assert.ok((stopBusy?.data?.activeRuns as number) >= 1);
    const skipped = events.find((event) => event.msg === 'cli_upgrade' && event.data?.outcome === 'skipped');
    assert.equal(skipped?.data?.reason, 'busy');
    const upgraded = events.find((event) => event.msg === 'cli_upgrade' && event.data?.outcome === 'upgraded');
    assert.equal(upgraded?.data?.buildKey, stageK2.manifest.buildKey);
    const completed = events.find((event) => event.msg === 'server_upgrade_completed');
    assert.ok(completed);
    assert.equal(completed?.data?.targetBuildKey, stageK2.manifest.buildKey);
  } finally {
    safeStop(home, port);
  }
});

test('running upgrade idle/same/downgrade/unknown/bad rollback and wrapper after upgrade', async () => {
  const { root, home } = makeHome('upgrade');
  const port = await freePort();
  const archiveCopy = path.join(root, '安装 归档');
  cpSync(stageK1.root, archiveCopy, { recursive: true, verbatimSymlinks: true });
  try {
    const install = run(home, port, ['install', archiveCopy, '--json']);
    assert.equal(install.status, 0, install.stderr);
    rmSync(archiveCopy, { recursive: true, force: true });
    const wrapper = path.join(home, 'runtime', 'bin', 'hermit');
    const start = wrapperRun(wrapper, root, home, port, ['start', '--json']);
    assert.equal(start.status, 0, `${start.stdout}\n${start.stderr}`);
    const pid1 = (parseJsonOutput(start.stdout) as Record<string, any>).pid as number;
    assert.ok(isAlive(pid1));
    await waitServerSettled(home);

    const upgrade = run(home, port, ['upgrade', stageK2.root, '--json']);
    assert.equal(upgrade.status, 0, `${upgrade.stdout}\n${upgrade.stderr}`);
    assert.equal(upgrade.json?.outcome, 'upgraded');
    assert.equal(upgrade.json?.buildId, 'desktop@0.2.3');
    assert.equal(upgrade.json?.buildKey, stageK2.manifest.buildKey);
    assert.equal(upgrade.json?.oldPid, pid1);
    const pid2 = upgrade.json!.pid as number;
    await waitFor(() => !isAlive(pid1), 5000, 'pid1 exits');
    await waitServerSettled(home);
    assert.ok(pid2 !== pid1 && isAlive(pid2));
    assert.equal(linkTarget(home, 'current'), runtimeDirName('desktop@0.2.3', stageK2.manifest.buildKey!));
    assert.equal(path.basename(realpathSync(path.join(home, 'runtime', 'node', 'current'))), fixtureNodeKey());
    assert.ok(existsSync(path.join(home, 'runtime', runtimeDirName('desktop@0.2.2', stageK1.manifest.buildKey!))));
    const status2 = statusOf(home, port);
    assert.equal(status2.buildId, 'desktop@0.2.3');
    assert.equal(status2.buildKey, stageK2.manifest.buildKey);
    assert.equal(status2.pid, pid2);
    assert.equal(status2.pending, null);

    // Wrapper uses stable links and still works after switching.
    const wrapperStatus = wrapperRun(wrapper, root, home, port, ['status', '--json']);
    assert.equal(wrapperStatus.status, 0, wrapperStatus.stderr);
    assert.equal((parseJsonOutput(wrapperStatus.stdout) as Record<string, any>).buildKey, stageK2.manifest.buildKey);

    const same = run(home, port, ['upgrade', stageK2.root, '--json']);
    assert.equal(same.status, 0);
    assert.equal(same.json?.outcome, 'noop');
    assert.equal(statusOf(home, port).pid, pid2);

    const olderRefused = run(home, port, ['upgrade', stageK1.root, '--json']);
    assert.equal(olderRefused.status, 1);
    assert.equal(olderRefused.json?.code, 'downgrade_required');
    assert.equal(olderRefused.json?.reason, 'downgrade_required');
    assert.equal(statusOf(home, port).buildKey, stageK2.manifest.buildKey);
    assert.equal(statusOf(home, port).pid, pid2);

    const downgradeConfirm = run(home, port, ['upgrade', stageK1.root, '--downgrade', '--json']);
    assert.equal(downgradeConfirm.status, 1);
    assert.equal(downgradeConfirm.json?.code, 'downgrade_confirm_required');
    assert.equal(downgradeConfirm.json?.reason, 'downgrade_confirm_required');
    assert.equal(statusOf(home, port).pid, pid2);

    const downgrade = run(home, port, ['upgrade', stageK1.root, '--downgrade', '--force', '--json']);
    assert.equal(downgrade.status, 0, `${downgrade.stdout}\n${downgrade.stderr}`);
    assert.equal(downgrade.json?.outcome, 'upgraded');
    assert.equal(downgrade.json?.buildId, 'desktop@0.2.2');
    assert.equal(downgrade.json?.buildKey, stageK1.manifest.buildKey);
    const pid3 = downgrade.json!.pid as number;
    await waitFor(() => !isAlive(pid2), 5000, 'pid2 exits');
    await waitServerSettled(home);
    assert.ok(pid3 !== pid2 && isAlive(pid3));
    assert.equal(linkTarget(home, 'current'), runtimeDirName('desktop@0.2.2', stageK1.manifest.buildKey!));

    const unknownRefused = run(home, port, ['upgrade', stageKunknown.root, '--json']);
    assert.equal(unknownRefused.status, 1);
    assert.equal(unknownRefused.json?.code, 'version_unknown');
    assert.equal(unknownRefused.json?.reason, 'version_unknown');
    assert.equal(statusOf(home, port).pid, pid3);

    const unknownForced = run(home, port, ['upgrade', stageKunknown.root, '--force', '--json']);
    assert.equal(unknownForced.status, 0, `${unknownForced.stdout}\n${unknownForced.stderr}`);
    assert.equal(unknownForced.json?.outcome, 'upgraded');
    assert.equal(unknownForced.json?.buildKey, stageKunknown.manifest.buildKey);
    const pid4 = unknownForced.json!.pid as number;
    await waitFor(() => !isAlive(pid3), 5000, 'pid3 exits');
    assert.ok(pid4 !== pid3 && isAlive(pid4));

    const bad = run(home, port, ['upgrade', stageKbad.root, '--json']);
    assert.equal(bad.status, 1, `${bad.stdout}\n${bad.stderr}`);
    assert.equal(bad.json?.ok, false);
    assert.equal(bad.json?.code, 'upgrade_failed');
    assert.equal(bad.json?.outcome, 'rolled_back');
    assert.equal(bad.json?.rolledBack, true);
    assert.equal(bad.json?.reason, 'exited');
    assert.equal(bad.json?.oldPid, pid4);
    const pid5 = bad.json!.newPid as number;
    await waitFor(() => !isAlive(pid4), 5000, 'pid4 exits on bad upgrade');
    await waitServerSettled(home);
    assert.ok(pid5 !== pid4 && isAlive(pid5));
    const afterRollback = statusOf(home, port);
    assert.equal(afterRollback.running, true);
    assert.equal(afterRollback.buildKey, stageKunknown.manifest.buildKey);
    assert.equal(afterRollback.pid, pid5);
    assert.equal(afterRollback.pending, null);
    assert.equal(linkTarget(home, 'current'), runtimeDirName('desktop@0.2.2', stageKunknown.manifest.buildKey!));
    assert.equal(linkTarget(home, path.join('node', 'current')), fixtureNodeKey());

    const events = readDesktopLog(home);
    assert.ok(events.some((event) => event.msg === 'cli_upgrade' && event.data?.outcome === 'noop'));
    assert.ok(events.some((event) => event.msg === 'cli_upgrade' && event.data?.reason === 'downgrade_required'));
    assert.ok(events.some((event) => event.msg === 'cli_upgrade' && event.data?.outcome === 'rolled_back'));
    assert.ok(events.some((event) => event.msg === 'server_upgrade_completed'));
    assert.ok(events.some((event) => event.msg === 'server_upgrade_rolled_back'));
  } finally {
    safeStop(home, port);
  }
});

test('stopped upgrade switches and rolls back links without starting old service; exit 2 when rollback unavailable', async () => {
  const { home } = makeHome('stopped');
  const port = await freePort();
  try {
    const install = run(home, port, ['install', stageK1.root, '--json']);
    assert.equal(install.status, 0, install.stderr);

    // Stopped server: upgrade installs and starts the target.
    const stoppedUpgrade = run(home, port, ['upgrade', stageK2.root, '--json']);
    assert.equal(stoppedUpgrade.status, 0, `${stoppedUpgrade.stdout}\n${stoppedUpgrade.stderr}`);
    assert.equal(stoppedUpgrade.json?.outcome, 'upgraded');
    assert.equal(stoppedUpgrade.json?.buildKey, stageK2.manifest.buildKey);
    const spawnedPid = stoppedUpgrade.json!.pid as number;
    assert.ok(isAlive(spawnedPid));
    await waitServerSettled(home);
    assert.equal(statusOf(home, port).buildKey, stageK2.manifest.buildKey);
    assert.equal(linkTarget(home, 'current'), runtimeDirName('desktop@0.2.3', stageK2.manifest.buildKey!));

    const stop = run(home, port, ['stop', '--json']);
    assert.equal(stop.status, 0, stop.stderr);
    await waitFor(() => !isAlive(spawnedPid), 5000, 'stopped server exits');

    const badStopped = run(home, port, ['upgrade', stageKbad.root, '--json']);
    assert.equal(badStopped.status, 1, `${badStopped.stdout}\n${badStopped.stderr}`);
    assert.equal(badStopped.json?.outcome, 'rolled_back');
    assert.equal(badStopped.json?.rolledBack, true);
    assert.equal(linkTarget(home, 'current'), runtimeDirName('desktop@0.2.3', stageK2.manifest.buildKey!));
    const statusStopped = statusOf(home, port);
    assert.equal(statusStopped.running, false);
    assert.equal(statusStopped.state, 'stopped');
    assert.equal(statusStopped.pending, null);

    // Make the previous layout unusable for rollback, then a failing upgrade must exit 2.
    const oldBuildDir = path.join(home, 'runtime', runtimeDirName('desktop@0.2.3', stageK2.manifest.buildKey!));
    rmSync(path.join(oldBuildDir, 'web', 'dist', 'index.html'));
    const manual = run(home, port, ['upgrade', stageKbad.root, '--json']);
    assert.equal(manual.status, 2, `${manual.stdout}\n${manual.stderr}`);
    assert.equal(manual.json?.ok, false);
    assert.equal(manual.json?.code, 'upgrade_rollback_failed');
    assert.equal(manual.json?.outcome, 'rollback_failed');
    assert.equal(manual.json?.reason, 'rollback_unavailable');
    const events = readDesktopLog(home);
    assert.ok(events.some((event) => event.msg === 'cli_upgrade' && event.data?.outcome === 'rollback_failed'));
  } finally {
    safeStop(home, port);
  }
});

test('logs redact secrets in real server/desktop logs and cli_command stays minimal', async () => {
  const { home } = makeHome('redact');
  const port = await freePort();
  try {
    const install = run(home, port, ['install', stageK1.root, '--json']);
    assert.equal(install.status, 0, install.stderr);
    const start = run(home, port, ['start', '--json']);
    assert.equal(start.status, 0, start.stderr);
    const token = readToken(home);
    const serverLog = path.join(home, 'logs', 'server.log');
    const desktopLog = path.join(home, 'logs', 'desktop.log');
    writeFileSync(
      serverLog,
      `${readFileSync(serverLog, 'utf8')}line with token ${token}\nAuthorization: Bearer ${token}\n`,
    );
    const querySecret = ['leak', '777'].join('');
    writeFileSync(
      desktopLog,
      `${readFileSync(desktopLog, 'utf8')}${JSON.stringify({ msg: 'injected', token, url: `http://x/?${'to'}${'ken'}=${querySecret}` })}\n`,
    );
    const logs = run(home, port, ['logs', '--lines', '100', '--json']);
    assert.equal(logs.status, 0, logs.stderr);
    const serialized = JSON.stringify(logs.json);
    assert.equal(serialized.includes(token), false);
    assert.equal(serialized.includes(querySecret), false);
    assert.ok(serialized.includes('[REDACTED]'));
    const textLogs = run(home, port, ['logs', '--lines', '100']);
    assert.equal(textLogs.status, 0);
    assert.equal(textLogs.stdout.includes(token), false);
    assert.equal(textLogs.stdout.includes(querySecret), false);

    const events = readDesktopLog(home);
    const commandEvents = events.filter((event) => event.msg === 'cli_command');
    assert.ok(commandEvents.length >= 2);
    for (const event of commandEvents) {
      const keys = Object.keys(event.data ?? {});
      for (const key of keys) {
        assert.ok(['command', 'ok', 'reason', 'buildKey', 'pid'].includes(key), `unexpected key ${key}`);
      }
      const data = JSON.stringify(event.data);
      assert.equal(data.includes(home), false);
      assert.equal(data.includes(token), false);
      assert.equal(data.includes(stageK1.root), false);
    }
  } finally {
    safeStop(home, port);
  }
});

test('install and upgrade reject an unauthorized running server without changing state and keep the old process', async () => {
  const { home } = makeHome('unauthorized');
  const port = await freePort();
  try {
    const install = run(home, port, ['install', stageK1.root, '--json']);
    assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
    const start = run(home, port, ['start', '--json']);
    assert.equal(start.status, 0, `${start.stdout}\n${start.stderr}`);
    const pid = start.json!.pid as number;
    assert.ok(isAlive(pid));
    await fetchHealth(port, readToken(home));

    const before = runtimeStateSnapshot(home);
    const tokenFile = path.join(home, 'token');
    const originalToken = readFileSync(tokenFile, 'utf8');
    let unauthorizedInstall: CliRunResult;
    let unauthorizedUpgrade: CliRunResult;
    try {
      writeFileSync(tokenFile, 'wrong-token-for-cli-test\n');
      unauthorizedInstall = run(home, port, ['install', stageK2.root, '--json']);
      unauthorizedUpgrade = run(home, port, ['upgrade', stageK2.root, '--json']);
    } finally {
      writeFileSync(tokenFile, originalToken);
    }
    assert.equal(unauthorizedInstall.status, 1, unauthorizedInstall.stdout);
    assert.equal(unauthorizedInstall.json?.ok, false);
    assert.equal(unauthorizedInstall.json?.code, 'server_running');
    assert.equal(unauthorizedInstall.json?.reason, 'identity_unverified');
    assert.equal(unauthorizedUpgrade.status, 1, unauthorizedUpgrade.stdout);
    assert.equal(unauthorizedUpgrade.json?.ok, false);
    assert.equal(unauthorizedUpgrade.json?.code, 'server_running');
    assert.equal(unauthorizedUpgrade.json?.reason, 'identity_unverified');
    assert.deepEqual(runtimeStateSnapshot(home), before);
    assert.ok(isAlive(pid), 'old server process still alive');
    const health = await fetchHealth(port, readToken(home));
    assert.equal(health.pid, pid);
    assert.equal(health.runtimeBuildKey, stageK1.manifest.buildKey);
    const status = statusOf(home, port);
    assert.equal(status.running, true);
    assert.equal(status.pid, pid);
    assert.equal(status.buildKey, stageK1.manifest.buildKey);
    const events = readDesktopLog(home);
    assert.ok(
      events.some(
        (event) =>
          event.msg === 'cli_install' && event.data?.ok === false && event.data?.reason === 'identity_unverified',
      ),
    );
    assert.ok(events.some((event) => event.msg === 'cli_upgrade' && event.data?.reason === 'identity_unverified'));
  } finally {
    safeStop(home, port);
  }
});

test('install and upgrade enforce SHA256SUMS and reject tampered, unsafe or incomplete archives without state changes', async () => {
  const { root, home } = makeHome('integrity');
  const port = await freePort();
  try {
    const install = run(home, port, ['install', stageK1.root, '--json']);
    assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
    const before = runtimeStateSnapshot(home);
    const variantsRoot = path.join(root, '归档 变体');
    mkdirSync(variantsRoot, { recursive: true });

    const validRoot = path.join(variantsRoot, 'valid');
    cloneStage(stageK2.root, validRoot, () => {});
    const validDryInstall = run(home, port, ['install', validRoot, '--dry-run', '--json']);
    assert.equal(validDryInstall.status, 0, `${validDryInstall.stdout}\n${validDryInstall.stderr}`);
    assert.equal(validDryInstall.json?.ok, true);
    assert.deepEqual(runtimeStateSnapshot(home), before);

    const outsideFile = path.join(root, 'outside-secret.txt');
    writeFileSync(outsideFile, 'outside\n');
    const outsideDir = path.join(root, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, 'index.ts'), '// outside\n');

    const appendSums = (target: string, line: string): void => {
      const sumsPath = path.join(target, 'SHA256SUMS');
      writeFileSync(sumsPath, `${readFileSync(sumsPath, 'utf8')}${line}\n`);
    };
    const cases: Array<{ label: string; reason: string; mutate: (target: string) => void }> = [
      {
        label: 'checksum-mismatch',
        reason: 'checksum_mismatch',
        mutate: (target) => {
          const file = path.join(target, 'server', 'runtime-build-note.txt');
          writeFileSync(file, `${readFileSync(file, 'utf8')}tampered\n`);
        },
      },
      {
        label: 'sums-missing',
        reason: 'sums_missing',
        mutate: (target) => rmSync(path.join(target, 'SHA256SUMS')),
      },
      {
        label: 'sums-invalid',
        reason: 'sums_invalid',
        mutate: (target) => writeFileSync(path.join(target, 'SHA256SUMS'), 'not-a-valid-sums-file\n'),
      },
      {
        label: 'path-traversal',
        reason: 'path_unsafe',
        mutate: (target) => appendSums(target, `${'0'.repeat(64)}  ../escape.txt`),
      },
      {
        label: 'absolute-path',
        reason: 'path_unsafe',
        mutate: (target) => appendSums(target, `${'0'.repeat(64)}  /etc/passwd`),
      },
      {
        label: 'backslash-path',
        reason: 'path_unsafe',
        mutate: (target) => appendSums(target, `${'0'.repeat(64)}  ..\\escape.txt`),
      },
      {
        label: 'symlink-leaf-escape',
        reason: 'symlink_escape',
        mutate: (target) => {
          const file = path.join(target, 'server', 'src', 'index.ts');
          rmSync(file);
          symlinkSync(outsideFile, file);
        },
      },
      {
        label: 'symlink-parent-escape',
        reason: 'symlink_escape',
        mutate: (target) => {
          const dir = path.join(target, 'server', 'src');
          rmSync(dir, { recursive: true, force: true });
          symlinkSync(outsideDir, dir, 'dir');
        },
      },
      {
        label: 'unlisted-file',
        reason: 'unlisted_file',
        mutate: (target) => writeFileSync(path.join(target, 'server', 'extra-unlisted.txt'), 'extra\n'),
      },
      {
        label: 'missing-listed-file',
        reason: 'file_missing',
        mutate: (target) => rmSync(path.join(target, 'web', 'dist', 'index.html')),
      },
    ];

    for (const item of cases) {
      const target = path.join(variantsRoot, item.label);
      cloneStage(stageK2.root, target, () => {});
      item.mutate(target);
      for (const command of ['install', 'upgrade'] as const) {
        const result = run(home, port, [command, target, '--json']);
        assert.equal(result.status, 1, `${item.label} ${command}: ${result.stdout}\n${result.stderr}`);
        assert.equal(result.json?.ok, false, `${item.label} ${command}`);
        assert.equal(result.json?.code, 'archive_integrity_failed', `${item.label} ${command}`);
        assert.equal(result.json?.reason, item.reason, `${item.label} ${command}`);
        const message = String(result.json?.message ?? '');
        assert.equal(message.includes(home), false, `${item.label} message leaks home`);
        assert.equal(message.includes(target), false, `${item.label} message leaks archive path`);
        assert.deepEqual(runtimeStateSnapshot(home), before, `${item.label} ${command} changed state`);
      }
    }
    const events = readDesktopLog(home);
    assert.ok(
      events.some(
        (event) =>
          event.msg === 'cli_install' && event.data?.ok === false && event.data?.reason === 'checksum_mismatch',
      ),
    );
    assert.ok(events.some((event) => event.msg === 'cli_upgrade' && event.data?.reason === 'checksum_mismatch'));
  } finally {
    safeStop(home, port);
  }
});
