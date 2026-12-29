import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHostAdapter } from '../../packages/platform/src/host.ts';
import { createDesktopLog } from '../../packages/runtime/src/log.ts';
import { createLocalServer, isHermitServer } from '../../packages/runtime/src/localServer.ts';
import {
  DEFAULT_DEV_PORT,
  DEFAULT_PORT,
  createDesktopHostPaths,
  createHostPaths,
  loginShellPath,
} from '../../packages/runtime/src/paths.ts';
import { directStageLayout } from '../../packages/runtime/src/runtime.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const runtimeSrc = path.join(repoRoot, 'packages/runtime/src');

function tempDir(name: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `hermit-runtime-pkg-${name}-`));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      server.close(() => resolve(address.port));
    });
  });
}

test('createHostPaths derives every path from the injected home and stage', () => {
  const home = '/tmp/hermit-home-explicit';
  const paths = createHostPaths({
    home,
    port: 9999,
    stageServerDir: '/opt/hermit/stage/server',
    stageDirect: true,
    devHome: '/tmp/hermit-dev',
    devPort: 9898,
  });
  assert.equal(paths.home, home);
  assert.equal(paths.configFile, path.join(home, 'config.json'));
  assert.equal(paths.logsDir, path.join(home, 'logs'));
  assert.equal(paths.logFile, path.join(home, 'logs/server.log'));
  assert.equal(paths.desktopLogFile, path.join(home, 'logs/desktop.log'));
  assert.equal(paths.desktopLogLegacyFile, path.join(home, 'logs/desktop.log.legacy'));
  assert.equal(paths.desktopRunMarkerFile, path.join(home, 'logs/desktop-run.json'));
  assert.equal(paths.tokenFile, path.join(home, 'token'));
  assert.equal(paths.instanceFile, path.join(home, 'server.json'));
  assert.equal(paths.instanceLockFile, path.join(home, 'instance.lock'));
  assert.equal(paths.stopMarkerFile, path.join(home, 'server.stop.json'));
  assert.equal(paths.processesFile, path.join(home, 'processes.json'));
  assert.equal(paths.updateStateFile, path.join(home, 'update-state.json'));
  assert.equal(paths.port, 9999);
  assert.equal(paths.devHome, '/tmp/hermit-dev');
  assert.equal(paths.devPort, 9898);
  assert.equal(paths.stageServerDir, '/opt/hermit/stage/server');
  assert.equal(paths.stageRoot, '/opt/hermit/stage');
  assert.equal(paths.stageDirect, true);

  const defaults = createHostPaths({ home, stageServerDir: '/opt/hermit/stage/server' });
  assert.equal(defaults.port, DEFAULT_PORT);
  assert.equal(defaults.devPort, DEFAULT_DEV_PORT);
  assert.equal(defaults.devHome, path.join(path.dirname(home), '.hermit-ai-dev'));
  assert.equal(defaults.stageDirect, false);
  assert.equal(defaults.stageRoot, '/opt/hermit/stage');
});

test('createDesktopHostPaths only reads the explicit env/resources, never process globals', () => {
  const explicit = createDesktopHostPaths({
    env: {
      HERMIT_DESKTOP_HOME: '/tmp/desktop-explicit',
      HERMIT_DESKTOP_PORT: '9123',
      HERMIT_DESKTOP_STAGE_DIR: '/tmp/desktop-stage/server',
      HERMIT_DESKTOP_DEV_HOME: '/tmp/desktop-dev',
      HERMIT_DESKTOP_DEV_PORT: '9223',
    },
    resourcesPath: '/ignored/Resources',
    homeDir: '/Users/ignored',
  });
  assert.equal(explicit.home, '/tmp/desktop-explicit');
  assert.equal(explicit.port, 9123);
  assert.equal(explicit.stageServerDir, '/tmp/desktop-stage/server');
  assert.equal(explicit.stageRoot, '/tmp/desktop-stage');
  assert.equal(explicit.stageDirect, true);
  assert.equal(explicit.devHome, '/tmp/desktop-dev');
  assert.equal(explicit.devPort, 9223);

  const defaults = createDesktopHostPaths({
    env: {},
    resourcesPath: '/Applications/Hermit.app/Contents/Resources',
    homeDir: '/Users/alice',
  });
  assert.equal(defaults.home, '/Users/alice/.hermit-ai');
  assert.equal(defaults.port, 8787);
  assert.equal(defaults.stageServerDir, '/Applications/Hermit.app/Contents/Resources/stage/server');
  assert.equal(defaults.stageRoot, '/Applications/Hermit.app/Contents/Resources/stage');
  assert.equal(defaults.stageDirect, false);
  assert.equal(defaults.devHome, '/Users/alice/.hermit-ai-dev');
  assert.equal(defaults.devPort, 8788);

  // Even if the ambient process env is poisoned, explicit options win.
  const savedHome = process.env.HERMIT_DESKTOP_HOME;
  const savedPort = process.env.HERMIT_DESKTOP_PORT;
  process.env.HERMIT_DESKTOP_HOME = '/tmp/process-env-poison';
  process.env.HERMIT_DESKTOP_PORT = '6553';
  try {
    const again = createDesktopHostPaths({
      env: {},
      resourcesPath: '/Applications/Hermit.app/Contents/Resources',
      homeDir: '/Users/alice',
    });
    assert.deepEqual(again, defaults);
  } finally {
    if (savedHome === undefined) delete process.env.HERMIT_DESKTOP_HOME;
    else process.env.HERMIT_DESKTOP_HOME = savedHome;
    if (savedPort === undefined) delete process.env.HERMIT_DESKTOP_PORT;
    else process.env.HERMIT_DESKTOP_PORT = savedPort;
  }
});

