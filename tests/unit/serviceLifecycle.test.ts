import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createHostAdapter } from '../../packages/platform/src/host.ts';
import type {
  ServiceController,
  ServiceDefinitionOptions,
  ServiceStatus,
} from '../../packages/platform/src/service/manager.ts';
import { nodeBinaryPath } from '../../packages/runtime/src/manifest.ts';
import { createHostPaths } from '../../packages/runtime/src/paths.ts';
import {
  alignRuntimeLinks,
  descriptorFromLayout,
  ensureRuntimeAsync,
  runtimeDirName,
  type RuntimeLayout,
} from '../../packages/runtime/src/runtime.ts';
import { LocalServer } from '../../packages/runtime/src/localServer.ts';
import { ServerUpgradeCoordinator } from '../../packages/runtime/src/serverUpgrade.ts';
import { buildStage, cloneStage, prepareCliHome, refreshStageManifest } from './fixtures/hermitCliFixture.ts';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const serverRoot = path.join(repoRoot, 'server');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const tempRoots: string[] = [];
const trackedPids = new Set<number>();

after(() => {
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

function trackPid(pid: number | undefined): void {
  if (typeof pid === 'number' && pid > 0) trackedPids.add(pid);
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

async function waitFor<T>(
  fn: () => T | false | null | undefined | Promise<T | false | null | undefined>,
  timeoutMs = 20_000,
  label = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value as T;
    await sleep(80);
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface FixtureStages {
  stageA: ReturnType<typeof buildStage>;
  stageB: { root: string; manifest: ReturnType<typeof stageManifestLike> };
}

type StageManifestLike = { depsKey?: string; buildKey?: string; [key: string]: unknown };
function stageManifestLike(manifest: unknown): StageManifestLike {
  return manifest as StageManifestLike;
}

let fixturesPromise: Promise<FixtureStages> | null = null;
function fixtureStages(): Promise<FixtureStages> {
  if (fixturesPromise) return fixturesPromise;
  fixturesPromise = (async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-service-stages-'));
    tempRoots.push(root);
    const stageA = buildStage({
      root: path.join(root, 'A'),
      version: '0.2.2',
      builtAt: '2026-12-01T00:00:00.000Z',
    });
    const stageBRoot = path.join(root, 'B');
    cloneStage(stageA.root, stageBRoot, (clone) => {
      writeFileSync(path.join(clone, 'server', 'runtime-build-note.txt'), 'variant b\n');
    });
    const manifest = refreshStageManifest(stageBRoot, {
      version: '0.2.3',
      builtAt: '2026-12-02T00:00:00.000Z',
    });
    return { stageA, stageB: { root: stageBRoot, manifest: stageManifestLike(manifest) } };
  })();
  return fixturesPromise;
}

async function makeHome(name: string): Promise<{ root: string; home: string; port: number }> {
  const root = mkdtempSync(path.join(os.tmpdir(), `hermit-service-${name}-`));
  tempRoots.push(root);
  const home = path.join(root, 'home 中文 空格');
  const { stageA } = await fixtureStages();
  prepareCliHome(home, stageA.manifest.depsKey);
  return { root, home, port: await freePort() };
}

async function layoutFromStage(home: string, stageRoot: string, buildId = 'desktop@0.2.2'): Promise<RuntimeLayout> {
  return await ensureRuntimeAsync({ stageRoot, home, buildId, alignLinks: false });
}

function serviceEnv(home: string, port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HERMIT_')) delete env[key];
  }
  for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'PORT', 'HOST', 'ELECTRON_RUN_AS_NODE']) delete env[key];
  env.PORT = String(port);
  env.HOST = '127.0.0.1';
  env.HERMIT_STATE_DIR = home;
  env.HERMIT_DATA_DIR = home;
  env.HERMIT_CONFIG_FILE = path.join(home, 'config.json');
  env.HERMIT_OWNER = 'cli';
  env.HERMIT_KEEP_AWAKE = '1';
  env.HERMIT_SERVICE_MANAGED = '1';
  env.HERMIT_LOG_FILE = path.join(home, 'logs', 'service.out.log');
  env.HERMIT_TERMINAL_DISABLED = '1';
  env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
  env.CODEX_HOME = path.join(home, 'codex');
  return env;
}

class FakeService implements ServiceController {
  readonly kind = 'launchd' as const;
  readonly label = 'dev.hermitai.server.test';
  readonly name = 'dev.hermitai.server.test';
  readonly definitionPath = null;
  serviceFilePath(): string | null {
    return null;
  }
  installed = false;
  enabled = false;
  autoRestart = false;
  autoRestartDelayMs = 80;
  failEnsure = false;
  failEnsureOnce = false;
  failEnsureReason = 'command_failed';
  lastResult: string | null = null;
  statusCalls = 0;
  ensureCalls = 0;
  startServiceCalls = 0;
  stopServiceCalls = 0;
  installCalls = 0;
  uninstallCalls = 0;
  spawnedPids: number[] = [];
  current: ChildProcess | null = null;
  private readonly children = new Map<number, ChildProcess>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private home = '';
  private port = 0;

