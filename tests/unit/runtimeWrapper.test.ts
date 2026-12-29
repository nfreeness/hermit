import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  archiveWrapperScripts,
  hermitArchiveCmdScript,
  hermitArchiveScript,
  hermitInstalledCmdScript,
  hermitInstalledScript,
  installedWrapperScripts,
} from '../../packages/runtime/src/wrapper.ts';

const ENTRY = `console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));\n`;

function writeFile(file: string, content: string, mode?: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (mode !== undefined) chmodSync(file, mode);
}

function writeEntry(serverDir: string): void {
  writeFile(path.join(serverDir, 'src', 'cli', 'index.ts'), ENTRY);
  writeFile(
    path.join(serverDir, 'node_modules', 'tsx', 'package.json'),
    JSON.stringify({ name: 'tsx', version: '0.0.0', type: 'module', exports: './index.mjs' }),
  );
  writeFile(path.join(serverDir, 'node_modules', 'tsx', 'index.mjs'), 'export {};\n');
}

function withTemp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hermit-wrapper-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function run(wrapper: string, args: string[], cwd: string) {
  return spawnSync('/bin/sh', [wrapper, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HERMIT_WRAPPER_TEST: '1' },
  });
}

test('archive wrapper runs from spaces/Chinese paths, relative/absolute paths and symlinks', () => {
  if (process.platform === 'win32') return;
  withTemp((dir) => {
    const root = path.join(dir, '归档 dir');
    const nodeBin = path.join(root, 'node', 'bin');
    mkdirSync(nodeBin, { recursive: true });
    symlinkSync(process.execPath, path.join(nodeBin, 'node'));
    writeEntry(path.join(root, 'server'));
    writeFile(path.join(root, 'hermit'), hermitArchiveScript(), 0o755);
    const relativeDir = path.join(root, 'sub', '工作 目录');
    mkdirSync(relativeDir, { recursive: true });

    const fromRoot = run('./hermit', ['one', 'two words'], root);
    assert.equal(fromRoot.status, 0, fromRoot.stderr);
    const parsed = JSON.parse(fromRoot.stdout.trim()) as { args: string[]; cwd: string };
    assert.deepEqual(parsed.args, ['one', 'two words']);
    assert.equal(parsed.cwd, realpathSync(path.join(root, 'server')));

    const absolute = run(path.join(root, 'hermit'), ['绝对'], dir);
    assert.equal(absolute.status, 0, absolute.stderr);
    assert.deepEqual((JSON.parse(absolute.stdout.trim()) as { args: string[] }).args, ['绝对']);

    const relative = spawnSync('/bin/sh', [path.join('..', '..', 'hermit'), '相对'], {
      cwd: relativeDir,
      encoding: 'utf8',
    });
    assert.equal(relative.status, 0, relative.stderr);
    assert.deepEqual((JSON.parse(relative.stdout.trim()) as { args: string[] }).args, ['相对']);

    const link = path.join(dir, 'bin-link');
    symlinkSync(path.join(root, 'hermit'), link);
    const viaLink = run(link, ['链接'], dir);
    assert.equal(viaLink.status, 0, viaLink.stderr);
    assert.deepEqual((JSON.parse(viaLink.stdout.trim()) as { args: string[] }).args, ['链接']);
  });
});

test('archive wrapper falls back to installed layout when invoked from runtime/bin', () => {
  if (process.platform === 'win32') return;
  withTemp((dir) => {
    const runtime = path.join(dir, 'runtime');
    const build = path.join(runtime, 'desktop@1.2.3-darwin-arm64-key');
    const nodeDir = path.join(runtime, 'node', 'node-24.24.0-darwin-arm64');
    writeEntry(path.join(build, 'server'));
    mkdirSync(path.join(nodeDir, 'bin'), { recursive: true });
    symlinkSync(process.execPath, path.join(nodeDir, 'bin', 'node'));
    symlinkSync(path.basename(build), path.join(runtime, 'current'));
    symlinkSync('node-24.24.0-darwin-arm64', path.join(runtime, 'node', 'current'));
    writeFile(path.join(runtime, 'bin', 'hermit'), hermitArchiveScript(), 0o755);

    const result = run(path.join(runtime, 'bin', 'hermit'), ['installed'], dir);
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout.trim()) as { args: string[]; cwd: string };
    assert.deepEqual(parsed.args, ['installed']);
    assert.equal(parsed.cwd, realpathSync(path.join(build, 'server')));
  });
});

