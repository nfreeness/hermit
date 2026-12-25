import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

// Route-level coverage for the manual merge write paths. Config and app state
// are isolated so tombstones, revisions and locks never touch the developer's
// real `~/.hermit-ai`.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-projects-route-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_TOKEN = 'projects-route-test-token';
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });

const { apiRouter } = await import('./api.js');
const { CONFIG_FILE, getPreferences, reloadConfigFromDisk } = await import('../config.js');
const { projectIdFor } = await import('../claude/project-id.js');

interface FakeSession {
  id: string;
  projectPath: string;
}

const transcriptSessions: FakeSession[] = [];
const deps = {
  runManager: {},
  transcript: {
    listSessions: () => transcriptSessions,
    listProjects: () => [],
    sessionsForProject: (projectPath: string) =>
      transcriptSessions.filter((session) => session.projectPath === projectPath),
    projectIdFor,
    projectPathFromId: (id: string) => {
      try {
        const value = Buffer.from(id, 'base64url').toString('utf8');
        return value.startsWith('/') ? value : null;
      } catch {
        return null;
      }
    },
  },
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

const A = '/repo/a';
const B = '/repo/b';
const HIDDEN = '/repo/hidden';

function reset(config: Record<string, unknown> = {}, sessions: FakeSession[] = []): void {
  fs.rmSync(path.join(path.dirname(CONFIG_FILE), 'config-backups'), { recursive: true, force: true });
  fs.rmSync(`${CONFIG_FILE}.intent.json`, { force: true });
  fs.rmSync(`${CONFIG_FILE}.revision-floor.json`, { force: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config));
  reloadConfigFromDisk();
  transcriptSessions.length = 0;
  transcriptSessions.push(...sessions);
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

function revision(): number {
  return getPreferences().preferencesRevision ?? 0;
}

test('merge rejects tombstones, then writes the merge and bumps the revision once', async () => {
  reset(
    {
      projects: [{ path: A, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
      hiddenProjects: [HIDDEN],
    },
    [
      { id: 'a1', projectPath: A },
      { id: 'b1', projectPath: B },
      { id: 'h1', projectPath: HIDDEN },
    ],
  );
  const before = revision();

  const hiddenSource = await call('POST', '/projects/merge', { from: HIDDEN, to: A });
  assert.equal(hiddenSource.status, 400);
  assert.equal(hiddenSource.body.code, 'project_merge_source_unknown');

  const hiddenTarget = await call('POST', '/projects/merge', { from: A, to: HIDDEN });
  assert.equal(hiddenTarget.status, 400);
  assert.equal(hiddenTarget.body.code, 'project_merge_target_unknown');
  assert.equal(revision(), before);

  const merged = await call('POST', '/projects/merge', { from: A, to: B });
  assert.equal(merged.status, 200);
  assert.deepEqual(merged.body.projectMerges, [{ from: A, to: B }]);
  assert.ok(revision() > before);
  const afterMerge = revision();

  const unmerged = await call('POST', '/projects/unmerge', { from: A });
  assert.equal(unmerged.status, 200);
  assert.deepEqual(unmerged.body.projectMerges, []);
  assert.ok(revision() > afterMerge);
});

test('deleting a merge target unmerges its sources and tombstones the target', async () => {
  reset(
    {
      projects: [{ path: B, name: 'B', addedAt: '2026-01-01T00:00:00.000Z' }],
      projectMerges: [{ from: A, to: B }],
    },
    [{ id: 'a1', projectPath: A }],
  );
  const before = revision();

  const removed = await call('DELETE', `/projects/${projectIdFor(B)}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.unmerged, 1);
  const preferences = getPreferences();
  const hidden = preferences.hiddenProjects ?? [];
  assert.deepEqual(preferences.projectMerges, []);
  assert.equal(hidden.includes(B), true);
  assert.equal(hidden.includes(A), false);
  assert.ok(revision() > before);
});

test('deleting one side of a hand-edited cycle drops both merge directions', async () => {
  reset({
    projects: [],
    projectMerges: [
      { from: A, to: B },
      { from: B, to: A },
    ],
  });

  const removed = await call('DELETE', `/projects/${projectIdFor(A)}`);
  assert.equal(removed.status, 200);
  assert.deepEqual(getPreferences().projectMerges, []);
  // Neither direction may survive to become effective after the tombstone.
  assert.equal((getPreferences().hiddenProjects ?? []).includes(A), true);
});

test('deleting the end of a hand-edited chain does not revive the shadowed hop', async () => {
  reset({
    projects: [],
    projectMerges: [
      { from: A, to: B },
      { from: B, to: '/repo/c' },
    ],
  });

  const removed = await call('DELETE', `/projects/${projectIdFor('/repo/c')}`);
  assert.equal(removed.status, 200);
  // A->B was already ignored because B fed another merge; removing that merge
  // must not make it effective again.
  assert.deepEqual(getPreferences().projectMerges, []);
});

test('the generic preferences patch cannot tombstone a project', async () => {
  reset({ projects: [{ path: A, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }] });

  const response = await call('PATCH', '/preferences', { hiddenProjects: [A] });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'request_malformed');
  assert.deepEqual(getPreferences().hiddenProjects, []);
});

function makeWorktree(name: string): { repo: string; worktree: string } {
  const repo = path.join(root, `repo-${name}`);
  const git = path.join(repo, '.git');
  const worktree = path.join(repo, '.claude', 'worktrees', 'feature');
  fs.mkdirSync(path.join(git, 'worktrees', 'feature'), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(git, 'worktrees', 'feature')}\n`);
  return { repo, worktree };
}

function readConfig(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) as Record<string, unknown>;
}

test('a worktree path cannot be a manual merge source', async () => {
  const { repo, worktree } = makeWorktree('merge-source');
  reset({ projects: [{ path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' }] });

  const response = await call('POST', '/projects/merge', { from: worktree, to: A });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'project_merge_invalid');
  assert.deepEqual(getPreferences().projectMerges, []);
});

test('merging into a worktree targets the main checkout', async () => {
  const { repo, worktree } = makeWorktree('merge-target');
  reset(
    {
      projects: [
        { path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' },
        { path: A, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' },
      ],
    },
    [
      { id: 'a1', projectPath: A },
      { id: 'w1', projectPath: worktree },
    ],
  );

  const response = await call('POST', '/projects/merge', { from: A, to: worktree });
  assert.equal(response.status, 200);
  assert.deepEqual(getPreferences().projectMerges, [{ from: A, to: fs.realpathSync(repo) }]);
});

test('renaming a worktree row renames the main checkout', async () => {
  const { repo, worktree } = makeWorktree('rename');
  reset({ projects: [{ path: worktree, name: 'Feature', addedAt: '2026-01-01T00:00:00.000Z' }] });

  const response = await call('PATCH', `/projects/${projectIdFor(worktree)}`, { name: 'Main' });
  assert.equal(response.status, 200);
  assert.equal(response.body.path, fs.realpathSync(repo));

  const config = readConfig();
  const projects = config.projects as Array<{ path: string; name: string }>;
  // The worktree claim stays authorized, but the visible name moves to the root.
  assert.equal(
    projects.some((project) => project.path === worktree),
    true,
  );
  assert.equal(projects.find((project) => project.path === fs.realpathSync(repo))?.name, 'Main');
});

test('deleting a worktree claim leaves the main checkout and its merges alone', async () => {
  const { repo, worktree } = makeWorktree('delete');
  reset({
    projects: [{ path: worktree, name: 'Feature', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectMerges: [{ from: repo, to: A }],
  });

  const response = await call('DELETE', `/projects/${projectIdFor(worktree)}`);
  assert.equal(response.status, 200);

  const config = readConfig();
  assert.deepEqual(config.projectMerges, [{ from: repo, to: A }]);
  assert.equal(
    (config.projects as Array<{ path: string }>).some((project) => project.path === worktree),
    false,
  );
  const hidden = (config.hiddenProjects ?? []) as string[];
  assert.equal(hidden.includes(worktree), false);
  assert.equal(hidden.includes(repo), false);
});

test('registering a worktree still keeps its real cwd authorized', async () => {
  const { worktree } = makeWorktree('register');
  reset({ projects: [] });

  const response = await call('POST', '/projects', { path: worktree });
  assert.equal(response.status, 200);
  const projects = readConfig().projects as Array<{ path: string }>;
  assert.equal(
    projects.some((project) => project.path === worktree),
    true,
  );
});

test('adding a worktree clears the main checkout tombstone', async () => {
  const { repo, worktree } = makeWorktree('unhide-root');
  reset({ projects: [], projectVisibility: 'all', hiddenProjects: [repo] });

  const response = await call('POST', '/projects', { path: worktree });
  assert.equal(response.status, 200);

  const hidden = (readConfig().hiddenProjects ?? []) as string[];
  assert.equal(hidden.includes(repo), false);
  assert.equal(hidden.includes(worktree), false);
});

test('restoring a worktree clears the main checkout tombstone', async () => {
  const { repo, worktree } = makeWorktree('restore-root');
  reset({ projects: [], projectVisibility: 'all', hiddenProjects: [repo] });

  fs.rmSync(worktree, { recursive: true, force: true });
  const response = await call('POST', '/projects/restore', { path: worktree });
  assert.equal(response.status, 200);

  const hidden = (readConfig().hiddenProjects ?? []) as string[];
  assert.equal(hidden.includes(repo), false);
});

test('adding a worktree detaches the main checkout from its manual merge', async () => {
  const { repo, worktree } = makeWorktree('detach-root');
  reset({ projects: [], projectMerges: [{ from: repo, to: A }] });

  const response = await call('POST', '/projects', { path: worktree });
  assert.equal(response.status, 200);
  assert.deepEqual(getPreferences().projectMerges, []);
});

test('a legacy worktree merge neither blocks nor swallows a main-checkout merge', async () => {
  const { repo, worktree } = makeWorktree('legacy-merge');
  reset(
    {
      projects: [
        { path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' },
        { path: A, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' },
      ],
      projectMerges: [{ from: worktree, to: A }],
    },
    [
      { id: 'r1', projectPath: repo },
      { id: 'a1', projectPath: A },
    ],
  );

  const response = await call('POST', '/projects/merge', { from: repo, to: A });
  assert.equal(response.status, 200);
  const merges = (readConfig().projectMerges ?? []) as Array<{ from: string; to: string }>;
  assert.equal(
    merges.some((merge) => merge.from === repo && merge.to === A),
    true,
  );
});
