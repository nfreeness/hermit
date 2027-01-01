import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as desktopAttachPolicy from '../../desktop/electron/attachPolicy.ts';
import * as desktopLocaleCore from '../../desktop/electron/localeCore.ts';
import * as desktopLocalServer from '../../desktop/electron/localServer.ts';
import * as desktopLog from '../../desktop/electron/log.ts';
import * as desktopLogLevel from '../../desktop/electron/logLevel.ts';
import * as desktopRestartPolicy from '../../desktop/electron/restartPolicy.ts';
import * as desktopRuntime from '../../desktop/electron/runtime.ts';
import * as desktopServerUpgrade from '../../desktop/electron/serverUpgrade.ts';
import * as desktopStopMarker from '../../desktop/electron/stopMarker.ts';
import * as desktopUpdatePolicy from '../../desktop/electron/updatePolicy.ts';
import * as desktopUpgradePolicy from '../../desktop/electron/upgradePolicy.ts';
import * as desktopUpgradeState from '../../desktop/electron/upgradeState.ts';
import * as scriptManifest from '../../desktop/scripts/stage-manifest.mjs';
import * as runtimeAttachPolicy from '../../packages/runtime/src/attachPolicy.ts';
import * as runtimeLocaleCore from '../../packages/runtime/src/localeCore.ts';
import * as runtimeLocalServer from '../../packages/runtime/src/localServer.ts';
import * as runtimeLog from '../../packages/runtime/src/log.ts';
import * as runtimeLogLevel from '../../packages/runtime/src/logLevel.ts';
import * as runtimeManifest from '../../packages/runtime/src/manifest.ts';
import * as runtimeRestartPolicy from '../../packages/runtime/src/restartPolicy.ts';
import * as runtimeRuntime from '../../packages/runtime/src/runtime.ts';
import * as runtimeServerUpgrade from '../../packages/runtime/src/serverUpgrade.ts';
import * as runtimeStopMarker from '../../packages/runtime/src/stopMarker.ts';
import * as runtimeUpdatePolicy from '../../packages/runtime/src/updatePolicy.ts';
import * as runtimeUpgradePolicy from '../../packages/runtime/src/upgradePolicy.ts';
import * as runtimeUpgradeState from '../../packages/runtime/src/upgradeState.ts';
import { parseRuntimeMarker, resolveServerRuntimeIdentity } from '../../server/src/state/runtime-marker.ts';

function tempDir(name: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `hermit-runtime-manifest-${name}-`));
}

