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
  abortDesktopSession,
  beginDesktopSession,
  desktopEventLevel,
  desktopLogLevelFromEnv,
  initDesktopLog,
  logDesktopEvent,
  markDesktopCleanExit,
  markDesktopCrash,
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
  assert.equal(desktopEventLevel('server_attach_failed', { reason: 'token_mismatch' }), 'error');
  assert.equal(desktopEventLevel('server_recovery_gave_up'), 'error');
  assert.equal(desktopEventLevel('server_stop_result', { ok: false }), 'error');
  assert.equal(desktopEventLevel('server_stop_result', { ok: false, reason: 'busy' }), 'info');
  assert.equal(desktopEventLevel('server_stop_result', { ok: true }), 'info');
  assert.equal(desktopEventLevel('server_lost'), 'warn');
  assert.equal(desktopEventLevel('server_unresponsive_recovered'), 'warn');
  assert.equal(desktopEventLevel('server_stale_claim'), 'warn');
  assert.equal(desktopEventLevel('server_health_failed'), 'warn');
  assert.equal(desktopEventLevel('server_identity_unverifiable'), 'warn');
  assert.equal(desktopEventLevel('server_stop_marker_failed'), 'warn');
  assert.equal(desktopEventLevel('server_attach'), 'info');
  assert.equal(desktopEventLevel('server_attach_waiting'), 'info');
  assert.equal(desktopEventLevel('server_intentional_stop_detected'), 'info');
  assert.equal(desktopEventLevel('server_stop_requested'), 'info');
  assert.equal(desktopEventLevel('server_detached'), 'info');
  assert.equal(desktopEventLevel('server_recovered'), 'info');
  assert.equal(desktopEventLevel('service_status_unavailable'), 'info');
  assert.equal(desktopEventLevel('service_install_requested'), 'info');
  assert.equal(desktopEventLevel('service_installed'), 'info');
  assert.equal(desktopEventLevel('service_install_failed'), 'warn');
  assert.equal(desktopEventLevel('service_uninstall_requested'), 'info');
  assert.equal(desktopEventLevel('service_uninstalled'), 'info');
  assert.equal(desktopEventLevel('service_uninstall_failed'), 'warn');
  assert.equal(desktopEventLevel('service_start_requested'), 'info');
  assert.equal(desktopEventLevel('service_start_failed'), 'warn');
  assert.equal(desktopEventLevel('service_handover_deferred'), 'info');
  assert.equal(desktopEventLevel('service_target_incompatible'), 'warn');
  assert.equal(desktopEventLevel('runtime_gc_started'), 'info');
  assert.equal(desktopEventLevel('runtime_gc_completed'), 'info');
  assert.equal(desktopEventLevel('runtime_gc_skipped'), 'info');
  assert.equal(desktopEventLevel('runtime_gc_entry_failed'), 'warn');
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

function readMarker(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8'));
}

test('beginDesktopSession migrates, reports the previous exit and writes the new marker in order', () => {
  const dir = tempDir('session-legacy');
  const file = path.join(dir, 'desktop.log');
  const markerFile = path.join(dir, 'desktop-run.json');
  const at = Date.parse('2026-12-20T01:00:00.000Z');
  writeFileSync(
    file,
    [
      '2026-12-19T23:00:00.000Z window-created window=1 sinceStartMs=50',
      '2026-12-19T23:59:00.000Z window-loaded window=1 sinceStartMs=100',
      '',
    ].join('\n'),
  );
  writeFileSync(
    markerFile,
    JSON.stringify({
      bootId: 'old-boot',
      pid: 11,
      startedAt: '2026-12-19T23:00:00.000Z',
      version: '0.1.0',
      exitReason: 'uncaught',
    }),
  );

  beginDesktopSession({ file, markerFile, version: '0.2.0', pid: 123, bootId: 'new-boot', env: {}, now: () => at });

  assert.equal(existsSync(`${file}.legacy`), true);
  assert.equal(
    readFileSync(`${file}.legacy`, 'utf8'),
    '2026-12-19T23:00:00.000Z window-created window=1 sinceStartMs=50\n' +
      '2026-12-19T23:59:00.000Z window-loaded window=1 sinceStartMs=100\n',
  );
  const lines = readJsonLines(file);
  assert.deepEqual(
    lines.map((line) => line.msg),
    ['desktop_previous_exit', 'desktop_started'],
  );
  assert.deepEqual(lines[0], {
    ts: '2026-12-20T01:00:00.000Z',
    level: 'warn',
    msg: 'desktop_previous_exit',
    bindings: { module: 'desktop' },
    data: {
      previous: {
        bootId: 'old-boot',
        pid: 11,
        startedAt: '2026-12-19T23:00:00.000Z',
        version: '0.1.0',
        exitReason: 'uncaught',
        lastDesktopLogTs: '2026-12-19T23:59:00.000Z',
      },
    },
  });
  assert.deepEqual(lines[1], {
    ts: '2026-12-20T01:00:00.000Z',
    level: 'info',
    msg: 'desktop_started',
    bindings: { module: 'desktop' },
    data: { bootId: 'new-boot', pid: 123, version: '0.2.0' },
  });
  assert.deepEqual(readMarker(markerFile), {
    bootId: 'new-boot',
    pid: 123,
    startedAt: '2026-12-20T01:00:00.000Z',
    version: '0.2.0',
  });
  assert.equal(statSync(markerFile).mode & 0o777, 0o600);
});

