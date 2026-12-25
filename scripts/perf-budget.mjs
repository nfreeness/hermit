/**
 * Budget checker shared by the W0 renderer gate and the ledger.
 *
 * Three freeze tiers live in `tests/perf/perf-budgets.json`:
 * - `ci`: relative thresholds against the recorded baseline on the same class
 *   of machine (`actual <= baseline * factor`); zero-baseline metrics are
 *   skipped (use an absolute/drift ceiling for those);
 * - `nightly`: absolute ceilings and drift/hour ceilings (fixed upper bounds);
 * - `soak`: 8h ceilings (steady drift ≈ 0 + fixed upper bound).
 * Missing metrics are skipped so a report from a narrower tier still checks
 * every measurement it contains; the workload gate is fail-closed instead.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { INTERACTIVITY_SCENARIO, INTERACTIVITY_TRIALS, WORKLOAD_TRIALS } from './perf-workload-protocol.mjs';

function workloadValues(report) {
  const values = {};
  for (const [metric, value] of Object.entries(report.metrics ?? {})) {
    if (typeof value === 'number' && Number.isFinite(value)) values[metric] = value;
  }
  return values;
}

function ledgerValues(report) {
  const values = {};
  for (const [metric, stats] of Object.entries(report.summary ?? {})) {
    if (!stats || typeof stats !== 'object') continue;
    values[metric] = stats.max;
    values[`${metric}#drift`] = stats.drift;
    if (typeof stats.sustainedMax === 'number' && Number.isFinite(stats.sustainedMax)) {
      values[`${metric}#sustainedMax`] = stats.sustainedMax;
    }
    if (stats.trend && typeof stats.trend === 'object') {
      if (typeof stats.trend.slopePerHour === 'number' && Number.isFinite(stats.trend.slopePerHour)) {
        values[`${metric}#driftPerHour`] = stats.trend.slopePerHour;
      }
      if (typeof stats.trend.sustainedDriftPerHour === 'number' && Number.isFinite(stats.trend.sustainedDriftPerHour)) {
        values[`${metric}#sustainedDriftPerHour`] = stats.trend.sustainedDriftPerHour;
      }
      if (stats.trend.zeroDrift && typeof stats.trend.zeroDrift === 'object') {
        values[`${metric}#sustained`] = stats.trend.zeroDrift.sustained ? 1 : 0;
      }
    }
  }
  return values;
}

function rendererValues(report) {
  const samples = report.samples ?? [];
  if (samples.length === 0) return {};
  const series = (read) => samples.map(read);
  const maxOf = (list) => Math.max(...list);
  const first = samples[0];
  const last = samples[samples.length - 1];
  const heap = (sample) => sample.heap?.usedBytes ?? 0;
  const timers = (sample) =>
    (sample.timers?.timeouts ?? 0) + (sample.timers?.intervals ?? 0) + (sample.timers?.animationFrames ?? 0);
  const values = {
    staleContextsMax: maxOf(series((s) => s.snapshots?.staleAliveByKind?.context ?? 0)),
    staleSessionsMax: maxOf(series((s) => s.snapshots?.staleAliveByKind?.sessions ?? 0)),
    staleSessionsDrift:
      (last.snapshots?.staleAliveByKind?.sessions ?? 0) - (first.snapshots?.staleAliveByKind?.sessions ?? 0),
    staleContextsDrift:
      (last.snapshots?.staleAliveByKind?.context ?? 0) - (first.snapshots?.staleAliveByKind?.context ?? 0),
    staleDetailsMax: maxOf(series((s) => s.snapshots?.staleAliveByKind?.detail ?? 0)),
    staleDetailsDrift:
      (last.snapshots?.staleAliveByKind?.detail ?? 0) - (first.snapshots?.staleAliveByKind?.detail ?? 0),
    aliveMax: maxOf(series((s) => s.snapshots?.alive ?? 0)),
    heapUsedMax: maxOf(series(heap)),
    heapDriftBytes: heap(last) - heap(first),
    domMax: maxOf(series((s) => s.domNodes ?? 0)),
    listenersMax: maxOf(series((s) => s.listeners?.active ?? 0)),
    listenersDrift: (last.listeners?.active ?? 0) - (first.listeners?.active ?? 0),
    timersMax: maxOf(series(timers)),
    timersDrift: timers(last) - timers(first),
    longTasksMax: maxOf(series((s) => s.longTasks?.count ?? 0)),
  };
  values['staleSessionsMax#drift'] = values.staleSessionsDrift;
  values['staleDetailsMax#drift'] = values.staleDetailsDrift;
  values['staleContextsMax#drift'] = values.staleContextsDrift;
  values['aliveMax#drift'] = (last.snapshots?.alive ?? 0) - (first.snapshots?.alive ?? 0);
  values['heapUsedMax#drift'] = values.heapDriftBytes;
  values['domMax#drift'] = (last.domNodes ?? 0) - (first.domNodes ?? 0);
  values['listenersMax#drift'] = values.listenersDrift;
  values['timersMax#drift'] = values.timersDrift;
  values['longTasksMax#drift'] = (last.longTasks?.count ?? 0) - (first.longTasks?.count ?? 0);
  return values;
}

function hoursOf(report) {
  const ms = Number(report.durationMs);
  if (Number.isFinite(ms) && ms > 0) return ms / 3_600_000;
  const samples = report.samples ?? [];
  if (samples.length >= 2) {
    const first = Date.parse(samples[0].at);
    const last = Date.parse(samples[samples.length - 1].at);
    if (Number.isFinite(first) && Number.isFinite(last) && last > first) return (last - first) / 3_600_000;
  }
  return null;
}

export function perfReportValues(kind, report) {
  if (kind === 'workload' || kind === 'export' || kind === 'interactivity') return workloadValues(report);
  // Renderer reports carry samples; ledger/desktop/mobile reports share the
  // summary {first,last,min,max,median,drift} shape.
  return kind === 'renderer' ? rendererValues(report) : ledgerValues(report);
}

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

function provenance(value, label, options = {}) {
  const failures = [];
  if (!value || typeof value !== 'object') {
    failures.push(`${label}: missing`);
    return failures;
  }
  if (typeof value.commit !== 'string' || !COMMIT_PATTERN.test(value.commit)) {
    failures.push(`${label}.commit is not a full SHA-1`);
  }
  if (value.dirty !== false && !options.allowDirty) failures.push(`${label}.dirty must be false`);
  return failures;
}

/**
 * Validate a frozen workload/export baseline against its saved source report.
 * `workload` must come from a clean `main` server checkout; `export` comes
 * from the recorded pre-optimization reference checkout until main carries
 * the streaming export route. A missing or tampered fixture fails closed.
 */
