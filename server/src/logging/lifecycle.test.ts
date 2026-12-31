import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createBootLifecycle, type BootLifecycle, type BootMarker, type PreviousBoot } from './lifecycle.js';
import { Logger, type LogLevel } from './logger.js';
import { parseLogLine } from './read.js';
import { processIdentityOf } from '../process/tree.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-lifecycle-'));
const serverRoot = path.resolve(import.meta.dirname, '../..');
const serverEntry = path.join(serverRoot, 'src', 'index.ts');

const originalWarn = console.warn;
let warnings: string[] = [];
test.beforeEach(() => {
  warnings = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
});
test.afterEach(() => {
  console.warn = originalWarn;
});
test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

function tempDir(name: string): string {
  return mkdtempSync(path.join(root, `${name}-`));
}

interface ParsedLine {
  ts: string;
  level: string;
  msg: string;
  bindings: Record<string, unknown>;
  data?: Record<string, any>;
}

function readLines(file: string): ParsedLine[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ParsedLine);
}

function makeLogger(file: string, level: LogLevel = 'info', scope = 'server'): Logger {
  return new Logger({ file, level, scope }, { bootId: 'test-boot' });
}

function makeLifecycle(
  dir: string,
  options: {
    logger: Logger;
    bootId?: string;
    pid?: number;
    warnings?: string[];
    source?: 'env' | 'file';
    now?: () => number;
    logName?: string;
  },
): { lifecycle: BootLifecycle; markerFile: string; logFile: string } {
  const markerFile = path.join(dir, 'last-run.json');
  const logFile = path.join(dir, options.logName ?? 'server.jsonl');
  const lifecycle = createBootLifecycle({
    logger: options.logger,
    markerFile,
    logFile,
    bootId: options.bootId ?? 'boot-new',
    pid: options.pid ?? 4321,
    port: 8987,
    owner: 'cli',
    buildId: 'build-1',
    stateDir: dir,
    node: 'v-test',
    startedAt: '2026-12-20T01:00:00.000Z',
    logConfigWarnings: options.warnings ?? [],
    logConfigSource: options.source ?? 'env',
    now: options.now ?? (() => Date.parse('2026-12-20T01:00:00.000Z')),
  });
  return { lifecycle, markerFile, logFile };
}

const OLD_MARKER: BootMarker = {
  bootId: 'boot-old',
  pid: 1111,
  startedAt: '2026-12-19T23:00:00.000Z',
  owner: 'cli',
  port: 8987,
  buildId: 'build-0',
};

function seedOld(dir: string, logLines: string[]): { markerFile: string; logFile: string } {
  const markerFile = path.join(dir, 'last-run.json');
  const logFile = path.join(dir, 'server.jsonl');
  writeFileSync(markerFile, `${JSON.stringify(OLD_MARKER, null, 2)}\n`, { mode: 0o600 });
  const rows = logLines.map((msg) =>
    JSON.stringify({
      ts: '2026-12-19T23:30:00.000Z',
      level: 'info',
      msg,
      bindings: { module: 'server', bootId: 'boot-old' },
    }),
  );
  writeFileSync(logFile, `${rows.join('\n')}\n`, { mode: 0o600 });
  return { markerFile, logFile };
}

function stamp(file: string): { bytes: Buffer; mtimeMs: number } {
  const stat = statSync(file);
  return { bytes: readFileSync(file), mtimeMs: stat.mtimeMs };
}

function setOldMtime(file: string): number {
  const when = new Date('2026-12-19T00:00:00.000Z');
  utimesSync(file, when, when);
  return statSync(file).mtimeMs;
}

test('server_started records runtimeBuildKey and switch exits log server_stopped with reason switch', async () => {
  const dir = tempDir('runtime-key');
  const logger = makeLogger(path.join(dir, 'server.jsonl'));
  const markerFile = path.join(dir, 'last-run.json');
  const lifecycle = createBootLifecycle({
    logger,
    markerFile,
    logFile: path.join(dir, 'server.jsonl'),
    bootId: 'boot-runtime',
    pid: 4321,
    port: 8987,
    owner: 'desktop',
    buildId: 'desktop@0.2.3',
    runtimeBuildKey: 'runtime-key-1',
    runtimePlatform: 'darwin',
    runtimeArch: 'arm64',
    runtimeLauncher: 'node',
    stateDir: dir,
    node: 'v-test',
    startedAt: '2026-12-20T01:00:00.000Z',
    logConfigWarnings: [],
    logConfigSource: 'env',
    now: () => Date.parse('2026-12-20T01:00:00.000Z'),
  });
  lifecycle.commitBoot(null);
  lifecycle.markCleanExit('switch', 500);
  await logger.flush();
  const lines = readLines(path.join(dir, 'server.jsonl'));
  assert.equal(lines[0]?.msg, 'server_started');
  assert.equal(lines[0]?.data?.runtimeBuildKey, 'runtime-key-1');
  assert.equal(lines[0]?.data?.runtimePlatform, 'darwin');
  assert.equal(lines[0]?.data?.runtimeArch, 'arm64');
  assert.equal(lines[0]?.data?.runtimeLauncher, 'node');
  assert.deepEqual(lines.at(-1)?.data, { reason: 'switch', uptimeMs: 500 });
});

test('first boot writes the marker without boot_unclean and a clean exit removes it', async () => {
  const dir = tempDir('first');
  const logger = makeLogger(path.join(dir, 'server.jsonl'));
  const { lifecycle, markerFile, logFile } = makeLifecycle(dir, { logger });
  assert.equal(lifecycle.inspectPreviousBoot(), null);
  lifecycle.commitBoot(null);
  await logger.flush();

  const marker = JSON.parse(readFileSync(markerFile, 'utf8')) as BootMarker;
  assert.deepEqual(marker, {
    bootId: 'boot-new',
    pid: 4321,
    startedAt: '2026-12-20T01:00:00.000Z',
    owner: 'cli',
    port: 8987,
    buildId: 'build-1',
  });
  assert.equal(statSync(markerFile).mode & 0o777, 0o600);
  assert.deepEqual(
    readLines(logFile).map((line) => line.msg),
    ['server_started'],
  );

  lifecycle.markCleanExit('SIGTERM', 1234);
  await logger.flush();
  assert.equal(existsSync(markerFile), false);
  const stopped = readLines(logFile).at(-1);
  assert.equal(stopped?.msg, 'server_stopped');
  assert.deepEqual(stopped?.data, { reason: 'SIGTERM', uptimeMs: 1234 });
  // Idempotent: a second exit report writes nothing and removes nothing.
  const before = stamp(logFile);
  lifecycle.markCleanExit('SIGTERM', 9999);
  await logger.flush();
  assert.deepEqual(stamp(logFile), before);

  // The next boot sees no previous marker.
  const nextLogger = makeLogger(logFile);
  const next = makeLifecycle(dir, { logger: nextLogger, bootId: 'boot-next', pid: 999 });
  assert.equal(next.lifecycle.inspectPreviousBoot(), null);
  next.lifecycle.commitBoot(null);
  await nextLogger.flush();
  assert.equal(
    readLines(logFile).some((line) => line.msg === 'boot_unclean'),
    false,
  );
});

