import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Failure/degradation branches of the new structured logs must reach the real
 * file sink with minimal fields. A child process runs with the real logger
 * because node --test disables the root logger sink in-process.
 */
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-event-logging-'));
const stateDir = path.join(root, 'state');
const configFile = path.join(root, 'config.json');
const projectPath = path.join(root, 'proj');
const brokenJobsDir = path.join(root, 'jobs-is-a-file');
const rolloutFile = path.join(root, 'codex', 'sessions', '2026', '01', 'rollout.jsonl');
const threadId = 'abcdef01-2345-4789-8abc-def012345678';
const missingRolloutId = 'missing-rollout-for-dedupe';
const alternatingProbeId = 'missing-alternating-probe';
const sentinel = 'WORKER_ERROR_SECRET_DO_NOT_LOG';
for (const dir of [stateDir, projectPath, path.dirname(rolloutFile), path.join(root, 'home')]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(brokenJobsDir, 'not a directory');
fs.writeFileSync(rolloutFile, '{"type":"session_meta"}\n');
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projectPath, name: 'Log', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

const url = (relative: string) => pathToFileURL(path.join(serverDir, 'src', relative)).href;
const script = path.join(root, 'child.mjs');
fs.writeFileSync(
  script,
  `
const jobs = await import(process.env.JOBS_URL);
const control = await import(process.env.CONTROL_URL);
const index = await import(process.env.SESSION_INDEX_URL);
const model = await import(process.env.MODEL_URL);
const readModel = await import(process.env.READ_MODEL_URL);
const pool = await import(process.env.POOL_URL);
const logging = await import(process.env.LOGGING_URL);

await jobs.refreshBackgroundJobsAsync(process.env.BROKEN_JOBS_DIR, 'poll');
jobs.refreshBackgroundJobs(process.env.THREAD_ID, process.env.BROKEN_JOBS_DIR);
await jobs.readBackgroundJobsForSessionAsync(process.env.THREAD_ID, process.env.BROKEN_JOBS_DIR);
jobs.refreshBackgroundJobs(process.env.THREAD_ID, process.env.BROKEN_JOBS_DIR);

control.clearCodexRolloutStateCacheForTests();
index.__seedSessionIndexForTests([
  { backend: 'codex', id: process.env.THREAD_ID, file: process.env.ROLLOUT_FILE },
]);
const failingReader = async () => {
  throw Object.assign(new Error(process.env.SENTINEL), { code: 'EIO' });
};
await control.readCodexRolloutStateAsync(process.env.THREAD_ID, { reader: failingReader });
await control.readCodexRolloutStateAsync(process.env.THREAD_ID, { reader: failingReader });
await control.readCodexRolloutStateAsync(process.env.MISSING_ROLLOUT_ID);
await control.readCodexRolloutStateAsync(process.env.MISSING_ROLLOUT_ID);

model.__setLayoutBuildHookForTests(() => {
  throw Object.assign(new Error('layout failed'), { code: 'EIO' });
});
await model.ensureLayoutReady();
model.__setLayoutBuildHookForTests(null);

readModel.__resetReadModelForTests();
await pool.shutdownScanPool();
index.__setCodexProbeExecutorForTests(async () => null);
for (let i = 0; i < 6; i += 1) {
  await index.requestSessionProbe(
    process.env.ALTERNATING_PROBE_ID,
    i % 2 === 0 ? 'claude-code' : 'codex',
    { reason: 'detail', throttle: true },
  );
}
await readModel.__reconcileForTests();
readModel.startReadModel({ notifySessionsChanged: () => {} });
await readModel.whenReadModelInitialPassDone();
await readModel.shutdownReadModel();

await logging.flushLogs();
process.exit(0);
`,
);

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('failure and degradation log events reach the file sink with minimal fields', () => {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: path.join(root, 'home'),
    HERMIT_STATE_DIR: stateDir,
    HERMIT_DATA_DIR: path.join(root, 'data'),
    HERMIT_CONFIG_FILE: configFile,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CODEX_HOME: path.join(root, 'codex'),
    HERMIT_LOG_LEVEL: 'info',
    BROKEN_JOBS_DIR: brokenJobsDir,
    ROLLOUT_FILE: rolloutFile,
    THREAD_ID: threadId,
    MISSING_ROLLOUT_ID: missingRolloutId,
    ALTERNATING_PROBE_ID: alternatingProbeId,
    SENTINEL: sentinel,
    JOBS_URL: url('claude/background-jobs.ts'),
    CONTROL_URL: url('codex/control.ts'),
    SESSION_INDEX_URL: url('read-model/session-index.ts'),
    MODEL_URL: url('read-model/model.ts'),
    READ_MODEL_URL: url('read-model/index.ts'),
    POOL_URL: url('costs/worker-pool.ts'),
    LOGGING_URL: url('logging/index.ts'),
  };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--import', 'tsx', script], {
    cwd: serverDir,
    encoding: 'utf8',
    timeout: 30_000,
    env,
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);

  const raw = fs.readFileSync(path.join(stateDir, 'logs', 'server.jsonl'), 'utf8');
  assert.equal(raw.includes(sentinel), false, 'worker error text never reaches the server log');
  const lines = raw
    .split('\n')
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          level: string;
          msg: string;
          bindings?: Record<string, unknown>;
          data?: Record<string, unknown>;
        },
    );
  const find = (msg: string) => lines.find((line) => line.msg === msg);

  const degraded = find('jobs_snapshot_degraded');
  assert.ok(degraded, 'jobs_snapshot_degraded is logged');
  assert.equal(degraded.level, 'warn');
  assert.equal(degraded.data?.state, 'unavailable');
  assert.equal(degraded.data?.source, 'poll');
  assert.equal(degraded.data?.reason, 'ENOTDIR');

  const rollout = find('codex_rollout_state');
  assert.ok(rollout, 'codex_rollout_state is logged');
  assert.equal(rollout.level, 'warn');
  assert.equal(rollout.bindings?.sessionId, threadId);
  assert.equal(rollout.data?.result, 'failed');
  assert.equal(rollout.data?.reason, 'EIO');
  assert.equal(typeof rollout.data?.durationMs, 'number');
  const rolloutFor = (id: string) =>
    lines.filter((line) => line.msg === 'codex_rollout_state' && line.bindings?.sessionId === id);
  assert.equal(rolloutFor(threadId).length, 1, 'repeated identical rollout failures are deduplicated');
  assert.equal(rolloutFor(missingRolloutId).length, 1, 'repeated identical missing rollouts are deduplicated');

  const targetedDegraded = lines.filter(
    (line) => line.msg === 'jobs_snapshot_degraded' && line.data?.source === 'targeted',
  );
  assert.equal(targetedDegraded.length, 1, 'repeated targeted jobs read failures are throttled');
  assert.equal(targetedDegraded[0]?.data?.reason, 'ENOTDIR');
  assert.equal(targetedDegraded[0]?.data?.state, 'unavailable');

  const alternatingProbes = lines.filter(
    (line) => line.msg === 'session_probe' && line.bindings?.sessionId === alternatingProbeId,
  );
  assert.equal(alternatingProbes.length, 2, 'alternating backend misses throttle independently and log once each');
  assert.deepEqual(alternatingProbes.map((line) => line.data?.backend).sort(), ['claude-code', 'codex']);

  const layout = find('layout_rebuild_failed');
  assert.ok(layout, 'layout_rebuild_failed is logged');
  assert.equal(layout.level, 'warn');
  assert.equal(layout.data?.phase, 'build');
  assert.equal(layout.data?.scope, '*');
  assert.equal(layout.data?.result, 'failed');
  assert.equal(layout.data?.reason, 'EIO');
  assert.equal(typeof layout.data?.durationMs, 'number');

  const reconcile = find('reconcile_failed');
  assert.ok(reconcile, 'reconcile_failed is logged');
  assert.equal(reconcile.level, 'warn');
  assert.equal(reconcile.data?.phase, 'scan');
  assert.equal(reconcile.data?.scope, 'transcripts');
  assert.equal(reconcile.data?.result, 'failed');
  assert.equal(typeof reconcile.data?.reason, 'string');
  assert.equal(typeof reconcile.data?.durationMs, 'number');

  const loadFailure = find('read_model_load_failed');
  assert.ok(loadFailure, 'read_model_load_failed is logged when startup scan rejects');
  assert.equal(loadFailure.level, 'warn');
  assert.equal(loadFailure.data?.phase, 'pass1');
  assert.equal(loadFailure.data?.scope, 'transcripts');
  assert.equal(loadFailure.data?.result, 'failed');
  assert.equal(typeof loadFailure.data?.reason, 'string');
  assert.equal(typeof loadFailure.data?.durationMs, 'number');

  // Paths and contents stay out of the structured lines.
  for (const line of [degraded, rollout, layout, reconcile, loadFailure, ...targetedDegraded, ...alternatingProbes]) {
    const serialized = JSON.stringify(line);
    assert.equal(serialized.includes(projectPath), false);
    assert.equal(serialized.includes(root), false);
    assert.equal(serialized.includes(sentinel), false);
  }
});