export function validateWorkloadBaseline(budgets, repoRoot, kind = 'workload') {
  const expectedLabel = kind === 'export' ? 'reference' : 'main';
  const failures = [];
  const source = budgets?.baselineSources?.[kind];
  const baseline = budgets?.baseline?.[kind];
  if (!source) failures.push(`missing baselineSources.${kind}`);
  if (!baseline || Object.keys(baseline).length === 0) failures.push(`missing baseline.${kind}`);
  if (!source || !baseline) return { pass: false, failures };
  failures.push(...provenance(source, `baselineSources.${kind}`));
  if (source.label !== expectedLabel) failures.push(`baselineSources.${kind}.label must be ${expectedLabel}`);
  if (typeof source.report !== 'string' || !source.report.startsWith('tests/perf/')) {
    failures.push(`baselineSources.${kind}.report must point into tests/perf/`);
    return { pass: false, failures };
  }
  const fixture = path.resolve(repoRoot, source.report);
  if (!existsSync(fixture)) {
    failures.push(`baseline fixture missing: ${source.report}`);
    return { pass: false, failures };
  }
  const raw = readFileSync(fixture);
  const sha = createHash('sha256').update(raw).digest('hex');
  if (sha !== source.sha256) failures.push('baseline fixture sha256 mismatch');
  let report;
  try {
    report = JSON.parse(raw.toString('utf8'));
  } catch {
    failures.push('baseline fixture is not valid JSON');
    return { pass: false, failures };
  }
  if (report.kind !== 'workload') failures.push('baseline fixture kind must be workload');
  if (report.ok !== true) failures.push('baseline fixture report.ok must be true');
  if (report.server?.label !== expectedLabel) failures.push(`baseline fixture server.label must be ${expectedLabel}`);
  if (report.server?.commit !== source.commit) failures.push('baseline fixture server.commit mismatch');
  if (report.server?.dirty !== false) failures.push('baseline fixture server.dirty must be false');
  if (report.protocol?.trials !== WORKLOAD_TRIALS) {
    failures.push(`baseline fixture protocol.trials must be ${WORKLOAD_TRIALS}`);
  }
  const reportProvenance = report.provenance ?? report.git;
  failures.push(...provenance(reportProvenance, 'baseline fixture provenance'));
  if (reportProvenance?.commit !== source.commit) failures.push('baseline fixture provenance.commit mismatch');
  if (budgets.environment?.node && source.node !== budgets.environment.node) {
    failures.push('baseline source node mismatch');
  }
  if (budgets.environment?.platform && source.platform !== budgets.environment.platform) {
    failures.push('baseline source platform mismatch');
  }
  for (const [metric, value] of Object.entries(baseline)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      failures.push(`baseline.${kind}.${metric} is not finite`);
      continue;
    }
    if (report.metrics?.[metric] !== value) {
      failures.push(`baseline fixture ${metric} ${report.metrics?.[metric]} != frozen ${value}`);
    }
  }
  return { pass: failures.length === 0, failures };
}

