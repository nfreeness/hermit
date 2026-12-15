import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';

/**
 * Reconcile is the safety net for watcher events the server missed: a deleted
 * file must leave the list, and the same session id under two cwds must follow
 * the newest physical copy.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-reconcile-'));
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
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

const {
  __prunePendingTextForTests,
  __reconcileForTests,
  __resetReadModelForTests,
  __seedPendingTextForTests,
  __setReadModelForTests,
  shutdownReadModel,
} = await import('./index.js');
// The read model scans through the registry; register Claude Code as boot does.
await import('../claude/backend.js');
const { getSnapshot, listSessions } = await import('./model.js');

test.after(async () => {
  await shutdownReadModel();
  fs.rmSync(root, { recursive: true, force: true });
});

function summary(id: string, title: string): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath,
    title,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 10,
    goal: null,
    context: null,
  };
}

function transcript(dir: string, id: string, text: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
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
      timestamp: '2026-10-31T10:00:05.000Z',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'ok' }],
      },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function seed(file: string, id: string, title: string): void {
  let key = '0:0';
  try {
    const stat = fs.statSync(file);
    key = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    // A record can outlive its file; the key is irrelevant for the test.
  }
  __setReadModelForTests([
    {
      id,
      backend: 'claude-code',
      parserVersion: 2,
      file,
      key,
      summary: summary(id, title),
      substantive: true,
    },
  ]);
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('reconcile removes a session whose transcript is gone', async () => {
  __resetReadModelForTests();
  const missing = path.join(projectsDir, '-tmp-gone', 'gone.jsonl');
  seed(missing, 'gone', 'gone');
  assert.deepEqual(
    listSessions().map((item) => item.id),
    ['gone'],
  );

  await __reconcileForTests();
  assert.deepEqual(listSessions(), []);
});

test('reconcile follows the newest copy when one id lives in two directories', async () => {
  __resetReadModelForTests();
  const older = transcript(path.join(projectsDir, '-tmp-old'), 'dupe', 'old copy');
  const newer = transcript(path.join(projectsDir, '-tmp-new'), 'dupe', 'new copy');
  fs.utimesSync(older, new Date('2020-01-01T00:00:00.000Z'), new Date('2020-01-01T00:00:00.000Z'));
  fs.utimesSync(newer, new Date(), new Date());

  // The snapshot still points at the stale copy.
  seed(older, 'dupe', 'old copy');
  await __reconcileForTests();
  await waitFor(() => getSnapshot().sessions.get('dupe')?.file === newer);

  assert.equal(getSnapshot().sessions.get('dupe')?.summary.title, 'new copy');
});

test('pruning drops text requests that are already satisfied', () => {
  __resetReadModelForTests();
  const satisfied = transcript(path.join(projectsDir, '-tmp-a'), 'satisfied', 'already indexed');
  const waiting = transcript(path.join(projectsDir, '-tmp-a'), 'waiting', 'needs text');
  const stat = fs.statSync(satisfied);
  const key = `${stat.mtimeMs}:${stat.size}`;
  __setReadModelForTests([
    {
      id: 'satisfied',
      backend: 'claude-code',
      parserVersion: 2,
      file: satisfied,
      key,
      summary: summary('satisfied', 'satisfied'),
      substantive: true,
      units: [
        {
          id: 'user:u1',
          itemId: 'u1',
          role: 'user',
          timestamp: null,
          text: 'already indexed',
        },
      ],
    },
    {
      id: 'waiting',
      backend: 'claude-code',
      parserVersion: 2,
      file: waiting,
      key,
      summary: summary('waiting', 'waiting'),
      substantive: true,
    },
  ]);
  __seedPendingTextForTests(['satisfied', 'waiting', 'ghost']);

  // A dirty flush can set units while an id is still queued. Leaving it there
  // made an empty text pass restart itself forever.
  assert.deepEqual(__prunePendingTextForTests(), ['waiting']);
});
