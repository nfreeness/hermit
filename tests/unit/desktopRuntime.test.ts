import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEPS_MARKER_FILE,
  RUNTIME_MARKER_FILE,
  STAGE_MANIFEST_FILE,
  directStageLayout,
  ensureRuntime,
  linkNodeModules,
  mapSymlinkTarget,
  readStageManifest,
  resolveStageManifest,
} from '../../desktop/electron/runtime.ts';
import { normalizedLinkTarget, stageManifest } from '../../desktop/scripts/stage-manifest.mjs';

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function makeStage(root: string, options: { manifest?: { depsKey: string; buildKey: string } | null } = {}): void {
  writeFile(path.join(root, 'server', 'src', 'index.ts'), 'console.log("server");\n');
  writeFile(path.join(root, 'server', 'package.json'), '{"name":"@hermit/server"}\n');
  writeFile(path.join(root, 'server', 'node_modules', 'dep', 'index.js'), 'export const dep = 1;\n');
  fs.symlinkSync('dep/index.js', path.join(root, 'server', 'node_modules', 'linked.js'));
  writeFile(path.join(root, 'web', 'dist', 'index.html'), '<!doctype html><title>Hermit</title>');
  if (options.manifest !== null) {
    writeFile(
      path.join(root, STAGE_MANIFEST_FILE),
      `${JSON.stringify({
        format: 1,
        depsKey: options.manifest?.depsKey ?? 'deps-key-1234567890',
        buildKey: options.manifest?.buildKey ?? 'build-key-1234567890',
      })}\n`,
    );
  }
}

function withTemp(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-runtime-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function collectSymlinks(root: string): Array<{ file: string; target: string }> {
  const links: Array<{ file: string; target: string }> = [];
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const stats = fs.lstatSync(full);
      if (stats.isSymbolicLink()) {
        links.push({ file: full, target: fs.readlinkSync(full) });
      } else if (stats.isDirectory()) {
        visit(full);
      }
    }
  };
  visit(root);
  return links;
}

test('copies the staged runtime into the state directory and shares deps', () => {
  withTemp((dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot);

    const layout = ensureRuntime({
      stageRoot,
      home,
      buildId: 'desktop@1.0.0',
      platform: 'darwin',
      arch: 'arm64',
    });

    assert.ok(layout.buildDir.startsWith(path.join(home, 'runtime')));
    assert.notEqual(layout.serverDir, path.join(stageRoot, 'server'));
    assert.equal(fs.existsSync(layout.entry), true);
    assert.equal(fs.existsSync(path.join(layout.webDir, 'index.html')), true);
    assert.equal(
      fs.readFileSync(path.join(layout.serverDir, 'node_modules', 'dep', 'index.js'), 'utf8'),
      'export const dep = 1;\n',
    );
    assert.equal(
      fs.readFileSync(path.join(layout.serverDir, 'node_modules', 'linked.js'), 'utf8'),
      'export const dep = 1;\n',
    );
    assert.equal(fs.lstatSync(path.join(layout.serverDir, 'node_modules')).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(layout.buildDir, RUNTIME_MARKER_FILE)), true);
    assert.equal(fs.existsSync(path.join(home, 'runtime', 'deps', layout.depsKey, DEPS_MARKER_FILE)), true);
    // The source stage stays untouched.
    assert.equal(fs.existsSync(path.join(stageRoot, 'server', 'src', 'index.ts')), true);
  });
});

test('reuses a ready runtime without copying again', () => {
  withTemp((dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot);

    const first = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });
    const entryInode = fs.statSync(first.entry).ino;
    const marker = path.join(first.buildDir, RUNTIME_MARKER_FILE);
    const oldMarkerTime = new Date(Date.now() - 24 * 60 * 60 * 1000);
    fs.utimesSync(marker, oldMarkerTime, oldMarkerTime);
    const second = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });

    assert.equal(second.buildDir, first.buildDir);
    assert.equal(fs.statSync(second.entry).ino, entryInode);
    assert.ok(fs.statSync(marker).mtimeMs > oldMarkerTime.getTime() + 60 * 60 * 1000);
    assert.equal(
      fs.readFileSync(path.join(second.serverDir, 'node_modules', 'dep', 'index.js'), 'utf8'),
      'export const dep = 1;\n',
    );
  });
});