/** Candidate workload runs must come from a clean committed checkout. */
export function validateWorkloadProvenance(report, budgets, options = {}) {
  const failures = [];
  if (report?.kind !== 'workload') failures.push('report.kind must be workload');
  if (report?.ok !== true) failures.push('report.ok must be true');
  const reportProvenance = report?.provenance ?? report?.git;
  failures.push(...provenance(reportProvenance, 'report provenance', { allowDirty: Boolean(options.allowDirty) }));
  if (reportProvenance?.dirty !== false && !options.allowDirty) {
    failures.push('report provenance is dirty (dirty candidate tree cannot be gated)');
  }
  if (report?.server?.commit !== reportProvenance?.commit) {
    failures.push('report server.commit must match provenance.commit');
  }
  if (report?.server?.dirty !== false && !options.allowDirty) failures.push('report server.dirty must be false');
  if (report?.protocol?.trials !== WORKLOAD_TRIALS) {
    failures.push(`report protocol.trials must be ${WORKLOAD_TRIALS}`);
  }
  if (budgets?.environment?.node && report?.environment?.node !== budgets.environment.node) {
    failures.push(`candidate node ${report?.environment?.node} != frozen ${budgets.environment.node}`);
  }
  if (budgets?.environment?.platform && report?.environment?.platform !== budgets.environment.platform) {
    failures.push(`candidate platform ${report?.environment?.platform} != frozen ${budgets.environment.platform}`);
  }
  return { pass: failures.length === 0, failures };
}

/**
 * Interactivity runs must come from a clean committed checkout, use the frozen
 * scenario (800 sessions / 40 projects, stale-parser boot, 100ms probes, 5s
 * steady state) and the same Node/platform as the frozen budgets. Anything
 * smaller is rejected so `--check` cannot pass by shrinking the workload.
 */