test('a leftover marker reports boot_unclean with the last log line as a clue', async () => {
  const dir = tempDir('unclean');
  const { logFile } = seedOld(dir, ['run_started', 'turn_end']);
  const logger = makeLogger(logFile);
  const { lifecycle, markerFile } = makeLifecycle(dir, { logger });
  assert.equal(existsSync(markerFile), true);

  const previous = lifecycle.inspectPreviousBoot();
  assert.deepEqual(previous, {
    ...OLD_MARKER,
    lastLogTs: '2026-12-19T23:30:00.000Z',
    lastLogMsg: 'turn_end',
  });
  // Inspection is read-only.
  assert.equal(
    readLines(logFile)
      .map((line) => line.msg)
      .join(','),
    'run_started,turn_end',
  );

  lifecycle.commitBoot(previous);
  await logger.flush();
  const lines = readLines(logFile);
  assert.deepEqual(
    lines.map((line) => line.msg),
    ['run_started', 'turn_end', 'boot_unclean', 'server_started'],
  );
  const unclean = lines[2]!;
  assert.equal(unclean.level, 'warn');
  assert.equal(unclean.bindings.module, 'server');
  assert.deepEqual(unclean.data, {
    previous: {
      bootId: 'boot-old',
      pid: 1111,
      startedAt: '2026-12-19T23:00:00.000Z',
      owner: 'cli',
      port: 8987,
      buildId: 'build-0',
      lastLogTs: '2026-12-19T23:30:00.000Z',
      lastLogMsg: 'turn_end',
    },
  });
});

test('startup order reads the old last line before this boot writes log_config_invalid', async () => {
  const dir = tempDir('order');
  const { logFile } = seedOld(dir, ['run_started', 'turn_end']);
  // An error floor still records the lifecycle lines through logAlways.
  const logger = makeLogger(logFile, 'error');
  const { lifecycle } = makeLifecycle(dir, {
    logger,
    warnings: ['忽略日志指令 "ws=loud"：无效级别'],
    source: 'env',
  });
  const previous = lifecycle.inspectPreviousBoot();
  assert.equal((previous as PreviousBoot).lastLogMsg, 'turn_end');

  lifecycle.commitBoot(previous);
  await logger.flush();
  const lines = readLines(logFile);
  assert.deepEqual(
    lines.map((line) => line.msg),
    ['run_started', 'turn_end', 'boot_unclean', 'log_config_invalid', 'server_started'],
  );
  const unclean = lines.find((line) => line.msg === 'boot_unclean');
  assert.equal(unclean?.data?.previous?.lastLogMsg, 'turn_end');
  assert.equal(unclean?.data?.previous?.lastLogTs, '2026-12-19T23:30:00.000Z');
  const configInvalid = lines.find((line) => line.msg === 'log_config_invalid');
  assert.equal(configInvalid?.level, 'warn');
  assert.deepEqual(configInvalid?.data, {
    source: 'env',
    warnings: ['忽略日志指令 "ws=loud"：无效级别'],
  });
  // The new marker carries only this boot's facts.
  const marker = JSON.parse(readFileSync(path.join(dir, 'last-run.json'), 'utf8')) as BootMarker;
  assert.equal(marker.bootId, 'boot-new');
  assert.equal(marker.exitReason, undefined);
});

test('server_stopped is written past an error level floor', async () => {
  const dir = tempDir('always');
  const logFile = path.join(dir, 'server.jsonl');
  const logger = makeLogger(logFile, 'error');
  const { lifecycle, markerFile } = makeLifecycle(dir, { logger });
  lifecycle.commitBoot(null);
  assert.equal(existsSync(markerFile), true);
  lifecycle.markCleanExit('SIGINT', 50);
  await logger.flush();
  assert.equal(existsSync(markerFile), false);
  const lines = readLines(logFile);
  assert.deepEqual(
    lines.map((line) => line.msg),
    ['server_started', 'server_stopped'],
  );
  assert.equal(lines[1]?.level, 'info');
});

test('an uncaught exit keeps the marker with exitReason and the next boot reports it', async () => {
  const dir = tempDir('crash');
  const logFile = path.join(dir, 'server.jsonl');
  const logger = makeLogger(logFile);
  const { lifecycle, markerFile } = makeLifecycle(dir, { logger });
  lifecycle.commitBoot(null);
  lifecycle.markCrashExit('uncaught');
  await logger.flush();
  assert.equal(existsSync(markerFile), true);
  const marker = JSON.parse(readFileSync(markerFile, 'utf8')) as BootMarker;
  assert.equal(marker.exitReason, 'uncaught');
  assert.equal(
    readLines(logFile).some((line) => line.msg === 'server_stopped'),
    false,
  );

  const nextLog = path.join(dir, 'next.jsonl');
  const nextLogger = makeLogger(nextLog);
  // The previous log clue still comes from the shared server log file.
  const nextLifecycle = createBootLifecycle({
    logger: nextLogger,
    markerFile,
    logFile,
    bootId: 'boot-next',
    pid: 5555,
    port: 8987,
    owner: 'cli',
    buildId: 'build-2',
    stateDir: dir,
    startedAt: '2026-12-20T02:00:00.000Z',
  });
  const previous = nextLifecycle.inspectPreviousBoot();
  assert.equal(previous?.exitReason, 'uncaught');
  assert.equal(previous?.bootId, 'boot-new');
  nextLifecycle.commitBoot(previous);
  await nextLogger.flush();
  const unclean = readLines(nextLog).find((line) => line.msg === 'boot_unclean');
  assert.equal(unclean?.data?.previous?.exitReason, 'uncaught');
  assert.equal(nextLifecycle.inspectPreviousBoot()?.bootId, 'boot-next');
});

