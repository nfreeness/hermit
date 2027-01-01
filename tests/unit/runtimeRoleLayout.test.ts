import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEPS_MARKER_FILE,
  NODE_MARKER_FILE,
  RELEASE_MARKER_FILE,
  RUNTIME_MARKER_FILE,
  STAGE_MANIFEST_FILE,
  apiDirName,
  createReleaseManifest,
  nodeKeyFor,
  parseReleaseManifest,
  parseRoleMarker,
  readNodeMarker,
  readRuntimeMarker,
  readStageManifest,
  releaseDirName,
  releaseManifestsEqual,
  runnerDirName,
  stageManifest,
  webDirName,
  type RoleBuildKeys,
  type StageManifest,
} from '../../packages/runtime/src/manifest.ts';
import {
  ensureRuntime,
  ensureRuntimeAsync,
  layoutFromDescriptor,
  layoutFromRuntimeDir,
  layoutIsComplete,
  layoutCompatible,
  parseRoleRuntimeDir,
  parseRuntimeDir,
  roleDescriptorFromLayout,
  roleLayoutFromDescriptor,
  roleLayoutFromDir,
  roleLayoutIsComplete,
  type ResolvedRoleLayout,
} from '../../packages/runtime/src/runtime.ts';
import {
  parseRuntimeDescriptor,
  readUpgradeState,
  writeUpgradeState,
  type UpgradeStateV1,
} from '../../packages/runtime/src/upgradeState.ts';
import { defaultCliIO, type CliIO } from '../../server/src/cli/context.ts';
import { loadInstalledLayout, resolveArchiveSource } from '../../server/src/cli/runtimeState.ts';
import { runCli } from '../../server/src/cli/run.ts';
import { writeStageSums } from './fixtures/hermitCliFixture.ts';

const PLATFORM = 'darwin';
const ARCH = 'arm64';
const VERSION = '0.2.4';
const NODE_VERSION = '26.13.0';
const BUILT_AT = '2026-12-20T00:00:00.000Z';

function machO(arch: string): Buffer {
  const buffer = Buffer.alloc(32);
  buffer.writeUInt32LE(0xfeedfacf, 0);
  buffer.writeUInt32LE(arch === 'x64' ? 0x01000007 : 0x0100000c, 4);
  return buffer;
}

function elf(arch: string): Buffer {
  const buffer = Buffer.alloc(64);
  buffer.write('\x7fELF', 0, 'latin1');
  buffer[4] = 2;
  buffer[5] = 1;
  buffer.writeUInt16LE(arch === 'x64' ? 62 : 183, 18);
  return buffer;
}

function pe(arch: string): Buffer {
  const buffer = Buffer.alloc(0x100);
  buffer.write('MZ', 0, 'latin1');
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.write('PE\0\0', 0x80, 'latin1');
  buffer.writeUInt16LE(arch === 'x64' ? 0x8664 : 0xaa64, 0x84);
  return buffer;
}

function binaryFor(platform: string, arch: string): Buffer {
  if (platform === 'darwin') return machO(arch);
  if (platform === 'linux') return elf(arch);
  return pe(arch);
}

function writeFile(file: string, content: string | Buffer, mode?: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (mode !== undefined) chmodSync(file, mode);
}

function tempDir(name: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `hermit-role-layout-${name}-`));
}

interface StageOptions {
  platform?: string;
  arch?: string;
  version?: string;
  builtAt?: string;
  runner?: boolean;
  webHtml?: string;
  apiSource?: string;
  roleLayout?: boolean;
  writeRelease?: boolean;
  writeManifest?: boolean;
}

function makeStage(root: string, options: StageOptions = {}): StageManifest {
  const platform = options.platform ?? PLATFORM;
  const arch = options.arch ?? ARCH;
  const version = options.version ?? VERSION;
  const builtAt = options.builtAt ?? BUILT_AT;
  writeFile(path.join(root, 'server/src/index.ts'), 'console.log("supervisor");\n');
  writeFile(path.join(root, 'server/src/server-boot.ts'), 'export const boot = 1;\n');
  writeFile(path.join(root, 'server/src/roles/api-main.ts'), options.apiSource ?? 'export const api = 1;\n');
  if (options.runner) {
    writeFile(path.join(root, 'server/src/roles/runner-main.ts'), 'export const runner = 1;\n');
  }
  writeFile(path.join(root, 'server/src/supervisor/main.ts'), 'export const supervisor = 1;\n');
  writeFile(path.join(root, 'server/package.json'), '{"name":"@hermit/server"}\n');
  writeFile(path.join(root, 'server/node_modules/dep/index.js'), 'export const dep = 1;\n');
  writeFile(path.join(root, 'web/dist/index.html'), options.webHtml ?? '<!doctype html><title>Hermit</title>\n');
  writeFile(path.join(root, 'node/bin/node'), binaryFor(platform, arch), 0o755);
  writeFile(
    path.join(root, 'node', NODE_MARKER_FILE),
    `${JSON.stringify({
      format: 1,
      nodeKey: nodeKeyFor(NODE_VERSION, platform, arch),
      nodeVersion: NODE_VERSION,
      platform,
      arch,
    })}\n`,
  );
  const manifest = stageManifest({
    stageRoot: root,
    targetPlatform: platform,
    targetArch: arch,
    builtAt,
    version,
    roleLayout: options.roleLayout !== false,
  });
  if (options.writeManifest !== false) {
    writeFile(path.join(root, STAGE_MANIFEST_FILE), `${JSON.stringify(manifest)}\n`);
  }
  if (options.roleLayout !== false && options.writeRelease !== false && manifest.roleKeys && builtAt) {
    const release = createReleaseManifest({
      buildId: `desktop@${version}`,
      appVersion: version,
      builtAt,
      platform,
      arch,
      roleKeys: manifest.roleKeys,
      depsKey: manifest.depsKey,
      nodeKey: manifest.nodeKey as string,
      runnerPresent: options.runner === true,
    });
    assert.ok(release);
    writeFile(path.join(root, RELEASE_MARKER_FILE), `${JSON.stringify(release)}\n`, 0o600);
  }
  return manifest;
}

function readJson<T = Record<string, unknown>>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

function treeEntries(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, relative: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const rel = relative ? `${relative}/${name}` : name;
      const full = path.join(dir, name);
      const stats = lstatSync(full);
      out.push(rel);
      if (stats.isDirectory() && !stats.isSymbolicLink()) walk(full, rel);
    }
  };
  if (existsSync(root)) walk(root, '');
  return out;
}

function noTempDirs(root: string): string[] {
  return treeEntries(root).filter((entry) => entry.split('/').some((segment) => segment.startsWith('.tmp-')));
}

function expectedRelease(
  manifest: StageManifest,
  options: { version?: string; runner?: boolean; platform?: string; arch?: string } = {},
) {
  const version = options.version ?? VERSION;
  const release = createReleaseManifest({
    buildId: `desktop@${version}`,
    appVersion: version,
    builtAt: manifest.builtAt as string,
    platform: options.platform ?? PLATFORM,
    arch: options.arch ?? ARCH,
    roleKeys: manifest.roleKeys as RoleBuildKeys,
    depsKey: manifest.depsKey,
    nodeKey: manifest.nodeKey as string,
    runnerPresent: options.runner === true,
  });
  assert.ok(release);
  return release;
}

function readReleaseAt(dir: string) {
  return parseReleaseManifest(JSON.parse(readFileSync(path.join(dir, RELEASE_MARKER_FILE), 'utf8')));
}

