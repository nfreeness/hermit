import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHostAdapter } from '../../packages/platform/src/host.ts';
import {
  createServiceController,
  serviceLabel,
  type ServiceCommand,
  type ServiceCommandResult,
  type ServiceController,
  type ServiceDefinitionOptions,
  type ServiceKind,
  type ServiceStatus,
} from '../../packages/platform/src/service/manager.ts';
import { CLI_EXIT } from '../../server/src/cli/errors.ts';
import { defaultCliIO, type CliIO } from '../../server/src/cli/context.ts';
import { runCli } from '../../server/src/cli/run.ts';
import { buildStage, prepareCliHome, readDesktopLog } from './fixtures/hermitCliFixture.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function captureIO(overrides: Partial<CliIO> = {}): { io: CliIO; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIO = {
    ...defaultCliIO({}),
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    isTty: false,
    confirm: async () => false,
    ...overrides,
  };
  return { io, stdout, stderr };
}

function parsePayload(stdout: string[]): Record<string, any> {
  return JSON.parse(stdout.join('\n')) as Record<string, any>;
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

function testEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HERMIT_')) delete env[key];
  }
  env.PATH = process.env.PATH ?? '/usr/bin:/bin';
  return Object.assign(env, extra);
}

interface StubServiceOptions {
  kind?: ServiceKind | null;
  label?: string;
  state?: ServiceStatus['state'];
  reason?: string;
  managedRunning?: boolean;
  pid?: number;
  lastResult?: string | null;
  installFailure?: string;
  uninstallFailure?: string;
  definitionPath?: string | null;
}

function makeStubService(options: StubServiceOptions = {}): {
  controller: ServiceController;
  calls: {
    install: ServiceDefinitionOptions[];
    uninstall: number;
    ensureStarted: number;
    startService: number;
    stopService: number;
  };
  state: ServiceStatus;
  setState(next: Partial<ServiceStatus>): void;
} {
  const kind = options.kind === undefined ? 'launchd' : options.kind;
  const label = options.label ?? 'dev.hermitai.server.deadbeef';
  const calls = {
    install: [] as ServiceDefinitionOptions[],
    uninstall: 0,
    ensureStarted: 0,
    startService: 0,
    stopService: 0,
  };
  const holder = {
    state: {
      state: options.state ?? 'not_installed',
      kind,
      label,
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.managedRunning !== undefined ? { managedRunning: options.managedRunning } : {}),
      ...(options.pid !== undefined ? { pid: options.pid } : {}),
      ...(options.lastResult !== undefined ? { lastResult: options.lastResult } : {}),
    } as ServiceStatus,
    setState(next: Partial<ServiceStatus>) {
      holder.state = { ...holder.state, ...next };
    },
  };
  const controller: ServiceController = {
    kind,
    label,
    name: label,
    definitionPath: options.definitionPath ?? null,
    serviceFilePath: () => options.definitionPath ?? null,
    status: async () => ({ ...holder.state }),
    install: async (input = {}) => {
      calls.install.push(input);
      if (options.installFailure) {
        return { ok: false, reason: options.installFailure, status: { ...holder.state } };
      }
      holder.state = {
        ...holder.state,
        state: 'installed_enabled',
        managedRunning: false,
        lastResult: null,
      };
      return { ok: true, status: { ...holder.state } };
    },
    uninstall: async () => {
      calls.uninstall += 1;
      if (options.uninstallFailure) {
        return { ok: false, reason: options.uninstallFailure, status: { ...holder.state } };
      }
      holder.state = { ...holder.state, state: 'not_installed', managedRunning: false };
      return { ok: true, status: { ...holder.state } };
    },
    ensureStarted: async () => {
      calls.ensureStarted += 1;
      holder.state = { ...holder.state, state: 'installed_enabled', managedRunning: true };
      return { ok: true, status: { ...holder.state } };
    },
    startService: async () => {
      calls.startService += 1;
      holder.state = { ...holder.state, state: 'installed_enabled', managedRunning: true };
      return { ok: true, status: { ...holder.state } };
    },
    stopService: async () => {
      calls.stopService += 1;
      holder.state = { ...holder.state, managedRunning: false };
      return { ok: true, status: { ...holder.state } };
    },
  };
  return { controller, calls, state: holder.state, setState: holder.setState };
}

