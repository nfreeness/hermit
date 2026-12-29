import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { argValue, platformFor, resolveTargetArch, resolveTargetPlatform } from '../../desktop/scripts/arch.mjs';
import {
  classifyPlatformPackage,
  claudeBinaryName,
  esbuildBinaryRelativePath,
  findForeignPlatformLeftovers,
  isTargetNodePtyPrebuild,
  platformPackageMatchesTarget,
  pnpmEntryPackageName,
  shouldRemovePnpmEntry,
} from '../../desktop/scripts/stage-rules.mjs';
import {
  NODE_MARKER_FILE,
  STAGE_MANIFEST_FILE,
  nodeKeyFor,
  readNodeMarker,
  readStageManifest,
  stageManifest,
} from '../../desktop/scripts/stage-manifest.mjs';

function writeFile(file: string, content: string | Buffer, mode?: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (mode !== undefined) chmodSync(file, mode);
}

function binaryFor(platform: string, arch: string): Buffer {
  if (platform === 'darwin') {
    const buffer = Buffer.alloc(32);
    buffer.writeUInt32LE(0xfeedfacf, 0);
    buffer.writeUInt32LE(arch === 'x64' ? 0x01000007 : 0x0100000c, 4);
    return buffer;
  }
  if (platform === 'linux') {
    const buffer = Buffer.alloc(64);
    buffer.write('\x7fELF', 0, 'latin1');
    buffer[4] = 2;
    buffer[5] = 1;
    buffer.writeUInt16LE(arch === 'x64' ? 62 : 183, 18);
    return buffer;
  }
  const buffer = Buffer.alloc(0x100);
  buffer.write('MZ', 0, 'latin1');
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.write('PE\0\0', 0x80, 'latin1');
  buffer.writeUInt16LE(arch === 'x64' ? 0x8664 : 0xaa64, 0x84);
  return buffer;
}

test('stage rules classify pnpm entries and prune only foreign platform packages', () => {
  assert.equal(
    pnpmEntryPackageName('@anthropic-ai+claude-agent-sdk-darwin-arm64@0.1.0'),
    '@anthropic-ai/claude-agent-sdk-darwin-arm64',
  );
  assert.equal(
    pnpmEntryPackageName('@anthropic-ai/claude-agent-sdk-darwin-arm64@0.1.0'),
    '@anthropic-ai/claude-agent-sdk-darwin-arm64',
  );
  assert.equal(pnpmEntryPackageName('@esbuild+linux-x64@0.25.0'), '@esbuild/linux-x64');
  assert.equal(pnpmEntryPackageName('@rollup+rollup-linux-x64-gnu@4.0.0'), '@rollup/rollup-linux-x64-gnu');
  assert.equal(pnpmEntryPackageName('tsx@4.0.0'), 'tsx');
  assert.equal(pnpmEntryPackageName('@scope/pkg'), '@scope/pkg');

  assert.deepEqual(classifyPlatformPackage('@anthropic-ai+claude-agent-sdk-linux-x64-musl@0.1.0'), {
    family: 'claude-agent-sdk',
    os: 'linux',
    arch: 'x64',
    flavor: 'musl',
  });
  assert.deepEqual(classifyPlatformPackage('@esbuild+darwin-arm64@0.25.0'), {
    family: 'esbuild',
    os: 'darwin',
    arch: 'arm64',
    flavor: '',
  });
  assert.deepEqual(classifyPlatformPackage('@rollup+rollup-win32-x64-msvc@4.0.0'), {
    family: 'rollup',
    os: 'win32',
    arch: 'x64',
    flavor: 'msvc',
  });
  assert.equal(classifyPlatformPackage('tsx@4.0.0'), null);

  // Target entries stay, foreign and musl variants are removed.
  assert.equal(shouldRemovePnpmEntry('@esbuild+darwin-arm64@0.25.0', 'darwin', 'arm64'), false);
  assert.equal(shouldRemovePnpmEntry('@esbuild+darwin-x64@0.25.0', 'darwin', 'arm64'), true);
  assert.equal(shouldRemovePnpmEntry('@esbuild+linux-x64@0.25.0', 'linux', 'x64'), false);
  assert.equal(shouldRemovePnpmEntry('@rollup+rollup-linux-x64-gnu@4.0.0', 'linux', 'x64'), false);
  assert.equal(shouldRemovePnpmEntry('@rollup+rollup-linux-x64-musl@4.0.0', 'linux', 'x64'), true);
  assert.equal(shouldRemovePnpmEntry('@rollup+rollup-win32-x64-msvc@4.0.0', 'win32', 'x64'), false);
  assert.equal(shouldRemovePnpmEntry('@rollup+rollup-win32-x64-gnu@4.0.0', 'win32', 'x64'), true);
  assert.equal(shouldRemovePnpmEntry('@anthropic-ai+claude-agent-sdk-linux-x64@0.1.0', 'linux', 'x64'), false);
  assert.equal(shouldRemovePnpmEntry('@anthropic-ai+claude-agent-sdk-linux-x64-musl@0.1.0', 'linux', 'x64'), true);
  assert.equal(shouldRemovePnpmEntry('@anthropic-ai+claude-agent-sdk-win32-x64@0.1.0', 'win32', 'x64'), false);
  assert.equal(shouldRemovePnpmEntry('tsx@4.0.0', 'darwin', 'arm64'), false);
  assert.equal(platformPackageMatchesTarget(null, 'darwin', 'arm64'), true);

  assert.deepEqual(
    findForeignPlatformLeftovers(
      [
        '@esbuild+darwin-arm64@0.25.0',
        '@img+sharp-linux-x64@1.0.0',
        '@foo+bar-win32-x64-msvc@1.0.0',
        '@img+sharp-darwin-arm64@1.0.0',
        'tsx@4.0.0',
      ],
      'darwin',
      'arm64',
    ),
    ['@img+sharp-linux-x64@1.0.0', '@foo+bar-win32-x64-msvc@1.0.0'],
  );
  assert.equal(isTargetNodePtyPrebuild('darwin-arm64', 'darwin', 'arm64'), true);
  assert.equal(isTargetNodePtyPrebuild('linux-x64', 'darwin', 'arm64'), false);
  assert.equal(esbuildBinaryRelativePath('win32'), 'esbuild.exe');
  assert.equal(esbuildBinaryRelativePath('linux'), 'bin/esbuild');
  assert.equal(claudeBinaryName('win32'), 'claude.exe');
  assert.equal(claudeBinaryName('darwin'), 'claude');
});