test('ownership gate: exit marking before commitBoot leaves the old marker and log untouched', () => {
  const dir = tempDir('uncommitted');
  const { markerFile, logFile } = seedOld(dir, ['run_started', 'turn_end']);
  const markerMtime = setOldMtime(markerFile);
  const logMtime = setOldMtime(logFile);
  const markerBefore = readFileSync(markerFile);
  const logBefore = readFileSync(logFile);

  const logger = makeLogger(logFile);
  const { lifecycle } = makeLifecycle(dir, { logger });
  lifecycle.markCleanExit('SIGTERM', 10);
  lifecycle.markCrashExit('uncaught');

  assert.equal(statSync(markerFile).mtimeMs, markerMtime);
  assert.equal(statSync(logFile).mtimeMs, logMtime);
  assert.deepEqual(readFileSync(markerFile), markerBefore);
  assert.deepEqual(readFileSync(logFile), logBefore);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /本次启动尚未提交/);
});

test('ownership gate: a marker rewritten with another pid or bootId is never touched', async () => {
  const dir = tempDir('foreign');
  const logFile = path.join(dir, 'server.jsonl');
  const logger = makeLogger(logFile);
  const { lifecycle, markerFile } = makeLifecycle(dir, { logger });
  lifecycle.commitBoot(null);
  await logger.flush();
  const foreign: BootMarker = { ...OLD_MARKER, pid: 9999, bootId: 'other-boot' };
  writeFileSync(markerFile, `${JSON.stringify(foreign, null, 2)}\n`);
  const markerMtime = setOldMtime(markerFile);
  const markerBefore = readFileSync(markerFile);
  const logBefore = readFileSync(logFile);

  lifecycle.markCleanExit('SIGTERM', 10);
  lifecycle.markCrashExit('uncaught');
  await logger.flush();

  assert.equal(statSync(markerFile).mtimeMs, markerMtime);
  assert.deepEqual(readFileSync(markerFile), markerBefore);
  assert.deepEqual(readFileSync(logFile), logBefore);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /其他实例/);
});

test('abortBoot removes this boot marker without server_stopped and the next boot is clean', async () => {
  const dir = tempDir('abort');
  const logFile = path.join(dir, 'server.jsonl');
  const logger = makeLogger(logFile);
  const { lifecycle, markerFile } = makeLifecycle(dir, { logger });
  lifecycle.commitBoot(null);
  await logger.flush();
  assert.equal(existsSync(markerFile), true);

  lifecycle.abortBoot();
  assert.equal(existsSync(markerFile), false);
  assert.deepEqual(
    readLines(logFile).map((line) => line.msg),
    ['server_started'],
  );
  // Ended: a later exit path cannot write a stopped line for this boot.
  lifecycle.markCleanExit('SIGTERM', 10);
  lifecycle.markCrashExit('uncaught');
  await logger.flush();
  assert.deepEqual(
    readLines(logFile).map((line) => line.msg),
    ['server_started'],
  );

  const nextLogger = makeLogger(logFile);
  const next = makeLifecycle(dir, { logger: nextLogger, bootId: 'boot-next', pid: 999 });
  assert.equal(next.lifecycle.inspectPreviousBoot(), null);
  next.lifecycle.commitBoot(null);
  await nextLogger.flush();
  assert.equal(
    readLines(logFile).some((line) => line.msg === 'boot_unclean'),
    false,
  );
});

test('ownership gate: abortBoot before commitBoot or with a foreign marker leaves files untouched', async () => {
  const dir = tempDir('abort-gate');
  const { markerFile, logFile } = seedOld(dir, ['run_started', 'turn_end']);
  const markerMtime = setOldMtime(markerFile);
  const logMtime = setOldMtime(logFile);
  const markerBefore = readFileSync(markerFile);
  const logBefore = readFileSync(logFile);
  const logger = makeLogger(logFile);

  const uncommitted = makeLifecycle(dir, { logger }).lifecycle;
  uncommitted.abortBoot();
  assert.equal(statSync(markerFile).mtimeMs, markerMtime);
  assert.equal(statSync(logFile).mtimeMs, logMtime);
  assert.deepEqual(readFileSync(markerFile), markerBefore);
  assert.deepEqual(readFileSync(logFile), logBefore);
  assert.match(warnings[0]!, /本次启动尚未提交/);

  warnings = [];
  const committed = makeLifecycle(dir, { logger, bootId: 'boot-next', pid: 555 }).lifecycle;
  committed.commitBoot(null);
  await logger.flush();
  const foreign: BootMarker = { ...OLD_MARKER, pid: 9999, bootId: 'other-boot' };
  writeFileSync(markerFile, `${JSON.stringify(foreign, null, 2)}\n`);
  const foreignBefore = readFileSync(markerFile);
  const logAfterCommit = stamp(logFile);
  committed.abortBoot();
  await logger.flush();
  assert.deepEqual(readFileSync(markerFile), foreignBefore);
  assert.deepEqual(stamp(logFile), logAfterCommit);
  assert.match(warnings[0]!, /其他实例/);
});

test('unhandled rejection logs a redacted, bounded error line and leaves the marker intact', async () => {
  const dir = tempDir('rejection');
  const logFile = path.join(dir, 'server.jsonl');
  const logger = makeLogger(logFile);
  const { lifecycle, markerFile } = makeLifecycle(dir, { logger });
  lifecycle.commitBoot(null);
  const markerBefore = stamp(markerFile);
  const error = new Error(`token=supersecret ${'x'.repeat(700)}`);
  error.name = 'DemoRejection';
  error.stack = `${error.name}: ${error.message}\n${'at frame\n'.repeat(400)}`;
  lifecycle.logUnhandledRejection(error);
  await logger.flush();

  const lines = readLines(logFile);
  const last = lines.at(-1)!;
  assert.equal(last.msg, 'unhandled_rejection');
  assert.equal(last.level, 'error');
  assert.equal(last.bindings.module, 'server');
  assert.equal(last.data?.error?.name, 'DemoRejection');
  assert.ok((last.data?.error?.message.length ?? 0) > 0);
  assert.ok((last.data?.error?.message.length ?? 0) <= 500);
  assert.ok((last.data?.stack.length ?? 0) > 1000);
  assert.ok((last.data?.stack.length ?? 0) <= 2000);
  assert.equal(readFileSync(logFile, 'utf8').includes('supersecret'), false);
  assert.deepEqual(stamp(markerFile), markerBefore);
  assert.equal(
    lines.some((line) => line.msg === 'server_stopped'),
    false,
  );
});

