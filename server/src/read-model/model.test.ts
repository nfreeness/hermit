import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';

/**
 * The projection's query rules, without a scan: visibility is recomputed from
 * the config on every call, canonical paths collapse symlink spellings, and
 * the persisted candidate list is never allowed to resurrect a hidden project.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-model-'));
const home = path.join(root, 'home');
const state = path.join(root, 'state');
const claude = path.join(root, 'claude');
const configFile = path.join(root, 'config.json');
process.env.HOME = home;
process.env.HERMIT_STATE_DIR = state;
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = claude;
fs.mkdirSync(state, { recursive: true });
fs.mkdirSync(path.join(claude, 'projects', '-tmp-a'), { recursive: true });

const projA = path.join(root, 'proj-a');
const projB = path.join(root, 'proj-b');
const projLink = path.join(root, 'proj-link');
const projWt = path.join(root, 'proj-a-wt');
const projWtLink = path.join(root, 'proj-a-wt-link');
const projGone = path.join(root, 'proj-gone');
fs.mkdirSync(projA, { recursive: true });
fs.mkdirSync(projB, { recursive: true });
fs.mkdirSync(projWt, { recursive: true });
fs.symlinkSync(projA, projLink);
fs.symlinkSync(projWt, projWtLink);

const {
  ensureLayoutReady,
  getSnapshot,
  knownProjectPaths,
  listProjects,
  listSessions,
  projectGroupPathsAsync,
  replaceSnapshot,
  sessionFilePath,
  sessionsForProject,
  sessionsForProjectAsync,
} = await import('./model.js');
// The registry resolves a session's file through its backend, so the Claude
// harness must be registered here exactly as the server registers it at boot.
await import('../claude/backend.js');
const { projectIdFor } = await import('../claude/project-id.js');
const { reloadConfigFromDisk } = await import('../config.js');

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

async function setConfig(value: unknown): Promise<void> {
  fs.writeFileSync(configFile, JSON.stringify(value));
  reloadConfigFromDisk();
  await ensureLayoutReady();
}

function summary(id: string, projectPath: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    projectId: projectIdFor(projectPath),
    projectPath,
    title: id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 10,
    goal: null,
    context: null,
    ...overrides,
  };
}

async function install(sessions: SessionSummary[], discovered: string[] = []): Promise<void> {
  replaceSnapshot({
    sessions: new Map(
      sessions.map((item) => [
        item.id,
        {
          id: item.id,
          backend: 'claude-code',
          parserVersion: 2,
          file: path.join(claude, 'projects', '-tmp-a', `${item.id}.jsonl`),
          key: '1:10',
          summary: item,
          substantive: true,
        },
      ]),
    ),
    discoveredPaths: new Set(discovered),
    builtAt: null,
  });
  await ensureLayoutReady();
}

test('a backend-scoped list sees only its own conversations', async () => {
  // One projection holds every backend. A harness asking for "its" list must
  // get its own rows only, and a project's count must not be doubled by two
  // harnesses reporting the same conversation.
  await setConfig({ projects: [], projectVisibility: 'all', hiddenProjects: [] });
  const entry = (id: string, backend: 'claude-code' | 'codex') => ({
    id,
    backend,
    file: path.join(claude, 'projects', '-tmp-a', `${id}.jsonl`),
    key: '1:10',
    parserVersion: backend === 'codex' ? 3 : 2,
    summary: summary(id, projA, backend === 'codex' ? { backend } : {}),
    substantive: true,
  });
  replaceSnapshot({
    sessions: new Map([
      ['c1', entry('c1', 'claude-code')],
      ['x1', entry('x1', 'codex')],
    ]),
    discoveredPaths: new Set([projA]),
    builtAt: null,
  });
  await ensureLayoutReady();
  await ensureLayoutReady('codex');

  assert.deepEqual(
    listSessions().map((session) => session.id),
    ['c1', 'x1'],
  );
  assert.deepEqual(
    listSessions('claude-code').map((session) => session.id),
    ['c1'],
  );
  assert.deepEqual(
    listSessions('codex').map((session) => session.id),
    ['x1'],
  );
  assert.equal(listProjects().find((project) => project.path === projA)?.sessionCount, 2);
  assert.equal(listProjects(undefined, 'codex').find((project) => project.path === projA)?.sessionCount, 1);
});

test('manual visibility shows claimed projects only, minus tombstones', async () => {
  await setConfig({
    projects: [{ path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  await install([summary('s1', projA), summary('s2', projB)]);

  const projects = listProjects();
  assert.deepEqual(
    projects.map((project) => project.path),
    [projA],
  );
  assert.equal(projects[0]?.sessionCount, 1);
  assert.equal(knownProjectPaths().has(projA), true);

  await setConfig({
    projects: [{ path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [projA],
  });
  assert.deepEqual(listProjects(), []);
});

test('discovery mode adds unclaimed projects but a tombstone still wins', async () => {
  await setConfig({
    projects: [{ path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'all',
    hiddenProjects: [],
  });
  await install([summary('s1', projA), summary('s2', projB)]);
  assert.deepEqual(
    listProjects()
      .map((project) => project.path)
      .sort(),
    [projA, projB].sort(),
  );

  await setConfig({
    projects: [{ path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'all',
    hiddenProjects: [projB],
  });
  assert.deepEqual(
    listProjects().map((project) => project.path),
    [projA],
  );
});

test('a hidden project stays hidden under its other symlink spelling', async () => {
  // The transcript records the physical path; the tombstone names the link.
  await setConfig({
    projects: [],
    projectVisibility: 'all',
    hiddenProjects: [projLink],
  });
  await install([summary('s1', projA)]);
  assert.deepEqual(listProjects(), []);

  // Claiming the link and the transcript's physical path are one project.
  await setConfig({
    projects: [{ path: projLink, name: 'Link', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  const projects = listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0]?.path, projLink);
  assert.equal(projects[0]?.sessionCount, 1);
});

test('a persisted candidate never becomes a project on its own', async () => {
  await setConfig({ projects: [], projectVisibility: 'manual', hiddenProjects: [] });
  await install([], [projB]);
  assert.deepEqual(listProjects(), []);
  assert.equal(knownProjectPaths().size, 0);
});

test('listSessions drops command-only transcripts and sorts by last prompt', async () => {
  // Creation time must not outrank a newer prompt: the second session was
  // created earlier but prompted more recently.
  await install([
    summary('newer-created-older-prompt', projA, {
      createdAt: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
    summary('older-created-newer-prompt', projA, {
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-03-01T00:00:00.000Z',
    }),
  ]);
  const snapshot = getSnapshot();
  snapshot.sessions.set('command', {
    id: 'command',
    backend: 'claude-code',
    parserVersion: 2,
    file: '/tmp/command.jsonl',
    key: '1:1',
    summary: summary('command', projA, { messageCount: 0 }),
    substantive: false,
  });
  assert.deepEqual(
    listSessions().map((item) => item.id),
    ['older-created-newer-prompt', 'newer-created-older-prompt'],
  );
});

test('a project sorts by its latest prompt, not its latest creation', async () => {
  await setConfig({
    projects: [{ path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  await install([
    summary('s1', projA, {
      createdAt: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
  ]);
  assert.equal(listProjects()[0]?.lastActiveAt, '2026-01-01T00:00:00.000Z');
});

test('sessionsForProject falls back to canonical matching', async () => {
  await install([summary('s1', projA)]);
  assert.deepEqual(
    sessionsForProject(projLink).map((item) => item.id),
    ['s1'],
  );
  assert.deepEqual(
    sessionsForProject(projA).map((item) => item.id),
    ['s1'],
  );
});

test('the async project filter matches merged and symlinked grouping', async () => {
  await setConfig({
    projects: [{ path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
    projectMerges: [{ from: projWt, to: projA }],
  });
  await install([summary('a1', projA), summary('w1', projWt), summary('b1', projB)]);
  const syncIds = sessionsForProject(projA)
    .map((item) => item.id)
    .sort();
  assert.deepEqual((await sessionsForProjectAsync(projA)).map((item) => item.id).sort(), syncIds);
  assert.deepEqual(syncIds, ['a1', 'w1']);
  assert.deepEqual((await sessionsForProjectAsync(projLink)).map((item) => item.id).sort(), ['a1', 'w1']);
  const matching = await projectGroupPathsAsync(projA, [projWt, projLink, projB]);
  assert.deepEqual([...matching].sort(), [projA, projWt, projLink].sort());
});

test('a merged source disappears as a project but its sessions join the target', async () => {
  await setConfig({
    projects: [{ path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
    projectMerges: [{ from: projWt, to: projA }],
  });
  await install([summary('a1', projA), summary('w1', projWt), summary('w2', projWt)]);

  const projects = listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0]?.path, projA);
  assert.equal(projects[0]?.sessionCount, 3);
  assert.deepEqual(
    new Set(projects[0]?.paths),
    new Set([projA, fs.realpathSync(projA), projWt, fs.realpathSync(projWt)]),
  );
  assert.deepEqual(new Set(projects[0]?.mergedSources), new Set([projWt, fs.realpathSync(projWt)]));
  assert.equal(projects[0]?.mergedSourceCount, 1);
  assert.equal(projects[0]?.missingPaths, undefined);
  assert.equal(knownProjectPaths().has(projWt), true);
  // The target has sessions of its own; the source sessions must not be lost to
  // an exact-first shortcut.
  assert.deepEqual(
    sessionsForProject(projA)
      .map((item) => item.id)
      .sort(),
    ['a1', 'w1', 'w2'],
  );
  assert.deepEqual(
    sessionsForProject(projWt)
      .map((item) => item.id)
      .sort(),
    ['a1', 'w1', 'w2'],
  );
});

test('a merge target is an implicit root, but a tombstone still hides the group', async () => {
  await setConfig({
    projects: [],
    projectVisibility: 'manual',
    hiddenProjects: [],
    projectMerges: [{ from: projWt, to: projB }],
  });
  await install([summary('w1', projWt)]);
  const projects = listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0]?.path, projB);
  assert.equal(projects[0]?.sessionCount, 1);

  await setConfig({
    projects: [],
    projectVisibility: 'manual',
    hiddenProjects: [projB],
    projectMerges: [{ from: projWt, to: projB }],
  });
  assert.deepEqual(listProjects(), []);
  assert.equal(knownProjectPaths().size, 0);
});

test('a deleted source still groups its transcript under the target', async () => {
  fs.rmSync(projGone, { recursive: true, force: true });
  await setConfig({
    projects: [{ path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
    projectMerges: [{ from: projGone, to: projA }],
  });
  await install([summary('a1', projA), summary('g1', projGone)]);
  const projects = listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0]?.sessionCount, 2);
  assert.equal(projects[0]?.paths?.includes(projGone), true);
  // The client keeps a merged source's real cwd for a new chat only while the
  // folder exists; a dead worktree must fall back to the target with a notice.
  assert.deepEqual(projects[0]?.missingPaths, [projGone]);
});

test('mergedSources carries every spelling of the source folder', async () => {
  await setConfig({
    projects: [{ path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
    projectMerges: [{ from: projWt, to: projA }],
  });
  await install([summary('a1', projA), summary('w1', projWt), summary('w2', projWtLink)]);

  const project = listProjects()[0];
  const sources = project?.mergedSources ?? [];
  assert.equal(sources.includes(projWt), true);
  assert.equal(sources.includes(projWtLink), true);
  // The canonical folder is included too, so a canonical cost row resolves.
  assert.equal(sources.includes(fs.realpathSync(projWt)), true);
  assert.equal(project?.paths?.includes(fs.realpathSync(projWt)), true);
  // Every spelling is listed, but there is exactly one merged project.
  assert.equal(project?.mergedSourceCount, 1);
});

test('sessionFilePath uses the snapshot and falls back to a targeted lookup', async () => {
  const file = path.join(claude, 'projects', '-tmp-a', 's1.jsonl');
  fs.writeFileSync(file, '');
  await install([summary('s1', projA)]);
  assert.equal(sessionFilePath('s1'), file);

  // The snapshot pointer is trusted until the worker reports the file missing;
  // request paths never probe the filesystem on the main thread.
  fs.rmSync(file);
  assert.equal(sessionFilePath('s1'), file);

  const other = path.join(claude, 'projects', '-tmp-a', 'outside.jsonl');
  fs.writeFileSync(other, '');
  // A session index miss schedules one async probe and returns null; it never
  // scans the corpus synchronously on the request path.
  assert.equal(sessionFilePath('outside'), null);
  const { requestSessionProbe } = await import('./session-index.js');
  await requestSessionProbe('outside', 'claude-code', { reason: 'test' });
  assert.equal(sessionFilePath('outside'), other);
  assert.equal(sessionFilePath('missing'), null);
});

function linkedWorktree(name: string): { repo: string; worktree: string } {
  const repo = path.join(root, `repo-${name}`);
  const git = path.join(repo, '.git');
  const worktree = path.join(repo, '.claude', 'worktrees', 'feature');
  fs.mkdirSync(path.join(git, 'worktrees', 'feature'), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(git, 'worktrees', 'feature')}\n`);
  return { repo, worktree };
}

test('a merge source claim does not rename the target', async () => {
  await setConfig({
    projects: [
      { path: projWt, name: 'Worktree', addedAt: '2026-01-01T00:00:00.000Z' },
      { path: projA, name: 'Main', addedAt: '2026-01-01T00:00:00.000Z' },
    ],
    projectVisibility: 'manual',
    hiddenProjects: [],
    projectMerges: [{ from: projWt, to: projA }],
  });
  await install([summary('w1', projWt)]);

  const projects = listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0]?.path, projA);
  assert.equal(projects[0]?.name, 'Main');
});

test('a linked worktree joins the main checkout as one project', async () => {
  const { repo, worktree } = linkedWorktree('join');
  await setConfig({
    projects: [{ path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  await install([summary('m1', repo), summary('w1', worktree)]);

  const projects = listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0]?.path, repo);
  assert.equal(projects[0]?.name, 'Repo');
  assert.equal(projects[0]?.sessionCount, 2);
  assert.equal(projects[0]?.paths?.includes(worktree), true);
  // Automatic grouping is not a manual merge; the merge UI must not claim one.
  assert.equal(projects[0]?.mergedSources, undefined);
  assert.equal(knownProjectPaths().has(worktree), true);
  assert.deepEqual(
    sessionsForProject(worktree)
      .map((item) => item.id)
      .sort(),
    ['m1', 'w1'],
  );
});

test('a removed worktree does not remove the main checkout', async () => {
  const { repo, worktree } = linkedWorktree('hidden');
  await setConfig({
    projects: [{ path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [worktree],
  });
  await install([summary('m1', repo), summary('w1', worktree)]);

  const projects = listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0]?.path, repo);
  assert.equal(projects[0]?.sessionCount, 2);
});

test('a hidden main checkout hides its worktrees too', async () => {
  const { repo, worktree } = linkedWorktree('hidden-root');
  await setConfig({
    projects: [{ path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [repo],
  });
  await install([summary('m1', repo), summary('w1', worktree)]);

  assert.deepEqual(listProjects(), []);
  assert.equal(knownProjectPaths().has(worktree), false);
});

test('a worktree claim alone shows the main checkout', async () => {
  const { repo, worktree } = linkedWorktree('claim-only');
  await setConfig({
    projects: [{ path: worktree, name: 'Feature', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  await install([]);

  const projects = listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0]?.path, fs.realpathSync(repo));
  assert.equal(projects[0]?.name, path.basename(repo));
  assert.equal(projects[0]?.sessionCount, 0);
  assert.equal(knownProjectPaths().has(worktree), true);
});

test('a worktree claim does not rename or replace the main checkout', async () => {
  const { repo, worktree } = linkedWorktree('claim');
  await setConfig({
    projects: [
      { path: worktree, name: 'Feature', addedAt: '2026-01-01T00:00:00.000Z' },
      { path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' },
    ],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  await install([summary('w1', worktree)]);

  const projects = listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0]?.path, repo);
  assert.equal(projects[0]?.name, 'Repo');
  // The worktree folder still authorizes execution.
  assert.equal(knownProjectPaths().has(worktree), true);
});

test('a deleted worktree spelling is reported missing but stays in the project', async () => {
  const { repo } = linkedWorktree('missing');
  const gone = path.join(repo, '.claude', 'worktrees', 'gone');
  await setConfig({
    projects: [{ path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  await install([summary('m1', repo), summary('g1', gone)]);

  const project = listProjects()[0];
  assert.equal(project?.sessionCount, 2);
  assert.equal(project?.paths?.includes(gone), true);
  // A new chat must not start in the deleted worktree; the client needs the
  // missing spelling to fall back to the main checkout.
  assert.equal(project?.missingPaths?.includes(gone), true);
});

test('a worktree-only project is named by the main checkout', async () => {
  const { repo, worktree } = linkedWorktree('only');
  await setConfig({ projects: [], projectVisibility: 'all', hiddenProjects: [] });
  await install([summary('w1', worktree)]);

  const projects = listProjects();
  assert.equal(projects.length, 1);
  const repoReal = fs.realpathSync(repo);
  assert.equal(projects[0]?.path, repoReal);
  assert.equal(projects[0]?.id, projectIdFor(repoReal));
  assert.equal(projects[0]?.name, path.basename(repo));
  assert.equal(projects[0]?.exists, true);
});

test('a legacy worktree merge does not move the main checkout', async () => {
  const { repo, worktree } = linkedWorktree('legacy');
  await setConfig({
    projects: [],
    projectVisibility: 'all',
    hiddenProjects: [],
    // Recorded before automatic folding: the worktree was its own project.
    projectMerges: [{ from: worktree, to: projB }],
  });
  await install([summary('m1', repo), summary('w1', worktree), summary('b1', projB)]);

  const projects = listProjects();
  const repoProject = projects.find((project) => project.path === repo);
  assert.equal(repoProject?.sessionCount, 2);
  assert.equal(repoProject?.mergedSources, undefined);
  const other = projects.find((project) => project.path === projB);
  assert.equal(other?.sessionCount, 1);
});

test('merging a worktree into its main checkout is a no-op', async () => {
  const { repo, worktree } = linkedWorktree('self');
  await setConfig({
    projects: [{ path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
    projectMerges: [{ from: worktree, to: repo }],
  });
  await install([summary('m1', repo), summary('w1', worktree)]);

  const project = listProjects()[0];
  assert.equal(project?.sessionCount, 2);
  assert.equal(project?.mergedSources, undefined);
});

test('a repository subdirectory stays its own project', async () => {
  const { repo } = linkedWorktree('subdir');
  const sub = path.join(repo, 'packages', 'app');
  fs.mkdirSync(sub, { recursive: true });
  await setConfig({
    projects: [{ path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  await install([summary('m1', repo), summary('s1', sub)]);

  const projects = listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0]?.sessionCount, 1);
  assert.deepEqual(
    sessionsForProject(repo).map((item) => item.id),
    ['m1'],
  );
});