test('installed wrapper uses stable links and resolves symlink invocation', () => {
  if (process.platform === 'win32') return;
  withTemp((dir) => {
    const runtime = path.join(dir, 'home 目录', 'runtime');
    const build = path.join(runtime, 'desktop@1.2.3-darwin-arm64-key');
    const nodeDir = path.join(runtime, 'node', 'node-24.24.0-darwin-arm64');
    writeEntry(path.join(build, 'server'));
    mkdirSync(path.join(nodeDir, 'bin'), { recursive: true });
    symlinkSync(process.execPath, path.join(nodeDir, 'bin', 'node'));
    symlinkSync(path.basename(build), path.join(runtime, 'current'));
    symlinkSync('node-24.24.0-darwin-arm64', path.join(runtime, 'node', 'current'));
    const wrapper = path.join(runtime, 'bin', 'hermit');
    writeFile(wrapper, hermitInstalledScript(), 0o755);

    const direct = run(wrapper, ['安装'], dir);
    assert.equal(direct.status, 0, direct.stderr);
    const parsed = JSON.parse(direct.stdout.trim()) as { args: string[]; cwd: string };
    assert.deepEqual(parsed.args, ['安装']);
    assert.equal(parsed.cwd, realpathSync(path.join(build, 'server')));

    const link = path.join(dir, 'my-hermit');
    symlinkSync(wrapper, link);
    const viaLink = run(link, ['软链'], dir);
    assert.equal(viaLink.status, 0, viaLink.stderr);
    assert.deepEqual((JSON.parse(viaLink.stdout.trim()) as { args: string[] }).args, ['软链']);
  });
});

test('wrappers exit 127 with diagnostic when the layout is missing', () => {
  if (process.platform === 'win32') return;
  withTemp((dir) => {
    const archive = path.join(dir, 'archive', 'hermit');
    writeFile(archive, hermitArchiveScript(), 0o755);
    const archiveResult = run(archive, [], dir);
    assert.equal(archiveResult.status, 127);
    assert.match(archiveResult.stderr, /runtime layout not found/);

    const installed = path.join(dir, 'home', 'runtime', 'bin', 'hermit');
    writeFile(installed, hermitInstalledScript(), 0o755);
    const installedResult = run(installed, [], dir);
    assert.equal(installedResult.status, 127);
    assert.match(installedResult.stderr, /installed runtime layout not found/);

    // Node exists but the CLI entry (batch C) is not present yet: report the
    // missing CLI instead of claiming the runtime itself is missing.
    const withNode = path.join(dir, 'with-node');
    mkdirSync(path.join(withNode, 'node', 'bin'), { recursive: true });
    symlinkSync(process.execPath, path.join(withNode, 'node', 'bin', 'node'));
    const archiveNoCli = path.join(withNode, 'hermit');
    writeFile(archiveNoCli, hermitArchiveScript(), 0o755);
    const noCliResult = run(archiveNoCli, [], dir);
    assert.equal(noCliResult.status, 127);
    assert.match(noCliResult.stderr, /Node runtime found but CLI entry missing/);

    const installedNoCliRoot = path.join(dir, 'installed-no-cli');
    mkdirSync(path.join(installedNoCliRoot, 'runtime', 'node', 'node-24.24.0-darwin-arm64', 'bin'), {
      recursive: true,
    });
    symlinkSync(
      process.execPath,
      path.join(installedNoCliRoot, 'runtime', 'node', 'node-24.24.0-darwin-arm64', 'bin', 'node'),
    );
    symlinkSync('node-24.24.0-darwin-arm64', path.join(installedNoCliRoot, 'runtime', 'node', 'current'));
    const installedNoCli = path.join(installedNoCliRoot, 'runtime', 'bin', 'hermit');
    writeFile(installedNoCli, hermitInstalledScript(), 0o755);
    const installedNoCliResult = run(installedNoCli, [], dir);
    assert.equal(installedNoCliResult.status, 127);
    assert.match(installedNoCliResult.stderr, /installed Node runtime found but CLI entry missing/);
  });
});

test('Windows cmd wrapper templates point at node.exe and preserve exit codes', () => {
  const archive = hermitArchiveCmdScript();
  assert.match(archive, /%DIR%node\\node\.exe/);
  assert.match(archive, /%DIR%server\\src\\cli\\index\.ts/);
  assert.match(archive, /%DIR%\.\.\\node\\current\\node\.exe/);
  assert.match(archive, /%DIR%\.\.\\current\\server\\src\\cli\\index\.ts/);
  assert.match(archive, /exit \/b 127/);
  const installed = hermitInstalledCmdScript();
  assert.match(installed, /%DIR%\.\.\\node\\current\\node\.exe/);
  assert.match(installed, /pushd "%DIR%\.\.\\current\\server"/);
  assert.match(installed, /exit \/b 127/);
  assert.equal(archiveWrapperScripts().hermitCmd, archive);
  assert.equal(installedWrapperScripts().hermitCmd, installed);
});
