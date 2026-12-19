/**
 * Desktop renderer-memory gate.
 *
 * The desktop shell samples each renderer once a minute and writes a
 * `renderer-memory` line to `logs/desktop.log` only when the working set is in
 * the trouble zone (>= 1.5 GiB), at most once per 10-minute cooldown. This
 * script turns that existing log into a budget-checked report so a long soak or
 * a nightly desktop run fails loudly instead of hiding a growing renderer.
 *
 * Usage:
 *   node scripts/perf-desktop-memory.mjs --check --mode ci --log <desktop.log>
 *   node scripts/perf-desktop-memory.mjs --check --mode soak --out tmp/perf-desktop-memory.json
 *
 * Missing log or a log without any valid renderer-memory sample fails: an
 * empty gate must not look green. A healthy desktop session writes no lines
 * (see docs/OPERATIONS.md for how to collect a sample when needed).
 */
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RENDERER_MEMORY_EVENT = 'renderer-memory';
/** Mirrors desktop/electron/crashRecovery.ts; duplicated to keep this script standalone. */
export const MEMORY_LOG_THRESHOLD_KB = 1_572_864;
export const MEMORY_LOG_COOLDOWN_MS = 10 * 60_000;

const repoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/+$/, '');

export function finiteNonNegative(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  }
  return null;
}

/** Parse `key=value` pairs; JSON values may contain spaces. */
export function parseLogFields(rest) {
  const fields = {};
  let index = 0;
  while (index < rest.length) {
    while (index < rest.length && /\s/.test(rest[index])) index += 1;
    if (index >= rest.length) break;
    const keyMatch = /^([A-Za-z0-9_.-]+)=/.exec(rest.slice(index));
    if (!keyMatch) return null;
    const key = keyMatch[1];
    index += keyMatch[0].length;
    let raw;
    if (rest[index] === '"') {
      const start = index;
      index += 1;
      let escaped = false;
      while (index < rest.length) {
        const ch = rest[index];
        if (escaped) {
          escaped = false;
          index += 1;
          continue;
        }
        if (ch === '\\') {
          escaped = true;
          index += 1;
          continue;
        }
        if (ch === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      const token = rest.slice(start, index);
      try {
        raw = JSON.parse(token);
      } catch {
        raw = token.slice(1, -1);
      }
    } else {
      const start = index;
      while (index < rest.length && !/\s/.test(rest[index])) index += 1;
      raw = rest.slice(start, index);
    }
    fields[key] = raw;
  }
  return fields;
}

/**
 * Parse one `desktop.log` line:
 *   <ISO time> <event> window=<id> key=<value> ...
 * Returns null for a malformed line.
 */
export function parseDesktopLogLine(line) {
  const trimmed = String(line).trim();
  if (!trimmed) return null;
  const match = /^(\d{4}-\d{2}-\d{2}T\S+)\s+(\S+)\s+window=(\d+)(?:\s+(.*))?$/.exec(trimmed);
  if (!match) return null;
  const at = match[1];
  const atMs = Date.parse(at);
  if (!Number.isFinite(atMs)) return null;
  const fields = parseLogFields(match[4] ?? '');
  if (!fields) return null;
  return { at, atMs, event: match[2], window: Number(match[3]), fields };
}

/** Convert one parsed `renderer-memory` log entry into a valid sample, or null. */
export function memorySampleFromEntry(entry) {
  if (!entry || entry.event !== RENDERER_MEMORY_EVENT) return null;
  const workingSetMb = finiteNonNegative(entry.fields.workingSetMb);
  const peakWorkingSetMb = finiteNonNegative(entry.fields.peakWorkingSetMb);
  const heapMb = entry.fields.heapMb === undefined ? undefined : finiteNonNegative(entry.fields.heapMb);
  if (workingSetMb === null || peakWorkingSetMb === null || (entry.fields.heapMb !== undefined && heapMb === null)) {
    return null;
  }
  const pid = finiteNonNegative(entry.fields.pid);
  // `periodic=true` marks a soak sample written on every sample interval
  // (`HERMIT_MEMORY_SOAK=1`); it feeds the series/drift stats but is not a
  // trouble-zone line, so it does not count toward the cooldown.
  const periodic = entry.fields.periodic === 'true' || entry.fields.periodic === true;
  return {
    at: entry.at,
    atMs: entry.atMs,
    window: entry.window,
    ...(pid === null ? {} : { pid }),
    workingSetMb,
    peakWorkingSetMb,
    ...(heapMb === undefined ? {} : { heapMb }),
    ...(periodic ? { periodic: true } : {}),
  };
}

export function parseDesktopLog(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const memory = [];
  let totalLines = 0;
  let malformedLines = 0;
  let invalidMemoryLines = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    totalLines += 1;
    const entry = parseDesktopLogLine(line);
    if (!entry) {
      malformedLines += 1;
      continue;
    }
    if (entry.event !== RENDERER_MEMORY_EVENT) continue;
    const sample = memorySampleFromEntry(entry);
    if (!sample) {
      invalidMemoryLines += 1;
      continue;
    }
    memory.push(sample);
  }
  memory.sort((a, b) => a.atMs - b.atMs || a.window - b.window);
  return { memory, totalLines, malformedLines, invalidMemoryLines };
}

/** Same window + process, or window alone for older lines without `pid`. */
function groupKey(sample) {
  return sample.pid === undefined ? `window:${sample.window}` : `pid:${sample.pid}:window:${sample.window}`;
}

/** Lines for one window/process closer than the shell's cooldown. */
export function findCooldownViolations(memory, cooldownMs = MEMORY_LOG_COOLDOWN_MS) {
  const lastByGroup = new Map();
  const violations = [];
  for (const sample of memory) {
    if (sample.periodic === true) continue;
    const key = groupKey(sample);
    const previous = lastByGroup.get(key);
    if (previous !== undefined && sample.atMs - previous < cooldownMs) {
      violations.push({
        window: sample.window,
        ...(sample.pid === undefined ? {} : { pid: sample.pid }),
        at: sample.at,
        previousAt: new Date(previous).toISOString(),
        gapMs: sample.atMs - previous,
        cooldownMs,
      });
    }
    lastByGroup.set(key, sample.atMs);
  }
  return violations;
}

function seriesStats(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    first: values[0],
    last: values[values.length - 1],
    min: sorted[0],
    max: sorted[sorted.length - 1],
    median: sorted[Math.floor(sorted.length / 2)],
    drift: values[values.length - 1] - values[0],
  };
}