function writeFile(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function makeStage(root: string): void {
  writeFile(path.join(root, 'server/src/index.ts'), 'console.log("server");\n');
  writeFile(path.join(root, 'server/package.json'), '{"name":"@hermit/server"}\n');
  writeFile(path.join(root, 'server/node_modules/dep/index.js'), 'export const dep = 1;\n');
  symlinkSync('dep/index.js', path.join(root, 'server/node_modules/linked.js'));
  writeFile(path.join(root, 'web/dist/index.html'), '<!doctype html><title>Hermit</title>');
}

test('stage manifest / fallback hashes are identical across script, runtime and desktop re-export', () => {
  const dir = tempDir('parity');
  try {
    const stageRoot = path.join(dir, 'stage');
    makeStage(stageRoot);
    const fromScript = scriptManifest.stageManifest({ stageRoot, targetPlatform: 'darwin', targetArch: 'arm64' });
    const fromRuntime = runtimeManifest.stageManifest({ stageRoot, targetPlatform: 'darwin', targetArch: 'arm64' });
    assert.deepEqual(fromScript, fromRuntime);
    assert.equal(scriptManifest.stageManifest, runtimeManifest.stageManifest);
    assert.equal(scriptManifest.normalizedLinkTarget, runtimeManifest.normalizedLinkTarget);
    assert.equal(desktopRuntime.resolveStageManifest, runtimeManifest.resolveStageManifest);

    // With the manifest written, both resolves simply read it back.
    writeFile(
      path.join(stageRoot, runtimeManifest.STAGE_MANIFEST_FILE),
      `${JSON.stringify({ ...fromRuntime, builtAt: '2026-12-20T00:00:00.000Z' })}\n`,
    );
    const fromRuntimeResolve = runtimeManifest.resolveStageManifest(stageRoot, 'darwin', 'arm64');
    const fromDesktopResolve = desktopRuntime.resolveStageManifest(stageRoot, 'darwin', 'arm64');
    assert.deepEqual(fromDesktopResolve, fromRuntimeResolve);
    assert.equal(fromDesktopResolve.buildKey, fromRuntime.buildKey);
    assert.equal(fromDesktopResolve.depsKey, fromRuntime.depsKey);
    assert.equal(fromDesktopResolve.builtAt, '2026-12-20T00:00:00.000Z');

    // Without a manifest the historical fallback hash is used by both.
    const fallbackRoot = path.join(dir, 'fallback-stage');
    makeStage(fallbackRoot);
    assert.deepEqual(
      runtimeManifest.resolveStageManifest(fallbackRoot, 'darwin', 'arm64'),
      desktopRuntime.resolveStageManifest(fallbackRoot, 'darwin', 'arm64'),
    );
    assert.match(runtimeManifest.resolveStageManifest(fallbackRoot, 'darwin', 'arm64').buildKey, /^[A-Za-z0-9_-]{24}$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop wrappers and @hermit/runtime expose the same implementations', () => {
  const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['attachPolicy', desktopAttachPolicy, runtimeAttachPolicy],
    ['stopMarker', desktopStopMarker, runtimeStopMarker],
    ['restartPolicy', desktopRestartPolicy, runtimeRestartPolicy],
    ['upgradePolicy', desktopUpgradePolicy, runtimeUpgradePolicy],
    ['upgradeState', desktopUpgradeState, runtimeUpgradeState],
    ['serverUpgrade', desktopServerUpgrade, runtimeServerUpgrade],
    ['localeCore', desktopLocaleCore, runtimeLocaleCore],
    ['updatePolicy', desktopUpdatePolicy, runtimeUpdatePolicy],
    ['logLevel', desktopLogLevel, runtimeLogLevel],
    ['runtime', desktopRuntime, runtimeRuntime],
  ];
  for (const [name, desktop, runtime] of pairs) {
    for (const key of Object.keys(runtime)) {
      if (key === 'default') continue;
      assert.equal(desktop[key], runtime[key], `${name}.${key} must be the same binding`);
    }
  }
  // The desktop log wrapper keeps its historical export surface and re-exports
  // the shared implementations; the factory/binding hooks stay runtime-only.
  for (const key of Object.keys(desktopLog)) {
    assert.equal(desktopLog[key as keyof typeof desktopLog], runtimeLog[key as keyof typeof runtimeLog]);
  }
  assert.equal('bindDesktopLogPaths' in desktopLog, false);
  assert.equal('createDesktopLog' in desktopLog, false);
  assert.ok(desktopLocalServer.LocalServer.prototype instanceof runtimeLocalServer.LocalServer);
  assert.equal(typeof desktopLocalServer.isHermitServer, 'function');
});

test('marker written by ensureRuntime is read identically by runtime manifest and server identity', () => {
  const dir = tempDir('marker-parity');
  try {
    const stageRoot = path.join(dir, 'stage');
    makeStage(stageRoot);
    writeFile(
      path.join(stageRoot, runtimeManifest.STAGE_MANIFEST_FILE),
      `${JSON.stringify({ ...runtimeManifest.stageManifest({ stageRoot, targetPlatform: 'darwin', targetArch: 'arm64' }) })}\n`,
    );
    const home = path.join(dir, 'home');
    const layout = desktopRuntime.ensureRuntime({
      stageRoot,
      home,
      buildId: 'desktop@1.2.3',
      platform: 'darwin',
      arch: 'arm64',
    });
    const markerText = JSON.parse(
      readFileSync(path.join(layout.buildDir, runtimeManifest.RUNTIME_MARKER_FILE), 'utf8'),
    );
    const runtimeMarker = runtimeManifest.readRuntimeMarker(layout.buildDir);
    const serverMarker = parseRuntimeMarker(markerText);
    assert.ok(runtimeMarker && runtimeManifest.isLegacyRuntimeMarker(runtimeMarker));
    assert.ok(serverMarker);
    assert.equal(runtimeMarker.buildKey, serverMarker.buildKey);
    assert.equal(runtimeMarker.buildId, serverMarker.buildId);
    assert.equal(runtimeMarker.platform, serverMarker.platform);
    assert.equal(runtimeMarker.arch, serverMarker.arch);
    assert.equal(runtimeMarker.builtAt, serverMarker.builtAt);

    const server = resolveServerRuntimeIdentity({ entryPath: layout.entry, env: {} });
    assert.equal(server.runtimeBuildKey, runtimeMarker.buildKey);
    assert.equal(server.buildId, runtimeMarker.buildId);
    assert.equal(server.runtimePlatform, runtimeMarker.platform);
    assert.equal(server.runtimeArch, runtimeMarker.arch);
    assert.equal(server.runtimeBuiltAt, runtimeMarker.builtAt);
    assert.equal(server.runtimeLauncher, 'electron');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readRuntimeMarker validates additive fields and layoutFromRuntimeDir carries launcher', () => {
  const dir = tempDir('fields');
  try {
    const home = path.join(dir, 'home');
    const buildDir = path.join(home, 'runtime', 'runtime-node-1234');
    makeStage(buildDir);
    const base = {
      format: 1,
      buildKey: 'nodebuildkey01',
      depsKey: 'nodedeps0key01',
      buildId: 'desktop@1.2.3',
      platform: 'darwin',
      arch: 'arm64',
      builtAt: '2026-12-20T00:00:00.000Z',
    };
    const markerPath = path.join(buildDir, runtimeManifest.RUNTIME_MARKER_FILE);
    writeFile(markerPath, JSON.stringify({ ...base, token: 'unknown-ignored' }));
    assert.deepEqual(runtimeManifest.readRuntimeMarker(buildDir), base);
    const oldLayout = runtimeRuntime.layoutFromRuntimeDir(home, 'runtime/runtime-node-1234');
    assert.ok(oldLayout);
    assert.equal(oldLayout.launcher, 'electron');

    const nodeVersion = '26.13.0';
    const nodeKey = `node-${nodeVersion}-darwin-arm64`;
    const nodeDir = path.join(home, 'runtime', 'node', nodeKey);
    mkdirSync(path.join(nodeDir, 'bin'), { recursive: true });
    writeFileSync(path.join(nodeDir, 'bin', 'node'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]));
    chmodSync(path.join(nodeDir, 'bin', 'node'), 0o755);
    writeFileSync(
      path.join(nodeDir, '.hermit-node.json'),
      JSON.stringify({ format: 1, nodeKey, nodeVersion, platform: 'darwin', arch: 'arm64' }),
    );
    const full = {
      ...base,
      launcher: 'node',
      nodeKey,
      nodeVersion,
    };
    writeFile(markerPath, JSON.stringify(full));
    assert.deepEqual(runtimeManifest.readRuntimeMarker(buildDir), full);
    const nodeLayout = runtimeRuntime.layoutFromRuntimeDir(home, 'runtime/runtime-node-1234');
    assert.equal(nodeLayout?.launcher, 'node');
    assert.equal(nodeLayout?.buildId, 'desktop@1.2.3');
    assert.equal(nodeLayout?.platform, 'darwin');
    assert.equal(nodeLayout?.arch, 'arm64');
    assert.equal(nodeLayout?.nodeKey, nodeKey);
    assert.equal(nodeLayout?.nodeVersion, nodeVersion);

    const parsed = parseRuntimeMarker(full);
    const { depsKey: _depsKey, ...serverExpected } = full;
    assert.deepEqual(parsed, serverExpected);
    assert.equal(parseRuntimeMarker({ ...full, launcher: 'bun' }), null);
    assert.equal(parseRuntimeMarker({ ...full, buildId: '' }), null);
    assert.equal(parseRuntimeMarker({ ...full, platform: 42 }), null);
    assert.equal(parseRuntimeMarker({ ...full, nodeKey: '' }), null);
    assert.equal(parseRuntimeMarker({ ...full, nodeVersion: [] }), null);
    // Node fields belong to a node launcher only; a malformed marker is rejected.
    assert.deepEqual(runtimeManifest.readRuntimeMarker(buildDir), full);
    writeFile(markerPath, JSON.stringify({ ...full, launcher: 'electron' }));
    assert.equal(runtimeManifest.readRuntimeMarker(buildDir), null);
    writeFile(markerPath, JSON.stringify(full));

    const resolved = resolveServerRuntimeIdentity({
      entryPath: path.join(buildDir, 'server/src/index.ts'),
      env: { HERMIT_BUILD_ID: 'env-build', HERMIT_RUNTIME_BUILD_KEY: 'envkey-12345678' },
    });
    assert.deepEqual(resolved, {
      runtimeBuildKey: 'nodebuildkey01',
      runtimeBuiltAt: '2026-12-20T00:00:00.000Z',
      buildId: 'desktop@1.2.3',
      runtimePlatform: 'darwin',
      runtimeArch: 'arm64',
      runtimeLauncher: 'node',
      runtimeNodeKey: nodeKey,
      runtimeNodeVersion: nodeVersion,
    });

    // Invalid optional field rejects the whole marker; both readers agree.
    writeFile(markerPath, JSON.stringify({ ...base, launcher: 'bun' }));
    assert.equal(runtimeManifest.readRuntimeMarker(buildDir), null);
    assert.equal(parseRuntimeMarker(JSON.parse(readFileSync(markerPath, 'utf8'))), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