function withTemp(name: string, fn: (dir: string) => Promise<void> | void): Promise<void> | void {
  const dir = tempDir(name);
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('directory name helpers and parseRoleRuntimeDir enforce documented segments', () => {
  const buildId = 'desktop@0.2.4';
  const apiKey = 'apiBuildKey000000000001';
  const webKey = 'webBuildKey000000000001';
  const runnerKey = 'runnerBuildKey000000001';
  const releaseKeyOld = 'releaseBuildKey0000001';
  const releaseKeyNew = 'releaseBuildKey0000002';

  const anchor = releaseDirName(buildId, PLATFORM, ARCH, releaseKeyOld);
  assert.equal(anchor, `desktop@0.2.4-${PLATFORM}-${ARCH}-${releaseKeyOld}`);
  assert.equal(anchor.split('-').length, 4);
  const api = apiDirName(buildId, PLATFORM, ARCH, apiKey, releaseKeyOld);
  assert.equal(api, `desktop@0.2.4-${PLATFORM}-${ARCH}-${apiKey}-${releaseKeyOld}`);
  assert.equal(api.split('-').length, 5);
  assert.equal(webDirName(webKey), webKey);
  const runner = runnerDirName(buildId, PLATFORM, ARCH, runnerKey);
  assert.equal(runner, `desktop@0.2.4-${PLATFORM}-${ARCH}-${runnerKey}`);

  // A4: web-only change flips releaseBuildKey and thus apiDir with the same buildId/apiBuildKey.
  assert.notEqual(
    apiDirName(buildId, PLATFORM, ARCH, apiKey, releaseKeyNew),
    apiDirName(buildId, PLATFORM, ARCH, apiKey, releaseKeyOld),
  );
  // webDir only depends on webBuildKey; runner dir has no release discriminator.
  assert.equal(webDirName(webKey), webKey);
  assert.equal(runnerDirName(buildId, PLATFORM, ARCH, runnerKey), runner);

  assert.deepEqual(parseRoleRuntimeDir(`api/${api}`), { role: 'api', name: api, runtimeDir: `api/${api}` });
  assert.deepEqual(parseRoleRuntimeDir(`web/${webKey}`), { role: 'web', name: webKey, runtimeDir: `web/${webKey}` });
  assert.deepEqual(parseRoleRuntimeDir(`runner/${runner}`), {
    role: 'runner',
    name: runner,
    runtimeDir: `runner/${runner}`,
  });

  for (const bad of [
    undefined,
    null,
    123,
    '',
    'api/',
    'api/..',
    'api/.',
    'api/../x',
    'api/a/b',
    'api\\x',
    'api/\0x',
    '/api/x',
    'runtime/api/x',
    'roles/deps/x',
    'other/x',
    'web/a b',
  ]) {
    assert.equal(parseRoleRuntimeDir(bad), null, `parseRoleRuntimeDir(${String(bad)})`);
  }
  // Legacy single-segment runtime dir parser stays anchor-only.
  assert.equal(parseRuntimeDir(`runtime/${anchor}`), anchor);
  assert.equal(parseRuntimeDir(`runtime/api/${api}`), null);
  assert.equal(parseRuntimeDir(`runtime/web/${webKey}`), null);
  assert.equal(parseRuntimeDir(`runtime/roles/deps/x`), null);
});

test('F4a install publishes anchor, api/web roles, roles namespace and release manifest', () => {
  return withTemp('install', (dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    const manifest = makeStage(stageRoot, { roleLayout: true });
    assert.ok(manifest.roleKeys);
    const manifestRead = readStageManifest(stageRoot);
    assert.deepEqual(manifestRead?.roleKeys, manifest.roleKeys);

    const layout = ensureRuntime({
      stageRoot,
      home,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: ARCH,
      roleLayout: true,
    });
    const release = expectedRelease(manifest);
    const anchorName = releaseDirName('desktop@0.2.4', PLATFORM, ARCH, release.releaseBuildKey);
    assert.equal(layout.runtimeDir, `runtime/${anchorName}`);
    assert.equal(path.basename(layout.buildDir), anchorName);
    assert.equal(layout.buildKey, manifest.buildKey);
    assert.equal(layout.buildKey, manifest.roleKeys.releaseBuildKey);
    assert.equal(layout.depsKey, manifest.depsKey);
    assert.equal(layout.launcher, 'node');
    assert.equal(layout.nodeKey, manifest.nodeKey);

    // Anchor legacy marker keeps the exact legacy shape (no role fields).
    const anchorMarker = readJson(path.join(layout.buildDir, RUNTIME_MARKER_FILE));
    assert.deepEqual(anchorMarker, {
      format: 1,
      buildKey: manifest.buildKey,
      depsKey: manifest.depsKey,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: ARCH,
      builtAt: BUILT_AT,
      launcher: 'node',
      nodeKey: manifest.nodeKey,
      nodeVersion: NODE_VERSION,
    });
    assert.equal(parseReleaseManifest(anchorMarker), null);

    // Release manifest written once with 0600 next to the anchor marker.
    const releasePath = path.join(layout.buildDir, RELEASE_MARKER_FILE);
    const releaseMode = statSync(releasePath).mode & 0o777;
    assert.equal(releaseMode, 0o600);
    const releaseOnDisk = readReleaseAt(layout.buildDir);
    assert.ok(releaseOnDisk);
    assert.ok(releaseManifestsEqual(releaseOnDisk, release));
    assert.equal(
      releaseOnDisk.dirs.api,
      `api/${apiDirName('desktop@0.2.4', PLATFORM, ARCH, manifest.roleKeys.apiBuildKey, manifest.roleKeys.releaseBuildKey)}`,
    );
    assert.equal(releaseOnDisk.dirs.web, `web/${webDirName(manifest.roleKeys.webBuildKey)}`);
    assert.equal(releaseOnDisk.dirs.runner, null);

    // Anchor stays readable by legacy layout functions and keeps old deps/node refs.
    const legacy = layoutFromRuntimeDir(home, layout.runtimeDir as string, { platform: PLATFORM, arch: ARCH });
    assert.ok(legacy);
    assert.equal(layoutIsComplete(legacy), true);
    assert.equal(layoutCompatible(legacy, PLATFORM, ARCH), true);
    assert.equal(
      layoutFromDescriptor(home, { runtimeDir: layout.runtimeDir }, { platform: PLATFORM, arch: ARCH })?.buildKey,
      manifest.buildKey,
    );
    assert.equal(
      realpathSync(path.join(layout.buildDir, 'server', 'node_modules')),
      realpathSync(path.join(home, 'runtime', 'deps', manifest.depsKey as string, 'node_modules')),
    );
    assert.ok(existsSync(path.join(layout.buildDir, 'web', 'dist', 'index.html')));

    // Roles namespace has independent deps/node copies.
    const roleDepsDir = path.join(home, 'runtime', 'roles', 'deps', manifest.depsKey as string);
    const roleNodeDir = path.join(home, 'runtime', 'roles', 'node', manifest.nodeKey as string);
    assert.ok(existsSync(path.join(roleDepsDir, 'node_modules', 'dep', 'index.js')));
    assert.deepEqual(readJson(path.join(roleDepsDir, DEPS_MARKER_FILE)), { format: 1, depsKey: manifest.depsKey });
    const roleNodeMarker = readNodeMarker(roleNodeDir);
    assert.ok(roleNodeMarker);
    assert.equal(roleNodeMarker.nodeKey, manifest.nodeKey);
    assert.ok(existsSync(path.join(home, 'runtime', 'node', manifest.nodeKey as string, 'bin', 'node')));
    assert.ok(existsSync(path.join(roleNodeDir, 'bin', 'node')));

    // API role: server only, marker, node_modules -> runtime/roles/deps.
    const apiRel = releaseOnDisk.dirs.api;
    const apiDir = path.join(home, 'runtime', ...apiRel.split('/'));
    assert.ok(existsSync(path.join(apiDir, 'server', 'src', 'roles', 'api-main.ts')));
    assert.ok(existsSync(path.join(apiDir, 'server', 'src', 'index.ts')));
    assert.equal(existsSync(path.join(apiDir, 'web')), false);
    assert.equal(statSync(path.join(apiDir, RUNTIME_MARKER_FILE)).mode & 0o777, 0o600);
    const apiMarker = parseRoleMarker(readJson(path.join(apiDir, RUNTIME_MARKER_FILE)), 'api');
    assert.ok(apiMarker);
    assert.deepEqual(apiMarker, {
      format: 1,
      role: 'api',
      apiBuildKey: manifest.roleKeys.apiBuildKey,
      depsKey: manifest.depsKey,
      nodeKey: manifest.nodeKey,
      nodeVersion: NODE_VERSION,
      buildId: 'desktop@0.2.4',
      appVersion: VERSION,
      builtAt: BUILT_AT,
      releaseBuildKey: manifest.roleKeys.releaseBuildKey,
      platform: PLATFORM,
      arch: ARCH,
    });
    assert.equal(lstatSync(path.join(apiDir, 'server', 'node_modules')).isSymbolicLink(), true);
    assert.equal(
      realpathSync(path.join(apiDir, 'server', 'node_modules')),
      realpathSync(path.join(roleDepsDir, 'node_modules')),
    );

    // Web role: static files at the root, no deps/node keys.
    const webDir = path.join(home, 'runtime', 'web', webDirName(manifest.roleKeys.webBuildKey));
    assert.ok(existsSync(path.join(webDir, 'index.html')));
    assert.equal(existsSync(path.join(webDir, 'server')), false);
    const webMarker = parseRoleMarker(readJson(path.join(webDir, RUNTIME_MARKER_FILE)), 'web');
    assert.ok(webMarker);
    assert.deepEqual(webMarker, {
      format: 1,
      role: 'web',
      webBuildKey: manifest.roleKeys.webBuildKey,
      buildId: 'desktop@0.2.4',
      appVersion: VERSION,
      builtAt: BUILT_AT,
      releaseBuildKey: manifest.roleKeys.releaseBuildKey,
      platform: PLATFORM,
      arch: ARCH,
    });

    // No runner-main.ts in this stage: runner dir is not produced.
    assert.equal(existsSync(path.join(home, 'runtime', 'runner')), false);

    // Stable links: current -> anchor, node/current -> legacy node.
    assert.equal(readlinkSync(path.join(home, 'runtime', 'current')), anchorName);
    assert.equal(readlinkSync(path.join(home, 'runtime', 'node', 'current')), manifest.nodeKey);

    // Role layout restore/validation and descriptor roundtrip.
    const apiLayout = roleLayoutFromDir(home, apiRel, { platform: PLATFORM, arch: ARCH });
    assert.ok(apiLayout);
    assert.equal(apiLayout.role, 'api');
    assert.equal(apiLayout.buildKey, manifest.roleKeys.apiBuildKey);
    assert.equal(apiLayout.dir, apiDir);
    assert.equal(roleLayoutIsComplete(apiLayout), true);
    const apiDescriptor = roleDescriptorFromLayout(apiLayout);
    assert.equal(apiDescriptor.role, 'api');
    assert.equal(apiDescriptor.depsKey, manifest.depsKey);
    const apiRestored = roleLayoutFromDescriptor(home, apiDescriptor, { platform: PLATFORM, arch: ARCH });
    assert.ok(apiRestored);
    assert.equal(roleLayoutIsComplete(apiRestored), true);

    const webRel = releaseOnDisk.dirs.web;
    const webLayout = roleLayoutFromDir(home, webRel, { platform: PLATFORM, arch: ARCH });
    assert.ok(webLayout);
    assert.equal(webLayout.role, 'web');
    assert.equal(webLayout.depsKey, undefined);
    assert.equal(webLayout.nodeKey, undefined);
    assert.equal(roleLayoutIsComplete(webLayout), true);
    const webDescriptor = roleDescriptorFromLayout(webLayout);
    assert.equal(webDescriptor.depsKey, undefined);
    const webRestored = roleLayoutFromDescriptor(home, webDescriptor, { platform: PLATFORM, arch: ARCH });
    assert.ok(webRestored);
    assert.equal(webRestored.buildKey, webLayout.buildKey);

    assert.deepEqual(noTempDirs(path.join(home, 'runtime')), []);
  });
});

test('F4a runner role is published only when runner-main.ts exists', () => {
  return withTemp('runner', (dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    const manifest = makeStage(stageRoot, { roleLayout: true, runner: true });
    const release = expectedRelease(manifest, { runner: true });
    assert.ok(release.dirs.runner?.startsWith('runner/'));
    const layout = ensureRuntime({
      stageRoot,
      home,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: ARCH,
      roleLayout: true,
    });
    const onDisk = readReleaseAt(layout.buildDir);
    assert.ok(onDisk);
    assert.equal(onDisk.dirs.runner, release.dirs.runner);
    const runnerDir = path.join(home, 'runtime', ...(onDisk.dirs.runner as string).split('/'));
    assert.ok(existsSync(path.join(runnerDir, 'server', 'src', 'roles', 'runner-main.ts')));
    assert.equal(lstatSync(path.join(runnerDir, 'server', 'node_modules')).isSymbolicLink(), true);
    assert.equal(
      realpathSync(path.join(runnerDir, 'server', 'node_modules')),
      realpathSync(path.join(home, 'runtime', 'roles', 'deps', manifest.depsKey as string, 'node_modules')),
    );
    const marker = parseRoleMarker(readJson(path.join(runnerDir, RUNTIME_MARKER_FILE)), 'runner');
    assert.ok(marker);
    assert.equal(marker.runnerBuildKey, manifest.roleKeys?.runnerBuildKey);
    const runnerLayout = roleLayoutFromDir(home, onDisk.dirs.runner as string, { platform: PLATFORM, arch: ARCH });
    assert.ok(runnerLayout);
    assert.equal(roleLayoutIsComplete(runnerLayout), true);
    const descriptor = roleDescriptorFromLayout(runnerLayout);
    assert.equal(descriptor.role, 'runner');
    assert.equal(descriptor.buildKey, manifest.roleKeys?.runnerBuildKey);
    assert.ok(roleLayoutFromDescriptor(home, descriptor, { platform: PLATFORM, arch: ARCH }));
  });
});

test('F4a off keeps the legacy runtime tree unchanged (main equivalence golden)', () => {
  return withTemp('off', (dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    const manifest = makeStage(stageRoot, { roleLayout: false });
    assert.equal(manifest.roleKeys, undefined);
    const layout = ensureRuntime({
      stageRoot,
      home,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: ARCH,
    });
    const anchorName = releaseDirName('desktop@0.2.4', PLATFORM, ARCH, manifest.buildKey);
    assert.equal(layout.runtimeDir, `runtime/${anchorName}`);
    const runtimeRoot = path.join(home, 'runtime');
    assert.deepEqual(readdirSync(runtimeRoot).sort(), ['.locks', 'current', 'deps', anchorName, 'node'].sort());
    assert.deepEqual(
      readdirSync(path.join(runtimeRoot, 'node')).sort(),
      ['current', manifest.nodeKey as string].sort(),
    );
    assert.deepEqual(readdirSync(layout.buildDir).sort(), [RUNTIME_MARKER_FILE, 'server', 'web']);
    assert.deepEqual(readdirSync(path.join(layout.buildDir, 'web')).sort(), ['dist']);
    assert.equal(existsSync(path.join(layout.buildDir, RELEASE_MARKER_FILE)), false);
    assert.equal(existsSync(path.join(runtimeRoot, 'roles')), false);
    assert.equal(existsSync(path.join(runtimeRoot, 'api')), false);
    assert.equal(existsSync(path.join(runtimeRoot, 'web')), false);
    assert.equal(existsSync(path.join(runtimeRoot, 'runner')), false);

    const marker = readJson(path.join(layout.buildDir, RUNTIME_MARKER_FILE));
    assert.deepEqual(marker, {
      format: 1,
      buildKey: manifest.buildKey,
      depsKey: manifest.depsKey,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: ARCH,
      builtAt: BUILT_AT,
      launcher: 'node',
      nodeKey: manifest.nodeKey,
      nodeVersion: NODE_VERSION,
    });
    assert.ok(readRuntimeMarker(layout.buildDir));
    assert.equal(
      roleLayoutFromDir(home, `api/${releaseDirName('desktop@0.2.4', PLATFORM, ARCH, manifest.buildKey)}`),
      null,
    );
    assert.equal(layoutIsComplete(layout), true);
    assert.deepEqual(noTempDirs(runtimeRoot), []);
  });
});

test('role layout validation rejects bad markers, tampered deps links and inconsistent descriptors', () => {
  return withTemp('negative', (dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    const manifest = makeStage(stageRoot, { roleLayout: true });
    const layout = ensureRuntime({
      stageRoot,
      home,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: ARCH,
      roleLayout: true,
    });
    const release = readReleaseAt(layout.buildDir);
    assert.ok(release);
    const apiDir = path.join(home, 'runtime', ...release.dirs.api.split('/'));
    const webDir = path.join(home, 'runtime', ...release.dirs.web.split('/'));
    const apiMarkerPath = path.join(apiDir, RUNTIME_MARKER_FILE);
    const apiMarkerRaw = readFileSync(apiMarkerPath, 'utf8');
    const apiMarker = parseRoleMarker(JSON.parse(apiMarkerRaw), 'api');
    assert.ok(apiMarker);
    const apiLayout = roleLayoutFromDir(home, release.dirs.api, { platform: PLATFORM, arch: ARCH });
    const webLayout = roleLayoutFromDir(home, release.dirs.web, { platform: PLATFORM, arch: ARCH });
    assert.ok(apiLayout && webLayout);

    // Path traversal and wrong role/name.
    for (const badPath of [
      'api/../x',
      'api/./x',
      '../api/x',
      '/api/x',
      'runtime/api/x',
      `web/${manifest.roleKeys?.webBuildKey}/x`,
    ]) {
      assert.equal(roleLayoutFromDir(home, badPath, { platform: PLATFORM, arch: ARCH }), null);
    }
    assert.equal(
      roleLayoutFromDir(home, restorePath(release.dirs.api, 'wrong-name'), { platform: PLATFORM, arch: ARCH }),
      null,
    );
    assert.equal(roleLayoutFromDir(home, release.dirs.web.replace('web/', 'api/')), null);

    // Marker field tampering: wrong role, missing fields, bad keys, bad timestamps.
    const badMarkers: Array<[string, unknown]> = [
      ['wrong-role', { ...apiMarker, role: 'web' }],
      ['wrong-role-runner', { ...apiMarker, role: 'runner' }],
      ['missing-appVersion', omit(apiMarker, 'appVersion')],
      ['missing-builtAt', omit(apiMarker, 'builtAt')],
      ['missing-releaseBuildKey', omit(apiMarker, 'releaseBuildKey')],
      ['bad-build-key', { ...apiMarker, apiBuildKey: 'short' }],
      ['bad-release-key', { ...apiMarker, releaseBuildKey: 'bad key!' }],
      ['bad-builtAt', { ...apiMarker, builtAt: 'not-a-date' }],
      ['missing-deps', omit(apiMarker, 'depsKey')],
      ['missing-node', omit(apiMarker, 'nodeKey')],
      ['bad-nodeVersion-mismatch', { ...apiMarker, nodeVersion: '0.0.1' }],
      ['wrong-dir-buildId', { ...apiMarker, buildId: 'desktop@9.9.9' }],
      ['wrong-dir-platform', { ...apiMarker, platform: 'linux' }],
    ];
    for (const [label, marker] of badMarkers) {
      writeFile(apiMarkerPath, `${JSON.stringify(marker)}\n`);
      assert.equal(roleLayoutFromDir(home, release.dirs.api), null, `api marker should reject ${label}`);
    }
    writeFile(apiMarkerPath, '{not-json');
    assert.equal(roleLayoutFromDir(home, release.dirs.api), null);
    writeFile(apiMarkerPath, apiMarkerRaw);

    // Web marker must match role web and directory name.
    const webMarkerPath = path.join(webDir, RUNTIME_MARKER_FILE);
    const webMarkerRaw = readFileSync(webMarkerPath, 'utf8');
    writeFile(
      webMarkerPath,
      `${JSON.stringify({ ...JSON.parse(webMarkerRaw), webBuildKey: 'webBuildKey000000000002' })}\n`,
    );
    assert.equal(roleLayoutFromDir(home, release.dirs.web), null);
    writeFile(webMarkerPath, webMarkerRaw);

    // Missing index.html breaks web lookup.
    rmSync(path.join(webDir, 'index.html'));
    assert.equal(roleLayoutFromDir(home, release.dirs.web), null);
    writeFile(path.join(webDir, 'index.html'), '<!doctype html><title>Hermit</title>\n');

    // roleLayoutIsComplete: mutated descriptor fields fail.
    assert.equal(roleLayoutIsComplete({ ...apiLayout, buildKey: manifest.roleKeys?.runnerBuildKey as string }), false);
    assert.equal(roleLayoutIsComplete({ ...apiLayout, releaseBuildKey: 'releaseBuildKey9999999' }), false);
    assert.equal(roleLayoutIsComplete({ ...apiLayout, buildId: 'desktop@0.2.3' }), false);
    assert.equal(roleLayoutIsComplete({ ...apiLayout, appVersion: '9.9.9' }), false);
    assert.equal(roleLayoutIsComplete({ ...apiLayout, builtAt: '2026-01-01T00:00:00.000Z' }), false);
    assert.equal(roleLayoutIsComplete({ ...apiLayout, depsKey: 'wrongdeps00000000000001' }), false);
    assert.equal(roleLayoutIsComplete({ ...apiLayout, nodeKey: 'node-other' }), false);
    assert.equal(roleLayoutIsComplete({ ...apiLayout, platform: 'linux' }), false);
    assert.equal(roleLayoutIsComplete({ ...apiLayout, dir: path.join(home, 'runtime', 'api', 'other') }), false);
    assert.equal(roleLayoutIsComplete({ ...apiLayout, runtimeDir: restorePath('api/x', 'inner') }), false);
    assert.equal(roleLayoutIsComplete({ ...(webLayout as ResolvedRoleLayout), depsKey: manifest.depsKey }), false);
    assert.equal(roleLayoutIsComplete({ ...webLayout, dir: path.join(home, 'runtime', 'web', 'other') }), false);

    // Deps marker missing: role dir still structurally readable but not complete.
    const roleDepsDir = path.join(home, 'runtime', 'roles', 'deps', manifest.depsKey as string);
    const depsMarkerPath = path.join(roleDepsDir, DEPS_MARKER_FILE);
    const depsMarkerRaw = readFileSync(depsMarkerPath, 'utf8');
    rmSync(depsMarkerPath);
    assert.equal(roleLayoutIsComplete(apiLayout), false);
    writeFile(depsMarkerPath, depsMarkerRaw);
    assert.equal(roleLayoutIsComplete(apiLayout), true);

    // node_modules symlink pointing at the legacy deps namespace must fail completeness.
    const modulesLink = path.join(apiDir, 'server', 'node_modules');
    const legacyDepsModules = path.join(home, 'runtime', 'deps', manifest.depsKey as string, 'node_modules');
    const relativeToRoles = path.relative(path.join(apiDir, 'server'), path.join(roleDepsDir, 'node_modules'));
    rmSync(modulesLink, { force: true });
    symlinkSync(path.relative(path.join(apiDir, 'server'), legacyDepsModules), modulesLink, 'dir');
    assert.equal(roleLayoutIsComplete(apiLayout), false);
    rmSync(modulesLink, { force: true });
    symlinkSync(relativeToRoles, modulesLink, 'dir');
    assert.equal(roleLayoutIsComplete(apiLayout), true);

    // Role node namespace binary missing: fromDir rejects api.
    const roleNodeBinary = path.join(home, 'runtime', 'roles', 'node', manifest.nodeKey as string, 'bin', 'node');
    const binaryBytes = readFileSync(roleNodeBinary);
    rmSync(roleNodeBinary);
    assert.equal(roleLayoutFromDir(home, release.dirs.api), null);
    writeFile(roleNodeBinary, binaryBytes, 0o755);
    assert.ok(roleLayoutFromDir(home, release.dirs.api));

    // Descriptor validation rejects malformed/tampered descriptors.
    const descriptor = roleDescriptorFromLayout(apiLayout);
    const badDescriptors: Array<[string, unknown]> = [
      ['null', null],
      ['missing-role', omit(descriptor, 'role')],
      ['bad-role', { ...descriptor, role: 'other' }],
      ['traversal', { ...descriptor, runtimeDir: 'api/../x' }],
      ['wrong-name', { ...descriptor, runtimeDir: restorePath(descriptor.runtimeDir, 'other') }],
      ['wrong-role-dir', { ...descriptor, runtimeDir: release.dirs.web }],
      ['bad-buildKey', { ...descriptor, buildKey: 'bad key!' }],
      ['mismatch-buildKey', { ...descriptor, buildKey: manifest.roleKeys?.runnerBuildKey }],
      ['mismatch-buildId', { ...descriptor, buildId: 'desktop@9.9.9' }],
      ['mismatch-appVersion', { ...descriptor, appVersion: '9.9.9' }],
      ['mismatch-builtAt', { ...descriptor, builtAt: '2026-01-01T00:00:00.000Z' }],
      ['mismatch-depsKey', { ...descriptor, depsKey: 'wrongdeps00000000000001' }],
      ['mismatch-nodeKey', { ...descriptor, nodeKey: 'node-other' }],
      ['mismatch-platform', { ...descriptor, platform: 'linux' }],
      ['missing-nodeKey', omit(descriptor, 'nodeKey')],
      ['web-with-deps', { ...roleDescriptorFromLayout(webLayout), depsKey: manifest.depsKey }],
    ];
    for (const [label, bad] of badDescriptors) {
      assert.equal(
        roleLayoutFromDescriptor(home, bad as never, { platform: PLATFORM, arch: ARCH }),
        null,
        `descriptor should reject ${label}`,
      );
    }
    assert.ok(roleLayoutFromDescriptor(home, descriptor, { platform: PLATFORM, arch: ARCH }));
    assert.equal(roleLayoutFromDescriptor(home, descriptor, { platform: 'linux', arch: 'x64' }), null);
    assert.equal(roleLayoutFromDescriptor(home, descriptor, { platform: PLATFORM, arch: 'x64' }), null);
  });
});

function restorePath(rel: string, newName: string): string {
  return `${path.posix.dirname(rel)}/${newName}`;
}

function omit<T extends object>(value: T, key: string): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  delete copy[key];
  return copy;
}

