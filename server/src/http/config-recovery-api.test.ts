import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-config-recovery-api-'));
process.env.HERMIT_DATA_DIR = root;
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_TOKEN = '{{SECRET_qw3m7n2x}}';
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { recordSessionOrigin, getSessionState, setPinned, __resetAppStateForTests } = await import(
  '../state/app-state.js'
);
const { projectIdFor } = await import('../claude/project-id.js');
const {
  CONFIG_FILE,
  CONFIG_BACKUPS_DIR,
  STATE_FILE,
  CONFIG_INTENT_FILE,
  CONFIG_FLOOR_FILE,
  initializeConfigRecovery,
  loadConfig,
  reloadConfigFromDisk,
  __resetConfigRecoveryForTests,
} = await import('../config.js');

const promptStore = new PromptStore();

const broadcasts: Array<Record<string, unknown>> = [];
const notifications: Array<{ ids: string[]; options?: { reparse?: boolean } }> = [];
const deps = {
  runManager: {
    isWorking: () => false,
    isRunning: () => false,
    taskSnapshot: () => undefined,
    runStartedAt: () => null,
    sessionActivity: () => null,
    refreshTasks: async () => null,
  },
  transcript: {
    listSessions: () => [],
    getSession: () => null,
    hasSession: () => false,
    sessionsForProject: () => [],
    projectIdFor,
    projectPathFromId: (id: string) => {
      try {
        const value = Buffer.from(id, 'base64url').toString('utf8');
        return value.startsWith('/') ? value : null;
      } catch {
        return null;
      }
    },
    listProjects: () => [],
    knownProjectPaths: () => new Set(),
  },
  prompts: promptStore,
  broadcast: (event: Record<string, unknown>) => broadcasts.push(event),
  notifySessionsChanged: (ids: string[], options?: { reparse?: boolean }) =>
    notifications.push({ ids, ...(options ? { options } : {}) }),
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

const projectA = { path: '/repo/a', name: 'A', addedAt: '2026-01-01T00:00:00.000Z' };
const projectB = { path: '/repo/b', name: 'B', addedAt: '2026-01-01T00:00:00.000Z' };

function removePath(target: string): void {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isDirectory()) fs.rmSync(target, { recursive: true, force: true });
    else fs.unlinkSync(target);
  } catch {
    /* absent */
  }
}

async function reset(config: Record<string, unknown> = { projects: [projectA] }): Promise<void> {
  __resetConfigRecoveryForTests();
  removePath(CONFIG_FILE);
  removePath(CONFIG_BACKUPS_DIR);
  removePath(CONFIG_INTENT_FILE);
  removePath(CONFIG_FLOOR_FILE);
  removePath(STATE_FILE);
  __resetAppStateForTests();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config));
  await initializeConfigRecovery();
  broadcasts.length = 0;
  notifications.length = 0;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) out[key] = canonical(record[key]);
    return out;
  }
  return value;
}

function semanticHash(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
}

async function call(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}${url}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function recordSession(id: string, projectPath: string): Promise<void> {
  await recordSessionOrigin(id, {
    backend: 'claude-code',
    projectPath,
    titleSeed: '第一条消息',
    startedAt: '2026-01-02T03:04:05.000Z',
    runId: 'run-test',
  });
}

