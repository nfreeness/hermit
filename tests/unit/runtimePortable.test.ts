import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEPS_MARKER_FILE,
  NODE_MARKER_FILE,
  RUNTIME_MARKER_FILE,
  STAGE_MANIFEST_FILE,
  alignRuntimeLinks,
  descriptorFromLayout,
  directStageLayout,
  ensureRuntime,
  ensureRuntimeAsync,
  launchCommand,
  layoutCompatible,
  layoutFromDescriptor,
  layoutFromRuntimeDir,
  layoutIsComplete,
  readNodeMarker,
  readRuntimeMarker,
  isLegacyRuntimeMarker,
  serverDescriptorFromProcess,
  type RuntimeLayout,
} from '../../packages/runtime/src/runtime.ts';
import { nodeKeyFor, stageManifest } from '../../packages/runtime/src/manifest.ts';
import {
  compareRuntime,
  decideRegistration,
  type RuntimeDescriptor,
} from '../../packages/runtime/src/upgradePolicy.ts';

const NODE_VERSION = '24.24.0';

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

interface StageOptions {
  platform?: string;
  arch?: string;
  version?: string;
  node?: boolean;
  manifest?: boolean;
}

function makeStage(root: string, options: StageOptions = {}): void {
  const platform = options.platform ?? 'darwin';
  const arch = options.arch ?? 'arm64';
  writeFile(path.join(root, 'server/src/index.ts'), 'console.log("server");\n');
  writeFile(path.join(root, 'server/src/server-boot.ts'), 'export const boot = 1;\n');
  writeFile(path.join(root, 'server/src/roles/api-main.ts'), 'export const api = 1;\n');
  writeFile(path.join(root, 'server/src/supervisor/main.ts'), 'export const supervisor = 1;\n');
  writeFile(path.join(root, 'server/src/ipc/paths.ts'), 'export const paths = 1;\n');
  writeFile(path.join(root, 'server/package.json'), '{"name":"@hermit/server"}\n');
  writeFile(path.join(root, 'server/node_modules/dep/index.js'), 'export const dep = 1;\n');
  symlinkSync('dep/index.js', path.join(root, 'server/node_modules/linked.js'));
  writeFile(path.join(root, 'web/dist/index.html'), '<!doctype html><title>Hermit</title>');
  if (options.node !== false) {
    const version = NODE_VERSION;
    const nodeDir = path.join(root, 'node');
    const binary = platform === 'win32' ? 'node.exe' : 'bin/node';
    writeFile(path.join(nodeDir, binary), binaryFor(platform, arch), platform === 'win32' ? 0o644 : 0o755);
    writeFile(path.join(nodeDir, 'LICENSE'), 'Node.js license fixture\n');
    writeFile(
      path.join(nodeDir, NODE_MARKER_FILE),
      `${JSON.stringify({
        format: 1,
        nodeKey: nodeKeyFor(version, platform, arch),
        nodeVersion: version,
        platform,
        arch,
      })}\n`,
    );
  }
  if (options.manifest !== false) {
    const manifest = stageManifest({
      stageRoot: root,
      targetPlatform: platform,
      targetArch: arch,
      version: options.version ?? '1.2.3',
    });
    writeFile(path.join(root, STAGE_MANIFEST_FILE), `${JSON.stringify(manifest)}\n`);
  }
}

function withTemp(fn: (dir: string) => Promise<void> | void): Promise<void> | void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hermit-runtime-portable-'));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function nodePath(home: string, platform = 'darwin', arch = 'arm64', version = NODE_VERSION): string {
  return path.join(home, 'runtime', 'node', nodeKeyFor(version, platform, arch));
}