test('target platform/arch args only accept host platform and supported archives', () => {
  assert.equal(resolveTargetPlatform([], 'test', 'darwin'), 'darwin');
  assert.equal(resolveTargetPlatform(['--platform=darwin'], 'test', 'darwin'), 'darwin');
  assert.equal(resolveTargetPlatform(['--platform', 'linux'], 'test', 'linux'), 'linux');
  assert.equal(resolveTargetArch([], 'test') === 'arm64' || resolveTargetArch([], 'test') === 'x64', true);
  assert.equal(resolveTargetArch(['--arch=x64'], 'test'), 'x64');
  assert.equal(resolveTargetArch(['--arch', 'arm64'], 'test'), 'arm64');
  assert.equal(platformFor('darwin', 'arm64'), 'darwin-arm64');
  assert.equal(argValue(['--stage-dir=desktop/stage', '--foo'], 'stage-dir'), 'desktop/stage');
  assert.equal(argValue(['--foo'], 'stage-dir'), null);

  const archModule = pathToFileURL(fileURLToPath(new URL('../../desktop/scripts/arch.mjs', import.meta.url))).href;
  const cross = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { resolveTargetPlatform } from '${archModule}'; resolveTargetPlatform(['--platform=linux'], 'test', 'darwin');`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(cross.status, 1);
  assert.match(cross.stderr, /不能在 darwin 上交叉构建 linux/);
  const bogus = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { resolveTargetArch } from '${archModule}'; resolveTargetArch(['--arch=riscv'], 'test');`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(bogus.status, 1);
  assert.match(bogus.stderr, /不支持的架构/);
});