test('web-only change yields a new apiDir (A4) and installs beside the old release without rewriting it', () => {
  return withTemp('a4', (dir) => {
    const home = path.join(dir, 'home');
    const stage1 = path.join(dir, 'stage1');
    const stage2 = path.join(dir, 'stage2');
    const manifest1 = makeStage(stage1, { roleLayout: true, webHtml: '<!doctype html><title>v1</title>\n' });
    const manifest2 = makeStage(stage2, { roleLayout: true, webHtml: '<!doctype html><title>v2</title>\n' });
    assert.ok(manifest1.roleKeys && manifest2.roleKeys);

    // Only web changes: other role keys stay, releaseBuildKey and webBuildKey flip.
    assert.equal(manifest2.roleKeys.apiBuildKey, manifest1.roleKeys.apiBuildKey);
    assert.equal(manifest2.roleKeys.supervisorBuildKey, manifest1.roleKeys.supervisorBuildKey);
    assert.equal(manifest2.roleKeys.runnerBuildKey, manifest1.roleKeys.runnerBuildKey);
    assert.notEqual(manifest2.roleKeys.webBuildKey, manifest1.roleKeys.webBuildKey);
    assert.notEqual(manifest2.roleKeys.releaseBuildKey, manifest1.roleKeys.releaseBuildKey);
    assert.notEqual(
      apiDirName('desktop@0.2.4', PLATFORM, ARCH, manifest2.roleKeys.apiBuildKey, manifest2.roleKeys.releaseBuildKey),
      apiDirName('desktop@0.2.4', PLATFORM, ARCH, manifest1.roleKeys.apiBuildKey, manifest1.roleKeys.releaseBuildKey),
    );

    const layout1 = ensureRuntime({
      stageRoot: stage1,
      home,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: ARCH,
      roleLayout: true,
    });
    const release1 = readReleaseAt(layout1.buildDir);
    assert.ok(release1);
    const oldApiDir = path.join(home, 'runtime', ...release1.dirs.api.split('/'));
    const oldApiMarkerPath = path.join(oldApiDir, RUNTIME_MARKER_FILE);
    const oldApiMarkerRaw = readFileSync(oldApiMarkerPath, 'utf8');
    const oldAnchorReleasePath = path.join(layout1.buildDir, RELEASE_MARKER_FILE);
    const oldAnchorReleaseRaw = readFileSync(oldAnchorReleasePath, 'utf8');
    const oldApiIno = statSync(oldApiMarkerPath).ino;
    const oldAnchorIno = statSync(oldAnchorReleasePath).ino;
    const past = new Date('2025-01-01T00:00:00.000Z');
    utimesSync(oldApiMarkerPath, past, past);
    utimesSync(oldAnchorReleasePath, past, past);

    const layout2 = ensureRuntime({
      stageRoot: stage2,
      home,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: ARCH,
      roleLayout: true,
    });
    assert.notEqual(layout2.runtimeDir, layout1.runtimeDir);
    const release2 = readReleaseAt(layout2.buildDir);
    assert.ok(release2);
    assert.notEqual(release2.dirs.api, release1.dirs.api);
    assert.notEqual(release2.dirs.web, release1.dirs.web);
    const newApiDir = path.join(home, 'runtime', ...release2.dirs.api.split('/'));
    assert.ok(existsSync(newApiDir));
    assert.ok(existsSync(path.join(home, 'runtime', ...release2.dirs.web.split('/'), 'index.html')));

    // Old published directories and anchors are byte-for-byte untouched.
    assert.equal(readFileSync(oldApiMarkerPath, 'utf8'), oldApiMarkerRaw);
    assert.equal(statSync(oldApiMarkerPath).ino, oldApiIno);
    assert.equal(statSync(oldApiMarkerPath).mtimeMs, past.getTime());
    assert.equal(readFileSync(oldAnchorReleasePath, 'utf8'), oldAnchorReleaseRaw);
    assert.equal(statSync(oldAnchorReleasePath).ino, oldAnchorIno);
    assert.equal(statSync(oldAnchorReleasePath).mtimeMs, past.getTime());
    assert.ok(existsSync(layout1.buildDir));

    // New api dir has the same apiBuildKey but its own release marker.
    const newApiMarker = parseRoleMarker(readJson(path.join(newApiDir, RUNTIME_MARKER_FILE)), 'api');
    assert.equal(newApiMarker?.apiBuildKey, manifest1.roleKeys.apiBuildKey);
    assert.equal(newApiMarker?.releaseBuildKey, manifest2.roleKeys.releaseBuildKey);
    assert.equal(
      parseRoleMarker(JSON.parse(oldApiMarkerRaw), 'api')?.releaseBuildKey,
      manifest1.roleKeys.releaseBuildKey,
    );

    // current link follows the newest anchor; old node/deps are shared.
    assert.equal(
      readlinkSync(path.join(home, 'runtime', 'current')),
      releaseDirName('desktop@0.2.4', PLATFORM, ARCH, manifest2.buildKey),
    );
    assert.equal(
      existsSync(path.join(home, 'runtime', 'roles', 'deps', manifest2.depsKey as string, 'node_modules')),
      true,
    );
    assert.deepEqual(noTempDirs(path.join(home, 'runtime')), []);
  });
});