test('ensureRuntime copies stage/node once, shares it, and writes node markers', async () => {
  await withTemp(async (dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot, { version: '1.2.3' });
    // Archive-root files are excluded from the runtime build copy (B3).
    writeFile(path.join(stageRoot, 'hermit'), '#!/bin/sh\n');
    writeFile(path.join(stageRoot, 'hermit.cmd'), '@echo off\n');
    writeFile(path.join(stageRoot, 'VERSION'), '1.2.3\n');
    writeFile(path.join(stageRoot, 'SHA256SUMS'), 'fake\n');

    const layout = ensureRuntime({
      stageRoot,
      home,
      // The stage version is the single version identity source (B4).
      buildId: 'cli@0.0.0',
      platform: 'darwin',
      arch: 'arm64',
    });
    const nodeKey = nodeKeyFor(NODE_VERSION, 'darwin', 'arm64');
    const nodeDir = nodePath(home);
    assert.equal(layout.launcher, 'node');
    assert.equal(layout.nodeKey, nodeKey);
    assert.equal(layout.nodeVersion, NODE_VERSION);
    assert.equal(layout.nodeBinary, path.join(nodeDir, 'bin', 'node'));
    assert.equal(layout.buildId, 'desktop@1.2.3');
    assert.equal(layout.runtimeDir, `runtime/${path.basename(layout.buildDir)}`);
    assert.equal(existsSync(path.join(nodeDir, 'bin', 'node')), true);
    assert.equal(existsSync(path.join(nodeDir, 'LICENSE')), true);
    assert.equal(statSync(path.join(nodeDir, 'bin', 'node')).mode & 0o111, 0o111);
    assert.deepEqual(readNodeMarker(nodeDir), {
      format: 1,
      nodeKey,
      nodeVersion: NODE_VERSION,
      platform: 'darwin',
      arch: 'arm64',
    });
    const marker = readRuntimeMarker(layout.buildDir);
    assert.ok(marker && isLegacyRuntimeMarker(marker));
    assert.equal(marker.launcher, 'node');
    assert.equal(marker.nodeKey, nodeKey);
    assert.equal(marker.nodeVersion, NODE_VERSION);
    assert.equal(marker.buildId, 'desktop@1.2.3');

    // The build copy includes the supervisor/API role entry trees.
    for (const relative of [
      'server/src/server-boot.ts',
      'server/src/roles/api-main.ts',
      'server/src/supervisor/main.ts',
      'server/src/ipc/paths.ts',
    ]) {
      assert.equal(existsSync(path.join(layout.buildDir, relative)), true, `${relative} must be copied`);
    }
    // The build copy excludes node/, stage manifest and archive root files.
    for (const excluded of ['node', STAGE_MANIFEST_FILE, 'hermit', 'hermit.cmd', 'VERSION', 'SHA256SUMS']) {
      assert.equal(existsSync(path.join(layout.buildDir, excluded)), false, `${excluded} must be excluded`);
    }
    assert.equal(layoutIsComplete(layout), true);
    assert.equal(layoutCompatible(layout, 'darwin', 'arm64'), true);
    assert.equal(layoutCompatible(layout, 'darwin', 'x64'), false);
    assert.equal(layoutCompatible(layout, 'linux', 'arm64'), false);

    // Reuse path: node and build are not copied again, but the marker is
    // touched so GC grace recognizes the runtime as recently used.
    const nodeMtime = statSync(path.join(nodeDir, 'bin', 'node')).mtimeMs;
    const markerFile = path.join(layout.buildDir, RUNTIME_MARKER_FILE);
    const oldMarkerTime = new Date(Date.now() - 24 * 60 * 60 * 1000);
    utimesSync(markerFile, oldMarkerTime, oldMarkerTime);
    const second = await ensureRuntimeAsync({
      stageRoot,
      home,
      buildId: 'desktop@1.2.3',
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.equal(second.buildDir, layout.buildDir);
    assert.equal(second.nodeBinary, layout.nodeBinary);
    assert.equal(statSync(path.join(nodeDir, 'bin', 'node')).mtimeMs, nodeMtime);
    assert.ok(
      statSync(markerFile).mtimeMs > oldMarkerTime.getTime() + 60 * 60 * 1000,
      'reuse refreshes the runtime marker mtime for GC grace',
    );
    assert.equal(existsSync(path.join(home, 'runtime', 'deps', layout.depsKey, DEPS_MARKER_FILE)), true);
    assert.equal(fsLinkIsSymlink(path.join(home, 'runtime', 'current')), true);
    assert.equal(fsLinkIsSymlink(path.join(home, 'runtime', 'node', 'current')), true);
  });
});

function fsLinkIsSymlink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

test('nodeKey changes buildKey and a shared node runtime is reused by a new build', () => {
  withTemp((dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot, { version: '1.2.3' });
    const first = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.2.3', platform: 'darwin', arch: 'arm64' });
    const nodeDir = nodePath(home);
    const nodeMtime = statSync(path.join(nodeDir, 'bin', 'node')).mtimeMs;

    writeFile(path.join(stageRoot, 'server/src/index.ts'), 'console.log("v2");\n');
    const manifestPath = path.join(stageRoot, STAGE_MANIFEST_FILE);
    writeFile(
      manifestPath,
      `${JSON.stringify(
        stageManifest({
          stageRoot,
          targetPlatform: 'darwin',
          targetArch: 'arm64',
          version: '1.2.3',
        }),
      )}\n`,
    );
    const second = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.2.3', platform: 'darwin', arch: 'arm64' });
    assert.notEqual(second.buildDir, first.buildDir);
    assert.equal(second.nodeKey, first.nodeKey);
    assert.equal(statSync(path.join(nodeDir, 'bin', 'node')).mtimeMs, nodeMtime);
    assert.equal(second.launcher, 'node');

    // The legacy formula without nodeKey yields a different buildKey for the
    // same non-node tree.
    const legacyStage = path.join(dir, 'legacy');
    makeStage(legacyStage, { node: false, version: '1.2.3' });
    const legacy = stageManifest({ stageRoot: legacyStage, targetPlatform: 'darwin', targetArch: 'arm64' });
    const withNodeStage = path.join(dir, 'with-node');
    makeStage(withNodeStage, { node: true, version: '1.2.3' });
    const withNode = stageManifest({ stageRoot: withNodeStage, targetPlatform: 'darwin', targetArch: 'arm64' });
    assert.equal(withNode.launcher, 'node');
    assert.equal(legacy.launcher, undefined);
    assert.notEqual(withNode.buildKey, legacy.buildKey);
    assert.equal(withNode.depsKey, legacy.depsKey);
  });
});