test('stageManifest records version/node fields and keys nodeKey but not node binary content', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hermit-stage-manifest-'));
  try {
    const build = (name: string, nodeVersion = '24.24.0', platform = 'darwin', arch = 'arm64') => {
      const root = path.join(dir, name);
      writeFile(path.join(root, 'server/src/index.ts'), 'console.log(1);\n');
      writeFile(path.join(root, 'server/node_modules/dep/index.js'), 'export const x = 1;\n');
      writeFile(path.join(root, 'web/dist/index.html'), '<!doctype html>');
      const nodeKey = nodeKeyFor(nodeVersion, platform, arch);
      writeFile(
        path.join(root, 'node', NODE_MARKER_FILE),
        JSON.stringify({ format: 1, nodeKey, nodeVersion, platform, arch }),
      );
      writeFile(
        path.join(root, 'node', platform === 'win32' ? 'node.exe' : 'bin/node'),
        binaryFor(platform, arch),
        0o755,
      );
      return root;
    };
    const rootA = build('a');
    assert.deepEqual(readNodeMarker(path.join(rootA, 'node')), {
      format: 1,
      nodeKey: 'node-24.24.0-darwin-arm64',
      nodeVersion: '24.24.0',
      platform: 'darwin',
      arch: 'arm64',
    });
    const manifestA = stageManifest({
      stageRoot: rootA,
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      version: '1.2.3',
      builtAt: '2026-12-29T00:00:00.000Z',
    });
    assert.equal(manifestA.version, '1.2.3');
    assert.equal(manifestA.launcher, 'node');
    assert.equal(manifestA.nodeKey, 'node-24.24.0-darwin-arm64');
    assert.equal(manifestA.nodeVersion, '24.24.0');
    assert.equal(manifestA.builtAt, '2026-12-29T00:00:00.000Z');
    writeFile(path.join(rootA, STAGE_MANIFEST_FILE), JSON.stringify(manifestA));
    assert.deepEqual(readStageManifest(rootA), manifestA);

    // Node binary content does not change buildKey for the same nodeKey.
    writeFile(
      path.join(rootA, 'node', 'bin/node'),
      Buffer.concat([binaryFor('darwin', 'arm64'), Buffer.from('extra')]),
      0o755,
    );
    const manifestA2 = stageManifest({
      stageRoot: rootA,
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      version: '1.2.3',
    });
    assert.equal(manifestA2.buildKey, manifestA.buildKey);
    assert.equal(manifestA2.depsKey, manifestA.depsKey);

    // A different node version changes nodeKey and therefore buildKey.
    const rootB = build('b', '24.24.1');
    const manifestB = stageManifest({
      stageRoot: rootB,
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      version: '1.2.3',
    });
    assert.equal(manifestB.nodeKey, 'node-24.24.1-darwin-arm64');
    assert.notEqual(manifestB.buildKey, manifestA.buildKey);
    assert.equal(manifestB.depsKey, manifestA.depsKey);

    // Marker platform mismatch is rejected.
    const rootC = build('c', '24.24.0', 'linux', 'arm64');
    assert.throws(
      () => stageManifest({ stageRoot: rootC, targetPlatform: 'darwin', targetArch: 'arm64' }),
      /node marker 与目标平台不一致/,
    );

    // Read validation rejects malformed version/node combinations.
    writeFile(path.join(rootA, STAGE_MANIFEST_FILE), JSON.stringify({ ...manifestA, nodeKey: 'bad' }));
    assert.equal(readStageManifest(rootA), null);
    writeFile(path.join(rootA, STAGE_MANIFEST_FILE), JSON.stringify({ ...manifestA, version: 'v1' }));
    assert.equal(readStageManifest(rootA), null);
    writeFile(
      path.join(rootA, STAGE_MANIFEST_FILE),
      JSON.stringify({ ...manifestA, launcher: 'node', nodeKey: 'node-1.0.0-darwin-arm64' }),
    );
    assert.equal(readStageManifest(rootA), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('package-runtime packages a fixture stage without downloading Node', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hermit-package-runtime-'));
  try {
    const desktopPackage = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../desktop/package.json', import.meta.url)), 'utf8'),
    ) as { version: string };
    const platform = process.platform;
    const arch = process.arch;
    const stageRoot = path.join(dir, 'stage 舞台');
    writeFile(path.join(stageRoot, 'server/src/index.ts'), 'console.log("fixture");\n');
    writeFile(path.join(stageRoot, 'server/node_modules/dep/index.js'), 'export const dep = 1;\n');
    writeFile(path.join(stageRoot, 'web/dist/index.html'), '<!doctype html>');
    const nodeKey = nodeKeyFor('24.24.0', platform, arch);
    writeFile(
      path.join(stageRoot, 'node', NODE_MARKER_FILE),
      JSON.stringify({ format: 1, nodeKey, nodeVersion: '24.24.0', platform, arch }),
    );
    writeFile(
      path.join(stageRoot, 'node', platform === 'win32' ? 'node.exe' : 'bin/node'),
      binaryFor(platform, arch),
      platform === 'win32' ? 0o644 : 0o755,
    );
    const manifest = stageManifest({
      stageRoot,
      targetPlatform: platform,
      targetArch: arch,
      version: desktopPackage.version,
    });
    writeFile(path.join(stageRoot, STAGE_MANIFEST_FILE), JSON.stringify(manifest));
    const outputDir = path.join(dir, 'out 产物');
    const script = fileURLToPath(new URL('../../desktop/scripts/package-runtime.mjs', import.meta.url));
    const result = spawnSync(
      process.execPath,
      [
        script,
        '--skip-stage',
        `--platform=${platform}`,
        `--arch=${arch}`,
        `--stage-dir=${stageRoot}`,
        `--output-dir=${outputDir}`,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    const ext = platform === 'win32' ? 'zip' : 'tar.gz';
    const archiveName = `Hermit-runtime-${desktopPackage.version}-${platform}-${arch}.${ext}`;
    const archivePath = path.join(outputDir, archiveName);
    const bytes = readFileSync(archivePath);
    assert.ok(bytes.length > 0);
    assert.match(result.stdout, /体积 \d+ 字节/);
    assert.match(result.stdout, /sha256 [0-9a-f]{64}/);

    // Missing/mismatched marker fails fast.
    writeFile(
      path.join(stageRoot, 'node', NODE_MARKER_FILE),
      JSON.stringify({
        format: 1,
        nodeKey,
        nodeVersion: '24.24.0',
        platform: platform === 'darwin' ? 'linux' : 'darwin',
        arch,
      }),
    );
    const failed = spawnSync(
      process.execPath,
      [
        script,
        '--skip-stage',
        `--platform=${platform}`,
        `--arch=${arch}`,
        `--stage-dir=${stageRoot}`,
        `--output-dir=${outputDir}`,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /Node 平台不符/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
