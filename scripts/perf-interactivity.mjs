/**
 * Interactivity gate: full-backfill rebuild with concurrent interactive probes.
 *
 * Preparation boots the isolated sandbox once on a large synthetic corpus
 * (default 800 sessions / 40 projects, 1–5 MiB transcripts plus one oversized
 * file) so the read-model SQLite projection and costs ledger are warm. Each
 * trial then marks the persisted projection stale (`parser_version = 0`),
 * clears the tail projection tables and reboots, so startup reparses every
 * transcript while the gate probes the endpoints users touch:
 *
 * - `GET /api/health`
 * - `GET /api/sessions?compact=1`
 * - rotating `GET /api/sessions/:id?tail=1&limit=80&maxBytes=131072`
 * - `GET /api/costs/summary?period=all` (cold first response + hot cache hits)
 * - `POST /api/sessions/changes`
 * - `POST /api/sessions/:id/pin` with a live `/ws` connection
 *
 * `/api/diagnostics/perf` supplies event-loop delay and worker-lane occupancy.
 * After the backfill finishes the probes keep running for a steady window.
 * Reports aggregate the worst trial (`max`) for latency percentiles, event-loop
 * delay and lane occupancy; `--check` fails closed on missing metrics or
 * budgets. In trusted mode (CI env or `--trusted-base <ref>`) the budgets,
 * frozen protocol and budget checker come from the trusted base commit and the
 * worktree budgets may only tighten interactivity ceilings. A `--check` failure
 * caused only by retryable wall-clock absolute thresholds runs one more full
 * attempt with unchanged budgets, preserving the first report next to `--out`
 * as `*-attempt1.json`; zero-tolerance counters and capture/structure errors
 * are never retried. `--observe` still records absolute failures without
 * failing the process for local diagnosis, but hard errors remain non-zero.
 *
 *   pnpm perf:interactivity --check --mode ci --trusted-base origin/main --out tmp/perf-interactivity-ci.json
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cpus, totalmem } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import path from 'node:path';
import { argValue, flag, gitInfo, repoRoot, setPerfSandboxHarness, sleep, startPerfSandbox } from './perf-sandbox.mjs';
import { checkPerfNodeVersion, enforcePerfNodeVersion } from './perf-node-version.mjs';
import { decideInteractivityRetry, firstAttemptReportPath } from './perf-interactivity-retry.mjs';
import { importTrustedPerfHarness, loadTrustedPerfRules } from './perf-trusted-rules.mjs';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const { WebSocket } = require('ws');

function positiveNumber(name, fallback) {
  const raw = argValue(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function directoryNameFor(cwd) {
  const name = cwd.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `-${name || 'root'}`;
}

function round(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) / 100 : value;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

const directBudgetArg = argValue('budgets');
const trustedBaseArg = argValue('trusted-base');
const envBaseRef = process.env.PERF_GATE_BASE_REF;
const inCi = Boolean(process.env.CI) || process.env.GITHUB_ACTIONS === 'true';
const trustedMode = Boolean(trustedBaseArg) || inCi;

const outFile = path.resolve(repoRoot, argValue('out', path.join(repoRoot, 'tmp', 'perf-interactivity.json')));
const mode = argValue('mode', 'ci');
const check = flag('check');
const observe = flag('observe');
const preserve = flag('preserve');
const allowDirty = flag('allow-dirty');
const backfillTimeoutMs = Math.round(positiveNumber('backfill-timeout-ms', 420_000));
const prepTimeoutMs = Math.round(positiveNumber('prep-timeout-ms', 600_000));
const requestTimeoutMs = Math.round(positiveNumber('request-timeout-ms', 30_000));
const pinEveryRounds = 10;
const sandboxName = 'interactivity';
const sandboxDir = path.join(repoRoot, 'tmp', `perf-${sandboxName}`);
let startedAt = Date.now();

let activeProtocol = null;
let REQUIRED_TRIAL_METRICS = [];
let sessionsCount = 0;
let projectCount = 0;
let minMiB = 0;
let maxMiB = 0;
let oversizedMiB = 0;
let trialsCount = 0;
let probeIntervalMs = 0;
let steadyMs = 0;
let diagIntervalMs = 0;

function applyProtocol(protocol) {
  const scenario = protocol.INTERACTIVITY_SCENARIO;
  sessionsCount = Math.max(1, Math.round(positiveNumber('sessions', scenario.sessions)));
  projectCount = Math.max(1, Math.round(positiveNumber('projects', scenario.projects)));
  minMiB = positiveNumber('min-mib', scenario.minMiB);
  maxMiB = Math.max(minMiB, positiveNumber('max-mib', scenario.maxMiB));
  oversizedMiB = Math.max(maxMiB, positiveNumber('oversized-mib', scenario.oversizedMiB));
  trialsCount = Math.max(1, Math.min(5, Math.round(positiveNumber('trials', protocol.INTERACTIVITY_TRIALS))));
  probeIntervalMs = Math.round(positiveNumber('interval-ms', scenario.probeIntervalMs));
  steadyMs = Math.round(positiveNumber('steady-ms', scenario.steadyMs));
  diagIntervalMs = Math.round(positiveNumber('diag-interval-ms', scenario.diagIntervalMs));
  activeProtocol = {
    requiredMetrics: protocol.INTERACTIVITY_REQUIRED_METRICS,
    aggregateTrialMetrics: protocol.aggregateTrialMetrics,
  };
  REQUIRED_TRIAL_METRICS = protocol.INTERACTIVITY_REQUIRED_METRICS;
}

let activeBudgetApi = null;
let activeFixtureApi = null;
let resolvedRules = null;

async function prepareRules() {
  if (trustedMode) {
    if (directBudgetArg !== undefined) {
      return {
        ok: false,
        failures: [
          '--budgets cannot be used in trusted mode (CI or --trusted-base); budgets come from the trusted base',
        ],
        cleanup() {},
      };
    }
    const baseRef = trustedBaseArg ?? envBaseRef;
    const rules = await loadTrustedPerfRules({ repoRoot, baseRef });
    if (!rules.ok) return rules;
    const nodeCheck = checkPerfNodeVersion({
      repoRoot,
      nodeVersionFile: rules.nodeVersionFile,
      budgetsFile: rules.budgetsFile,
    });
    if (!nodeCheck.ok) {
      return { ok: false, failures: [nodeCheck.message ?? 'Node version check failed'], cleanup: rules.cleanup };
    }
    let harness;
    try {
      harness = await importTrustedPerfHarness(rules.harness);
    } catch (error) {
      return {
        ok: false,
        failures: [`cannot load trusted harness modules: ${errorMessage(error)}`],
        cleanup: rules.cleanup,
      };
    }
    setPerfSandboxHarness({
      corpus: harness.corpus,
      codexCorpus: harness.codexCorpus,
      serverScript: harness.serverScript,
    });
    activeFixtureApi = harness.fixtureApi;
    applyProtocol(rules.protocol);
    activeBudgetApi = rules.budgetApi;
    resolvedRules = { trusted: rules, budgetFileLabel: `trusted:${rules.baseRef}:tests/perf/perf-budgets.json` };
    return rules;
  }
  const budgetFile = path.resolve(
    repoRoot,
    directBudgetArg ?? path.join(repoRoot, 'tests', 'perf', 'perf-budgets.json'),
  );
  const protocol = await import('./perf-workload-protocol.mjs');
  const budgetApi = await import('./perf-budget.mjs');
  const fixtureApi = await import('../server/src/read-model/bench/fixture.ts');
  enforcePerfNodeVersion({ repoRoot, budgetsFile: budgetFile });
  applyProtocol(protocol);
  activeBudgetApi = budgetApi;
  activeFixtureApi = fixtureApi;
  resolvedRules = { trusted: null, budgetFile, budgetFileLabel: path.relative(repoRoot, budgetFile) };
  return { ok: true, failures: [], cleanup() {} };
}

function sizeForSession(index) {
  if (index === 0) return oversizedMiB;
  const step = (index % 5) / 4;
  return minMiB + (maxMiB - minMiB) * step;
}

function buildPlan(sandbox) {
  const projects = Array.from({ length: projectCount }, (_, index) => {
    const label = String(index).padStart(2, '0');
    return {
      path: path.join(sandbox, 'projects', `project-${label}`),
      name: `Perf project ${label}`,
    };
  });
  const sessions = Array.from({ length: sessionsCount }, (_, index) => {
    const projectIndex = index % projectCount;
    return {
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      projectIndex,
      cwd: projects[projectIndex].path,
      targetBytes: Math.max(2048, Math.round(sizeForSession(index) * 1024 * 1024)),
    };
  });
  const totalBytes = sessions.reduce((sum, session) => sum + session.targetBytes, 0);
  return { projects, sessions, totalBytes };
}

async function apiRequest(sandbox, route, options = {}) {
  const url = route.startsWith('http') ? route : `${sandbox.baseUrl}/api${route}`;
  const headers = {
    ...sandbox.headers,
    'accept-encoding': 'identity',
    ...(options.headers ?? {}),
  };
  const init = { method: options.method ?? 'GET', headers };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const start = performance.now();
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      ms: performance.now() - start,
      text: buffer.length > 0 ? buffer.toString('utf8') : '',
    };
  } catch (error) {
    return { status: 0, ms: performance.now() - start, text: '', error: errorMessage(error) };
  } finally {
    clearTimeout(timer);
  }
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return null;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function endpointStats(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: sorted[sorted.length - 1],
    min: sorted[0],
    avg: values.reduce((sum, value) => sum + value, 0) / values.length,
    count: values.length,
  };
}

async function waitForPrepReady(sandbox, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastLog = 0;
  let lastStatus = null;
  for (;;) {
    if (sandbox.child.exitCode !== null) {
      throw new Error(`prep server exited early (${sandbox.child.exitCode}): ${sandbox.output().slice(-2000)}`);
    }
    const result = await apiRequest(sandbox, '/index/status', { timeoutMs: 5000 }).catch(() => null);
    if (result?.status === 200) {
      try {
        lastStatus = JSON.parse(result.text);
        if (
          lastStatus.ready === true &&
          lastStatus.building === false &&
          lastStatus.textBuilding === false &&
          (lastStatus.pending ?? 0) === 0
        ) {
          return lastStatus;
        }
      } catch {
        /* retry malformed transient body */
      }
    }
    if (Date.now() - lastLog > 15_000) {
      lastLog = Date.now();
      console.error(
        `perf-interactivity: prep waiting for read model ${JSON.stringify(
          lastStatus
            ? {
                ready: lastStatus.ready,
                building: lastStatus.building,
                textBuilding: lastStatus.textBuilding,
                indexed: lastStatus.indexed,
                total: lastStatus.total,
                pending: lastStatus.pending,
              }
            : null,
        )}`,
      );
    }
    if (Date.now() > deadline) throw new Error(`read model prep did not finish within ${timeoutMs}ms`);
    await sleep(250);
  }
}