function makeHost(service: ServiceController, options: Parameters<typeof createHostAdapter>[0] = {}) {
  return createHostAdapter({
    platform: 'darwin',
    env: testEnv(),
    defaultHome: '/default/hermit-ai',
    service,
    ...options,
  });
}

interface FakeServer {
  port: number;
  url: string;
  requests: Array<{ method: string; url: string; body?: Record<string, unknown> }>;
  alive: boolean;
  close(): Promise<void>;
}

async function startFakeHermitServer(
  options: {
    pid?: number;
    bootId?: string;
    activeRuns?: number;
    activeTasks?: number;
    activeTerminals?: number;
    runtimeBuildKey?: string;
    onConfirmedStop?: () => void;
  } = {},
): Promise<FakeServer> {
  const port = await freePort();
  const pid = options.pid ?? 4242;
  const fake: FakeServer = {
    port,
    url: `http://127.0.0.1:${port}`,
    requests: [],
    alive: true,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      let body: Record<string, unknown> | undefined;
      if (raw.trim()) {
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          body = undefined;
        }
      }
      fake.requests.push({ method: req.method ?? 'GET', url: req.url ?? '/', ...(body ? { body } : {}) });
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && req.url === '/api/health') {
        send(200, {
          app: 'hermit',
          version: '0.2.2',
          buildId: 'desktop@0.2.2',
          runtimeBuildKey: options.runtimeBuildKey ?? 'buildkey1234567890123456',
          runtimeLauncher: 'node',
          runtimePlatform: process.platform,
          runtimeArch: process.arch,
          pid,
          port,
          bootId: options.bootId ?? 'boot-1',
          owner: 'cli',
          activeRuns: options.activeRuns ?? 0,
          activeTasks: options.activeTasks ?? 0,
          activeTerminals: options.activeTerminals ?? 0,
        });
        return;
      }
      if (req.method === 'GET' && req.url === '/api/meta') {
        send(200, { capabilities: ['server_stop'] });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/server/stop') {
        const confirm = body?.confirm === true;
        if (
          !confirm &&
          ((options.activeRuns ?? 0) > 0 || (options.activeTasks ?? 0) > 0 || (options.activeTerminals ?? 0) > 0)
        ) {
          send(409, {
            reason: 'busy',
            activeRuns: options.activeRuns ?? 0,
            activeTasks: options.activeTasks ?? 0,
            activeTerminals: options.activeTerminals ?? 0,
          });
          return;
        }
        fake.alive = false;
        (options.onConfirmedStop ?? (() => undefined))();
        send(200, { ok: true });
        return;
      }
      send(404, { error: 'not_found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return fake;
}

async function prepareInstalledHome(
  options: { withToken?: string } = {},
): Promise<{ root: string; home: string; stageRoot: string; port: number; buildKey: string }> {
  const root = tempDir('hermit-cli-service-');
  const home = path.join(root, 'home 中文 空格');
  const stageRoot = path.join(root, 'stage');
  const stage = buildStage({ root: stageRoot, version: '0.2.2', builtAt: '2026-12-01T00:00:00.000Z' });
  prepareCliHome(home, stage.manifest.depsKey);
  if (options.withToken) writeFileSync(path.join(home, 'token'), `${options.withToken}\n`);
  const port = await freePort();
  const stub = makeStubService({ state: 'not_installed' });
  const captured = captureIO({
    env: testEnv(),
    host: makeHost(stub.controller, { home, defaultHome: '/default/hermit-ai' }),
  });
  const code = await runCli(['--home', home, '--port', String(port), 'install', stageRoot, '--json'], captured.io);
  assert.equal(code, CLI_EXIT.OK, captured.stdout.join('\n') + captured.stderr.join('\n'));
  return { root, home, stageRoot, port, buildKey: stage.manifest.buildKey ?? '' };
}

/** Fake process identity for pid 4242 used by `LocalServer.stop`. */
function fakeProcessHost(service: ServiceController, home: string, port: number, fake: FakeServer) {
  const lstart = 'Tue Dec 29 10:00:00 2026';
  const startedAt = new Date('2026-12-29T10:00:00.000Z').toISOString();
  writeFileSync(
    path.join(home, 'server.json'),
    JSON.stringify({
      app: 'hermit',
      pid: 4242,
      port,
      bootId: 'boot-1',
      startedAt,
    }),
  );
  const host = createHostAdapter({
    platform: 'darwin',
    env: testEnv(),
    home,
    defaultHome: '/default/hermit-ai',
    service,
    alive: (pid) => pid === 4242 && fake.alive,
    kill: () => {
      fake.alive = false;
      return true;
    },
    execSync: (file, args) => {
      if (file === 'ps' && args.includes('-p') && args.includes('4242')) {
        return {
          stdout: `${lstart} node ${path.join(home, 'runtime', 'current', 'server', 'src', 'index.ts')} hermit\n`,
          stderr: '',
        };
      }
      throw new Error(`unexpected execSync ${file} ${args.join(' ')}`);
    },
  });
  return host;
}

test('service commands report unsupported with exit 65 and stable JSON fields without leaking secrets', async () => {
  const home = tempDir('hermit-cli-service-unsupported-');
  try {
    const token = 'svc-awjo-zohtg-9074008653';
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, 'token'), `${token}\n`);
    const commands: ServiceCommand[] = [];
    const host = createHostAdapter({
      platform: 'linux',
      home,
      defaultHome: '/default/hermit-ai',
      env: testEnv(),
      serviceRunner: async (command) => {
        commands.push(command);
        return { ok: false, stdout: '', stderr: 'Failed to connect to bus: No medium found', code: 'ENOENT' };
      },
    });
    const expectedLabel = serviceLabel('linux', home, '/default/hermit-ai');
    for (const sub of ['status', 'install', 'uninstall'] as const) {
      const captured = captureIO({ env: testEnv(), platform: 'linux', host });
      const code = await runCli(['--home', home, '--port', '19991', 'service', sub, '--json'], captured.io);
      assert.equal(code, CLI_EXIT.UNSUPPORTED, sub);
      const payload = parsePayload(captured.stdout);
      assert.equal(payload.ok, false);
      assert.equal(payload.code, 'service_unsupported');
      assert.equal(payload.reason, 'no_systemd');
      assert.equal(payload.state, 'unsupported');
      assert.equal(payload.kind, 'systemd');
      assert.equal(payload.label, expectedLabel);
      assert.equal(payload.managedRunning, false);
      assert.equal(payload.lastResult, null);
      const serialized = JSON.stringify(payload);
      assert.equal(serialized.includes(home), false);
      assert.equal(serialized.includes(token), false);
      assert.equal(captured.stderr.length, 0);
    }
    // Human output explains the reason with a stable code.
    const human = captureIO({ env: testEnv(), platform: 'linux', host });
    const humanCode = await runCli(['--home', home, '--port', '19991', 'service', 'status'], human.io);
    assert.equal(humanCode, CLI_EXIT.UNSUPPORTED);
    assert.ok(human.stderr.join('\n').includes('no_systemd'));

    const rawLog = readFileSync(path.join(home, 'logs', 'desktop.log'), 'utf8');
    assert.equal(rawLog.includes(token), false);
    assert.equal(rawLog.includes(home), false);
    const failed = readDesktopLog(home).filter((event) => event.msg === 'service_install_failed');
    assert.equal(failed[0]?.data?.reason, 'no_systemd');
    const requested = readDesktopLog(home).filter((event) => event.msg === 'service_install_requested');
    assert.equal(requested.length, 1);
    assert.deepEqual(Object.keys(requested[0]?.data ?? {}).sort(), ['kind', 'label']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('service install/status/uninstall use the controller and expose stable fields', async () => {
  const { root, home, port } = await prepareInstalledHome({ withToken: 'svc-token-secret-12345' });
  try {
    const stub = makeStubService({ state: 'not_installed', definitionPath: path.join(home, 'service.plist') });
    const host = makeHost(stub.controller, { home, defaultHome: '/default/hermit-ai' });
    const install = captureIO({ env: testEnv(), host });
    const code = await runCli(['--home', home, '--port', String(port), 'service', 'install', '--json'], install.io);
    assert.equal(code, CLI_EXIT.OK, install.stdout.join('\n') + install.stderr.join('\n'));
    const payload = parsePayload(install.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, 'install');
    assert.equal(payload.state, 'installed_enabled');
    assert.equal(payload.kind, 'launchd');
    assert.equal(payload.label, 'dev.hermitai.server.deadbeef');
    assert.equal(payload.managedRunning, false);
    assert.equal(payload.lastResult, null);
    assert.equal(payload.changed, true);
    assert.equal(payload.alreadyEnabled, false);
    assert.equal(payload.handoverDeferred, false);
    assert.equal(payload.serverRunning, false);
    assert.equal(stub.calls.install.length, 1);
    const def = stub.calls.install[0]!;
    assert.ok(def.entryPath?.endsWith(path.join('runtime', 'current', 'server', 'src', 'index.ts')));
    assert.equal(def.entryPath?.includes('--role'), false);
    assert.ok(def.nodePath?.endsWith(path.join('runtime', 'node', 'current', 'bin', 'node')));
    assert.equal(def.env?.HERMIT_SERVICE_MANAGED, '1');
    assert.equal(def.env?.HERMIT_STATE_DIR, home);
    assert.equal(def.env?.HERMIT_OWNER, 'cli');
    assert.equal(def.env?.HERMIT_KEEP_AWAKE, '1');
    assert.equal(JSON.stringify(def).includes('svc-token-secret-12345'), false);
    assert.equal(readDesktopLog(home).filter((e) => e.msg === 'service_installed').length, 1);

    const status = captureIO({ env: testEnv(), host });
    const statusCode = await runCli(['--home', home, '--port', String(port), 'service', 'status', '--json'], status.io);
    assert.equal(statusCode, CLI_EXIT.OK);
    const statusPayload = parsePayload(status.stdout);
    assert.equal(statusPayload.action, 'status');
    assert.equal(statusPayload.state, 'installed_enabled');
    assert.equal(statusPayload.managedRunning, false);
    assert.equal(statusPayload.serviceManaged, false);
    assert.equal(statusPayload.handoverDeferred, false);
    assert.equal(statusPayload.serverRunning, false);
    assert.equal(statusPayload.serverPid, null);
    assert.equal(statusPayload.lastResult, null);

    const uninstall = captureIO({ env: testEnv(), host });
    const uninstallCode = await runCli(
      ['--home', home, '--port', String(port), 'service', 'uninstall', '--json'],
      uninstall.io,
    );
    assert.equal(uninstallCode, CLI_EXIT.OK);
    const uninstallPayload = parsePayload(uninstall.stdout);
    assert.equal(uninstallPayload.action, 'uninstall');
    assert.equal(uninstallPayload.state, 'not_installed');
    assert.equal(uninstallPayload.changed, true);
    assert.equal(uninstallPayload.serviceStopped, false);
    assert.equal(uninstallPayload.detachedServerRunning, false);
    assert.equal(stub.calls.uninstall, 1);
    assert.equal(readDesktopLog(home).filter((e) => e.msg === 'service_uninstalled').length, 1);

    // Second uninstall is idempotent and does not call the controller again.
    const again = captureIO({ env: testEnv(), host });
    const againCode = await runCli(
      ['--home', home, '--port', String(port), 'service', 'uninstall', '--json'],
      again.io,
    );
    assert.equal(againCode, CLI_EXIT.OK);
    const againPayload = parsePayload(again.stdout);
    assert.equal(againPayload.changed, false);
    assert.equal(stub.calls.uninstall, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('service install while a server is running defers handover without interrupting or rewriting the owner', async () => {
  const { root, home } = await prepareInstalledHome();
  const fake = await startFakeHermitServer({ pid: 5555 });
  try {
    const ownerFile = path.join(home, 'server.json');
    writeFileSync(
      ownerFile,
      JSON.stringify({
        app: 'hermit',
        pid: 5555,
        port: fake.port,
        bootId: 'boot-1',
        startedAt: '2026-12-29T10:00:00.000Z',
      }),
    );
    const ownerBefore = readFileSync(ownerFile);
    const stub = makeStubService({ state: 'not_installed' });
    const host = makeHost(stub.controller, { home, defaultHome: '/default/hermit-ai' });
    const install = captureIO({ env: testEnv(), host });
    const code = await runCli(
      ['--home', home, '--port', String(fake.port), 'service', 'install', '--json'],
      install.io,
    );
    assert.equal(code, CLI_EXIT.OK, install.stdout.join('\n') + install.stderr.join('\n'));
    const payload = parsePayload(install.stdout);
    assert.equal(payload.state, 'installed_enabled');
    assert.equal(payload.managedRunning, false);
    assert.equal(payload.serverRunning, true);
    assert.equal(payload.handoverDeferred, true);
    assert.equal(payload.alreadyEnabled, false);
    assert.equal(stub.calls.install.length, 1);
    assert.equal(stub.calls.stopService, 0);
    assert.deepEqual(readFileSync(ownerFile), ownerBefore);
    assert.equal(fake.alive, true);
    assert.equal(
      fake.requests.some((r) => r.method === 'POST' && r.url === '/api/server/stop'),
      false,
    );
    assert.equal(
      readDesktopLog(home).filter((e) => e.msg === 'service_handover_deferred')[0]?.data?.reason,
      'server_running',
    );

    const status = captureIO({ env: testEnv(), host });
    const statusCode = await runCli(
      ['--home', home, '--port', String(fake.port), 'service', 'status', '--json'],
      status.io,
    );
    assert.equal(statusCode, CLI_EXIT.OK);
    const statusPayload = parsePayload(status.stdout);
    assert.equal(statusPayload.state, 'installed_enabled');
    assert.equal(statusPayload.managedRunning, false);
    assert.equal(statusPayload.serverRunning, true);
    assert.equal(statusPayload.serverPid, 5555);
    assert.equal(statusPayload.serviceManaged, false);
    assert.equal(statusPayload.handoverDeferred, true);

    const human = captureIO({ env: testEnv(), host });
    const humanCode = await runCli(['--home', home, '--port', String(fake.port), 'service', 'status'], human.io);
    assert.equal(humanCode, CLI_EXIT.OK);
    const humanOut = human.stdout.join('\n');
    assert.ok(humanOut.includes('非系统服务托管'));
    assert.ok(humanOut.includes('下次启动或切换版本后由系统服务托管'));
  } finally {
    await fake.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('service install is idempotent when the manager already runs the server at the health pid', async () => {
  const { root, home } = await prepareInstalledHome();
  const fake = await startFakeHermitServer({ pid: 4242 });
  try {
    const stub = makeStubService({
      state: 'installed_enabled',
      managedRunning: true,
      pid: 4242,
      lastResult: '0',
    });
    const host = makeHost(stub.controller, { home, defaultHome: '/default/hermit-ai' });
    const install = captureIO({ env: testEnv(), host });
    const code = await runCli(
      ['--home', home, '--port', String(fake.port), 'service', 'install', '--json'],
      install.io,
    );
    assert.equal(code, CLI_EXIT.OK);
    const payload = parsePayload(install.stdout);
    assert.equal(payload.changed, false);
    assert.equal(payload.alreadyEnabled, true);
    assert.equal(payload.managedRunning, true);
    assert.equal(payload.pid, 4242);
    assert.equal(payload.handoverDeferred, false);
    assert.equal(stub.calls.install.length, 0);

    const status = captureIO({ env: testEnv(), host });
    const statusCode = await runCli(
      ['--home', home, '--port', String(fake.port), 'service', 'status', '--json'],
      status.io,
    );
    assert.equal(statusCode, CLI_EXIT.OK);
    const statusPayload = parsePayload(status.stdout);
    assert.equal(statusPayload.serviceManaged, true);
    assert.equal(statusPayload.handoverDeferred, false);
    assert.equal(statusPayload.managedRunning, true);
    assert.equal(statusPayload.pid, 4242);
    assert.equal(statusPayload.lastResult, '0');
  } finally {
    await fake.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('service uninstall removes the unit only and never touches a detached running server', async () => {
  const { root, home } = await prepareInstalledHome();
  const fake = await startFakeHermitServer({ pid: 5555 });
  try {
    const stub = makeStubService({ state: 'installed_enabled', managedRunning: false });
    const host = makeHost(stub.controller, { home, defaultHome: '/default/hermit-ai' });
    const uninstall = captureIO({ env: testEnv(), host });
    const code = await runCli(
      ['--home', home, '--port', String(fake.port), 'service', 'uninstall', '--json'],
      uninstall.io,
    );
    assert.equal(code, CLI_EXIT.OK, uninstall.stdout.join('\n') + uninstall.stderr.join('\n'));
    const payload = parsePayload(uninstall.stdout);
    assert.equal(payload.changed, true);
    assert.equal(payload.serviceStopped, false);
    assert.equal(payload.detachedServerRunning, true);
    assert.equal(stub.calls.uninstall, 1);
    assert.equal(stub.calls.stopService, 0);
    assert.equal(fake.alive, true);
    assert.equal(
      fake.requests.some((r) => r.method === 'POST'),
      false,
    );

    const human = captureIO({ env: testEnv(), host });
    stub.setState({ state: 'installed_enabled' });
    const humanCode = await runCli(['--home', home, '--port', String(fake.port), 'service', 'uninstall'], human.io);
    assert.equal(humanCode, CLI_EXIT.OK);
    assert.ok(human.stdout.join('\n').includes('当前运行中的本地服务未受影响'));
  } finally {
    await fake.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('service uninstall busy server: non-TTY rejects without --force, TTY asks, --force stops then uninstalls', async () => {
  const { root, home } = await prepareInstalledHome({ withToken: 'cli-token-secret-xyz' });
  const fake = await startFakeHermitServer({ pid: 4242, activeRuns: 1, activeTasks: 2, activeTerminals: 0 });
  try {
    const stub = makeStubService({ state: 'installed_enabled', managedRunning: true, pid: 4242 });
    const host = fakeProcessHost(stub.controller, home, fake.port, fake);

    // Non-TTY without --force: refused, service stays installed.
    const refused = captureIO({ env: testEnv(), host });
    const refusedCode = await runCli(
      ['--home', home, '--port', String(fake.port), 'service', 'uninstall', '--json'],
      refused.io,
    );
    assert.equal(refusedCode, CLI_EXIT.FAILED);
    const refusedPayload = parsePayload(refused.stdout);
    assert.equal(refusedPayload.ok, false);
    assert.equal(refusedPayload.code, 'busy');
    assert.equal(refusedPayload.reason, 'busy');
    assert.equal(refusedPayload.activeRuns, 1);
    assert.equal(refusedPayload.activeTasks, 2);
    assert.equal(stub.calls.uninstall, 0);
    assert.equal(readDesktopLog(home).filter((e) => e.msg === 'service_uninstall_failed')[0]?.data?.reason, 'busy');

    // TTY answered no: refused as well.
    const questions: string[] = [];
    const declined = captureIO({
      env: testEnv(),
      host,
      isTty: true,
      confirm: async (question) => {
        questions.push(question);
        return false;
      },
    });
    const declinedCode = await runCli(
      ['--home', home, '--port', String(fake.port), 'service', 'uninstall', '--json'],
      declined.io,
    );
    assert.equal(declinedCode, CLI_EXIT.FAILED);
    assert.equal(questions.length, 1);
    assert.ok(questions[0]?.includes('服务正忙'));
    assert.equal(stub.calls.uninstall, 0);

    // --force confirms and stops through the owner API, then uninstalls.
    const forced = captureIO({ env: testEnv(), host });
    const forcedCode = await runCli(
      ['--home', home, '--port', String(fake.port), 'service', 'uninstall', '--force', '--json'],
      forced.io,
    );
    assert.equal(forcedCode, CLI_EXIT.OK, forced.stdout.join('\n') + forced.stderr.join('\n'));
    const forcedPayload = parsePayload(forced.stdout);
    assert.equal(forcedPayload.changed, true);
    assert.equal(forcedPayload.serviceStopped, true);
    assert.equal(stub.calls.uninstall, 1);
    assert.equal(fake.alive, false);
    assert.ok(
      fake.requests.some((r) => r.method === 'POST' && r.url === '/api/server/stop' && r.body?.confirm === true),
    );
  } finally {
    await fake.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('install --service chains idempotently, dry-run previews, and failure keeps the installed runtime', async () => {
  const root = tempDir('hermit-cli-install-service-');
  const home = path.join(root, 'home');
  const stageRoot = path.join(root, 'stage');
  const stage = buildStage({ root: stageRoot, version: '0.2.2', builtAt: '2026-12-01T00:00:00.000Z' });
  try {
    prepareCliHome(home, stage.manifest.depsKey);
    const port = await freePort();
    const stub = makeStubService({ state: 'not_installed' });
    const host = makeHost(stub.controller, { home, defaultHome: '/default/hermit-ai' });

    const dry = captureIO({ env: testEnv(), host });
    const dryCode = await runCli(
      ['--home', home, '--port', String(port), 'install', stageRoot, '--service', '--dry-run', '--json'],
      dry.io,
    );
    assert.equal(dryCode, CLI_EXIT.OK, dry.stdout.join('\n') + dry.stderr.join('\n'));
    const dryPayload = parsePayload(dry.stdout);
    assert.equal(dryPayload.dryRun, true);
    assert.equal(dryPayload.service?.action, 'install');
    assert.equal(stub.calls.install.length, 0);

    const install = captureIO({ env: testEnv(), host });
    const installCode = await runCli(
      ['--home', home, '--port', String(port), 'install', stageRoot, '--service', '--json'],
      install.io,
    );
    assert.equal(installCode, CLI_EXIT.OK, install.stdout.join('\n') + install.stderr.join('\n'));
    const payload = parsePayload(install.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.installed, true);
    assert.equal(payload.service?.action, 'install');
    assert.equal(payload.service?.state, 'installed_enabled');
    assert.equal(stub.calls.install.length, 1);
    const installLog = readDesktopLog(home).filter((e) => e.msg === 'cli_install' && e.data?.ok === true);
    assert.equal(installLog.at(-1)?.data?.service, 'installed_enabled');

    // Idempotent re-run with the manager already running the server at health pid.
    const fake = await startFakeHermitServer({ pid: 4242, runtimeBuildKey: stage.manifest.buildKey });
    try {
      stub.setState({ state: 'installed_enabled', managedRunning: true, pid: 4242 });
      const healthInstall = captureIO({ env: testEnv(), host });
      const healthCode = await runCli(
        ['--home', home, '--port', String(fake.port), 'install', stageRoot, '--service', '--json'],
        healthInstall.io,
      );
      assert.equal(healthCode, CLI_EXIT.OK, healthInstall.stdout.join('\n') + healthInstall.stderr.join('\n'));
      const healthPayload = parsePayload(healthInstall.stdout);
      assert.equal(healthPayload.service?.alreadyEnabled, true);
      assert.equal(healthPayload.service?.changed, false);
      assert.equal(stub.calls.install.length, 1);
    } finally {
      await fake.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const failRoot = tempDir('hermit-cli-install-service-fail-');
  const failHome = path.join(failRoot, 'home');
  const failStage = path.join(failRoot, 'stage');
  const failStageInfo = buildStage({ root: failStage, version: '0.2.2', builtAt: '2026-12-01T00:00:00.000Z' });
  try {
    prepareCliHome(failHome, failStageInfo.manifest.depsKey);
    const port = await freePort();
    const unsupported = makeStubService({
      kind: 'systemd',
      label: 'hermit.service',
      state: 'unsupported',
      reason: 'no_systemd',
    });
    const host = makeHost(unsupported.controller, { home: failHome, defaultHome: '/default/hermit-ai' });
    const failed = captureIO({ env: testEnv(), host });
    const code = await runCli(
      ['--home', failHome, '--port', String(port), 'install', failStage, '--service', '--json'],
      failed.io,
    );
    assert.equal(code, CLI_EXIT.UNSUPPORTED, failed.stdout.join('\n') + failed.stderr.join('\n'));
    const payload = parsePayload(failed.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'service_unsupported');
    assert.equal(payload.reason, 'no_systemd');
    assert.ok(String(payload.message).includes('运行时已安装'));
    assert.ok(existsSync(path.join(failHome, 'runtime', 'current')));
    assert.equal(unsupported.calls.install.length, 0);
    const failedLog = readDesktopLog(failHome).filter((e) => e.msg === 'cli_install' && e.data?.ok === false);
    assert.equal(failedLog[0]?.data?.reason, 'no_systemd');
  } finally {
    rmSync(failRoot, { recursive: true, force: true });
  }
});

test('darwin launch agent install writes a private plist with stable paths and no token', {
  skip: process.platform !== 'darwin',
}, async () => {
  const { root, home, port } = await prepareInstalledHome({ withToken: 'plist-token-secret-999' });
  const launchAgentsDir = path.join(root, 'LaunchAgents 隔离');
  try {
    const label = serviceLabel('darwin', home, '/default/hermit-ai');
    assert.ok(label.startsWith('dev.hermitai.server.'));
    const state = { loaded: false, running: false, pid: undefined as number | undefined };
    const commands: ServiceCommand[] = [];
    const runner = async (command: ServiceCommand): Promise<ServiceCommandResult> => {
      commands.push(command);
      if (command.file !== 'launchctl') return { ok: false, stdout: '', stderr: 'unexpected', code: 'ENOENT' };
      const sub = command.args[0];
      if (sub === 'version') return { ok: true, stdout: 'launchctl version: 1.0\n', stderr: '', code: 0 };
      if (sub === 'print') {
        if (!state.loaded) {
          return { ok: false, stdout: '', stderr: 'Could not find service', code: 113 };
        }
        const pidLine = state.pid ? `\tpid = ${state.pid}\n` : '';
        return {
          ok: true,
          stdout: `gui/501/${label} = {\n\tstate = ${state.running ? 'running' : 'waiting'}\n${pidLine}\tlast exit code = 0\n}\n`,
          stderr: '',
          code: 0,
        };
      }
      if (sub === 'bootstrap') {
        state.loaded = true;
        return { ok: true, stdout: '', stderr: '', code: 0 };
      }
      if (sub === 'enable') return { ok: true, stdout: '', stderr: '', code: 0 };
      if (sub === 'bootout') {
        state.loaded = false;
        state.running = false;
        state.pid = undefined;
        return { ok: true, stdout: '', stderr: '', code: 0 };
      }
      return { ok: true, stdout: '', stderr: '', code: 0 };
    };
    const service = createServiceController({
      platform: 'darwin',
      home,
      defaultHome: '/default/hermit-ai',
      uid: 501,
      launchAgentsDir,
      env: testEnv({ HERMIT_SERVICE_LAUNCH_AGENTS_DIR: launchAgentsDir }),
      runner,
    });
    const host = makeHost(service, { home, defaultHome: '/default/hermit-ai' });

    const install = captureIO({ env: testEnv(), host });
    const code = await runCli(['--home', home, '--port', String(port), 'service', 'install', '--json'], install.io);
    assert.equal(code, CLI_EXIT.OK, install.stdout.join('\n') + install.stderr.join('\n'));
    const payload = parsePayload(install.stdout);
    assert.equal(payload.state, 'installed_enabled');
    assert.equal(payload.kind, 'launchd');
    assert.equal(payload.label, label);
    assert.equal(payload.managedRunning, false);

    const plistPath = path.join(launchAgentsDir, `${label}.plist`);
    assert.ok(existsSync(plistPath));
    assert.equal(statSync(plistPath).mode & 0o777, 0o600);
    const plist = readFileSync(plistPath, 'utf8');
    assert.ok(plist.includes(`<string>${label}</string>`));
    assert.ok(plist.includes(path.join(home, 'runtime', 'node', 'current', 'bin', 'node')));
    assert.ok(plist.includes(path.join(home, 'runtime', 'current', 'server', 'src', 'index.ts')));
    assert.ok(plist.includes('<key>HERMIT_SERVICE_MANAGED</key>'));
    assert.ok(plist.includes('<string>1</string>'));
    assert.ok(plist.includes('<key>SuccessfulExit</key>'));
    assert.ok(plist.includes('<key>ThrottleInterval</key>'));
    assert.ok(plist.includes(path.join(home, 'logs', 'service.out.log')));
    assert.ok(plist.includes(path.join(home, 'logs', 'service.err.log')));
    const token = readFileSync(path.join(home, 'token'), 'utf8').trim();
    assert.ok(token.length > 0);
    assert.equal(plist.includes(token), false);
    // bootstrap is followed by enable; no kickstart during install.
    const argv = commands.map((command) => command.args.join(' '));
    assert.ok(argv.some((args) => args.startsWith(`bootstrap gui/501 `)));
    assert.ok(argv.includes(`enable gui/501/${label}`));
    assert.equal(
      commands.some((command) => command.args[0] === 'kickstart'),
      false,
    );

    const status = captureIO({ env: testEnv(), host });
    const statusCode = await runCli(['--home', home, '--port', String(port), 'service', 'status', '--json'], status.io);
    assert.equal(statusCode, CLI_EXIT.OK);
    const statusPayload = parsePayload(status.stdout);
    assert.equal(statusPayload.state, 'installed_enabled');
    assert.equal(statusPayload.managedRunning, false);
    assert.equal(statusPayload.lastResult, '0');

    const uninstall = captureIO({ env: testEnv(), host });
    const uninstallCode = await runCli(
      ['--home', home, '--port', String(port), 'service', 'uninstall', '--json'],
      uninstall.io,
    );
    assert.equal(uninstallCode, CLI_EXIT.OK);
    assert.equal(parsePayload(uninstall.stdout).state, 'not_installed');
    assert.equal(existsSync(plistPath), false);
    assert.ok(commands.some((command) => command.args.join(' ') === `bootout gui/501/${label}`));

    const rawLog = readFileSync(path.join(home, 'logs', 'desktop.log'), 'utf8');
    assert.equal(rawLog.includes(token), false);
    assert.equal(rawLog.includes(home), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
