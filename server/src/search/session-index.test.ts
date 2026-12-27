import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';
import type { SearchDoc, SearchUnit } from './session-search.js';
import type { ReadModelSession } from '../read-model/model.js';

/**
 * `searchSessions` is a thin filter over the read model. It must return exactly
 * what `searchDocs` returns for the visible, non-archived subset — no second
 * scoring implementation and no text from a project the sidebar hides.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-search-index-'));
const projA = path.join(root, 'proj-a');
const projB = path.join(root, 'proj-b');
const configFile = path.join(root, 'config.json');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
fs.mkdirSync(path.join(root, 'state'), { recursive: true });
fs.mkdirSync(projA, { recursive: true });
fs.mkdirSync(projB, { recursive: true });
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

const { searchSessions } = await import('./session-index.js');
// The model resolves session files through the registry; register Claude Code.
await import('../claude/backend.js');
const { searchDocs } = await import('./session-search.js');
const { replaceSnapshot, resetSnapshot, getSnapshot, ensureLayoutReady } = await import('../read-model/model.js');
const { setArchived, setPinned } = await import('../state/app-state.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function summary(id: string, projectPath: string): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath,
    title: `title ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 10,
    goal: null,
    context: null,
  };
}

function units(id: string, text: string): SearchUnit[] {
  return [{ id: `user:${id}`, itemId: id, role: 'user', timestamp: null, text }];
}

async function install(): Promise<void> {
  resetSnapshot();
  const sessions = new Map<string, ReadModelSession>();
  const add = (id: string, projectPath: string, text: string | null): void => {
    sessions.set(id, {
      id,
      backend: 'claude-code',
      parserVersion: 1,
      file: path.join(root, 'claude', 'projects', '-tmp', `${id}.jsonl`),
      key: '1:10',
      summary: summary(id, projectPath),
      substantive: true,
      ...(text ? { units: units(id, text) } : {}),
    });
  };
  add('s1', projA, 'alpha beta');
  add('s2', projA, 'alpha archived');
  add('s3', projB, 'alpha hidden');
  add('s4', projA, null);
  replaceSnapshot({
    sessions,
    discoveredPaths: new Set([projA, projB]),
    builtAt: null,
  });
  await ensureLayoutReady();
}

test('searchSessions equals searchDocs over visible, non-archived sessions', async () => {
  await install();
  await setArchived('s2', true);
  await setPinned('s1', false);

  const result = searchSessions('alpha');
  assert.deepEqual(
    result.groups.map((group) => group.session.id),
    ['s1'],
  );
  assert.equal(result.totalGroups, 1);

  const docs: SearchDoc[] = [
    {
      sessionId: 's1',
      projectId: 'p',
      projectPath: projA,
      title: 'title s1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      units: units('s1', 'alpha beta'),
    },
  ];
  const direct = searchDocs(docs, 'alpha');
  assert.deepEqual(result.groups, direct.groups);
  assert.deepEqual(result.terms, direct.terms);
  assert.equal(result.totalGroups, direct.totalGroups);
  assert.equal(result.truncated, direct.truncated);
});

test('searchSessions merges pin state that is not part of the projection', async () => {
  await install();
  await setPinned('s1', true);
  const result = searchSessions('alpha');
  assert.equal(result.groups.length, 1);
  assert.equal(typeof result.groups[0]?.session.pinnedAt, 'string');
  await setPinned('s1', false);
});

test('collected-but-empty text still lets the title match', async () => {
  await install();
  // `undefined` means text was never collected; `[]` means it was collected
  // and the transcript has no body text. The title must still be searchable.
  getSnapshot().sessions.get('s4')!.units = [];
  const byTitle = searchSessions('s4');
  assert.deepEqual(
    byTitle.groups.map((group) => group.session.id),
    ['s4'],
  );
  // And an empty body must not manufacture a match on content.
  assert.deepEqual(
    searchSessions('alpha').groups.map((group) => group.session.id),
    ['s1'],
  );
});