  configure(home: string, port: number): this {
    this.home = home;
    this.port = port;
    return this;
  }

  private spawnNow(): void {
    if (!this.home || !this.port) throw new Error('FakeService not configured');
    const node = path.join(this.home, 'runtime', 'node', 'current', nodeBinaryPath(process.platform));
    const entry = path.join(this.home, 'runtime', 'current', 'server', 'src', 'index.ts');
    const cwd = path.join(this.home, 'runtime', 'current', 'server');
    mkdirSync(path.join(this.home, 'logs'), { recursive: true });
    const child = spawn(node, ['--import', 'tsx', entry], {
      cwd,
      env: serviceEnv(this.home, this.port),
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    child.unref();
    if (!child.pid) throw new Error('service child spawn failed');
    const pid = child.pid;
    trackPid(pid);
    this.spawnedPids.push(pid);
    this.current = child;
    this.children.set(pid, child);
    child.once('exit', (code, signal) => {
      this.children.delete(pid);
      if (this.current === child) this.current = null;
      const intentional = code === 0 && signal === null;
      if (!intentional) this.lastResult = String(code ?? signal ?? 1);
      if (!intentional && this.autoRestart && this.installed && this.enabled) {
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          if (this.installed && this.enabled && (!this.current || !isAlive(this.current.pid ?? 0))) {
            try {
              this.spawnNow();
            } catch {
              /* test will observe missing child */
            }
          }
        }, this.autoRestartDelayMs);
        timer.unref?.();
        this.timers.add(timer);
      }
    });
  }

  currentPid(): number | null {
    const pid = this.current?.pid;
    return typeof pid === 'number' && isAlive(pid) ? pid : null;
  }

  async status(): Promise<ServiceStatus> {
    this.statusCalls += 1;
    if (!this.installed) return { state: 'not_installed', kind: this.kind, label: this.label };
    if (!this.enabled) return { state: 'installed_disabled', kind: this.kind, label: this.label };
    const pid = this.currentPid();
    return {
      state: 'installed_enabled',
      kind: this.kind,
      label: this.label,
      managedRunning: pid !== null,
      ...(pid !== null ? { pid } : {}),
      lastResult: this.lastResult,
    };
  }

  async install(_input?: ServiceDefinitionOptions) {
    this.installCalls += 1;
    this.installed = true;
    this.enabled = true;
    return { ok: true, status: await this.status() };
  }

  async uninstall() {
    this.uninstallCalls += 1;
    this.installed = false;
    this.enabled = false;
    this.killAll();
    return { ok: true, status: await this.status() };
  }

  async ensureStarted() {
    this.ensureCalls += 1;
    if (this.failEnsure || this.failEnsureOnce) {
      if (this.failEnsureOnce) this.failEnsureOnce = false;
      return { ok: false, reason: this.failEnsureReason, status: await this.status() };
    }
    if (!this.installed || !this.enabled) {
      return { ok: false, reason: 'not_installed', status: await this.status() };
    }
    if (this.currentPid() === null) {
      try {
        this.spawnNow();
      } catch {
        return { ok: false, reason: 'spawn_failed', status: await this.status() };
      }
    }
    return { ok: true, status: await this.status() };
  }

  async startService() {
    this.startServiceCalls += 1;
    return await this.ensureStarted();
  }

  async stopService() {
    this.stopServiceCalls += 1;
    const child = this.current;
    if (child?.pid) {
      try {
        process.kill(child.pid, 'SIGTERM');
      } catch {
        /* gone */
      }
    }
    return { ok: true, status: await this.status() };
  }

  killCurrent(signal: NodeJS.Signals = 'SIGKILL'): number {
    const pid = this.currentPid();
    if (pid === null) throw new Error('no managed child to kill');
    process.kill(pid, signal);
    return pid;
  }

