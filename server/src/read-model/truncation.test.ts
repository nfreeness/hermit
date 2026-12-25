import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Bounded search text across the projection: the shared budget applies while
 * indexing and loading, truncation metadata survives a restart, status reports
 * degraded, search labels the truncated session, and hiding the project drops
 * the text and its truncation flags together.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-read-model-trunc-'));
const projectsDir = path.join(root, 'claude', 'projects');
const projectPath = path.join(root, 'proj-a');
const configFile = path.join(root, 'config.json');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
fs.mkdirSync(projectsDir, { recursive: true });
fs.mkdirSync(projectPath, { recursive: true });
fs.mkdirSync(path.join(root, 'state'), { recursive: true });

const {
  __resetReadModelForTests,
  __setProjectionUnitBudgetForTests,
  notifySessionsChanged,
  readModelStatus,
  shutdownReadModel,
  startReadModel,
} = await import('./index.js');
await import('../claude/backend.js');
const { getSnapshot } = await import('./model.js');
const { reloadConfigFromDisk } = await import('../config.js');
const { READ_MODEL_DB_FILE, loadStoredReadModelSync } = await import('./store.js');
const removeStoreFiles = () => {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${READ_MODEL_DB_FILE}${suffix}`, { force: true });
};
const { searchSessions } = await import('../search/session-index.js');

test.after(async () => {
  await shutdownReadModel();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeConfig(hidden: string[] = []): void {
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      projects: [{ path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
      projectVisibility: 'manual',
      hiddenProjects: hidden,
    }),
  );
  reloadConfigFromDisk();
}

function transcript(id: string, texts: string[]): string {
  const dir = path.join(projectsDir, '-tmp-a');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const rows = texts.map((text, index) => ({
    type: 'user',
    sessionId: id,
    cwd: projectPath,
    uuid: `u${index + 1}`,
    ...(index > 0 ? { parentUuid: `u${index}` } : {}),
    timestamp: `2026-10-31T10:00:${String(index).padStart(2, '0')}.000Z`,
    promptId: `p${index + 1}`,
    message: { role: 'user', content: text },
  }));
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

async function waitReady(): Promise<void> {
  await waitFor(() => {
    const status = readModelStatus();
    return status.ready && !status.building && !status.textBuilding && status.pending === 0;
  });
}

async function freshCorpus(): Promise<void> {
  await shutdownReadModel();
  __resetReadModelForTests();
  removeStoreFiles();
  fs.rmSync(projectsDir, { recursive: true, force: true });
  fs.mkdirSync(projectsDir, { recursive: true });
}

test('truncation survives a restart, degrades status, labels search, and clears when hidden', async () => {
  await freshCorpus();
  writeConfig();
  transcript('trunc-1', ['headword first unit', 'middleword second unit', 'third unit', 'tailword fourth unit']);
  __setProjectionUnitBudgetForTests({ chars: 1000, units: 3 });
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => Boolean(getSnapshot().sessions.get('trunc-1')?.units));

  const session = getSnapshot().sessions.get('trunc-1');
  assert.ok(session?.units);
  assert.equal(session.unitsTruncated, true);
  assert.equal(session.unitsDropped, 1);
  assert.deepEqual(
    session.units.map((unit) => unit.itemId),
    ['u1', 'u3', 'u4'],
  );
  assert.equal(readModelStatus().degraded, true);

  const head = searchSessions('headword');
  assert.equal(head.groups.length, 1);
  assert.equal(head.groups[0]?.session.searchTruncated, true);
  assert.equal(head.index.degraded, true);
  const tail = searchSessions('tailword');
  assert.equal(tail.groups.length, 1);
  assert.equal(tail.groups[0]?.session.searchTruncated, true);
  assert.equal(searchSessions('middleword').groups.length, 0);

  await shutdownReadModel();
  const persisted = loadStoredReadModelSync();
  assert.ok(persisted);
  assert.equal(persisted.sessions.get('trunc-1')?.unitsTruncated, true);
  assert.equal(persisted.sessions.get('trunc-1')?.unitsDropped, 1);
  assert.equal(persisted.units.get('trunc-1')?.length, 3);

  // Restart with the same budget: the persisted bounded units and flags load
  // as-is without re-parsing, and status stays degraded.
  __resetReadModelForTests();
  __setProjectionUnitBudgetForTests({ chars: 1000, units: 3 });
  startReadModel({ notifySessionsChanged: () => {} });
  await waitFor(() => Boolean(getSnapshot().sessions.get('trunc-1')?.units));
  const loadedSync = getSnapshot().sessions.get('trunc-1');
  assert.ok(loadedSync?.units);
  assert.equal(loadedSync.unitsTruncated, true);
  assert.equal(loadedSync.unitsDropped, 1);
  assert.equal(loadedSync.units.length, 3);
  assert.equal(readModelStatus().degraded, true);
  await waitReady();
  assert.equal(getSnapshot().sessions.get('trunc-1')?.unitsTruncated, true);

  // Restart with a tighter global budget: loading trims further and updates
  // the dropped count against the full original unit list.
  await shutdownReadModel();
  __resetReadModelForTests();
  __setProjectionUnitBudgetForTests({ chars: 1000, units: 1 });
  startReadModel({ notifySessionsChanged: () => {} });
  await waitFor(() => getSnapshot().sessions.get('trunc-1')?.units?.length === 1);
  const tight = getSnapshot().sessions.get('trunc-1');
  assert.ok(tight?.units);
  assert.equal(tight.units.length, 1);
  assert.equal(tight.units[0]?.itemId, 'u4');
  assert.equal(tight.unitsTruncated, true);
  assert.equal(tight.unitsDropped, 3);
  assert.equal(readModelStatus().degraded, true);
  await waitReady();

  // Hiding the project drops the units and clears the truncation flags, so
  // the projection is no longer degraded.
  writeConfig([projectPath]);
  notifySessionsChanged([], { reparse: false });
  const hidden = getSnapshot().sessions.get('trunc-1');
  assert.equal(hidden?.units, undefined);
  assert.equal(hidden?.unitsTruncated, undefined);
  assert.equal(hidden?.unitsDropped, undefined);
  assert.equal(readModelStatus().degraded, false);
  await shutdownReadModel();
  const afterHide = loadStoredReadModelSync();
  assert.ok(afterHide);
  assert.equal(afterHide.units.has('trunc-1'), false);
  assert.equal(afterHide.sessions.get('trunc-1')?.unitsTruncated, undefined);
  assert.equal(afterHide.sessions.get('trunc-1')?.unitsDropped, undefined);
});

test('the shared projection budget bounds units across sessions on insert', async () => {
  await freshCorpus();
  writeConfig();
  transcript('multi-a', ['a one', 'a two', 'a three', 'a four']);
  transcript('multi-b', ['b one', 'b two', 'b three', 'b four']);
  __setProjectionUnitBudgetForTests({ chars: 10_000, units: 5 });
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => {
    const a = getSnapshot().sessions.get('multi-a');
    const b = getSnapshot().sessions.get('multi-b');
    return Boolean(a?.units && b?.units);
  });

  const a = getSnapshot().sessions.get('multi-a');
  const b = getSnapshot().sessions.get('multi-b');
  assert.ok(a?.units && b?.units);
  const all = [...a.units, ...b.units];
  assert.equal(all.length, 5);
  assert.ok(all.reduce((sum, unit) => sum + unit.text.length, 0) <= 10_000);
  const truncated = [a, b].filter((session) => session.unitsTruncated);
  assert.equal(truncated.length, 1);
  assert.equal(truncated[0]?.unitsDropped, 3);
  assert.equal(truncated[0]?.units?.length, 1);
  assert.equal(readModelStatus().degraded, true);
  await shutdownReadModel();
});