test('shared web and runner role dirs are reused across compatible releases without rewriting markers', () => {
  return withTemp('shared-roles', (dir) => {
    const home = path.join(dir, 'home');

    // Version/builtAt-only rebuild: new buildId and anchor/apiDir, same webBuildKey.
    const stage1 = path.join(dir, 'stage1');
    const stage2 = path.join(dir, 'stage2');
    const manifest1 = makeStage(stage1, { roleLayout: true, version: '0.2.4', builtAt: '2026-12-20T00:00:00.000Z' });
    const manifest2 = makeStage(stage2, { roleLayout: true, version: '0.2.5', builtAt: '2026-12-21T00:00:00.000Z' });
    assert.ok(manifest1.roleKeys && manifest2.roleKeys);
    assert.equal(manifest2.roleKeys.webBuildKey, manifest1.roleKeys.webBuildKey);
    assert.equal(manifest2.roleKeys.releaseBuildKey, manifest1.roleKeys.releaseBuildKey);

    const layout1 = ensureRuntime({
      stageRoot: stage1,
      home,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: ARCH,
      roleLayout: true,
    });
    const release1 = readReleaseAt(layout1.buildDir);
    assert.ok(release1);
    const webDir = path.join(home, 'runtime', ...release1.dirs.web.split('/'));
    const webMarkerPath = path.join(webDir, RUNTIME_MARKER_FILE);
    const webMarkerRaw = readFileSync(webMarkerPath, 'utf8');
    const webMarkerIno = statSync(webMarkerPath).ino;
    const past = new Date('2025-03-03T00:00:00.000Z');
    utimesSync(webMarkerPath, past, past);

    const layout2 = ensureRuntime({
      stageRoot: stage2,
      home,
      buildId: 'desktop@0.2.5',
      platform: PLATFORM,
      arch: ARCH,
      roleLayout: true,
    });
    const release2 = readReleaseAt(layout2.buildDir);
    assert.ok(release2);
    assert.notEqual(layout2.runtimeDir, layout1.runtimeDir);
    assert.notEqual(release2.dirs.api, release1.dirs.api);
    assert.equal(release2.dirs.web, release1.dirs.web);

    // The content-addressed web dir is shared; its marker keeps the first publisher's provenance.
    assert.equal(readFileSync(webMarkerPath, 'utf8'), webMarkerRaw);
    assert.equal(statSync(webMarkerPath).ino, webMarkerIno);
    assert.equal(statSync(webMarkerPath).mtimeMs, past.getTime());
    const webMarker = parseRoleMarker(JSON.parse(webMarkerRaw), 'web');
    assert.equal(webMarker?.buildId, 'desktop@0.2.4');

    // Release 2 binds the same web dir and resolves both descriptors against it.
    const webDescriptor2 = {
      role: 'web' as const,
      runtimeDir: release2.dirs.web,
      buildKey: manifest2.roleKeys.webBuildKey,
      releaseBuildKey: manifest2.roleKeys.releaseBuildKey,
      buildId: 'desktop@0.2.5',
      appVersion: '0.2.5',
      builtAt: '2026-12-21T00:00:00.000Z',
      platform: PLATFORM,
      arch: ARCH,
    };
    const resolved2 = roleLayoutFromDescriptor(home, webDescriptor2, { platform: PLATFORM, arch: ARCH });
    assert.ok(resolved2);
    assert.equal(resolved2.releaseBuildKey, webDescriptor2.releaseBuildKey);
    assert.equal(resolved2.buildId, webDescriptor2.buildId);
    assert.equal(resolved2.appVersion, webDescriptor2.appVersion);
    assert.equal(resolved2.builtAt, webDescriptor2.builtAt);
    assert.equal(roleLayoutIsComplete(resolved2), true);
    const resolved1 = roleLayoutFromDescriptor(
      home,
      { ...webDescriptor2, buildId: 'desktop@0.2.4', appVersion: '0.2.4', builtAt: '2026-12-20T00:00:00.000Z' },
      { platform: PLATFORM, arch: ARCH },
    );
    assert.ok(resolved1);
    assert.equal(roleLayoutIsComplete(resolved1), true);
    // A different webBuildKey never resolves to the shared dir.
    assert.equal(
      roleLayoutFromDescriptor(
        home,
        { ...webDescriptor2, buildKey: manifest2.roleKeys.apiBuildKey },
        { platform: PLATFORM, arch: ARCH },
      ),
      null,
    );

    // Same buildId, only API changes (new releaseBuildKey): runner dir is shared too.
    const runnerStage1 = path.join(dir, 'runner-stage1');
    const runnerStage2 = path.join(dir, 'runner-stage2');
    const r1 = makeStage(runnerStage1, {
      roleLayout: true,
      runner: true,
      builtAt: '2026-12-20T00:00:00.000Z',
      apiSource: 'export const api = 1;\n',
    });
    const r2 = makeStage(runnerStage2, {
      roleLayout: true,
      runner: true,
      builtAt: '2026-12-22T00:00:00.000Z',
      apiSource: 'export const api = 2;\n',
    });
    assert.ok(r1.roleKeys && r2.roleKeys);
    assert.notEqual(r2.roleKeys.apiBuildKey, r1.roleKeys.apiBuildKey);
    assert.notEqual(r2.roleKeys.releaseBuildKey, r1.roleKeys.releaseBuildKey);
    assert.equal(r2.roleKeys.runnerBuildKey, r1.roleKeys.runnerBuildKey);
    assert.equal(r2.roleKeys.webBuildKey, r1.roleKeys.webBuildKey);

    const runnerHome = path.join(dir, 'runner-home');
    const runnerLayout1 = ensureRuntime({
      stageRoot: runnerStage1,
      home: runnerHome,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: ARCH,
      roleLayout: true,
    });
    const runnerRelease1 = readReleaseAt(runnerLayout1.buildDir);
    assert.ok(runnerRelease1?.dirs.runner);
    const runnerDir = path.join(runnerHome, 'runtime', ...runnerRelease1.dirs.runner.split('/'));
    const runnerMarkerPath = path.join(runnerDir, RUNTIME_MARKER_FILE);
    const runnerMarkerRaw = readFileSync(runnerMarkerPath, 'utf8');
    const runnerMarkerIno = statSync(runnerMarkerPath).ino;
    utimesSync(runnerMarkerPath, past, past);

    const runnerLayout2 = ensureRuntime({
      stageRoot: runnerStage2,
      home: runnerHome,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: ARCH,
      roleLayout: true,
    });
    const runnerRelease2 = readReleaseAt(runnerLayout2.buildDir);
    assert.ok(runnerRelease2?.dirs.runner);
    assert.equal(runnerRelease2.dirs.runner, runnerRelease1.dirs.runner);
    assert.notEqual(runnerRelease2.dirs.api, runnerRelease1.dirs.api);
    assert.equal(runnerRelease2.dirs.web, runnerRelease1.dirs.web);
    assert.equal(readFileSync(runnerMarkerPath, 'utf8'), runnerMarkerRaw);
    assert.equal(statSync(runnerMarkerPath).ino, runnerMarkerIno);
    assert.equal(statSync(runnerMarkerPath).mtimeMs, past.getTime());
    assert.equal(parseRoleMarker(JSON.parse(runnerMarkerRaw), 'runner')?.releaseBuildKey, r1.roleKeys.releaseBuildKey);

    const runnerDescriptor2 = {
      role: 'runner' as const,
      runtimeDir: runnerRelease2.dirs.runner,
      buildKey: r2.roleKeys.runnerBuildKey,
      releaseBuildKey: r2.roleKeys.releaseBuildKey,
      buildId: 'desktop@0.2.4',
      appVersion: VERSION,
      builtAt: '2026-12-22T00:00:00.000Z',
      depsKey: r2.depsKey,
      nodeKey: r2.nodeKey as string,
      platform: PLATFORM,
      arch: ARCH,
    };
    const resolvedRunner2 = roleLayoutFromDescriptor(runnerHome, runnerDescriptor2, { platform: PLATFORM, arch: ARCH });
    assert.ok(resolvedRunner2);
    assert.equal(resolvedRunner2.releaseBuildKey, runnerDescriptor2.releaseBuildKey);
    assert.equal(roleLayoutIsComplete(resolvedRunner2), true);
    assert.equal(
      roleLayoutFromDescriptor(
        runnerHome,
        { ...runnerDescriptor2, depsKey: 'wrongdeps00000000000001' },
        { platform: PLATFORM, arch: ARCH },
      ),
      null,
    );
    assert.deepEqual(noTempDirs(path.join(runnerHome, 'runtime')), []);
  });
});

