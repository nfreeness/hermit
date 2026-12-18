/**
 * Workload gate: boot an isolated server against the e2e corpus plus a
 * synthetic long transcript, then measure the latency, memory and disk paths
 * that regressed in the A/B review (worker cold/hot detail, export first byte
 * and repeat, ready/load/idle RSS, persisted state size).
 *
 * `--server-dir` boots another checkout's server (for example a frozen main
 * stage) against the same sandbox so candidate and main numbers share one
 * corpus and one harness. Missing required metrics fail closed in `--check`
 * mode via `checkPerfBudgets('workload', ...)`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { argValue, flag, gitInfo, repoRoot, sleep, startPerfSandbox } from './perf-sandbox.mjs';
import { checkPerfBudgets, validateWorkloadBaseline, validateWorkloadProvenance } from './perf-budget.mjs';
import { WORKLOAD_TRIALS, aggregateTrialMetrics } from './perf-workload-protocol.mjs';
import { enforcePerfNodeVersion } from './perf-node-version.mjs';
import { SESSION_IDS, projectPaths } from '../tests/e2e/corpus.ts';

const EXPORT_SESSION_ID = '9a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d';
const LARGE_TURNS = 1200;

function directoryNameFor(cwd) {
  const name = cwd.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `-${name || 'root'}`;
}

function largeTranscript(repoRoot) {
  const cwd = projectPaths(repoRoot).hermit;
  const base = { sessionId: EXPORT_SESSION_ID, cwd, version: '1.0.0', gitBranch: 'main' };
  let uuid = 0;
  let turn = 0;
  const rows = [];
  const nextId = () => {
    const n = ++uuid;
    return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  };
  const stamp = (offsetMs) => new Date(Date.UTC(2026, 10, 1, 9, 0, 0) + offsetMs).toISOString();
  for (; turn < LARGE_TURNS; turn += 1) {
    const promptId = nextId();
    const assistantId = nextId();
    const resultId = nextId();
    const t0 = turn * 90_000;
    const prose = `第 ${turn + 1} 轮回答：这是用于导出吞吐与重复导出的固定长文本。`.repeat(14);
    const output = `tool result ${turn + 1}: ${'x'.repeat(180)}`;
    const prior = turn === 0 ? null : rows[rows.length - 1].uuid;
    rows.push({
      ...base,
      type: 'user',
      uuid: promptId,
      ...(prior ? { parentUuid: prior } : {}),
      timestamp: stamp(t0),
      permissionMode: 'default',
      message: { role: 'user', content: `第 ${turn + 1} 轮问题：检查导出缓存和 worker 延迟。` },
    });
    rows.push({
      ...base,
      type: 'assistant',
      uuid: assistantId,
      parentUuid: promptId,
      timestamp: stamp(t0 + 1000),
      message: {
        id: `msg_workload_${turn}`,
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [
          { type: 'text', text: prose },
          {
            type: 'tool_use',
            id: `toolu_workload_${turn}`,
            name: 'Read',
            input: { file_path: `/workload/file-${turn}.ts` },
          },
        ],
        usage: { input_tokens: 100, output_tokens: 80 },
      },
    });
    rows.push({
      ...base,
      type: 'user',
      uuid: resultId,
      parentUuid: assistantId,
      timestamp: stamp(t0 + 2000),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `toolu_workload_${turn}`, content: output }],
      },
    });
  }
  return { cwd, rows };
}

function processRssBytes(pid) {
  if (!pid) return null;
  try {
    if (process.platform === 'linux') {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
      if (match) return Number(match[1]) * 1024;
    }
    const raw = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    const kb = Number(raw);
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
  } catch {
    return null;
  }
}

function readPid(pidFile) {
  try {
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function walkFiles(dir, skip = new Set()) {
  const files = [];
  const visit = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (current === dir && skip.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) {
        try {
          files.push({ path: full, name: entry.name, size: statSync(full).size });
        } catch {
          /* raced with a sqlite sidecar */
        }
      }
    }
  };
  visit(dir);
  return files;
}

