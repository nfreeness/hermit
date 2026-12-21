import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDesktopStartupReport, parseStartupEvents } from '../../scripts/perf-desktop-startup.mjs';
import { checkPerfBudgets } from '../../scripts/perf-budget.mjs';

const script = fileURLToPath(new URL('../../scripts/perf-desktop-startup.mjs', import.meta.url));

function logLine(
  at: string,
  msg: string,
  data: Record<string, unknown> = {},
  windowId: number | null = 1,
  level = 'info',
): string {
  return JSON.stringify({
    ts: at,
    level,
    msg,
    bindings: { module: 'desktop', ...(windowId === null ? {} : { windowId }) },
    ...(Object.keys(data).length > 0 ? { data } : {}),
  });
}

const startupLog = [
  logLine('2026-12-16T00:00:00.000Z', 'desktop_started', { pid: 42 }, null),
  logLine('2026-12-16T00:00:00.000Z', 'window_created', { sinceStartMs: 50, loadPlan: 'skeleton', show: true }),
  logLine('2026-12-16T00:00:00.070Z', 'skeleton_loaded', { sinceStartMs: 120 }),
  logLine('2026-12-16T00:00:00.080Z', 'window_ready_to_show', { sinceStartMs: 130, skeleton: true }),
  logLine('2026-12-16T00:00:00.750Z', 'server_ready', { sinceStartMs: 800 }),
  logLine('2026-12-16T00:00:01.150Z', 'window_loaded', {
    sinceStartMs: 1200,
    deferred: true,
    loaded: true,
    serverReadyMs: 800,
  }),
].join('\n');

test('parses startup milestones and reports skeleton/server/loaded timings', () => {
  const parsed = parseStartupEvents(startupLog);
  assert.equal(parsed.malformedLines, 0);
  assert.equal(parsed.invalidStartupLines, 0);
  assert.equal(parsed.segments.length, 1);
  const report = buildDesktopStartupReport({ logFile: 'fixture.log', parsed });
  assert.equal(report.summary['desktopStartup.skeletonLoadedMs'].max, 120);
  assert.equal(report.summary['desktopStartup.readyToShowMs'].max, 130);
  assert.equal(report.summary['desktopStartup.serverReadyMs'].max, 800);
  assert.equal(report.summary['desktopStartup.windowLoadedMs'].max, 1200);
  assert.equal(report.summary['desktopStartup.windowCount'].max, 1);
  assert.equal(report.summary['desktopStartup.hiddenDeferredWindows'].max, 0);
});

test('a hidden login-item window records the defer plan and later deferred load', () => {
  const parsed = parseStartupEvents(
    [
      logLine('2026-12-16T00:00:00.000Z', 'desktop_previous_exit', { unclean: false }, null),
      logLine('2026-12-16T00:00:00.000Z', 'window_created', { sinceStartMs: 40, loadPlan: 'defer', show: false }, 2),
      logLine('2026-12-16T00:00:02.000Z', 'server_ready', { sinceStartMs: 900 }, 2),
      logLine(
        '2026-12-16T00:00:05.000Z',
        'window_loaded',
        { sinceStartMs: 3000, deferred: true, loaded: true, shown: true, reason: 'show', serverReadyMs: 900 },
        2,
      ),
    ].join('\n'),
  );
  const report = buildDesktopStartupReport({ logFile: 'fixture.log', parsed });
  assert.equal(parsed.malformedLines, 0);
  assert.equal(report.summary['desktopStartup.hiddenDeferredWindows'].max, 1);
  assert.equal(report.summary['desktopStartup.hiddenEarlyLoads'].max, 0);
  assert.equal(report.summary['desktopStartup.windowLoadedMs'].max, 3000);
  assert.equal(report.summary['desktopStartup.skeletonLoadedMs'], undefined);
});

test('a hidden window loaded before its first show is flagged as an early load', () => {
  const parsed = parseStartupEvents(
    [
      logLine('2026-12-16T00:00:00.000Z', 'window_created', { sinceStartMs: 40, loadPlan: 'defer', show: false }, 2),
      logLine('2026-12-16T00:00:02.000Z', 'server_ready', { sinceStartMs: 900 }, 2),
      // The old bug: server-ready loaded the full app with shown=false.
      logLine(
        '2026-12-16T00:00:02.500Z',
        'window_loaded',
        { sinceStartMs: 950, deferred: true, loaded: true, shown: false, reason: 'server-ready', serverReadyMs: 900 },
        2,
      ),
    ].join('\n'),
  );
  const report = buildDesktopStartupReport({ logFile: 'fixture.log', parsed });
  assert.equal(report.summary['desktopStartup.hiddenEarlyLoads'].max, 1);
  assert.deepEqual(report.hiddenEarlyLoads, [{ window: 2, loadPlan: 'defer', windowLoadedMs: 950 }]);
});