test('ensureRuntime rejects incompatible/missing stage node and never overwrites an invalid existing dir', async () => {
  await withTemp(async (dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot, { version: '1.2.3' });

    // Existing but corrupt node dir.
    const nodeDir = nodePath(home);
    writeFile(path.join(nodeDir, 'sentinel.txt'), 'keep\n');
    writeFile(
      path.join(nodeDir, NODE_MARKER_FILE),
      `${JSON.stringify({ format: 1, nodeKey: 'bad', nodeVersion: NODE_VERSION, platform: 'darwin', arch: 'arm64' })}\n`,
    );
    const before = readFileSync(path.join(nodeDir, NODE_MARKER_FILE), 'utf8');
    assert.throws(
      () => ensureRuntime({ stageRoot, home, buildId: 'desktop@1.2.3', platform: 'darwin', arch: 'arm64' }),
      (error: unknown) => (error as { code?: string }).code === 'runtime_node_incompatible',
    );
    assert.equal(readFileSync(path.join(nodeDir, NODE_MARKER_FILE), 'utf8'), before);
    assert.equal(readFileSync(path.join(nodeDir, 'sentinel.txt'), 'utf8'), 'keep\n');
    rmSync(nodeDir, { recursive: true, force: true });

    // Wrong target marker in stage.
    writeFile(
      path.join(stageRoot, 'node', NODE_MARKER_FILE),
      `${JSON.stringify({
        format: 1,
        nodeKey: nodeKeyFor(NODE_VERSION, 'linux', 'arm64'),
        nodeVersion: NODE_VERSION,
        platform: 'linux',
        arch: 'arm64',
      })}\n`,
    );
    writeFile(
      path.join(stageRoot, STAGE_MANIFEST_FILE),
      `${JSON.stringify({ format: 1, depsKey: 'deps-1234', buildKey: 'build-1234', version: '1.2.3', launcher: 'node', nodeKey: nodeKeyFor(NODE_VERSION, 'linux', 'arm64'), nodeVersion: NODE_VERSION })}\n`,
    );
    await assert.rejects(
      () => ensureRuntimeAsync({ stageRoot, home, buildId: 'desktop@1.2.3', platform: 'darwin', arch: 'arm64' }),
      (error: unknown) => (error as { code?: string }).code === 'runtime_node_incompatible',
    );

    // Manifest requiring node but stage/node missing.
    writeFile(
      path.join(stageRoot, STAGE_MANIFEST_FILE),
      `${JSON.stringify({ format: 1, depsKey: 'deps-1234', buildKey: 'build-1234', version: '1.2.3', launcher: 'node', nodeKey: nodeKeyFor(NODE_VERSION, 'darwin', 'arm64'), nodeVersion: NODE_VERSION })}\n`,
    );
    rmSync(path.join(stageRoot, 'node'), { recursive: true, force: true });
    assert.throws(
      () => ensureRuntime({ stageRoot, home, buildId: 'desktop@1.2.3', platform: 'darwin', arch: 'arm64' }),
      (error: unknown) => (error as { code?: string }).code === 'runtime_node_missing',
    );

    // Wrong binary format.
    const badStage = path.join(dir, 'bad-stage');
    makeStage(badStage, { version: '1.2.3' });
    writeFile(path.join(badStage, 'node', 'bin', 'node'), Buffer.from('not-macho'), 0o755);
    assert.throws(
      () =>
        ensureRuntime({
          stageRoot: badStage,
          home: path.join(dir, 'home2'),
          buildId: 'desktop@1.2.3',
          platform: 'darwin',
          arch: 'arm64',
        }),
      (error: unknown) => (error as { code?: string }).code === 'runtime_node_incompatible',
    );
  });
});