/**
 * Least-squares trend over the sample window, scaled to the window duration.
 * A first-to-last difference turns one noisy reading into fake drift on short
 * nightly runs; the fitted slope tracks sustained growth and lets a real
 * downward trend stay negative instead of raising a false alarm.
 */
export function trendDrift(samples) {
  if (samples.length < 2) return 0;
  const ordered = [...samples].sort((a, b) => a.atMs - b.atMs);
  const firstAt = ordered[0].atMs;
  const spanHours = (ordered[ordered.length - 1].atMs - firstAt) / 3_600_000;
  if (!(spanHours > 0)) return 0;
  const xs = ordered.map((sample) => (sample.atMs - firstAt) / 3_600_000);
  const ys = ordered.map((sample) => sample.workingSetMb);
  const meanX = xs.reduce((sum, value) => sum + value, 0) / xs.length;
  const meanY = ys.reduce((sum, value) => sum + value, 0) / ys.length;
  let numerator = 0;
  let denominator = 0;
  for (let index = 0; index < xs.length; index += 1) {
    numerator += (xs[index] - meanX) * (ys[index] - meanY);
    denominator += (xs[index] - meanX) ** 2;
  }
  if (!(denominator > 0)) return 0;
  return (numerator / denominator) * spanHours;
}

/** Per pid/window group drift values (total MB over each group's own span). */
export function groupedTrendDrift(memory) {
  const groups = new Map();
  for (const sample of memory) {
    const key = groupKey(sample);
    const list = groups.get(key) ?? [];
    list.push(sample);
    groups.set(key, list);
  }
  const out = [];
  for (const [key, list] of groups) {
    if (list.length >= 2) out.push({ key, samples: list.length, driftMb: trendDrift(list) });
  }
  return out;
}