test('shared web role dir resolves across platform/arch releases; api and runner stay arch-bound', () => {
  return withTemp('cross-arch-web', (dir) => {
    const home = path.join(dir, 'home');
    const archA = 'arm64';
    const archB = 'x64';
    const stageA = path.join(dir, 'stage-arm64');
    const stageB = path.join(dir, 'stage-x64');
    const manifestA = makeStage(stageA, { platform: PLATFORM, arch: archA, roleLayout: true, runner: true });
    const manifestB = makeStage(stageB, { platform: PLATFORM, arch: archB, roleLayout: true, runner: true });
    writeStageSums(stageA);
    writeStageSums(stageB);
    assert.ok(manifestA.roleKeys && manifestB.roleKeys);
    // Web content is platform-independent; api/runner keys fold in nodeKey (arch).
    assert.equal(manifestB.roleKeys.webBuildKey, manifestA.roleKeys.webBuildKey);
    assert.notEqual(manifestB.roleKeys.apiBuildKey, manifestA.roleKeys.apiBuildKey);
    assert.notEqual(manifestB.roleKeys.runnerBuildKey, manifestA.roleKeys.runnerBuildKey);

    const layoutA = ensureRuntime({
      stageRoot: stageA,
      home,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: archA,
      roleLayout: true,
    });
    const releaseA = readReleaseAt(layoutA.buildDir);
    assert.ok(releaseA);
    const webDir = path.join(home, 'runtime', ...releaseA.dirs.web.split('/'));
    const webMarkerPath = path.join(webDir, RUNTIME_MARKER_FILE);
    const webMarkerRaw = readFileSync(webMarkerPath, 'utf8');
    const webMarkerIno = statSync(webMarkerPath).ino;
    const past = new Date('2025-04-04T00:00:00.000Z');
    utimesSync(webMarkerPath, past, past);
    const webMarker = parseRoleMarker(JSON.parse(webMarkerRaw), 'web');
    assert.equal(webMarker?.platform, PLATFORM);
    assert.equal(webMarker?.arch, archA);

    // Second release from another architecture shares the content-addressed web dir.
    const layoutB = ensureRuntime({
      stageRoot: stageB,
      home,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: archB,
      roleLayout: true,
    });
    const releaseB = readReleaseAt(layoutB.buildDir);
    assert.ok(releaseB);
    assert.notEqual(layoutB.runtimeDir, layoutA.runtimeDir);
    assert.equal(releaseB.dirs.web, releaseA.dirs.web);
    assert.notEqual(releaseB.dirs.api, releaseA.dirs.api);
    // The marker keeps first-publication provenance and is not rewritten.
    assert.equal(readFileSync(webMarkerPath, 'utf8'), webMarkerRaw);
    assert.equal(statSync(webMarkerPath).ino, webMarkerIno);
    assert.equal(statSync(webMarkerPath).mtimeMs, past.getTime());

    const baseB = {
      releaseBuildKey: releaseB.releaseBuildKey,
      buildId: releaseB.buildId,
      appVersion: releaseB.appVersion,
      builtAt: releaseB.builtAt,
      platform: releaseB.platform,
      arch: releaseB.arch,
    };
    const webDescriptorB = {
      ...baseB,
      role: 'web' as const,
      runtimeDir: releaseB.dirs.web,
      buildKey: releaseB.webBuildKey,
    };
    const resolvedWebB = roleLayoutFromDescriptor(home, webDescriptorB, { platform: PLATFORM, arch: archB });
    assert.ok(resolvedWebB);
    assert.equal(resolvedWebB.releaseBuildKey, releaseB.releaseBuildKey);
    assert.equal(resolvedWebB.buildId, releaseB.buildId);
    assert.equal(resolvedWebB.platform, PLATFORM);
    assert.equal(resolvedWebB.arch, archB);
    assert.equal(resolvedWebB.dir, webDir);
    assert.equal(roleLayoutIsComplete(resolvedWebB), true);

    // CLI start/status read path accepts the installed x64 release bound to the shared web dir.
    const sourceB = resolveArchiveSource(undefined, stageB, PLATFORM, archB, { roleLayout: true });
    writeUpgradeState(home, {
      version: 1,
      active: {
        ...sourceB.descriptor,
        builtAt: sourceB.descriptor.builtAt ?? null,
        observedAt: '2026-12-20T00:00:05.000Z',
      },
      pending: null,
    });
    const ctxB = {
      paths: { home },
      io: { env: { HERMIT_ROLE_LAYOUT: '1' }, platform: PLATFORM, arch: archB },
    } as never;
    assert.equal(loadInstalledLayout(ctxB)?.runtimeDir, layoutB.runtimeDir);

    // api and runner dirs are platform/arch-bound and reject cross-arch resolution.
    const apiDescriptorB = {
      ...baseB,
      role: 'api' as const,
      runtimeDir: releaseB.dirs.api,
      buildKey: releaseB.apiBuildKey,
      depsKey: releaseB.depsKey,
      nodeKey: releaseB.nodeKey,
    };
    assert.ok(roleLayoutFromDescriptor(home, apiDescriptorB, { platform: PLATFORM, arch: archB }));
    assert.equal(roleLayoutFromDescriptor(home, apiDescriptorB, { platform: PLATFORM, arch: archA }), null);
    const apiDescriptorCross = {
      ...apiDescriptorB,
      platform: PLATFORM,
      arch: archA,
    };
    assert.equal(roleLayoutFromDescriptor(home, apiDescriptorCross, { platform: PLATFORM, arch: archB }), null);
    assert.ok(releaseB.dirs.runner);
    const runnerDescriptorB = {
      ...baseB,
      role: 'runner' as const,
      runtimeDir: releaseB.dirs.runner,
      buildKey: releaseB.runnerBuildKey,
      depsKey: releaseB.depsKey,
      nodeKey: releaseB.nodeKey,
    };
    assert.ok(roleLayoutFromDescriptor(home, runnerDescriptorB, { platform: PLATFORM, arch: archB }));
    assert.equal(roleLayoutFromDescriptor(home, runnerDescriptorB, { platform: PLATFORM, arch: archA }), null);
    assert.equal(
      roleLayoutFromDescriptor(home, { ...runnerDescriptorB, arch: archA }, { platform: PLATFORM, arch: archB }),
      null,
    );
    assert.deepEqual(noTempDirs(path.join(home, 'runtime')), []);
  });
});

