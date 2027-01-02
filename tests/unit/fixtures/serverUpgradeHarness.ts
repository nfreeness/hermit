/**
 * Isolated real-process integration scenarios for the deferred server upgrade
 * coordinator. Run in a tsx child process with HERMIT_DESKTOP_HOME/PORT set;
 * each scenario builds real content-addressed runtime layouts under the
 * temporary home and starts real Hermit servers with two build ids.
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { initDesktopLog, logDesktopEvent } from '../../../desktop/electron/log.js';
import { LocalServer } from '../../../desktop/electron/localServer.js';
import { ServerUpgradeCoordinator } from '../../../desktop/electron/serverUpgrade.js';
import { descriptorFromLayout, ensureRuntimeAsync, type RuntimeLayout } from '../../../desktop/electron/runtime.js';
import { manualSwitchDialogSpec, trayServerItems } from '../../../desktop/electron/shellPolicy.js';
import { compareRuntime } from '../../../desktop/electron/upgradePolicy.js';
import {
  acquireUpgradeLock,
  readUpgradeLock,
  readUpgradeState,
  writeUpgradeState,
  upgradeLockPath,
} from '../../../desktop/electron/upgradeState.js';
import { DESKTOP_LOG_FILE, HERMIT_HOME, PORT, STOP_MARKER_FILE, TOKEN_FILE } from '../../../desktop/electron/paths.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const serverRoot = path.join(repoRoot, 'server');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const cleanupPids = new Set<number>();
const fakeSockets: WebSocket[] = [];

function track(pid: number | null | undefined): void {
  if (typeof pid === 'number' && pid > 0) cleanupPids.add(pid);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 20_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function readDesktopLog(): Array<{ level?: string; msg?: string; data?: Record<string, unknown> }> {
  if (!existsSync(DESKTOP_LOG_FILE)) return [];
  const events: Array<{ level?: string; msg?: string; data?: Record<string, unknown> }> = [];
  for (const line of readFileSync(DESKTOP_LOG_FILE, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      /* ignore */
    }
  }
  return events;
}

function processStartOf(pid: number): string | undefined {
  try {
    const raw = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim();
    return raw.replace(/\s+/g, ' ').trim() || undefined;
  } catch {
    return undefined;
  }
}

const DEPS_KEY = 'testdeps00000001';

function prepareDeps(): void {
  const depsDir = path.join(HERMIT_HOME, 'runtime', 'deps', DEPS_KEY);
  mkdirSync(depsDir, { recursive: true });
  const link = path.join(depsDir, 'node_modules');
  if (!existsSync(link)) symlinkSync(path.join(serverRoot, 'node_modules'), link, 'dir');
  writeFileSync(path.join(depsDir, '.hermit-deps.json'), JSON.stringify({ format: 1, depsKey: DEPS_KEY }));
}

async function makeLayout(input: {
  name: string;
  buildId: string;
  buildKey: string;
  builtAt?: string;
}): Promise<RuntimeLayout> {
  prepareDeps();
  const stageRoot = path.join(HERMIT_HOME, 'stages', input.name);
  const serverDir = path.join(stageRoot, 'server');
  mkdirSync(serverDir, { recursive: true });
  cpSync(path.join(serverRoot, 'src'), path.join(serverDir, 'src'), {
    recursive: true,
    filter: (source) => !source.endsWith('.test.ts'),
  });
  cpSync(path.join(serverRoot, 'package.json'), path.join(serverDir, 'package.json'));
  mkdirSync(path.join(stageRoot, 'web', 'dist'), { recursive: true });
  writeFileSync(path.join(stageRoot, 'web', 'dist', 'index.html'), '<!doctype html><html><body>ok</body></html>');
  writeFileSync(
    path.join(stageRoot, '.hermit-stage.json'),
    JSON.stringify({
      format: 1,
      depsKey: DEPS_KEY,
      buildKey: input.buildKey,
      ...(input.builtAt ? { builtAt: input.builtAt } : {}),
    }),
  );
  const layout = await ensureRuntimeAsync({
    stageRoot,
    home: HERMIT_HOME,
    buildId: input.buildId,
  });
  track(layout.buildId ? undefined : undefined);
  return layout;
}

function patchEntry(layout: RuntimeLayout, patch: (entry: string) => void): void {
  patch(layout.entry);
}

function replaceSource(file: string, search: string, replacement: string): void {
  const source = readFileSync(file, 'utf8');
  if (!source.includes(search)) throw new Error(`patch target missing in ${file}: ${search.slice(0, 60)}`);
  writeFileSync(file, source.replace(search, replacement));
}

/**
 * Turn a runtime layout into a pre-slice4 server: health/server.json omit
 * runtimeBuildKey/runtimeBuiltAt and the stop handler ignores `intent:'switch'`
 * (writing an `api` marker). Used to test the backwards-compatible switch path.
 */
function makePreSlice4(layout: RuntimeLayout): void {
  const src = path.join(layout.serverDir, 'src');
  replaceSource(
    path.join(src, 'server-boot.ts'),
    "void shutdown(info.intent === 'switch' ? 'switch' : 'api');",
    "void shutdown('api');",
  );
  replaceSource(
    path.join(src, 'http', 'api.ts'),
    '      ...(deps.runtime.runtimeBuildKey ? { runtimeBuildKey: deps.runtime.runtimeBuildKey } : {}),\n      ...(deps.runtime.runtimeBuiltAt ? { runtimeBuiltAt: deps.runtime.runtimeBuiltAt } : {}),\n',
    '',
  );
  replaceSource(
    path.join(src, 'state', 'instance.ts'),
    '    ...(runtime.runtimeBuildKey ? { runtimeBuildKey: runtime.runtimeBuildKey } : {}),\n    ...(runtime.runtimeBuiltAt ? { runtimeBuiltAt: runtime.runtimeBuiltAt } : {}),\n',
    '',
  );
}

/**
 * Older server shape without `server_stop`, `activeTerminals` or runtime
 * identity fields: the coordinator must confirm (legacy + unknown terminals)
 * and stop it through the signal fallback.
 */
function makeLegacyNoStop(layout: RuntimeLayout): void {
  makePreSlice4(layout);
  const api = path.join(layout.serverDir, 'src', 'http', 'api.ts');
  replaceSource(api, '      activeTerminals: deps.activeTerminals?.() ?? 0,\n', '');
  replaceSource(
    api,
    '        capabilities: [...serverAdvertisedCapabilities(protocolEpoch())],',
    "        capabilities: [...serverAdvertisedCapabilities(protocolEpoch())].filter((cap) => cap !== 'server_stop'),",
  );
}

/** Delay actual exit after an explicit stop so another caller sees draining. */
function makeSlowShutdown(layout: RuntimeLayout, delayMs: number): void {
  replaceSource(
    path.join(layout.serverDir, 'src', 'server-boot.ts'),
    '    writeStopMarker(signal);\n',
    `    writeStopMarker(signal);\n    await new Promise((resolve) => setTimeout(resolve, ${delayMs}));\n`,
  );
}

function makeBroken(layout: RuntimeLayout): void {
  patchEntry(layout, (entry) => {
    writeFileSync(entry, 'process.exit(1);\n');
  });
}

function makeFailOnFlag(layout: RuntimeLayout, flagName: string): void {
  patchEntry(layout, (entry) => {
    const original = readFileSync(entry, 'utf8');
    const sibling = path.join(path.dirname(entry), 'entry-original.ts');
    writeFileSync(sibling, original);
    writeFileSync(
      entry,
      `import { existsSync } from 'node:fs';\nimport path from 'node:path';\nif (existsSync(path.join(process.env.HERMIT_STATE_DIR || '', ${JSON.stringify(flagName)}))) process.exit(1);\nvoid import('./entry-original.ts');\n`,
    );
  });
}