/** The largest group drift; the desktop gate divides it by elapsed hours. */
export function maxTrendDrift(memory) {
  const rows = groupedTrendDrift(memory);
  return rows.length ? Math.max(...rows.map((row) => row.driftMb)) : 0;
}

/** Absolute metrics for one new memory sample for the early-stop guard. */
export function extractMemoryMetrics(sample, cumulativeCooldownViolations = 0) {
  return {
    'desktop.rendererWorkingSetMaxMb': sample.workingSetMb,
    'desktop.rendererPeakWorkingSetMaxMb': sample.peakWorkingSetMb,
    'desktop.rendererHeapMaxMb': sample.heapMb ?? null,
    'desktop.rendererCooldownViolations': cumulativeCooldownViolations,
  };
}

/**
 * Incremental log reader: keeps a byte offset and an incomplete trailing line
 * so each poll parses only newly appended complete lines.
 */
export function createLogTail({ offset = 0, partial = '' } = {}) {
  let position = offset;
  let remainder = partial;
  return {
    get offset() {
      return position;
    },
    get partial() {
      return remainder;
    },
    push(chunk) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''), 'utf8');
      position += buffer.length;
      const text = remainder + buffer.toString('utf8');
      const parts = text.split(/\r?\n/);
      remainder = parts.pop() ?? '';
      return parts;
    },
    read(filePath) {
      let fd;
      try {
        fd = openSync(filePath, 'r');
        const size = fstatSync(fd).size;
        if (size <= position) return [];
        const length = size - position;
        const buffer = Buffer.alloc(length);
        const bytes = readSync(fd, buffer, 0, length, position);
        return bytes > 0 ? this.push(buffer.subarray(0, bytes)) : [];
      } catch {
        return [];
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            /* ignore */
          }
        }
      }
    },
  };
}

export function buildDesktopMemoryReport({
  logFile,
  parsed,
  cooldownMs = MEMORY_LOG_COOLDOWN_MS,
  createdAt = new Date().toISOString(),
}) {
  const { memory } = parsed;
  const groups = new Map();
  for (const sample of memory) {
    const key = groupKey(sample);
    const list = groups.get(key) ?? [];
    list.push(sample);
    groups.set(key, list);
  }
  const growth = groupedTrendDrift(memory).map((row) => row.driftMb);
  const workingSet = seriesStats(memory.map((sample) => sample.workingSetMb));
  const peak = seriesStats(memory.map((sample) => sample.peakWorkingSetMb));
  const heaps = memory.filter((sample) => sample.heapMb !== undefined).map((sample) => sample.heapMb);
  const heap = seriesStats(heaps);
  const violations = findCooldownViolations(memory, cooldownMs);
  const summary = {};
  if (workingSet) {
    summary['desktop.rendererWorkingSetMaxMb'] = { ...workingSet, drift: growth.length ? Math.max(...growth) : 0 };
    summary['desktop.rendererPeakWorkingSetMaxMb'] = peak;
  }
  if (heap) summary['desktop.rendererHeapMaxMb'] = heap;
  summary['desktop.rendererMemorySamples'] = {
    first: memory.length,
    last: memory.length,
    min: memory.length,
    max: memory.length,
    median: memory.length,
    drift: 0,
  };
  summary['desktop.rendererMemoryWindows'] = {
    first: groups.size,
    last: groups.size,
    min: groups.size,
    max: groups.size,
    median: groups.size,
    drift: 0,
  };
  summary['desktop.rendererCooldownViolations'] = {
    first: violations.length,
    last: violations.length,
    min: violations.length,
    max: violations.length,
    median: violations.length,
    drift: 0,
  };
  const periodicSamples = memory.filter((sample) => sample.periodic === true).length;
  summary['desktop.rendererPeriodicSamples'] = {
    first: periodicSamples,
    last: periodicSamples,
    min: periodicSamples,
    max: periodicSamples,
    median: periodicSamples,
    drift: 0,
  };
  const first = memory[0];
  const last = memory[memory.length - 1];
  return {
    kind: 'perf-desktop-memory',
    version: 1,
    createdAt,
    logFile,
    durationMs: first && last ? last.atMs - first.atMs : 0,
    parse: {
      totalLines: parsed.totalLines,
      malformedLines: parsed.malformedLines,
      invalidMemoryLines: parsed.invalidMemoryLines,
    },
    cooldownMs,
    thresholdKb: MEMORY_LOG_THRESHOLD_KB,
    cooldownViolations: violations,
    summary,
    samples: memory,
  };
}

