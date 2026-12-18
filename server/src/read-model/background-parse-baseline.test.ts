import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Independent before-baseline for background parsing.
 *
 * HTTP/WS/run spy tests exclude the read model's own worker passes and search
 * queries (search reads the projection's `units`; it never parses a file).
 * This test starts from a fresh process, counts the shared worker pool's index
 * jobs, and verifies the read model status exposes the same background work
 * while a search request leaves the worker count unchanged.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-bg-parse-baseline-'));
const projectsDir = path.join(root, 'claude', 'projects');
const projectPath = path.join(root, 'project');
const configFile = path.join(root, 'config.json');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.CODEX_HOME = path.join(root, 'codex');
for (const dir of [projectsDir, projectPath, path.join(root, 'state'), process.env.CODEX_HOME]) {
  fs.mkdirSync(dir, { recursive: true });
}

const { readModelStatus, shutdownReadModel, startReadModel } = await import('./index.js');
await import('../claude/backend.js');
await import('../codex/backend.js');
const { poolStats } = await import('../costs/worker-pool.js');
const { searchSessions } = await import('../search/session-index.js');

test.after(async () => {
  await shutdownReadModel();
  fs.rmSync(root, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('read-model background passes are counted by the worker pool and search adds none', async () => {
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      projects: [{ path: projectPath, name: 'Project', addedAt: '2026-01-01T00:00:00.000Z' }],
      projectVisibility: 'all',
      hiddenProjects: [],
    }),
  );
  const dir = path.join(projectsDir, '-tmp-bg');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'bg-session.jsonl'),
    `${[
      {
        type: 'user',
        sessionId: 'bg-session',
        cwd: projectPath,
        uuid: 'u-bg',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'background parse marker' },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n')}\n`,
  );

  const before = poolStats().index.count;
  startReadModel({ notifySessionsChanged: () => {} });
  await waitFor(() => {
    const status = readModelStatus();
    return status.ready && !status.building && !status.textBuilding && status.pending === 0;
  });
  const status = readModelStatus();
  const jobs = poolStats().index.count - before;
  assert.equal(status.indexed, 1);
  assert.equal(status.total, 1);
  assert.equal(status.textIndexed, 1);
  assert.equal(status.textTotal, 1);
  // One summary job in Pass 1 and one text job in Pass 2.
  assert.equal(jobs, status.indexed + status.textIndexed);

  const jobsBeforeSearch = poolStats().index.count;
  const result = searchSessions('background parse marker');
  assert.equal(result.groups.length, 1);
  assert.equal(poolStats().index.count, jobsBeforeSearch);
  assert.equal(readModelStatus().textIndexed, status.textIndexed);
});
