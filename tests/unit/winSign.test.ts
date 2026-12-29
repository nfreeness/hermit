import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  isClaudeWindowsBinary,
  listWindowsSignableFiles,
  signWindowsStage,
  windowsSigntoolArgs,
} from '../../desktop/scripts/win-sign.mjs';

function writeFile(file: string, content = 'binary'): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

test('Windows staged binaries skip Claude original binaries and include node/native files', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-win-sign-'));
  try {
    writeFile(path.join(root, 'node/node.exe'));
    writeFile(path.join(root, 'server/node_modules/native/addon.dll'));
    writeFile(path.join(root, 'server/node_modules/native/helper.exe'));
    writeFile(path.join(root, 'server/node_modules/claude-agent-sdk-win32-x64/claude.exe'));
    writeFile(path.join(root, 'server/node_modules/claude-agent-sdk-win32-arm64/claude.exe'));
    writeFile(path.join(root, 'server/node_modules/claude-agent-sdk-win32-x64/readme.txt'));
    const listed = listWindowsSignableFiles(root);
    assert.deepEqual(listed.signable, [
      'node/node.exe',
      'server/node_modules/native/addon.dll',
      'server/node_modules/native/helper.exe',
    ]);
    assert.deepEqual(listed.skippedClaude, [
      'server/node_modules/claude-agent-sdk-win32-arm64/claude.exe',
      'server/node_modules/claude-agent-sdk-win32-x64/claude.exe',
    ]);
    assert.equal(isClaudeWindowsBinary('server\\node_modules\\claude-agent-sdk-win32-x64\\claude.exe'), true);
    assert.equal(isClaudeWindowsBinary('server/node_modules/other/claude.exe'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Windows sign hook is disabled without cert and signs only staged non-Claude binaries when enabled', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-win-sign-run-'));
  try {
    writeFile(path.join(root, 'node/node.exe'));
    writeFile(path.join(root, 'server/node_modules/claude-agent-sdk-win32-x64/claude.exe'));
    const calls: { command: string; args: string[] }[] = [];
    const spawn = (command: string, args: string[]) => {
      calls.push({ command, args });
      return { status: 0, signal: null };
    };
    const logs: string[] = [];
    const disabled = signWindowsStage({
      stageRoot: root,
      env: {},
      log: (line: string) => logs.push(line),
      spawn: spawn as never,
    });
    assert.deepEqual(disabled, { enabled: false, signed: [], skippedClaude: [] });
    assert.equal(calls.length, 0);

    const thumbprint = 'a'.repeat(40);
    const enabled = signWindowsStage({
      stageRoot: root,
      env: {
        HERMIT_WIN_SIGN_CERT: thumbprint,
        HERMIT_WIN_SIGN_PASSWORD: 'test-pass',
        SIGNTOOL_PATH: 'C:\\signtool.exe',
      },
      log: (line: string) => logs.push(line),
      spawn: spawn as never,
    });
    assert.equal(enabled.enabled, true);
    assert.deepEqual(enabled.signed, ['node/node.exe']);
    assert.deepEqual(enabled.skippedClaude, ['server/node_modules/claude-agent-sdk-win32-x64/claude.exe']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'C:\\signtool.exe');
    assert.deepEqual(calls[0].args.slice(0, 7), [
      'sign',
      '/fd',
      'sha256',
      '/tr',
      'http://timestamp.digicert.com',
      '/td',
      'sha256',
    ]);
    assert.deepEqual(calls[0].args.slice(7, 10), ['/sha1', thumbprint, '/p']);
    assert.equal(calls[0].args[10], 'test-pass');
    assert.equal(calls[0].args[11], path.join(root, 'node/node.exe'));
    assert.match(calls[0].args[11], /node[\\/]node\.exe$/);
    assert.equal(
      logs.some((line) => line.includes('test-pass')),
      false,
    );
    assert.equal(
      logs.some((line) => line.includes('跳过 Claude 原始签名')),
      true,
    );

    const fileCertArgs = windowsSigntoolArgs({
      file: path.join(root, 'node/node.exe'),
      cert: path.join(root, 'cert.pfx'),
      password: 'secret',
    });
    assert.deepEqual(fileCertArgs.slice(7, 11), ['/f', path.join(root, 'cert.pfx'), '/p', 'secret']);

    assert.throws(
      () =>
        signWindowsStage({
          stageRoot: root,
          env: { HERMIT_WIN_SIGN_CERT: thumbprint },
          spawn: (() => ({ status: 1, signal: null })) as never,
        }),
      /signtool 签名失败/,
    );
    assert.throws(
      () =>
        signWindowsStage({
          stageRoot: root,
          env: { HERMIT_WIN_SIGN_CERT: thumbprint },
          spawn: (() => ({ error: new Error('missing'), status: null })) as never,
        }),
      /signtool 无法执行/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
