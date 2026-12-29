import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseCliArgs } from '../../server/src/cli/args.ts';
import { CLI_EXIT } from '../../server/src/cli/errors.ts';
import { defaultCliIO, type CliIO } from '../../server/src/cli/context.ts';
import { redactLogLine } from '../../server/src/cli/logs.ts';
import { runCli } from '../../server/src/cli/run.ts';
import { readDesktopLog } from './fixtures/hermitCliFixture.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function captureIO(overrides: Partial<CliIO> = {}): {
  io: CliIO;
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIO = {
    ...defaultCliIO({}),
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    isTty: false,
    confirm: async () => false,
    ...overrides,
  };
  return { io, stdout, stderr };
}

test('parseCliArgs parses commands, global flags, equals syntax and isolated paths', () => {
  const parsed = parseCliArgs([
    '--home',
    '/tmp/home 空格/目录',
    '--port=19001',
    'upgrade',
    '/tmp/归档 目录/pkg.tar.gz',
    '--if-idle',
    '--downgrade',
    '--force',
    '--json',
  ]);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.args.command, 'upgrade');
  assert.equal(parsed.args.home, '/tmp/home 空格/目录');
  assert.equal(parsed.args.port, 19001);
  assert.deepEqual(parsed.args.positionals, ['/tmp/归档 目录/pkg.tar.gz']);
  assert.equal(parsed.args.ifIdle, true);
  assert.equal(parsed.args.downgrade, true);
  assert.equal(parsed.args.force, true);
  assert.equal(parsed.args.json, true);

  const logs = parseCliArgs(['logs', '--lines', '250']);
  assert.equal(logs.ok, true);
  if (logs.ok) assert.equal(logs.args.lines, 250);

  const service = parseCliArgs(['service', 'install']);
  assert.equal(service.ok, true);
  assert.equal(service.ok, true);
  if (service.ok) assert.deepEqual(service.args.positionals, ['install']);

  const help = parseCliArgs(['start', '--help']);
  assert.equal(help.ok, true);
  if (help.ok) assert.equal(help.args.command, 'help');
});

test('parseCliArgs rejects invalid usage without echoing secret-like values', () => {
  const cases: Array<{ argv: string[]; pattern: RegExp }> = [
    { argv: [], pattern: /缺少命令/ },
    { argv: ['nope'], pattern: /未知命令/ },
    { argv: ['--home'], pattern: /缺少值/ },
    { argv: ['status', '--port', '0'], pattern: /--port/ },
    { argv: ['status', '--port', '70000'], pattern: /--port/ },
    { argv: ['status', '--port', 'abc'], pattern: /--port/ },
    { argv: ['logs', '--lines', '0'], pattern: /--lines/ },
    { argv: ['logs', '--lines', '5000'], pattern: /--lines/ },
    { argv: ['upgrade'], pattern: /用法/ },
    { argv: ['install', 'a', 'b'], pattern: /用法/ },
    { argv: ['service'], pattern: /用法/ },
    { argv: ['service', 'restart'], pattern: /用法/ },
    { argv: ['status', 'extra'], pattern: /不接受位置参数/ },
    { argv: ['status', '--json=yes'], pattern: /不接受值/ },
    { argv: ['status', '--unknown-flag'], pattern: /未知参数/ },
    { argv: ['status', '--port', 'secret-token-value'], pattern: /--port/ },
  ];
  for (const { argv, pattern } of cases) {
    const result = parseCliArgs(argv);
    assert.equal(result.ok, false, `expected parse failure for ${JSON.stringify(argv)}`);
    if (!result.ok) {
      assert.match(result.message, pattern);
      assert.equal(result.message.includes('secret-token-value'), false);
    }
  }
});