test('GET reports pending recovery and config writes reject while session state stays usable', async () => {
  await reset({
    projects: [projectA],
    sidebarSections: [{ id: 'one', name: 'One', sessionIds: [] }],
  });
  await recordSession('s1', '/repo/a');
  await setPinned('s1', true);
  const pinnedAt = getSessionState('s1').pinnedAt;
  assert.ok(pinnedAt);
  await recordSession('s2', '/repo/a');

  const externalObject = { projects: [], projectVisibility: 'all' };
  const externalText = JSON.stringify(externalObject);
  fs.writeFileSync(CONFIG_FILE, externalText);
  reloadConfigFromDisk();
  const externalHash = semanticHash(externalObject);

  const preferences = await call('GET', '/preferences');
  assert.equal(preferences.status, 200);
  const recovery = preferences.body.configRecovery as Record<string, unknown>;
  assert.equal(recovery.reason, 'external_change');
  assert.equal(recovery.externalHash, externalHash);
  assert.equal(recovery.adoptable, true);
  assert.equal((recovery.candidate as Record<string, unknown>).projectCount, 1);
  assert.equal((recovery.candidate as Record<string, unknown>).sectionCount, 1);
  // A pure GET neither takes the write lock nor writes a backup file.
  assert.equal(recovery.backupPath, undefined);
  assert.equal(fs.existsSync(path.join(CONFIG_BACKUPS_DIR, `external-${externalHash}.json`)), false);

  const patchResponse = await call('PATCH', '/preferences', { defaultModel: 'blocked' });
  assert.equal(patchResponse.status, 409);
  assert.equal(patchResponse.body.code, 'config_recovery_pending');
  assert.equal(fs.readFileSync(CONFIG_FILE, 'utf8'), externalText);

  // Pinning lives in session state; the config rank cleanup is best-effort.
  const pinResponse = await call('POST', '/sessions/s1/pin', { pinned: false });
  assert.equal(pinResponse.status, 200);
  assert.equal(getSessionState('s1').pinnedAt, undefined);
  const repin = await call('POST', '/sessions/s1/pin', { pinned: true });
  assert.equal(repin.status, 200);
  assert.ok(getSessionState('s1').pinnedAt);
  const pinnedNow = getSessionState('s1').pinnedAt;

  const moveResponse = await call('POST', '/preferences/sidebar', {
    command: { type: 'move-session-to-section', sessionId: 's1', sectionId: 'one' },
  });
  assert.equal(moveResponse.status, 409);
  assert.equal(moveResponse.body.code, 'config_recovery_pending');
  assert.equal(getSessionState('s1').pinnedAt, pinnedNow);
  assert.equal(fs.readFileSync(CONFIG_FILE, 'utf8'), externalText);

  // Deleting a session is not a config operation; sidebar prune is skipped.
  const deleteResponse = await call('DELETE', '/sessions/s2');
  assert.equal(deleteResponse.status, 200);
  assert.equal(getSessionState('s2').origin, undefined);
  assert.equal(fs.readFileSync(CONFIG_FILE, 'utf8'), externalText);

  const stale = await call('POST', '/config/recovery', { action: 'restore', externalHash: 'stale' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'config_recovery_stale');

  broadcasts.length = 0;
  notifications.length = 0;
  const restored = await call('POST', '/config/recovery', { action: 'restore', externalHash });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.configRecovery, undefined);
  assert.deepEqual(loadConfig().projects, [projectA]);
  assert.equal(fs.readFileSync(path.join(CONFIG_BACKUPS_DIR, `external-${externalHash}.json`), 'utf8'), externalText);
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0]?.type, 'preferences_changed');
  assert.deepEqual(notifications, [{ ids: [], options: { reparse: false } }]);

  const saved = await call('PATCH', '/preferences', { defaultModel: 'after' });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.defaultModel, 'after');
  assert.deepEqual(loadConfig().projects, [projectA]);
  const pinned = await call('POST', '/sessions/s1/pin', { pinned: false });
  assert.equal(pinned.status, 200);
});

