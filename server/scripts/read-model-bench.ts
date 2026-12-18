/**
 * Read-model benchmark and Phase 0 budget gate.
 *
 *   pnpm -C server read-model:bench --tier smoke
 *   pnpm -C server read-model:bench --tier synthetic --size 1GB
 *   pnpm -C server read-model:bench --tier real
 *   pnpm -C server read-model:bench --tier real --runtime electron
 *
 * The parent process prepares an isolated state directory (with an explicit
 * `projectVisibility: "all"` config so search text is built), spawns a child
 * for the cold rebuild and one child per single-file measurement, and reads
 * the child's `process.resourceUsage().maxRSS` peak. Real transcripts are
 * read-only; anything the benchmark writes lives under the system temp
 * directory unless `--keep` is passed.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  READ_MODEL_BUDGETS,
  checkReadModelBudgets,
  checkWallRegression,
  type ReadModelBenchBudget,
  type ReadModelBenchMeasurements,
  type ReadModelBenchTier,
  type WallRegression,
} from '../src/read-model/bench/budget.js';
import { generateReadModelFixture, type ReadModelFixtureSummary } from '../src/read-model/bench/fixture.js';

const scriptPath = fileURLToPath(import.meta.url);
const serverRoot = path.dirname(path.dirname(scriptPath));
const repoRoot = path.dirname(serverRoot);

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

function parseSize(input: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)?$/i.exec(input.trim());
  if (!match) throw new Error(`invalid size: ${input}`);
  const value = Number(match[1]);
  const unit = (match[2] ?? 'B').toUpperCase();
  const factor = unit === 'GB' ? 1024 ** 3 : unit === 'MB' ? 1024 ** 2 : unit === 'KB' ? 1024 : 1;
  return Math.round(value * factor);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function electronBinary(): string {
  const explicit = arg('electron') ?? process.env.HERMIT_ELECTRON_PATH;
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (existsSync(resolved)) return resolved;
    throw new Error(`Electron binary not found at ${resolved}`);
  }
  const pathFile = path.join(repoRoot, 'desktop', 'node_modules', 'electron', 'path.txt');
  if (existsSync(pathFile)) {
    const relative = readFileSync(pathFile, 'utf8').trim();
    const binary = path.join(repoRoot, 'desktop', 'node_modules', 'electron', 'dist', relative);
    if (existsSync(binary)) return binary;
  }
  const macBinary = path.join(
    repoRoot,
    'desktop',
    'node_modules',
    'electron',
    'dist',
    'Electron.app',
    'Contents',
    'MacOS',
    'Electron',
  );
  if (existsSync(macBinary)) return macBinary;
  throw new Error('Electron binary not found (install desktop dependencies or pass --electron <path>)');
}

interface ChildResult {
  ms: number;
  maxRSS: number;
  node: string;
  electron: string | null;
  [key: string]: unknown;
}

function runChild(
  runtime: 'node' | 'electron',
  phase: 'cold' | 'single',
  extraArgs: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): ChildResult {
  const resultPath = path.join(
    os.tmpdir(),
    `hermit-read-model-bench-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );
  const executable = runtime === 'electron' ? electronBinary() : process.execPath;
  const childEnv = runtime === 'electron' ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env;
  try {
    const child = spawnSync(
      executable,
      ['--import', 'tsx', scriptPath, '--phase', phase, '--result', resultPath, ...extraArgs],
      {
        cwd: serverRoot,
        env: childEnv,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    if (child.status !== 0) {
      throw new Error(
        `${phase} child failed (${child.status}, signal ${child.signal ?? 'none'}): ${(child.stderr || child.stdout || '').slice(-4000)}`,
      );
    }
    return JSON.parse(readFileSync(resultPath, 'utf8')) as ChildResult;
  } finally {
    rmSync(resultPath, { force: true });
  }
}

function listTranscripts(root: string): { file: string; size: number }[] {
  const out: { file: string; size: number }[] = [];
  if (!existsSync(root)) return out;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.jsonl') || entry.name.endsWith('.jsonl.zst')) {
        try {
          out.push({ file: full, size: statSync(full).size });
        } catch {
          /* file disappeared */
        }
      }
    }
  };
  walk(root);
  return out;
}