function diskMetrics(sandbox) {
  const excluded = new Set(['claude', 'codex', 'home', 'attachments', 'hermit-member', 'server.pid', 'token']);
  const files = walkFiles(sandbox, excluded);
  let stateBytes = 0;
  let readModelBytes = 0;
  let costsBytes = 0;
  const readModelFiles = [];
  for (const file of files) {
    stateBytes += file.size;
    if (file.name.startsWith('read-model')) {
      readModelBytes += file.size;
      readModelFiles.push(`${file.name}:${file.size}`);
    }
    if (file.path.includes(`${path.sep}costs${path.sep}`)) costsBytes += file.size;
  }
  return {
    stateBytes,
    readModelBytes,
    costsBytes,
    readModelFiles: readModelFiles.sort(),
    files: files.map((file) => `${path.relative(sandbox, file.path)}:${file.size}`).sort(),
  };
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) / 100 : value;
}

const exportQuery = new URLSearchParams({
  format: 'markdown',
  locale: 'zh-CN',
  themeFamily: 'graphite',
  theme: 'light',
  uiFontSize: '14',
  codeFontSize: '12',
});

async function timedJson(url, headers) {
  const start = performance.now();
  const response = await fetch(url, { headers });
  const text = await response.text();
  return { ms: performance.now() - start, status: response.status, text };
}

async function streamExport(baseUrl, headers, sessionId) {
  const url = `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/export/stream?${exportQuery}`;
  const start = performance.now();
  const response = await fetch(url, { headers });
  if (!response.ok) {
    await response.arrayBuffer().catch(() => undefined);
    return { ok: false, status: response.status, totalMs: performance.now() - start };
  }
  const reader = response.body.getReader();
  let bytes = 0;
  let chunks = 0;
  let firstByteMs = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (firstByteMs === null) firstByteMs = performance.now() - start;
    bytes += value.byteLength;
    chunks += 1;
  }
  return {
    ok: true,
    status: response.status,
    totalMs: performance.now() - start,
    firstByteMs: firstByteMs ?? 0,
    bytes,
    chunks,
  };
}

async function settleReadModel(sandbox, baseUrl, headers, timeoutMs = 30_000) {
  // The projection persists on an 8s debounce. Wait for the first write and a
  // full quiet window so disk/RSS samples see settled state, not mid-build.
  // Older server revisions have no diagnostics endpoint and persist through
  // the legacy JSON projection; fall back to a file-stability window there.
  async function waitForStableFile() {
    const deadline = Date.now() + 14_000;
    let previous = '';
    let stable = 0;
    let saw = false;
    while (Date.now() < deadline) {
      const files = walkFiles(sandbox, new Set(['claude', 'codex', 'home', 'attachments', 'hermit-member']));
      const signature = files
        .filter((file) => file.name.startsWith('read-model') && file.size > 0)
        .map((file) => `${path.relative(sandbox, file.path)}:${file.size}`)
        .sort()
        .join('|');
      if (signature) saw = true;
      if (signature && signature === previous) stable += 1;
      else stable = 0;
      previous = signature;
      if (stable >= 4) return true;
      await sleep(400);
    }
    return saw;
  }

  const deadline = Date.now() + timeoutMs;
  let lastWrites = -1;
  let stableSince = Date.now();
  let latest = null;
  let wrote = false;
  let noDiagnostics = false;
  while (Date.now() < deadline) {
    if (noDiagnostics) {
      return { settled: await waitForStableFile(), diagnostics: null };
    }
    try {
      const response = await fetch(`${baseUrl}/api/diagnostics/perf`, { headers });
      if (response.status === 404) {
        noDiagnostics = true;
        continue;
      }
      if (response.ok) {
        latest = await response.json();
        const writes = latest.disk?.readModelWrites;
        if (!latest.disk) {
          noDiagnostics = true;
          continue;
        }
        if (typeof writes === 'number' && writes > 0) {
          wrote = true;
          if (writes !== lastWrites) {
            lastWrites = writes;
            stableSince = Date.now();
          } else if (Date.now() - stableSince >= 8_600) {
            return { settled: true, diagnostics: latest };
          }
        }
      }
    } catch {
      /* transient */
    }
    await sleep(500);
  }
  return { settled: wrote, diagnostics: latest };
}