test('a new build key keeps the old runtime and reuses the dependency copy', () => {
  withTemp((dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot);

    const first = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });
    writeFile(path.join(stageRoot, 'server', 'src', 'index.ts'), 'console.log("v2");\n');
    writeFile(
      path.join(stageRoot, STAGE_MANIFEST_FILE),
      `${JSON.stringify({ format: 1, depsKey: first.depsKey, buildKey: 'build-key-second-000' })}\n`,
    );
    const second = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });

    assert.notEqual(second.buildDir, first.buildDir);
    assert.equal(fs.existsSync(first.entry), true);
    assert.equal(fs.readFileSync(second.entry, 'utf8'), 'console.log("v2");\n');

    const depsDirs = fs.readdirSync(path.join(home, 'runtime', 'deps'));
    assert.deepEqual(depsDirs, [first.depsKey]);
    assert.equal(
      fs.realpathSync(path.join(first.serverDir, 'node_modules')),
      fs.realpathSync(path.join(second.serverDir, 'node_modules')),
    );
  });
});

test('a missing or invalid manifest falls back to a deterministic content key', () => {
  withTemp((dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot, { manifest: null });

    const first = resolveStageManifest(stageRoot, 'darwin', 'arm64');
    const second = resolveStageManifest(stageRoot, 'darwin', 'arm64');
    assert.deepEqual(first, second);

    const layoutA = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });
    writeFile(path.join(stageRoot, STAGE_MANIFEST_FILE), '{broken');
    assert.equal(readStageManifest(stageRoot), null);
    const layoutB = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });
    assert.equal(layoutB.buildDir, layoutA.buildDir);

    writeFile(path.join(stageRoot, 'server', 'src', 'index.ts'), 'console.log("changed");\n');
    const layoutC = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });
    assert.notEqual(layoutC.buildDir, layoutA.buildDir);
    assert.equal(fs.readFileSync(layoutC.entry, 'utf8'), 'console.log("changed");\n');
  });
});

test('an incomplete runtime marker triggers a clean rebuild of that build directory', () => {
  withTemp((dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot);

    const layout = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });
    fs.rmSync(path.join(layout.buildDir, RUNTIME_MARKER_FILE));
    fs.rmSync(path.join(layout.serverDir, 'src', 'index.ts'));

    const rebuilt = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });
    assert.equal(rebuilt.buildDir, layout.buildDir);
    assert.equal(fs.existsSync(rebuilt.entry), true);
    assert.equal(fs.existsSync(path.join(rebuilt.buildDir, RUNTIME_MARKER_FILE)), true);
  });
});

