import assert from 'node:assert/strict';
import test from 'node:test';

import type { ProjectInfo, SessionSummary } from '@hermit/protocol';
import { SIDEBAR_BLOCK_PINNED, SIDEBAR_BLOCK_PROJECTS } from '@hermit/protocol';
import { buildSidebarSections, orderSidebarBlocks } from '../../web/src/components/sidebar/grouping.ts';

function project(path: string, name: string): ProjectInfo {
  return { id: path, path, name, sessionCount: 0, lastActiveAt: null, exists: true };
}

function session(
  id: string,
  projectPath: string,
  createdAt: string,
  updatedAt: string,
  extra: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    projectId: projectPath,
    projectPath,
    title: id,
    createdAt,
    updatedAt,
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 0,
    ...extra,
  };
}

test('the project view sorts by last prompt, not creation time', () => {
  const sections = buildSidebarSections({
    projects: [project('/work/hermit', 'Hermit')],
    sessions: [
      session('newer-created-older-prompt', '/work/hermit', '2026-03-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
      session('older-created-newer-prompt', '/work/hermit', '2026-01-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
    ],
  });

  assert.deepEqual(
    sections.projects[0]?.sessions.map((item) => item.id),
    ['older-created-newer-prompt', 'newer-created-older-prompt'],
  );
});

test('duplicate transcript ids collapse to the newest prompt', () => {
  const sections = buildSidebarSections({
    projects: [project('/work/hermit', 'Hermit'), project('/work/alias', 'Alias')],
    sessions: [
      session('same', '/work/hermit', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
      session('same', '/work/hermit', '2026-03-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
    ],
  });

  const rows = sections.projects.flatMap((section) => section.sessions);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.updatedAt, '2026-02-01T00:00:00.000Z');
});

test('projects without lastActiveAt fall back to their newest prompt', () => {
  const sections = buildSidebarSections({
    projects: [project('/work/a', 'A'), project('/work/b', 'B')],
    sessions: [
      // A was created later but prompted earlier.
      session('a', '/work/a', '2026-03-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
      session('b', '/work/b', '2026-01-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
    ],
  });

  assert.deepEqual(
    sections.projects.map((section) => section.project.path),
    ['/work/b', '/work/a'],
  );
});

test('manual mode follows the saved order and keeps new sessions on top', () => {
  const sections = buildSidebarSections({
    projects: [project('/work/hermit', 'Hermit')],
    sessions: [
      session('ranked-second', '/work/hermit', '2026-01-01T00:00:00.000Z', '2026-03-05T00:00:00.000Z'),
      session('ranked-first', '/work/hermit', '2026-01-01T00:00:00.000Z', '2026-03-04T00:00:00.000Z'),
      session('new-older', '/work/hermit', '2026-02-01T00:00:00.000Z', '2026-03-03T00:00:00.000Z'),
      session('new-newer', '/work/hermit', '2026-03-01T00:00:00.000Z', '2026-03-02T00:00:00.000Z'),
    ],
    sessionSortMode: 'manual',
    projectSessionOrder: { '/work/hermit': ['ranked-first', 'ranked-second'] },
  });

  // Unranked newcomers sit above the curated block, newest creation first.
  assert.deepEqual(
    sections.projects[0]?.sessions.map((item) => item.id),
    ['new-newer', 'new-older', 'ranked-first', 'ranked-second'],
  );
});

test('manual mode without a saved order keeps the recency order', () => {
  const sections = buildSidebarSections({
    projects: [project('/work/hermit', 'Hermit')],
    sessions: [
      session('older-prompt', '/work/hermit', '2026-03-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
      session('newer-prompt', '/work/hermit', '2026-01-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
    ],
    sessionSortMode: 'manual',
  });

  assert.deepEqual(
    sections.projects[0]?.sessions.map((item) => item.id),
    ['newer-prompt', 'older-prompt'],
  );
});

test('a section owns its members and keeps membership order in either mode', () => {
  const input = {
    projects: [project('/work/hermit', 'Hermit')],
    sessions: [
      session('a', '/work/hermit', '2026-01-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
      session('b', '/work/hermit', '2026-02-01T00:00:00.000Z', '2026-03-02T00:00:00.000Z'),
      session('c', '/work/hermit', '2026-03-01T00:00:00.000Z', '2026-03-03T00:00:00.000Z'),
    ],
    projectSessionOrder: { '/work/hermit': ['c', 'b', 'a'] },
    sidebarSections: [{ id: 'todo', name: 'Todo', sessionIds: ['a', 'c'] }],
  };

  for (const mode of ['updated', 'manual'] as const) {
    const sections = buildSidebarSections({ ...input, sessionSortMode: mode });
    assert.deepEqual(
      sections.customSections[0]?.sessions.map((item) => item.id),
      ['a', 'c'],
    );
    assert.deepEqual(
      sections.projects[0]?.sessions.map((item) => item.id),
      ['b'],
    );
  }
});

test('pinned wins over a section and archived members stay out', () => {
  const sections = buildSidebarSections({
    projects: [project('/work/hermit', 'Hermit')],
    sessions: [
      session('pinned', '/work/hermit', '2026-01-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', {
        pinnedAt: '2026-03-02T00:00:00.000Z',
      }),
      session('archived', '/work/hermit', '2026-01-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', {
        archivedAt: '2026-03-02T00:00:00.000Z',
      }),
      session('member', '/work/hermit', '2026-01-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
    ],
    sidebarSections: [
      {
        id: 'todo',
        name: 'Todo',
        sessionIds: ['stale-id-does-not-exist', 'pinned', 'archived', 'member'],
      },
    ],
  });

  assert.deepEqual(
    sections.pinned.map((item) => item.id),
    ['pinned'],
  );
  assert.deepEqual(
    sections.customSections[0]?.sessions.map((item) => item.id),
    ['member'],
  );
  assert.deepEqual(sections.projects[0]?.sessions, []);
  // Empty sections still render so their header menu stays reachable.
  assert.deepEqual(
    sections.customSections.map((section) => section.name),
    ['Todo'],
  );
});

test('top-level blocks resolve in the saved order for rendering and shortcuts', () => {
  const sections = buildSidebarSections({
    projects: [project('/work/hermit', 'Hermit')],
    sessions: [
      session('pinned-one', '/work/hermit', '2026-01-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', {
        pinnedAt: '2026-03-01T00:00:00.000Z',
      }),
      session('member', '/work/hermit', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
      session('project-one', '/work/hermit', '2026-01-01T00:00:00.000Z', '2026-01-15T00:00:00.000Z'),
    ],
    sidebarSections: [{ id: 'todo', name: 'Todo', sessionIds: ['member'] }],
  });

  const blocks = orderSidebarBlocks(sections, [SIDEBAR_BLOCK_PROJECTS, 'todo', SIDEBAR_BLOCK_PINNED]);
  assert.deepEqual(
    blocks.map((block) => block.id),
    [SIDEBAR_BLOCK_PROJECTS, 'todo', SIDEBAR_BLOCK_PINNED],
  );
  // Flattening follows the same blocks, so ⌘1–3 match the visible rows.
  assert.deepEqual(
    blocks.flatMap((block) => {
      if (block.kind === 'pinned') return block.sessions.map((item) => item.id);
      if (block.kind === 'section') return block.section.sessions.map((item) => item.id);
      return block.projects.flatMap((item) => item.sessions.map((session) => session.id));
    }),
    ['project-one', 'member', 'pinned-one'],
  );
});

test('an unknown saved block order falls back to 置顶, sections, then 项目', () => {
  const sections = buildSidebarSections({
    projects: [project('/work/hermit', 'Hermit')],
    sessions: [session('x', '/work/hermit', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')],
    sidebarSections: [{ id: 'todo', name: 'Todo', sessionIds: [] }],
  });
  assert.deepEqual(
    orderSidebarBlocks(sections, ['gone', 'todo', 'todo']).map((block) => block.id),
    [SIDEBAR_BLOCK_PINNED, 'todo', SIDEBAR_BLOCK_PROJECTS],
  );
});