function makeServerFor(buildId: string, layout: RuntimeLayout, appVersion: string, _port: number): LocalServer {
  return new LocalServer({
    dev: false,
    envPath: process.env.PATH ?? '',
    buildId,
    appVersion,
    ensureOwnRuntime: async () => layout,
    lockGuardTimeoutMs: 3_000,
  });
}

/**
 * A shell that spawned the old runtime no longer exists once the next app
 * generation takes over. Drop its supervision so it cannot detect the switch
 * and race the new shell's own fallback start on the same port.
 */
function retireSpawner(server: LocalServer): void {
  server.detach('quit');
}

function makeCoordinator(
  localServer: LocalServer,
  layout: RuntimeLayout,
  buildId: string,
  appVersion: string,
  extra: Partial<ConstructorParameters<typeof ServerUpgradeCoordinator>[0]> = {},
): ServerUpgradeCoordinator {
  return new ServerUpgradeCoordinator({
    home: HERMIT_HOME,
    localServer,
    getOwnRuntime: async () => layout,
    buildId,
    appVersion,
    enabled: true,
    pollIntervalMs: 60,
    pollJitterMs: 0,
    random: () => 0,
    healthRetryBaseMs: 80,
    healthRetryMaxMs: 320,
    ...extra,
  });
}

async function serverPidOf(): Promise<number | null> {
  try {
    const token = readFileSync(TOKEN_FILE, 'utf8').trim();
    const response = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(800),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { app?: string; pid?: number };
    return body.app === 'hermit' && typeof body.pid === 'number' ? body.pid : null;
  } catch {
    return null;
  }
}