function defaultLogFile() {
  const home = process.env.HERMIT_DESKTOP_HOME || path.join(os.homedir(), '.hermit-ai');
  return path.join(home, 'logs', 'desktop.log');
}

function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('--'))
    return process.argv[index + 1];
  return fallback;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function actionableFailure(report, message, metric = 'desktopLogUsable') {
  report.budgets = {
    mode: report.mode ?? 'ci',
    checked: [],
    failures: [{ tier: 'setup', metric, actual: false, allowed: true, kind: 'required', message }],
    pass: false,
  };
  report.pass = false;
  report.error = message;
}

async function main() {
  const logFile = path.resolve(argValue('log', defaultLogFile()));
  const outFile = path.resolve(argValue('out', path.join(repoRoot, 'tmp', 'perf-desktop-memory.json')));
  const budgetFile = path.resolve(argValue('budgets', path.join(repoRoot, 'tests', 'perf', 'perf-budgets.json')));
  const mode = argValue('mode', 'ci');
  const check = hasFlag('check');

  const report = {
    kind: 'perf-desktop-memory',
    version: 1,
    createdAt: new Date().toISOString(),
    logFile,
    mode,
    pass: null,
  };

  if (!existsSync(logFile)) {
    actionableFailure(
      report,
      `desktop.log 不存在：${logFile}。请先运行桌面壳产生日志，或用 --log 指定包含 renderer-memory 行的日志文件。`,
      'desktopLogPresent',
    );
  } else {
    const parsed = parseDesktopLog(readFileSync(logFile, 'utf8'));
    if (parsed.memory.length === 0) {
      actionableFailure(
        report,
        `desktop.log 中没有有效的 renderer-memory 行（总行数 ${parsed.totalLines}，损坏行 ${parsed.malformedLines}，字段无效 ${parsed.invalidMemoryLines}）。` +
          '桌面壳只在工作集达到 1.5 GiB 时写该行；请提供包含样本的日志，或确认采样链路是否正常。',
        'desktopRendererMemorySamples',
      );
      report.parse = {
        totalLines: parsed.totalLines,
        malformedLines: parsed.malformedLines,
        invalidMemoryLines: parsed.invalidMemoryLines,
      };
    } else {
      Object.assign(report, buildDesktopMemoryReport({ logFile, parsed }));
      report.mode = mode;
      const budgets = JSON.parse(readFileSync(budgetFile, 'utf8'));
      const { checkPerfBudgets } = await import('./perf-budget.mjs');
      const result = checkPerfBudgets('desktop', report, budgets, mode);
      report.budgets = {
        mode,
        file: budgetFile,
        ...result,
        pass: result.pass,
      };
      if (parsed.malformedLines > 0 || parsed.invalidMemoryLines > 0) {
        report.budgets.failures.push({
          tier: 'parse',
          metric: 'desktopMalformedLines',
          actual: parsed.malformedLines + parsed.invalidMemoryLines,
          allowed: 0,
          kind: 'parse',
        });
        report.budgets.pass = false;
      }
      report.pass = report.budgets.pass;
    }
  }

  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify(
      {
        out: outFile,
        logFile,
        samples: report.samples?.length ?? 0,
        summary: report.summary ?? {},
        failures: report.budgets?.failures ?? [],
        pass: report.pass,
        error: report.error ?? null,
      },
      null,
      2,
    ),
  );
  if (check && !report.pass) {
    for (const failure of report.budgets?.failures ?? []) {
      console.error(`[perf-desktop-memory] ${failure.metric}: actual=${failure.actual} allowed=${failure.allowed}`);
    }
    if (report.error) console.error(`[perf-desktop-memory] ${report.error}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