test('rollback stage without node stays Electron and old markers default to electron', () => {
  withTemp((dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot, { node: false });
    // Legacy stage manifest without version and launcher.
    writeFile(
      path.join(stageRoot, STAGE_MANIFEST_FILE),
      JSON.stringify({ format: 1, depsKey: 'depslegacy01', buildKey: 'buildlegacy01' }),
    );
    const layout = ensureRuntime({ stageRoot, home, buildId: 'desktop@0.2.2', platform: 'darwin', arch: 'arm64' });
    assert.equal(layout.launcher, 'electron');
    assert.equal(layout.nodeKey, undefined);
    assert.equal(layout.nodeBinary, undefined);
    assert.equal(layout.buildId, 'desktop@0.2.2');
    const marker = readRuntimeMarker(layout.buildDir);
    assert.ok(marker && isLegacyRuntimeMarker(marker));
    assert.equal(marker.launcher, 'electron');
    assert.equal(layoutIsComplete(layout), true);
    assert.equal(layoutCompatible(layout, 'darwin', 'arm64'), true);
  });
});

test('directStageLayout uses stage/node when it matches the host and falls back to Electron', () => {
  withTemp((dir) => {
    const nodeStage = path.join(dir, 'node-stage');
    makeStage(nodeStage, { version: '1.2.3', platform: process.platform, arch: process.arch });
    const layout = directStageLayout(path.join(nodeStage, 'server'), 'cli@0.0.0');
    assert.equal(layout.launcher, 'node');
    assert.equal(layout.nodeKey, nodeKeyFor(NODE_VERSION, process.platform, process.arch));
    assert.equal(layout.nodeVersion, NODE_VERSION);
    assert.equal(
      layout.nodeBinary,
      path.join(nodeStage, 'node', process.platform === 'win32' ? 'node.exe' : 'bin/node'),
    );
    assert.equal(layout.buildId, 'desktop@1.2.3');

    const legacyStage = path.join(dir, 'legacy-stage');
    makeStage(legacyStage, { node: false });
    writeFile(
      path.join(legacyStage, STAGE_MANIFEST_FILE),
      JSON.stringify({ format: 1, depsKey: 'depslegacy01', buildKey: 'buildlegacy01' }),
    );
    const legacy = directStageLayout(path.join(legacyStage, 'server'), 'desktop@0.2.2');
    assert.equal(legacy.launcher, 'electron');
    assert.equal(legacy.nodeBinary, undefined);
    assert.equal(legacy.buildId, 'desktop@0.2.2');

    // Invalid node marker falls back to Electron.
    const badStage = path.join(dir, 'bad-stage');
    makeStage(badStage, { version: '1.2.3' });
    writeFile(path.join(badStage, 'node', NODE_MARKER_FILE), '{"format":1}\n');
    assert.equal(directStageLayout(path.join(badStage, 'server'), 'desktop@1.2.3').launcher, 'electron');
  });
});