async function healthBody(): Promise<Record<string, unknown> | null> {
  try {
    const token = readFileSync(TOKEN_FILE, 'utf8').trim();
    const response = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(800),
    });
    if (!response.ok) return null;
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function stopEverything(servers: LocalServer[]): Promise<void> {
  for (const ws of fakeSockets.splice(0)) {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }
  for (const s of servers) {
    try {
      await s.stop({ confirm: true });
    } catch {
      /* ignore */
    }
    try {
      s.detach('quit');
    } catch {
      /* ignore */
    }
  }
  for (const pid of cleanupPids) {
    if (isAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function scenarioAutoSwitch(): Promise<unknown> {
  const layoutA = await makeLayout({
    name: 'a',
    buildId: 'desktop@0.2.2',
    buildKey: 'keyA000000000001',
    builtAt: '2026-12-01T00:00:00.000Z',
  });
  const layoutB = await makeLayout({
    name: 'b',
    buildId: 'desktop@0.2.3',
    buildKey: 'keyB000000000002',
    builtAt: '2026-12-02T00:00:00.000Z',
  });
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  const modeOld = await oldServer.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  retireSpawner(oldServer);
  const oldHealth = await healthBody();
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  const modeNew = await newServer.start();
  // Lock busy precheck: another live shell holds the lock; switch defers.
  const ownerStart = processStartOf(process.pid);
  const lockBusy = acquireUpgradeLock(upgradeLockPath(HERMIT_HOME), {
    version: 1,
    owner: {
      pid: process.pid,
      ...(ownerStart ? { processStart: ownerStart } : {}),
      startedAt: new Date().toISOString(),
    },
    acquiredAt: new Date().toISOString(),
    target: { buildKey: layoutB.buildKey, buildId: layoutB.buildId, runtimeDir: layoutB.runtimeDir! },
    previous: { pid: oldPid, exitMethod: 'api' },
    manual: false,
  });
  const coordinator = makeCoordinator(newServer, layoutB, 'desktop@0.2.3', '0.2.3');
  await coordinator.observeAttached();
  const afterObserve = readUpgradeState(HERMIT_HOME).state;
  await coordinator.tick();
  const busyDeferred = readDesktopLog().some(
    (line) => line.msg === 'server_upgrade_deferred' && line.data?.reason === 'lock_busy',
  );
  // Clear the other shell's lock; the permanent tick now switches when idle.
  writeFileSync(
    upgradeLockPath(HERMIT_HOME),
    JSON.stringify({
      ...JSON.parse(readFileSync(upgradeLockPath(HERMIT_HOME), 'utf8')),
      owner: {
        ...JSON.parse(readFileSync(upgradeLockPath(HERMIT_HOME), 'utf8')).owner,
        pid: 999999,
        processStart: 'dead-holder',
      },
    }),
  );
  coordinator.start();
  await waitFor(
    () => {
      const state = readUpgradeState(HERMIT_HOME).state;
      return state && state.active?.buildKey === layoutB.buildKey && state.pending === null;
    },
    25_000,
    'auto switch state',
  );
  coordinator.dispose();
  const newPid = (await serverPidOf())!;
  track(newPid);
  const newHealth = await healthBody();
  const instance = readJson(path.join(HERMIT_HOME, 'server.json'));
  const log = readDesktopLog();
  await stopEverything([newServer, oldServer]);
  return {
    modeOld,
    modeNew,
    oldHealth,
    lockBusy,
    busyDeferred,
    afterObserve,
    completed: log.some((line) => line.msg === 'server_upgrade_completed'),
    registered: log.some((line) => line.msg === 'server_upgrade_registered'),
    mismatch: log.find((line) => line.msg === 'server_build_mismatch')?.data ?? null,
    switched: log.some((line) => line.msg === 'server_upgrade_started'),
    oldDead: !isAlive(oldPid),
    oldPid,
    newPid,
    newHealth,
    instance,
    state: readUpgradeState(HERMIT_HOME).state,
    log,
  };
}

async function scenarioRollback(): Promise<unknown> {
  const layoutA = await makeLayout({ name: 'a', buildId: 'desktop@0.2.2', buildKey: 'keyA000000000001' });
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  makeBroken(layoutB);
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await oldServer.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  retireSpawner(oldServer);
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newServer.start();
  const coordinator = makeCoordinator(newServer, layoutB, 'desktop@0.2.3', '0.2.3');
  await coordinator.observeAttached();
  coordinator.start();
  await waitFor(
    () => {
      const state = readUpgradeState(HERMIT_HOME).state;
      return state?.pending?.status === 'backoff' && state.pending.attempts === 1;
    },
    25_000,
    'rollback state',
  );
  coordinator.dispose();
  const pid = (await serverPidOf())!;
  track(pid);
  const health = await healthBody();
  const log = readDesktopLog();
  await stopEverything([newServer, oldServer]);
  return {
    oldPid,
    newPid: pid,
    health,
    state: readUpgradeState(HERMIT_HOME).state,
    failed: log.filter((line) => line.msg === 'server_upgrade_failed').map((line) => line.data),
    rolledBack: log.find((line) => line.msg === 'server_upgrade_rolled_back')?.data ?? null,
    oldDead: !isAlive(oldPid),
    log,
  };
}

async function scenarioRollbackFailureFallback(): Promise<unknown> {
  const layoutA = await makeLayout({ name: 'a', buildId: 'desktop@0.2.2', buildKey: 'keyA000000000001' });
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  makeFailOnFlag(layoutA, 'fail-rollback');
  makeBroken(layoutB);
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await oldServer.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  retireSpawner(oldServer);
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newServer.start();
  const coordinator = makeCoordinator(newServer, layoutB, 'desktop@0.2.3', '0.2.3');
  await coordinator.observeAttached();
  writeFileSync(path.join(HERMIT_HOME, 'fail-rollback'), '1');
  coordinator.start();
  await waitFor(
    () => {
      const state = readUpgradeState(HERMIT_HOME).state;
      return state?.pending?.status === 'paused' && state.pending.lastAttempt?.result === 'failed';
    },
    25_000,
    'rollback failure state',
  );
  coordinator.dispose();
  const pausedState = readUpgradeState(HERMIT_HOME).state;
  const rollbackFailedLog = readDesktopLog().find((line) => line.msg === 'server_upgrade_rollback_failed');
  // Recovery via normal start picks the paused fallback layout (B2).
  const { unlinkSync } = await import('node:fs');
  unlinkSync(path.join(HERMIT_HOME, 'fail-rollback'));
  const recovery = await newServer.start();
  const recoveredPid = (await serverPidOf())!;
  track(recoveredPid);
  const recoveredHealth = await healthBody();
  await stopEverything([newServer, oldServer]);
  return {
    oldPid,
    pausedState,
    rollbackFailedLog: rollbackFailedLog ?? null,
    rollbackFailedLevel: rollbackFailedLog?.level ?? null,
    recovery,
    recoveredPid,
    recoveredHealth,
    stateAfterRecovery: readUpgradeState(HERMIT_HOME).state,
  };
}

async function scenarioStaleLockRecovery(): Promise<unknown> {
  const layoutA = await makeLayout({ name: 'a', buildId: 'desktop@0.2.2', buildKey: 'keyA000000000001' });
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  const server = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await server.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  writeUpgradeState(HERMIT_HOME, {
    version: 1,
    active: null,
    pending: {
      target: {
        buildKey: layoutB.buildKey,
        depsKey: layoutB.depsKey,
        buildId: layoutB.buildId,
        appVersion: '0.2.3',
        builtAt: layoutB.builtAt ?? null,
        platform: layoutB.platform,
        arch: layoutB.arch,
        runtimeDir: layoutB.runtimeDir!,
      },
      status: 'pending',
      attempts: 0,
      nextEligibleAt: null,
      registeredAt: new Date().toISOString(),
      registeredBy: { appVersion: '0.2.3', pid: 12345 },
      notified: false,
    },
  });
  acquireUpgradeLock(upgradeLockPath(HERMIT_HOME), {
    version: 1,
    owner: { pid: 999999, processStart: 'stale-start', startedAt: new Date().toISOString() },
    acquiredAt: new Date().toISOString(),
    target: { buildKey: layoutB.buildKey, buildId: layoutB.buildId, runtimeDir: layoutB.runtimeDir! },
    previous: { pid: oldPid, exitMethod: 'api' },
    manual: false,
  });
  const coordinator = makeCoordinator(server, layoutA, 'desktop@0.2.2', '0.2.2');
  await coordinator.tick();
  const lockAfter = readUpgradeLock(HERMIT_HOME);
  const log = readDesktopLog();
  await stopEverything([server]);
  return {
    lockAfter,
    recovered: log.filter((line) => line.msg === 'server_upgrade_lock_recovered').map((line) => line.data),
    state: readUpgradeState(HERMIT_HOME).state,
  };
}

async function scenarioBackoffWake(): Promise<unknown> {
  const layoutA = await makeLayout({ name: 'a', buildId: 'desktop@0.2.2', buildKey: 'keyA000000000001' });
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await oldServer.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  retireSpawner(oldServer);
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newServer.start();
  const dueAt = new Date(Date.now() + 700).toISOString();
  writeUpgradeState(HERMIT_HOME, {
    version: 1,
    active: null,
    pending: {
      target: {
        buildKey: layoutB.buildKey,
        depsKey: layoutB.depsKey,
        buildId: layoutB.buildId,
        appVersion: '0.2.3',
        builtAt: layoutB.builtAt ?? null,
        platform: layoutB.platform,
        arch: layoutB.arch,
        runtimeDir: layoutB.runtimeDir!,
      },
      status: 'backoff',
      attempts: 1,
      nextEligibleAt: dueAt,
      registeredAt: new Date().toISOString(),
      registeredBy: { appVersion: '0.2.3', pid: 12345 },
      notified: false,
      lastAttempt: {
        at: new Date().toISOString(),
        result: 'rolled_back',
        reason: 'exited',
        manual: false,
        rolledBack: true,
      },
    },
  });
  const coordinator = makeCoordinator(newServer, layoutB, 'desktop@0.2.3', '0.2.3', {
    // Long poll interval: waking at nextEligibleAt must not wait for it.
    pollIntervalMs: 10_000,
    pollJitterMs: 0,
  });
  const started = Date.now();
  coordinator.start();
  await waitFor(
    () => {
      const state = readUpgradeState(HERMIT_HOME).state;
      return state && state.active?.buildKey === layoutB.buildKey && state.pending === null;
    },
    8_000,
    'backoff wake switch',
  );
  const elapsed = Date.now() - started;
  coordinator.dispose();
  const newPid = (await serverPidOf())!;
  track(newPid);
  await stopEverything([newServer, oldServer]);
  return { oldPid, newPid, elapsed, state: readUpgradeState(HERMIT_HOME).state };
}

async function scenarioDiscoverPendingAndWriteRetry(): Promise<unknown> {
  const layoutA = await makeLayout({ name: 'a', buildId: 'desktop@0.2.2', buildKey: 'keyA000000000001' });
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await oldServer.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  retireSpawner(oldServer);
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newServer.start();
  const statePath = path.join(HERMIT_HOME, 'runtime', 'upgrade.json');
  // Make the state path unwritable (a directory) so observeAttached's write
  // fails and must be retried by the permanent tick.
  const { rmSync } = await import('node:fs');
  rmSync(statePath, { recursive: true, force: true });
  mkdirSync(statePath, { recursive: true });
  const coordinator = makeCoordinator(newServer, layoutB, 'desktop@0.2.3', '0.2.3');
  await coordinator.observeAttached();
  const stateWhileBroken = readUpgradeState(HERMIT_HOME);
  rmSync(statePath, { recursive: true, force: true });
  coordinator.start();
  await waitFor(
    () => {
      const state = readUpgradeState(HERMIT_HOME).state;
      return state && state.active?.buildKey === layoutB.buildKey && state.pending === null;
    },
    25_000,
    'write retry switch',
  );
  coordinator.dispose();
  const newPid = (await serverPidOf())!;
  track(newPid);
  const log = readDesktopLog();
  const registeredCount = log.filter((line) => line.msg === 'server_upgrade_registered').length;
  const health = await healthBody();
  await stopEverything([newServer, oldServer]);
  return {
    oldPid,
    newPid,
    stateWhileBroken,
    registeredCount,
    completed: log.some((line) => line.msg === 'server_upgrade_completed'),
    health,
    state: readUpgradeState(HERMIT_HOME).state,
  };
}

async function scenarioB1BuildIdConsistency(): Promise<unknown> {
  // Old shell (buildId 0.2.2) spawns a newer runtime layout K2: health,
  // server.json and the runtime marker must all report the layout's buildId.
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  const oldShell = makeServerFor('desktop@0.2.2', layoutB, '0.2.2', PORT);
  const mode = await oldShell.start();
  const pid = (await serverPidOf())!;
  track(pid);
  const health = await healthBody();
  const instance = readJson(path.join(HERMIT_HOME, 'server.json'));
  const marker = readJson(path.join(layoutB.buildDir, '.hermit-runtime.json'));
  const log = readDesktopLog();
  const attach = log.find((line) => line.msg === 'server_attach')?.data ?? null;
  const snapshot = oldShell.identitySnapshot();
  await stopEverything([oldShell]);
  return { mode, pid, health, instance, marker, attach, snapshot };
}

async function scenarioLegacySwitchCompat(): Promise<unknown> {
  const layoutA = await makeLayout({ name: 'a', buildId: 'desktop@0.2.2', buildKey: 'keyA000000000001' });
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  makePreSlice4(layoutA);
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await oldServer.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  retireSpawner(oldServer);
  const oldHealth = await healthBody();
  const oldInstance = readJson(path.join(HERMIT_HOME, 'server.json'));
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newServer.start();
  const coordinator = makeCoordinator(newServer, layoutB, 'desktop@0.2.3', '0.2.3');
  await coordinator.observeAttached();
  const afterObserve = readUpgradeState(HERMIT_HOME).state;
  const notifiedBefore = afterObserve?.pending?.notified;
  coordinator.markPendingNotified();
  const notifiedAfter = readUpgradeState(HERMIT_HOME).state?.pending?.notified;
  coordinator.start();
  await waitFor(
    () => {
      const state = readUpgradeState(HERMIT_HOME).state;
      return state && state.active?.buildKey === layoutB.buildKey && state.pending === null;
    },
    25_000,
    'legacy compat switch state',
  );
  coordinator.dispose();
  const newPid = (await serverPidOf())!;
  track(newPid);
  const newHealth = await healthBody();
  const instance = readJson(path.join(HERMIT_HOME, 'server.json'));
  const marker = readJson(STOP_MARKER_FILE);
  const log = readDesktopLog();
  await stopEverything([newServer, oldServer]);
  return {
    oldHealth,
    oldInstance,
    afterObserve,
    notifiedBefore,
    notifiedAfter,
    oldDead: !isAlive(oldPid),
    oldPid,
    newPid,
    newHealth,
    instance,
    marker,
    state: readUpgradeState(HERMIT_HOME).state,
    completed: log.some((line) => line.msg === 'server_upgrade_completed'),
    started: log.some((line) => line.msg === 'server_upgrade_started'),
    failed: log.filter((line) => line.msg === 'server_upgrade_failed').map((line) => line.data),
  };
}

async function scenarioUserStopDrainingRace(): Promise<unknown> {
  const layoutA = await makeLayout({ name: 'a', buildId: 'desktop@0.2.2', buildKey: 'keyA000000000001' });
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  makeSlowShutdown(layoutA, 1_200);
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await oldServer.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  retireSpawner(oldServer);
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newServer.start();
  const userShell = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await userShell.start();
  const originalStop = newServer.stop.bind(newServer);
  let raceResult: Awaited<ReturnType<LocalServer['stop']>> | null = null;
  let raced = false;
  newServer.stop = async (options = {}) => {
    if (options.intent === 'switch' && !raced) {
      raced = true;
      // A user (or another shell) stops explicitly without switch intent;
      // its server writes an `api` marker and drains before exiting.
      const userStop = userShell.stop({ confirm: true });
      await waitFor(
        () => {
          const marker = readJson(STOP_MARKER_FILE);
          return marker !== null && marker.reason === 'api';
        },
        4_000,
        'external user stop marker',
      );
      const result = await originalStop(options);
      raceResult = result;
      await userStop.catch(() => undefined);
      return result;
    }
    return originalStop(options);
  };
  const coordinator = makeCoordinator(newServer, layoutB, 'desktop@0.2.3', '0.2.3');
  await coordinator.observeAttached();
  coordinator.start();
  await waitFor(
    () =>
      readDesktopLog().some((line) => line.msg === 'server_upgrade_deferred' && line.data?.reason === 'user_stopped'),
    25_000,
    'user stop deferred log',
  );
  await sleep(500);
  coordinator.dispose();
  const state = readUpgradeState(HERMIT_HOME).state;
  const health = await healthBody();
  const snapshot = newServer.identitySnapshot();
  const marker = readJson(STOP_MARKER_FILE);
  const log = readDesktopLog();
  await stopEverything([newServer, userShell, oldServer]);
  return {
    oldPid,
    oldDead: !isAlive(oldPid),
    raceResult,
    state,
    health,
    snapshot,
    marker,
    deferred: log.filter((line) => line.msg === 'server_upgrade_deferred').map((line) => line.data),
    completed: log.some((line) => line.msg === 'server_upgrade_completed'),
  };
}

async function scenarioNewServerApiMarkerRace(): Promise<unknown> {
  const layoutA = await makeLayout({ name: 'a', buildId: 'desktop@0.2.2', buildKey: 'keyA000000000001' });
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await oldServer.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  retireSpawner(oldServer);
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newServer.start();
  const userShell = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await userShell.start();
  const originalStop = newServer.stop.bind(newServer);
  let raced = false;
  newServer.stop = async (options = {}) => {
    if (options.intent === 'switch' && !raced) {
      raced = true;
      // The explicit user stop finishes first: the marker is `api`, but this
      // switch never got (or waited for) an accepted stop of its own.
      await userShell.stop({ confirm: true });
    }
    return originalStop(options);
  };
  const coordinator = makeCoordinator(newServer, layoutB, 'desktop@0.2.3', '0.2.3');
  await coordinator.observeAttached();
  coordinator.start();
  await waitFor(
    () =>
      readDesktopLog().some((line) => line.msg === 'server_upgrade_deferred' && line.data?.reason === 'user_stopped'),
    25_000,
    'new server api marker deferred log',
  );
  await sleep(500);
  coordinator.dispose();
  const state = readUpgradeState(HERMIT_HOME).state;
  const health = await healthBody();
  const snapshot = newServer.identitySnapshot();
  const marker = readJson(STOP_MARKER_FILE);
  const log = readDesktopLog();
  await stopEverything([newServer, userShell, oldServer]);
  return {
    oldPid,
    oldDead: !isAlive(oldPid),
    state,
    health,
    snapshot,
    marker,
    deferred: log.filter((line) => line.msg === 'server_upgrade_deferred').map((line) => line.data),
    completed: log.some((line) => line.msg === 'server_upgrade_completed'),
  };
}

async function scenarioManualDowngrade(): Promise<unknown> {
  const layoutA = await makeLayout({ name: 'a', buildId: 'desktop@0.2.2', buildKey: 'keyA000000000001' });
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  const bServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await bServer.start();
  const bPid = (await serverPidOf())!;
  track(bPid);
  bServer.detach('quit');
  const aServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await aServer.start();
  let upgraded: unknown = null;
  const coordinator = makeCoordinator(aServer, layoutA, 'desktop@0.2.2', '0.2.2', {
    onUpgraded: (info) => {
      upgraded = info;
    },
  });
  await coordinator.observeAttached();
  const statusBefore = coordinator.status();
  const immediate = await coordinator.prepareManualSwitch();
  const plan = await coordinator.prepareManualSwitch({ downgrade: true });
  const switched = await coordinator.requestSwitch({
    manual: true,
    kind: 'downgrade',
    ...(plan ? { target: plan.target } : {}),
  });
  const state = readUpgradeState(HERMIT_HOME).state;
  const health = await healthBody();
  const snapshot = aServer.identitySnapshot();
  const statusAfter = coordinator.status();
  const log = readDesktopLog();
  coordinator.dispose();
  await stopEverything([aServer, bServer]);
  return {
    bPid,
    statusBefore,
    immediate,
    planKind: plan?.kind ?? null,
    planTarget: plan?.target.buildKey ?? null,
    needsConfirm: plan?.confirm.needsConfirm ?? null,
    switched,
    state,
    health,
    snapshot,
    bDead: !isAlive(bPid),
    statusAfter,
    upgraded,
    completed: log.some((line) => line.msg === 'server_upgrade_completed' && line.data?.manual === true),
    startedManual: log.some((line) => line.msg === 'server_upgrade_started' && line.data?.manual === true),
  };
}

function readServerLog(): Array<{ level?: string; msg?: string; data?: Record<string, unknown> }> {
  const file = path.join(HERMIT_HOME, 'logs', 'server.jsonl');
  if (!existsSync(file)) return [];
  const events: Array<{ level?: string; msg?: string; data?: Record<string, unknown> }> = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      /* ignore */
    }
  }
  return events;
}

function readTextOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJsonlArray(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return [];
  const rows: Array<Record<string, unknown>> = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      /* ignore */
    }
  }
  return rows;
}