test('stage manifest records optional builtAt without changing the build key', () => {
  withTemp((dir) => {
    const stageRoot = path.join(dir, 'stage');
    makeStage(stageRoot, { manifest: null });
    const base = stageManifest({ stageRoot, targetPlatform: 'darwin', targetArch: 'arm64' });
    const withTime = stageManifest({
      stageRoot,
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      builtAt: '2026-12-20T02:00:00.000Z',
    });
    assert.equal(withTime.buildKey, base.buildKey);
    assert.equal(withTime.depsKey, base.depsKey);
    assert.equal('builtAt' in base, false);
    assert.equal(withTime.builtAt, '2026-12-20T02:00:00.000Z');
    writeFile(path.join(stageRoot, STAGE_MANIFEST_FILE), `${JSON.stringify(withTime)}\n`);
    assert.deepEqual(readStageManifest(stageRoot), {
      format: 1,
      depsKey: base.depsKey,
      buildKey: base.buildKey,
      builtAt: '2026-12-20T02:00:00.000Z',
    });
    const layout = ensureRuntime({
      stageRoot,
      home: path.join(dir, 'home'),
      buildId: 'desktop@1.0.0',
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.equal(layout.builtAt, '2026-12-20T02:00:00.000Z');
    assert.equal(layout.runtimeDir?.startsWith('runtime/'), true);
  });
});

test('directStageLayout keeps an explicit stage override in place', () => {
  withTemp((dir) => {
    const stageRoot = path.join(dir, 'stage');
    makeStage(stageRoot);
    const layout = directStageLayout(path.join(stageRoot, 'server'), 'desktop@1.0.0');
    assert.equal(layout.serverDir, path.join(stageRoot, 'server'));
    assert.equal(layout.entry, path.join(stageRoot, 'server', 'src', 'index.ts'));
    assert.equal(layout.webDir, path.join(stageRoot, 'web', 'dist'));
    assert.equal(layout.depsKey, '');
  });
});

test('absolute symlinks inside the stage point into the runtime copy, not the source', () => {
  withTemp((dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot);
    const absoluteLink = path.join(stageRoot, 'server', 'node_modules', 'abs-link.js');
    fs.symlinkSync(path.join(stageRoot, 'server', 'node_modules', 'dep', 'index.js'), absoluteLink);

    const layout = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });
    const copiedLink = path.join(layout.serverDir, 'node_modules', 'abs-link.js');
    const linkValue = fs.readlinkSync(copiedLink);
    assert.equal(path.isAbsolute(linkValue), false);
    assert.ok(!linkValue.includes(stageRoot));
    assert.equal(
      fs.realpathSync(copiedLink),
      fs.realpathSync(path.join(layout.serverDir, 'node_modules', 'dep', 'index.js')),
    );
  });
});

test('mapSymlinkTarget remaps Windows junction targets into the target root', () => {
  const mapped = mapSymlinkTarget(
    'C:\\stage\\server\\node_modules\\pkg',
    'C:\\stage\\server\\node_modules\\.pnpm\\pkg@1.0.0\\node_modules\\pkg',
    'C:\\stage',
    'C:\\Users\\me\\.hermit-ai\\runtime\\deps\\abc',
    path.win32,
  );
  assert.deepEqual(mapped, {
    target: 'C:\\Users\\me\\.hermit-ai\\runtime\\deps\\abc\\server\\node_modules\\.pnpm\\pkg@1.0.0\\node_modules\\pkg',
    inside: true,
  });
  const external = mapSymlinkTarget(
    'C:\\stage\\server\\node_modules\\pkg',
    'D:\\other\\pkg',
    'C:\\stage',
    'C:\\Users\\me\\.hermit-ai\\runtime\\deps\\abc',
    path.win32,
  );
  assert.deepEqual(external, { target: 'D:\\other\\pkg', inside: false });
});

test('a changed staged dependency payload creates a new deps copy', () => {
  withTemp((dir) => {
    const stageRoot = path.join(dir, 'stage');
    const home = path.join(dir, 'home');
    makeStage(stageRoot, { manifest: null });
    const writeManifest = (): void => {
      writeFile(
        path.join(stageRoot, STAGE_MANIFEST_FILE),
        `${JSON.stringify(stageManifest({ stageRoot, targetPlatform: 'darwin', targetArch: 'arm64' }))}\n`,
      );
    };
    writeManifest();
    const first = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });

    const depFile = path.join(stageRoot, 'server', 'node_modules', 'dep', 'index.js');
    writeFile(depFile, 'export const dep = 2;\n');
    writeManifest();
    const second = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });
    assert.notEqual(second.depsKey, first.depsKey);
    assert.notEqual(second.buildDir, first.buildDir);
    assert.equal(
      fs.readFileSync(path.join(second.serverDir, 'node_modules', 'dep', 'index.js'), 'utf8'),
      'export const dep = 2;\n',
    );

    fs.chmodSync(depFile, 0o755);
    writeManifest();
    const third = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });
    assert.notEqual(third.depsKey, second.depsKey);
    assert.equal(fs.readdirSync(path.join(home, 'runtime', 'deps')).length, 3);
  });
});