test('beginDesktopSession keeps an existing JSONL log and reads its last timestamp', () => {
  const dir = tempDir('session-jsonl');
  const file = path.join(dir, 'desktop.log');
  const markerFile = path.join(dir, 'desktop-run.json');
  const at = Date.parse('2026-12-20T01:00:00.000Z');
  writeFileSync(
    file,
    `${JSON.stringify({
      ts: '2026-12-19T23:58:00.000Z',
      level: 'info',
      msg: 'window_loaded',
      bindings: { module: 'desktop', windowId: 3 },
      data: { sinceStartMs: 100 },
    })}\n`,
  );
  writeFileSync(
    markerFile,
    JSON.stringify({ bootId: 'old', pid: 1, startedAt: '2026-12-19T23:00:00.000Z', version: '0.1.0' }),
  );

  beginDesktopSession({ file, markerFile, version: '0.2.0', pid: 2, bootId: 'new', env: {}, now: () => at });

  assert.equal(existsSync(`${file}.legacy`), false);
  const lines = readJsonLines(file);
  assert.deepEqual(
    lines.map((line) => line.msg),
    ['window_loaded', 'desktop_previous_exit', 'desktop_started'],
  );
  const previousData = lines[1]?.data as { previous: { lastDesktopLogTs?: string; exitReason?: string } } | undefined;
  assert.equal(previousData?.previous.lastDesktopLogTs, '2026-12-19T23:58:00.000Z');
  assert.equal(previousData?.previous.exitReason, undefined);
});

test('a clean exit writes desktop_stopped once and removes the marker; the next start has no warning', () => {
  const dir = tempDir('session-clean');
  const file = path.join(dir, 'desktop.log');
  const markerFile = path.join(dir, 'desktop-run.json');
  let clock = Date.parse('2026-12-20T01:00:00.000Z');
  beginDesktopSession({ file, markerFile, version: '0.2.0', pid: 5, bootId: 'b1', env: {}, now: () => clock });
  assert.equal(existsSync(markerFile), true);
  clock += 1500;
  markDesktopCleanExit('quit');
  markDesktopCleanExit('quit');
  assert.equal(existsSync(markerFile), false);
  let lines = readJsonLines(file);
  assert.deepEqual(
    lines.map((line) => line.msg),
    ['desktop_started', 'desktop_stopped'],
  );
  assert.deepEqual(lines[1]?.data, { reason: 'quit', uptimeMs: 1500 });

  clock += 5000;
  beginDesktopSession({ file, markerFile, version: '0.2.0', pid: 6, bootId: 'b2', env: {}, now: () => clock });
  lines = readJsonLines(file);
  assert.deepEqual(
    lines.map((line) => line.msg),
    ['desktop_started', 'desktop_stopped', 'desktop_started'],
  );
});