async function measureRss(pid, samples = 3) {
  const values = [];
  for (let i = 0; i < samples; i += 1) {
    const value = processRssBytes(pid);
    if (value !== null) values.push(value);
    if (i + 1 < samples) await sleep(60);
  }
  return { value: values.length ? Math.max(...values) : null, samples: values };
}

const budgetFile = path.resolve(repoRoot, argValue('budgets', 'tests/perf/perf-budgets.json'));
enforcePerfNodeVersion({ repoRoot, budgetsFile: budgetFile });

async function runTrial(options) {
  const { index, full, serverDir, sandboxEnv, synthetic, idleMs, preserve } = options;
  const errors = [];
  const values = {};
  const raw = [];
  const record = (name, value) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    values[name] = value;
  };
  let exportAvailable = false;
  let diagnostics = null;
  const sandbox = await startPerfSandbox('workload', {
    serverDir: serverDir ?? undefined,
    env: sandboxEnv,
    extraCorpus: ({ claudeDir }) => {
      const dir = path.join(claudeDir, 'projects', directoryNameFor(synthetic.cwd));
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${EXPORT_SESSION_ID}.jsonl`);
      writeFileSync(file, `${synthetic.rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    },
  });
  try {
    await sandbox.waitReady();
    const { baseUrl, headers, pidFile } = sandbox;
    const pid = readPid(pidFile);
    if (!pid) errors.push('server pid file missing');

    const list = await timedJson(`${baseUrl}/api/sessions?compact=1`, headers);
    if (list.status !== 200) errors.push(`sessions list ${list.status}`);
    record('workload.listMs', list.ms);

    // Ready worker prewarm settles shortly after listen.
    const prewarmDeadline = Date.now() + 3000;
    let prewarmDiagnostics = null;
    for (;;) {
      try {
        const diag = await timedJson(`${baseUrl}/api/diagnostics/perf`, headers);
        if (diag.status === 200) prewarmDiagnostics = JSON.parse(diag.text);
      } catch {
        /* fixed main stage may not expose the route yet */
      }
      const pool = prewarmDiagnostics?.interactiveWorkers;
      if (pool && (pool.workers > 0 || pool.workerSpawns > 0 || pool.configuredWorkers === 0)) break;
      if (Date.now() > prewarmDeadline) break;
      await sleep(100);
    }
    await sleep(300);

    const readyRss = await measureRss(pid);
    record('workload.readyRssBytes', readyRss.value);
    raw.push({
      trial: index,
      phase: 'ready',
      at: Date.now(),
      rssBytes: readyRss.value,
      diagnostics: prewarmDiagnostics?.interactiveWorkers ?? null,
    });

    // Detail: one cold request on the hot worker, then distinct sessions to
    // feel a second cold slot, then repeated hot detail latency.
    const distinct = [
      SESSION_IDS.short,
      SESSION_IDS.scroll,
      SESSION_IDS.long,
      SESSION_IDS.timeline,
      SESSION_IDS.noTool,
    ];
    const firstTimes = [];
    const distinctTimes = [];
    for (let i = 0; i < distinct.length; i += 1) {
      const result = await timedJson(`${baseUrl}/api/sessions/${distinct[i]}`, headers);
      if (result.status !== 200) errors.push(`detail ${distinct[i]} ${result.status}`);
      firstTimes.push(result.ms);
      if (i === 0) record('workload.detailFirstMs', result.ms);
      else distinctTimes.push(result.ms);
    }
    if (distinctTimes.length > 0) {
      record('workload.detailDistinctMedianMs', median(distinctTimes));
      record('workload.detailDistinctMaxMs', Math.max(...distinctTimes));
    }
    raw.push({ trial: index, phase: 'detail-first', at: Date.now(), timesMs: firstTimes.map(round) });
    const hotTimes = [];
    for (let i = 0; i < 5; i += 1) {
      const result = await timedJson(`${baseUrl}/api/sessions/${SESSION_IDS.short}`, headers);
      if (result.status !== 200) errors.push(`detail hot ${result.status}`);
      hotTimes.push(result.ms);
    }
    record('workload.detailHotMedianMs', median(hotTimes));
    record('workload.detailHotMaxMs', Math.max(...hotTimes));
    raw.push({ trial: index, phase: 'detail-hot', at: Date.now(), timesMs: hotTimes.map(round) });

    // Export: prepare + stream twice on the large synthetic transcript to
    // cover first-byte, full throughput and rendered-body cache reuse.
    const prepareUrl = `${baseUrl}/api/sessions/${encodeURIComponent(EXPORT_SESSION_ID)}/export/prepare?${exportQuery}`;
    const prepare1 = await timedJson(prepareUrl, headers);
    if (prepare1.status === 200) {
      exportAvailable = true;
      record('workload.exportPrepareMs', prepare1.ms);
      const stream1 = await streamExport(baseUrl, headers, EXPORT_SESSION_ID);
      if (stream1.ok) {
        record('workload.exportFirstByteMs', stream1.firstByteMs);
        record('workload.exportTotalMs', stream1.totalMs);
        record('workload.exportMBps', stream1.bytes / Math.max(1, stream1.totalMs) / 1000);
        record('workload.exportBytes', stream1.bytes);
        record('workload.exportChunks', stream1.chunks);
      } else errors.push(`export stream ${stream1.status}`);
      const prepare2Start = performance.now();
      const prepare2 = await timedJson(prepareUrl, headers);
      if (prepare2.status === 200) record('workload.exportRepeatPrepareMs', prepare2.ms);
      else
        errors.push(
          `export repeat prepare ${prepare2.status} (waited ${Math.round(performance.now() - prepare2Start)}ms)`,
        );
      const stream2 = await streamExport(baseUrl, headers, EXPORT_SESSION_ID);
      if (stream2.ok) {
        record('workload.exportRepeatFirstByteMs', stream2.firstByteMs);
        record('workload.exportRepeatMs', stream2.totalMs);
        record('workload.exportRepeatMBps', stream2.bytes / Math.max(1, stream2.totalMs) / 1000);
        record('workload.exportRepeatBytes', stream2.bytes);
      } else errors.push(`export repeat stream ${stream2.status}`);
      raw.push({ trial: index, phase: 'export', at: Date.now(), first: stream1, repeat: stream2 });
    } else if (prepare1.status === 404) {
      // This server revision predates the export route (main at the frozen
      // baseline). Record the gap; export relative budgets fail closed on a
      // candidate that no longer produces these metrics.
      raw.push({ trial: index, phase: 'export-unavailable', at: Date.now(), status: prepare1.status });
    } else {
      errors.push(`export prepare ${prepare1.status}`);
    }

    const loadRss = await measureRss(pid);
    record('workload.loadRssBytes', loadRss.value);
    raw.push({ trial: index, phase: 'load', at: Date.now(), rssBytes: loadRss.value });

    let pool = null;
    if (full) {
      const settleStart = Date.now();
      const settled = await settleReadModel(sandbox.sandbox, baseUrl, headers);
      if (!settled.settled) errors.push('read-model did not persist on its debounce');
      diagnostics = settled.diagnostics ?? diagnostics;
      const settledAt = Date.now() - settleStart;
      if (settledAt < idleMs) await sleep(idleMs - settledAt);
      const idleRss = await measureRss(pid);
      record('workload.idleRssBytes', idleRss.value);
      raw.push({ trial: index, phase: 'idle', at: Date.now(), rssBytes: idleRss.value, settledMs: settledAt });
      try {
        const idleDiag = await timedJson(`${baseUrl}/api/diagnostics/perf`, headers);
        if (idleDiag.status === 200) diagnostics = JSON.parse(idleDiag.text);
      } catch {
        /* keep settled diagnostics */
      }
      const disk = diskMetrics(sandbox.sandbox);
      record('workload.stateBytes', disk.stateBytes);
      record('workload.readModelBytes', disk.readModelBytes);
      record('workload.costsBytes', disk.costsBytes);
      raw.push({ trial: index, phase: 'disk', at: Date.now(), disk });
      pool = diagnostics?.interactiveWorkers ?? null;
    } else {
      try {
        const diag = await timedJson(`${baseUrl}/api/diagnostics/perf`, headers);
        if (diag.status === 200) diagnostics = JSON.parse(diag.text);
      } catch {
        /* optional diagnostics */
      }
      pool = diagnostics?.interactiveWorkers ?? null;
    }
    if (pool) {
      const optional = [
        ['workload.workerSpawns', pool.workerSpawns],
        ['workload.workerSpawnMsMax', pool.workerSpawnMsMax],
        ['workload.workerColdRequests', pool.workerColdRequests],
        ['workload.workerHotRequests', pool.workerHotRequests],
        ['workload.workerRequestWaitMsMax', pool.workerRequestWaitMsMax],
        ['workload.workerTimeouts', pool.workerTimeouts],
        ['workload.workerRestarts', pool.workerRestarts],
      ];
      for (const [name, value] of optional) record(name, value);
      raw.push({ trial: index, phase: 'pool-helpers', at: Date.now(), pool });
    }
  } catch (error) {
    errors.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
  } finally {
    await sandbox.stop({ preserve: preserve && full });
  }
  return { index, full, exportAvailable, values, errors, raw, diagnostics };
}