test('published links stay resolvable after the temp directory is renamed (POSIX and Windows modes)', () => {
  for (const platform of ['darwin', 'win32'] as const) {
    withTemp((dir) => {
      const stageRoot = path.join(dir, 'stage');
      const home = path.join(dir, 'home');
      makeStage(stageRoot);
      const pkgDir = path.join(stageRoot, 'server', 'node_modules', '.pnpm', 'pkg@1.0.0', 'node_modules', 'pkg');
      writeFile(path.join(pkgDir, 'index.js'), 'export const pkg = true;\n');
      fs.symlinkSync('.pnpm/pkg@1.0.0/node_modules/pkg', path.join(stageRoot, 'server', 'node_modules', 'pkg'));
      fs.symlinkSync('../../server/src/index.ts', path.join(stageRoot, 'web', 'dist', 'asset.js'));

      const layout = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform, arch: 'arm64' });
      const runtimeRoot = path.join(home, 'runtime');
      const depsDir = path.join(runtimeRoot, 'deps', layout.depsKey);
      const depsModules = path.join(depsDir, 'node_modules');
      const buildModules = path.join(layout.serverDir, 'node_modules');

      assert.equal(fs.readFileSync(path.join(depsModules, 'pkg', 'index.js'), 'utf8'), 'export const pkg = true;\n');
      assert.equal(fs.readFileSync(path.join(depsModules, 'linked.js'), 'utf8'), 'export const dep = 1;\n');
      assert.equal(fs.readFileSync(path.join(buildModules, 'pkg', 'index.js'), 'utf8'), 'export const pkg = true;\n');
      assert.equal(fs.readFileSync(path.join(layout.webDir, 'asset.js'), 'utf8'), 'console.log("server");\n');

      const buildModulesTarget = fs.readlinkSync(buildModules);
      assert.equal(
        buildModulesTarget,
        platform === 'win32' ? depsModules : path.relative(path.dirname(buildModules), depsModules),
      );
      assert.ok(!buildModulesTarget.includes('.tmp-'));
      assert.ok(!buildModulesTarget.includes(stageRoot));

      const links = [...collectSymlinks(depsDir), ...collectSymlinks(layout.buildDir)];
      assert.ok(links.length >= 4);
      for (const link of links) {
        assert.ok(
          !link.target.includes('.tmp-'),
          `${platform} link points at a temp directory: ${link.file} -> ${link.target}`,
        );
        assert.ok(
          !link.target.includes(stageRoot),
          `${platform} link points at the source stage: ${link.file} -> ${link.target}`,
        );
        assert.equal(
          path.isAbsolute(link.target),
          platform === 'win32',
          `${platform} link absolute mismatch: ${link.file} -> ${link.target}`,
        );
        assert.equal(fs.existsSync(link.file), true, `${platform} dangling link: ${link.file} -> ${link.target}`);
      }
      assert.deepEqual(
        fs.readdirSync(runtimeRoot).filter((name) => name.startsWith('.tmp-')),
        [],
      );
    });
  }
});