async function waitForCostsWarm(sandbox, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastLog = 0;
  for (;;) {
    if (sandbox.child.exitCode !== null) {
      throw new Error(`prep server exited early (${sandbox.child.exitCode}): ${sandbox.output().slice(-2000)}`);
    }
    const result = await apiRequest(sandbox, '/costs/summary?period=all', { timeoutMs: 30_000 }).catch(() => null);
    if (result?.status === 200) {
      try {
        const body = JSON.parse(result.text);
        const coverage = body?.coverage;
        if (
          coverage &&
          coverage.summaryPending === false &&
          coverage.summaryError === false &&
          coverage.indexing === false
        ) {
          return body;
        }
      } catch {
        /* retry malformed transient body */
      }
    }
    if (Date.now() - lastLog > 15_000) {
      lastLog = Date.now();
      console.error('perf-interactivity: prep waiting for costs index to settle');
    }
    if (Date.now() > deadline) throw new Error(`costs prep did not settle within ${timeoutMs}ms`);
    await sleep(500);
  }
}

function staleProjection() {
  const dbFile = path.join(sandboxDir, 'read-model.sqlite');
  if (!existsSync(dbFile)) throw new Error(`missing read-model projection database: ${dbFile}`);
  const db = new DatabaseSync(dbFile);
  try {
    const sessions = Number(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()?.n ?? 0);
    if (!(sessions > 0)) throw new Error('read-model projection database has no sessions to mark stale');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('UPDATE sessions SET parser_version = 0');
      try {
        db.exec('UPDATE ignored SET parser_version = 0');
      } catch {
        /* ignored table absent on older stores */
      }
      db.exec('DELETE FROM session_tails');
      db.exec('DELETE FROM session_tail_meta');
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* keep original error */
      }
      throw error;
    }
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      /* checkpoint is best effort */
    }
    return sessions;
  } finally {
    db.close();
  }
}