function fakeStateDir(): string {
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (!configDir) throw new Error('CLAUDE_CONFIG_DIR is required for fake CLI scenarios');
  return path.join(configDir, 'fake-claude');
}

function fakeRunningMarkers(): Array<{ pid?: number; sessionId?: string }> {
  const dir = path.join(fakeStateDir(), 'running');
  if (!existsSync(dir)) return [];
  const markers: Array<{ pid?: number; sessionId?: string }> = [];
  for (const name of readdirSafe(dir)) {
    if (!name.endsWith('.json')) continue;
    const value = readJson(path.join(dir, name));
    if (value) markers.push(value as { pid?: number; sessionId?: string });
  }
  return markers;
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function fakeResultMarker(sessionId: string): Record<string, unknown> | null {
  return readJson(path.join(fakeStateDir(), `result-${sessionId}.json`));
}

async function apiRequest(
  pathname: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; text: string; body: Record<string, unknown> | null }> {
  const token = readFileSync(TOKEN_FILE, 'utf8').trim();
  const response = await fetch(`http://127.0.0.1:${PORT}${pathname}`, {
    method: options.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(3000),
  });
  const text = await response.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    body = null;
  }
  return { status: response.status, text, body };
}

async function startFakeRun(input: {
  runId: string;
  sessionId: string;
  label: string;
}): Promise<{ sessionId: string; projectDir: string; transcriptPath: string }> {
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (!configDir) throw new Error('CLAUDE_CONFIG_DIR is required for fake CLI scenarios');
  if (!process.env.CLAUDE_BIN) throw new Error('CLAUDE_BIN is required for fake CLI scenarios');
  const projectDir = path.join(path.dirname(HERMIT_HOME), 'project');
  mkdirSync(projectDir, { recursive: true });
  const canonical = realpathSync(projectDir);
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    path.join(configDir, 'fake-claude.json'),
    `${JSON.stringify({ mode: 'long', label: input.label, sessionId: input.sessionId, writeTranscript: true })}\n`,
  );
  const registered = await apiRequest('/api/projects', { method: 'POST', body: { path: canonical } });
  if (registered.status !== 200) {
    throw new Error(`register project failed: ${registered.status} ${registered.text}`);
  }
  await waitFor(async () => (await apiRequest('/api/projects')).text.includes(canonical), 15_000, 'project listed');
  await sleep(600);
  const ticket = await apiRequest('/api/ws-ticket', { method: 'POST', body: {} });
  if (ticket.status !== 200 || typeof ticket.body?.ticket !== 'string') {
    throw new Error(`ws ticket failed: ${ticket.status} ${ticket.text}`);
  }
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?ticket=${encodeURIComponent(ticket.body.ticket)}`);
  fakeSockets.push(ws);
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
      runId: input.runId,
      sessionId: null,
      cwd: canonical,
      text: 'manual switch long task',
      permissionMode: 'default',
      backend: 'claude-code',
    }),
  );
  await waitFor(
    async () => {
      const health = await healthBody();
      return health && Number(health.activeRuns) >= 1;
    },
    15_000,
    'activeRuns >= 1',
  );
  await waitFor(
    () =>
      readJsonlArray(path.join(fakeStateDir(), 'events.jsonl')).some((event) => event.event === 'init')
        ? true
        : undefined,
    15_000,
    'fake init',
  );
  await waitFor(() => (fakeRunningMarkers().length > 0 ? true : undefined), 15_000, 'fake running marker');
  const encoded = canonical.replace(/[^A-Za-z0-9]/g, '-');
  return {
    sessionId: input.sessionId,
    projectDir: canonical,
    transcriptPath: path.join(configDir, 'projects', encoded, `${input.sessionId}.jsonl`),
  };
}

type ManualPlan = NonNullable<Awaited<ReturnType<ServerUpgradeCoordinator['prepareManualSwitch']>>>;

function describeManualPlan(plan: ManualPlan): Record<string, unknown> {
  const spec = manualSwitchDialogSpec({
    kind: plan.kind,
    counts: plan.confirm.counts,
    terminalsUnknown: plan.confirm.terminalsUnknown,
    legacyServer: plan.confirm.legacyServer,
    rollbackUnavailable: plan.confirm.rollbackUnavailable,
  });
  return {
    kind: plan.kind,
    target: plan.target,
    confirm: plan.confirm,
    activePid: plan.activePid,
    spec,
  };
}

/** Fake main-process UI wiring: read-only plan, optional dialog, then request. */
async function runManualUi(
  coordinator: ServerUpgradeCoordinator,
  options: { downgrade?: boolean; answer: 'cancel' | 'confirm' | 'direct' },
): Promise<{
  described: Record<string, unknown> | null;
  action: 'cancel' | 'confirm' | 'direct' | 'none';
  switched: boolean;
}> {
  const plan = await coordinator.prepareManualSwitch({ downgrade: options.downgrade === true });
  if (!plan) return { described: null, action: 'none', switched: false };
  const described = describeManualPlan(plan);
  if (plan.confirm.needsConfirm && options.answer === 'cancel') {
    logDesktopEvent('server_upgrade_deferred', undefined, {
      reason: 'cancelled',
      manual: true,
      kind: plan.kind,
      ...(plan.activePid !== null ? { activePid: plan.activePid } : {}),
    });
    return { described, action: 'cancel', switched: false };
  }
  const confirmed = plan.confirm.needsConfirm && options.answer === 'confirm';
  const switched = await coordinator.requestSwitch({
    manual: true,
    confirmed,
    kind: plan.kind,
    target: plan.target,
  });
  return { described, action: plan.confirm.needsConfirm ? 'confirm' : 'direct', switched };
}

async function waitActive(input: { buildKey: string; timeoutMs?: number }): Promise<{
  state: ReturnType<typeof readUpgradeState>['state'];
  health: Record<string, unknown> | null;
  pid: number;
}> {
  await waitFor(
    () => {
      const state = readUpgradeState(HERMIT_HOME).state;
      return state && state.active?.buildKey === input.buildKey && state.pending === null;
    },
    input.timeoutMs ?? 25_000,
    `active ${input.buildKey}`,
  );
  const pid = (await serverPidOf())!;
  track(pid);
  return { state: readUpgradeState(HERMIT_HOME).state, health: await healthBody(), pid };
}

async function scenarioManualBusyCancel(): Promise<unknown> {
  const layoutA = await makeLayout({
    name: 'a',
    buildId: 'desktop@0.2.2',
    buildKey: 'keyA000000000001',
    builtAt: '2026-12-01T00:00:00.000Z',
  });
  const layoutB = await makeLayout({
    name: 'b',
    buildId: 'desktop@0.2.3',
    buildKey: 'keyB000000000002',
    builtAt: '2026-12-02T00:00:00.000Z',
  });
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await oldServer.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  retireSpawner(oldServer);
  const run = await startFakeRun({
    runId: 'g-cancel-run',
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    label: 'g-cancel',
  });
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newServer.start();
  const coordinator = makeCoordinator(newServer, layoutB, 'desktop@0.2.3', '0.2.3');
  await coordinator.observeAttached();
  const stateFile = path.join(HERMIT_HOME, 'runtime', 'upgrade.json');
  const before = {
    state: readTextOrNull(stateFile),
    lock: existsSync(upgradeLockPath(HERMIT_HOME)),
    pid: await serverPidOf(),
    health: await healthBody(),
    markers: fakeRunningMarkers().map((marker) => marker.pid),
    transcript: readTextOrNull(run.transcriptPath),
  };
  const ui = await runManualUi(coordinator, { answer: 'cancel' });
  const afterCancel = {
    state: readTextOrNull(stateFile),
    lock: existsSync(upgradeLockPath(HERMIT_HOME)),
    pid: await serverPidOf(),
    health: await healthBody(),
    markers: fakeRunningMarkers().map((marker) => marker.pid),
    transcript: readTextOrNull(run.transcriptPath),
    marker: readJson(STOP_MARKER_FILE),
  };
  const log = readDesktopLog();
  const serverStopRequested = readServerLog()
    .filter((line) => line.msg === 'server_stop_requested')
    .map((line) => line.data);
  coordinator.dispose();
  await stopEverything([newServer, oldServer]);
  return {
    oldPid,
    before,
    afterCancel,
    ui,
    cancelledLog: log.some(
      (line) =>
        line.msg === 'server_upgrade_deferred' && line.data?.reason === 'cancelled' && line.data?.manual === true,
    ),
    started: log.some((line) => line.msg === 'server_upgrade_started'),
    completed: log.some((line) => line.msg === 'server_upgrade_completed'),
    stopRequested: serverStopRequested,
  };
}

async function scenarioManualBusyConfirm(): Promise<unknown> {
  const layoutA = await makeLayout({
    name: 'a',
    buildId: 'desktop@0.2.2',
    buildKey: 'keyA000000000001',
    builtAt: '2026-12-01T00:00:00.000Z',
  });
  const layoutB = await makeLayout({
    name: 'b',
    buildId: 'desktop@0.2.3',
    buildKey: 'keyB000000000002',
    builtAt: '2026-12-02T00:00:00.000Z',
  });
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await oldServer.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  retireSpawner(oldServer);
  const sessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const run = await startFakeRun({ runId: 'g-confirm-run', sessionId, label: 'g-confirm' });
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newServer.start();
  const coordinator = makeCoordinator(newServer, layoutB, 'desktop@0.2.3', '0.2.3');
  await coordinator.observeAttached();
  const ui = await runManualUi(coordinator, { answer: 'confirm' });
  const active = await waitActive({ buildKey: layoutB.buildKey });
  const result = await waitFor(() => fakeResultMarker(sessionId), 8000, 'fake interrupt result').catch(() => null);
  const session = await apiRequest(`/api/sessions/${sessionId}`);
  const transcript = readTextOrNull(run.transcriptPath);
  const desktop = readDesktopLog();
  const server = readServerLog();
  coordinator.dispose();
  await stopEverything([newServer, oldServer]);
  return {
    oldPid,
    newPid: active.pid,
    oldDead: !isAlive(oldPid),
    health: active.health,
    state: active.state,
    ui,
    result,
    markers: fakeRunningMarkers().length,
    sessionStatus: session.status,
    sessionHasReply: session.text.includes('g-confirm reply to:'),
    transcriptHasReply: Boolean(transcript && transcript.includes('g-confirm reply to:')),
    stopRequestedServer: server.filter((line) => line.msg === 'server_stop_requested').map((line) => line.data),
    stopRequestedDesktop: desktop.filter((line) => line.msg === 'server_stop_requested').map((line) => line.data),
    startedManual: desktop.some(
      (line) => line.msg === 'server_upgrade_started' && line.data?.manual === true && line.data?.activeRuns === 1,
    ),
    completedManual: desktop.some((line) => line.msg === 'server_upgrade_completed' && line.data?.manual === true),
    failed: desktop.filter((line) => line.msg === 'server_upgrade_failed').map((line) => line.data),
  };
}

async function scenarioManualIdleDirect(): Promise<unknown> {
  const layoutA = await makeLayout({
    name: 'a',
    buildId: 'desktop@0.2.2',
    buildKey: 'keyA000000000001',
    builtAt: '2026-12-01T00:00:00.000Z',
  });
  const layoutB = await makeLayout({
    name: 'b',
    buildId: 'desktop@0.2.3',
    buildKey: 'keyB000000000002',
    builtAt: '2026-12-02T00:00:00.000Z',
  });
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await oldServer.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  retireSpawner(oldServer);
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newServer.start();
  const coordinator = makeCoordinator(newServer, layoutB, 'desktop@0.2.3', '0.2.3');
  await coordinator.observeAttached();
  const ui = await runManualUi(coordinator, { answer: 'direct' });
  const active = await waitActive({ buildKey: layoutB.buildKey });
  const desktop = readDesktopLog();
  const server = readServerLog();
  coordinator.dispose();
  await stopEverything([newServer, oldServer]);
  return {
    oldPid,
    newPid: active.pid,
    oldDead: !isAlive(oldPid),
    health: active.health,
    state: active.state,
    ui,
    stopRequestedServer: server.filter((line) => line.msg === 'server_stop_requested').map((line) => line.data),
    startedManual: desktop.some((line) => line.msg === 'server_upgrade_started' && line.data?.manual === true),
    completedManual: desktop.some((line) => line.msg === 'server_upgrade_completed' && line.data?.manual === true),
  };
}

async function scenarioManualRollbackRisk(): Promise<unknown> {
  const layoutA = await makeLayout({
    name: 'a',
    buildId: 'desktop@0.2.2',
    buildKey: 'keyA000000000001',
    builtAt: '2026-12-01T00:00:00.000Z',
  });
  const layoutB = await makeLayout({
    name: 'b',
    buildId: 'desktop@0.2.3',
    buildKey: 'keyB000000000002',
    builtAt: '2026-12-02T00:00:00.000Z',
  });
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await oldServer.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  retireSpawner(oldServer);
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newServer.start();
  const coordinator = makeCoordinator(newServer, layoutB, 'desktop@0.2.3', '0.2.3');
  await coordinator.observeAttached();
  unlinkSync(layoutA.entry);
  const ui = await runManualUi(coordinator, { answer: 'confirm' });
  const active = await waitActive({ buildKey: layoutB.buildKey });
  const desktop = readDesktopLog();
  coordinator.dispose();
  await stopEverything([newServer, oldServer]);
  return {
    oldPid,
    newPid: active.pid,
    oldDead: !isAlive(oldPid),
    health: active.health,
    state: active.state,
    ui,
    completedManual: desktop.some((line) => line.msg === 'server_upgrade_completed' && line.data?.manual === true),
    skipped: desktop.filter((line) => line.msg === 'server_upgrade_skipped').map((line) => line.data),
  };
}

async function scenarioManualLegacySignal(): Promise<unknown> {
  const layoutA = await makeLayout({
    name: 'a',
    buildId: 'desktop@0.2.2',
    buildKey: 'keyA000000000001',
    builtAt: '2026-12-01T00:00:00.000Z',
  });
  const layoutB = await makeLayout({
    name: 'b',
    buildId: 'desktop@0.2.3',
    buildKey: 'keyB000000000002',
    builtAt: '2026-12-02T00:00:00.000Z',
  });
  makeLegacyNoStop(layoutA);
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await oldServer.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  retireSpawner(oldServer);
  const oldHealth = await healthBody();
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newServer.start();
  const coordinator = makeCoordinator(newServer, layoutB, 'desktop@0.2.3', '0.2.3');
  await coordinator.observeAttached();
  const ui = await runManualUi(coordinator, { answer: 'confirm' });
  const active = await waitActive({ buildKey: layoutB.buildKey });
  const desktop = readDesktopLog();
  const server = readServerLog();
  const marker = readJson(STOP_MARKER_FILE);
  coordinator.dispose();
  await stopEverything([newServer, oldServer]);
  return {
    oldPid,
    newPid: active.pid,
    oldDead: !isAlive(oldPid),
    oldHealth,
    health: active.health,
    state: active.state,
    ui,
    marker,
    stopResult: desktop.filter((line) => line.msg === 'server_stop_result').map((line) => line.data),
    serverStopRequested: server.filter((line) => line.msg === 'server_stop_requested').map((line) => line.data),
    completedManual: desktop.some((line) => line.msg === 'server_upgrade_completed' && line.data?.manual === true),
    failed: desktop.filter((line) => line.msg === 'server_upgrade_failed').map((line) => line.data),
  };
}

async function scenarioManualDowngradeConfirm(): Promise<unknown> {
  const layoutA = await makeLayout({
    name: 'a',
    buildId: 'desktop@0.2.2',
    buildKey: 'keyA000000000001',
    builtAt: '2026-12-01T00:00:00.000Z',
  });
  const layoutB = await makeLayout({
    name: 'b',
    buildId: 'desktop@0.2.3',
    buildKey: 'keyB000000000002',
    builtAt: '2026-12-02T00:00:00.000Z',
  });
  const newServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newServer.start();
  const bPid = (await serverPidOf())!;
  track(bPid);
  retireSpawner(newServer);
  const sessionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const run = await startFakeRun({ runId: 'g-downgrade-run', sessionId, label: 'g-downgrade' });
  const oldServer = makeServerFor('desktop@0.2.2', layoutA, '0.2.2', PORT);
  await oldServer.start();
  const coordinator = makeCoordinator(oldServer, layoutA, 'desktop@0.2.2', '0.2.2');
  await coordinator.observeAttached();
  const statusBefore = coordinator.status();
  const tray = trayServerItems({
    dev: false,
    stopped: false,
    stopping: false,
    pendingState: statusBefore.pending?.status ?? null,
    activeNewer: statusBefore.activeNewer,
    switchable: statusBefore.targetMatchesOwn && !statusBefore.switching,
  });
  const ui = await runManualUi(coordinator, { downgrade: true, answer: 'confirm' });
  const active = await waitActive({ buildKey: layoutA.buildKey });
  const result = await waitFor(() => fakeResultMarker(sessionId), 8000, 'fake downgrade interrupt').catch(() => null);
  const session = await apiRequest(`/api/sessions/${sessionId}`);
  const transcript = readTextOrNull(run.transcriptPath);
  const desktop = readDesktopLog();
  const server = readServerLog();
  const statusAfter = coordinator.status();
  coordinator.dispose();
  await stopEverything([oldServer, newServer]);
  return {
    bPid,
    newPid: active.pid,
    bDead: !isAlive(bPid),
    statusBefore,
    tray,
    ui,
    health: active.health,
    state: active.state,
    statusAfter,
    result,
    sessionStatus: session.status,
    sessionHasReply: session.text.includes('g-downgrade reply to:'),
    transcriptHasReply: Boolean(transcript && transcript.includes('g-downgrade reply to:')),
    stopRequestedServer: server.filter((line) => line.msg === 'server_stop_requested').map((line) => line.data),
    startedManual: desktop.some((line) => line.msg === 'server_upgrade_started' && line.data?.manual === true),
    completedManual: desktop.some((line) => line.msg === 'server_upgrade_completed' && line.data?.manual === true),
  };
}

async function scenarioFailedTargetStartup(): Promise<unknown> {
  const layoutA = await makeLayout({ name: 'a', buildId: 'desktop@0.2.2', buildKey: 'keyA000000000001' });
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  makeBroken(layoutB);
  const active = descriptorFromLayout(layoutA, HERMIT_HOME);
  const target = descriptorFromLayout(layoutB, HERMIT_HOME);
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const phases = [
    {
      name: 'backoff-rolled-back',
      status: 'backoff' as const,
      lastAttempt: {
        at: now,
        result: 'rolled_back' as const,
        reason: 'exited',
        manual: false,
        rolledBack: true,
      },
    },
    {
      name: 'paused-rollback-failed',
      status: 'paused' as const,
      lastAttempt: {
        at: now,
        result: 'failed' as const,
        reason: 'rollback_exited',
        manual: true,
        rolledBack: false,
      },
    },
    {
      name: 'paused-rolled-back',
      status: 'paused' as const,
      lastAttempt: {
        at: now,
        result: 'rolled_back' as const,
        reason: 'exited',
        manual: false,
        rolledBack: true,
      },
    },
  ];
  const results = [];
  for (const phase of phases) {
    writeUpgradeState(HERMIT_HOME, {
      version: 1,
      active: { ...active, observedAt: now },
      pending: {
        target,
        status: phase.status,
        attempts: 1,
        nextEligibleAt: future,
        registeredAt: now,
        registeredBy: { appVersion: '0.2.3', pid: 12345 },
        notified: true,
        lastAttempt: phase.lastAttempt,
      },
    });
    const ownServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
    const mode = await ownServer.start();
    const pid = (await serverPidOf())!;
    track(pid);
    const health = await healthBody();
    const state = readUpgradeState(HERMIT_HOME).state;
    results.push({ name: phase.name, mode, pid, health, state });
    await ownServer.stop({ confirm: true });
    ownServer.detach('quit');
  }
  const log = readDesktopLog();
  return {
    activeKey: active.buildKey,
    targetKey: target.buildKey,
    results,
    attachFailed: log.filter((line) => line.msg === 'server_attach_failed').map((line) => line.data),
  };
}

async function scenarioFailedTargetNoFallback(): Promise<unknown> {
  const layoutA = await makeLayout({ name: 'a', buildId: 'desktop@0.2.2', buildKey: 'keyA000000000001' });
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  makeBroken(layoutB);
  const active = descriptorFromLayout(layoutA, HERMIT_HOME);
  const target = descriptorFromLayout(layoutB, HERMIT_HOME);
  const now = new Date().toISOString();
  writeUpgradeState(HERMIT_HOME, {
    version: 1,
    active: { ...active, observedAt: now },
    pending: {
      target,
      status: 'paused',
      attempts: 1,
      nextEligibleAt: new Date(Date.now() + 3_600_000).toISOString(),
      registeredAt: now,
      registeredBy: { appVersion: '0.2.3', pid: 12345 },
      notified: true,
      lastAttempt: {
        at: now,
        result: 'failed',
        reason: 'rollback_exited',
        manual: true,
        rolledBack: false,
      },
    },
  });
  // The active (old) runtime is incomplete; the failed target must not be
  // retried by an ordinary start even though own is that target.
  unlinkSync(layoutA.entry);
  const ownServer = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  let errorCode: string | null = null;
  let errorMessage = '';
  try {
    await ownServer.start();
  } catch (error) {
    errorCode = (error as { code?: string }).code ?? null;
    errorMessage = error instanceof Error ? error.message : String(error);
  }
  const pid = await serverPidOf();
  const log = readDesktopLog();
  ownServer.detach('quit');
  return {
    errorCode,
    errorMessage,
    pid,
    attachFailed: log.filter((line) => line.msg === 'server_attach_failed').map((line) => line.data),
  };
}

function traySnapshotFor(ownLayout: RuntimeLayout): unknown {
  const own = descriptorFromLayout(ownLayout, HERMIT_HOME);
  const state = readUpgradeState(HERMIT_HOME).state;
  const pending = state?.pending ?? null;
  const active = state?.active ?? null;
  return trayServerItems({
    dev: false,
    stopped: false,
    stopping: false,
    switching: false,
    pendingState: pending?.status ?? null,
    activeNewer: !!active && compareRuntime(active, own) === 'newer',
    switchable: !!pending?.target.buildKey && pending.target.buildKey === (own.buildKey ?? null),
  });
}

async function scenarioSwitchReattach(): Promise<unknown> {
  const layoutA = await makeLayout({ name: 'a', buildId: 'desktop@0.2.2', buildKey: 'keyA000000000001' });
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  let restarted = 0;
  let reloaded = 0;
  let observed = 0;
  let stoppedCallbacks = 0;
  let trayAtRestarted: unknown = null;
  let trayAfter: unknown = null;
  let oldCoordinator: ServerUpgradeCoordinator | null = null;
  const oldShell = new LocalServer({
    dev: false,
    envPath: process.env.PATH ?? '',
    buildId: 'desktop@0.2.2',
    appVersion: '0.2.2',
    ensureOwnRuntime: async () => layoutA,
    lockGuardTimeoutMs: 3_000,
    recovery: {
      canRestart: () => true,
      onRestarted: () => {
        restarted += 1;
        reloaded += 1;
        // main.onRestarted: refreshTray() + reloadAfterRecovery() + observeAttached()
        trayAtRestarted = traySnapshotFor(layoutA);
        void oldCoordinator?.observeAttached().then(() => {
          observed += 1;
        });
      },
      onStopped: () => {
        stoppedCallbacks += 1;
      },
    },
  });
  oldCoordinator = makeCoordinator(oldShell, layoutA, 'desktop@0.2.2', '0.2.2', {
    onStateChanged: () => {
      trayAfter = traySnapshotFor(layoutA);
    },
  });
  const modeOld = await oldShell.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  const newShell = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  const modeNew = await newShell.start();
  const coordinator = makeCoordinator(newShell, layoutB, 'desktop@0.2.3', '0.2.3');
  await coordinator.observeAttached();
  const trayBefore = traySnapshotFor(layoutA);
  const pendingBefore = readUpgradeState(HERMIT_HOME).state?.pending?.status ?? null;
  coordinator.start();
  await waitFor(
    () => {
      const state = readUpgradeState(HERMIT_HOME).state;
      return restarted >= 1 && state?.active?.buildKey === layoutB.buildKey && state.pending === null;
    },
    25_000,
    'switch reattach refresh',
  );
  await waitFor(() => observed >= 1, 5_000, 'old coordinator observeAttached');
  await sleep(600);
  const newPid = (await serverPidOf())!;
  track(newPid);
  const snapshot = oldShell.identitySnapshot();
  const log = readDesktopLog();
  coordinator.dispose();
  oldCoordinator.dispose();
  const result = {
    modeOld,
    modeNew,
    oldPid,
    newPid,
    restarted,
    reloaded,
    observed,
    stoppedCallbacks,
    trayBefore,
    trayAtRestarted,
    trayAfter,
    pendingBefore,
    oldShellMode: oldShell.mode,
    oldShellPid: snapshot.pid,
    oldShellBuildId: oldShell.serverBuildId,
    state: readUpgradeState(HERMIT_HOME).state,
    switchDetected: log.filter((line) => line.msg === 'server_switch_detected').map((line) => line.data),
    recovered: log.filter((line) => line.msg === 'server_recovered').map((line) => line.data),
    intentional: log.filter((line) => line.msg === 'server_intentional_stop_detected').map((line) => line.data),
  };
  await stopEverything([newShell, oldShell]);
  return result;
}

async function scenarioSwitchDetach(): Promise<unknown> {
  const layoutA = await makeLayout({ name: 'a', buildId: 'desktop@0.2.2', buildKey: 'keyA000000000001' });
  const layoutB = await makeLayout({ name: 'b', buildId: 'desktop@0.2.3', buildKey: 'keyB000000000002' });
  let restarted = 0;
  let stoppedCallbacks = 0;
  const oldShell = new LocalServer({
    dev: false,
    envPath: process.env.PATH ?? '',
    buildId: 'desktop@0.2.2',
    appVersion: '0.2.2',
    ensureOwnRuntime: async () => layoutA,
    lockGuardTimeoutMs: 3_000,
    recovery: {
      canRestart: () => true,
      onRestarted: () => {
        restarted += 1;
      },
      onStopped: () => {
        stoppedCallbacks += 1;
      },
    },
  });
  await oldShell.start();
  const oldPid = (await serverPidOf())!;
  track(oldPid);
  const newShell = makeServerFor('desktop@0.2.3', layoutB, '0.2.3', PORT);
  await newShell.start();
  const lockPath = upgradeLockPath(HERMIT_HOME);
  const ownerStart = processStartOf(process.pid);
  acquireUpgradeLock(lockPath, {
    version: 1,
    owner: {
      pid: process.pid,
      ...(ownerStart ? { processStart: ownerStart } : {}),
      startedAt: new Date().toISOString(),
    },
    acquiredAt: new Date().toISOString(),
    target: { buildKey: layoutB.buildKey, buildId: layoutB.buildId, runtimeDir: layoutB.runtimeDir! },
    previous: { pid: oldPid, exitMethod: 'api' },
    manual: false,
  });
  const stopResult = await newShell.stop({ confirm: true, intent: 'switch' });
  await waitFor(
    () => readDesktopLog().some((line) => line.msg === 'server_switch_detected'),
    10_000,
    'old shell detects switch',
  );
  oldShell.detach('quit');
  unlinkSync(lockPath);
  await sleep(800);
  const log = readDesktopLog();
  const result = {
    stopOk: stopResult.ok && stopResult.stopped,
    modeAfterDetach: oldShell.mode,
    restarted,
    stoppedCallbacks,
    switchDetected: log.filter((line) => line.msg === 'server_switch_detected').length,
    recovered: log.filter((line) => line.msg === 'server_recovered').length,
  };
  await stopEverything([newShell, oldShell]);
  return result;
}

const scenarios: Record<string, () => Promise<unknown>> = {
  'auto-switch': scenarioAutoSwitch,
  rollback: scenarioRollback,
  'rollback-failure': scenarioRollbackFailureFallback,
  'failed-target-startup': scenarioFailedTargetStartup,
  'failed-target-no-fallback': scenarioFailedTargetNoFallback,
  'switch-reattach': scenarioSwitchReattach,
  'switch-detach': scenarioSwitchDetach,
  'stale-lock-recovery': scenarioStaleLockRecovery,
  'backoff-wake': scenarioBackoffWake,
  'discover-and-retry': scenarioDiscoverPendingAndWriteRetry,
  'b1-buildid': scenarioB1BuildIdConsistency,
  'legacy-switch-compat': scenarioLegacySwitchCompat,
  'user-stop-race': scenarioUserStopDrainingRace,
  'new-server-api-marker-race': scenarioNewServerApiMarkerRace,
  'manual-downgrade': scenarioManualDowngrade,
  'manual-busy-cancel': scenarioManualBusyCancel,
  'manual-busy-confirm': scenarioManualBusyConfirm,
  'manual-idle-direct': scenarioManualIdleDirect,
  'manual-rollback-risk': scenarioManualRollbackRisk,
  'manual-legacy-signal': scenarioManualLegacySignal,
  'manual-downgrade-confirm': scenarioManualDowngradeConfirm,
};

async function main(): Promise<void> {
  const name = process.argv[2];
  if (!name || !scenarios[name]) throw new Error(`unknown scenario: ${name}`);
  initDesktopLog();
  let result: unknown;
  try {
    result = await scenarios[name]!();
  } catch (error) {
    for (const pid of cleanupPids) {
      if (isAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
    }
    throw error;
  }
  process.stdout.write(`__RESULT__${JSON.stringify(result)}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
