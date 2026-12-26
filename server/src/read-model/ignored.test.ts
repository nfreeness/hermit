import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Negative parse conclusions (child threads and command-only transcripts) are
 * part of the persisted projection. A restart with unchanged files must not
 * re-parse them; a changed file, parser version or deletion must invalidate
 * the conclusion.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-read-model-ignored-'));
const projectsDir = path.join(root, 'claude', 'projects');
const projectPath = path.join(root, 'proj-a');
const configFile = path.join(root, 'config.json');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const codexHome = path.join(root, 'codex');
process.env.CODEX_HOME = codexHome;
for (const dir of [projectsDir, projectPath, path.join(root, 'state'), codexHome]) {
  fs.mkdirSync(dir, { recursive: true });
}

const { __reconcileForTests, __resetReadModelForTests, readModelStatus, shutdownReadModel, startReadModel } =
  await import('./index.js');
await import('../claude/backend.js');
await import('../codex/backend.js');
const { getSnapshot } = await import('./model.js');
const { READ_MODEL_DB_FILE, loadStoredReadModelSync } = await import('./store.js');
const removeStoreFiles = () => {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${READ_MODEL_DB_FILE}${suffix}`, { force: true });
};
const { poolStats } = await import('../costs/worker-pool.js');

test.after(async () => {
  await shutdownReadModel();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeConfig(): void {
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      projects: [{ path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
      projectVisibility: 'manual',
      hiddenProjects: [],
    }),
  );
}

function commandTranscript(id: string, command = '/clear'): string {
  const dir = path.join(projectsDir, '-tmp-a');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const rows = [
    {
      type: 'user',
      sessionId: id,
      cwd: projectPath,
      uuid: `u-${command}`,
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: `<command-name>${command}</command-name>` },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitReady(): Promise<void> {
  await waitFor(() => {
    const status = readModelStatus();
    return status.ready && !status.building && !status.textBuilding;
  });
}

async function freshCorpus(): Promise<void> {
  await shutdownReadModel();
  __resetReadModelForTests();
  removeStoreFiles();
  fs.rmSync(projectsDir, { recursive: true, force: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.rmSync(codexHome, { recursive: true, force: true });
  fs.mkdirSync(codexHome, { recursive: true });
}

/** Start once, let the ignored conclusion persist, then stop. */
async function primeIgnored(id: string): Promise<{ jobs: number }> {
  const before = poolStats().index.count;
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => poolStats().index.count === before + 1);
  assert.equal(getSnapshot().sessions.has(id), false);
  await shutdownReadModel();
  const loaded = loadStoredReadModelSync();
  assert.ok(loaded);
  assert.equal(loaded.ignored.has(id), true);
  return { jobs: poolStats().index.count };
}

test('restart skips an unchanged ignored transcript', async () => {
  await freshCorpus();
  writeConfig();
  const file = commandTranscript('cmd');
  const stat = fs.statSync(file);
  const { jobs } = await primeIgnored('cmd');
  assert.equal(getSnapshot().sessions.has('cmd'), false);

  const loaded = loadStoredReadModelSync();
  assert.ok(loaded);
  assert.deepEqual(loaded.ignored.get('cmd'), {
    key: `${stat.mtimeMs}:${stat.size}`,
    file,
    backend: 'claude-code',
    parserVersion: 2,
  });

  __resetReadModelForTests();
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  assert.equal(poolStats().index.count, jobs);
  assert.equal(getSnapshot().sessions.has('cmd'), false);
  await shutdownReadModel();
  assert.equal(loadStoredReadModelSync()?.ignored.has('cmd'), true);
});

test('changed bytes and parser version invalidate the persisted conclusion', async () => {
  await freshCorpus();
  writeConfig();
  commandTranscript('cmd');
  await primeIgnored('cmd');

  // Changed bytes: the scan key no longer matches, so reconcile reparses.
  const file = path.join(projectsDir, '-tmp-a', 'cmd.jsonl');
  fs.appendFileSync(
    file,
    `${JSON.stringify({
      type: 'user',
      sessionId: 'cmd',
      cwd: projectPath,
      uuid: 'u-second',
      timestamp: '2026-10-31T10:00:05.000Z',
      message: { role: 'user', content: '<command-name>/model</command-name>' },
    })}\n`,
  );
  __resetReadModelForTests();
  const beforeChange = poolStats().index.count;
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => poolStats().index.count === beforeChange + 1);
  await shutdownReadModel();
  const changedStat = fs.statSync(file);
  assert.equal(loadStoredReadModelSync()?.ignored.get('cmd')?.key, `${changedStat.mtimeMs}:${changedStat.size}`);

  // A parser-version bump invalidates only the records written by the old version.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(READ_MODEL_DB_FILE);
  db.prepare('UPDATE ignored SET parser_version = 0 WHERE id = ?').run('cmd');
  db.close();
  __resetReadModelForTests();
  const beforeVersion = poolStats().index.count;
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => poolStats().index.count === beforeVersion + 1);
  await shutdownReadModel();
  assert.equal(loadStoredReadModelSync()?.ignored.get('cmd')?.parserVersion, 2);
});

test('deleting an ignored transcript removes its persisted conclusion', async () => {
  await freshCorpus();
  writeConfig();
  const file = commandTranscript('cmd');
  await primeIgnored('cmd');

  __resetReadModelForTests();
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  fs.rmSync(file);
  await __reconcileForTests();
  await shutdownReadModel();
  assert.equal(loadStoredReadModelSync()?.ignored.has('cmd'), false);
  assert.equal(getSnapshot().sessions.has('cmd'), false);
});

test('a legacy Codex rollout without session metadata is persisted as ignored', async () => {
  await freshCorpus();
  writeConfig();
  const day = path.join(codexHome, 'sessions', '2025', '09', '09');
  fs.mkdirSync(day, { recursive: true });
  const id = randomUUID();
  const file = path.join(day, `rollout-2025-09-09T10-25-05-${id}.jsonl`);
  const rows = [
    { id, timestamp: '2025-09-09T02:25:05.018Z', instructions: null },
    { record_type: 'state' },
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>' }],
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const stat = fs.statSync(file);

  await primeIgnored(id);
  assert.deepEqual(loadStoredReadModelSync()?.ignored.get(id), {
    key: `${stat.mtimeMs}:${stat.size}`,
    file,
    backend: 'codex',
    parserVersion: 4,
  });

  __resetReadModelForTests();
  const before = poolStats().index.count;
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  assert.equal(poolStats().index.count, before);
  assert.equal(getSnapshot().sessions.has(id), false);
  await shutdownReadModel();
});
