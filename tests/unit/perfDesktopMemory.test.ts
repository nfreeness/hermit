import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MEMORY_LOG_COOLDOWN_MS,
  MEMORY_LOG_THRESHOLD_KB,
  buildDesktopMemoryReport,
  findCooldownViolations,
  parseDesktopLog,
  parseDesktopLogLine,
} from '../../scripts/perf-desktop-memory.mjs';
import { checkPerfBudgets } from '../../scripts/perf-budget.mjs';

const budgets = JSON.parse(readFileSync(new URL('../perf/perf-budgets.json', import.meta.url), 'utf8'));
const script = fileURLToPath(new URL('../../scripts/perf-desktop-memory.mjs', import.meta.url));

function line(at: string, fields: string, event = 'renderer-memory', windowId = 1): string {
  return `${at} ${event} window=${windowId} ${fields}`;
}

const sampleLog = [
  line('2026-12-16T00:00:00.000Z', 'pid=42 workingSetMb=1600 peakWorkingSetMb=1700 heapMb=400'),
  line('2026-12-16T04:00:00.000Z', 'pid=42 workingSetMb=1700 peakWorkingSetMb=1900 heapMb=450'),
  line('2026-12-16T00:00:00.000Z', 'workingSetMb=2000 peakWorkingSetMb=2100', 'renderer-memory', 2),
  line('2026-12-16T00:01:00.000Z', 'workingSetMb=1200', 'renderer-gone'),
].join('\n');

test('parses renderer-memory lines and ignores other shell events', () => {
  const parsed = parseDesktopLog(sampleLog);
  assert.equal(parsed.memory.length, 3);
  assert.equal(parsed.malformedLines, 0);
  assert.equal(parsed.invalidMemoryLines, 0);
  assert.deepEqual(parsed.memory[0], {
    at: '2026-12-16T00:00:00.000Z',
    atMs: Date.parse('2026-12-16T00:00:00.000Z'),
    window: 1,
    pid: 42,
    workingSetMb: 1600,
    peakWorkingSetMb: 1700,
    heapMb: 400,
  });
  assert.equal(parsed.memory[2].heapMb, 450);
});

test('malformed lines and invalid samples are counted, not silently dropped', () => {
  const text = [
    'not a log line',
    '2026-12-16T00:00:00.000Z renderer-memory window=1 workingSetMb=abc peakWorkingSetMb=10',
    '2026-12-16T00:00:00.000Z renderer-memory window=1 workingSetMb=1600 peakWorkingSetMb=-1',
    '2026-12-16T00:00:00.000Z renderer-memory window=1 workingSetMb=1600 peakWorkingSetMb=1700',
    '2026-12-16T00:00:00.000Z renderer-gone window=1 reason="crashed" url="http://x/session/a?token=secret"',
  ].join('\n');
  const parsed = parseDesktopLog(text);
  assert.equal(parsed.memory.length, 1);
  assert.equal(parsed.malformedLines, 1);
  assert.equal(parsed.invalidMemoryLines, 2);
  assert.equal(
    parseDesktopLogLine('2026-12-16T00:00:00.000Z renderer-gone window=1 reason="a b"')?.fields.reason,
    'a b',
  );
});

test('summary reports max working set/heap and growth, and passes CI budgets', () => {
  const parsed = parseDesktopLog(sampleLog);
  const report = buildDesktopMemoryReport({ logFile: 'fixture.log', parsed });
  assert.equal(report.summary['desktop.rendererWorkingSetMaxMb'].max, 2000);
  assert.equal(report.summary['desktop.rendererPeakWorkingSetMaxMb'].max, 2100);
  assert.equal(report.summary['desktop.rendererHeapMaxMb'].max, 450);
  assert.equal(report.summary['desktop.rendererMemorySamples'].max, 3);
  assert.equal(report.summary['desktop.rendererMemoryWindows'].max, 2);
  assert.equal(report.summary['desktop.rendererWorkingSetMaxMb'].drift, 100);
  assert.equal(report.summary['desktop.rendererCooldownViolations'].max, 0);
  assert.equal(checkPerfBudgets('desktop', report, budgets, 'ci').pass, true);
  assert.equal(checkPerfBudgets('desktop', report, budgets, 'nightly').pass, true);
  assert.equal(checkPerfBudgets('desktop', report, budgets, 'soak').pass, true);
});