test('an uncaught shell exit keeps the marker and the next start reports it', () => {
  const dir = tempDir('session-crash');
  const file = path.join(dir, 'desktop.log');
  const markerFile = path.join(dir, 'desktop-run.json');
  const at = Date.parse('2026-12-20T01:00:00.000Z');
  beginDesktopSession({ file, markerFile, version: '0.2.0', pid: 7, bootId: 'crash-boot', env: {}, now: () => at });
  markDesktopCrash('uncaught');
  assert.equal(readMarker(markerFile).exitReason, 'uncaught');
  assert.equal(
    readJsonLines(file).some((line) => line.msg === 'desktop_stopped'),
    false,
  );

  const later = at + 60_000;
  beginDesktopSession({ file, markerFile, version: '0.2.0', pid: 8, bootId: 'next-boot', env: {}, now: () => later });
  const lines = readJsonLines(file);
  assert.deepEqual(
    lines.map((line) => line.msg),
    ['desktop_started', 'desktop_previous_exit', 'desktop_started'],
  );
  const previous = (lines[1]?.data as { previous?: Record<string, unknown> } | undefined)?.previous;
  assert.equal(previous?.bootId, 'crash-boot');
  assert.equal(previous?.exitReason, 'uncaught');
  assert.equal(readMarker(markerFile).exitReason, undefined);
});

test('ending a session before begin (or after a foreign marker) touches no files', () => {
  const dir = tempDir('session-unbound');
  const file = path.join(dir, 'desktop.log');
  const markerFile = path.join(dir, 'desktop-run.json');
  resetDesktopLogForTests();
  markDesktopCleanExit('quit');
  markDesktopCrash('uncaught');
  abortDesktopSession();
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(markerFile), false);

  const at = Date.parse('2026-12-20T01:00:00.000Z');
  beginDesktopSession({ file, markerFile, version: '0.2.0', pid: 9, bootId: 'ours', env: {}, now: () => at });
  const foreign = JSON.stringify({ bootId: 'other', pid: 99, startedAt: '2026-12-19T00:00:00.000Z', version: '0.1.0' });
  writeFileSync(markerFile, foreign);
  markDesktopCleanExit('quit');
  markDesktopCrash('uncaught');
  abortDesktopSession();
  assert.equal(readFileSync(markerFile, 'utf8'), foreign);
  assert.equal(
    readJsonLines(file).some((line) => line.msg === 'desktop_stopped'),
    false,
  );
});

test('abortDesktopSession removes this run marker without desktop_stopped so the next start is clean', () => {
  const dir = tempDir('session-abort');
  const file = path.join(dir, 'desktop.log');
  const markerFile = path.join(dir, 'desktop-run.json');
  const at = Date.parse('2026-12-20T01:00:00.000Z');
  beginDesktopSession({ file, markerFile, version: '0.2.0', pid: 12, bootId: 'failed-boot', env: {}, now: () => at });
  assert.equal(existsSync(markerFile), true);

  abortDesktopSession();
  abortDesktopSession();
  assert.equal(existsSync(markerFile), false);
  assert.deepEqual(
    readJsonLines(file).map((line) => line.msg),
    ['desktop_started'],
  );

  beginDesktopSession({
    file,
    markerFile,
    version: '0.2.0',
    pid: 13,
    bootId: 'next-boot',
    env: {},
    now: () => at + 5000,
  });
  assert.deepEqual(
    readJsonLines(file).map((line) => line.msg),
    ['desktop_started', 'desktop_started'],
  );
});