  killAll(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const child of this.children.values()) {
      if (child.pid) {
        try {
          process.kill(child.pid, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
    }
    this.children.clear();
    this.current = null;
  }
}

interface LogEvent {
  msg: string;
  data?: Record<string, unknown>;
}

interface ServerRig {
  server: LocalServer;
  fake: FakeService;
  home: string;
  port: number;
  events: LogEvent[];
  layout: RuntimeLayout;
}

function makeServer(options: {
  home: string;
  port: number;
  layout: RuntimeLayout;
  fake: FakeService;
  allowElectron?: boolean;
  owner?: string;
  recovery?: {
    onRestarted?: () => void;
    onGaveUp?: (error: Error, attempts: number) => void;
    onStopped?: (info: unknown) => void;
    canRestart?: () => boolean;
  };
}): ServerRig {
  const { home, port, layout, fake } = options;
  const events: LogEvent[] = [];
  const paths = createHostPaths({
    home,
    port,
    stageServerDir: path.join(serverRoot, 'src'),
  });
  const host = createHostAdapter({ env: process.env, home, defaultHome: home });
  const server = new LocalServer(paths, host, {
    dev: false,
    envPath: process.env.PATH ?? '',
    buildId: 'cli@0.2.2',
    appVersion: '0.2.2',
    owner: options.owner ?? 'cli',
    ...(options.allowElectron !== undefined ? { allowElectron: options.allowElectron } : {}),
    service: fake,
    ensureOwnRuntime: async () => layout,
    resolveSpawnLayout: async () => layout,
    lockGuardTimeoutMs: 2_000,
    recovery: options.recovery,
    log: (msg, data) => events.push({ msg, data }),
  });
  return { server, fake, home, port, events, layout };
}

async function stopRig(rig: ServerRig): Promise<void> {
  try {
    await rig.server.stop({ confirm: true, waitMs: 5_000 });
  } catch {
    /* best effort */
  }
  rig.fake.killAll();
}

test('service-managed start aligns stable links, records managedBy=service, and explicit stop (any intent) stays stopped', {
  timeout: 90_000,
}, async () => {
  const { stageA, stageB } = await fixtureStages();
  const { home, port } = await makeHome('managed-start');
  const layoutA = await layoutFromStage(home, stageA.root);
  const layoutB = await layoutFromStage(home, stageB.root, 'desktop@0.2.3');
  // Point the stable links at another layout first; the service start must
  // move them to the selected layout before ensureStarted.
  const aligned = alignRuntimeLinks(layoutB);
  assert.equal(aligned.failed.length, 0);
  assert.equal(realpathSync(path.join(home, 'runtime', 'current')), realpathSync(layoutB.buildDir));

  const fake = new FakeService().configure(home, port);
  fake.installed = true;
  fake.enabled = true;
  fake.autoRestart = false;
  const rig = makeServer({ home, port, layout: layoutA, fake, allowElectron: false });
  try {
    const mode = await rig.server.start();
    assert.equal(mode, 'spawned');
    assert.equal(rig.server.mode, 'spawned');
    assert.equal(rig.server.managedBy, 'service');
    assert.equal(fake.ensureCalls, 1);
    assert.equal(fake.spawnedPids.length, 1);
    const firstPid = rig.server.identitySnapshot().pid;
    assert.equal(firstPid, fake.currentPid());
    assert.equal(realpathSync(path.join(home, 'runtime', 'current')), realpathSync(layoutA.buildDir));
    assert.ok(existsSync(path.join(home, 'runtime', 'node', 'current')));
    const health = await rig.server.health();
    assert.equal(health?.runtimeBuildKey, layoutA.buildKey);
    assert.equal(health?.runtimeLauncher, 'node');

    const requested = rig.events.filter((event) => event.msg === 'service_start_requested');
    assert.equal(requested.length, 1);
    assert.equal(requested[0]?.data?.kind, 'launchd');
    assert.equal(requested[0]?.data?.targetBuildKey, layoutA.buildKey);
    const attaches = rig.events.filter((event) => event.msg === 'server_attach');
    assert.equal(attaches.at(-1)?.data?.mode, 'spawned');
    assert.equal(attaches.at(-1)?.data?.managedBy, 'service');

    // Explicit stop with intent=switch exits 0 through the owner API and the
    // manager does not restart; the shell returns to stopped.
    const stopSwitch = await rig.server.stop({ intent: 'switch', confirm: true, waitMs: 5_000 });
    assert.equal(stopSwitch.ok, true, JSON.stringify(stopSwitch));
    assert.equal(stopSwitch.stopped, true);
    await waitFor(() => !isAlive(firstPid!), 5_000, 'first server exit');
    await sleep(250);
    assert.equal(rig.server.mode, 'stopped');
    assert.equal(rig.server.managedBy, 'shell');
    assert.equal(fake.spawnedPids.length, 1);
    assert.equal((await rig.server.health()) === null, true);

    // An explicit start afterwards goes through the manager again.
    const modeAgain = await rig.server.start();
    assert.equal(modeAgain, 'spawned');
    assert.equal(rig.server.managedBy, 'service');
    assert.equal(fake.ensureCalls, 2);
    assert.equal(fake.spawnedPids.length, 2);
    const secondPid = rig.server.identitySnapshot().pid;
    assert.notEqual(secondPid, firstPid);
    assert.equal(fake.currentPid(), secondPid);

    // A fresh LocalServer contacting the manager-run server adopts it as
    // service-managed without rewriting owner files or starting another job.
    const adoptRig = makeServer({ home, port, layout: layoutA, fake, allowElectron: false });
    const ownerFile = path.join(home, 'server.json');
    const ownerBefore = readFileSync(ownerFile);
    const adoptedMode = await adoptRig.server.start();
    assert.equal(adoptedMode, 'adopted');
    assert.equal(adoptRig.server.managedBy, 'service');
    assert.equal(fake.ensureCalls, 2);
    assert.deepEqual(readFileSync(ownerFile), ownerBefore);
    assert.equal(
      adoptRig.events.some((event) => event.msg === 'service_handover_deferred'),
      false,
    );
    const adoptedAttach = adoptRig.events.filter((event) => event.msg === 'server_attach').at(-1);
    assert.equal(adoptedAttach?.data?.mode, 'adopted');
    assert.equal(adoptedAttach?.data?.managedBy, 'service');

    const stopApi = await adoptRig.server.stop({ confirm: true, waitMs: 5_000 });
    assert.equal(stopApi.ok, true, JSON.stringify(stopApi));
    await waitFor(() => !isAlive(secondPid!), 5_000, 'second server exit');
    await sleep(250);
    assert.equal(fake.spawnedPids.length, 2, 'explicit stop must not trigger a restart');
    await rig.server.stop({ confirm: true, waitMs: 1_000 });
  } finally {
    await stopRig(rig);
  }
});

test('crash supervision delegates to the service manager and a restart emits server_recovered + onRestarted', {
  timeout: 90_000,
}, async () => {
  const { stageA } = await fixtureStages();
  const { home, port } = await makeHome('crash-recover');
  const layout = await layoutFromStage(home, stageA.root);
  const fake = new FakeService().configure(home, port);
  fake.installed = true;
  fake.enabled = true;
  fake.autoRestart = false;
  let restarted = 0;
  let gaveUp = 0;
  const rig = makeServer({
    home,
    port,
    layout,
    fake,
    allowElectron: false,
    recovery: {
      onRestarted: () => {
        restarted += 1;
      },
      onGaveUp: () => {
        gaveUp += 1;
      },
    },
  });
  try {
    assert.equal(await rig.server.start(), 'spawned');
    assert.equal(rig.server.managedBy, 'service');
    const firstPid = rig.server.identitySnapshot().pid!;
    assert.equal(fake.currentPid(), firstPid);

    // Crash the service-managed server: the manager restarts it (like
    // KeepAlive SuccessfulExit=false), and LocalServer observes the loss,
    // re-ensures the service and reports recovery.
    fake.killCurrent('SIGKILL');
    const newPid = await waitFor(
      () => (fake.currentPid() !== null && fake.currentPid() !== firstPid ? fake.currentPid() : null),
      15_000,
      'new managed pid',
    );
    await waitFor(() => restarted === 1, 15_000, 'onRestarted');
    assert.equal(gaveUp, 0);
    assert.equal(rig.server.managedBy, 'service');
    assert.equal(rig.server.identitySnapshot().pid, newPid);
    assert.notEqual(newPid, firstPid);
    assert.equal(fake.ensureCalls >= 2, true, 'recovery must re-ensure the service');

    const lost = rig.events.filter((event) => event.msg === 'server_lost');
    assert.equal(lost.length >= 1, true);
    assert.equal(lost[0]?.data?.mode, 'spawned');
    assert.equal(lost[0]?.data?.managedBy, 'service');
    const recovered = rig.events.filter((event) => event.msg === 'server_recovered');
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.data?.serverPid, newPid);
    assert.equal(recovered[0]?.data?.attempts, 1);
    const requested = rig.events.filter((event) => event.msg === 'service_start_requested');
    assert.equal(requested.length >= 2, true);
    assert.equal(fake.spawnedPids.length, 2);
  } finally {
    await stopRig(rig);
  }
});

test('service ensureStarted failure falls back to detached shell on explicit start, and fails hard when the service is required', {
  timeout: 90_000,
}, async () => {
  const { stageA } = await fixtureStages();
  const { home, port } = await makeHome('start-fallback');
  const layout = await layoutFromStage(home, stageA.root);
  const fake = new FakeService().configure(home, port);
  fake.installed = true;
  fake.enabled = true;
  fake.autoRestart = false;
  fake.failEnsure = true;
  fake.failEnsureReason = 'command_failed';
  const rig = makeServer({
    home,
    port,
    layout,
    fake,
    allowElectron: true,
    owner: 'desktop',
    recovery: {
      onRestarted: () => undefined,
    },
  });
  try {
    assert.equal(await rig.server.start(), 'spawned');
    assert.equal(rig.server.managedBy, 'shell');
    assert.equal(fake.ensureCalls, 1);
    assert.equal(fake.spawnedPids.length, 0);
    const attach = rig.events.filter((event) => event.msg === 'server_attach').at(-1);
    assert.equal(attach?.data?.managedBy, 'shell');
    const failed = rig.events.filter((event) => event.msg === 'service_start_failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0]?.data?.reason, 'command_failed');
    assert.equal(failed[0]?.data?.result, 'failed');
    assert.equal(failed[0]?.data?.kind, 'launchd');
    assert.equal(failed[0]?.data?.targetBuildKey, layout.buildKey);

    const stopped = await rig.server.stop({ confirm: true, waitMs: 5_000 });
    assert.equal(stopped.ok, true);
    await waitFor(() => !isAlive(rig.server.identitySnapshot().pid ?? 0), 3_000, 'fallback exit').catch(
      () => undefined,
    );

    const cliRig = makeServer({ home, port, layout, fake, allowElectron: false, owner: 'cli' });
    const internal = (
      cliRig.server as unknown as {
        startInternal(options: { allowServiceFallback: boolean; requireService: boolean }): Promise<string>;
      }
    ).startInternal({ allowServiceFallback: false, requireService: true });
    await assert.rejects(internal, (error: Error & { code?: string }) => {
      assert.equal(error.code, 'service_start_failed');
      assert.match(error.message, /system service/i);
      return true;
    });
    assert.equal(
      cliRig.events.some((event) => event.msg === 'server_attach'),
      false,
    );
    assert.equal(fake.spawnedPids.length, 0);
    assert.equal(cliRig.events.filter((event) => event.msg === 'service_start_failed').length, 1);

    // Exhausting the restart budget while service-managed asks the user to
    // inspect the system service instead of the generic shell message.
    const messages: string[] = [];
    const gaveUpRig = makeServer({
      home,
      port,
      layout,
      fake,
      allowElectron: false,
      recovery: {
        onGaveUp: (error) => {
          messages.push(error.message);
        },
      },
    });
    (gaveUpRig.server as unknown as { managedBy: string }).managedBy = 'service';
    (gaveUpRig.server as unknown as { attempts: number }).attempts = 6;
    (gaveUpRig.server as unknown as { scheduleRestart(): void }).scheduleRestart();
    assert.equal(messages.length, 1);
    assert.ok(messages[0]?.includes('hermit service status'));
    assert.ok(/系统服务|system service/i.test(messages[0] ?? ''));
    const gaveUpEvents = gaveUpRig.events.filter((event) => event.msg === 'server_recovery_gave_up');
    assert.equal(gaveUpEvents.length, 1);
    assert.equal(gaveUpEvents[0]?.data?.reason, 'budget_exhausted');
  } finally {
    await stopRig(rig);
  }
});

test('disabled service bypasses the manager; running handover defers without interrupting or rewriting owner files', {
  timeout: 90_000,
}, async () => {
  const { stageA } = await fixtureStages();
  const { home, port } = await makeHome('handover');
  const layout = await layoutFromStage(home, stageA.root);
  const fake = new FakeService().configure(home, port);
  fake.installed = true;
  fake.enabled = false;
  fake.autoRestart = false;
  fake.lastResult = null;
  const first = makeServer({ home, port, layout, fake, allowElectron: false });
  try {
    assert.equal(await first.server.start(), 'spawned');
    assert.equal(first.server.managedBy, 'shell');
    assert.equal(fake.ensureCalls, 0);
    assert.equal(fake.spawnedPids.length, 0);
    assert.equal(
      first.events.some((event) => event.msg === 'service_start_requested'),
      false,
    );
    assert.equal(
      first.events.some((event) => event.msg === 'service_start_failed'),
      false,
    );
    const pid = first.server.identitySnapshot().pid!;
    const ownerFile = path.join(home, 'server.json');
    const ownerBefore = readFileSync(ownerFile);

    // The user enables the service while this shell-managed server is running:
    // the next shell must keep it running and report deferred handover.
    fake.enabled = true;
    const second = makeServer({ home, port, layout, fake, allowElectron: false });
    const mode = await second.server.start();
    assert.equal(mode, 'adopted');
    assert.equal(second.server.managedBy, 'shell');
    assert.equal(fake.ensureCalls, 0);
    assert.equal(fake.spawnedPids.length, 0);
    assert.equal(isAlive(pid), true);
    assert.deepEqual(readFileSync(ownerFile), ownerBefore);
    const deferred = second.events.filter((event) => event.msg === 'service_handover_deferred');
    assert.equal(deferred.length, 1);
    assert.equal(deferred[0]?.data?.reason, 'server_running');
    const attach = second.events.filter((event) => event.msg === 'server_attach').at(-1);
    assert.equal(attach?.data?.mode, 'adopted');
    assert.equal(attach?.data?.managedBy, 'shell');
    const secondStop = await second.server.stop({ confirm: true, waitMs: 5_000 });
    assert.equal(secondStop.ok, true, JSON.stringify({ secondStop, second: second.events, first: first.events }));
    await first.server.stop({ confirm: true, waitMs: 1_000 }).catch(() => undefined);
  } finally {
    await stopRig(first);
  }
});

test('electron-only target: desktop falls back to a shell spawn with a warning, CLI rejects with service_target_incompatible', {
  timeout: 90_000,
}, async () => {
  const { stageA } = await fixtureStages();
  const { stageB } = await fixtureStages();
  const { home, port } = await makeHome('electron-target');
  // Build a real electron-launcher layout directory (marker without node).
  const buildId = 'desktop@0.2.2';
  const buildKey = 'electronBuild01';
  const dirName = runtimeDirName(buildId, process.platform, process.arch, buildKey);
  const buildDir = path.join(home, 'runtime', dirName);
  cpSync(path.join(stageA.root, 'server', 'src'), path.join(buildDir, 'server', 'src'), { recursive: true });
  cpSync(path.join(stageA.root, 'server', 'package.json'), path.join(buildDir, 'server', 'package.json'));
  symlinkSync(path.join(serverRoot, 'node_modules'), path.join(buildDir, 'server', 'node_modules'), 'dir');
  mkdirSync(path.join(buildDir, 'web', 'dist'), { recursive: true });
  writeFileSync(path.join(buildDir, 'web', 'dist', 'index.html'), '<!doctype html><title>Hermit</title>');
  writeFileSync(
    path.join(buildDir, '.hermit-runtime.json'),
    JSON.stringify({
      format: 1,
      buildKey,
      depsKey: stageA.manifest.depsKey,
      buildId,
      platform: process.platform,
      arch: process.arch,
      builtAt: '2026-09-01T00:00:00.000Z',
    }),
  );
  const nodeKeyDir = path.join(home, 'runtime', 'node', stageA.manifest.nodeKey ?? '');
  // Reuse the node directory prepared by layout B so runtime/node/current can
  // be aligned for a legacy layout that has no node of its own.
  const layoutB = await layoutFromStage(home, stageB.root, 'desktop@0.2.3');
  assert.ok(existsSync(layoutB.nodeBinary ?? ''));
  assert.ok(existsSync(nodeKeyDir));
  const { layoutFromRuntimeDir } = await import('../../packages/runtime/src/runtime.ts');
  const electronLayout = layoutFromRuntimeDir(home, `runtime/${dirName}`);
  assert.ok(electronLayout);
  assert.equal(electronLayout.launcher, 'electron');

  const fake = new FakeService().configure(home, port);
  fake.installed = true;
  fake.enabled = true;
  fake.autoRestart = false;
  const desktop = makeServer({
    home,
    port,
    layout: electronLayout,
    fake,
    allowElectron: true,
    owner: 'desktop',
  });
  try {
    assert.equal(await desktop.server.start(), 'spawned');
    assert.equal(desktop.server.managedBy, 'shell');
    assert.equal(fake.ensureCalls, 0);
    assert.equal(fake.spawnedPids.length, 0);
    const incompatible = desktop.events.filter((event) => event.msg === 'service_target_incompatible');
    assert.equal(incompatible.length, 1);
    assert.equal(incompatible[0]?.data?.launcher, 'electron');
    assert.equal(incompatible[0]?.data?.activeBuildKey, buildKey);
    const attach = desktop.events.filter((event) => event.msg === 'server_attach').at(-1);
    assert.equal(attach?.data?.managedBy, 'shell');
    const stop = await desktop.server.stop({ confirm: true, waitMs: 5_000 });
    assert.equal(stop.ok, true);
    await sleep(200);

    const cli = makeServer({
      home,
      port,
      layout: electronLayout,
      fake,
      allowElectron: false,
      owner: 'cli',
    });
    await assert.rejects(cli.server.start(), (error: Error & { code?: string }) => {
      assert.equal(error.code, 'service_target_incompatible');
      assert.match(error.message, /system service/i);
      return true;
    });
    assert.equal(cli.events.filter((event) => event.msg === 'service_target_incompatible').length, 1);
    assert.equal(
      cli.events.some((event) => event.msg === 'service_start_requested'),
      false,
    );
    assert.equal(
      cli.events.some((event) => event.msg === 'server_attach'),
      false,
    );
    assert.equal(fake.ensureCalls, 0);
    assert.equal(fake.spawnedPids.length, 0);
    assert.equal((await cli.server.health()) === null, true);
  } finally {
    await stopRig(desktop);
  }
});

test('service-managed upgrade switches through ensureStarted and rolls back to the old service on start failure', {
  timeout: 120_000,
}, async () => {
  const { stageA, stageB } = await fixtureStages();

  // 1) Successful idle switch A -> B via the service manager.
  {
    const { home, port } = await makeHome('service-upgrade');
    const layoutA = await layoutFromStage(home, stageA.root, 'desktop@0.2.2');
    const layoutB = await layoutFromStage(home, stageB.root, 'desktop@0.2.3');
    const fake = new FakeService().configure(home, port);
    fake.installed = true;
    fake.enabled = true;
    fake.autoRestart = false;
    const rig = makeServer({ home, port, layout: layoutA, fake, allowElectron: false });
    const coordinatorEvents: LogEvent[] = [];
    const settled: Array<{ outcome: string; manual: boolean; targetBuildKey: string; lockPresent: boolean }> = [];
    const coordinator = new ServerUpgradeCoordinator({
      home,
      localServer: rig.server,
      getOwnRuntime: async () => layoutB,
      buildId: 'desktop@0.2.3',
      appVersion: '0.2.3',
      enabled: true,
      pollIntervalMs: 60,
      pollJitterMs: 0,
      random: () => 0,
      healthRetryBaseMs: 80,
      healthRetryMaxMs: 320,
      stopWaitMs: 5_000,
      log: (msg, data) => coordinatorEvents.push({ msg, data }),
      onSwitchSettled: (info) =>
        settled.push({ ...info, lockPresent: existsSync(path.join(home, 'runtime', 'upgrade.lock')) }),
    });
    try {
      const markerA = path.join(layoutA.buildDir, '.hermit-runtime.json');
      const oldMarkerTime = new Date(Date.now() - 24 * 60 * 60 * 1000);
      utimesSync(markerA, oldMarkerTime, oldMarkerTime);
      assert.equal(await rig.server.start(), 'spawned');
      assert.ok(
        statSync(markerA).mtimeMs > oldMarkerTime.getTime() + 60 * 60 * 1000,
        'service start refreshes the runtime marker mtime',
      );
      assert.equal(rig.server.managedBy, 'service');
      const pidA = rig.server.identitySnapshot().pid;
      assert.ok(pidA);
      assert.equal(rig.layout.buildKey, layoutA.buildKey);
      const ensureBefore = fake.ensureCalls;

      const switched = await coordinator.switchToTarget({
        target: descriptorFromLayout(layoutB, home),
        manual: true,
        confirmed: true,
      });
      assert.equal(switched.outcome, 'upgraded', JSON.stringify({ switched, coordinatorEvents, events: rig.events }));
      assert.equal(switched.oldPid, pidA);
      assert.ok(switched.newPid && switched.newPid !== pidA);
      assert.equal(fake.ensureCalls, ensureBefore + 1);
      assert.equal(fake.currentPid(), switched.newPid);
      assert.equal(isAlive(pidA), false);
      const health = await rig.server.health();
      assert.equal(health?.runtimeBuildKey, layoutB.buildKey);
      assert.equal(rig.server.managedBy, 'service');
      assert.equal(realpathSync(path.join(home, 'runtime', 'current')), realpathSync(layoutB.buildDir));
      assert.ok(
        rig.events.some(
          (event) => event.msg === 'service_start_requested' && event.data?.targetBuildKey === layoutB.buildKey,
        ),
      );
      assert.ok(
        coordinatorEvents.some(
          (event) => event.msg === 'server_upgrade_completed' && event.data?.newPid === switched.newPid,
        ),
      );
      const serverCallsBefore = fake.startServiceCalls + fake.stopServiceCalls;
      assert.equal(serverCallsBefore, 0);
      assert.deepEqual(settled, [
        { outcome: 'upgraded', manual: true, targetBuildKey: layoutB.buildKey, lockPresent: false },
      ]);
    } finally {
      coordinator.dispose();
      await stopRig(rig);
    }
  }

  // 2) Target service start failure rolls back links and restarts the old layout via ensureStarted.
  {
    const { home, port } = await makeHome('service-upgrade-rollback');
    const layoutA = await layoutFromStage(home, stageA.root, 'desktop@0.2.2');
    const layoutB = await layoutFromStage(home, stageB.root, 'desktop@0.2.3');
    const fake = new FakeService().configure(home, port);
    fake.installed = true;
    fake.enabled = true;
    fake.autoRestart = false;
    const rig = makeServer({ home, port, layout: layoutA, fake, allowElectron: false });
    const coordinatorEvents: LogEvent[] = [];
    const settled: Array<{ outcome: string; manual: boolean; targetBuildKey: string; lockPresent: boolean }> = [];
    const coordinator = new ServerUpgradeCoordinator({
      home,
      localServer: rig.server,
      getOwnRuntime: async () => layoutB,
      buildId: 'desktop@0.2.3',
      appVersion: '0.2.3',
      enabled: true,
      pollIntervalMs: 60,
      pollJitterMs: 0,
      random: () => 0,
      healthRetryBaseMs: 80,
      healthRetryMaxMs: 320,
      stopWaitMs: 5_000,
      log: (msg, data) => coordinatorEvents.push({ msg, data }),
      onSwitchSettled: (info) =>
        settled.push({ ...info, lockPresent: existsSync(path.join(home, 'runtime', 'upgrade.lock')) }),
    });
    try {
      assert.equal(await rig.server.start(), 'spawned');
      const pidA = rig.server.identitySnapshot().pid;
      assert.ok(pidA);
      const ensureBefore = fake.ensureCalls;
      fake.failEnsureOnce = true;
      const switched = await coordinator.switchToTarget({
        target: descriptorFromLayout(layoutB, home),
        manual: true,
        confirmed: true,
      });
      assert.equal(
        switched.outcome,
        'rolled_back',
        JSON.stringify({ switched, coordinatorEvents, events: rig.events }),
      );
      assert.ok(switched.newPid && switched.newPid !== pidA);
      assert.equal(fake.ensureCalls, ensureBefore + 2);
      assert.equal(fake.currentPid(), switched.newPid);
      assert.equal(isAlive(pidA), false);
      const health = await rig.server.health();
      assert.equal(health?.runtimeBuildKey, layoutA.buildKey);
      assert.equal(rig.server.managedBy, 'service');
      assert.equal(realpathSync(path.join(home, 'runtime', 'current')), realpathSync(layoutA.buildDir));
      assert.ok(
        rig.events.some(
          (event) => event.msg === 'service_start_failed' && event.data?.targetBuildKey === layoutB.buildKey,
        ),
      );
      assert.ok(
        coordinatorEvents.some((event) => event.msg === 'server_upgrade_failed' && event.data?.phase === 'start'),
      );
      assert.ok(coordinatorEvents.some((event) => event.msg === 'server_upgrade_rolled_back'));
      assert.deepEqual(settled, [
        { outcome: 'rolled_back', manual: true, targetBuildKey: layoutB.buildKey, lockPresent: false },
      ]);
    } finally {
      coordinator.dispose();
      await stopRig(rig);
    }
  }
});

test('auto switch resolves the old layout when runtime/current already points at the prepared target', {
  timeout: 120_000,
}, async () => {
  const { stageA, stageB } = await fixtureStages();
  const { home, port } = await makeHome('service-upgrade-current-moved');
  const layoutA = await layoutFromStage(home, stageA.root, 'desktop@0.2.2');
  const layoutB = await layoutFromStage(home, stageB.root, 'desktop@0.2.3');
  const fake = new FakeService().configure(home, port);
  fake.installed = true;
  fake.enabled = true;
  fake.autoRestart = false;
  const rig = makeServer({ home, port, layout: layoutA, fake, allowElectron: false });
  const coordinatorEvents: LogEvent[] = [];
  const settled: Array<{ outcome: string; manual: boolean; targetBuildKey: string }> = [];
  const coordinator = new ServerUpgradeCoordinator({
    home,
    localServer: rig.server,
    getOwnRuntime: async () => layoutB,
    buildId: 'desktop@0.2.3',
    appVersion: '0.2.3',
    enabled: true,
    pollIntervalMs: 60,
    pollJitterMs: 0,
    random: () => 0,
    healthRetryBaseMs: 80,
    healthRetryMaxMs: 320,
    stopWaitMs: 5_000,
    log: (msg, data) => coordinatorEvents.push({ msg, data }),
    onSwitchSettled: (info) =>
      settled.push({ outcome: info.outcome, manual: info.manual, targetBuildKey: info.targetBuildKey }),
  });
  try {
    assert.equal(await rig.server.start(), 'spawned');
    const pidA = rig.server.identitySnapshot().pid;
    assert.ok(pidA);
    // The newer shell prepares its own runtime before the idle coordinator
    // observes the running server: `runtime/current` now points at B while the
    // old service-managed process was launched through that symlink.
    const aligned = alignRuntimeLinks(layoutB);
    assert.equal(aligned.failed.length, 0);
    assert.equal(realpathSync(path.join(home, 'runtime', 'current')), realpathSync(layoutB.buildDir));

    await coordinator.observeAttached();
    coordinator.start();
    await waitFor(() => settled.length >= 1, 30_000, 'auto switch settled');
    assert.equal(settled[0]?.outcome, 'upgraded', JSON.stringify({ settled, coordinatorEvents, events: rig.events }));
    assert.equal(settled[0]?.manual, false);
    assert.equal(settled[0]?.targetBuildKey, layoutB.buildKey);
    assert.equal(
      coordinatorEvents.some((event) => event.msg === 'server_upgrade_skipped'),
      false,
      JSON.stringify(coordinatorEvents),
    );
    const health = await rig.server.health();
    assert.equal(health?.runtimeBuildKey, layoutB.buildKey);
    assert.equal(health?.buildId, 'desktop@0.2.3');
    assert.equal(isAlive(pidA), false);
    assert.equal(realpathSync(path.join(home, 'runtime', 'current')), realpathSync(layoutB.buildDir));
  } finally {
    coordinator.dispose();
    await stopRig(rig);
  }
});
