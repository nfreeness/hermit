import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { BackgroundTaskInfo } from '@hermit/protocol';

// Route-level coverage for the reconnect read. The state directory is isolated
// so the test never writes the developer's inventory.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-tasks-route-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_TOKEN = 'tasks-route-test-token';
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });

const { apiRouter } = await import('./api.js');
const { clearTaskInventory, flushTaskInventory, recordTaskInventory } = await import('../state/task-inventory.js');

const T0 = '2026-01-01T10:00:00.000Z';

const transcript = {
  hasSession: (id: string) => id === 's1',
  getSession: () => null,
  listSessions: () => [],
  listProjects: () => [],
};
const runManager: {
  refreshTasks: () => Promise<BackgroundTaskInfo[] | null>;
  taskSnapshot: () => BackgroundTaskInfo[] | null;
  isRunning: () => boolean;
} = {
  refreshTasks: async () => null,
  taskSnapshot: () => null,
  isRunning: () => false,
};
const deps = {
  runManager,
  transcript,
  prompts: {},
  broadcast: () => {},
  notifySessionsChanged: () => {},
  runtime: {},
  rotateAccessToken: async () => ({ token: '' }),
  revokeDevice: () => null,
  refreshPublicMode: async () => {},
};

const app = express();
app.use(express.json());
app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

test.after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function task(id: string, overrides: Partial<BackgroundTaskInfo> = {}): BackgroundTaskInfo {
  return { taskId: id, taskType: 'local_bash', description: id, status: 'running', startedAt: T0, ...overrides };
}

test('a restarted server returns the last inventory, marked stale', async () => {
  recordTaskInventory('s1', [task('41'), task('42', { status: 'completed', endedAt: T0 })]);
  flushTaskInventory();
  const response = await fetch(`${base}/sessions/s1/tasks`);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { tasks: Array<{ taskId: string; status: string }>; stale: boolean };
  assert.equal(body.stale, true);
  assert.deepEqual(
    body.tasks.map((item) => [item.taskId, item.status]),
    [
      ['41', 'unknown'],
      ['42', 'completed'],
    ],
  );
  clearTaskInventory('s1');
});

test('the live runtime answers first and the persisted copy is not stale', async () => {
  recordTaskInventory('s1', [task('stale')]);
  flushTaskInventory();
  runManager.refreshTasks = async () => [task('live')];
  const response = await fetch(`${base}/sessions/s1/tasks`);
  const body = (await response.json()) as { tasks: Array<{ taskId: string }>; stale: boolean };
  assert.equal(body.stale, false);
  assert.deepEqual(
    body.tasks.map((item) => item.taskId),
    ['live'],
  );
  runManager.refreshTasks = async () => null;
  clearTaskInventory('s1');
});

test('an unknown session is a 404, not an empty shell', async () => {
  const response = await fetch(`${base}/sessions/nope/tasks`);
  assert.equal(response.status, 404);
});