test('over-limit working set or heap fails with the exact metric', () => {
  const parsed = parseDesktopLog(
    line('2026-12-16T00:00:00.000Z', 'pid=1 workingSetMb=4096 peakWorkingSetMb=5000 heapMb=4096'),
  );
  const report = buildDesktopMemoryReport({ logFile: 'fixture.log', parsed });
  for (const mode of ['ci', 'nightly', 'soak'] as const) {
    const result = checkPerfBudgets('desktop', report, budgets, mode);
    assert.equal(result.pass, false, mode);
    const metrics = result.failures.map((failure: { metric: string }) => failure.metric).sort();
    assert.deepEqual(metrics, [
      'desktop.rendererHeapMaxMb',
      'desktop.rendererPeakWorkingSetMaxMb',
      'desktop.rendererWorkingSetMaxMb',
    ]);
  }
});

test('samples logged closer than the cooldown are violations', () => {
  const tooSoon = parseDesktopLog(
    [
      line('2026-12-16T00:00:00.000Z', 'pid=7 workingSetMb=1600 peakWorkingSetMb=1700'),
      line('2026-12-16T00:05:00.000Z', 'pid=7 workingSetMb=1600 peakWorkingSetMb=1700'),
    ].join('\n'),
  ).memory;
  const violations = findCooldownViolations(tooSoon);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].gapMs, 5 * 60_000);
  const report = buildDesktopMemoryReport({
    logFile: 'fixture.log',
    parsed: { memory: tooSoon, totalLines: 2, malformedLines: 0, invalidMemoryLines: 0 },
  });
  const result = checkPerfBudgets('desktop', report, budgets, 'ci');
  assert.equal(result.pass, false);
  assert.ok(
    result.failures.some((failure: { metric: string }) => failure.metric === 'desktop.rendererCooldownViolations'),
  );

  const okay = parseDesktopLog(
    [
      line('2026-12-16T00:00:00.000Z', 'pid=7 workingSetMb=1600 peakWorkingSetMb=1700'),
      line('2026-12-16T00:10:00.000Z', 'pid=7 workingSetMb=1600 peakWorkingSetMb=1700'),
    ].join('\n'),
  ).memory;
  assert.equal(findCooldownViolations(okay, MEMORY_LOG_COOLDOWN_MS).length, 0);
});

test('soak drift budget rejects a window that keeps growing', () => {
  const parsed = parseDesktopLog(
    [
      line('2026-12-16T00:00:00.000Z', 'pid=9 workingSetMb=1600 peakWorkingSetMb=1600'),
      line('2026-12-16T08:00:00.000Z', 'pid=9 workingSetMb=2000 peakWorkingSetMb=2000'),
    ].join('\n'),
  );
  const report = buildDesktopMemoryReport({ logFile: 'fixture.log', parsed });
  const result = checkPerfBudgets('desktop', report, budgets, 'soak');
  assert.equal(result.pass, false);
  assert.ok(
    result.failures.some((failure: { metric: string }) => failure.metric === 'desktop.rendererWorkingSetMaxMb#drift/h'),
  );
});

test('drift only counts growth and ignores noisy short nightly windows', () => {
  const shrinking = parseDesktopLog(
    [
      line('2026-12-16T00:00:00.000Z', 'pid=9 workingSetMb=1600 peakWorkingSetMb=1600'),
      line('2026-12-16T08:00:00.000Z', 'pid=9 workingSetMb=1200 peakWorkingSetMb=1200'),
    ].join('\n'),
  );
  const shrinkReport = buildDesktopMemoryReport({ logFile: 'fixture.log', parsed: shrinking });
  assert.equal(checkPerfBudgets('desktop', shrinkReport, budgets, 'soak').pass, true);

  const noisyValues = [97, 71, 80, 75, 95, 105, 90, 120, 85, 100, 88, 110, 92, 78, 102, 84, 96, 74, 82];
  const noisy = parseDesktopLog(
    noisyValues
      .map((value, index) =>
        line(
          `2026-12-16T00:${String(index).padStart(2, '0')}:00.000Z`,
          `pid=42 workingSetMb=${value} peakWorkingSetMb=${value + 10} periodic=true`,
        ),
      )
      .join('\n'),
  );
  const noisyReport = buildDesktopMemoryReport({ logFile: 'fixture.log', parsed: noisy });
  assert.equal(checkPerfBudgets('desktop', noisyReport, budgets, 'nightly').pass, true);
});