test('marker I/O failures warn once and never block startup or exit', async () => {
  const dir = tempDir('io-failure');
  const logFile = path.join(dir, 'server.jsonl');
  const blocker = path.join(dir, 'not-a-dir');
  writeFileSync(blocker, 'x');
  // The marker's parent is a regular file, so both read and write fail.
  const markerFile = path.join(blocker, 'last-run.json');
  const logger = makeLogger(logFile);
  const lifecycle = createBootLifecycle({
    logger,
    markerFile,
    logFile,
    bootId: 'boot-new',
    pid: 4321,
    port: 8987,
    owner: 'cli',
    buildId: 'build-1',
    stateDir: dir,
  });
  assert.equal(lifecycle.inspectPreviousBoot(), null);
  lifecycle.commitBoot(null);
  lifecycle.markCleanExit('SIGTERM', 1);
  await logger.flush();
  assert.deepEqual(
    readLines(logFile).map((line) => line.msg),
    ['server_started'],
  );
  assert.equal(warnings.length, 1);
});

/* ------------------------- real child process cases ------------------------ */

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

/**
 * A stand-in Hermit server that is a real process with a Hermit-shaped
 * command line (`node --import tsx …/server/src/index.ts`) and a controllable
 * `/api/health` response. Ownership files naming its pid pass the identity
 * check (start time and command line match), so guard tests can keep a live
 * owner around while the second instance is signalled before it commits.
 */
async function spawnFakeHermit(
  status: number,
  delayMs: number,
): Promise<{ pid: number; port: number; close: () => Promise<void>; firstRequest: Promise<void> }> {
  const dir = tempDir('fake-hermit');
  const script = path.join(dir, 'server', 'src', 'index.ts');
  mkdirSync(path.dirname(script), { recursive: true });
  writeFileSync(
    script,
    `import { createServer } from 'node:http';\n` +
      `const status = Number(process.env.FAKE_HERMIT_STATUS);\n` +
      `const delay = Number(process.env.FAKE_HERMIT_DELAY);\n` +
      `let first = true;\n` +
      `const server = createServer((req, res) => {\n` +
      `  req.resume();\n` +
      `  if (req.url !== '/api/health') { res.statusCode = 404; res.end(); return; }\n` +
      `  if (first) { first = false; console.log('REQ'); }\n` +
      `  setTimeout(() => {\n` +
      `    if (res.destroyed) return;\n` +
      `    res.statusCode = status;\n` +
      `    res.setHeader('content-type', 'application/json');\n` +
      `    res.end(status === 401 ? 'unauthorized' : JSON.stringify({ app: 'hermit' }));\n` +
      `  }, delay);\n` +
      `});\n` +
      `server.listen(0, '127.0.0.1', () => {\n` +
      `  const address = server.address();\n` +
      `  if (address && typeof address === 'object') console.log('PORT=' + address.port);\n` +
      `});\n`,
  );
  const child = spawn(process.execPath, ['--import', 'tsx', script], {
    cwd: serverRoot,
    env: { ...process.env, FAKE_HERMIT_STATUS: String(status), FAKE_HERMIT_DELAY: String(delayMs) },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  let markRequest: () => void = () => {};
  const firstRequest = new Promise<void>((resolve) => {
    markRequest = resolve;
  });
  let stdout = '';
  let settled = false;
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`fake Hermit did not start: ${stdout}`));
    }, 15_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes('REQ')) markRequest();
      const match = /PORT=(\d+)/.exec(stdout);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`fake Hermit exited early (code=${code})`));
    });
  });
  return {
    pid: child.pid!,
    port,
    firstRequest,
    close: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill('SIGTERM');
      }),
  };
}

function childEnv(stateDir: string, port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HERMIT_STATE_DIR: stateDir,
    HERMIT_DATA_DIR: stateDir,
    HERMIT_TOKEN: 'lifecycle-test-token',
    PORT: String(port),
    HERMIT_OWNER: 'cli',
    HERMIT_TERMINAL_DISABLED: '1',
    CLAUDE_CONFIG_DIR: path.join(stateDir, 'claude'),
    CODEX_HOME: path.join(stateDir, 'codex'),
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.HERMIT_LOG_LEVEL;
  return env;
}

function waitExit(
  child: ChildProcess,
  timeoutMs = 20_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`child did not exit in ${timeoutMs}ms: ${stderr}`));
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      // Give stderr a tick to flush.
      setTimeout(() => resolve({ code, signal, stderr }), 20);
    });
  });
}

async function waitHealthy(port: number, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { Authorization: 'Bearer lifecycle-test-token' },
        signal: AbortSignal.timeout(400),
      });
      if (response.ok) return true;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

function seedStateForGuard(dir: string, ownerPid: number, ownerPort: number): { markerFile: string; logFile: string } {
  mkdirSync(path.join(dir, 'logs'), { recursive: true });
  const markerFile = path.join(dir, 'logs', 'last-run.json');
  const logFile = path.join(dir, 'logs', 'server.jsonl');
  const marker = {
    bootId: 'live-boot',
    pid: ownerPid,
    startedAt: '2026-12-19T23:00:00.000Z',
    owner: 'cli',
    port: ownerPort,
    buildId: 'build-live',
  };
  writeFileSync(markerFile, `${JSON.stringify(marker)}\n`, { mode: 0o600 });
  writeFileSync(
    logFile,
    `${JSON.stringify({
      ts: '2026-12-19T23:30:00.000Z',
      level: 'info',
      msg: 'turn_end',
      bindings: { module: 'server', bootId: 'live-boot' },
    })}\n`,
    { mode: 0o600 },
  );
  const ownerStart = processIdentityOf(ownerPid);
  writeFileSync(
    path.join(dir, 'server.json'),
    JSON.stringify({
      app: 'hermit',
      pid: ownerPid,
      port: ownerPort,
      host: '127.0.0.1',
      version: '0.2.0',
      buildId: 'build-live',
      startedAt: new Date().toISOString(),
      ...(ownerStart ? { processStart: ownerStart.startToken } : {}),
      owner: 'cli',
      logFile: '',
    }),
    { mode: 0o600 },
  );
  return { markerFile, logFile };
}

interface SpawnedServer {
  child: ChildProcess;
  exited: ReturnType<typeof waitExit>;
}

function spawnServerProcess(dir: string, port: number): SpawnedServer {
  const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
    cwd: serverRoot,
    env: childEnv(dir, port),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  return { child, exited: waitExit(child, 60_000) };
}