test('repeat role install reuses published dirs without rewriting and conflict rejects without overwrite', () => {
  return withTemp('reuse', async (dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    const manifest = makeStage(stageRoot, { roleLayout: true });
    const layout = ensureRuntime({
      stageRoot,
      home,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: ARCH,
      roleLayout: true,
    });
    const release = readReleaseAt(layout.buildDir);
    assert.ok(release);
    const files = [
      path.join(layout.buildDir, RELEASE_MARKER_FILE),
      path.join(home, 'runtime', ...release.dirs.api.split('/'), RUNTIME_MARKER_FILE),
      path.join(home, 'runtime', ...release.dirs.web.split('/'), RUNTIME_MARKER_FILE),
      path.join(home, 'runtime', 'roles', 'deps', manifest.depsKey as string, DEPS_MARKER_FILE),
      path.join(home, 'runtime', 'roles', 'node', manifest.nodeKey as string, NODE_MARKER_FILE),
    ];
    const before = files.map((file) => ({ ino: statSync(file).ino, raw: readFileSync(file, 'utf8') }));
    const past = new Date('2025-02-02T00:00:00.000Z');
    for (const file of files) utimesSync(file, past, past);
    const anchorLegacyMarker = path.join(layout.buildDir, RUNTIME_MARKER_FILE);
    utimesSync(anchorLegacyMarker, past, past);

    const second = await ensureRuntimeAsync({
      stageRoot,
      home,
      buildId: 'desktop@0.2.4',
      platform: PLATFORM,
      arch: ARCH,
      roleLayout: true,
    });
    assert.equal(second.runtimeDir, layout.runtimeDir);
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index] as string;
      assert.equal(statSync(file).ino, before[index]?.ino);
      assert.equal(readFileSync(file, 'utf8'), before[index]?.raw);
      assert.equal(statSync(file).mtimeMs, past.getTime(), `${path.basename(file)} must not be rewritten`);
    }
    // Only the legacy anchor marker mtime is refreshed for GC grace.
    assert.ok(statSync(anchorLegacyMarker).mtimeMs > past.getTime());
    assert.deepEqual(noTempDirs(path.join(home, 'runtime')), []);

    // Conflict: tamper a published web marker's content identity, then a fresh ensure must refuse and leave it untouched.
    const webDir = path.join(home, 'runtime', ...release.dirs.web.split('/'));
    const webMarkerPath = path.join(webDir, RUNTIME_MARKER_FILE);
    const tampered = `${JSON.stringify({ ...JSON.parse(readFileSync(webMarkerPath, 'utf8')), webBuildKey: 'webBuildKey000000000002' })}\n`;
    writeFile(webMarkerPath, tampered);
    await assert.rejects(
      () =>
        ensureRuntimeAsync({
          stageRoot,
          home,
          buildId: 'desktop@0.2.4',
          platform: PLATFORM,
          arch: ARCH,
          roleLayout: true,
        }),
      (error: unknown) => (error as { code?: string }).code === 'runtime_dir_conflict',
    );
    assert.equal(readFileSync(webMarkerPath, 'utf8'), tampered);
    assert.deepEqual(noTempDirs(path.join(home, 'runtime')), []);
    writeFile(webMarkerPath, before[2]?.raw as string);

    // Conflict on anchor release marker: must not overwrite or remove the anchor.
    writeFile(
      path.join(layout.buildDir, RELEASE_MARKER_FILE),
      `${JSON.stringify({ ...release, buildId: 'desktop@9.9.9' })}\n`,
    );
    const tamperedAnchor = readFileSync(path.join(layout.buildDir, RELEASE_MARKER_FILE), 'utf8');
    assert.throws(
      () =>
        ensureRuntime({
          stageRoot,
          home,
          buildId: 'desktop@0.2.4',
          platform: PLATFORM,
          arch: ARCH,
          roleLayout: true,
        }),
      (error: unknown) => (error as { code?: string }).code === 'runtime_dir_conflict',
    );
    assert.equal(readFileSync(path.join(layout.buildDir, RELEASE_MARKER_FILE), 'utf8'), tamperedAnchor);
    assert.deepEqual(noTempDirs(path.join(home, 'runtime')), []);
  });
});

test('F4a manifest requirements are enforced with stable errors', () => {
  return withTemp('manifest', (dir) => {
    const home = path.join(dir, 'home');
    // Stage generated without roleKeys.
    const plainStage = path.join(dir, 'plain');
    makeStage(plainStage, { roleLayout: false });
    assert.throws(
      () =>
        ensureRuntime({
          stageRoot: plainStage,
          home,
          buildId: 'desktop@0.2.4',
          platform: PLATFORM,
          arch: ARCH,
          roleLayout: true,
        }),
      (error: unknown) => (error as { code?: string }).code === 'runtime_role_manifest_invalid',
    );
    // Stage missing api-main entry.
    const noApiStage = path.join(dir, 'no-api');
    makeStage(noApiStage, { roleLayout: true });
    rmSync(path.join(noApiStage, 'server/src/roles/api-main.ts'));
    // Recompute manifest/release without api-main so manifest still validates; ensureRuntime checks entry.
    const manifest = stageManifest({
      stageRoot: noApiStage,
      targetPlatform: PLATFORM,
      targetArch: ARCH,
      builtAt: BUILT_AT,
      version: VERSION,
      roleLayout: true,
    });
    writeFile(path.join(noApiStage, STAGE_MANIFEST_FILE), `${JSON.stringify(manifest)}\n`);
    assert.throws(
      () =>
        ensureRuntime({
          stageRoot: noApiStage,
          home,
          buildId: 'desktop@0.2.4',
          platform: PLATFORM,
          arch: ARCH,
          roleLayout: true,
        }),
      (error: unknown) => (error as { code?: string }).code === 'runtime_incomplete',
    );
    // Stage manifest with roleKeys but missing builtAt.
    const noBuiltAtStage = path.join(dir, 'no-built-at');
    makeStage(noBuiltAtStage, { roleLayout: true, builtAt: '', writeRelease: false });
    assert.throws(
      () =>
        ensureRuntime({
          stageRoot: noBuiltAtStage,
          home,
          buildId: 'desktop@0.2.4',
          platform: PLATFORM,
          arch: ARCH,
          roleLayout: true,
        }),
      (error: unknown) => (error as { code?: string }).code === 'runtime_role_manifest_invalid',
    );
  });
});

test('upgradeState keeps single-segment anchor runtimeDir and drops unknown/role runtime dirs', () => {
  return withTemp('upgrade-state', (dir) => {
    const home = path.join(dir, 'home');
    const anchorName = releaseDirName('desktop@0.2.4', PLATFORM, ARCH, 'releaseBuildKey0000001');
    const state: UpgradeStateV1 = {
      version: 1,
      active: {
        buildKey: 'releaseBuildKey0000001',
        depsKey: 'depsKey000000000000001',
        buildId: 'desktop@0.2.4',
        appVersion: '0.2.4',
        builtAt: BUILT_AT,
        platform: PLATFORM,
        arch: ARCH,
        runtimeDir: `runtime/${anchorName}`,
        pid: 1234,
        bootId: 'boot-1',
        observedAt: '2026-12-20T00:00:05.000Z',
      },
      pending: null,
    };
    writeUpgradeState(home, state);
    const raw = readJson<Record<string, any>>(path.join(home, 'runtime', 'upgrade.json'));
    assert.deepEqual(
      Object.keys(raw.active).sort(),
      [
        'appVersion',
        'arch',
        'bootId',
        'buildId',
        'buildKey',
        'builtAt',
        'depsKey',
        'observedAt',
        'pid',
        'platform',
        'runtimeDir',
        'version',
      ]
        .filter((key) => key !== 'version')
        .sort(),
    );
    const result = readUpgradeState(home);
    assert.equal(result.invalid, undefined);
    assert.deepEqual(result.state, state);

    // parseRuntimeDescriptor accepts anchor runtimeDir and rejects role dirs/traversal.
    const parsed = parseRuntimeDescriptor(
      {
        ...state.active,
        unknownFutureField: 'drop-me',
        runtimeDir: `runtime/${anchorName}`,
      },
      { requireRuntimeDir: true },
    );
    assert.ok(parsed);
    assert.equal('unknownFutureField' in (parsed as Record<string, unknown>), false);
    assert.equal(parsed.runtimeDir, `runtime/${anchorName}`);
    for (const bad of [
      `runtime/api/${anchorName}`,
      `runtime/web/webBuildKey00000001`,
      `runtime/roles/deps/depsKey000000000000001`,
      'runtime/../x',
      anchorName,
    ]) {
      assert.equal(
        parseRuntimeDescriptor({ ...state.active, runtimeDir: bad }, { requireRuntimeDir: true }),
        null,
        bad,
      );
    }
  });
});