export function validateInteractivityReport(report, budgets, options = {}) {
  const failures = [];
  if (report?.kind !== 'interactivity') failures.push('report.kind must be interactivity');
  if (report?.ok !== true) failures.push('report.ok must be true');
  const reportProvenance = report?.provenance ?? report?.git;
  failures.push(...provenance(reportProvenance, 'report provenance', { allowDirty: Boolean(options.allowDirty) }));
  if (reportProvenance?.dirty !== false && !options.allowDirty) {
    failures.push('report provenance is dirty (dirty candidate tree cannot be gated)');
  }
  if (report?.server?.commit !== reportProvenance?.commit) {
    failures.push('report server.commit must match provenance.commit');
  }
  if (report?.server?.dirty !== false && !options.allowDirty) failures.push('report server.dirty must be false');
  if (report?.protocol?.trials !== INTERACTIVITY_TRIALS) {
    failures.push(`report protocol.trials must be ${INTERACTIVITY_TRIALS}`);
  }
  const corpus = report?.protocol?.corpus ?? {};
  const expected = {
    sessions: INTERACTIVITY_SCENARIO.sessions,
    projects: INTERACTIVITY_SCENARIO.projects,
    minMiB: INTERACTIVITY_SCENARIO.minMiB,
    maxMiB: INTERACTIVITY_SCENARIO.maxMiB,
    oversizedMiB: INTERACTIVITY_SCENARIO.oversizedMiB,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (corpus[key] !== value) failures.push(`report protocol.corpus.${key} must be ${value}`);
  }
  for (const key of ['probeIntervalMs', 'steadyMs', 'diagIntervalMs']) {
    if (report?.protocol?.[key] !== INTERACTIVITY_SCENARIO[key]) {
      failures.push(`report protocol.${key} must be ${INTERACTIVITY_SCENARIO[key]}`);
    }
  }
  if (report?.protocol?.backfill?.staleParserVersion !== 0) {
    failures.push('report protocol.backfill.staleParserVersion must be 0');
  }
  if (report?.protocol?.backfill?.clearedTailTables !== true) {
    failures.push('report protocol.backfill.clearedTailTables must be true');
  }
  if (budgets?.environment?.node && report?.environment?.node !== budgets.environment.node) {
    failures.push(`candidate node ${report?.environment?.node} != frozen ${budgets.environment.node}`);
  }
  if (budgets?.environment?.platform && report?.environment?.platform !== budgets.environment.platform) {
    failures.push(`candidate platform ${report?.environment?.platform} != frozen ${budgets.environment.platform}`);
  }
  return { pass: failures.length === 0, failures };
}

