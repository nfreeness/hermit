import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * Real isolated-process integration tests for deferred server upgrades: two
 * real runtime layouts under a temporary home, real Hermit servers, and the
 * Electron-free coordinator. Nothing touches ~/.hermit-ai or /Applications.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const harness = fileURLToPath(new URL('./fixtures/serverUpgradeHarness.ts', import.meta.url));
const fakeCli = path.join(repoRoot, 'tests', 'fixtures', 'fake-claude-cli.mjs');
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
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function isolatedEnv(home: string, port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HERMIT_') || key === 'PORT' || key === 'HOST' || key === 'NODE_TEST_CONTEXT') {
      delete env[key];
    }
  }
  env.HERMIT_DESKTOP_HOME = home;
  env.HERMIT_DESKTOP_PORT = String(port);
  env.HERMIT_LOG_LEVEL = 'info';
  env.HERMIT_TERMINAL_DISABLED = '1';
  env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
  env.CODEX_HOME = path.join(home, 'codex');
  env.CLAUDE_BIN = fakeCli;
  return env;
}

async function runScenario(name: string, timeoutMs = 60_000): Promise<Record<string, any>> {
  const home = mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-upgrade-'));
  tempDirs.push(home);
  const port = await freePort();
  const child = spawn(process.execPath, [tsxCli, harness, name], {
    cwd: repoRoot,
    env: isolatedEnv(home, port),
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
      try {
        child.kill('SIGKILL');
      } catch {
        /* gone */
      }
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
  const marker = '__RESULT__';
  const line = stdout
    .split('\n')
    .reverse()
    .find((entry) => entry.startsWith(marker));
  if (!line) throw new Error(`scenario ${name} produced no result\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  return JSON.parse(line.slice(marker.length)) as Record<string, any>;
}

test('auto switch: register pending, busy lock defers, idle tick switches runtime and clears pending', async () => {
  const result = await runScenario('auto-switch');
  assert.equal(result.modeOld, 'spawned');
  assert.equal(result.modeNew, 'adopted');
  assert.equal(result.lockBusy, true);
  assert.equal(result.busyDeferred, true);
  assert.equal(result.afterObserve.pending.target.buildKey, 'keyB000000000002');
  assert.equal(result.afterObserve.pending.attempts, 0);
  assert.equal(result.registered, true);
  assert.equal(result.mismatch.relation, 'older');
  assert.equal(result.mismatch.serverBuildId, 'desktop@0.2.2');
  assert.equal(result.mismatch.appBuildId, 'desktop@0.2.3');
  assert.equal(result.completed, true);
  assert.equal(result.switched, true);
  assert.equal(result.oldDead, true);
  assert.notEqual(result.newPid, result.oldPid);
  assert.equal(result.newHealth.runtimeBuildKey, 'keyB000000000002');
  assert.equal(result.newHealth.buildId, 'desktop@0.2.3');
  assert.equal(result.instance.runtimeBuildKey, 'keyB000000000002');
  assert.equal(result.state.pending, null);
  assert.equal(result.state.active.buildKey, 'keyB000000000002');
});

test('start failure rolls back to the previous runtime and records backoff', async () => {
  const result = await runScenario('rollback');
  assert.equal(result.oldDead, true);
  assert.notEqual(result.newPid, result.oldPid);
  assert.equal(result.health.runtimeBuildKey, 'keyA000000000001');
  assert.equal(result.state.pending.status, 'backoff');
  assert.equal(result.state.pending.attempts, 1);
  assert.equal(result.state.pending.lastAttempt.result, 'rolled_back');
  assert.equal(result.state.pending.lastAttempt.rolledBack, true);
  assert.equal(result.state.pending.lastAttempt.reason, 'exited');
  assert.equal(result.state.active.buildKey, 'keyA000000000001');
  assert.equal(result.rolledBack.reason, 'exited');
  assert.equal(result.rolledBack.oldRuntimeBuildKey, 'keyA000000000001');
  assert.ok(result.failed.some((entry: any) => entry.phase === 'start' && entry.reason === 'exited'));
});

test('rollback failure pauses with fallback and normal start restores the fallback layout', async () => {
  const result = await runScenario('rollback-failure');
  assert.equal(result.pausedState.pending.status, 'paused');
  assert.equal(result.pausedState.pending.lastAttempt.result, 'failed');
  assert.equal(result.pausedState.pending.lastAttempt.reason, 'rollback_exited');
  assert.equal(result.pausedState.pending.fallback.buildKey, 'keyA000000000001');
  assert.equal(result.rollbackFailedLog.msg, 'server_upgrade_rollback_failed');
  assert.equal(result.rollbackFailedLevel, 'error');
  assert.equal(result.recovery, 'spawned');
  assert.notEqual(result.recoveredPid, result.oldPid);
  assert.equal(result.recoveredHealth.runtimeBuildKey, 'keyA000000000001');
});

test('failed pending target is never spawned by an ordinary start even when own is that target', async () => {
  const result = await runScenario('failed-target-startup');
  assert.equal(result.results.length, 3);
  for (const phase of result.results) {
    assert.equal(phase.mode, 'spawned', phase.name);
    assert.equal(phase.health.runtimeBuildKey, result.activeKey, phase.name);
    assert.equal(phase.health.buildId, 'desktop@0.2.2', phase.name);
    assert.equal(phase.state.active.buildKey, result.activeKey, phase.name);
    assert.equal(phase.state.pending.status === 'backoff' || phase.state.pending.status === 'paused', true, phase.name);
  }
  const exited = (result.attachFailed as Array<Record<string, unknown>>).filter((entry) => entry.reason === 'exited');
  assert.equal(exited.length, 0);
});

test('failed pending target is not retried when active is invalid and no fallback exists', async () => {
  const result = await runScenario('failed-target-no-fallback');
  assert.equal(result.errorCode, 'spawn_failed');
  assert.equal(result.pid, null);
  const reasons = (result.attachFailed as Array<Record<string, unknown>>).map((entry) => entry.reason);
  assert.ok(reasons.includes('spawn_failed'));
  assert.equal(reasons.includes('exited'), false);
});

test('switching reattach refreshes tray, failed window and coordinator exactly once', async () => {
  const result = await runScenario('switch-reattach');
  assert.equal(result.modeOld, 'spawned');
  assert.equal(result.modeNew, 'adopted');
  assert.equal(result.pendingBefore, 'pending');
  assert.ok(result.switchDetected.length >= 1);
  assert.equal(result.oldShellMode, 'adopted');
  assert.equal(result.oldShellPid, result.newPid);
  assert.equal(result.oldShellBuildId, 'desktop@0.2.3');
  assert.equal(result.restarted, 1);
  assert.equal(result.reloaded, 1);
  assert.equal(result.observed, 1);
  assert.equal(result.stoppedCallbacks, 0);
  assert.equal(result.intentional.length, 0);
  assert.deepEqual(result.trayBefore, [
    { kind: 'restart', enabled: true },
    { kind: 'stop', enabled: true },
  ]);
  assert.ok(Array.isArray(result.trayAtRestarted));
  assert.deepEqual(result.trayAfter, [
    { kind: 'downgrade', enabled: true },
    { kind: 'stop', enabled: true },
  ]);
  assert.equal(result.recovered.length, 1);
  assert.equal(result.recovered[0].serverPid, result.newPid);
  assert.equal(result.recovered[0].mode, 'adopted');
  assert.equal(result.state.pending, null);
  assert.equal(result.state.active.buildKey, 'keyB000000000002');
});

test('detaching while switching suppresses onRestarted', async () => {
  const result = await runScenario('switch-detach');
  assert.equal(result.stopOk, true);
  assert.ok(result.switchDetected >= 1);
  assert.equal(result.modeAfterDetach, 'detached');
  assert.equal(result.restarted, 0);
  assert.equal(result.stoppedCallbacks, 0);
  assert.equal(result.recovered, 0);
});

test('stale upgrade lock is reclaimed without aborting the running old server', async () => {
  const result = await runScenario('stale-lock-recovery');
  assert.equal(result.lockAfter.status, 'missing');
  assert.deepEqual(result.recovered, [{ result: 'aborted', ownerPid: 999999 }]);
  assert.equal(result.state.pending.status, 'pending');
});

test('backoff wakes at nextEligibleAt even when poll interval is long', async () => {
  const result = await runScenario('backoff-wake');
  assert.equal(result.state.pending, null);
  assert.equal(result.state.active.buildKey, 'keyB000000000002');
  assert.ok(result.elapsed < 5000, `elapsed ${result.elapsed}ms`);
  assert.notEqual(result.newPid, result.oldPid);
});

test('write-failed registration is retried by the permanent tick and then switches', async () => {
  const result = await runScenario('discover-and-retry');
  assert.equal(result.stateWhileBroken.state, null);
  assert.equal(result.registeredCount, 1);
  assert.equal(result.completed, true);
  assert.equal(result.health.runtimeBuildKey, 'keyB000000000002');
  assert.equal(result.state.pending, null);
  assert.equal(result.state.active.buildKey, 'keyB000000000002');
});

test('B1: old shell spawning a newer layout reports the layout buildId everywhere', async () => {
  const result = await runScenario('b1-buildid');
  assert.equal(result.mode, 'spawned');
  assert.equal(result.health.buildId, 'desktop@0.2.3');
  assert.equal(result.health.runtimeBuildKey, 'keyB000000000002');
  assert.equal(result.instance.buildId, 'desktop@0.2.3');
  assert.equal(result.instance.runtimeBuildKey, 'keyB000000000002');
  assert.equal(result.marker.buildId, 'desktop@0.2.3');
  assert.equal(result.attach.serverBuildId, 'desktop@0.2.3');
  assert.equal(result.snapshot.buildId, 'desktop@0.2.3');
});

test('pre-slice4 old server accepting switch via API api-marker is adopted and switched', async () => {
  const result = await runScenario('legacy-switch-compat');
  assert.equal(result.oldHealth.runtimeBuildKey, undefined);
  assert.equal(result.oldInstance.runtimeBuildKey, undefined);
  assert.equal(result.afterObserve.pending.target.buildKey, 'keyB000000000002');
  assert.equal(result.afterObserve.pending.status, 'pending');
  assert.equal(result.notifiedBefore, false);
  assert.equal(result.notifiedAfter, true);
  assert.equal(result.oldDead, true);
  assert.notEqual(result.newPid, result.oldPid);
  assert.equal(result.newHealth.runtimeBuildKey, 'keyB000000000002');
  assert.equal(result.newHealth.buildId, 'desktop@0.2.3');
  assert.equal(result.instance.runtimeBuildKey, 'keyB000000000002');
  assert.equal(result.state.pending, null);
  assert.equal(result.state.active.buildKey, 'keyB000000000002');
  assert.equal(result.started, true);
  assert.equal(result.completed, true);
  assert.deepEqual(result.failed, []);
});

test('user stop racing an auto switch (503 draining) keeps pending and starts no new runtime', async () => {
  const result = await runScenario('user-stop-race');
  assert.equal(result.oldDead, true);
  assert.equal(result.raceResult?.draining, true);
  assert.equal(result.raceResult?.method, 'api');
  assert.equal(result.marker?.reason, 'api');
  assert.equal(result.state.pending?.target?.buildKey, 'keyB000000000002');
  assert.equal(result.state.pending?.status, 'pending');
  assert.equal(result.state.pending?.attempts, 0);
  assert.equal(result.health, null, 'no new server was started after the external stop');
  assert.equal(result.snapshot.pid, null);
  assert.equal(result.completed, false);
  assert.ok(result.deferred.some((entry: any) => entry?.reason === 'user_stopped'));
});

test('new server api marker from an explicit user stop is not adopted as a switch', async () => {
  const result = await runScenario('new-server-api-marker-race');
  assert.equal(result.oldDead, true);
  assert.equal(result.marker?.reason, 'api');
  assert.equal(result.state.pending?.target?.buildKey, 'keyB000000000002');
  assert.equal(result.state.pending?.attempts, 0);
  assert.equal(result.health, null, 'pending must not trigger a new runtime after user stop');
  assert.equal(result.snapshot.pid, null);
  assert.equal(result.completed, false);
  assert.ok(result.deferred.some((entry: any) => entry?.reason === 'user_stopped'));
});

test('explicit manual downgrade switches a newer active runtime back to this shell', async () => {
  const result = await runScenario('manual-downgrade');
  assert.equal(result.statusBefore.pending, null);
  assert.equal(result.statusBefore.activeNewer, true);
  assert.equal(result.immediate, null, 'downgrade requires the explicit downgrade flag');
  assert.equal(result.planKind, 'downgrade');
  assert.equal(result.planTarget, 'keyA000000000001');
  assert.equal(result.needsConfirm, false);
  assert.equal(result.switched, true);
  assert.equal(result.bDead, true);
  assert.equal(result.health.runtimeBuildKey, 'keyA000000000001');
  assert.equal(result.health.buildId, 'desktop@0.2.2');
  assert.equal(result.snapshot.pid !== result.bPid, true);
  assert.equal(result.state.pending, null);
  assert.equal(result.state.active.buildKey, 'keyA000000000001');
  assert.equal(result.statusAfter.activeNewer, false);
  assert.equal(result.startedManual, true);
  assert.equal(result.completed, true);
  assert.equal(result.upgraded.manual, true);
  assert.equal(result.upgraded.targetBuildKey, 'keyA000000000001');
});

test('manual busy switch cancelled from the dialog changes nothing', async () => {
  const result = await runScenario('manual-busy-cancel');
  assert.equal(result.ui.action, 'cancel');
  assert.equal(result.ui.switched, false);
  assert.equal(result.ui.described.confirm.busy, true);
  assert.equal(result.ui.described.confirm.needsConfirm, true);
  assert.equal(result.ui.described.confirm.counts.activeRuns, 1);
  assert.equal(result.ui.described.confirm.counts.activeTerminals, 0);
  assert.equal(result.ui.described.spec.defaultId, 0);
  assert.equal(result.ui.described.spec.cancelId, 0);
  assert.equal(result.ui.described.spec.confirmIndex, 1);
  assert.deepEqual(result.ui.described.spec.buttons, ['Cancel', 'Interrupt and Switch']);
  assert.ok(result.ui.described.spec.detail.includes('1 session, 0 background tasks, and 0 terminals are running'));
  assert.equal(result.before.state, result.afterCancel.state);
  assert.equal(result.afterCancel.state.includes('keyB000000000002'), true);
  assert.equal(result.before.lock, false);
  assert.equal(result.afterCancel.lock, false);
  assert.equal(result.afterCancel.pid, result.before.pid);
  assert.equal(result.afterCancel.health.activeRuns, 1);
  assert.deepEqual(result.afterCancel.markers, result.before.markers);
  assert.equal(result.afterCancel.transcript, result.before.transcript);
  assert.equal(result.afterCancel.marker, null);
  assert.equal(result.cancelledLog, true);
  assert.equal(result.started, false);
  assert.equal(result.completed, false);
  assert.deepEqual(result.stopRequested, []);
});

test('manual busy switch confirmed interrupts the run with confirm:true intent switch', async () => {
  const result = await runScenario('manual-busy-confirm');
  assert.equal(result.ui.action, 'confirm');
  assert.equal(result.ui.switched, true);
  assert.equal(result.ui.described.confirm.busy, true);
  assert.equal(result.ui.described.confirm.counts.activeRuns, 1);
  assert.equal(result.ui.described.spec.defaultId, 0);
  assert.equal(result.ui.described.spec.cancelId, 0);
  assert.equal(result.ui.described.spec.confirmIndex, 1);
  assert.equal(result.oldDead, true);
  assert.notEqual(result.newPid, result.oldPid);
  assert.equal(result.health.runtimeBuildKey, 'keyB000000000002');
  assert.equal(result.health.buildId, 'desktop@0.2.3');
  assert.equal(result.state.pending, null);
  assert.equal(result.state.active.buildKey, 'keyB000000000002');
  assert.equal(result.health.activeRuns, 0);
  assert.equal(result.sessionStatus, 200);
  assert.equal(result.sessionHasReply, true);
  assert.equal(result.transcriptHasReply, true);
  assert.equal(result.startedManual, true);
  assert.equal(result.completedManual, true);
  assert.deepEqual(result.failed, []);
  assert.ok(
    result.stopRequestedServer.some((entry: any) => entry?.confirmed === true && entry?.intent === 'switch'),
    JSON.stringify(result.stopRequestedServer),
  );
  assert.ok(
    result.stopRequestedDesktop.some((entry: any) => entry?.confirmed === true && entry?.intent === 'switch'),
    JSON.stringify(result.stopRequestedDesktop),
  );
});

test('manual idle switch skips the dialog and switches directly', async () => {
  const result = await runScenario('manual-idle-direct');
  assert.equal(result.ui.action, 'direct');
  assert.equal(result.ui.switched, true);
  assert.equal(result.ui.described.confirm.needsConfirm, false);
  assert.equal(result.ui.described.confirm.busy, false);
  assert.equal(result.ui.described.spec.defaultId, 0);
  assert.equal(result.ui.described.spec.cancelId, 0);
  assert.equal(result.oldDead, true);
  assert.notEqual(result.newPid, result.oldPid);
  assert.equal(result.health.runtimeBuildKey, 'keyB000000000002');
  assert.equal(result.state.pending, null);
  assert.equal(result.state.active.buildKey, 'keyB000000000002');
  assert.equal(result.startedManual, true);
  assert.equal(result.completedManual, true);
  assert.ok(result.stopRequestedServer.some((entry: any) => entry?.confirmed === false && entry?.intent === 'switch'));
});

test('manual switch without rollback available still confirms with the no-rollback line', async () => {
  const result = await runScenario('manual-rollback-risk');
  assert.equal(result.ui.action, 'confirm');
  assert.equal(result.ui.switched, true);
  assert.equal(result.ui.described.confirm.rollbackUnavailable, true);
  assert.equal(result.ui.described.confirm.needsConfirm, true);
  assert.equal(result.ui.described.confirm.legacyServer, false);
  assert.ok(result.ui.described.spec.detail.includes('cannot be restored automatically'));
  assert.equal(result.oldDead, true);
  assert.equal(result.health.runtimeBuildKey, 'keyB000000000002');
  assert.equal(result.state.pending, null);
  assert.equal(result.completedManual, true);
});

test('manual switch from a legacy server warns and uses the signal fallback', async () => {
  const result = await runScenario('manual-legacy-signal');
  assert.equal(result.ui.action, 'confirm');
  assert.equal(result.ui.switched, true);
  assert.equal(result.ui.described.confirm.legacyServer, true);
  assert.equal(result.ui.described.confirm.terminalsUnknown, true);
  assert.equal(result.ui.described.confirm.needsConfirm, true);
  assert.equal(result.ui.described.spec.defaultId, 0);
  assert.equal(result.ui.described.spec.cancelId, 0);
  assert.ok(result.ui.described.spec.detail.includes('does not support graceful drain checks'));
  assert.ok(result.ui.described.spec.detail.includes('does not report terminals'));
  assert.equal(result.oldHealth.activeTerminals, undefined);
  assert.equal(result.oldHealth.runtimeBuildKey, undefined);
  assert.ok(
    result.stopResult.some(
      (entry: any) => entry?.ok === true && (entry?.method === 'signal' || entry?.method === 'sigkill'),
    ),
    JSON.stringify(result.stopResult),
  );
  assert.ok(result.serverStopRequested.some((entry: any) => entry?.reason === 'SIGTERM'));
  assert.equal(result.oldDead, true);
  assert.equal(result.health.runtimeBuildKey, 'keyB000000000002');
  assert.equal(result.state.pending, null);
  assert.equal(result.completedManual, true);
  assert.deepEqual(result.failed, []);
});

test('explicit manual downgrade confirms busy work and switches back to this shell', async () => {
  const result = await runScenario('manual-downgrade-confirm');
  assert.equal(result.statusBefore.activeNewer, true);
  assert.equal(result.statusBefore.pending, null);
  assert.deepEqual(
    result.tray.map((item: any) => item.kind),
    ['downgrade', 'stop'],
  );
  assert.equal(result.ui.action, 'confirm');
  assert.equal(result.ui.switched, true);
  assert.equal(result.ui.described.kind, 'downgrade');
  assert.equal(result.ui.described.confirm.busy, true);
  assert.equal(result.ui.described.confirm.counts.activeRuns, 1);
  assert.equal(result.ui.described.spec.defaultId, 0);
  assert.equal(result.ui.described.spec.cancelId, 0);
  assert.deepEqual(result.ui.described.spec.buttons, ['Cancel', 'Downgrade to This Version']);
  assert.equal(result.bDead, true);
  assert.equal(result.health.runtimeBuildKey, 'keyA000000000001');
  assert.equal(result.health.buildId, 'desktop@0.2.2');
  assert.equal(result.state.pending, null);
  assert.equal(result.state.active.buildKey, 'keyA000000000001');
  assert.equal(result.statusAfter.activeNewer, false);
  assert.equal(result.health.activeRuns, 0);
  assert.equal(result.sessionStatus, 200);
  assert.equal(result.sessionHasReply, true);
  assert.equal(result.transcriptHasReply, true);
  assert.ok(result.stopRequestedServer.some((entry: any) => entry?.confirmed === true && entry?.intent === 'switch'));
  assert.equal(result.startedManual, true);
  assert.equal(result.completedManual, true);
});
