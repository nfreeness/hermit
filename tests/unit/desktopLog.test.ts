import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-log-'));
const importHome = path.join(root, 'home');
process.env.HERMIT_DESKTOP_HOME = importHome;

const {
  desktopEventLevel,
  desktopLogLevelFromEnv,
  initDesktopLog,
  logDesktopEvent,
  migrateLegacyDesktopLog,
  resetDesktopLogForTests,
} = await import('../../desktop/electron/log.ts');

const originalWarn = console.warn;
test.beforeEach(() => {
  console.warn = () => {};
});
test.afterEach(() => {
  console.warn = originalWarn;
  resetDesktopLogForTests();
});
test.after(() => {
  console.warn = originalWarn;
  rmSync(root, { recursive: true, force: true });
});

function tempDir(name: string): string {
  return mkdtempSync(path.join(root, `${name}-`));
}

function readJsonLines(file: string): Array<{
  ts: string;
  level: string;
  msg: string;
  bindings: Record<string, unknown>;
  data?: Record<string, unknown>;
}> {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('importing log.ts has no file side effects', () => {
  assert.equal(existsSync(importHome), false);
  // Logging before init is a no-op as well.
  logDesktopEvent('window_created', 1, { sinceStartMs: 1 });
  assert.equal(existsSync(importHome), false);
});

test('migration renames only a non-JSON first line and leaves JSONL alone', () => {
  const dir = tempDir('migrate');
  const legacy = path.join(dir, 'desktop.log');
  writeFileSync(legacy, '2026-01-01T00:00:00.000Z window-created window=1 sinceStartMs=50\n');
  assert.equal(migrateLegacyDesktopLog(legacy), true);
  assert.equal(existsSync(legacy), false);
  assert.equal(
    readFileSync(`${legacy}.legacy`, 'utf8'),
    '2026-01-01T00:00:00.000Z window-created window=1 sinceStartMs=50\n',
  );

  const jsonl = path.join(dir, 'already.log');
  const content = `${JSON.stringify({
    ts: '2026-01-01T00:00:00.000Z',
    level: 'info',
    msg: 'window_created',
    bindings: { module: 'desktop', windowId: 1 },
  })}\n`;
  writeFileSync(jsonl, content);
  assert.equal(migrateLegacyDesktopLog(jsonl), false);
  assert.equal(readFileSync(jsonl, 'utf8'), content);
  assert.equal(existsSync(`${jsonl}.legacy`), false);

  assert.equal(migrateLegacyDesktopLog(path.join(dir, 'missing.log')), false);
  const empty = path.join(dir, 'empty.log');
  writeFileSync(empty, '');
  assert.equal(migrateLegacyDesktopLog(empty), false);
  assert.equal(existsSync(empty), true);
  const blank = path.join(dir, 'blank.log');
  writeFileSync(blank, '   \n');
  assert.equal(migrateLegacyDesktopLog(blank), false);
  assert.equal(existsSync(blank), true);
});

test('init migrates a legacy file and writes structured JSONL events', () => {
  const dir = tempDir('init-legacy');
  const file = path.join(dir, 'desktop.log');
  writeFileSync(file, '2026-01-01T00:00:00.000Z window-created window=1 sinceStartMs=50\n');
  initDesktopLog({ file, env: {}, now: () => Date.parse('2026-12-20T01:02:03.000Z') });
  assert.equal(existsSync(`${file}.legacy`), true);
  logDesktopEvent('window_created', 7, { sinceStartMs: 50, loadPlan: 'skeleton', show: true });
  logDesktopEvent('renderer_gone', 7, { reason: 'crashed', exitCode: 1, url: 'http://x/?token=[redacted]' });
  const lines = readJsonLines(file);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], {
    ts: '2026-12-20T01:02:03.000Z',
    level: 'info',
    msg: 'window_created',
    bindings: { module: 'desktop', windowId: 7 },
    data: { sinceStartMs: 50, loadPlan: 'skeleton', show: true },
  });
  assert.equal(lines[1]?.level, 'error');
  assert.equal(lines[1]?.msg, 'renderer_gone');
  assert.equal(lines[1]?.bindings.windowId, 7);
});

test('init does not migrate an existing JSONL file and appends to it', () => {
  const dir = tempDir('init-jsonl');
  const file = path.join(dir, 'desktop.log');
  const existing = {
    ts: '2026-01-01T00:00:00.000Z',
    level: 'info',
    msg: 'server_ready',
    bindings: { module: 'desktop', windowId: 1 },
    data: { sinceStartMs: 500 },
  };
  writeFileSync(file, `${JSON.stringify(existing)}\n`);
  initDesktopLog({ file, env: {} });
  assert.equal(existsSync(`${file}.legacy`), false);
  logDesktopEvent('window_loaded', 1, { sinceStartMs: 600 });
  const lines = readJsonLines(file);
  assert.equal(lines.length, 2);
  assert.equal(lines[0]?.msg, 'server_ready');
  assert.equal(lines[1]?.msg, 'window_loaded');
});