async function waitForTrialLoaded(sandbox, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastLog = 0;
  for (;;) {
    if (sandbox.child.exitCode !== null) {
      throw new Error(`trial server exited early (${sandbox.child.exitCode}): ${sandbox.output().slice(-2000)}`);
    }
    const health = await apiRequest(sandbox, '/health', { timeoutMs: 5000 }).catch(() => null);
    if (health?.status === 200) {
      const status = await apiRequest(sandbox, '/index/status', { timeoutMs: 5000 }).catch(() => null);
      if (status?.status === 200) {
        try {
          const parsed = JSON.parse(status.text);
          if (parsed.ready === true) return parsed;
        } catch {
          /* retry */
        }
      }
      if (Date.now() - lastLog > 15_000) {
        lastLog = Date.now();
        console.error('perf-interactivity: trial waiting for persisted projection load');
      }
    }
    if (Date.now() > deadline) throw new Error(`trial projection did not load within ${timeoutMs}ms`);
    await sleep(50);
  }
}

async function openWebSocket(sandbox) {
  const ticket = await apiRequest(sandbox, '/ws-ticket', { method: 'POST', body: {}, timeoutMs: 10_000 });
  if (ticket.status !== 200) {
    return {
      ws: null,
      error: `ws-ticket status ${ticket.status}${ticket.text ? `: ${ticket.text.slice(0, 160)}` : ''}`,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(ticket.text);
  } catch {
    return { ws: null, error: 'ws-ticket response was not JSON' };
  }
  if (typeof parsed?.ticket !== 'string') return { ws: null, error: 'ws-ticket response missing ticket' };
  const ws = new WebSocket(`ws://127.0.0.1:${sandbox.port}/ws?ticket=${encodeURIComponent(parsed.ticket)}`);
  const state = { ws, messages: 0, bytes: 0, closedEarly: false, closing: false, open: false, error: null };
  ws.on('message', (raw) => {
    state.messages += 1;
    state.bytes += Buffer.byteLength(raw.toString());
  });
  ws.on('close', () => {
    if (!state.closing) state.closedEarly = true;
  });
  ws.on('error', (error) => {
    if (!state.closing) state.error = errorMessage(error);
  });
  try {
    await Promise.race([
      once(ws, 'open'),
      sleep(10_000).then(() => {
        throw new Error('websocket open timeout');
      }),
    ]);
    state.open = true;
  } catch (error) {
    state.error = errorMessage(error);
    state.closedEarly = true;
    try {
      ws.terminate();
    } catch {
      /* already closed */
    }
  }
  return state;
}

async function closeWebSocket(state) {
  if (!state?.ws) return;
  state.closing = true;
  try {
    state.ws.close();
    await Promise.race([once(state.ws, 'close'), sleep(1000)]);
  } catch {
    /* ignore close races */
  }
  try {
    state.ws.terminate();
  } catch {
    /* already closed */
  }
}

const ENDPOINTS = ['health', 'list', 'tail', 'costSummary', 'costSummaryHot', 'changes', 'pin'];

async function runTrial({ index, plan, cleanupOnStop }) {
  const errors = [];
  const errorDetails = [];
  let errorCount = 0;
  const noteError = (message) => {
    errorCount += 1;
    if (errorDetails.length < 50) errorDetails.push(message);
  };
  const metrics = {};
  const record = (name, value) => {
    if (typeof value === 'number' && Number.isFinite(value)) metrics[name] = round(value);
  };
  const samples = {
    health: [],
    list: [],
    tail: [],
    costSummary: [],
    costSummaryHot: [],
    changes: [],
    pin: [],
  };
  let requestErrors = 0;
  let wsDisconnects = 0;
  let wsState = null;
  let lastDiagnostics = null;
  let indexStatus = null;
  let costColdMs = null;
  let costColdInfo = null;
  const backfillEventLoop = { p95: 0, p99: 0, max: 0, samples: 0 };
  const steadyEventLoop = { p99: 0, max: 0, samples: 0 };
  let laneBackgroundActiveMax = 0;
  let laneQueuedMax = 0;
  const diagnosticSamples = [];
  const raw = { index };

  const sessionIds = plan.sessions.map((session) => session.id);
  const tailIds = sessionIds.slice(0, Math.min(projectCount, sessionIds.length));
  const pinIds = tailIds.slice(0, Math.min(10, tailIds.length));
  const pinStates = new Map();
  const pinWindow = Math.max(1, Math.min(5, sessionIds.length));

  const sandbox = await startPerfSandbox(sandboxName, { preserve: true });
  try {
    await waitForTrialLoaded(sandbox, 120_000);
    wsState = await openWebSocket(sandbox);
    if (!wsState.ws || !wsState.open) {
      wsDisconnects = 1;
      noteError(`ws ${wsState.error ?? 'not connected'}`);
    } else if (wsState.error) {
      noteError(`ws error ${wsState.error}`);
    }

    // Reset the event-loop histogram so the backfill window starts clean.
    await apiRequest(sandbox, '/diagnostics/perf', { timeoutMs: 10_000 }).catch(() => null);

    const started = performance.now();
    let stopped = false;
    let backfillDoneAt = null;
    const attempts = Object.fromEntries(ENDPOINTS.map((endpoint) => [endpoint, 0]));

    const handleCostSummary = (result) => {
      if (costColdMs === null) {
        costColdMs = result.ms;
        let body = null;
        try {
          body = JSON.parse(result.text);
        } catch {
          body = null;
        }
        costColdInfo = {
          ms: round(result.ms),
          summaryPending: body?.coverage?.summaryPending ?? null,
          summaryError: body?.coverage?.summaryError ?? null,
          indexing: body?.coverage?.indexing ?? null,
        };
      }
      if (result.status === 200) {
        let body = null;
        try {
          body = JSON.parse(result.text);
        } catch {
          body = null;
        }
        const coverage = body?.coverage;
        if (coverage && coverage.summaryPending === false && coverage.summaryError === false) {
          samples.costSummaryHot.push(result.ms);
        }
      }
    };

    const probeOnce = async (endpoint, route, options) => {
      attempts[endpoint] += 1;
      let result;
      try {
        result = await apiRequest(sandbox, route, { timeoutMs: requestTimeoutMs, ...options });
      } catch (error) {
        requestErrors += 1;
        noteError(`${endpoint} probe failed: ${errorMessage(error)}`);
        return;
      }
      if (result.status !== 200) {
        requestErrors += 1;
        noteError(
          `${endpoint} status ${result.status}${result.error ? ` (${result.error})` : ''}${
            result.text ? `: ${result.text.slice(0, 160)}` : ''
          }`,
        );
        return;
      }
      samples[endpoint].push(result.ms);
      if (endpoint === 'costSummary') handleCostSummary(result);
    };

    const sampleDiagnostics = async () => {
      const sampleStart = performance.now() - started;
      const result = await apiRequest(sandbox, '/diagnostics/perf', { timeoutMs: 15_000 });
      if (result.status !== 200) {
        noteError(`diagnostics status ${result.status}${result.error ? ` (${result.error})` : ''}`);
        return;
      }
      let snapshot;
      try {
        snapshot = JSON.parse(result.text);
      } catch {
        noteError('diagnostics response was not JSON');
        return;
      }
      lastDiagnostics = snapshot;
      const phase = backfillDoneAt !== null && started + sampleStart >= backfillDoneAt ? 'steady' : 'backfill';
      const eventLoop = snapshot.eventLoopDelayMs ?? null;
      if (eventLoop && typeof eventLoop.count === 'number' && eventLoop.count > 0) {
        const bucket = phase === 'steady' ? steadyEventLoop : backfillEventLoop;
        bucket.samples += 1;
        if (typeof eventLoop.p95 === 'number') bucket.p95 = Math.max(bucket.p95, eventLoop.p95);
        if (typeof eventLoop.p99 === 'number') bucket.p99 = Math.max(bucket.p99, eventLoop.p99);
        if (typeof eventLoop.max === 'number') bucket.max = Math.max(bucket.max, eventLoop.max);
      }
      const lanes = snapshot.workers?.lanes ?? {};
      let backgroundActive = 0;
      let queued = 0;
      const laneSummary = {};
      for (const laneName of ['index', 'cost', 'tail']) {
        const lane = lanes[laneName];
        if (!lane) continue;
        backgroundActive += Number(lane.backgroundActive) || 0;
        queued += Number(lane.queued) || 0;
        laneSummary[laneName] = {
          active: lane.active ?? 0,
          backgroundActive: lane.backgroundActive ?? 0,
          queued: lane.queued ?? 0,
          backgroundLimit: lane.backgroundLimit ?? 0,
          backgroundDeferred: lane.backgroundDeferred ?? 0,
        };
      }
      laneBackgroundActiveMax = Math.max(laneBackgroundActiveMax, backgroundActive);
      laneQueuedMax = Math.max(laneQueuedMax, queued);
      diagnosticSamples.push({
        atMs: round(sampleStart),
        phase,
        eventLoop: eventLoop
          ? {
              p50: round(eventLoop.p50),
              p95: round(eventLoop.p95),
              p99: round(eventLoop.p99),
              max: round(eventLoop.max),
              count: eventLoop.count,
            }
          : null,
        lanes: laneSummary,
        readModel: snapshot.readModel ?? null,
      });
    };

    const sleepUntilStopped = async (ms) => {
      const end = performance.now() + ms;
      while (!stopped && performance.now() < end) {
        await sleep(Math.min(25, Math.max(1, end - performance.now())));
      }
    };

    const monitor = (async () => {
      let stable = 0;
      while (!stopped && backfillDoneAt === null) {
        if (performance.now() - started > backfillTimeoutMs) {
          noteError(`backfill did not finish within ${backfillTimeoutMs}ms`);
          stopped = true;
          return;
        }
        const result = await apiRequest(sandbox, '/index/status', { timeoutMs: 5000 });
        if (result.status === 200) {
          try {
            const status = JSON.parse(result.text);
            indexStatus = status;
            const complete =
              status.ready === true &&
              status.building === false &&
              status.textBuilding === false &&
              (status.pending ?? 0) === 0;
            stable = complete ? stable + 1 : 0;
            if (stable >= 2) {
              backfillDoneAt = performance.now();
              break;
            }
          } catch {
            stable = 0;
          }
        } else {
          noteError(`index status ${result.status}${result.error ? ` (${result.error})` : ''}`);
        }
        await sleep(100);
      }
      if (backfillDoneAt !== null && !stopped) {
        const remain = backfillDoneAt + steadyMs - performance.now();
        if (remain > 0) await sleep(remain);
      }
      stopped = true;
    })();

    const roundLoop = (async () => {
      let roundIndex = 0;
      let nextRoundAt = started;
      while (!stopped) {
        const wait = nextRoundAt - performance.now();
        if (wait > 0) {
          await sleepUntilStopped(wait);
          if (stopped) break;
        }
        const tailId = tailIds[roundIndex % tailIds.length];
        const changeStart = (roundIndex * pinWindow) % sessionIds.length;
        const changeIds = Array.from(
          { length: pinWindow },
          (_, offset) => sessionIds[(changeStart + offset) % sessionIds.length],
        );
        const round = [
          probeOnce('health', '/health', {}),
          probeOnce('list', '/sessions?compact=1', {}),
          probeOnce('tail', `/sessions/${encodeURIComponent(tailId)}?tail=1&limit=80&maxBytes=131072`, {}),
          probeOnce('costSummary', '/costs/summary?period=all', {}),
          probeOnce('changes', '/sessions/changes', {
            method: 'POST',
            body: { ids: changeIds },
          }),
        ];
        if (roundIndex % pinEveryRounds === 0) {
          const pinSlot = Math.floor(roundIndex / pinEveryRounds);
          const pinId = pinIds[pinSlot % pinIds.length];
          const pinned = !(pinStates.get(pinId) ?? false);
          pinStates.set(pinId, pinned);
          round.push(
            probeOnce('pin', `/sessions/${encodeURIComponent(pinId)}/pin`, {
              method: 'POST',
              body: { pinned },
            }),
          );
        }
        await Promise.all(round);
        roundIndex += 1;
        // A round that overruns the interval starts the next one as soon as
        // it settles; in-flight requests never pile up across rounds.
        nextRoundAt = Math.max(nextRoundAt + probeIntervalMs, performance.now());
      }
      raw.rounds = roundIndex;
    })();

    const diagnosticsLoop = (async () => {
      await sleepUntilStopped(Math.min(200, diagIntervalMs));
      while (!stopped) {
        const loopStart = performance.now();
        await sampleDiagnostics();
        await sleepUntilStopped(Math.max(0, diagIntervalMs - (performance.now() - loopStart)));
      }
    })();

    await monitor;
    await Promise.allSettled([roundLoop, diagnosticsLoop]);

    const finishedAt = performance.now();
    raw.backfillMs = backfillDoneAt === null ? null : round(backfillDoneAt - started);
    raw.measurementMs = round(finishedAt - started);
    raw.indexStatusFinal = indexStatus;
    raw.costSummaryCold = costColdInfo;
    raw.requestCounts = Object.fromEntries(ENDPOINTS.map((endpoint) => [endpoint, samples[endpoint].length]));
    raw.attempts = attempts;
    raw.diagnosticsSamples = diagnosticSamples;
    raw.ws = wsState ? { messages: wsState.messages, bytes: wsState.bytes, closedEarly: wsState.closedEarly } : null;

    record('interactivity.backfillMs', backfillDoneAt === null ? undefined : backfillDoneAt - started);
    for (const endpoint of ['health', 'list', 'tail', 'costSummary', 'costSummaryHot', 'changes', 'pin']) {
      const stats = endpointStats(samples[endpoint]);
      if (!stats) continue;
      record(`interactivity.${endpoint}.p50Ms`, stats.p50);
      record(`interactivity.${endpoint}.p95Ms`, stats.p95);
      record(`interactivity.${endpoint}.p99Ms`, stats.p99);
      record(`interactivity.${endpoint}.maxMs`, stats.max);
    }
    record('interactivity.costSummaryColdMs', costColdMs);
    if (backfillEventLoop.samples > 0) {
      record('interactivity.eventLoopP95Ms', backfillEventLoop.p95);
      record('interactivity.eventLoopP99Ms', backfillEventLoop.p99);
      record('interactivity.eventLoopMaxMs', backfillEventLoop.max);
    } else {
      noteError('no backfill event-loop samples captured');
    }
    if (steadyEventLoop.samples > 0) {
      record('interactivity.steadyEventLoopP99Ms', steadyEventLoop.p99);
      record('interactivity.steadyEventLoopMaxMs', steadyEventLoop.max);
    } else {
      noteError('no steady event-loop samples captured');
    }
    record('interactivity.laneBackgroundActiveMax', laneBackgroundActiveMax);
    record('interactivity.laneQueuedMax', laneQueuedMax);
    record('interactivity.requestErrors', requestErrors);
    if (!wsState?.open) wsDisconnects = 1;
    wsDisconnects = wsState?.closedEarly && wsState.open && wsDisconnects === 0 ? 1 : wsDisconnects;
    record('interactivity.wsDisconnects', wsDisconnects);
  } catch (error) {
    noteError(`trial setup failed: ${errorMessage(error)}`);
  } finally {
    await closeWebSocket(wsState);
    try {
      await sandbox.stop({ preserve: !cleanupOnStop });
    } catch (error) {
      noteError(`sandbox stop failed: ${errorMessage(error)}`);
    }
  }

  // Fetch one final diagnostics snapshot before the server is gone would need
  // another request; the final measured sample plus the last payloads below
  // are enough for the report. If the probe loop never ran, diagnostics stay
  // null and the missing-metric check below fails closed.
  const finalDiagnostics = lastDiagnostics;
  for (const name of REQUIRED_TRIAL_METRICS) {
    if (typeof metrics[name] !== 'number' || !Number.isFinite(metrics[name])) {
      noteError(`missing required metric ${name}`);
    }
  }
  if (errorCount > errorDetails.length) {
    errors.push(...errorDetails, `... and ${errorCount - errorDetails.length} more errors`);
  } else {
    errors.push(...errorDetails);
  }
  return {
    index,
    metrics,
    errors,
    raw,
    diagnostics: finalDiagnostics
      ? {
          readModel: finalDiagnostics.readModel ?? null,
          readModelStore: finalDiagnostics.readModelStore ?? null,
          tail: finalDiagnostics.tail
            ? {
                projection: finalDiagnostics.tail.projection ?? null,
                store: finalDiagnostics.tail.store ?? null,
              }
            : null,
          workers: finalDiagnostics.workers
            ? { lanes: finalDiagnostics.workers.lanes ?? null, stats: finalDiagnostics.workers.stats ?? null }
            : null,
          costQueries: finalDiagnostics.costQueries ?? null,
          costSummaryCache: finalDiagnostics.costSummaryCache ?? null,
          interactiveWorkers: finalDiagnostics.interactiveWorkers ?? null,
          memory: finalDiagnostics.process?.memory ?? null,
          maxRssBytes: finalDiagnostics.process?.maxRssBytes ?? null,
        }
      : null,
  };
}

async function runAttempt({ attempt, outputFile }) {
  startedAt = Date.now();
  const plan = buildPlan(sandboxDir);
  const errors = [];
  const results = [];
  let sandboxAlive = false;
  let crashed = null;

  try {
    console.error(
      `perf-interactivity: preparing ${plan.sessions.length} sessions across ${plan.projects.length} projects (${(
        plan.totalBytes / (1024 * 1024)
      ).toFixed(1)} MiB)`,
    );
    const prep = await startPerfSandbox(sandboxName, {
      extraProjects: plan.projects,
      extraCorpus: ({ sandbox, claudeDir }) => {
        if (path.resolve(sandbox) !== path.resolve(sandboxDir)) {
          throw new Error(`unexpected sandbox path ${sandbox}`);
        }
        for (const project of plan.projects) mkdirSync(project.path, { recursive: true });
        for (let index = 0; index < plan.sessions.length; index += 1) {
          const session = plan.sessions[index];
          const dir = path.join(claudeDir, 'projects', directoryNameFor(session.cwd));
          activeFixtureApi.writeDenseTextTranscript(path.join(dir, `${session.id}.jsonl`), session.targetBytes, {
            seed: 5000 + index,
            cwd: session.cwd,
            sessionId: session.id,
          });
          if ((index + 1) % 100 === 0) {
            console.error(`perf-interactivity: generated ${index + 1}/${plan.sessions.length} transcripts`);
          }
        }
      },
    });
    sandboxAlive = true;
    try {
      const prepStatus = await waitForPrepReady(prep, prepTimeoutMs);
      console.error(
        `perf-interactivity: prep read model ready indexed=${prepStatus.indexed ?? '?'} total=${prepStatus.total ?? '?'}`,
      );
      await waitForCostsWarm(prep, prepTimeoutMs);
      console.error('perf-interactivity: prep costs ledger warm');
    } finally {
      await prep.stop({ preserve: true });
    }

    for (let index = 0; index < trialsCount; index += 1) {
      const staleCount = staleProjection();
      console.error(
        `perf-interactivity: trial ${index + 1}/${trialsCount} starting (${staleCount} stale sessions, cleanup=${
          index === trialsCount - 1 && !preserve
        })`,
      );
      const result = await runTrial({
        index,
        plan,
        cleanupOnStop: index === trialsCount - 1 && !preserve,
      });
      results.push(result);
      const backfillMs = result.raw?.backfillMs ?? '?';
      console.error(
        `perf-interactivity: trial ${index + 1}/${trialsCount} done in ${Date.now() - startedAt}ms (backfill ${backfillMs}ms, errors ${result.errors.length})`,
      );
    }
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    errors.push(`harness: ${crashed}`);
  } finally {
    if (sandboxAlive && !preserve) {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  }

  for (const result of results) {
    for (const error of result.errors) errors.push(`trial ${result.index + 1}: ${error}`);
  }
  const aggregated = activeProtocol.aggregateTrialMetrics(results.map((result) => result.metrics));
  const metrics = {};
  for (const [name, value] of Object.entries(aggregated)) metrics[name] = round(value);
  const missing = activeProtocol.requiredMetrics.filter((name) => typeof metrics[name] !== 'number');
  if (missing.length > 0) errors.push(`missing required metrics: ${missing.join(', ')}`);

  const summary = {};
  const summaryInput = new Map();
  for (const result of results) {
    for (const [name, value] of Object.entries(result.metrics)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      const list = summaryInput.get(name) ?? [];
      list.push(value);
      summaryInput.set(name, list);
    }
  }
  for (const [name, values] of summaryInput) {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    summary[name] = {
      min: round(Math.min(...values)),
      max: round(Math.max(...values)),
      median: round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2),
      avg: round(values.reduce((sum, value) => sum + value, 0) / values.length),
      count: values.length,
    };
  }

  const git = gitInfo();
  const report = {
    kind: 'interactivity',
    version: 1,
    attempt,
    createdAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    git,
    provenance: git,
    protocol: {
      trials: trialsCount,
      aggregation: 'worst trial (max) for latency percentiles, event-loop delay, lane occupancy and error counters',
      probeIntervalMs,
      steadyMs,
      diagIntervalMs,
      corpus: {
        sessions: sessionsCount,
        projects: projectCount,
        minMiB,
        maxMiB,
        oversizedMiB,
        bytes: plan.totalBytes,
      },
      backfill: { staleParserVersion: 0, clearedTailTables: true },
    },
    server: {
      label: 'candidate',
      dir: 'server',
      commit: git.commit,
      dirty: Boolean(git.dirty),
    },
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: cpus().length,
      totalMemBytes: totalmem(),
    },
    ok: errors.length === 0 && missing.length === 0,
    metrics,
    summary,
    trials: results.map((result) => ({
      index: result.index,
      metrics: result.metrics,
      errors: result.errors,
      raw: result.raw,
    })),
    diagnostics: results.at(-1)?.diagnostics ?? null,
    errors,
  };

  let budgetOutcome = null;
  if (check || observe) {
    const budgetLabel = resolvedRules?.budgetFileLabel ?? 'tests/perf/perf-budgets.json';
    try {
      const budgets = resolvedRules?.trusted
        ? resolvedRules.trusted.budgets
        : JSON.parse(readFileSync(resolvedRules?.budgetFile ?? path.join(repoRoot, budgetLabel), 'utf8'));
      const validation = activeBudgetApi.validateInteractivityReport(report, budgets, { allowDirty });
      const result = activeBudgetApi.checkPerfBudgets('interactivity', report, budgets, mode);
      const failures = [...validation.failures];
      for (const failure of result.failures) {
        failures.push(
          `${mode} ${failure.kind} ${failure.metric}: actual=${failure.actual} allowed=${failure.allowed}${
            failure.reason ? ` (${failure.reason})` : ''
          }`,
        );
      }
      budgetOutcome = {
        file: budgetLabel,
        mode,
        validation,
        result,
        failures,
        pass: validation.pass && result.pass,
      };
    } catch (error) {
      budgetOutcome = {
        file: budgetLabel,
        mode,
        validation: { pass: false, failures: [`cannot read budgets: ${errorMessage(error)}`] },
        result: { pass: false, failures: [], missing: [], checked: [] },
        failures: [`cannot read budgets: ${errorMessage(error)}`],
        pass: false,
      };
    }
    report.budgets = budgetOutcome;
  }
  report.pass = report.ok && (!budgetOutcome || budgetOutcome.pass);

  mkdirSync(path.dirname(outputFile), { recursive: true });
  writeFileSync(outputFile, `${JSON.stringify(report, null, 2)}\n`);
  return { report, budgetOutcome, metrics };
}