async function startLiveServer(dir: string, port: number): Promise<SpawnedServer> {
  const server = spawnServerProcess(dir, port);
  const ready = await waitHealthy(port);
  assert.equal(ready, true, 'live owner server did not become healthy');
  return server;
}

async function killServer(server: SpawnedServer): Promise<void> {
  if (server.child.exitCode === null && server.child.signalCode === null) {
    server.child.kill('SIGKILL');
  }
  await server.exited;
}

test('a second instance rejected by the instance guard exits 75 without touching marker or log', {
  timeout: 30_000,
}, async () => {
  const dir = tempDir('guard');
  const fake = await spawnFakeHermit(401, 0);
  try {
    const { markerFile, logFile } = seedStateForGuard(dir, fake.pid, fake.port);
    const markerMtime = setOldMtime(markerFile);
    const logMtime = setOldMtime(logFile);
    const markerBefore = readFileSync(markerFile);
    const logBefore = readFileSync(logFile);
    const port = await freePort();
    const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
      cwd: serverRoot,
      env: childEnv(dir, port),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const result = await waitExit(child);
    assert.equal(result.code, 75, result.stderr);
    assert.match(result.stderr, /已有实例在运行/);
    assert.equal(statSync(markerFile).mtimeMs, markerMtime);
    assert.equal(statSync(logFile).mtimeMs, logMtime);
    assert.deepEqual(readFileSync(markerFile), markerBefore);
    assert.deepEqual(readFileSync(logFile), logBefore);
  } finally {
    await fake.close();
  }
});

function seedLockedGuardOwner(
  dir: string,
  ownerPid: number,
  ownerPort: number,
): { files: string[]; serviceLog: string } {
  const { markerFile, logFile } = seedStateForGuard(dir, ownerPid, ownerPort);
  const lockFile = path.join(dir, 'instance.lock');
  const ownerStart = processIdentityOf(ownerPid);
  writeFileSync(
    lockFile,
    `${JSON.stringify({
      pid: ownerPid,
      bootId: 'live-boot',
      startedAt: new Date().toISOString(),
      ...(ownerStart ? { processStart: ownerStart.startToken } : {}),
    })}\n`,
    { mode: 0o600 },
  );
  const serverLog = path.join(dir, 'logs', 'server.log');
  writeFileSync(serverLog, '{"msg":"owner-log"}\n', { mode: 0o600 });
  const stopMarker = path.join(dir, 'server.stop.json');
  writeFileSync(
    stopMarker,
    `${JSON.stringify({
      version: 1,
      pid: ownerPid,
      bootId: 'live-boot',
      requestedAt: new Date().toISOString(),
      reason: 'api',
    })}\n`,
    { mode: 0o600 },
  );
  return {
    files: [path.join(dir, 'server.json'), lockFile, markerFile, logFile, serverLog, stopMarker],
    serviceLog: path.join(dir, 'logs', 'service.log'),
  };
}

test('B1: non-managed busy instance exits 75 and leaves every owner file byte-identical', {
  timeout: 30_000,
}, async () => {
  const dir = tempDir('b1-busy');
  const fake = await spawnFakeHermit(401, 0);
  try {
    const { files, serviceLog } = seedLockedGuardOwner(dir, fake.pid, fake.port);
    const before = new Map(files.map((file) => [file, readFileSync(file)]));
    let stderr = '';
    const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
      cwd: serverRoot,
      env: childEnv(dir, await freePort()),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const result = await waitExit(child);
    stderr = result.stderr;
    assert.equal(result.code, 75, stderr);
    assert.match(stderr, /已有实例在运行/);
    for (const [file, bytes] of before) {
      assert.deepEqual(readFileSync(file), bytes, `${path.basename(file)} changed`);
    }
    assert.equal(existsSync(serviceLog), false, 'non-managed exits never write service.log');
  } finally {
    await fake.close();
  }
});

test('B1: managed busy instance exits 0 with one JSON stderr line and service.log while owner files stay intact', {
  timeout: 30_000,
}, async () => {
  const dir = tempDir('b1-managed-busy');
  const fake = await spawnFakeHermit(401, 0);
  try {
    const { files, serviceLog } = seedLockedGuardOwner(dir, fake.pid, fake.port);
    const before = new Map(files.map((file) => [file, readFileSync(file)]));
    const env = childEnv(dir, await freePort());
    env.HERMIT_SERVICE_MANAGED = '1';
    const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
      cwd: serverRoot,
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const result = await waitExit(child);
    assert.equal(result.code, 0, result.stderr);
    const lines = result.stderr.split('\n').filter((line) => line.trim().length > 0);
    assert.equal(lines.length, 1, result.stderr);
    const record = JSON.parse(lines[0]!) as { event: string; reason: string; ts: string; pid: number };
    assert.equal(record.event, 'server_service_skipped_busy');
    assert.equal(record.reason, 'instance_lock_live');
    assert.equal(typeof record.ts, 'string');
    assert.equal(typeof record.pid, 'number');
    assert.equal(existsSync(serviceLog), true);
    const serviceLines = readFileSync(serviceLog, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
    assert.equal(serviceLines.length, 1);
    assert.deepEqual(JSON.parse(serviceLines[0]!), record);
    for (const [file, bytes] of before) {
      assert.deepEqual(readFileSync(file), bytes, `${path.basename(file)} changed`);
    }
  } finally {
    await fake.close();
  }
});

test('a second instance signalled before commit leaves the live marker and log unchanged', {
  timeout: 45_000,
}, async () => {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    const dir = tempDir(`precommit-${signal}`);
    const fake = await spawnFakeHermit(401, 3_000);
    try {
      const { markerFile, logFile } = seedStateForGuard(dir, fake.pid, fake.port);
      const markerMtime = setOldMtime(markerFile);
      const logMtime = setOldMtime(logFile);
      const markerBefore = readFileSync(markerFile);
      const logBefore = readFileSync(logFile);
      const port = await freePort();
      const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
        cwd: serverRoot,
        env: childEnv(dir, port),
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      await fake.firstRequest;
      child.kill(signal);
      const result = await waitExit(child);
      assert.equal(result.signal, signal, result.stderr);
      assert.equal(statSync(markerFile).mtimeMs, markerMtime);
      assert.equal(statSync(logFile).mtimeMs, logMtime);
      assert.deepEqual(readFileSync(markerFile), markerBefore);
      assert.deepEqual(readFileSync(logFile), logBefore);
      const parsed = readLines(logFile).map((line) => line.msg);
      assert.equal(parsed.includes('server_stopped'), false);
    } finally {
      await fake.close();
    }
  }
});