test('event level mapping follows the gate semantics', () => {
  assert.equal(desktopEventLevel('renderer_gone'), 'error');
  assert.equal(desktopEventLevel('renderer_unresponsive'), 'warn');
  assert.equal(desktopEventLevel('renderer_memory', { periodic: true }), 'info');
  assert.equal(desktopEventLevel('renderer_memory'), 'warn');
  assert.equal(desktopEventLevel('window_created'), 'info');
  assert.equal(desktopLogLevelFromEnv({}), 'info');
  assert.equal(desktopLogLevelFromEnv({ HERMIT_LOG_LEVEL: 'warn' }), 'warn');
  assert.equal(desktopLogLevelFromEnv({ HERMIT_LOG_LEVEL: 'desktop=debug' }), 'debug');
  assert.equal(desktopLogLevelFromEnv({ HERMIT_LOG_LEVEL: 'loud' }), 'info');
});

test('HERMIT_LOG_LEVEL filters desktop events and logAlways bypasses the floor', () => {
  const dir = tempDir('levels');
  const file = path.join(dir, 'desktop.log');
  initDesktopLog({ file, env: { HERMIT_LOG_LEVEL: 'warn' } });
  logDesktopEvent('window_created', 1, { sinceStartMs: 1 });
  logDesktopEvent('renderer_unresponsive', 1, { workingSetMb: 100 });
  logDesktopEvent('renderer_memory', 1, { workingSetMb: 100, periodic: true });
  logDesktopEvent('renderer_memory', 1, { workingSetMb: 1600 });
  logDesktopEvent('renderer_gone', 1, { reason: 'crashed' });
  logDesktopEvent('desktop_started', undefined, { pid: 42 }, { always: true, level: 'info' });
  let lines = readJsonLines(file);
  assert.deepEqual(
    lines.map((line) => [line.msg, line.level]),
    [
      ['renderer_unresponsive', 'warn'],
      ['renderer_memory', 'warn'],
      ['renderer_gone', 'error'],
      ['desktop_started', 'info'],
    ],
  );
  assert.deepEqual(lines.at(-1)?.bindings, { module: 'desktop' });
  assert.equal(lines.at(-1)?.data?.pid, 42);

  initDesktopLog({ file, env: { HERMIT_LOG_LEVEL: 'desktop=debug' } });
  logDesktopEvent('window_created', 2, { sinceStartMs: 2 });
  lines = readJsonLines(file);
  assert.equal(lines.at(-1)?.msg, 'window_created');
  assert.equal(lines.at(-1)?.bindings.windowId, 2);
});

test('the writer rotates at maxBytes and keeps the configured generations', () => {
  const dir = tempDir('rotate');
  const file = path.join(dir, 'desktop.log');
  initDesktopLog({ file, env: {}, maxBytes: 400, keep: 2 });
  for (let index = 0; index < 4; index += 1) {
    logDesktopEvent('window_loaded', index + 1, { sinceStartMs: index, pad: 'x'.repeat(120) });
  }
  assert.equal(existsSync(file), true);
  assert.equal(existsSync(`${file}.1`), true);
  assert.equal(existsSync(`${file}.2`), true);
  assert.equal(existsSync(`${file}.3`), false);
  assert.equal(readJsonLines(file).length, 1);
  assert.equal(readJsonLines(`${file}.1`).length, 1);
  assert.equal(readJsonLines(`${file}.2`).length, 1);
  assert.equal(readJsonLines(file)[0]?.bindings.windowId, 4);
  assert.equal(readJsonLines(`${file}.1`)[0]?.bindings.windowId, 3);
  assert.equal(readJsonLines(`${file}.2`)[0]?.bindings.windowId, 2);
  assert.ok(statSync(file).size <= 400);
});

test('rotated generations older than 14 days are pruned on the first write', () => {
  const dir = tempDir('prune');
  const file = path.join(dir, 'desktop.log');
  const now = Date.parse('2026-12-20T00:00:00.000Z');
  const old = `${file}.1`;
  const recent = `${file}.2`;
  writeFileSync(old, '{"old":true}\n');
  writeFileSync(recent, '{"recent":true}\n');
  const oldTime = new Date(now - 15 * 24 * 60 * 60 * 1000);
  const recentTime = new Date(now - 2 * 24 * 60 * 60 * 1000);
  utimesSync(old, oldTime, oldTime);
  utimesSync(recent, recentTime, recentTime);
  initDesktopLog({ file, env: {}, now: () => now, maxBytes: 1024 * 1024, keep: 3 });
  logDesktopEvent('window_created', 1, { sinceStartMs: 1 });
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(recent), true);
});

test('main.ts installs the log only in the lock-held branch', () => {
  const main = fs.readFileSync(fileURLToPath(new URL('../../desktop/electron/main.ts', import.meta.url)), 'utf8');
  const notLock = main.indexOf('if (!gotLock)');
  const exitIndex = main.indexOf('app.exit(2)', notLock);
  const elseIndex = main.indexOf('} else {', exitIndex);
  const initIndex = main.indexOf('initDesktopLog();', elseIndex);
  assert.ok(notLock >= 0 && exitIndex > notLock && elseIndex > exitIndex && initIndex > elseIndex);
  assert.ok(!main.includes('appendFileSync'));
  assert.equal((main.match(/^\s*initDesktopLog\(\);/gm) ?? []).length, 1);
});