test('loginShellPath never probes on win32 and accepts an injected probe on POSIX', () => {
  let calls = 0;
  const win = loginShellPath({
    platform: 'win32',
    env: { PATH: 'C:\\Windows;C:\\Tools' },
    execSync: () => {
      calls += 1;
      return { stdout: '', stderr: '' };
    },
  });
  assert.equal(win, 'C:\\Windows;C:\\Tools');
  assert.equal(calls, 0);

  const posix = loginShellPath({
    platform: 'darwin',
    env: { SHELL: '/bin/zsh' },
    homeDir: '/Users/alice',
    execSync: (shell, args) => {
      calls += 1;
      assert.equal(shell, '/bin/zsh');
      assert.deepEqual(args.slice(0, 2), ['-ilc', 'printf "%s" "$PATH"']);
      return { stdout: '/opt/homebrew/bin:/usr/bin\n', stderr: '' };
    },
  });
  assert.equal(posix, '/opt/homebrew/bin:/usr/bin');
  assert.equal(calls, 1);

  const fallback = loginShellPath({
    platform: 'linux',
    env: { PATH: '/usr/local/sbin', SHELL: '/bin/bash' },
    homeDir: '/home/alice',
    execSync: () => {
      throw new Error('no login shell');
    },
  });
  assert.ok(fallback.startsWith('/usr/local/sbin:'));
  assert.ok(fallback.includes('/home/alice/.local/bin'));
  assert.ok(fallback.includes('/usr/bin'));
});