test('release manifest builder and parser reject missing fields and traversal dirs', () => {
  const keys: RoleBuildKeys = {
    supervisorBuildKey: 'supervisorKey0000000001',
    apiBuildKey: 'apiBuildKey000000000001',
    webBuildKey: 'webBuildKey000000000001',
    runnerBuildKey: 'runnerBuildKey000000001',
    releaseBuildKey: 'releaseBuildKey0000001',
  };
  const base = {
    buildId: 'desktop@0.2.4',
    appVersion: '0.2.4',
    builtAt: BUILT_AT,
    platform: PLATFORM,
    arch: ARCH,
    roleKeys: keys,
    depsKey: 'depsKey000000000000001',
    nodeKey: nodeKeyFor(NODE_VERSION, PLATFORM, ARCH),
    runnerPresent: false,
  };
  const release = createReleaseManifest(base);
  assert.ok(release);
  assert.ok(parseReleaseManifest(release));
  assert.equal(parseReleaseManifest(release)?.releaseBuildKey, keys.releaseBuildKey);
  for (const [label, override] of [
    ['missing-keys', { roleKeys: undefined }],
    ['bad-release-key', { roleKeys: { ...keys, releaseBuildKey: 'short' } }],
    ['bad-appVersion', { appVersion: '' }],
    ['bad-builtAt', { builtAt: 'bad' }],
    ['bad-platform', { platform: 'darwin/../x' }],
    ['bad-depsKey', { depsKey: 'bad key!' }],
    ['bad-nodeKey', { nodeKey: 'not-node' }],
  ] as Array<[string, Record<string, unknown>]>) {
    assert.equal(createReleaseManifest({ ...base, ...override } as never), null, label);
  }
  assert.equal(parseReleaseManifest({ ...release, dirs: { ...release.dirs, api: 'api/../escape' } }), null);
  assert.equal(parseReleaseManifest({ ...release, dirs: { ...release.dirs, web: 'web/../escape' } }), null);
  assert.equal(parseReleaseManifest({ ...release, dirs: { ...release.dirs, runner: 'runner/../escape' } }), null);
  assert.equal(parseReleaseManifest(release, { expectedDirName: 'wrong-anchor-name' }), null);
});

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const linguiSetup = path.join(repoRoot, 'tests', 'unit', 'lingui-setup.mjs');
const publishWorker = path.join(repoRoot, 'tests', 'fixtures', 'roleLayoutPublishWorker.ts');

interface PublishWorkerHandle {
  ready: Promise<void>;
  result: Promise<string>;
}

/** Spawn one real Node child that waits for the shared go file before publishing. */
function startPublishWorker(args: string[], goFile: string): PublishWorkerHandle {
  const child = spawn(process.execPath, ['--import', linguiSetup, publishWorker, ...args, goFile], {
    cwd: repoRoot,
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => {});
  const detail = (): string => `worker ${args.join(' ')}\nstdout:\n${stdout}\nstderr:\n${stderr}`;
  const result = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      const error = new Error(`publish race worker timed out: ${detail()}`);
      rejectReady(error);
      reject(error);
    }, 30_000);
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
      if (stdout.includes('__READY__\n')) resolveReady();
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      rejectReady(error);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const error = new Error(`publish race worker exited ${code}: ${detail()}`);
        rejectReady(error);
        reject(error);
        return;
      }
      const line = stdout
        .split('\n')
        .reverse()
        .find((entry) => entry.startsWith('__RESULT__'));
      if (!line) {
        const error = new Error(`publish race worker produced no result: ${detail()}`);
        rejectReady(error);
        reject(error);
        return;
      }
      resolve(line.slice('__RESULT__'.length));
    });
  });
  result.catch(() => {});
  return { ready, result };
}

/** Run `workers` real child processes that publish into the same home simultaneously. */
async function racePublish(stageRoot: string, home: string, dir: string, tag: string, workers = 4): Promise<string[]> {
  const goFile = path.join(dir, `go-${tag}`);
  rmSync(goFile, { force: true });
  const handles = Array.from({ length: workers }, () =>
    startPublishWorker([stageRoot, home, PLATFORM, ARCH, 'desktop@0.2.4'], goFile),
  );
  try {
    await Promise.all(handles.map((handle) => handle.ready));
    writeFileSync(goFile, 'go\n');
    const results = await Promise.all(handles.map((handle) => handle.result));
    return results.map((raw) => (JSON.parse(raw) as { runtimeDir: string }).runtimeDir);
  } finally {
    rmSync(goFile, { force: true });
  }
}

test('role layout publish races stay consistent across 4 concurrent processes x 3 rounds and 20 repeats', async () => {
  await withTemp('race', async (dir) => {
    const stageRoot = path.join(dir, 'stage');
    const manifest = makeStage(stageRoot, { roleLayout: true });
    const release = expectedRelease(manifest);

    for (let round = 0; round < 3; round += 1) {
      const home = path.join(dir, `home-${round}`);
      const runtimeDirs = new Set(await racePublish(stageRoot, home, dir, `round-${round}`));
      assert.equal(runtimeDirs.size, 1);
      const anchorName = releaseDirName('desktop@0.2.4', PLATFORM, ARCH, manifest.buildKey);
      assert.deepEqual([...runtimeDirs], [`runtime/${anchorName}`]);
      assert.ok(readReleaseAt(path.join(home, 'runtime', anchorName)));
      assert.ok(roleLayoutIsComplete(roleLayoutFromDir(home, release.dirs.api) as ResolvedRoleLayout));
      assert.ok(roleLayoutIsComplete(roleLayoutFromDir(home, release.dirs.web) as ResolvedRoleLayout));
      assert.equal(readdirSync(path.join(home, 'runtime', 'api')).length, 1);
      assert.equal(readdirSync(path.join(home, 'runtime', 'web')).length, 1);
      assert.equal(readdirSync(path.join(home, 'runtime', 'roles', 'deps')).length, 1);
      assert.equal(readdirSync(path.join(home, 'runtime', 'roles', 'node')).length, 1);
      assert.deepEqual(noTempDirs(path.join(home, 'runtime')), []);
      // Locks are released.
      assert.deepEqual(readdirSync(path.join(home, 'runtime', '.locks')), []);
    }

    for (let iteration = 0; iteration < 20; iteration += 1) {
      const home = path.join(dir, `repeat-${iteration}`);
      const runtimeDirs = new Set(await racePublish(stageRoot, home, dir, `repeat-${iteration}`));
      assert.equal(runtimeDirs.size, 1);
      const anchorName = releaseDirName('desktop@0.2.4', PLATFORM, ARCH, manifest.buildKey);
      assert.deepEqual([...runtimeDirs], [`runtime/${anchorName}`]);
      assert.ok(readReleaseAt(path.join(home, 'runtime', anchorName)));
      assert.equal(readdirSync(path.join(home, 'runtime', 'api')).length, 1);
      assert.equal(readdirSync(path.join(home, 'runtime', 'web')).length, 1);
      assert.equal(readdirSync(path.join(home, 'runtime', 'roles', 'deps')).length, 1);
      assert.equal(readdirSync(path.join(home, 'runtime', 'roles', 'node')).length, 1);
      assert.deepEqual(noTempDirs(path.join(home, 'runtime')), []);
      assert.deepEqual(readdirSync(path.join(home, 'runtime', '.locks')), []);
    }
  });
});