test('main.ts installs the session and handlers only in the lock-held branch', () => {
  const main = fs.readFileSync(fileURLToPath(new URL('../../desktop/electron/main.ts', import.meta.url)), 'utf8');
  const notLock = main.indexOf('if (!gotLock)');
  const exitIndex = main.indexOf('app.exit(2)', notLock);
  const elseIndex = main.indexOf('} else {', exitIndex);
  assert.ok(notLock >= 0 && exitIndex > notLock && elseIndex > exitIndex);
  const lostBranch = main.slice(notLock, elseIndex);
  for (const forbidden of [
    'beginDesktopSession',
    'initDesktopLog',
    'logDesktopEvent',
    'markDesktopCleanExit',
    'markDesktopCrash',
  ]) {
    assert.equal(lostBranch.includes(forbidden), false, forbidden);
  }
  assert.ok(!main.includes('appendFileSync'));

  const heldBranch = main.slice(elseIndex);
  const beginIndex = heldBranch.indexOf('beginDesktopSession(');
  const crashHandler = heldBranch.indexOf("process.on('uncaughtException'");
  const crashMark = heldBranch.indexOf("markDesktopCrash('uncaught')");
  const crashExit = heldBranch.indexOf('process.exit(1)', crashMark);
  assert.ok(beginIndex >= 0 && crashHandler > beginIndex && crashMark > crashHandler && crashExit > crashMark);
  assert.equal((main.match(/^\s*beginDesktopSession\(/gm) ?? []).length, 1);

  const beforeQuitStart = heldBranch.indexOf("app.on('before-quit'");
  const beforeQuit = heldBranch.slice(beforeQuitStart, heldBranch.indexOf('void app.whenReady()', beforeQuitStart));
  // Dev quit keeps the synchronous cached-health confirmation; the server is
  // owned by `pnpm dev`.
  assert.ok(beforeQuit.includes('if (!confirmDevQuit()) {'));
  assert.ok(beforeQuit.includes("markDesktopCleanExit('quit')"));
  // Packaged quit only detaches the shell and exits: no busy prompt, no
  // server.stop() drain, and the reason distinguishes quit/update.
  const detachIndex = beforeQuit.indexOf('server.detach(reason);');
  const cleanIndex = beforeQuit.indexOf('markDesktopCleanExit(reason);');
  assert.ok(detachIndex >= 0 && cleanIndex > detachIndex);
  assert.ok(beforeQuit.includes('const reason = packagedQuitReason(updateQuitting);'));
  for (const forbidden of ['quitDraining', 'installDrained', 'recoverInstallFailure', 'await server.stop()']) {
    assert.equal(main.includes(forbidden), false, forbidden);
  }

  // SIGTERM from the installer/system exits only the shell.
  const signalHandler = heldBranch.indexOf("process.on('SIGTERM'");
  assert.ok(signalHandler > beginIndex);
  const signal = heldBranch.slice(signalHandler, heldBranch.indexOf('});', signalHandler));
  assert.ok(signal.includes('server.detach('));
  assert.ok(signal.includes("markDesktopCleanExit('SIGTERM')"));
  assert.ok(signal.includes('app.quit()'));

  // The update install path never stops the server: it only sets the update
  // guard, calls Squirrel and resets on synchronous failure.
  const installStart = main.indexOf('async function installUpdate');
  const installBody = main.slice(installStart, main.indexOf('function setupUpdater', installStart));
  assert.ok(installBody.includes('updateQuitting = true;'));
  assert.ok(installBody.includes('updateAdapter.install();'));
  assert.ok(installBody.includes('updateQuitting = false;'));
  assert.equal(installBody.includes('server.stop()'), false);
  assert.equal(installBody.includes('server.start()'), false);

  // Squirrel.Mac can report install failure asynchronously after
  // quitAndInstall() returns; the shell releases the guard without touching
  // the still-running server.
  const broadcastStart = main.indexOf('function broadcastUpdate');
  const broadcastBody = main.slice(broadcastStart, main.indexOf('async function installUpdate', broadcastStart));
  assert.ok(broadcastBody.includes("state.failedOperation === 'install'"));
  assert.ok(broadcastBody.includes('updateQuitting = false;'));
  assert.ok(broadcastBody.includes('quitting = false;'));
  assert.equal(broadcastBody.includes('server.'), false);

  // A failed server.start() clears the run marker before exiting 1 so the next
  // launch does not report a startup failure as an unclean previous exit.
  const startCatch = heldBranch.indexOf("tr('dialog.cannotStart')");
  const abortIndex = heldBranch.indexOf('abortDesktopSession();', startCatch);
  const exitIndex2 = heldBranch.indexOf('app.exit(1)', startCatch);
  assert.ok(startCatch >= 0 && abortIndex > startCatch && exitIndex2 > abortIndex);
});

test('preload exposes openLogDirectory and main opens LOG_DIR through its own channel', () => {
  const preload = fs.readFileSync(fileURLToPath(new URL('../../desktop/electron/preload.ts', import.meta.url)), 'utf8');
  assert.ok(preload.includes("openLogDirectory: (): Promise<boolean> => ipcRenderer.invoke('hermit:open-log-dir')"));
  const main = fs.readFileSync(fileURLToPath(new URL('../../desktop/electron/main.ts', import.meta.url)), 'utf8');
  assert.ok(main.includes("ipcMain.handle('hermit:open-log-dir'"));
  assert.ok(main.includes('await shell.openPath(LOG_DIR)'));
  assert.ok(main.includes('setupLogDirectoryOpener();'));
});