test('createDesktopLog writes only the injected paths and module-level bindings start empty', () => {
  const dir = tempDir('log');
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const log = createDesktopLog({
      desktopLogFile: path.join(dir, 'custom.log'),
      desktopLogLegacyFile: path.join(dir, 'custom.legacy'),
      desktopRunMarkerFile: path.join(dir, 'custom-run.json'),
    });
    // Logging before init is a no-op and creates nothing.
    log.logDesktopEvent('before_init', undefined, { ok: true });
    assert.equal(existsSync(path.join(dir, 'custom.log')), false);
    assert.equal(log.initDesktopLog(), false);
    log.logDesktopEvent('custom_event', undefined, { ok: true });
    const text = readFileSync(path.join(dir, 'custom.log'), 'utf8');
    assert.match(text, /custom_event/);

    // `beginDesktopSession` uses the injected marker path, not ~/.hermit-ai.
    log.beginDesktopSession({ version: '1.2.3', pid: 4321, bootId: 'boot-custom' });
    assert.equal(existsSync(path.join(dir, 'custom-run.json')), true);
    log.markDesktopCleanExit('test');
    assert.equal(existsSync(path.join(dir, 'custom-run.json')), false);
    log.resetDesktopLogForTests();
  } finally {
    console.warn = originalWarn;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime sources never import Electron or read desktop paths at module load', () => {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'packages/runtime/package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  assert.deepEqual(pkg.dependencies, { '@hermit/platform': 'workspace:*' });
  for (const name of [
    'paths.ts',
    'log.ts',
    'localServer.ts',
    'runtime.ts',
    'manifest.ts',
    'upgradeState.ts',
    'serverUpgrade.ts',
    'localeCore.ts',
  ]) {
    const source = readFileSync(path.join(runtimeSrc, name), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(source, /from ['"]electron(?:\/|['"])/, `${name} must not import Electron`);
    assert.doesNotMatch(source, /require\(['"]electron['"]\)/, `${name} must not require Electron`);
    assert.doesNotMatch(source, /process\.resourcesPath/, `${name} must not read process.resourcesPath`);
    assert.doesNotMatch(source, /process\.env\.HERMIT_/, `${name} must not read HERMIT_* env at top level`);
    assert.doesNotMatch(source, /\.\.\/\.\.\/desktop/, `${name} must not import desktop sources`);
  }
});

test('LocalServer uses injected HostPaths and HostAdapter (token, health, stale cleanup, log)', async () => {
  const dir = tempDir('server');
  const home = path.join(dir, 'home');
  mkdirSync(path.join(home, 'logs'), { recursive: true });
  try {
    // Token is read from the injected paths.tokenFile.
    writeFileSync(path.join(home, 'token'), 'custom-token-value\n');
    const usingPaths = createHostPaths({
      home,
      port: 1,
      stageServerDir: path.join(dir, 'stage/server'),
    });
    const tokenServer = createLocalServer(usingPaths, createHostAdapter({ platform: 'darwin', alive: () => false }), {
      dev: true,
      envPath: '',
      buildId: 'test@1',
    });
    assert.equal(await tokenServer.start(), 'external');
    assert.equal(await tokenServer.readToken(200), 'custom-token-value');

    // Health parsing ignores additive server fields (older desktop client).
    const port = await freePort();
    const httpServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          app: 'hermit',
          pid: 4321,
          bootId: 'boot-health',
          buildId: 'test@1',
          activeRuns: 0,
          activeTasks: 0,
          runtimePlatform: 'darwin',
          runtimeArch: 'arm64',
          runtimeLauncher: 'node',
          futureField: { nested: true },
        }),
      );
    });
    await new Promise<void>((resolve) => httpServer.listen(port, '127.0.0.1', resolve));
    try {
      const healthPaths = createHostPaths({
        home,
        port,
        stageServerDir: path.join(dir, 'stage/server'),
      });
      const healthServer = createLocalServer(
        healthPaths,
        createHostAdapter({ platform: 'darwin', alive: () => false }),
        { dev: false, envPath: '', buildId: 'test@1' },
      );
      const health = await healthServer.health();
      assert.ok(health);
      assert.equal(health.pid, 4321);
      assert.equal(health.bootId, 'boot-health');
      assert.equal(health.runtimeBuildKey, undefined);
    } finally {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }

    // HostAdapter drives liveness: alive=false cleans a stale server.json and
    // the injected log callback records the event on the injected port/paths.
    const stalePort = await freePort();
    const stageServerDir = path.join(dir, 'stale-stage/server');
    mkdirSync(path.join(stageServerDir, 'src'), { recursive: true });
    writeFileSync(path.join(stageServerDir, 'src/index.ts'), 'export {};\n');
    const stalePaths = createHostPaths({
      home: path.join(dir, 'stale-home'),
      port: stalePort,
      stageServerDir,
      stageDirect: true,
    });
    mkdirSync(stalePaths.home, { recursive: true });
    writeFileSync(
      stalePaths.instanceFile,
      JSON.stringify({
        app: 'hermit',
        pid: 424242,
        port: stalePort,
        startedAt: new Date().toISOString(),
        bootId: 'old-boot',
      }),
    );
    const events: Array<{ msg: string; data?: Record<string, unknown> }> = [];
    const staleServer = createLocalServer(stalePaths, createHostAdapter({ platform: 'darwin', alive: () => false }), {
      dev: false,
      envPath: '',
      buildId: 'test@1',
      ensureOwnRuntime: async () => directStageLayout(stageServerDir, 'test@1'),
      resolveSpawnLayout: () => {
        throw new Error('stop-after-cleanup');
      },
      log: (msg, data) => {
        events.push({ msg, data });
      },
    });
    await assert.rejects(() => staleServer.start(), /stop-after-cleanup/);
    assert.equal(existsSync(stalePaths.instanceFile), false);
    assert.ok(events.some((event) => event.msg === 'server_stale_claim' && event.data?.kind === 'server_json'));
    const failed = events.find((event) => event.msg === 'server_attach_failed');
    assert.equal(failed?.data?.serverPort, stalePort);
    assert.equal(failed?.data?.reason, 'spawn_failed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isHermitServer uses the injected HostAdapter process identity', () => {
  const adapter = createHostAdapter({
    platform: 'darwin',
    execSync: (_file, args) => {
      if (args[0] === '-p' && args[1] === '4242') {
        return {
          stdout: 'Mon Dec 29 10:00:00 2026 node --import tsx /opt/hermit/server/src/index.ts\n',
          stderr: '',
        };
      }
      throw new Error('process not found');
    },
  });
  assert.equal(isHermitServer(4242, adapter), true);
  assert.equal(isHermitServer(7777, adapter), null);
});