function reportOutcome({ report, budgetOutcome }, outputFile) {
  console.log(
    JSON.stringify(
      {
        ok: report.ok,
        pass: report.pass,
        attempt: report.attempt,
        out: path.relative(repoRoot, outputFile),
        durationMs: report.durationMs,
        trials: trialsCount,
        metrics: report.metrics,
        failures: budgetOutcome?.failures ?? [],
        errors: report.errors,
      },
      null,
      2,
    ),
  );

  if (check) {
    if (!report.pass) {
      for (const failure of budgetOutcome?.failures ?? []) console.error(`FAIL ${failure}`);
      for (const error of report.errors) console.error(`ERROR ${error}`);
      process.exitCode = 1;
    } else {
      console.log(`perf-interactivity: ${mode} budgets passed (interactivity)`);
    }
  } else if (observe) {
    const hardFailures =
      report.errors.length > 0 ||
      report.ok !== true ||
      !budgetOutcome?.validation.pass ||
      (budgetOutcome?.result.failures ?? []).some((failure) => failure.kind !== 'absolute');
    if (hardFailures) {
      for (const failure of budgetOutcome?.failures ?? []) console.error(`FAIL ${failure}`);
      for (const error of report.errors) console.error(`ERROR ${error}`);
      process.exitCode = 1;
    } else if (budgetOutcome?.failures.length) {
      console.error('perf-interactivity: observe mode recorded budget failures (non-blocking)');
      for (const failure of budgetOutcome.failures) console.error(`OBSERVE ${failure}`);
    } else {
      console.log(`perf-interactivity: ${mode} observe passed (interactivity)`);
    }
  } else if (!report.ok) {
    process.exitCode = 1;
  }
}

