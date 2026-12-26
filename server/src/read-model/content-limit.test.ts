import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * A transcript that exceeds the worker's memory limit is abandoned on its own
 * bytes: the pool stays enabled, the file is not retried by reconcile, and a
 * normal transcript in the same pass still indexes and gets search text.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-read-model-limit-'));
const projectPath = path.join(root, 'project');
const projectsDir = path.join(root, 'claude', 'projects', '-tmp-limit');
const configFile = path.join(root, 'config.json');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
// 24MB keeps headroom for the worker's module compilation under parallel test
// load; the 15MB single-line transcript still exceeds the limit.
process.env.HERMIT_PARSE_WORKER_OLD_GEN_MB = '24';
fs.mkdirSync(projectsDir, { recursive: true });
fs.mkdirSync(projectPath, { recursive: true });
fs.mkdirSync(path.join(root, 'state'), { recursive: true });
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projectPath, name: 'Limit', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

const {
  __abandonedForTests,
  __reconcileForTests,
  __resetReadModelForTests,
  readModelStatus,
  shutdownReadModel,
  startReadModel,
  notifySessionsChanged,
} = await import('./index.js');
await import('../claude/backend.js');
const { getSnapshot } = await import('./model.js');
const { poolDisabled, poolStats } = await import('../costs/worker-pool.js');

test.after(async () => {
  await shutdownReadModel();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeTranscript(id: string, text: string): string {
  const file = path.join(projectsDir, `${id}.jsonl`);
  const rows = [
    {
      type: 'user',
      sessionId: id,
      cwd: projectPath,
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: text },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: projectPath,
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-10-31T10:00:01.000Z',
      message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }] },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('an oversized file is abandoned without disabling the pool', async () => {
  await shutdownReadModel();
  __resetReadModelForTests();
  writeTranscript('too-big', 'x'.repeat(15 * 1024 * 1024));
  writeTranscript('normal', 'normal searchable words');
  startReadModel({ notifySessionsChanged: () => {} });

  await waitFor(() => {
    const status = readModelStatus();
    return status.ready && !status.building && !status.textBuilding;
  });
  await waitFor(() => Boolean(getSnapshot().sessions.get('normal')?.units));

  assert.equal(getSnapshot().sessions.has('too-big'), false);
  const normal = getSnapshot().sessions.get('normal');
  assert.ok(normal);
  assert.equal(normal.parserVersion, 2);
  assert.ok(normal.units?.some((unit) => unit.text.includes('normal searchable words')));
  assert.equal(readModelStatus().degraded, true);
  assert.equal(poolDisabled(), false);
  assert.equal(poolStats().index.contentLimitFailures, 1);

  await __reconcileForTests();
  await waitFor(() => readModelStatus().pending === 0);
  assert.equal(poolStats().index.contentLimitFailures, 1);
  assert.equal(poolDisabled(), false);
});

test('an existing session that grows past the limit is not retried by reconcile', async () => {
  await shutdownReadModel();
  __resetReadModelForTests();
  fs.rmSync(projectsDir, { recursive: true, force: true });
  fs.rmSync(path.join(root, 'state'), { recursive: true, force: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });

  const file = writeTranscript('grow', 'small searchable words');
  startReadModel({ notifySessionsChanged: () => {} });
  await waitFor(() => {
    const status = readModelStatus();
    return status.ready && !status.building && !status.textBuilding;
  });
  await waitFor(() => Boolean(getSnapshot().sessions.get('grow')?.units));
  const stableKey = getSnapshot().sessions.get('grow')?.key;
  assert.ok(stableKey);

  writeTranscript('grow', 'x'.repeat(15 * 1024 * 1024));
  const stat = fs.statSync(file);
  const limitedKey = `${stat.mtimeMs}:${stat.size}`;
  const failuresBefore = poolStats().index.contentLimitFailures;
  notifySessionsChanged(['grow'], { reparse: true });
  await waitFor(() => poolStats().index.contentLimitFailures > failuresBefore);
  // The content-limit catch captures metadata asynchronously before recording
  // the abandoned key, while the failed job already left pending.
  await waitFor(() => __abandonedForTests('grow') !== undefined);
  await waitFor(() => readModelStatus().pending === 0);
  assert.equal(__abandonedForTests('grow'), limitedKey);

  for (let round = 0; round < 2; round += 1) {
    await __reconcileForTests();
    // Give a queued dirty flush time to parse again if reconcile requeued it.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(poolStats().index.contentLimitFailures, failuresBefore + 1);
    assert.equal(__abandonedForTests('grow'), limitedKey);
    assert.equal(getSnapshot().sessions.get('grow')?.key, stableKey);
  }

  // New bytes clear the abandoned key and are indexed normally.
  writeTranscript('grow', 'recovered searchable words');
  await __reconcileForTests();
  await waitFor(
    () =>
      getSnapshot()
        .sessions.get('grow')
        ?.units?.some((unit) => unit.text.includes('recovered')) ?? false,
  );
  assert.equal(__abandonedForTests('grow'), undefined);
  assert.equal(poolDisabled(), false);
});