export function checkPerfBudgets(kind, report, budgets, mode = 'ci') {
  const values = perfReportValues(kind, report);
  const hours = hoursOf(report);
  const failures = [];
  const checked = [];
  const missing = [];
  const sections = mode === 'all' ? ['ci', 'nightly', 'soak'] : [mode];
  const baseline = budgets.baseline?.[kind] ?? {};
  const strict = kind === 'workload' || kind === 'export' || kind === 'mobile' || kind === 'interactivity';
  const soakLedger = kind === 'ledger' && mode === 'soak';
  const sustainedWindowSamples =
    Number.isInteger(budgets?.protocol?.earlyStop?.ledger?.absoluteConsecutiveSamples) &&
    budgets.protocol.earlyStop.ledger.absoluteConsecutiveSamples > 0
      ? budgets.protocol.earlyStop.ledger.absoluteConsecutiveSamples
      : 3;
  let soakDriftChecked = null;
  if (soakLedger) {
    const header = report?.soak;
    if (!header || typeof header !== 'object' || typeof header.driftChecked !== 'boolean') {
      failures.push({
        tier: 'soak',
        metric: 'soak.driftChecked',
        actual: header?.driftChecked ?? null,
        allowed: 'boolean',
        kind: 'report',
        reason: 'missingOrInvalidSoakHeader',
      });
    } else {
      soakDriftChecked = header.driftChecked;
      if (soakDriftChecked === false) {
        const configured = Object.keys(budgets.soak?.ledger?.driftPerHour ?? {}).length;
        if (configured !== 0) {
          failures.push({
            tier: 'soak',
            metric: 'soakDriftChecked',
            actual: configured,
            allowed: 0,
            kind: 'report',
            reason: 'soakDriftSkippedWithConfiguredBudgets',
          });
        }
      }
    }
  }
  if ((kind === 'workload' || kind === 'export' || kind === 'interactivity') && report?.ok !== true) {
    failures.push({ tier: mode, metric: 'report.ok', actual: report?.ok, allowed: true, kind: 'report' });
  }

  for (const tier of sections) {
    const section = budgets[tier]?.[kind];
    if (!section) {
      if (strict)
        failures.push({ tier, metric: `budgets.${tier}.${kind}`, actual: null, allowed: 'present', kind: 'budget' });
      continue;
    }
    const relative = section.relative ?? {};
    const relativeMin = section.relativeMin ?? {};
    const absolute = section.absolute ?? {};
    for (const [bucket, entries] of Object.entries({ relative, relativeMin, absolute })) {
      for (const [metric, value] of Object.entries(entries)) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          failures.push({
            tier,
            metric,
            actual: value ?? null,
            allowed: 'non-negative finite number',
            kind: 'budget',
            reason: `invalid${bucket[0].toUpperCase()}${bucket.slice(1)}Value`,
          });
        }
      }
    }
    const sustainedAbsolute = new Set(
      tier === 'soak' && kind === 'ledger' && Array.isArray(section.sustainedAbsolute) ? section.sustainedAbsolute : [],
    );
    const driftPerHour = tier === 'ci' ? {} : (section.driftPerHour ?? {});
    for (const [metric, factor] of Object.entries(relative)) {
      if (typeof values[metric] !== 'number') {
        const item = { tier, metric, kind: 'relative', reason: 'missingValue' };
        missing.push(item);
        if (strict) failures.push({ tier, metric, actual: null, allowed: null, kind: 'missing' });
        continue;
      }
      const reference = baseline[metric];
      if (typeof reference !== 'number' || !Number.isFinite(reference) || reference === 0) {
        const item = { tier, metric, kind: 'relative', reason: 'missingOrZeroBaseline' };
        missing.push(item);
        if (strict) failures.push({ tier, metric, actual: values[metric], allowed: null, kind: 'baseline' });
        continue;
      }
      const allowed = reference * factor;
      checked.push({ tier, metric, actual: values[metric], allowed, kind: 'relative' });
      if (values[metric] > allowed) {
        failures.push({ tier, metric, actual: values[metric], allowed, kind: 'relative', baseline: reference, factor });
      }
    }
    for (const [metric, factor] of Object.entries(relativeMin)) {
      if (typeof values[metric] !== 'number') {
        const item = { tier, metric, kind: 'relativeMin', reason: 'missingValue' };
        missing.push(item);
        if (strict) failures.push({ tier, metric, actual: null, allowed: null, kind: 'missing' });
        continue;
      }
      const reference = baseline[metric];
      if (typeof reference !== 'number' || !Number.isFinite(reference) || reference === 0) {
        const item = { tier, metric, kind: 'relativeMin', reason: 'missingOrZeroBaseline' };
        missing.push(item);
        if (strict) failures.push({ tier, metric, actual: values[metric], allowed: null, kind: 'baseline' });
        continue;
      }
      const allowed = reference * factor;
      checked.push({ tier, metric, actual: values[metric], allowed, kind: 'relativeMin' });
      if (values[metric] < allowed) {
        failures.push({
          tier,
          metric,
          actual: values[metric],
          allowed,
          kind: 'relativeMin',
          baseline: reference,
          factor,
        });
      }
    }
    for (const [metric, max] of Object.entries(absolute)) {
      if (typeof values[metric] !== 'number') {
        const item = { tier, metric, kind: 'absolute', reason: 'missingValue' };
        missing.push(item);
        if (strict) failures.push({ tier, metric, actual: null, allowed: max, kind: 'missing' });
        continue;
      }
      if (sustainedAbsolute.has(metric)) {
        const rawMax = values[metric];
        const sustainedMax = values[`${metric}#sustainedMax`];
        if (typeof sustainedMax !== 'number' || !Number.isFinite(sustainedMax)) {
          missing.push({ tier, metric, kind: 'absolute', reason: 'missingSustainedMax' });
          failures.push({
            tier,
            metric,
            actual: null,
            allowed: max,
            kind: 'absolute',
            reason: 'missingSustainedMax',
            rawMax,
            sustainedWindowSamples,
          });
          continue;
        }
        const entry = {
          tier,
          metric,
          actual: sustainedMax,
          allowed: max,
          kind: 'absolute',
          rawMax,
          sustainedWindowSamples,
        };
        checked.push(entry);
        if (sustainedMax > max) failures.push({ ...entry });
        continue;
      }
      checked.push({ tier, metric, actual: values[metric], allowed: max, kind: 'absolute' });
      if (values[metric] > max) failures.push({ tier, metric, actual: values[metric], allowed: max, kind: 'absolute' });
    }
    if (soakLedger && soakDriftChecked === false) {
      // Smoke explicitly skips drift with `driftChecked: false`; the ledger
      // also clears the soak drift map so no ceiling is silently skipped.
      continue;
    }
    for (const [metric, maxPerHour] of Object.entries(driftPerHour)) {
      const failureMetric = `${metric}#drift/h`;
      if (soakLedger) {
        const rawRate = maxPerHour === 0 ? values[`${metric}#sustainedDriftPerHour`] : values[`${metric}#driftPerHour`];
        if (typeof rawRate !== 'number' || !Number.isFinite(rawRate)) {
          missing.push({ tier, metric: failureMetric, kind: 'drift', reason: 'missingSteadyTrend' });
          failures.push({
            tier,
            metric: failureMetric,
            actual: null,
            allowed: maxPerHour,
            kind: 'drift',
            reason: 'missingSteadyTrend',
            driftRule: maxPerHour === 0 ? 'sustained-zero' : 'median-bucket-ols',
          });
          continue;
        }
        const actual = Math.max(0, rawRate);
        const driftRule = maxPerHour === 0 ? 'sustained-zero' : 'median-bucket-ols';
        const entry = {
          tier,
          metric: failureMetric,
          actual,
          allowed: maxPerHour,
          kind: 'drift',
          rawDriftPerHour: rawRate,
          driftRule,
        };
        checked.push(entry);
        if (actual > maxPerHour) failures.push({ ...entry });
        continue;
      }
      const drift = values[`${metric}#drift`];
      if (typeof drift !== 'number' || hours === null) {
        const item = {
          tier,
          metric: failureMetric,
          kind: 'drift',
          reason: typeof drift !== 'number' ? 'missingValue' : 'missingDuration',
        };
        missing.push(item);
        if (strict) failures.push({ tier, metric: item.metric, actual: null, allowed: maxPerHour, kind: 'missing' });
        continue;
      }
      // Only growth counts as drift; lower memory at the end is not a leak.
      const rate = Math.max(0, drift) / hours;
      const entry = {
        tier,
        metric: failureMetric,
        actual: rate,
        allowed: maxPerHour,
        kind: 'drift',
        rawDriftPerHour: drift / hours,
        driftRule: 'legacy',
      };
      checked.push(entry);
      if (rate > maxPerHour) {
        failures.push({ ...entry });
      }
    }
  }
  return { mode, checked, failures, missing, pass: failures.length === 0 };
}