async function main() {
  const startedAt = Date.now();
  const idleMs = Number(argValue('idle-ms', '3500'));
  const serverDirArg = argValue('server-dir');
  const serverDir = serverDirArg ? path.resolve(repoRoot, serverDirArg) : null;
  const outFile = path.resolve(repoRoot, argValue('out', 'tmp/perf-workload.json'));
  const trialsArg = Number(argValue('trials', String(WORKLOAD_TRIALS)));
  const trialsCount =
    Number.isFinite(trialsArg) && trialsArg > 0 ? Math.min(11, Math.max(1, Math.round(trialsArg))) : WORKLOAD_TRIALS;
  const label = argValue('label', serverDir ? 'main' : 'candidate');
  const serverCommit = argValue('server-commit', null);
  const synthetic = largeTranscript(repoRoot);
  const retireMs = Math.max(500, idleMs - 1200);
  const idleReclaimMs = Math.max(200, Math.min(retireMs, retireMs - 500));
  const sandboxEnv = {
    HERMIT_INTERACTIVE_IDLE_MS: String(idleReclaimMs),
    HERMIT_INTERACTIVE_RETIRE_MS: String(retireMs),
  };

  const results = [];
  for (let index = 0; index < trialsCount; index += 1) {
    // Every trial runs the settle/idle/disk phase so idle RSS and disk are
    // sampled across trials rather than once on the last trial.
    const full = true;
    const result = await runTrial({
      index,
      full,
      serverDir,
      sandboxEnv,
      synthetic,
      idleMs,
      preserve: flag('preserve'),
    });
    const diag = result.diagnostics?.interactiveWorkers;
    console.error(
      `perf-workload: trial ${index + 1}/${trialsCount}${full ? ' (full)' : ''} done in ${
        Date.now() - startedAt
      }ms${diag ? ` workers=${diag.workers ?? diag.configuredWorkers ?? '?'}` : ''}`,
    );
    results.push(result);
  }

  const errors = [];
  for (const result of results) {
    for (const error of result.errors) errors.push(`trial ${result.index + 1}: ${error}`);
  }
  const exportFlags = new Set(results.map((result) => result.exportAvailable));
  if (exportFlags.size > 1) errors.push('export availability differed between trials');
  const exportAvailable = results[0]?.exportAvailable ?? false;
  const aggregated = aggregateTrialMetrics(results.map((result) => result.values));
  const metrics = {};
  for (const [name, value] of Object.entries(aggregated)) metrics[name] = round(value);

  const raw = [];
  for (const result of results) raw.push(...result.raw);
  const fullResult = results.find((result) => result.full) ?? null;
  const diagnostics = fullResult?.diagnostics ?? null;

  const required = [
    'workload.listMs',
    'workload.readyRssBytes',
    'workload.detailFirstMs',
    'workload.detailDistinctMedianMs',
    'workload.detailDistinctMaxMs',
    'workload.detailHotMedianMs',
    'workload.loadRssBytes',
    'workload.idleRssBytes',
    'workload.stateBytes',
    'workload.readModelBytes',
  ];
  if (exportAvailable) {
    required.push(
      'workload.exportPrepareMs',
      'workload.exportFirstByteMs',
      'workload.exportTotalMs',
      'workload.exportRepeatMs',
    );
  }
  const missing = required.filter((name) => typeof metrics[name] !== 'number');
  if (missing.length > 0) errors.push(`missing required metrics: ${missing.join(', ')}`);

  const summary = {};
  const summaryInput = new Map();
  for (const result of results) {
    for (const [name, value] of Object.entries(result.values)) {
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
  const serverDirty = serverDir ? flag('server-dirty') : git.dirty;
  const provenance = serverDir
    ? { commit: serverCommit ?? null, dirty: serverDirty }
    : { commit: git.commit, dirty: git.dirty };
  const report = {
    kind: 'workload',
    createdAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    git,
    provenance,
    protocol: {
      trials: trialsCount,
      aggregation: 'timing=min, rss/disk=median, throughput=max, anomalies=max',
      fullTrial: results.filter((result) => result.full).length,
    },
    server: {
      label,
      dir: serverDir ? path.relative(repoRoot, serverDir) || '.' : 'server',
      commit: serverCommit ?? (serverDir ? null : git.commit),
      dirty: Boolean(serverDirty),
      runtimeCommit: git.commit,
    },
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: (await import('node:os')).cpus().length,
      totalMemBytes: (await import('node:os')).totalmem(),
    },
    ok: errors.length === 0 && missing.length === 0,
    exportAvailable,
    metrics,
    summary,
    trials: results.map((result) => ({
      index: result.index,
      full: result.full,
      exportAvailable: result.exportAvailable,
      metrics: Object.fromEntries(Object.entries(result.values).map(([name, value]) => [name, round(value)])),
      errors: result.errors,
    })),
    errors,
    diagnostics: diagnostics
      ? {
          interactiveWorkers: diagnostics.interactiveWorkers,
          readModelStore: diagnostics.readModelStore ?? null,
          readModel: diagnostics.readModel ?? null,
          disk: diagnostics.disk ?? null,
          memory: diagnostics.process?.memory ?? null,
          maxRssBytes: diagnostics.process?.maxRssBytes ?? null,
        }
      : null,
    raw,
  };
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify(
      {
        ok: report.ok,
        out: path.relative(repoRoot, outFile),
        durationMs: report.durationMs,
        trials: trialsCount,
        server: report.server,
        metrics,
        errors,
      },
      null,
      2,
    ),
  );

  if (flag('check')) {
    const mode = argValue('mode', 'ci');
    let budgets;
    try {
      budgets = JSON.parse(readFileSync(budgetFile, 'utf8'));
    } catch (error) {
      console.error(
        `perf-workload: cannot read budgets ${budgetFile}: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(1);
    }
    const failures = [];
    for (const kind of ['workload', 'export']) {
      const baselineCheck = validateWorkloadBaseline(budgets, repoRoot, kind);
      if (!baselineCheck.pass) failures.push(...baselineCheck.failures.map((item) => `baseline ${kind}: ${item}`));
    }
    const provenanceCheck = validateWorkloadProvenance(report, budgets, { allowDirty: flag('allow-dirty') });
    if (!provenanceCheck.pass) failures.push(...provenanceCheck.failures);
    for (const kind of ['workload', 'export']) {
      const result = checkPerfBudgets(kind, report, budgets, mode);
      for (const failure of result.failures) {
        const suffix = failure.kind === 'missing' ? ' (fail-closed: required metric absent)' : '';
        failures.push(
          `${kind} ${failure.kind} ${failure.metric}: actual=${failure.actual} allowed=${failure.allowed}${suffix}`,
        );
      }
    }
    for (const failure of failures) console.error(`FAIL ${failure}`);
    if (failures.length > 0) process.exit(1);
    console.log(`perf-workload: ${mode} budgets passed (workload + export)`);
  } else if (!report.ok) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