test('linkNodeModules fallback copy republishes links for the final build directory', () => {
  for (const platform of ['darwin', 'win32'] as const) {
    withTemp((dir) => {
      const depsDir = path.join(dir, 'runtime', 'deps', 'abc');
      const depsModules = path.join(depsDir, 'node_modules');
      writeFile(path.join(depsModules, 'dep', 'index.js'), 'export const dep = 1;\n');
      writeFile(
        path.join(depsModules, '.pnpm', 'pkg@1.0.0', 'node_modules', 'pkg', 'index.js'),
        'export const pkg = true;\n',
      );
      fs.symlinkSync('dep/index.js', path.join(depsModules, 'linked.js'));
      fs.symlinkSync('.pnpm/pkg@1.0.0/node_modules/pkg', path.join(depsModules, 'pkg'));
      const tempBuildDir = path.join(dir, 'runtime', `.tmp-build-${platform}`);
      const finalBuildDir = path.join(dir, 'runtime', `build-${platform}`);
      fs.mkdirSync(path.join(tempBuildDir, 'server'), { recursive: true });

      linkNodeModules(tempBuildDir, finalBuildDir, depsDir, {
        platform,
        createLink: () => {
          throw new Error('symlinks unavailable');
        },
      });
      fs.renameSync(tempBuildDir, finalBuildDir);

      const buildModules = path.join(finalBuildDir, 'server', 'node_modules');
      assert.equal(fs.readFileSync(path.join(buildModules, 'dep', 'index.js'), 'utf8'), 'export const dep = 1;\n');
      assert.equal(fs.readFileSync(path.join(buildModules, 'linked.js'), 'utf8'), 'export const dep = 1;\n');
      assert.equal(fs.readFileSync(path.join(buildModules, 'pkg', 'index.js'), 'utf8'), 'export const pkg = true;\n');
      for (const link of collectSymlinks(buildModules)) {
        assert.ok(!link.target.includes('.tmp-'), `${platform} fallback link points at temp: ${link.target}`);
        assert.ok(!link.target.includes(depsDir), `${platform} fallback link points at deps source: ${link.target}`);
        assert.equal(path.isAbsolute(link.target), platform === 'win32');
        assert.equal(fs.existsSync(link.file), true, `${platform} dangling fallback link: ${link.target}`);
      }
    });
  }
});

test('Windows verbatim path prefixes are normalized when mapping and hashing links', () => {
  assert.deepEqual(
    mapSymlinkTarget(
      '\\\\?\\C:\\stage\\server\\node_modules\\pkg',
      '\\\\?\\C:\\stage\\server\\node_modules\\.pnpm\\pkg@1.0.0\\node_modules\\pkg',
      'C:\\stage',
      'C:\\Users\\me\\.hermit-ai\\runtime\\deps\\abc',
      path.win32,
    ),
    {
      target:
        'C:\\Users\\me\\.hermit-ai\\runtime\\deps\\abc\\server\\node_modules\\.pnpm\\pkg@1.0.0\\node_modules\\pkg',
      inside: true,
    },
  );
  assert.deepEqual(
    mapSymlinkTarget(
      '\\\\?\\UNC\\server\\share\\stage\\server\\node_modules\\pkg',
      '\\\\?\\UNC\\server\\share\\stage\\server\\node_modules\\dep',
      '\\\\?\\UNC\\server\\share\\stage',
      'D:\\runtime\\deps\\abc',
      path.win32,
    ),
    {
      target: 'D:\\runtime\\deps\\abc\\server\\node_modules\\dep',
      inside: true,
    },
  );
  assert.deepEqual(
    mapSymlinkTarget(
      'C:\\stage\\server\\node_modules\\pkg',
      '\\\\?\\D:\\other\\pkg',
      'C:\\stage',
      'C:\\runtime',
      path.win32,
    ),
    { target: 'D:\\other\\pkg', inside: false },
  );

  assert.equal(
    normalizedLinkTarget(
      'C:\\stage',
      '\\\\?\\C:\\stage\\server\\node_modules\\pkg',
      '\\\\?\\C:\\stage\\server\\node_modules\\.pnpm\\pkg@1.0.0\\node_modules\\pkg',
      path.win32,
    ),
    '@server/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg',
  );
  assert.equal(
    normalizedLinkTarget(
      '\\\\?\\UNC\\server\\share\\stage',
      '\\\\?\\UNC\\server\\share\\stage\\server\\node_modules\\pkg',
      '\\\\?\\UNC\\server\\share\\stage\\server\\node_modules\\dep',
      path.win32,
    ),
    '@server/node_modules/dep',
  );
  assert.equal(
    normalizedLinkTarget('C:\\stage', 'C:\\stage\\server\\node_modules\\pkg', '\\\\?\\D:\\outside\\pkg', path.win32),
    'D:\\outside\\pkg',
  );
});
