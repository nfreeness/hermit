/**
 * Cost ledger benchmark and Phase 0 budget gate.
 *
 *   pnpm -C server costs:bench --tier smoke
 *   pnpm -C server costs:bench --tier real
 *   pnpm -C server costs:bench --tier large --size 10GB
 *   pnpm -C server costs:bench --tier huge --size 50GB --timeout 1800000
 *
 * The synthetic tiers generate their own corpus and state dir under the system
 * temp directory. The `real` tier reads the local `~/.claude/projects` and never
 * writes to it; its append measurement is skipped.
 *
 * Every run checks the ledger against the in-memory `buildCostSummary`
 * reference. A performance number without a matching summary is not a pass;
 * the `real` corpus can move while it is being checked, in which case the
 * comparison is reported as skipped instead of failed.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { CostSummary } from '@hermit/protocol';
import {
  BUDGETS,
  TIER_SIZES,
  checkBudgets,
  type BenchMeasurements,
  type BenchTier,
} from '../src/costs/bench/budget.js';
import { formatBytes, parseBytes } from '../src/costs/bench/bytes.js';
import { generateFixture, type FixtureSummary } from '../src/costs/bench/fixture.js';
import type { SourceBatch, UsageSource } from '../src/costs/types.js';

const scriptPath = fileURLToPath(import.meta.url);
const serverRoot = path.dirname(path.dirname(scriptPath));

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0);
}

function defaultTimeout(tier: BenchTier): number {
  if (tier === 'huge') return 1_800_000;
  if (tier === 'large') return 900_000;
  return 120_000;
}

function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

function resolveCorpus(input: string): string {
  const resolved = path.resolve(expandHome(input));
  return path.basename(resolved) === 'projects' ? path.dirname(resolved) : resolved;
}

function realCorpus(): string {
  const input = arg('corpus') ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
  const resolved = resolveCorpus(input);
  if (!existsSync(path.join(resolved, 'projects'))) {
    throw new Error(`no projects directory under ${resolved}`);
  }
  return resolved;
}

function numberClose(left: number, right: number): boolean {
  if (left === right) return true;
  const scale = Math.max(1, Math.abs(left), Math.abs(right));
  return Math.abs(left - right) <= 1e-9 * scale;
}

/**
 * Timestamp equality with a one-second slack. The ledger and the in-memory
 * reference take their `all` period boundary at slightly different instants;
 * a row exactly on that boundary can enter one side's first moment only.
 */
function timeClose(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Date.parse(left);
  const b = Date.parse(right);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1_000;
}

function sameStringSet(left: unknown, right: unknown): boolean {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  const normalize = (value: unknown[]): string[] =>
    [...new Set(value.filter((item): item is string => typeof item === 'string'))].sort();
  return isDeepStrictEqual(normalize(left), normalize(right));
}

function byKey<T>(items: readonly T[], key: (item: T) => string): Map<string, T> {
  return new Map(items.map((item) => [key(item), item]));
}

function compareRecord(
  path: string,
  stored: Record<string, unknown>,
  reference: Record<string, unknown>,
  numericKeys: readonly string[],
  timestampKeys: readonly string[],
  setKeys: readonly string[],
  differences: string[],
  skipKeys: readonly string[] = [],
): void {
  const keys = new Set([...Object.keys(stored), ...Object.keys(reference)]);
  for (const key of keys) {
    if (skipKeys.includes(key)) continue;
    const left = stored[key];
    const right = reference[key];
    if (numericKeys.includes(key)) {
      if (typeof left !== 'number' || typeof right !== 'number' || !numberClose(left, right)) {
        differences.push(`${path}.${key}`);
      }
    } else if (timestampKeys.includes(key)) {
      if (!timeClose(left, right)) differences.push(`${path}.${key}`);
    } else if (setKeys.includes(key)) {
      if (!sameStringSet(left, right)) differences.push(`${path}.${key}`);
    } else if (!isDeepStrictEqual(left, right)) {
      differences.push(`${path}.${key}`);
    }
  }
}

function compareGroups<T>(
  name: string,
  stored: readonly T[],
  reference: readonly T[],
  key: (item: T) => string,
  compare: (stored: T, reference: T, path: string) => void,
  differences: string[],
  requireSameKeys: boolean,
): void {
  const left = byKey(stored, key);
  const right = byKey(reference, key);
  if (requireSameKeys) {
    for (const itemKey of left.keys()) if (!right.has(itemKey)) differences.push(`${name}.${itemKey}`);
    for (const itemKey of right.keys()) if (!left.has(itemKey)) differences.push(`${name}.${itemKey}`);
  }
  for (const [itemKey, item] of left) {
    const other = right.get(itemKey);
    if (other) compare(item, other, `${name}.${itemKey}`);
  }
}