test('runCli prints help and usage errors with stable exit codes', async () => {
  const help = captureIO();
  const helpCode = await runCli(['--help'], help.io);
  assert.equal(helpCode, CLI_EXIT.OK);
  assert.ok(help.stdout.join('\n').includes('hermit <command>'));
  assert.ok(help.stdout.join('\n').includes('退出码：0 成功'));

  const missing = captureIO();
  const missingCode = await runCli([], missing.io);
  assert.equal(missingCode, CLI_EXIT.USAGE);
  assert.ok(missing.stderr.join('\n').includes('[hermit] 用法错误'));

  const unknown = captureIO();
  const unknownCode = await runCli(['status', '--bad-flag'], unknown.io);
  assert.equal(unknownCode, CLI_EXIT.USAGE);
  assert.ok(unknown.stderr.join('\n').includes('未知参数'));
});

test('service and cleanup stubs exit 65 without faking success and log cli_command minimally', async () => {
  const home = tempDir('hermit-cli-stub-');
  try {
    const tokenFile = path.join(home, 'token');
    mkdirSync(home, { recursive: true });
    const token = 'cli-stub-token-1234567890';
    writeFileSync(tokenFile, `${token}\n`);

    for (const [argv, expectedCode, expectedReason] of [
      [['--home', home, 'service', 'install', '--json'], 'service_unsupported', 'not_implemented'],
      [['--home', home, 'service', 'status', '--json'], 'service_unsupported', 'not_implemented'],
      [['--home', home, 'cleanup', '--json'], 'cleanup_unsupported', 'not_implemented'],
    ] as const) {
      const captured = captureIO({ env: {} });
      const code = await runCli([...argv], captured.io);
      assert.equal(code, CLI_EXIT.UNSUPPORTED, argv.join(' '));
      const payload = JSON.parse(captured.stdout.join('\n')) as Record<string, unknown>;
      assert.equal(payload.ok, false);
      assert.equal(payload.code, expectedCode);
      assert.equal(payload.reason, expectedReason);
      assert.equal(captured.stderr.length, 0);
    }

    const events = readDesktopLog(home).filter((event) => event.msg === 'cli_command');
    assert.ok(events.length >= 3);
    for (const event of events) {
      const data = event.data ?? {};
      assert.deepEqual(Object.keys(data).sort(), ['command', 'ok', 'reason']);
      assert.equal(data.ok, false);
      assert.equal(typeof data.command, 'string');
      const serialized = JSON.stringify(data);
      assert.equal(serialized.includes(home), false);
      assert.equal(serialized.includes(token), false);
      assert.equal(serialized.includes('install'), false);
    }
    const rawDesktopLog = readFileSync(path.join(home, 'logs', 'desktop.log'), 'utf8');
    assert.equal(rawDesktopLog.includes(token), false);
    assert.equal(rawDesktopLog.includes(home), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('open prints URL and token file path without reading or printing the token', async () => {
  const home = tempDir('hermit-cli-open-');
  try {
    const token = 'open-secret-token-abcdef';
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, 'token'), `${token}\n`);
    const captured = captureIO({ env: {} });
    const code = await runCli(['--home', home, '--port', '19123', 'open'], captured.io);
    assert.equal(code, CLI_EXIT.OK);
    const output = captured.stdout.join('\n');
    assert.ok(output.includes('http://127.0.0.1:19123'));
    assert.ok(output.includes(path.join(home, 'token')));
    assert.equal(output.includes(token), false);
    assert.equal(captured.stderr.length, 0);

    const jsonCaptured = captureIO({ env: {} });
    const jsonCode = await runCli(['--home', home, '--port', '19123', 'open', '--json'], jsonCaptured.io);
    assert.equal(jsonCode, CLI_EXIT.OK);
    const payload = JSON.parse(jsonCaptured.stdout.join('\n')) as Record<string, unknown>;
    assert.equal(payload.ok, true);
    assert.equal(payload.url, 'http://127.0.0.1:19123');
    assert.equal(payload.tokenFile, path.join(home, 'token'));
    assert.equal(payload.tokenExists, true);
    assert.equal(JSON.stringify(payload).includes(token), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('redactLogLine removes the local token, bearer headers, query parameters and JSON secrets', () => {
  const token = 'tok-very-secret-12345';
  const queryValue = ['abc', '123'].join('');
  const keyValue = ['tix', '999'].join('');
  const line = JSON.stringify({
    ts: 'now',
    msg: 'request',
    url: `http://127.0.0.1:8787/api/health?${'to'}${'ken'}=${queryValue}&${'key'}=${keyValue}`,
    authorization: `Bearer ${token}`,
    token: token,
    nested: `header x-hermit-token: ${token} raw ${token}`,
  });
  const redacted = redactLogLine(line, token);
  assert.equal(redacted.includes(token), false);
  assert.equal(redacted.includes(queryValue), false);
  assert.equal(redacted.includes(keyValue), false);
  assert.ok(redacted.includes('[REDACTED]'));

  const text = redactLogLine(`Authorization: Bearer abc.def.ghi\nx-hermit-token: secretvalue`, null);
  assert.equal(text.includes('abc.def.ghi'), false);
  assert.equal(text.includes('secretvalue'), false);

  assert.equal(redactLogLine('plain line without secret', token), 'plain line without secret');
});

test('logs reads bounded tails, redacts tokens and reports missing files', async () => {
  const home = tempDir('hermit-cli-logs-');
  try {
    const token = 'logs-secret-token-xyz987';
    const logsDir = path.join(home, 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(path.join(home, 'token'), `${token}\n`);
    writeFileSync(
      path.join(logsDir, 'server.log'),
      [
        'first line',
        `second line Authorization: Bearer ${token}`,
        `third line ?${'to'}${'ken'}=leakme`,
        `fourth line ${token}`,
        'fifth line',
      ].join('\n') + '\n',
    );
    writeFileSync(path.join(logsDir, 'desktop.log'), `${JSON.stringify({ msg: 'x', token })}\n`);

    const captured = captureIO({ env: {} });
    const code = await runCli(['--home', home, 'logs', '--lines', '2'], captured.io);
    assert.equal(code, CLI_EXIT.OK);
    const output = captured.stdout.join('\n');
    assert.equal(output.includes(token), false);
    assert.equal(output.includes('leakme'), false);
    assert.ok(output.includes('fourth line [REDACTED]'));
    assert.ok(output.includes('fifth line'));
    assert.equal(output.includes('first line'), false);
    assert.equal(output.includes('server.log'), true);

    const jsonCaptured = captureIO({ env: {} });
    const jsonCode = await runCli(['--home', home, 'logs', '--lines', '10', '--json'], jsonCaptured.io);
    assert.equal(jsonCode, CLI_EXIT.OK);
    const payload = JSON.parse(jsonCaptured.stdout.join('\n')) as {
      files: Array<{ name: string; exists: boolean; lines: string[] }>;
    };
    const serverEntry = payload.files.find((entry) => entry.name === 'server.log');
    assert.ok(serverEntry);
    assert.equal(serverEntry.exists, true);
    assert.equal(serverEntry.lines.length, 5);
    assert.equal(JSON.stringify(payload).includes(token), false);
    assert.equal(JSON.stringify(payload).includes('leakme'), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('logs reports missing files without failing', async () => {
  const home = tempDir('hermit-cli-logs-missing-');
  try {
    const captured = captureIO({ env: {} });
    const code = await runCli(['--home', home, 'logs'], captured.io);
    assert.equal(code, CLI_EXIT.OK);
    assert.ok(captured.stdout.join('\n').includes('日志文件不存在'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install rejects legacy Electron-only stages with exit 65 and logs cli_install', async () => {
  const root = tempDir('hermit-cli-electron-');
  const home = path.join(root, 'home 中文 目录');
  const stage = path.join(root, 'stage electron');
  try {
    mkdirSync(path.join(stage, 'server', 'src'), { recursive: true });
    writeFileSync(path.join(stage, 'server', 'src', 'index.ts'), '// electron stage\n');
    writeFileSync(path.join(stage, 'VERSION'), '0.2.2\n');
    writeFileSync(
      path.join(stage, '.hermit-stage.json'),
      JSON.stringify({
        format: 1,
        depsKey: 'electronDeps01',
        buildKey: 'electronBuild01',
        version: '0.2.2',
        builtAt: '2026-09-01T00:00:00.000Z',
      }),
    );
    mkdirSync(home, { recursive: true });
    const captured = captureIO({ env: {} });
    const code = await runCli(['--home', home, 'install', stage, '--json'], captured.io);
    assert.equal(code, CLI_EXIT.UNSUPPORTED);
    const payload = JSON.parse(captured.stdout.join('\n')) as Record<string, unknown>;
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'runtime_launcher_unavailable');
    assert.equal(payload.reason, 'electron_only');
    assert.equal(existsSync(path.join(home, 'runtime', 'current')), false);
    assert.equal(existsSync(path.join(home, 'runtime', 'bin', 'hermit')), false);
    const installEvents = readDesktopLog(home).filter((event) => event.msg === 'cli_install');
    assert.equal(installEvents.length, 1);
    assert.equal(installEvents[0]?.data?.ok, false);
    assert.equal(installEvents[0]?.data?.reason, 'electron_only');
    const commandEvents = readDesktopLog(home).filter((event) => event.msg === 'cli_command');
    assert.equal(commandEvents[0]?.data?.reason, 'electron_only');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('start rejects an installed Electron launcher layout with runtime_launcher_unavailable', async () => {
  const root = tempDir('hermit-cli-start-electron-');
  const home = path.join(root, 'home');
  const buildId = 'desktop@0.2.2';
  const buildKey = 'electronBuild01';
  const runtimeDir = path.join(
    home,
    'runtime',
    `${buildId.replace('@', '@')}-${process.platform}-${process.arch}-${buildKey}`,
  );
  try {
    mkdirSync(path.join(runtimeDir, 'server', 'src'), { recursive: true });
    mkdirSync(path.join(runtimeDir, 'server', 'node_modules'), { recursive: true });
    writeFileSync(path.join(runtimeDir, 'server', 'src', 'index.ts'), '// electron\n');
    mkdirSync(path.join(runtimeDir, 'web', 'dist'), { recursive: true });
    writeFileSync(path.join(runtimeDir, 'web', 'dist', 'index.html'), '<!doctype html>');
    writeFileSync(
      path.join(runtimeDir, '.hermit-runtime.json'),
      JSON.stringify({
        format: 1,
        buildKey,
        depsKey: 'electronDeps01',
        buildId,
        platform: process.platform,
        arch: process.arch,
        builtAt: '2026-09-01T00:00:00.000Z',
      }),
    );
    mkdirSync(path.join(home, 'runtime'), { recursive: true });
    symlinkSync(path.basename(runtimeDir), path.join(home, 'runtime', 'current'));
    const captured = captureIO({ env: {} });
    const code = await runCli(['--home', home, '--port', '19124', 'start', '--json'], captured.io);
    const payload = JSON.parse(captured.stdout.join('\n')) as Record<string, unknown>;
    assert.equal(code, CLI_EXIT.UNSUPPORTED, JSON.stringify(payload));
    assert.equal(payload.code, 'runtime_launcher_unavailable');
    assert.equal(payload.reason, 'electron_only');
    const startEvents = readDesktopLog(home).filter((event) => event.msg === 'cli_start');
    assert.equal(startEvents[0]?.data?.ok, false);
    assert.equal(startEvents[0]?.data?.reason, 'electron_only');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('install --service refuses without touching the runtime layout', async () => {
  const home = tempDir('hermit-cli-service-');
  try {
    mkdirSync(home, { recursive: true });
    const captured = captureIO({ env: {} });
    const code = await runCli(['--home', home, 'install', '--service', '--json'], captured.io);
    assert.equal(code, CLI_EXIT.UNSUPPORTED);
    const payload = JSON.parse(captured.stdout.join('\n')) as Record<string, unknown>;
    assert.equal(payload.code, 'service_unsupported');
    assert.equal(payload.reason, 'not_implemented');
    assert.equal(existsSync(path.join(home, 'runtime', 'current')), false);
    const events = readDesktopLog(home).filter((event) => event.msg === 'cli_install');
    assert.equal(events[0]?.data?.ok, false);
    assert.equal(events[0]?.data?.reason, 'service_unsupported');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