function largestClaudeFile(claudeConfigDir: string): { file: string; size: number } | null {
  const files = listTranscripts(path.join(claudeConfigDir, 'projects')).filter((entry) =>
    entry.file.endsWith('.jsonl'),
  );
  let best: { file: string; size: number } | null = null;
  for (const entry of files) {
    if (!best || entry.size > best.size) best = entry;
  }
  return best;
}

/* ------------------------------ child phases ------------------------------ */

async function runColdChild(resultPath: string, timeoutMs: number): Promise<void> {
  const started = performance.now();
  const { startReadModel, shutdownReadModel, readModelStatus, readModelStoreDiagnostics, loadedReadModelVersion } =
    await import('../src/read-model/index.js');
  const { getSnapshot } = await import('../src/read-model/model.js');
  const { readModelWriteStats } = await import('../src/read-model/persist.js');
  const { poolStats, shutdownScanPool } = await import('../src/costs/worker-pool.js');
  await import('../src/claude/backend.js');
  await import('../src/codex/backend.js');

  let pass1Ms: number | undefined;
  let pass2Ms: number | undefined;
  startReadModel({ notifySessionsChanged: () => undefined });
  for (;;) {
    const status = readModelStatus();
    const elapsed = Math.round(performance.now() - started);
    if (!status.building && pass1Ms === undefined && status.ready) pass1Ms = elapsed;
    if (status.ready && !status.building && !status.textBuilding && status.pending === 0) {
      pass2Ms = elapsed;
      break;
    }
    if (elapsed > timeoutMs) {
      throw new Error(`cold child timed out after ${timeoutMs} ms: ${JSON.stringify(status)}`);
    }
    await sleep(25);
  }
  const status = readModelStatus();
  const snapshot = getSnapshot();
  let sessions = 0;
  let sessionsWithUnits = 0;
  let unitCount = 0;
  let unitChars = 0;
  let truncatedSessions = 0;
  for (const session of snapshot.sessions.values()) {
    sessions += 1;
    if (session.units) {
      sessionsWithUnits += 1;
      unitCount += session.units.length;
      for (const unit of session.units) unitChars += unit.text.length;
      if (session.unitsTruncated) truncatedSessions += 1;
    }
  }
  const usage = process.resourceUsage();
  const workerStats = poolStats();
  const storeRuntime = readModelStoreDiagnostics();
  const loadedVersion = loadedReadModelVersion();
  // Capture before shutdown; maxRSS is the process-lifetime high-water mark.
  await shutdownReadModel();
  await shutdownScanPool();
  const stateDir = process.env.HERMIT_STATE_DIR ?? '';
  const dbFile = path.join(stateDir, 'read-model.sqlite');
  const legacyFile = path.join(stateDir, 'read-model.json');
  const bytesOf = (file: string): number => {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  };
  const dbBytes = bytesOf(dbFile);
  const walBytes = bytesOf(`${dbFile}-wal`);
  const shmBytes = bytesOf(`${dbFile}-shm`);
  const legacyJsonBytes = bytesOf(legacyFile);
  const writeStats = readModelWriteStats();
  const result = {
    ms: Math.round(performance.now() - started),
    pass1Ms,
    pass2Ms,
    indexed: status.indexed,
    total: status.total,
    textIndexed: status.textIndexed,
    textTotal: status.textTotal,
    sessions,
    sessionsWithUnits,
    unitCount,
    unitChars,
    truncatedSessions,
    degraded: status.degraded,
    contentLimitFailures: workerStats.index.contentLimitFailures + workerStats.cost.contentLimitFailures,
    maxRSS: usage.maxRSS,
    workerStats,
    node: process.version,
    electron: process.versions.electron ?? null,
    loadedVersion,
    store: {
      mode: storeRuntime.mode,
      fallback: storeRuntime.fallback,
      fallbackReason: storeRuntime.fallbackReason,
      dbBytes,
      walBytes,
      shmBytes,
      totalBytes: dbBytes + walBytes + shmBytes,
      legacyJsonBytes,
      writes: writeStats.writes,
      writeBytes: writeStats.bytes,
      storeWrites: storeRuntime.stats?.writes ?? null,
      storeWriteBytes: storeRuntime.stats?.writeBytes ?? null,
      cacheSizeKib: storeRuntime.stats?.cacheSizeKib ?? null,
      mmapSizeBytes: storeRuntime.stats?.mmapSizeBytes ?? null,
      walAutocheckpointPages: storeRuntime.stats?.walAutocheckpointPages ?? null,
      checkpoints: storeRuntime.stats?.checkpoints ?? null,
      checkpointTruncates: storeRuntime.stats?.checkpointTruncates ?? null,
      freelistCount: storeRuntime.stats?.freelistCount ?? null,
    },
  };
  writeFileSync(resultPath, JSON.stringify(result));
}

