import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Codex thread names live outside the rollout in `session_index.jsonl`. Hot
 * reads only consult the in-memory snapshot; the async refresh owns disk I/O
 * and reports changed ids to an injected listener.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-names-'));
const previousHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = root;
const index = path.join(root, 'session_index.jsonl');

const {
  __codexNamesRefreshCountForTests,
  __resetCodexNamesForTests,
  __setCodexNamesRefreshIntervalForTests,
  codexIndexPath,
  codexNamesSnapshot,
  codexThreadName,
  codexThreadNameWithKey,
  codexTitleMemoryFor,
  refreshCodexNames,
  scheduleCodexNamesRefresh,
  setCodexNamesChangeListener,
} = await import('./names.js');

function writeRows(rows: Array<{ id: string; thread_name: string }>): void {
  fs.writeFileSync(index, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function appendRow(row: { id: string; thread_name: string }): void {
  fs.appendFileSync(index, `${JSON.stringify(row)}\n`);
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test.beforeEach(() => {
  __resetCodexNamesForTests();
  __setCodexNamesRefreshIntervalForTests(null);
  fs.rmSync(index, { recursive: true, force: true });
});

test.after(() => {
  __resetCodexNamesForTests();
  if (previousHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousHome;
  fs.rmSync(root, { recursive: true, force: true });
});

test('a missing index initializes an empty snapshot and hot reads stay memory-only', async () => {
  assert.equal(codexIndexPath(), index);
  const missing = await refreshCodexNames({ force: true });
  assert.deepEqual(missing.snapshot, { initialized: true, key: null, names: new Map() });
  assert.deepEqual(missing.changedIds, []);
  assert.equal(codexThreadName('missing-id'), null);
  assert.equal(codexThreadNameWithKey('missing-id'), null);

  writeRows([{ id: 'thread-a', thread_name: '旧名称' }]);
  const first = await refreshCodexNames({ force: true });
  assert.equal(first.snapshot.initialized, true);
  assert.deepEqual(first.snapshot.key, {
    mtimeMs: fs.statSync(index).mtimeMs,
    size: fs.statSync(index).size,
  });
  assert.equal(typeof first.snapshot.key?.mtimeMs, 'number');
  assert.equal(typeof first.snapshot.key?.size, 'number');
  assert.equal(codexThreadName('thread-a'), '旧名称');
  assert.deepEqual(codexThreadNameWithKey('thread-a'), {
    name: '旧名称',
    indexKey: first.snapshot.key,
  });

  // Disk changes are invisible until an explicit refresh; the hot read is
  // throttled and does not schedule another stat right away.
  writeRows([{ id: 'thread-a', thread_name: '磁盘上的新名称' }]);
  const countBefore = __codexNamesRefreshCountForTests();
  assert.equal(codexThreadName('thread-a'), '旧名称');
  assert.equal(__codexNamesRefreshCountForTests(), countBefore);

  const refreshed = await refreshCodexNames({ force: true });
  assert.equal(refreshed.snapshot.names.get('thread-a'), '磁盘上的新名称');
  assert.equal(codexThreadName('thread-a'), '磁盘上的新名称');
});

test('refresh reports added, changed and removed names through the listener', async () => {
  const notifications: string[][] = [];
  setCodexNamesChangeListener((ids) => notifications.push(ids));

  writeRows([
    { id: 'a', thread_name: '甲' },
    { id: 'b', thread_name: '乙' },
  ]);
  const added = await refreshCodexNames({ force: true });
  assert.deepEqual(added.changedIds, ['a', 'b']);
  assert.deepEqual(notifications, [['a', 'b']]);

  const unchanged = await refreshCodexNames({ force: true });
  assert.deepEqual(unchanged.changedIds, []);
  assert.equal(notifications.length, 1, 'an unchanged refresh does not notify');

  writeRows([{ id: 'a', thread_name: '甲改' }]);
  const changed = await refreshCodexNames({ force: true });
  assert.deepEqual(changed.changedIds, ['a', 'b']);
  assert.deepEqual(notifications.at(-1), ['a', 'b']);
});

test('a listener failure does not reject the completed refresh', async () => {
  setCodexNamesChangeListener(() => {
    throw new Error('broadcast failed');
  });
  writeRows([{ id: 'a', thread_name: '甲' }]);
  const result = await refreshCodexNames({ force: true });
  assert.deepEqual(result.changedIds, ['a']);
  assert.equal(result.snapshot.names.get('a'), '甲');
});

test('non-forced refresh is single-flight and forced refresh always reads again', async () => {
  writeRows([{ id: 'a', thread_name: '第一次' }]);
  const first = refreshCodexNames();
  const joined = refreshCodexNames();
  const [firstResult, joinedResult] = await Promise.all([first, joined]);
  assert.equal(__codexNamesRefreshCountForTests(), 1, 'the concurrent read shares one refresh');
  assert.equal(firstResult.snapshot.names.get('a'), '第一次');
  assert.equal(joinedResult.snapshot.names.get('a'), '第一次');

  __resetCodexNamesForTests();
  writeRows([{ id: 'a', thread_name: '旧值' }]);
  const inFlight = refreshCodexNames();
  const forced = refreshCodexNames({ force: true });
  appendRow({ id: 'a', thread_name: '新值' });
  const [oldResult, forcedResult] = await Promise.all([inFlight, forced]);
  assert.equal(__codexNamesRefreshCountForTests(), 2, 'force waits and performs its own read');
  assert.ok(oldResult.snapshot.initialized);
  assert.equal(forcedResult.snapshot.names.get('a'), '新值');
});

test('a failed refresh clears the in-flight slot, still throttles, and recovers', async () => {
  __resetCodexNamesForTests();
  fs.mkdirSync(index, { recursive: true });
  await assert.rejects(refreshCodexNames({ force: true }));
  const afterFailure = __codexNamesRefreshCountForTests();
  assert.equal(afterFailure, 1);

  // The failure stamped the throttle, so an immediate scheduled read waits.
  scheduleCodexNamesRefresh();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(__codexNamesRefreshCountForTests(), afterFailure);

  fs.rmSync(index, { recursive: true, force: true });
  writeRows([{ id: 'a', thread_name: '恢复了' }]);
  const recovered = await refreshCodexNames();
  assert.equal(recovered.snapshot.names.get('a'), '恢复了');
  assert.equal(__codexNamesRefreshCountForTests(), afterFailure + 1);
});

test('scheduled refresh is throttled, listener-backed, and recovers after an interval', async () => {
  const notifications: string[][] = [];
  setCodexNamesChangeListener((ids) => notifications.push(ids));
  __setCodexNamesRefreshIntervalForTests(25);
  writeRows([{ id: 'a', thread_name: '第一版' }]);

  scheduleCodexNamesRefresh();
  await waitFor(() => codexNamesSnapshot().names.get('a') === '第一版');
  assert.deepEqual(notifications, [['a']]);
  assert.equal(__codexNamesRefreshCountForTests(), 1);

  appendRow({ id: 'a', thread_name: '第二版' });
  scheduleCodexNamesRefresh();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(__codexNamesRefreshCountForTests(), 1, 'within the interval nothing is scheduled');

  await new Promise((resolve) => setTimeout(resolve, 30));
  scheduleCodexNamesRefresh();
  await waitFor(() => codexNamesSnapshot().names.get('a') === '第二版');
  assert.equal(__codexNamesRefreshCountForTests(), 2);
  assert.equal(notifications.length, 2);
});

test('memory accessors schedule a refresh when the snapshot is missing and never disk-read synchronously', async () => {
  writeRows([{ id: 'a', thread_name: '异步名称' }]);
  const before = codexTitleMemoryFor('a');
  assert.equal(before.initialized, false);
  assert.equal(before.name, null);
  await waitFor(() => codexNamesSnapshot().initialized);
  const after = codexTitleMemoryFor('a');
  assert.equal(after.initialized, true);
  assert.equal(after.name, '异步名称');
  assert.ok(after.indexKey);
});

test('the names module has no synchronous fs or read-model import cycle', () => {
  const source = fs.readFileSync(new URL('./names.ts', import.meta.url), 'utf8');
  assert.equal(/\b(?:statSync|readFileSync|existsSync)\b/.test(source), false);
  assert.equal(source.includes('read-model/index'), false);
  const displaySource = fs.readFileSync(new URL('./display-title.ts', import.meta.url), 'utf8');
  assert.equal(/\b(?:statSync|readFileSync|existsSync)\b/.test(displaySource), false);
  assert.equal(displaySource.includes('read-model/index'), false);
});
