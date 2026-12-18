/**
 * Freeze the W0 baseline from actual ledger/renderer reports.
 *
 *   node scripts/perf-freeze-baseline.mjs \
 *     --ledger-report tmp/perf-ledger-baseline.json \
 *     --renderer-report tmp/perf-renderer-gate-baseline.json
 *
 * Copies the source reports to `tests/perf/perf-baseline-*.json`, writes the
 * `baseline` section of `tests/perf/perf-budgets.json` from their observed max
 * values, and records source hashes/commit metadata. Never hand-edit baseline
 * numbers; rerun this script after a deliberate protocol change.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { perfReportValues } from './perf-budget.mjs';
import { enforcePerfNodeVersion } from './perf-node-version.mjs';
import { WORKLOAD_TRIALS } from './perf-workload-protocol.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/+$/, '');
function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : fallback;
}
const budgetsFile = path.resolve(repoRoot, argValue('budgets', path.join('tests', 'perf', 'perf-budgets.json')));
enforcePerfNodeVersion({ repoRoot, budgetsFile });
const ledgerReportFile = argValue('ledger-report', null);
const rendererReportFile = argValue('renderer-report', null);
const workloadReportFile = argValue('workload-report', null);
const exportReportFile = argValue('export-report', null);
if (!ledgerReportFile && !rendererReportFile && !workloadReportFile && !exportReportFile) {
  console.error(
    'usage: node scripts/perf-freeze-baseline.mjs [--ledger-report <file>] [--renderer-report <file>] [--workload-report <file>] [--export-report <file>]',
  );
  process.exit(2);
}

const budgets = JSON.parse(readFileSync(budgetsFile, 'utf8'));
budgets.baseline ??= {};
budgets.baselineSources ??= {};
budgets.updatedAt = new Date().toISOString().slice(0, 10);
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

function freeze(kind, reportArg) {
  if (!reportArg) return;
  const reportFile = path.resolve(repoRoot, reportArg);
  const raw = readFileSync(reportFile);
  const report = JSON.parse(raw.toString('utf8'));
  const fixtureRel = path.join('tests', 'perf', `perf-baseline-${kind}.json`);
  const fixtureFile = path.resolve(repoRoot, fixtureRel);
  if (kind === 'ledger') {
    const baseline = {};
    for (const [metric, stats] of Object.entries(report.summary ?? {})) {
      if (typeof stats?.max === 'number' && Number.isFinite(stats.max)) baseline[metric] = stats.max;
    }
    budgets.baseline.ledger = baseline;
  } else if (kind === 'renderer') {
    const values = perfReportValues('renderer', report);
    const baseline = {};
    for (const [metric, value] of Object.entries(values)) {
      if (!metric.includes('#') && typeof value === 'number' && Number.isFinite(value)) baseline[metric] = value;
    }
    budgets.baseline.renderer = baseline;
  } else {
    const expectedLabel = kind === 'export' ? 'reference' : 'main';
    const provenance = report.provenance ?? report.git;
    if (report.kind !== 'workload') throw new Error(`${kind} report kind must be workload`);
    if (report.protocol?.trials !== WORKLOAD_TRIALS) {
      throw new Error(`${kind} report protocol.trials must be ${WORKLOAD_TRIALS}`);
    }
    if (report.ok !== true) throw new Error(`${kind} report is not ok: ${JSON.stringify(report.errors)}`);
    if (report.server?.label !== expectedLabel) {
      throw new Error(`${kind} report server.label ${report.server?.label} != ${expectedLabel}`);
    }
    if (!COMMIT_PATTERN.test(String(provenance?.commit ?? ''))) {
      throw new Error(`${kind} report provenance.commit is not a full SHA-1`);
    }
    if (provenance.dirty !== false || report.server?.dirty !== false) {
      throw new Error(`${kind} report provenance is dirty; freeze requires a clean server checkout`);
    }
    if (report.server?.commit !== provenance.commit) {
      throw new Error(`${kind} report server.commit != provenance.commit`);
    }
    const baseline = {};
    for (const [metric, value] of Object.entries(report.metrics ?? {})) {
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      const isExport = metric.startsWith('workload.export');
      // The reference baseline also anchors the worker-IPC hot-detail floor,
      // where main's synchronous page path is not a comparable architecture.
      const referenceOnly = metric === 'workload.detailHotMedianMs';
      if (kind === 'export' ? !(isExport || referenceOnly) : isExport || referenceOnly) continue;
      baseline[metric] = value;
    }
    if (Object.keys(baseline).length === 0) throw new Error(`${kind} report has no baseline metrics`);
    budgets.baseline[kind] = baseline;
  }
  writeFileSync(fixtureFile, raw);
  const workload = kind === 'workload' || kind === 'export';
  const provenance = report.provenance ?? report.git;
  budgets.baselineSources[kind] = {
    report: fixtureRel,
    sha256: createHash('sha256').update(raw).digest('hex'),
    createdBy: 'scripts/perf-freeze-baseline.mjs',
    createdAt: report.createdAt ?? null,
    commit: workload ? provenance?.commit : (report.environment?.commit ?? null),
    dirty: workload ? provenance?.dirty : (report.environment?.dirty ?? null),
    platform: report.environment?.platform ?? null,
    node: report.environment?.node ?? null,
    chromium: report.environment?.chromium ?? null,
    ...(workload
      ? {
          label: report.server?.label ?? null,
          serverDir: report.server?.dir ?? null,
          trials: report.protocol?.trials ?? null,
        }
      : {}),
    ...(kind === 'ledger' || kind === 'renderer'
      ? { samples: report.environment?.samples ?? null, intervalMs: report.environment?.intervalMs ?? null }
      : {}),
  };
  // Keep fields owned by the other report kinds (for example
  // chromium/viewport/corpus when re-freezing only workload/export) instead
  // of replacing `environment` with a narrower object.
  budgets.environment = {
    ...budgets.environment,
    platform: report.environment?.platform ?? budgets.environment?.platform ?? null,
    arch: report.environment?.arch ?? budgets.environment?.arch ?? null,
    node: report.environment?.node ?? budgets.environment?.node ?? null,
  };
  if (kind === 'ledger' || kind === 'renderer') {
    for (const field of ['chromium', 'viewport', 'corpus']) {
      budgets.environment[field] = report.environment?.[field] ?? budgets.environment?.[field] ?? null;
    }
  }
}

freeze('ledger', ledgerReportFile);
freeze('renderer', rendererReportFile);
freeze('workload', workloadReportFile);
freeze('export', exportReportFile);
writeFileSync(budgetsFile, `${JSON.stringify(budgets, null, 2)}\n`);
console.log(
  JSON.stringify(
    {
      budgets: path.relative(repoRoot, budgetsFile),
      baselineLedgerKeys: Object.keys(budgets.baseline.ledger ?? {}).length,
      baselineRendererKeys: Object.keys(budgets.baseline.renderer ?? {}).length,
      baselineWorkloadKeys: Object.keys(budgets.baseline.workload ?? {}).length,
      baselineExportKeys: Object.keys(budgets.baseline.export ?? {}).length,
      sources: budgets.baselineSources,
    },
    null,
    2,
  ),
);
