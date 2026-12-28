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
  readStageManifest,
  resolveStageManifest,
} from '../../desktop/electron/runtime.ts';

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
    const markerMtime = fs.statSync(path.join(first.buildDir, RUNTIME_MARKER_FILE)).mtimeMs;
    const second = ensureRuntime({ stageRoot, home, buildId: 'desktop@1.0.0', platform: 'darwin', arch: 'arm64' });

    assert.equal(second.buildDir, first.buildDir);
    assert.equal(fs.statSync(second.entry).ino, entryInode);
    assert.equal(fs.statSync(path.join(second.buildDir, RUNTIME_MARKER_FILE)).mtimeMs, markerMtime);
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