async function runSingleChild(file: string, collectText: boolean, resultPath: string): Promise<void> {
  const started = performance.now();
  const { parseForIndex } = await import('../src/claude/parser.js');
  const id = path.basename(file).replace(/\.jsonl$/, '');
  const result = await parseForIndex(file, id, collectText);
  const ms = Math.round(performance.now() - started);
  const units = result?.units?.length ?? 0;
  const messageCount = result?.summary.messageCount ?? 0;
  const usage = process.resourceUsage();
  writeFileSync(
    resultPath,
    JSON.stringify({
      ms,
      units,
      messageCount,
      maxRSS: usage.maxRSS,
      node: process.version,
      electron: process.versions.electron ?? null,
    }),
  );
}

/* ------------------------------- parent run ------------------------------- */

interface Report {
  tier: ReadModelBenchTier;
  runtime: 'node' | 'electron';
  machine: Record<string, unknown>;
  corpus: {
    kind: 'synthetic' | 'real';
    claudeConfigDir: string;
    codexHome: string;
    files: number;
    bytes: number;
    largestFile: string | null;
    largestBytes: number;
  };
  measurements: ReadModelBenchMeasurements;
  budgets: ReadModelBenchBudget;
  failures: { metric: string; actual: number; budget: number }[];
  wallRegression: WallRegression[];
  persistedFileBytes: number | null;
  persistedStore: {
    dbBytes: number;
    walBytes: number;
    shmBytes: number;
    totalBytes: number;
    legacyJsonBytes: number;
    writes: number;
    writeBytes: number;
    writeBytesPerHour: number;
  } | null;
  checks: { textIndexed: boolean; textSessions: boolean; contentLimit: boolean; warmIndex: boolean };
  single: { collectFalse: ChildResult; collectTrue: ChildResult } | null;
  cold: ChildResult | null;
  ok: boolean;
}