test('a real unhandled rejection is logged without exiting or marking the boot unclean', {
  timeout: 40_000,
}, async () => {
  const dir = tempDir('real-rejection');
  const port = await freePort();
  const wrapper = path.join(dir, 'wrapper.mjs');
  const indexUrl = pathToFileURL(serverEntry).href;
  writeFileSync(
    wrapper,
    `setTimeout(() => {\n` +
      `  Promise.reject(new Error('lifecycle-unhandled-demo'));\n` +
      `}, 4000);\n` +
      `await import(${JSON.stringify(indexUrl)});\n`,
  );
  const child = spawn(process.execPath, ['--import', 'tsx', wrapper], {
    cwd: serverRoot,
    env: childEnv(dir, port),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  try {
    const healthUrl = `http://127.0.0.1:${port}/api/health`;
    const deadline = Date.now() + 15_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(healthUrl, {
          headers: { Authorization: 'Bearer lifecycle-test-token' },
          signal: AbortSignal.timeout(500),
        });
        if (response.ok) {
          ready = true;
          break;
        }
      } catch {
        /* not listening yet */
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(ready, true, `server did not become ready: ${stderr}`);

    const logFile = path.join(dir, 'logs', 'server.jsonl');
    const markerFile = path.join(dir, 'logs', 'last-run.json');
    const rejectDeadline = Date.now() + 10_000;
    let rejection: ParsedLine | undefined;
    while (Date.now() < rejectDeadline) {
      rejection = readLines(logFile).find((line) => line.msg === 'unhandled_rejection');
      if (rejection) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(rejection, `no unhandled_rejection line: ${stderr}`);
    assert.equal(rejection.level, 'error');
    assert.equal(rejection.bindings.module, 'server');
    assert.equal(rejection.data?.error?.name, 'Error');
    assert.equal(rejection.data?.error?.message, 'lifecycle-unhandled-demo');
    assert.equal(typeof rejection.data?.stack, 'string');
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    const marker = JSON.parse(readFileSync(markerFile, 'utf8')) as { bootId: string; exitReason?: string };
    assert.equal(marker.exitReason, undefined);
    assert.equal(parseLogLine(JSON.stringify(rejection))?.msg, 'unhandled_rejection');

    child.kill('SIGTERM');
    const result = await waitExit(child);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(existsSync(markerFile), false);
    const messages = readLines(logFile).map((line) => line.msg);
    assert.ok(messages.includes('server_stopped'));
    assert.equal(messages.includes('boot_unclean'), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

test('a second instance rejected by a live instance lock exits 75 without touching marker or log', {
  timeout: 40_000,
}, async () => {
  const dir = tempDir('live-lock');
  const ownerPort = await freePort();
  const owner = await startLiveServer(dir, ownerPort);
  try {
    const markerFile = path.join(dir, 'logs', 'last-run.json');
    const logFile = path.join(dir, 'logs', 'server.jsonl');
    const lockFile = path.join(dir, 'instance.lock');
    // Let the owner's startup background work settle before snapshotting.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const lockBefore = readFileSync(lockFile);
    const ownerLock = JSON.parse(lockBefore.toString()) as { pid: number; processStart?: string };
    assert.equal(ownerLock.pid, owner.child.pid);
    assert.equal(typeof ownerLock.processStart, 'string');
    const markerMtime = setOldMtime(markerFile);
    const markerBefore = readFileSync(markerFile);
    const ownerBootId = (JSON.parse(markerBefore.toString()) as { bootId: string }).bootId;
    const port = await freePort();
    const second = spawnServerProcess(dir, port);
    const result = await second.exited;
    assert.equal(result.code, 75, result.stderr);
    assert.match(result.stderr, /已有实例在运行/);
    assert.equal(statSync(markerFile).mtimeMs, markerMtime);
    assert.deepEqual(readFileSync(markerFile), markerBefore);
    assert.deepEqual(readFileSync(lockFile), lockBefore);
    // The owner may append background lines; the rejected second must not add
    // a lifecycle line or any line under its own bootId.
    const lines = readLines(logFile);
    assert.ok(lines.length > 0);
    assert.ok(lines.every((line) => line.bindings.bootId === ownerBootId));
    const messages = lines.map((line) => line.msg);
    assert.equal(messages.filter((msg) => msg === 'server_started').length, 1);
    assert.equal(messages.includes('boot_unclean'), false);
    assert.equal(messages.includes('server_stopped'), false);
  } finally {
    await killServer(owner);
  }
});

test('a live server.json pid without a listening port still rejects a second instance with 75', {
  timeout: 40_000,
}, async () => {
  const dir = tempDir('live-json-down');
  const ownerPort = await freePort();
  const owner = await startLiveServer(dir, ownerPort);
  try {
    const instanceFile = path.join(dir, 'server.json');
    const lockFile = path.join(dir, 'instance.lock');
    const markerFile = path.join(dir, 'logs', 'last-run.json');
    const logFile = path.join(dir, 'logs', 'server.jsonl');
    await new Promise((resolve) => setTimeout(resolve, 500));
    const claim = JSON.parse(readFileSync(instanceFile, 'utf8')) as Record<string, unknown>;
    assert.equal(claim.pid, owner.child.pid);
    assert.equal(typeof claim.processStart, 'string');
    // Keep the live Hermit identity in server.json but point it at a port
    // nothing listens on, and remove the lock so only server.json gates.
    const unlisteningPort = await freePort();
    const serverJson = `${JSON.stringify({ ...claim, port: unlisteningPort })}\n`;
    writeFileSync(instanceFile, serverJson, { mode: 0o600 });
    unlinkSync(lockFile);
    const markerMtime = setOldMtime(markerFile);
    const markerBefore = readFileSync(markerFile);
    const ownerBootId = (JSON.parse(markerBefore.toString()) as { bootId: string }).bootId;
    const port = await freePort();
    const second = spawnServerProcess(dir, port);
    const result = await second.exited;
    assert.equal(result.code, 75, result.stderr);
    assert.match(result.stderr, /已有实例在运行/);
    assert.equal(statSync(markerFile).mtimeMs, markerMtime);
    assert.deepEqual(readFileSync(markerFile), markerBefore);
    assert.equal(readFileSync(instanceFile, 'utf8'), serverJson);
    assert.equal(existsSync(lockFile), false);
    const lines = readLines(logFile);
    assert.ok(lines.length > 0);
    assert.ok(lines.every((line) => line.bindings.bootId === ownerBootId));
    const messages = lines.map((line) => line.msg);
    assert.equal(messages.filter((msg) => msg === 'server_started').length, 1);
    assert.equal(messages.includes('boot_unclean'), false);
    assert.equal(messages.includes('server_stopped'), false);
  } finally {
    await killServer(owner);
  }
});

test('stale ownership files naming a live unrelated pid are reclaimed instead of exiting 75', {
  timeout: 90_000,
}, async () => {
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const unrelatedPid = bystander.pid!;
  const bystanderExit = new Promise<void>((resolve) => {
    bystander.once('exit', () => resolve());
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const cases: Array<'server.json' | 'instance.lock' | 'both' | 'legacy-both'> = [
    'server.json',
    'instance.lock',
    'both',
    'legacy-both',
  ];
  try {
    for (const kind of cases) {
      const dir = tempDir(`recycled-${kind.replace('.', '-')}`);
      const port = await freePort();
      const newFields = kind === 'legacy-both' ? {} : { processStart: 'Fri Dec 19 00:00:00 2025' };
      const staleJson = JSON.stringify({
        app: 'hermit',
        pid: unrelatedPid,
        port,
        host: '127.0.0.1',
        version: '0.2.0',
        buildId: 'old',
        startedAt: '2026-12-19T00:00:00.000Z',
        ...newFields,
        owner: 'cli',
        logFile: '',
      });
      const staleLock = JSON.stringify({
        pid: unrelatedPid,
        bootId: 'recycled-boot',
        startedAt: '2026-12-19T00:00:00.000Z',
        ...newFields,
      });
      if (kind === 'server.json' || kind === 'both' || kind === 'legacy-both') {
        writeFileSync(path.join(dir, 'server.json'), staleJson, { mode: 0o600 });
      }
      if (kind === 'instance.lock' || kind === 'both' || kind === 'legacy-both') {
        writeFileSync(path.join(dir, 'instance.lock'), staleLock, { mode: 0o600 });
      }
      const server = spawnServerProcess(dir, port);
      try {
        assert.equal(await waitHealthy(port), true, `${kind}: server did not start`);
        const markerFile = path.join(dir, 'logs', 'last-run.json');
        const logFile = path.join(dir, 'logs', 'server.jsonl');
        assert.equal(existsSync(markerFile), true, kind);
        const instance = JSON.parse(readFileSync(path.join(dir, 'server.json'), 'utf8')) as {
          pid: number;
          processStart?: string;
        };
        assert.equal(instance.pid, server.child.pid, `${kind}: server.json was not replaced`);
        assert.equal(typeof instance.processStart, 'string', `${kind}: server.json has no process identity`);
        const lock = JSON.parse(readFileSync(path.join(dir, 'instance.lock'), 'utf8')) as {
          pid: number;
          processStart?: string;
        };
        assert.equal(lock.pid, server.child.pid, `${kind}: instance.lock was not reclaimed`);
        assert.equal(typeof lock.processStart, 'string', `${kind}: instance.lock has no process identity`);
        server.child.kill('SIGTERM');
        const result = await server.exited;
        assert.equal(result.code, 0, `${kind}: ${result.stderr}`);
        assert.equal(existsSync(markerFile), false, kind);
        assert.equal(existsSync(path.join(dir, 'server.json')), false, kind);
        assert.equal(existsSync(path.join(dir, 'instance.lock')), false, kind);
        const messages = readLines(logFile).map((line) => line.msg);
        assert.equal(messages.includes('boot_unclean'), false, kind);
        assert.ok(messages.includes('server_started'), kind);
        assert.ok(messages.includes('server_stopped'), kind);
      } finally {
        if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill('SIGKILL');
        await server.exited;
      }
    }
  } finally {
    bystander.kill('SIGKILL');
    await bystanderExit;
  }
});

test('concurrent starts elect one owner without false boot_unclean or lost server_stopped', {
  timeout: 90_000,
}, async () => {
  for (let round = 0; round < 3; round += 1) {
    const dir = tempDir(`race-${round}`);
    const port = await freePort();
    const env = childEnv(dir, port);
    const a = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
      cwd: serverRoot,
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const b = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
      cwd: serverRoot,
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const aExit = waitExit(a, 40_000);
    const bExit = waitExit(b, 40_000);
    try {
      const firstExit = await Promise.race([
        aExit.then((result) => ({ child: a, result })),
        bExit.then((result) => ({ child: b, result })),
      ]);
      const loser = firstExit.child;
      const survivor = loser === a ? b : a;
      const survivorExit = loser === a ? bExit : aExit;
      assert.equal(firstExit.result.code, 75, `round ${round}: ${firstExit.result.stderr}`);
      assert.match(firstExit.result.stderr, /已有实例在运行/);

      assert.equal(await waitHealthy(port), true, `round ${round}: survivor did not listen`);
      await new Promise((resolve) => setTimeout(resolve, 300));

      const markerFile = path.join(dir, 'logs', 'last-run.json');
      const logFile = path.join(dir, 'logs', 'server.jsonl');
      const instanceFile = path.join(dir, 'server.json');
      const lockFile = path.join(dir, 'instance.lock');
      const marker = JSON.parse(readFileSync(markerFile, 'utf8')) as { pid: number; bootId: string };
      assert.equal(marker.pid, survivor.pid, `round ${round}: marker belongs to another process`);
      assert.equal((JSON.parse(readFileSync(instanceFile, 'utf8')) as { pid: number }).pid, survivor.pid);
      let messages = readLines(logFile).map((line) => line.msg);
      assert.equal(messages.filter((msg) => msg === 'boot_unclean').length, 0, `round ${round}`);
      assert.equal(messages.filter((msg) => msg === 'server_started').length, 1, `round ${round}`);
      assert.equal(messages.includes('server_stopped'), false);

      survivor.kill('SIGTERM');
      const clean = await survivorExit;
      assert.equal(clean.code, 0, `round ${round}: ${clean.stderr}`);
      assert.equal(existsSync(markerFile), false);
      assert.equal(existsSync(lockFile), false);
      assert.equal(existsSync(instanceFile), false);
      messages = readLines(logFile).map((line) => line.msg);
      assert.equal(messages.filter((msg) => msg === 'server_stopped').length, 1, `round ${round}`);
      assert.equal(messages.includes('boot_unclean'), false);
    } finally {
      for (const child of [a, b]) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
      await Promise.allSettled([aExit, bExit]);
    }
  }
});

test('a listen failure on a foreign-occupied port leaves no marker and the next start is clean', {
  timeout: 45_000,
}, async () => {
  const dir = tempDir('addr-in-use');
  const port = await freePort();
  const blocker = createServer((_req, res) => {
    res.statusCode = 404;
    res.end('not hermit');
  });
  await new Promise<void>((resolve) => blocker.listen(port, '127.0.0.1', resolve));
  let blockerClosed = false;
  const closeBlocker = async (): Promise<void> => {
    if (blockerClosed) return;
    blockerClosed = true;
    blocker.closeAllConnections?.();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  };
  try {
    const failed = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
      cwd: serverRoot,
      env: childEnv(dir, port),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const result = await waitExit(failed);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /EADDRINUSE/);
    const markerFile = path.join(dir, 'logs', 'last-run.json');
    const logFile = path.join(dir, 'logs', 'server.jsonl');
    const lockFile = path.join(dir, 'instance.lock');
    assert.equal(existsSync(markerFile), false);
    assert.equal(existsSync(lockFile), false);
    assert.equal(existsSync(path.join(dir, 'server.json')), false);
    const failedMessages = readLines(logFile).map((line) => line.msg);
    assert.equal(failedMessages.includes('server_stopped'), false);
    assert.equal(failedMessages.includes('boot_unclean'), false);

    await closeBlocker();
    const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
      cwd: serverRoot,
      env: childEnv(dir, port),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    try {
      assert.equal(await waitHealthy(port), true);
      child.kill('SIGTERM');
      const clean = await waitExit(child);
      assert.equal(clean.code, 0, clean.stderr);
      const messages = readLines(logFile).map((line) => line.msg);
      assert.equal(messages.includes('boot_unclean'), false);
      assert.ok(messages.includes('server_stopped'));
      assert.equal(existsSync(markerFile), false);
      assert.equal(existsSync(lockFile), false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  } finally {
    await closeBlocker();
  }
});

test('a real uncaught exception keeps the marker with exitReason and releases the lock', {
  timeout: 60_000,
}, async () => {
  const dir = tempDir('real-uncaught');
  const port = await freePort();
  const wrapper = path.join(dir, 'wrapper.mjs');
  const indexUrl = pathToFileURL(serverEntry).href;
  writeFileSync(
    wrapper,
    `await import(${JSON.stringify(indexUrl)});\n` +
      `const deadline = Date.now() + 15000;\n` +
      `let ready = false;\n` +
      `while (Date.now() < deadline) {\n` +
      `  try {\n` +
      `    const r = await fetch('http://127.0.0.1:${port}/api/health', {\n` +
      `      headers: { Authorization: 'Bearer lifecycle-test-token' },\n` +
      `      signal: AbortSignal.timeout(400),\n` +
      `    });\n` +
      `    if (r.ok) { ready = true; break; }\n` +
      `  } catch {}\n` +
      `  await new Promise((resolve) => setTimeout(resolve, 100));\n` +
      `}\n` +
      `if (!ready) process.exit(9);\n` +
      `setTimeout(() => { throw new Error('lifecycle-uncaught-demo'); }, 50);\n`,
  );
  const child = spawn(process.execPath, ['--import', 'tsx', wrapper], {
    cwd: serverRoot,
    env: childEnv(dir, port),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const result = await waitExit(child);
  assert.equal(result.code, 1, result.stderr);
  const markerFile = path.join(dir, 'logs', 'last-run.json');
  const logFile = path.join(dir, 'logs', 'server.jsonl');
  const lockFile = path.join(dir, 'instance.lock');
  const marker = JSON.parse(readFileSync(markerFile, 'utf8')) as { exitReason?: string };
  assert.equal(marker.exitReason, 'uncaught');
  assert.equal(existsSync(lockFile), false);
  assert.equal(
    readLines(logFile).some((line) => line.msg === 'server_stopped'),
    false,
  );

  const next = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
    cwd: serverRoot,
    env: childEnv(dir, port),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  try {
    assert.equal(await waitHealthy(port), true);
    next.kill('SIGTERM');
    const clean = await waitExit(next);
    assert.equal(clean.code, 0, clean.stderr);
    const lines = readLines(logFile);
    const unclean = lines.find((line) => line.msg === 'boot_unclean');
    assert.ok(unclean, 'next boot should report boot_unclean');
    assert.equal(unclean.data?.previous?.exitReason, 'uncaught');
    assert.equal(existsSync(markerFile), false);
    assert.equal(existsSync(lockFile), false);
  } finally {
    if (next.exitCode === null && next.signalCode === null) next.kill('SIGKILL');
  }
});

test('the supervised API marker records supervisorBootId; supervisor roles do not write a marker', async () => {
  const dir = path.join(root, 'marker-supervisor');
  mkdirSync(dir, { recursive: true });
  const markerFile = path.join(dir, 'last-run.json');
  const logger = new Logger({ file: path.join(dir, 'api.jsonl') });
  const lifecycle = createBootLifecycle({
    logger,
    markerFile,
    logFile: path.join(dir, 'api.jsonl'),
    bootId: 'api-boot',
    pid: 5001,
    port: 9000,
    owner: 'cli',
    buildId: 'build-1',
    supervisorBootId: 'sup-boot',
    stateDir: dir,
  });
  lifecycle.commitBoot(null);
  const marker = JSON.parse(readFileSync(markerFile, 'utf8')) as BootMarker;
  assert.equal(marker.bootId, 'api-boot');
  assert.equal(marker.supervisorBootId, 'sup-boot');
  await logger.flush();

  const noMarkerDir = path.join(root, 'marker-disabled');
  mkdirSync(noMarkerDir, { recursive: true });
  const noMarkerFile = path.join(noMarkerDir, 'last-run.json');
  const supervisorLogger = new Logger({ file: path.join(noMarkerDir, 'supervisor.jsonl') });
  const supervisorLifecycle = createBootLifecycle({
    logger: supervisorLogger,
    markerFile: noMarkerFile,
    logFile: path.join(noMarkerDir, 'supervisor.jsonl'),
    bootId: 'sup-boot',
    pid: 5002,
    port: 9000,
    owner: 'cli',
    buildId: 'build-1',
    writeMarker: false,
    stateDir: noMarkerDir,
  });
  supervisorLifecycle.commitBoot(null);
  supervisorLifecycle.markCleanExit('api', 10);
  await supervisorLogger.flush();
  assert.equal(existsSync(noMarkerFile), false);
});