async function main() {
  let rules;
  try {
    rules = await prepareRules();
  } catch (error) {
    console.error(`perf-interactivity: trusted rule setup failed: ${errorMessage(error)}`);
    process.exitCode = 1;
    return;
  }
  try {
    if (!rules.ok) {
      for (const failure of rules.failures ?? []) console.error(`perf-interactivity: ${failure}`);
      console.error('perf-interactivity: trusted rule check failed; refusing to sample or judge the run');
      process.exitCode = 1;
      return;
    }
    const attempt1Path = firstAttemptReportPath(outFile);
    rmSync(attempt1Path, { force: true });

    let outcome = await runAttempt({ attempt: 1, outputFile: outFile });
    const decision = decideInteractivityRetry({
      check,
      observe,
      attemptsDone: 0,
      report: outcome.report,
      validation: outcome.budgetOutcome?.validation,
      budgetResult: outcome.budgetOutcome?.result,
    });
    if (decision.retry) {
      copyFileSync(outFile, attempt1Path);
      console.error(
        `perf-interactivity: attempt 1 failed absolute thresholds (${outcome.budgetOutcome?.failures.join('; ')}); retrying once with unchanged budgets; first report preserved at ${path.relative(repoRoot, attempt1Path)}`,
      );
      outcome = await runAttempt({ attempt: 2, outputFile: outFile });
    } else if (!outcome.report.pass && outcome.report.ok) {
      console.error(`perf-interactivity: not retrying (${decision.reason})`);
    }
    reportOutcome(outcome, outFile);
  } finally {
    rules.cleanup?.();
    resolvedRules?.trusted?.cleanup?.();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