function rewriteReleaseFile(stageRoot: string, mutate: (release: Record<string, unknown>) => void): void {
  const releasePath = path.join(stageRoot, RELEASE_MARKER_FILE);
  const value = readJson<Record<string, unknown>>(releasePath);
  mutate(value);
  writeFileSync(releasePath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  writeStageSums(stageRoot);
}

test('resolveArchiveSource validates role manifests only when F4a is on and keeps archive integrity guards', () => {
  return withTemp('archive-source', (dir) => {
    const platform = process.platform;
    const arch = process.arch;
    const roleStage = path.join(dir, 'role-stage');
    const roleManifest = makeStage(roleStage, { platform, arch, roleLayout: true });
    writeStageSums(roleStage);

    const withRoles = resolveArchiveSource(undefined, roleStage, platform, arch, { roleLayout: true });
    assert.equal(withRoles.descriptor.buildKey, roleManifest.buildKey);
    assert.equal(withRoles.descriptor.runtimeDir?.split('/').length, 2);
    assert.equal(withRoles.descriptor.runtimeDir?.startsWith('runtime/'), true);
    const withoutRoles = resolveArchiveSource(undefined, roleStage, platform, arch, { roleLayout: false });
    assert.equal(withoutRoles.descriptor.runtimeDir, withRoles.descriptor.runtimeDir);

    // Missing release manifest: F4a on rejects with a stable reason, F4a off keeps old behavior.
    const releasePath = path.join(roleStage, RELEASE_MARKER_FILE);
    const releaseRaw = readFileSync(releasePath, 'utf8');
    rmSync(releasePath);
    writeStageSums(roleStage);
    assert.throws(
      () => resolveArchiveSource(undefined, roleStage, platform, arch, { roleLayout: true }),
      (error: unknown) => {
        const e = error as { code?: string; reason?: string };
        return e.code === 'archive_invalid' && e.reason === 'release_manifest_invalid';
      },
    );
    assert.ok(resolveArchiveSource(undefined, roleStage, platform, arch, { roleLayout: false }));

    // Mismatched release manifest with matching sums: rejected only when F4a is on.
    writeFileSync(releasePath, releaseRaw, { mode: 0o600 });
    rewriteReleaseFile(roleStage, (value) => {
      value.depsKey = 'depsKey000000000000002';
    });
    assert.throws(
      () => resolveArchiveSource(undefined, roleStage, platform, arch, { roleLayout: true }),
      (error: unknown) => {
        const e = error as { code?: string; reason?: string };
        return e.code === 'archive_invalid' && e.reason === 'release_manifest_mismatch';
      },
    );
    assert.ok(resolveArchiveSource(undefined, roleStage, platform, arch, { roleLayout: false }));
    writeFileSync(releasePath, releaseRaw, { mode: 0o600 });
    writeStageSums(roleStage);

    // Archive without roleKeys: F4a on rejects; F4a off installs as before.
    const plainStage = path.join(dir, 'plain-stage');
    makeStage(plainStage, { platform, arch, roleLayout: false });
    writeStageSums(plainStage);
    assert.throws(
      () => resolveArchiveSource(undefined, plainStage, platform, arch, { roleLayout: true }),
      (error: unknown) => {
        const e = error as { code?: string; reason?: string };
        return e.code === 'archive_invalid' && e.reason === 'role_manifest_missing';
      },
    );
    assert.ok(resolveArchiveSource(undefined, plainStage, platform, arch, { roleLayout: false }));

    // Tampered bytes still fail integrity before manifest checks (F4a on and off).
    const tamperedStage = path.join(dir, 'tampered-stage');
    makeStage(tamperedStage, { platform, arch, roleLayout: true });
    writeStageSums(tamperedStage);
    writeFileSync(path.join(tamperedStage, 'web', 'dist', 'index.html'), '<!doctype html>tampered\n');
    for (const roleLayout of [true, false]) {
      assert.throws(
        () => resolveArchiveSource(undefined, tamperedStage, platform, arch, { roleLayout }),
        (error: unknown) => {
          const e = error as { code?: string; reason?: string };
          return e.code === 'archive_integrity_failed' && e.reason === 'checksum_mismatch';
        },
      );
    }

    // Unsafe sums path involving the release/role tree still rejected.
    writeStageSums(tamperedStage);
    writeFileSync(
      path.join(tamperedStage, 'SHA256SUMS'),
      `${readFileSync(path.join(tamperedStage, 'SHA256SUMS'), 'utf8')}${'0'.repeat(64)}  ../roles/escape\n`,
    );
    assert.throws(
      () => resolveArchiveSource(undefined, tamperedStage, platform, arch, { roleLayout: true }),
      (error: unknown) => {
        const e = error as { code?: string; reason?: string };
        return e.code === 'archive_integrity_failed' && e.reason === 'path_unsafe';
      },
    );
  });
});

test('loadInstalledLayout checks release and role dirs when F4a is on', () => {
  return withTemp('installed', (dir) => {
    const platform = process.platform;
    const arch = process.arch;
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot, { platform, arch, roleLayout: true });
    writeStageSums(stageRoot);
    const source = resolveArchiveSource(undefined, stageRoot, platform, arch, { roleLayout: true });
    const layout = ensureRuntime({
      stageRoot,
      home,
      buildId: source.buildId,
      platform,
      arch,
      roleLayout: true,
    });
    writeUpgradeState(home, {
      version: 1,
      active: {
        ...source.descriptor,
        builtAt: source.descriptor.builtAt ?? null,
        observedAt: '2026-12-20T00:00:05.000Z',
      },
      pending: null,
    });
    const ctxFor = (env: NodeJS.ProcessEnv) =>
      ({
        paths: { home },
        io: { env, platform, arch },
      }) as never;
    assert.equal(loadInstalledLayout(ctxFor({ HERMIT_ROLE_LAYOUT: '1' }))?.runtimeDir, layout.runtimeDir);
    assert.equal(loadInstalledLayout(ctxFor({ HERMIT_ROLE_LAYOUT: '0' }))?.runtimeDir, layout.runtimeDir);

    // Break the web role: F4a on refuses the installed layout; F4a off keeps old behavior.
    const release = readReleaseAt(layout.buildDir);
    assert.ok(release);
    const webIndex = path.join(home, 'runtime', ...release.dirs.web.split('/'), 'index.html');
    rmSync(webIndex);
    assert.throws(
      () => loadInstalledLayout(ctxFor({ HERMIT_ROLE_LAYOUT: '1' })),
      (error: unknown) => (error as { code?: string }).code === 'runtime_incomplete',
    );
    assert.equal(loadInstalledLayout(ctxFor({ HERMIT_ROLE_LAYOUT: '0' }))?.runtimeDir, layout.runtimeDir);
    writeFile(webIndex, '<!doctype html><title>Hermit</title>\n');

    // Legacy anchor without release manifest remains accepted under F4a on.
    const releasePath = path.join(layout.buildDir, RELEASE_MARKER_FILE);
    const releaseRaw = readFileSync(releasePath, 'utf8');
    rmSync(releasePath);
    assert.equal(loadInstalledLayout(ctxFor({ HERMIT_ROLE_LAYOUT: '1' }))?.runtimeDir, layout.runtimeDir);
    writeFile(releasePath, releaseRaw, 0o600);
  });
});

test('CLI install honors HERMIT_ROLE_LAYOUT, writes single-anchor upgrade.json and does not overwrite repeat installs', async () => {
  await withTemp('cli-install', async (dir) => {
    const platform = process.platform;
    const arch = process.arch;
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    const manifest = makeStage(stageRoot, { platform, arch, roleLayout: true });
    writeStageSums(stageRoot);
    const release = expectedRelease(manifest, { platform, arch });

    const invoke = async (env: NodeJS.ProcessEnv, args: string[]) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const io: Partial<CliIO> = {
        ...defaultCliIO({ PATH: process.env.PATH, HOME: process.env.HOME, HERMIT_DESKTOP_HOME: home, ...env }),
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
        isTty: false,
        confirm: async () => false,
        defaultArchiveRoot: () => '',
      };
      const code = await runCli(['--home', home, '--port', '19991', ...args], io);
      return { code, stdout, stderr, json: JSON.parse(stdout.join('\n').trim().split('\n').at(-1) ?? '{}') };
    };

    const first = await invoke({ HERMIT_ROLE_LAYOUT: '1' }, ['install', stageRoot, '--json']);
    assert.equal(first.code, 0, `${first.stdout.join('\n')}\n${first.stderr.join('\n')}`);
    assert.equal(first.json.ok, true);
    const anchorName = releaseDirName('desktop@0.2.4', platform, arch, release.releaseBuildKey);
    assert.equal(first.json.runtimeDir, `runtime/${anchorName}`);
    assert.equal(first.json.buildKey, manifest.buildKey);
    assert.equal(existsSync(path.join(home, 'runtime', ...release.dirs.api.split('/'), RUNTIME_MARKER_FILE)), true);
    assert.equal(existsSync(path.join(home, 'runtime', ...release.dirs.web.split('/'), 'index.html')), true);
    assert.equal(
      existsSync(path.join(home, 'runtime', 'roles', 'deps', manifest.depsKey as string, DEPS_MARKER_FILE)),
      true,
    );
    assert.equal(
      existsSync(path.join(home, 'runtime', 'roles', 'node', manifest.nodeKey as string, NODE_MARKER_FILE)),
      true,
    );
    const releasePath = path.join(home, 'runtime', anchorName, RELEASE_MARKER_FILE);
    assert.equal(statSync(releasePath).mode & 0o777, 0o600);

    const statePath = path.join(home, 'runtime', 'upgrade.json');
    const stateRaw = readJson<Record<string, any>>(statePath);
    assert.deepEqual(
      Object.keys(stateRaw.active).sort(),
      [
        'appVersion',
        'arch',
        'buildId',
        'buildKey',
        'builtAt',
        'depsKey',
        'observedAt',
        'platform',
        'runtimeDir',
      ].sort(),
    );
    assert.equal(stateRaw.active.runtimeDir, `runtime/${anchorName}`);
    assert.equal(stateRaw.active.buildKey, release.releaseBuildKey);
    assert.equal(stateRaw.active.buildId, 'desktop@0.2.4');
    assert.equal(stateRaw.active.appVersion, '0.2.4');
    assert.equal(stateRaw.active.depsKey, manifest.depsKey);
    assert.equal(stateRaw.active.platform, platform);
    assert.equal(stateRaw.active.arch, arch);
    assert.equal(existsSync(path.join(home, 'runtime', 'current')), true);

    // Repeat install reuses published directories and leaves the release marker inode/content intact.
    const releaseIno = statSync(releasePath).ino;
    const past = new Date('2025-03-03T00:00:00.000Z');
    utimesSync(releasePath, past, past);
    const second = await invoke({ HERMIT_ROLE_LAYOUT: '1' }, ['install', stageRoot, '--json']);
    assert.equal(second.code, 0, `${second.stdout.join('\n')}\n${second.stderr.join('\n')}`);
    assert.equal(second.json.ok, true);
    assert.equal(second.json.reused, true);
    assert.equal(statSync(releasePath).ino, releaseIno);
    assert.equal(statSync(releasePath).mtimeMs, past.getTime());
    assert.deepEqual(noTempDirs(path.join(home, 'runtime')), []);

    // F4a off install of a plain stage creates only the legacy tree.
    const plainStage = path.join(dir, 'plain-stage');
    makeStage(plainStage, { platform, arch, roleLayout: false });
    writeStageSums(plainStage);
    const plainHome = path.join(dir, 'plain-home');
    const invokePlain = async (env: NodeJS.ProcessEnv) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const io: Partial<CliIO> = {
        ...defaultCliIO({ PATH: process.env.PATH, HOME: process.env.HOME, HERMIT_DESKTOP_HOME: plainHome, ...env }),
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
        isTty: false,
        confirm: async () => false,
        defaultArchiveRoot: () => '',
      };
      const code = await runCli(['--home', plainHome, '--port', '19992', 'install', plainStage, '--json'], io);
      return { code, json: JSON.parse(stdout.join('\n').trim().split('\n').at(-1) ?? '{}') };
    };
    const plain = await invokePlain({});
    assert.equal(plain.code, 0);
    assert.equal(plain.json.ok, true);
    assert.equal(existsSync(path.join(plainHome, 'runtime', 'roles')), false);
    assert.equal(existsSync(path.join(plainHome, 'runtime', 'api')), false);
    assert.equal(existsSync(path.join(plainHome, 'runtime', 'web')), false);
    assert.equal(existsSync(path.join(plainHome, 'runtime', 'runner')), false);
    assert.ok(typeof plain.json.runtimeDir === 'string' && plain.json.runtimeDir.startsWith('runtime/'));
    assert.equal(plain.json.runtimeDir.split('/').length, 2);
    assert.equal(
      existsSync(
        path.join(plainHome, 'runtime', String(plain.json.runtimeDir).slice('runtime/'.length), RELEASE_MARKER_FILE),
      ),
      false,
    );

    // F4a on rejects an archive without roleKeys with the stable reason and leaves state untouched.
    const rejected = await invoke({ HERMIT_ROLE_LAYOUT: '1' }, ['install', plainStage, '--json']);
    assert.notEqual(rejected.code, 0);
    assert.equal(rejected.json.ok, false);
    assert.equal(rejected.json.code, 'archive_invalid');
    assert.equal(rejected.json.reason, 'role_manifest_missing');
  });
});