test('layoutIsComplete and layoutCompatible reject mismatched marker, directory and node data', () => {
  withTemp((dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot, { version: '1.2.3' });
    const layout = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.2.3', platform: 'darwin', arch: 'arm64' });
    assert.equal(layoutIsComplete(layout), true);

    // Directory name mismatch (runtimeDir points elsewhere).
    const name = path.basename(layout.buildDir);
    assert.equal(layoutIsComplete({ ...layout, runtimeDir: `runtime/${name}-wrong` }), false);
    // buildKey mismatch.
    assert.equal(layoutIsComplete({ ...layout, buildKey: 'otherkey1234' }), false);
    // Missing node runtime marker/binary.
    const nodeDir = nodePath(home);
    const backupMarker = readFileSync(path.join(nodeDir, NODE_MARKER_FILE));
    rmSync(path.join(nodeDir, NODE_MARKER_FILE));
    assert.equal(layoutIsComplete(layout), false);
    assert.equal(layoutFromRuntimeDir(home, `runtime/${name}`, { platform: 'darwin', arch: 'arm64' }), null);
    writeFile(path.join(nodeDir, NODE_MARKER_FILE), backupMarker);

    // Wrong node platform in runtime marker.
    writeFile(
      path.join(nodeDir, NODE_MARKER_FILE),
      JSON.stringify({
        format: 1,
        nodeKey: layout.nodeKey,
        nodeVersion: NODE_VERSION,
        platform: 'linux',
        arch: 'arm64',
      }),
    );
    assert.equal(layoutIsComplete(layout), false);
    writeFile(path.join(nodeDir, NODE_MARKER_FILE), backupMarker);

    // Changed marker buildId invalidates layout and descriptor restore.
    const layoutMarkerPath = path.join(layout.buildDir, RUNTIME_MARKER_FILE);
    const layoutMarker = JSON.parse(readFileSync(layoutMarkerPath, 'utf8'));
    writeFile(layoutMarkerPath, JSON.stringify({ ...layoutMarker, buildId: 'desktop@9.9.9' }));
    assert.equal(layoutIsComplete(layout), false);
    const descriptor = descriptorFromLayout(layout, home);
    assert.equal(layoutFromDescriptor(home, descriptor, { platform: 'darwin', arch: 'arm64' }), null);
    writeFile(layoutMarkerPath, JSON.stringify(layoutMarker));
    assert.ok(layoutFromDescriptor(home, descriptor, { platform: 'darwin', arch: 'arm64' }));

    // Descriptor platform/arch mismatch is rejected.
    assert.equal(layoutFromDescriptor(home, descriptor, { platform: 'linux', arch: 'arm64' }), null);
    assert.equal(layoutFromDescriptor(home, descriptor, { platform: 'darwin', arch: 'x64' }), null);

    // Node platform/arch mismatch: copy layout object with other requested platform.
    assert.equal(layoutCompatible({ ...layout, platform: 'linux' }, 'linux', 'arm64'), false);
  });
});