async function benchmark(): Promise<Report> {
  const tier = (arg('tier') ?? 'smoke') as ReadModelBenchTier;
  if (!(tier in READ_MODEL_BUDGETS)) throw new Error(`unknown tier: ${tier}`);
  const runtime = (arg('runtime') ?? 'node') as 'node' | 'electron';
  if (runtime !== 'node' && runtime !== 'electron') throw new Error(`unknown runtime: ${runtime}`);
  const timeoutArg = arg('timeout');
  const timeoutMs = timeoutArg ? Number(timeoutArg) : 600_000;
  if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) throw new Error(`invalid --timeout: ${timeoutArg}`);
  const keep = flag('keep');
  const stateDir = arg('state')
    ? path.resolve(arg('state')!)
    : mkdtempSync(path.join(os.tmpdir(), 'hermit-read-model-state-'));
  const ownsState = !arg('state');
  let fixture: ReadModelFixtureSummary | null = null;
  let tempRoot: string | null = null;
  let claudeConfigDir: string;
  let codexHome: string;

  if (tier === 'real') {
    claudeConfigDir = path.resolve(
      arg('claude-dir') ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'),
    );
    codexHome = path.resolve(arg('codex-home') ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'));
    if (!existsSync(path.join(claudeConfigDir, 'projects'))) {
      throw new Error(`no projects directory under ${claudeConfigDir}`);
    }
  } else {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), 'hermit-read-model-corpus-'));
    const targetBytes =
      tier === 'smoke'
        ? parseSize(arg('size') ?? '32MB')
        : tier === 'dense'
          ? parseSize(arg('size') ?? '96MB')
          : parseSize(arg('size') ?? '1GB');
    const filesArg = arg('files');
    fixture = generateReadModelFixture({
      outDir: tempRoot,
      targetBytes,
      files: filesArg ? Number(filesArg) : tier === 'smoke' ? 8 : tier === 'dense' ? 2 : 32,
      dense: tier === 'dense',
    });
    claudeConfigDir = fixture.claudeConfigDir;
    codexHome = path.join(tempRoot, 'codex');
    mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
    mkdirSync(path.join(codexHome, 'archived_sessions'), { recursive: true });
  }

  mkdirSync(stateDir, { recursive: true });
  const configFile = path.join(stateDir, 'config.json');
  writeFileSync(
    configFile,
    JSON.stringify({
      projects: [],
      projectVisibility: 'all',
      hiddenProjects: [],
    }),
  );

  const claudeFiles = listTranscripts(path.join(claudeConfigDir, 'projects'));
  const codexFiles = listTranscripts(path.join(codexHome, 'sessions')).concat(
    listTranscripts(path.join(codexHome, 'archived_sessions')),
  );
  const allFiles = [...claudeFiles, ...codexFiles];
  const largest = largestClaudeFile(claudeConfigDir);
  const commonEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HERMIT_STATE_DIR: stateDir,
    HERMIT_CONFIG_FILE: configFile,
    CLAUDE_CONFIG_DIR: claudeConfigDir,
    CODEX_HOME: codexHome,
  };

  try {
    const measurements: ReadModelBenchMeasurements = {};
    let cold: ChildResult | null = null;
    let single: { collectFalse: ChildResult; collectTrue: ChildResult } | null = null;

    if (arg('corpus-only') !== 'true') {
      cold = runChild(runtime, 'cold', ['--timeout', String(Math.max(1, timeoutMs - 30_000))], commonEnv, timeoutMs);
      const coldMaxRssMB = Math.round((Number(cold.maxRSS) / 1024) * 10) / 10;
      measurements.coldBuildMs = cold.ms;
      measurements.pass1Ms = typeof cold.pass1Ms === 'number' ? cold.pass1Ms : undefined;
      measurements.pass2Ms = typeof cold.pass2Ms === 'number' ? cold.pass2Ms : undefined;
      measurements.peakRssMB = coldMaxRssMB;
      measurements.textIndexed = typeof cold.textIndexed === 'number' ? cold.textIndexed : 0;
      const coldStore = cold.store as
        | {
            dbBytes?: number;
            walBytes?: number;
            shmBytes?: number;
            totalBytes?: number;
            writeBytes?: number;
          }
        | undefined;
      if (coldStore) {
        measurements.storeDbBytes = coldStore.dbBytes ?? 0;
        measurements.storeWalBytes = coldStore.walBytes ?? 0;
        measurements.storeShmBytes = coldStore.shmBytes ?? 0;
        measurements.storeBytes = coldStore.totalBytes ?? 0;
        measurements.storeWriteBytes = coldStore.writeBytes ?? 0;
        measurements.storeWriteBytesPerHour =
          cold.ms > 0 ? Math.round(((coldStore.writeBytes ?? 0) * 3_600_000) / cold.ms) : 0;
      }

      // Reopen the projection the cold pass just wrote. A live corpus can
      // append to an active transcript between runs; the first warm pass then
      // refreshes those few files, so retry once from the updated projection
      // before judging the no-change invariant.
      let warm: ChildResult | undefined;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        warm = runChild(runtime, 'cold', ['--timeout', String(Math.max(1, timeoutMs - 30_000))], commonEnv, timeoutMs);
        const warmStats = warm.workerStats as { index?: { count?: number } } | undefined;
        const warmJobs = warmStats?.index?.count ?? 0;
        measurements.warmBuildMs = warm.ms;
        measurements.warmPeakRssMB = Math.round((Number(warm.maxRSS) / 1024) * 10) / 10;
        measurements.warmIndexJobs = warmJobs;
        if (warmJobs === 0) break;
      }
      if (!warm) throw new Error('warm start was not measured');

      if (largest) {
        const falseResult = runChild(
          runtime,
          'single',
          ['--file', largest.file, '--collect', 'false'],
          commonEnv,
          180_000,
        );
        const trueResult = runChild(
          runtime,
          'single',
          ['--file', largest.file, '--collect', 'true'],
          commonEnv,
          180_000,
        );
        single = { collectFalse: falseResult, collectTrue: trueResult };
        measurements.singleMs = falseResult.ms;
        measurements.singleRssMB = Math.round((Number(falseResult.maxRSS) / 1024) * 10) / 10;
        measurements.singleTextMs = trueResult.ms;
        measurements.singleTextRssMB = Math.round((Number(trueResult.maxRSS) / 1024) * 10) / 10;
      }
    }

    const budget =
      runtime === 'electron' && tier === 'real'
        ? { ...READ_MODEL_BUDGETS[tier], peakRssMB: 2_048 }
        : READ_MODEL_BUDGETS[tier];
    const factorArg = arg('factor');
    const factor = factorArg ? Number(factorArg) : 1;
    const failures = checkReadModelBudgets(measurements, budget, factor);
    const checks = {
      textIndexed: ((cold?.textIndexed as number | undefined) ?? 0) > 0,
      textSessions: ((cold?.sessionsWithUnits as number | undefined) ?? 0) > 0,
      contentLimit: !cold || ((cold.contentLimitFailures as number | undefined) ?? 0) === 0,
      // A warm start with no changed bytes must not submit parse jobs; ignored
      // conclusions are part of the projection, not re-derived on every boot.
      warmIndex: measurements.warmIndexJobs === undefined || measurements.warmIndexJobs === 0,
    };
    if (runtime === 'electron') {
      // The old implementation aborts or peaks near 4.6 GB on this corpus;
      // the Electron ceiling is the tier-specific one above.
    }

    let wallRegression: WallRegression[] = [];
    const baselineArg = arg('baseline');
    if (baselineArg) {
      const baseline = JSON.parse(readFileSync(path.resolve(baselineArg), 'utf8')) as {
        machine?: Record<string, unknown>;
        measurements?: ReadModelBenchMeasurements;
      };
      const baselineMachine = baseline.machine;
      const currentMachine = {
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus()[0]?.model ?? '',
        totalmem: Math.round(os.totalmem() / 1024 ** 2),
      };
      const sameMachine =
        baselineMachine !== undefined &&
        Object.entries(currentMachine).every(([key, value]) => baselineMachine[key] === value) &&
        (baselineMachine.node === undefined || baselineMachine.node === (cold?.node ?? process.version)) &&
        (baselineMachine.electron === undefined || baselineMachine.electron === (cold?.electron ?? null));
      if (!sameMachine)
        throw new Error('baseline was recorded on a different machine; cross-machine comparison refused');
      wallRegression = checkWallRegression(measurements, baseline.measurements ?? {});
    }

    const ok =
      failures.length === 0 &&
      (arg('corpus-only') === 'true' ||
        (checks.textIndexed && checks.textSessions && checks.contentLimit && checks.warmIndex)) &&
      !wallRegression.some((entry) => entry.failure);

    return {
      tier,
      runtime,
      machine: {
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus()[0]?.model ?? '',
        totalmem: Math.round(os.totalmem() / 1024 ** 2),
        node: cold?.node ?? process.version,
        electron: cold?.electron ?? null,
      },
      corpus: {
        kind: tier === 'real' ? 'real' : 'synthetic',
        claudeConfigDir,
        codexHome,
        files: allFiles.length,
        bytes: allFiles.reduce((sum, entry) => sum + entry.size, 0),
        largestFile: largest?.file ?? null,
        largestBytes: largest?.size ?? 0,
      },
      measurements,
      budgets: budget,
      failures,
      wallRegression,
      checks,
      single,
      cold,
      persistedFileBytes: (() => {
        const db = existsSync(path.join(stateDir, 'read-model.sqlite'))
          ? statSync(path.join(stateDir, 'read-model.sqlite')).size
          : 0;
        const wal = existsSync(path.join(stateDir, 'read-model.sqlite-wal'))
          ? statSync(path.join(stateDir, 'read-model.sqlite-wal')).size
          : 0;
        const shm = existsSync(path.join(stateDir, 'read-model.sqlite-shm'))
          ? statSync(path.join(stateDir, 'read-model.sqlite-shm')).size
          : 0;
        if (db + wal + shm > 0) return db + wal + shm;
        return existsSync(path.join(stateDir, 'read-model.json'))
          ? statSync(path.join(stateDir, 'read-model.json')).size
          : null;
      })(),
      persistedStore: (() => {
        const coldStore = cold?.store as
          | {
              dbBytes?: number;
              walBytes?: number;
              shmBytes?: number;
              totalBytes?: number;
              legacyJsonBytes?: number;
              writes?: number;
              writeBytes?: number;
            }
          | undefined;
        if (!coldStore) return null;
        const writeBytes = coldStore.writeBytes ?? 0;
        return {
          dbBytes: coldStore.dbBytes ?? 0,
          walBytes: coldStore.walBytes ?? 0,
          shmBytes: coldStore.shmBytes ?? 0,
          totalBytes: coldStore.totalBytes ?? 0,
          legacyJsonBytes: coldStore.legacyJsonBytes ?? 0,
          writes: coldStore.writes ?? 0,
          writeBytes,
          writeBytesPerHour: cold && cold.ms > 0 ? Math.round((writeBytes * 3_600_000) / cold.ms) : 0,
        };
      })(),
      ok,
      ...(fixture ? { fixture } : {}),
    };
  } finally {
    if (!keep) {
      if (ownsState) rmSync(stateDir, { recursive: true, force: true });
      if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

function printReport(report: Report): void {
  const m = report.measurements;
  const b = report.budgets as unknown as Record<string, number | undefined>;
  console.log(`tier: ${report.tier}, runtime: ${report.runtime} (${report.machine.node})`);
  console.log(
    `corpus: ${report.corpus.kind}, ${report.corpus.files} files, ${formatBytes(report.corpus.bytes)}` +
      (report.corpus.largestFile
        ? `, largest ${formatBytes(report.corpus.largestBytes)} ${report.corpus.largestFile}`
        : ''),
  );
  const rows: [string, number | undefined, number | undefined][] = [
    ['cold build (ms)', m.coldBuildMs, b.coldBuildMs],
    ['pass1 (ms)', m.pass1Ms, undefined],
    ['pass2 (ms)', m.pass2Ms, undefined],
    ['peak RSS (MB)', m.peakRssMB, b.peakRssMB],
    ['warm build (ms)', m.warmBuildMs, undefined],
    ['warm RSS (MB)', m.warmPeakRssMB, undefined],
    ['warm index jobs', m.warmIndexJobs, undefined],
    ['single (ms)', m.singleMs, undefined],
    ['single RSS (MB)', m.singleRssMB, b.singleRssMB],
    ['single text (ms)', m.singleTextMs, undefined],
    ['single text RSS (MB)', m.singleTextRssMB, b.singleTextRssMB],
  ];
  console.log('metric                    actual      budget   result');
  for (const [name, actual, budget] of rows) {
    const actualText = actual === undefined ? 'skipped' : String(Math.round(actual * 10) / 10);
    const budgetText = budget === undefined ? '-' : String(Math.round(budget));
    const result = actual === undefined || budget === undefined ? 'skipped' : actual > budget ? 'FAIL' : 'ok';
    console.log(`${name.padEnd(24)}${actualText.padStart(10)}${budgetText.padStart(12)}   ${result}`);
  }
  if (report.persistedFileBytes !== null) {
    console.log(`persisted read-model: ${formatBytes(report.persistedFileBytes)}`);
  }
  if (report.persistedStore) {
    const s = report.persistedStore;
    console.log(
      `store: db ${formatBytes(s.dbBytes)}, wal ${formatBytes(s.walBytes)}, shm ${formatBytes(s.shmBytes)}, total ${formatBytes(s.totalBytes)}; writes ${s.writes}, write bytes ${formatBytes(s.writeBytes)} (${formatBytes(s.writeBytesPerHour)}/h)`,
    );
  }
  if (report.cold) {
    console.log(
      `sessions: ${report.cold.sessions}, with units: ${report.cold.sessionsWithUnits}, textIndexed: ${report.cold.textIndexed}/${report.cold.textTotal}, degraded: ${report.cold.degraded}, contentLimitFailures: ${report.cold.contentLimitFailures}`,
    );
    console.log(
      `units: ${report.cold.unitCount ?? 0} (${formatBytes(Number(report.cold.unitChars ?? 0))} chars), truncated sessions: ${report.cold.truncatedSessions ?? 0}`,
    );
    const stats = report.cold.workerStats as
      | {
          index?: { count: number; maxMs: number; peakHeapUsedMB: number; peakRssMB: number; peakMaxRssMB: number };
        }
      | undefined;
    if (stats?.index) {
      console.log(
        `worker index jobs: ${stats.index.count}, max ${Math.round(stats.index.maxMs)}ms, peak job heap ${stats.index.peakHeapUsedMB}MB / rss ${stats.index.peakRssMB}MB / process high-water ${stats.index.peakMaxRssMB}MB`,
      );
    }
  }
  for (const regression of report.wallRegression) {
    console.log(
      `wall ${regression.metric}: ${regression.ratio.toFixed(2)}x baseline (${regression.failure ? 'FAIL' : regression.target ? 'ok' : 'over target'})`,
    );
  }
  if (report.failures.length > 0) {
    console.log(`over budget: ${report.failures.map((failure) => failure.metric).join(', ')}`);
  }
  if (!report.checks.textIndexed && report.cold) console.log('check failed: no search text was built (textIndexed=0)');
  if (!report.checks.textSessions && report.cold) console.log('check failed: no session has units');
  if (!report.checks.contentLimit && report.cold) {
    console.log(`check failed: ${report.cold.contentLimitFailures} parse job(s) hit the worker content limit`);
  }
  if (!report.checks.warmIndex) {
    console.log(`check failed: warm start submitted ${m.warmIndexJobs} index job(s) with no changed bytes`);
  }
  console.log(report.ok ? 'PASS' : 'FAIL');
  if (flag('keep')) console.log('kept state/corpus under the printed paths');
}

async function main(): Promise<void> {
  const phase = arg('phase');
  if (phase === 'cold') {
    await runColdChild(arg('result')!, Number(arg('timeout') ?? 600_000));
    return;
  }
  if (phase === 'single') {
    await runSingleChild(arg('file')!, arg('collect') === 'true', arg('result')!);
    return;
  }
  const report = await benchmark();
  if (flag('json')) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
  process.exitCode = report.ok ? 0 : 1;
}

await main();
