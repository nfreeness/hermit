import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { descriptorFromLayout, type RuntimeLayout } from '../../packages/runtime/src/runtime.ts';
import { ServerUpgradeCoordinator, type UpgradeLocalServer } from '../../packages/runtime/src/serverUpgrade.ts';
import { writeUpgradeState } from '../../packages/runtime/src/upgradeState.ts';

function makeLayout(home: string): RuntimeLayout {
  const buildKey = 'k2buildkey000001';
  const buildDir = path.join(home, 'runtime', `desktop@0.2.3-darwin-arm64-${buildKey}`);
  return {
    root: path.join(home, 'runtime', 'node', 'node-current'),
    buildDir,
    serverDir: path.join(buildDir, 'server'),
    webDir: path.join(buildDir, 'web'),
    entry: path.join(buildDir, 'server', 'src', 'index.ts'),
    buildKey,
    depsKey: 'deps111111111111',
    buildId: 'desktop@0.2.3',
    builtAt: '2026-12-20T02:00:00.000Z',
    platform: 'darwin',
    arch: 'arm64',
    launcher: 'node',
    runtimeDir: `runtime/desktop@0.2.3-darwin-arm64-${buildKey}`,
  };
}

test('coordinator retries a failed eligibility health check on the short retry delay instead of the poll interval', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'hermit-upgrade-coordinator-'));
  try {
    const layout = makeLayout(home);
    let healthCalls = 0;
    const localServer: UpgradeLocalServer = {
      mode: 'adopted',
      identitySnapshot: () => ({
        mode: 'adopted',
        pid: 4242,
        port: 8787,
        buildId: layout.buildId,
        startedAt: new Date().toISOString(),
      }),
      health: async () => {
        healthCalls += 1;
        return null;
      },
      capabilities: async () => new Set(['server_stop']),
      stop: async () => ({ ok: true, stopped: true, waitedMs: 0 }),
      startWithLayout: async () => 'spawned',
    };
    writeUpgradeState(home, {
      version: 1,
      active: null,
      pending: {
        target: descriptorFromLayout(layout, home),
        status: 'pending',
        attempts: 0,
        nextEligibleAt: new Date(Date.now() + 80).toISOString(),
        registeredAt: new Date().toISOString(),
        registeredBy: { appVersion: '0.2.3', pid: 123 },
        notified: false,
      },
    });
    const coordinator = new ServerUpgradeCoordinator({
      home,
      localServer,
      getOwnRuntime: async () => layout,
      buildId: 'desktop@0.2.3',
      appVersion: '0.2.3',
      enabled: true,
      pollIntervalMs: 10_000,
      pollJitterMs: 0,
      random: () => 0,
      healthRetryBaseMs: 60,
      healthRetryMaxMs: 60,
      log: () => {},
    });
    try {
      coordinator.start();
      const deadline = Date.now() + 2_000;
      while (healthCalls < 3 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(healthCalls >= 3, `expected short health retries, got ${healthCalls} calls`);
    } finally {
      coordinator.dispose();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