test('launchCommand uses Node without ELECTRON_RUN_AS_NODE and keeps Electron for old layouts', () => {
  withTemp((dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot, { version: '1.2.3' });
    const nodeLayout = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.2.3', platform: 'darwin', arch: 'arm64' });
    const baseHost = {
      env: {
        PATH: '/usr/bin',
        HOME: '/Users/test',
        ELECTRON_RUN_AS_NODE: '1',
        HERMIT_TOKEN: 'secret-token',
        HERMIT_STATE_DIR: '/tmp/old-state',
        HERMIT_ALLOWED_SOURCES: 'lan',
        PLATFORM_ITEM: 'keep',
      },
      envPath: '/login/bin',
      port: 8787,
      stateDir: '/home/user/.hermit-ai',
      configFile: '/home/user/.hermit-ai/config.json',
      logFile: '/home/user/.hermit-ai/logs/server.log',
      buildId: 'desktop@1.2.3',
      execPath: '/Applications/Hermit.app/Contents/MacOS/Hermit',
    };
    const nodeCommand = launchCommand(nodeLayout, { ...baseHost, owner: 'cli' });
    assert.equal(nodeCommand.executable, nodeLayout.nodeBinary);
    assert.deepEqual(nodeCommand.args, ['--import', 'tsx', nodeLayout.entry, '--role=supervisor']);
    assert.equal(nodeCommand.cwd, nodeLayout.serverDir);
    assert.equal(nodeCommand.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(nodeCommand.env.HERMIT_TOKEN, undefined);
    assert.equal(nodeCommand.env.HERMIT_STATE_DIR, baseHost.stateDir);
    assert.equal(nodeCommand.env.HERMIT_CONFIG_FILE, baseHost.configFile);
    assert.equal(nodeCommand.env.PORT, '8787');
    assert.equal(nodeCommand.env.HOST, '::');
    assert.equal(nodeCommand.env.HERMIT_OWNER, 'cli');
    assert.equal(nodeCommand.env.HERMIT_KEEP_AWAKE, '1');
    assert.equal(nodeCommand.env.HERMIT_BUILD_ID, 'desktop@1.2.3');
    assert.equal(nodeCommand.env.HERMIT_LOG_FILE, baseHost.logFile);
    assert.equal(nodeCommand.env.HERMIT_RUNTIME_BUILD_KEY, nodeLayout.buildKey);
    assert.equal(nodeCommand.env.PATH, '/login/bin');
    assert.equal(nodeCommand.env.HERMIT_ALLOWED_SOURCES, 'lan');
    assert.equal(nodeCommand.env.PLATFORM_ITEM, 'keep');

    const electronLayout: RuntimeLayout = { ...nodeLayout, launcher: 'electron', nodeBinary: undefined };
    const electronCommand = launchCommand(electronLayout, baseHost);
    assert.equal(electronCommand.executable, baseHost.execPath);
    assert.deepEqual(electronCommand.args, ['--import', 'tsx', electronLayout.entry, '--role=supervisor']);
    assert.equal(electronCommand.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(electronCommand.env.HERMIT_OWNER, 'desktop');

    for (const override of [{ owner: 'cli' }, { allowElectron: false }]) {
      assert.throws(
        () => launchCommand(electronLayout, { ...baseHost, ...override }),
        (error: unknown) => (error as { code?: string }).code === 'runtime_launcher_unavailable',
      );
    }
    const missing = { ...nodeLayout, nodeBinary: path.join(dir, 'missing-node') };
    assert.throws(
      () => launchCommand(missing, baseHost),
      (error: unknown) => (error as { code?: string }).code === 'runtime_node_missing',
    );
  });
});

test('alignRuntimeLinks updates current and node/current atomically and keeps old links on failure', () => {
  withTemp((dir) => {
    const runtimeRoot = path.join(dir, 'runtime');
    const buildA = path.join(runtimeRoot, 'desktop@1.0.0-darwin-arm64-keyA');
    const buildB = path.join(runtimeRoot, 'desktop@1.1.0-darwin-arm64-keyB');
    const nodeA = path.join(runtimeRoot, 'node', 'node-24.24.0-darwin-arm64');
    const nodeB = path.join(runtimeRoot, 'node', 'node-24.24.1-darwin-arm64');
    for (const dir of [buildA, buildB, nodeA, nodeB, path.join(runtimeRoot, 'node')]) {
      mkdirSync(dir, { recursive: true });
    }
    const layout = (buildDir: string, nodeKey: string): RuntimeLayout => ({
      root: runtimeRoot,
      buildDir,
      serverDir: path.join(buildDir, 'server'),
      webDir: path.join(buildDir, 'web', 'dist'),
      entry: path.join(buildDir, 'server', 'src', 'index.ts'),
      buildKey: 'buildkey1234',
      depsKey: 'deps-1234',
      buildId: 'desktop@1.0.0',
      launcher: 'node',
      nodeKey,
      nodeVersion: '24.24.0',
      platform: 'darwin',
      arch: 'arm64',
      runtimeDir: `runtime/${path.basename(buildDir)}`,
    });
    const logs: Array<{ msg: string; data?: Record<string, unknown> }> = [];
    const log = (msg: string, data?: Record<string, string | number | boolean | null | undefined>) =>
      logs.push({ msg, data });
    const first = alignRuntimeLinks(layout(buildA, 'node-24.24.0-darwin-arm64'), { platform: 'darwin', log });
    assert.deepEqual(first.updated.sort(), ['current', 'node-current']);
    assert.equal(readlinkSync(path.join(runtimeRoot, 'current')), path.basename(buildA));
    assert.equal(readlinkSync(path.join(runtimeRoot, 'node', 'current')), 'node-24.24.0-darwin-arm64');
    assert.equal(realpathSync(path.join(runtimeRoot, 'current')), realpathSync(buildA));
    assert.equal(logs.filter((entry) => entry.msg === 'runtime_link_updated').length, 2);

    const second = alignRuntimeLinks(layout(buildA, 'node-24.24.0-darwin-arm64'), { platform: 'darwin', log });
    assert.deepEqual(second.skipped.sort(), ['current', 'node-current']);
    assert.equal(second.updated.length, 0);

    const third = alignRuntimeLinks(layout(buildB, 'node-24.24.1-darwin-arm64'), { platform: 'darwin', log });
    assert.equal(third.failed.length, 0);
    assert.equal(readlinkSync(path.join(runtimeRoot, 'current')), path.basename(buildB));

    // A failed link update keeps the previous link and logs once.
    let failedLogs = 0;
    const failed = alignRuntimeLinks(layout(buildA, 'node-24.24.0-darwin-arm64'), {
      platform: 'darwin',
      log: (msg, data) => {
        if (msg === 'runtime_link_update_failed') failedLogs += 1;
        log(msg, data);
      },
      createLink: () => {
        const error = new Error('denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      },
      retries: 2,
      retryDelayMs: 0,
    });
    assert.equal(failed.failed.length, 2);
    assert.equal(failed.failed[0]?.reason, 'EACCES');
    assert.equal(failedLogs, 2);
    assert.equal(readlinkSync(path.join(runtimeRoot, 'current')), path.basename(buildB));
    assert.equal(readlinkSync(path.join(runtimeRoot, 'node', 'current')), 'node-24.24.1-darwin-arm64');
  });
});

test('alignRuntimeLinks Windows junction path creates a new link and retries replacement', () => {
  withTemp((dir) => {
    const runtimeRoot = path.join(dir, 'runtime');
    const buildA = path.join(runtimeRoot, 'desktop@1.0.0-darwin-arm64-keyA');
    const buildB = path.join(runtimeRoot, 'desktop@1.1.0-darwin-arm64-keyB');
    mkdirSync(buildA, { recursive: true });
    mkdirSync(buildB, { recursive: true });
    const link = path.join(runtimeRoot, 'current');
    // Simulate win32 junction semantics with POSIX directory symlinks and an
    // injected rename that fails once on the final replacement.
    const createLink = ((target: string, at: string, type?: Parameters<typeof symlinkSync>[2]) =>
      symlinkSync(target, at, type === 'junction' ? 'dir' : type)) as typeof symlinkSync;
    symlinkSync(buildA, link, 'dir');
    const layout = (buildDir: string): RuntimeLayout => ({
      root: runtimeRoot,
      buildDir,
      serverDir: path.join(buildDir, 'server'),
      webDir: path.join(buildDir, 'web', 'dist'),
      entry: path.join(buildDir, 'server', 'src', 'index.ts'),
      buildKey: 'buildkey1234',
      depsKey: 'deps-1234',
      buildId: 'desktop@1.0.0',
      launcher: 'electron',
      platform: 'win32',
      arch: 'x64',
      runtimeDir: `runtime/${path.basename(buildDir)}`,
    });
    let failures = 1;
    const result = alignRuntimeLinks(layout(buildB), {
      platform: 'win32',
      createLink,
      rename: (from, to) => {
        if (failures > 0 && to === link && String(from).includes('.tmp-') && !String(from).endsWith('.old')) {
          failures -= 1;
          const error = new Error('busy') as NodeJS.ErrnoException;
          error.code = 'EPERM';
          throw error;
        }
        renameSync(from, to);
      },
      retries: 3,
      retryDelayMs: 0,
    });
    assert.deepEqual(result.updated, ['current']);
    assert.equal(realpathSync(link), realpathSync(buildB));

    // Permanent replacement failure keeps the old link.
    failures = Number.POSITIVE_INFINITY;
    const failed = alignRuntimeLinks(layout(buildA), {
      platform: 'win32',
      createLink,
      rename: (from, to) => {
        if (failures > 0 && to === link && String(from).includes('.tmp-') && !String(from).endsWith('.old')) {
          const error = new Error('busy') as NodeJS.ErrnoException;
          error.code = 'EPERM';
          throw error;
        }
        renameSync(from, to);
      },
      retries: 2,
      retryDelayMs: 0,
    });
    assert.equal(failed.failed.length, 1);
    assert.equal(realpathSync(link), realpathSync(buildB));
  });
});

test('serverDescriptorFromProcess resolves runtime/current and versioned paths with spaces/Chinese', () => {
  withTemp((dir) => {
    const home = path.join(dir, 'home 空格 中文');
    const stageRoot = path.join(dir, 'stage');
    makeStage(stageRoot, { version: '1.2.3' });
    const layout = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.2.3', platform: 'darwin', arch: 'arm64' });
    const versioned = serverDescriptorFromProcess(home, `/fake/node --import tsx "${layout.entry}"`);
    assert.deepEqual(versioned, descriptorFromLayout(layout, home));

    const viaCurrent = serverDescriptorFromProcess(
      home,
      `/fake/node --import tsx ${path.join(home, 'runtime', 'current', 'server', 'src', 'index.ts')}`,
    );
    assert.deepEqual(viaCurrent, descriptorFromLayout(layout, home));
    assert.equal(viaCurrent?.runtimeDir, `runtime/${path.basename(layout.buildDir)}`);

    const quotedCurrent = serverDescriptorFromProcess(
      home,
      `"/fake/node" --import tsx "${path.join(home, 'runtime', 'current', 'server', 'src', 'index.ts')}"`,
    );
    assert.deepEqual(quotedCurrent, descriptorFromLayout(layout, home));
    assert.equal(serverDescriptorFromProcess(home, '/remote/other/server/src/index.ts'), null);
  });
});

test('buildId from stage version yields consistent compareRuntime and no automatic downgrade', () => {
  withTemp((dir) => {
    const make = (version: string, change: string) => {
      const stageRoot = path.join(dir, `stage-${version}-${change}`);
      const home = path.join(dir, `home-${version}-${change}`);
      makeStage(stageRoot, { version });
      writeFile(path.join(stageRoot, 'server/src/index.ts'), `console.log("${version}-${change}");\n`);
      writeFile(
        path.join(stageRoot, STAGE_MANIFEST_FILE),
        `${JSON.stringify(stageManifest({ stageRoot, targetPlatform: 'darwin', targetArch: 'arm64', version }))}\n`,
      );
      return ensureRuntime({ stageRoot, home, buildId: 'cli@ignored', platform: 'darwin', arch: 'arm64' });
    };
    const older = make('1.0.0', 'a');
    const newer = make('1.1.0', 'b');
    const sameVersionNewBuild = make('1.1.0', 'c');
    const dOlder = descriptorFromLayout(older, path.dirname(path.dirname(older.buildDir)));
    const dNewer = descriptorFromLayout(newer, path.dirname(path.dirname(newer.buildDir)));
    const dSameNew = descriptorFromLayout(
      sameVersionNewBuild,
      path.dirname(path.dirname(sameVersionNewBuild.buildDir)),
    );
    assert.equal(dOlder.buildId, 'desktop@1.0.0');
    assert.equal(dOlder.appVersion, '1.0.0');
    assert.equal(dNewer.buildId, 'desktop@1.1.0');
    assert.equal(dNewer.appVersion, '1.1.0');
    assert.equal(compareRuntime(dNewer, dOlder), 'newer');
    assert.equal(compareRuntime(dOlder, dNewer), 'older');
    assert.equal(compareRuntime(dNewer, { ...dNewer }), 'same');
    assert.equal(compareRuntime({ ...dNewer, buildId: undefined, appVersion: undefined }, dOlder), 'unknown');
    assert.equal(compareRuntime(dSameNew, dNewer), compareRuntime(dSameNew, dNewer));
    // Same version, different buildKey: builtAt missing sorts as unknown/older
    // per existing policy, never automatically "newer".
    assert.notEqual(compareRuntime(dSameNew, dNewer), 'newer');

    const state = { version: 1 as const, active: null, pending: null };
    const now = '2026-12-29T00:00:00.000Z';
    const registeredBy = { appVersion: '1.0.0', pid: 123 };
    const olderDecision = decideRegistration({ own: dOlder, observed: dNewer, state, now, registeredBy });
    assert.equal(olderDecision.relation, 'older');
    assert.equal(olderDecision.action, 'skip');
    assert.equal(olderDecision.registered, false);
    assert.equal(olderDecision.state.pending, null);

    const newerDecision = decideRegistration({ own: dNewer, observed: dOlder, state, now, registeredBy });
    assert.equal(newerDecision.relation, 'newer');
    assert.equal(newerDecision.action, 'register');
    assert.equal(newerDecision.registered, true);
    assert.equal(newerDecision.state.pending?.target.buildId, 'desktop@1.1.0');
  });
});

test('layoutFromRuntimeDir rejects unknown and incomplete runtime dirs', () => {
  withTemp((dir) => {
    const home = path.join(dir, 'home');
    mkdirSync(path.join(home, 'runtime'), { recursive: true });
    assert.equal(layoutFromRuntimeDir(home, 'runtime/../evil'), null);
    assert.equal(layoutFromRuntimeDir(home, 'runtime/missing'), null);
    const buildDir = path.join(home, 'runtime', 'desktop@1.0.0-darwin-arm64-key');
    mkdirSync(path.join(buildDir, 'server', 'src'), { recursive: true });
    writeFile(path.join(buildDir, 'server/src/index.ts'), 'x\n');
    writeFile(path.join(buildDir, 'web/dist/index.html'), 'x\n');
    writeFile(
      path.join(buildDir, RUNTIME_MARKER_FILE),
      JSON.stringify({ format: 1, buildKey: 'abc12345', depsKey: 'deps1234' }),
    );
    const descriptor: RuntimeDescriptor = {
      buildKey: 'abc12345',
      depsKey: 'deps1234',
      runtimeDir: 'runtime/desktop@1.0.0-darwin-arm64-key',
      platform: process.platform,
      arch: process.arch,
    };
    // Missing server/node_modules means layoutFromRuntimeDir returns null.
    assert.equal(layoutFromRuntimeDir(home, descriptor.runtimeDir as string), null);
    assert.equal(layoutFromDescriptor(home, descriptor), null);
  });
});