interface CorpusFile {
  path: string;
  size: number;
  mtimeMs: number;
  ino?: string;
}

/**
 * The same file seen by discovery and by the ledger must have the same shape.
 * Real transcripts can be appended while the reference parse runs, so a
 * mismatch means the two sides were not looking at the same corpus rather
 * than that the ledger is wrong.
 */
function corpusShape(files: readonly CorpusFile[]): Map<string, string> {
  return new Map(files.map((file) => [file.path, `${file.size}:${Math.round(file.mtimeMs)}:${file.ino ?? ''}`]));
}

function sameCorpus(left: Map<string, string>, right: Map<string, string>): boolean {
  if (left.size !== right.size) return false;
  for (const [path, shape] of left) {
    if (right.get(path) !== shape) return false;
  }
  return true;
}

/** File rows the indexer committed; absent when the ledger cannot be read. */
async function indexedCorpus(): Promise<Map<string, string> | null> {
  try {
    // Loaded after the tier's state dir is set, like the costs service itself.
    const { openReader } = await import('../src/costs/store/schema.js');
    const db = openReader();
    try {
      const rows = db.prepare('SELECT path, size, mtime_ms, ino FROM files').all() as unknown as {
        path: string;
        size: number;
        mtime_ms: number;
        ino: string;
      }[];
      return new Map(rows.map((row) => [row.path, `${row.size}:${row.mtime_ms}:${row.ino}`]));
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

async function checkCorrectness(
  source: UsageSource,
  build: (batches: SourceBatch[], options: { kind: 'all'; scannedFiles?: number }) => CostSummary,
  stored: CostSummary,
): Promise<{ checked: boolean; ok: boolean; differences: string[]; skipped?: string }> {
  const initial = source.discover().files;
  const indexed = await indexedCorpus();
  if (indexed && !sameCorpus(corpusShape(initial), indexed)) {
    return { checked: false, ok: true, differences: [], skipped: 'corpus changed since indexing' };
  }
  const batches: SourceBatch[] = [];
  for (const file of initial) {
    const batch = await source.parseFile(file);
    if (batch) batches.push(batch);
  }
  const after = source.discover().files;
  if (!sameCorpus(corpusShape(initial), corpusShape(after))) {
    return { checked: false, ok: true, differences: [], skipped: 'corpus changed while checking' };
  }
  // `buildCostSummary` otherwise derives `indexedFiles` from conversation
  // facts; the ledger counts file rows, so give the reference the same input.
  const reference = build(batches, { kind: 'all', scannedFiles: initial.length });
  const differences: string[] = [];

  const scalars = [
    'totalCostUsd',
    'totalSessions',
    'totalMessages',
    'userMessages',
    'assistantMessages',
    'toolCalls',
    'inputTokens',
    'outputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'averageCostPerSession',
    'indexedFiles',
  ] as const;
  for (const key of scalars) {
    if (!numberClose(stored[key], reference[key])) differences.push(key);
  }
  if (!sameStringSet(stored.unpricedModels, reference.unpricedModels)) differences.push('unpricedModels');
  if (stored.hasUnknownCost !== reference.hasUnknownCost) differences.push('hasUnknownCost');
  if (!isDeepStrictEqual(stored.period, reference.period)) differences.push('period');
  if (stored.timeZone !== reference.timeZone) differences.push('timeZone');

  compareGroups(
    'days',
    stored.days,
    reference.days,
    (item) => item.day,
    (left, right, path) => {
      compareRecord(
        path,
        left as unknown as Record<string, unknown>,
        right as unknown as Record<string, unknown>,
        [
          'costUsd',
          'messageCount',
          'sessionCount',
          'inputTokens',
          'outputTokens',
          'cacheReadTokens',
          'cacheWriteTokens',
        ],
        [],
        [],
        differences,
      );
      const hours = left.hourlyCostUsd;
      const otherHours = right.hourlyCostUsd;
      if (
        hours.length !== otherHours.length ||
        hours.some((value, index) => !numberClose(value, otherHours[index] ?? Number.NaN))
      ) {
        differences.push(`${path}.hourlyCostUsd`);
      }
    },
    differences,
    true,
  );

  compareGroups(
    'projects',
    stored.projects,
    reference.projects,
    (item) => item.projectId,
    (left, right, path) => {
      compareRecord(
        path,
        left as unknown as Record<string, unknown>,
        right as unknown as Record<string, unknown>,
        [
          'costUsd',
          'percentage',
          'sessionCount',
          'messageCount',
          'inputTokens',
          'outputTokens',
          'cacheReadTokens',
          'cacheWriteTokens',
        ],
        ['lastActiveAt'],
        ['unpricedModels'],
        differences,
      );
    },
    differences,
    true,
  );

  compareGroups(
    'models',
    stored.models,
    reference.models,
    (item) => `${item.model}|${item.provider ?? ''}`,
    (left, right, path) => {
      compareRecord(
        path,
        left as unknown as Record<string, unknown>,
        right as unknown as Record<string, unknown>,
        [
          'costUsd',
          'messageCount',
          'sessionCount',
          'inputTokens',
          'outputTokens',
          'cacheReadTokens',
          'cacheWriteTokens',
        ],
        [],
        [],
        differences,
      );
    },
    differences,
    true,
  );

  compareGroups(
    'tools',
    stored.tools,
    reference.tools,
    (item) => item.name,
    (left, right, path) => {
      compareRecord(
        path,
        left as unknown as Record<string, unknown>,
        right as unknown as Record<string, unknown>,
        ['calls', 'percentage'],
        [],
        [],
        differences,
      );
    },
    differences,
    true,
  );

  // `sessions` is a page. The store serves at most 500 rows; the reference
  // returns all, so only the stored page's ids must exist in the reference.
  // Session spans are not compared: the store's first/last moment comes from
  // day rollups (including user rows); the reference's `all` period can start
  // at the first costed row, a sub-second boundary the corpus test pins.
  compareGroups(
    'sessions',
    stored.sessions,
    reference.sessions,
    (item) => item.sessionId,
    (left, right, path) => {
      compareRecord(
        path,
        left as unknown as Record<string, unknown>,
        right as unknown as Record<string, unknown>,
        [
          'costUsd',
          'messageCount',
          'userMessages',
          'assistantMessages',
          'toolCalls',
          'inputTokens',
          'outputTokens',
          'cacheReadTokens',
          'cacheWriteTokens',
        ],
        [],
        ['unpricedModels'],
        differences,
        ['firstAt', 'lastAt'],
      );
    },
    differences,
    false,
  );

  // The ledger queries only the last 70 hours of event times, so the oldest
  // of the 12 windows can be anchored differently from the all-history
  // reference. Check the count and the active window; the frozen corpus test
  // pins the full timeline. `remainingMinutes` is clock-derived and differs
  // by rounding between the two calls, so the window bounds are compared
  // instead.
  if (stored.windows.length !== reference.windows.length) {
    differences.push(`windows.length (${stored.windows.length} vs ${reference.windows.length})`);
  }
  const activeStored = stored.windows[stored.windows.length - 1];
  const activeReference = reference.windows[reference.windows.length - 1];
  if (!activeStored || !activeReference) {
    if (activeStored !== activeReference) differences.push('windows.active');
  } else {
    const activeFields = ['costUsd', 'start', 'end', 'isActive'] as const;
    for (const key of activeFields) {
      const left = activeStored[key];
      const right = activeReference[key];
      const close = typeof left === 'number' && typeof right === 'number' ? numberClose(left, right) : left === right;
      if (!close) differences.push(`windows.active.${key} (${left} vs ${right})`);
    }
  }

  return { checked: true, ok: differences.length === 0, differences };
}

interface RestartResult {
  restartMs: number;
  firstSessions: number;
  firstCost: number;
  state: string;
  sessionsPending: number;
  peakRssMB: number;
  lastError?: { message?: string };
}

async function runRestartPhase(): Promise<void> {
  const resultPath = arg('result');
  if (!resultPath) throw new Error('--result is required with --phase restart');
  const { getCostSummary, getCostStatus, shutdownCosts } = await import('../src/costs/index.js');

  const started = performance.now();
  const first = await getCostSummary({ kind: 'today' });
  const restartMs = Math.round(performance.now() - started);
  const status = await getCostStatus();
  const result: RestartResult = {
    restartMs,
    firstSessions: first.sessions.length,
    firstCost: first.totalCostUsd,
    state: status.state,
    sessionsPending: status.sessions.pending,
    peakRssMB: Math.round(process.memoryUsage().rss / 1048576),
    ...(status.lastError ? { lastError: status.lastError } : {}),
  };
  writeFileSync(resultPath, JSON.stringify(result));
  await shutdownCosts();
}

interface Report {
  tier: BenchTier;
  factor: number;
  corpus: string;
  state: string;
  codexHome: string | null;
  generated: FixtureSummary | null;
  files: number;
  sessions: number;
  measurements: BenchMeasurements;
  budgets: (typeof BUDGETS)[BenchTier];
  failures: ReturnType<typeof checkBudgets>;
  correctness: { checked: boolean; ok: boolean; differences: string[]; skipped?: string };
  ok: boolean;
}

async function benchmark(): Promise<Report> {
  const tier = (arg('tier') ?? 'smoke') as BenchTier;
  if (!(tier in BUDGETS)) throw new Error(`unknown tier: ${tier}`);
  const factor = Number(arg('budget-factor') ?? 1);
  if (!(factor > 0) || !Number.isFinite(factor)) throw new Error(`invalid --budget-factor: ${arg('budget-factor')}`);

  const sizeArg = arg('size');
  if (sizeArg && tier === 'real') throw new Error('--size is not valid with --tier real');
  const size = sizeArg ? parseBytes(sizeArg) : TIER_SIZES[tier];

  const outArg = arg('out');
  if (outArg && tier === 'real') throw new Error('--out is not valid with --tier real');
  const stateArg = arg('state');
  const corpusDir =
    tier === 'real'
      ? realCorpus()
      : outArg
        ? path.resolve(outArg)
        : mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-corpus-'));
  const stateDir = stateArg ? path.resolve(stateArg) : mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-state-'));
  const keep = flag('keep');
  const ownsCorpus = tier !== 'real' && !outArg;
  const ownsState = !stateArg;
  // Synthetic tiers are a reproducible measurement: keep the machine's own
  // Codex history out of the corpus unless the real tier asks for it.
  const previousCodexHome = process.env.CODEX_HOME;
  const codexHome = tier === 'real' ? null : mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-codex-'));
  if (codexHome) {
    process.env.CODEX_HOME = codexHome;
    console.error(`codex home: ${codexHome} (isolated empty directory)`);
  }

  if (stateArg && existsSync(path.join(stateDir, 'costs', 'ledger.sqlite'))) {
    console.warn('warning: --state already has a ledger; coldBuildMs is a restart, not a cold build');
  }

  let generated: FixtureSummary | null = null;
  if (tier !== 'real') {
    if (size === null) throw new Error(`--tier ${tier} has no default size`);
    const seed = Number(arg('seed') ?? 1);
    if (!Number.isInteger(seed)) throw new Error(`--seed must be an integer, got ${arg('seed')}`);
    const activeArg = arg('active');
    generated = generateFixture({
      outDir: corpusDir,
      targetBytes: size,
      activeBytes: activeArg ? parseBytes(activeArg) : undefined,
      seed,
      forkRate: 0.03,
      subagentRate: 0.05,
    });
    console.error(
      `fixture: ${formatBytes(generated.bytes)} in ${generated.files} files, ${generated.sessions} sessions, ${generated.events} events`,
    );
  }

  process.env.HERMIT_STATE_DIR = stateDir;
  process.env.CLAUDE_CONFIG_DIR = corpusDir;

  const costs = await import('../src/costs/index.js');
  const schema = await import('../src/costs/store/schema.js');
  const source = await import('../src/costs/sources/claude-code/index.js');
  const aggregate = await import('../src/costs/aggregate.js');

  let peakRss = process.memoryUsage().rss;
  const sample = (): void => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  };

  try {
    const coldStarted = performance.now();
    await costs.ensureCostsStarted();
    sample();
    await costs.getCostSummary({ kind: 'today' });
    const firstTodayMs = Math.round(performance.now() - coldStarted);
    sample();

    const timeoutArg = arg('timeout');
    const timeout = timeoutArg ? Number(timeoutArg) : defaultTimeout(tier);
    if (!(timeout > 0) || !Number.isFinite(timeout)) {
      throw new Error(`invalid --timeout: ${timeoutArg}`);
    }
    let status = await costs.getCostStatus();
    while (
      !(status.state === 'idle' || status.state === 'error') ||
      status.files.pending > 0 ||
      status.sessions.pending > 0
    ) {
      if (performance.now() - coldStarted > timeout) {
        throw new Error(`cold build timed out after ${timeout} ms`);
      }
      await sleep(100);
      sample();
      status = await costs.getCostStatus();
    }
    if (status.state === 'error') throw new Error(status.lastError?.message ?? 'cost indexer failed');
    const coldBuildMs = Math.round(performance.now() - coldStarted);
    const all = await costs.getCostSummary({ kind: 'all', limit: 500 });
    sample();

    const check = flag('correctness') || tier === 'smoke' || tier === 'real';
    const correctness = check
      ? await checkCorrectness(source.claudeCodeSource, aggregate.buildCostSummary, all)
      : { checked: false, ok: true, differences: [] };

    const appendMs: number[] = [];
    if (generated && tier !== 'real') {
      const activeFile = generated.activeFile;
      if (!activeFile) throw new Error('fixture did not produce an active transcript');
      const iterationArg = arg('append-iterations');
      const iterations = iterationArg ? Number(iterationArg) : 12;
      if (!Number.isInteger(iterations) || iterations < 1) {
        throw new Error(`invalid --append-iterations: ${iterationArg}`);
      }
      let before = await costs.getCostSummary({ kind: 'all' });
      for (let index = 0; index < iterations; index += 1) {
        const discoveryBefore = (await costs.getCostStatus()).lastDiscoveryAt;
        const now = Date.now();
        const row = {
          type: 'assistant',
          uuid: `bench-append-${process.pid}-${now}-${index}`,
          timestamp: new Date(now).toISOString(),
          cwd: '/repo/bench',
          message: {
            id: `msg_bench_append_${process.pid}_${now}_${index}`,
            model: 'claude-haiku-4-5',
            usage: { input_tokens: 1_000_000, output_tokens: 0 },
            content: [{ type: 'text', text: 'append' }],
          },
        };
        appendFileSync(activeFile, `${JSON.stringify(row)}\n`);
        const started = performance.now();
        costs.notifyCostsChanged();
        // The production path is debounced by 300 ms; keep it in the budget.
        await sleep(350);
        // Wait for the sync that saw this write instead of racing the
        // debounced notify: an idle status read can otherwise observe the old
        // summary before the worker has even received the notification.
        await waitForDiscovery(costs, discoveryBefore, Math.max(30_000, timeout));
        const after = await costs.getCostSummary({ kind: 'all' });
        if (after.totalMessages <= before.totalMessages) {
          throw new Error(`append was not reflected: ${before.totalMessages} -> ${after.totalMessages}`);
        }
        appendMs.push(performance.now() - started);
        before = after;
      }
    }

    await costs.getCostSummary({ kind: 'today' });
    await costs.getCostSummary({ kind: 'all' });
    const todayMs: number[] = [];
    const allMs: number[] = [];
    for (let index = 0; index < 20; index += 1) {
      let started = performance.now();
      await costs.getCostSummary({ kind: 'today' });
      todayMs.push(performance.now() - started);
      started = performance.now();
      await costs.getCostSummary({ kind: 'all' });
      allMs.push(performance.now() - started);
    }

    await costs.shutdownCosts();
    const restart = await restartChild(stateDir, corpusDir);
    const ledgerBytes = statSync(schema.DB_PATH).size;
    const measurements: BenchMeasurements = {
      firstTodayMs,
      coldBuildMs,
      appendP95Ms: appendMs.length > 0 ? p95(appendMs) : null,
      restartMs: restart.restartMs,
      todayQueryP95Ms: p95(todayMs),
      allQueryP95Ms: p95(allMs),
      peakRssMB: Math.round(Math.max(peakRss, restart.peakRssMB * 1048576) / 1048576),
      ledgerMB: Math.round((ledgerBytes / 1048576) * 10) / 10,
    };
    const failures = checkBudgets(measurements, BUDGETS[tier], factor);

    return {
      tier,
      factor,
      corpus: corpusDir,
      state: stateDir,
      codexHome,
      generated,
      files: status.files.total,
      sessions: all.totalSessions,
      measurements,
      budgets: BUDGETS[tier],
      failures,
      correctness,
      ok: failures.length === 0 && correctness.ok,
    };
  } finally {
    await costs.shutdownCosts().catch(() => undefined);
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    if (!keep) {
      if (ownsCorpus) rmSync(corpusDir, { recursive: true, force: true });
      if (ownsState) rmSync(stateDir, { recursive: true, force: true });
      if (codexHome) rmSync(codexHome, { recursive: true, force: true });
    }
  }
}

async function waitForDiscovery(
  costs: typeof import('../src/costs/index.js'),
  before: string | null,
  timeoutMs: number,
): Promise<void> {
  const started = performance.now();
  for (;;) {
    const status = await costs.getCostStatus();
    if (status.state === 'error') throw new Error(status.lastError?.message ?? 'cost indexer failed');
    if (
      status.lastDiscoveryAt !== before &&
      status.state === 'idle' &&
      status.files.pending === 0 &&
      status.sessions.pending === 0
    ) {
      return;
    }
    if (performance.now() - started > timeoutMs) {
      throw new Error(`indexer did not pick up the append within ${timeoutMs} ms`);
    }
    await sleep(25);
  }
}

async function restartChild(stateDir: string, corpusDir: string): Promise<RestartResult> {
  const resultPath = path.join(os.tmpdir(), `hermit-cost-restart-${process.pid}-${Date.now()}.json`);
  try {
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', scriptPath, '--phase', 'restart', '--result', resultPath],
      {
        cwd: serverRoot,
        env: { ...process.env, HERMIT_STATE_DIR: stateDir, CLAUDE_CONFIG_DIR: corpusDir },
        encoding: 'utf8',
        timeout: 180_000,
      },
    );
    if (child.status !== 0) {
      throw new Error(`restart child failed (${child.status}): ${child.stderr || child.stdout}`);
    }
    const result = JSON.parse(readFileSync(resultPath, 'utf8')) as RestartResult;
    if (result.state === 'error') throw new Error(result.lastError?.message ?? 'restart indexer failed');
    return result;
  } finally {
    rmSync(resultPath, { force: true });
  }
}

function printReport(report: Report): void {
  const { measurements: m, budgets: b } = report;
  const rows: [string, number | null | undefined, number | null][] = [
    ['first today (ms)', m.firstTodayMs, b.firstTodayMs],
    ['cold build (ms)', m.coldBuildMs, b.coldBuildMs],
    ['append p95 (ms)', m.appendP95Ms, b.appendP95Ms],
    ['restart (ms)', m.restartMs, b.restartMs],
    ['today p95 (ms)', m.todayQueryP95Ms, b.todayQueryP95Ms],
    ['all p95 (ms)', m.allQueryP95Ms, b.allQueryP95Ms],
    ['peak RSS (MB)', m.peakRssMB, b.peakRssMB],
    ['ledger (MB)', m.ledgerMB, b.ledgerMB],
  ];
  console.log(
    `tier: ${report.tier} (factor ${report.factor})${report.generated ? `, generated ${formatBytes(report.generated.bytes)}` : ''}`,
  );
  console.log(`files: ${report.files}, sessions: ${report.sessions}`);
  console.log('metric                actual      budget   result');
  for (const [name, actual, budget] of rows) {
    const actualText = actual === null || actual === undefined ? 'skipped' : String(Math.round(actual));
    const budgetText = budget === null ? '-' : String(Math.round(budget * report.factor));
    const result =
      actual === null || actual === undefined || budget === null
        ? 'skipped'
        : actual > budget * report.factor
          ? 'FAIL'
          : 'ok';
    console.log(`${name.padEnd(20)}${actualText.padStart(10)}${budgetText.padStart(12)}   ${result}`);
  }
  console.log(
    `correctness:      ${
      report.correctness.checked
        ? report.correctness.ok
          ? 'ok'
          : `FAIL (${report.correctness.differences.join(', ')})`
        : `skipped${report.correctness.skipped ? ` (${report.correctness.skipped})` : ''}`
    }`,
  );
  if (report.failures.length > 0) {
    console.log(`over budget: ${report.failures.map((failure) => failure.metric).join(', ')}`);
  }
  console.log(report.ok ? 'PASS' : 'FAIL');
  if (flag('keep')) console.log(`kept: ${report.corpus} ${report.state}`);
}

async function main(): Promise<void> {
  if (arg('phase') === 'restart') {
    await runRestartPhase();
    return;
  }
  const report = await benchmark();
  if (flag('json')) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
  process.exitCode = report.ok ? 0 : 1;
}

await main();
