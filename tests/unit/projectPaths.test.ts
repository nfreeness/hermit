import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProjectInfo } from '@hermit/protocol';
import { resolveNewChatTarget } from '../../web/src/utils/projectPaths.ts';

function project(patch: Partial<ProjectInfo> & { path: string }): ProjectInfo {
  return {
    id: patch.path,
    name: patch.path.split('/').pop() ?? patch.path,
    sessionCount: 0,
    lastActiveAt: null,
    ...patch,
    exists: patch.exists ?? true,
  };
}

test('a live spelling keeps its real cwd', () => {
  const root = project({ path: '/repo' });
  const merged = project({ path: '/repo', paths: ['/repo', '/repo-worktree'] });
  assert.deepEqual(resolveNewChatTarget([root], '/repo'), { path: '/repo' });
  assert.deepEqual(resolveNewChatTarget([merged], '/repo-worktree'), { path: '/repo-worktree' });
});

test('a deleted worktree falls back to the project root and says which cwd was left', () => {
  const merged = project({
    path: '/repo',
    paths: ['/repo', '/repo-worktree'],
    missingPaths: ['/repo-worktree'],
  });
  assert.deepEqual(resolveNewChatTarget([merged], '/repo-worktree'), {
    path: '/repo',
    fallback: { source: '/repo-worktree', reason: 'missing' },
  });
});

test('a project whose root is gone falls back to the first project that exists', () => {
  const gone = project({ path: '/gone', exists: false });
  const live = project({ path: '/live' });
  assert.deepEqual(resolveNewChatTarget([gone, live], '/gone'), {
    path: '/live',
    fallback: { source: '/gone', reason: 'missing' },
  });
});

test('a deleted root keeps a surviving member spelling', () => {
  const merged = project({
    path: '/repo',
    exists: false,
    paths: ['/repo', '/repo-worktree'],
    missingPaths: ['/repo'],
  });
  // The worktree is still a real directory; do not send the user elsewhere.
  assert.deepEqual(resolveNewChatTarget([merged], '/repo-worktree'), { path: '/repo-worktree' });
  // A draft that still names the deleted root lands in that worktree.
  assert.deepEqual(resolveNewChatTarget([merged], '/repo'), {
    path: '/repo-worktree',
    fallback: { source: '/repo', reason: 'missing' },
  });
});

test('a project with no surviving spelling falls back to another project', () => {
  const merged = project({
    path: '/repo',
    exists: false,
    paths: ['/repo', '/repo-worktree'],
    missingPaths: ['/repo', '/repo-worktree'],
  });
  const live = project({ path: '/live' });
  assert.deepEqual(resolveNewChatTarget([merged, live], '/repo'), {
    path: '/live',
    fallback: { source: '/repo', reason: 'missing' },
  });
});

test('an unknown cwd falls back to the first usable project and reports it', () => {
  const gone = project({ path: '/gone', exists: false });
  const live = project({ path: '/live' });
  assert.deepEqual(resolveNewChatTarget([gone, live], '/elsewhere'), {
    path: '/live',
    fallback: { source: '/elsewhere', reason: 'unlisted' },
  });
  assert.deepEqual(resolveNewChatTarget([live], null), { path: '/live' });
});

test('no usable project resolves to an empty target', () => {
  const gone = project({ path: '/gone', exists: false });
  assert.deepEqual(resolveNewChatTarget([gone], '/gone'), {
    path: '',
    fallback: { source: '/gone', reason: 'missing' },
  });
  assert.deepEqual(resolveNewChatTarget([], null), { path: '' });
});