test('adopt through the API keeps a valid external config and rejects raw configs', async () => {
  await reset({ projects: [projectA] });
  const externalObject = { projects: [projectB], extraField: { keep: true } };
  const externalText = JSON.stringify(externalObject);
  fs.writeFileSync(CONFIG_FILE, externalText);
  reloadConfigFromDisk();
  const externalHash = semanticHash(externalObject);

  const pending = await call('GET', '/preferences');
  assert.equal(
    ((pending.body.configRecovery as Record<string, unknown>)?.externalHash as string | undefined) ?? '',
    externalHash,
  );
  const adopted = await call('POST', '/config/recovery', { action: 'adopt', externalHash });
  assert.equal(adopted.status, 200);
  assert.equal(adopted.body.configRecovery, undefined);
  const config = loadConfig() as unknown as Record<string, unknown>;
  assert.deepEqual(config.projects, [projectB]);
  assert.deepEqual(config.extraField, { keep: true });

  fs.writeFileSync(CONFIG_FILE, '{broken');
  reloadConfigFromDisk();
  const rawPending = await call('GET', '/preferences');
  const rawRecovery = rawPending.body.configRecovery as Record<string, unknown>;
  assert.equal(rawRecovery.adoptable, false);
  const rejected = await call('POST', '/config/recovery', {
    action: 'adopt',
    externalHash: rawRecovery.externalHash,
  });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.code, 'config_not_adoptable');
});

test('a restore whose backup cannot be written returns backupDir and leaves config untouched', async () => {
  await reset({ projects: [projectA] });
  const externalObject = { projects: [projectB] };
  const externalText = JSON.stringify(externalObject);
  fs.writeFileSync(CONFIG_FILE, externalText);
  reloadConfigFromDisk();
  const externalHash = semanticHash(externalObject);
  const backupPath = path.join(CONFIG_BACKUPS_DIR, `external-${externalHash}.json`);
  fs.mkdirSync(backupPath);

  const pending = await call('GET', '/preferences');
  assert.equal(pending.status, 200);
  assert.equal((pending.body.configRecovery as Record<string, unknown>).backupPath, undefined);

  const blocked = await call('POST', '/config/recovery', { action: 'restore', externalHash });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, 'config_backup_unavailable');
  assert.equal(blocked.body.backupDir, CONFIG_BACKUPS_DIR);
  assert.equal(fs.readFileSync(CONFIG_FILE, 'utf8'), externalText);

  fs.rmSync(backupPath, { recursive: true });
  const restored = await call('POST', '/config/recovery', { action: 'restore', externalHash });
  assert.equal(restored.status, 200);
  assert.equal(fs.readFileSync(backupPath, 'utf8'), externalText);
  assert.deepEqual(loadConfig().projects, [projectA]);
});

test('an unreadable config without a baseline can only be reset through the API', async () => {
  __resetConfigRecoveryForTests();
  removePath(CONFIG_FILE);
  removePath(CONFIG_BACKUPS_DIR);
  removePath(CONFIG_INTENT_FILE);
  removePath(CONFIG_FLOOR_FILE);
  removePath(STATE_FILE);
  __resetAppStateForTests();
  broadcasts.length = 0;
  notifications.length = 0;

  const malformed = await call('POST', '/config/recovery', { action: 'bogus', externalHash: 'missing' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.code, 'request_malformed');
  const missingHash = await call('POST', '/config/recovery', { action: 'reset' });
  assert.equal(missingHash.status, 400);
  assert.equal(missingHash.body.code, 'request_malformed');

  const pending = await call('GET', '/preferences');
  assert.equal(pending.status, 200);
  const recovery = pending.body.configRecovery as Record<string, unknown>;
  assert.equal(recovery.reason, 'unreadable');
  assert.equal(recovery.externalHash, 'missing');
  assert.equal(recovery.adoptable, false);

  const blocked = await call('PATCH', '/preferences', { defaultModel: 'blocked' });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, 'config_recovery_pending');
  assert.equal(fs.existsSync(CONFIG_FILE), false);

  const restore = await call('POST', '/config/recovery', { action: 'restore', externalHash: 'missing' });
  assert.equal(restore.status, 409);
  assert.equal(restore.body.code, 'config_backup_unavailable');
  assert.equal(restore.body.backupDir, CONFIG_BACKUPS_DIR);

  const reset = await call('POST', '/config/recovery', { action: 'reset', externalHash: 'missing' });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.configRecovery, undefined);
  assert.deepEqual(loadConfig().projects, []);
  assert.equal(broadcasts.at(-1)?.type, 'preferences_changed');
  assert.deepEqual(notifications.at(-1), { ids: [], options: { reparse: false } });
});