test('periodic soak samples feed the series but do not count toward the cooldown', () => {
  const periodicLog = [
    line('2026-12-16T00:00:00.000Z', 'pid=42 workingSetMb=400 peakWorkingSetMb=420 heapMb=120 periodic=true'),
    line('2026-12-16T00:01:00.000Z', 'pid=42 workingSetMb=404 peakWorkingSetMb=424 heapMb=124 periodic=true'),
    // A trouble-zone line within 10 minutes of the periodic lines is still
    // checked against earlier trouble-zone lines only.
    line('2026-12-16T00:02:00.000Z', 'pid=42 workingSetMb=1600 peakWorkingSetMb=1700 heapMb=400'),
    line('2026-12-16T00:03:00.000Z', 'pid=42 workingSetMb=1600 peakWorkingSetMb=1700 heapMb=400'),
  ].join('\n');
  const parsed = parseDesktopLog(periodicLog);
  assert.equal(parsed.memory.length, 4);
  assert.equal(parsed.memory[0].periodic, true);
  assert.equal(parsed.memory[2].periodic, undefined);
  const report = buildDesktopMemoryReport({ logFile: 'fixture.log', parsed });
  assert.equal(report.summary['desktop.rendererPeriodicSamples'].max, 2);
  // Only the two non-periodic lines 1 minute apart violate the cooldown.
  assert.equal(report.cooldownViolations.length, 1);
  assert.equal(report.summary['desktop.rendererCooldownViolations'].max, 1);

  const clean = parseDesktopLog(
    [
      line('2026-12-16T00:00:00.000Z', 'pid=42 workingSetMb=400 peakWorkingSetMb=420 heapMb=120 periodic=true'),
      line('2026-12-16T00:01:00.000Z', 'pid=42 workingSetMb=400 peakWorkingSetMb=420 heapMb=120 periodic=true'),
    ].join('\n'),
  );
  const cleanReport = buildDesktopMemoryReport({ logFile: 'fixture.log', parsed: clean });
  assert.equal(cleanReport.summary['desktop.rendererCooldownViolations'].max, 0);
  assert.equal(checkPerfBudgets('desktop', cleanReport, budgets, 'soak').pass, true);
});

test('cooldown groups by renderer pid and window', () => {
  const parsed = parseDesktopLog(
    [
      // Same window, new renderer pid (reload): not a cooldown violation.
      line('2026-12-16T00:00:00.000Z', 'pid=100 workingSetMb=1600 peakWorkingSetMb=1700'),
      line('2026-12-16T00:05:00.000Z', 'pid=200 workingSetMb=1600 peakWorkingSetMb=1700'),
      // Same pid, different window: separate group too.
      line('2026-12-16T00:05:00.000Z', 'pid=100 workingSetMb=1600 peakWorkingSetMb=1700', 'renderer-memory', 2),
    ].join('\n'),
  );
  assert.equal(findCooldownViolations(parsed.memory).length, 0);
});

test('missing log and log without renderer-memory samples fail the CLI', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-memory-'));
  try {
    const missingOut = path.join(dir, 'missing.json');
    const missing = spawnSync(
      process.execPath,
      [script, '--check', '--mode', 'ci', '--log', path.join(dir, 'nope.log'), '--out', missingOut],
      { encoding: 'utf8' },
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /desktop\.log 不存在/);
    const missingReport = JSON.parse(fs.readFileSync(missingOut, 'utf8'));
    assert.equal(missingReport.pass, false);
    assert.equal(missingReport.budgets.failures[0].metric, 'desktopLogPresent');

    const emptyLog = path.join(dir, 'desktop.log');
    fs.writeFileSync(emptyLog, '2026-12-16T00:00:00.000Z renderer-unresponsive window=1\n');
    const emptyOut = path.join(dir, 'empty.json');
    const empty = spawnSync(
      process.execPath,
      [script, '--check', '--mode', 'ci', '--log', emptyLog, '--out', emptyOut],
      { encoding: 'utf8' },
    );
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /没有有效的 renderer-memory 行/);
    assert.equal(JSON.parse(fs.readFileSync(emptyOut, 'utf8')).pass, false);

    const goodLog = path.join(dir, 'good.log');
    fs.writeFileSync(goodLog, sampleLog);
    const goodOut = path.join(dir, 'good.json');
    const good = spawnSync(process.execPath, [script, '--check', '--mode', 'ci', '--log', goodLog, '--out', goodOut], {
      encoding: 'utf8',
    });
    assert.equal(good.status, 0, good.stderr);
    const goodReport = JSON.parse(fs.readFileSync(goodOut, 'utf8'));
    assert.equal(goodReport.pass, true);
    assert.ok(goodReport.samples.length > 0);
    assert.equal(goodReport.summary['desktop.rendererWorkingSetMaxMb'].max >= MEMORY_LOG_THRESHOLD_KB / 1024, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