test('malformed or field-invalid startup lines are counted; valid lifecycle lines are ignored', () => {
  const parsed = parseStartupEvents(
    [
      'not a log line',
      logLine('2026-12-16T00:00:00.000Z', 'desktop_started', { bootId: 'b1', pid: 42, version: '0.2.0' }, null),
      logLine('2026-12-16T00:00:00.000Z', 'desktop_stopped', { reason: 'quit', uptimeMs: 100 }, null),
      logLine(
        '2026-12-16T00:00:00.000Z',
        'desktop_previous_exit',
        {
          previous: {
            bootId: 'b0',
            pid: 41,
            startedAt: '2026-12-15T00:00:00.000Z',
            version: '0.2.0',
            exitReason: 'uncaught',
            lastDesktopLogTs: '2026-12-15T23:59:59.000Z',
          },
        },
        null,
        'warn',
      ),
      logLine('2026-12-16T00:00:00.000Z', 'skeleton_loaded', { sinceStartMs: 'abc' }),
      logLine('2026-12-16T00:00:00.000Z', 'skeleton_loaded', { sinceStartMs: 10 }, 9),
      logLine('2026-12-16T00:00:00.000Z', 'window_created', { sinceStartMs: 10, loadPlan: 'skeleton', show: true }),
      logLine('2026-12-16T00:00:00.020Z', 'skeleton_loaded', { sinceStartMs: 30 }),
    ].join('\n'),
  );
  assert.equal(parsed.malformedLines, 1);
  assert.equal(parsed.invalidStartupLines, 2);
  assert.equal(parsed.segments.length, 1);
});

test('startup budget rejects a slow skeleton or real load with the exact metric', () => {
  const parsed = parseStartupEvents(
    [
      logLine('2026-12-16T00:00:00.000Z', 'window_created', { sinceStartMs: 50, loadPlan: 'skeleton', show: true }),
      logLine('2026-12-16T00:00:04.000Z', 'skeleton_loaded', { sinceStartMs: 4000 }),
      logLine('2026-12-16T00:00:40.000Z', 'window_loaded', { sinceStartMs: 40000, deferred: true, loaded: true }),
    ].join('\n'),
  );
  const report = buildDesktopStartupReport({ logFile: 'fixture.log', parsed });
  const budgets = JSON.parse(fs.readFileSync(new URL('../perf/perf-budgets.json', import.meta.url), 'utf8'));
  for (const mode of ['ci', 'nightly', 'soak'] as const) {
    const result = checkPerfBudgets('desktopStartup', report, budgets, mode);
    assert.equal(result.pass, false, mode);
    const metrics = result.failures.map((failure: { metric: string }) => failure.metric).sort();
    assert.deepEqual(metrics, ['desktopStartup.skeletonLoadedMs', 'desktopStartup.windowLoadedMs']);
  }
});

test('CLI fails on missing/empty log and passes on a valid startup log', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-startup-'));
  try {
    const missing = spawnSync(
      process.execPath,
      [script, '--check', '--mode', 'ci', '--log', path.join(dir, 'missing.log'), '--out', path.join(dir, 'm.json')],
      { encoding: 'utf8' },
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /desktop\.log 不存在/);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(dir, 'm.json'), 'utf8')).budgets.failures[0].metric,
      'desktopLogPresent',
    );

    const emptyLog = path.join(dir, 'empty.log');
    fs.writeFileSync(emptyLog, `${logLine('2026-12-16T00:00:00.000Z', 'renderer_gone', { reason: 'crashed' })}\n`);
    const empty = spawnSync(
      process.execPath,
      [script, '--check', '--mode', 'ci', '--log', emptyLog, '--out', path.join(dir, 'e.json')],
      { encoding: 'utf8' },
    );
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /没有有效的启动里程碑/);

    const goodLog = path.join(dir, 'good.log');
    fs.writeFileSync(goodLog, startupLog);
    const good = spawnSync(
      process.execPath,
      [script, '--check', '--mode', 'ci', '--log', goodLog, '--out', path.join(dir, 'g.json')],
      { encoding: 'utf8' },
    );
    assert.equal(good.status, 0, good.stderr);
    const report = JSON.parse(fs.readFileSync(path.join(dir, 'g.json'), 'utf8'));
    assert.equal(report.pass, true);
    assert.ok(report.segments.length > 0);

    // A hidden window loaded before its first show fails the gate with an
    // actionable metric instead of passing silently.
    const earlyLog = path.join(dir, 'early.log');
    fs.writeFileSync(
      earlyLog,
      [
        logLine('2026-12-16T00:00:00.000Z', 'window_created', { sinceStartMs: 50, loadPlan: 'defer', show: false }),
        logLine('2026-12-16T00:00:00.750Z', 'server_ready', { sinceStartMs: 800 }),
        logLine('2026-12-16T00:00:00.900Z', 'window_loaded', {
          sinceStartMs: 950,
          deferred: true,
          loaded: true,
          shown: false,
          reason: 'server-ready',
          serverReadyMs: 800,
        }),
      ].join('\n'),
    );
    const earlyOut = path.join(dir, 'early.json');
    const early = spawnSync(
      process.execPath,
      [script, '--check', '--mode', 'ci', '--log', earlyLog, '--out', earlyOut],
      { encoding: 'utf8' },
    );
    assert.equal(early.status, 1);
    assert.match(early.stderr, /desktopStartupHiddenLoadedBeforeShow/);
    const earlyReport = JSON.parse(fs.readFileSync(earlyOut, 'utf8'));
    assert.equal(earlyReport.pass, false);
    assert.equal(earlyReport.summary['desktopStartup.hiddenEarlyLoads'].max, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
