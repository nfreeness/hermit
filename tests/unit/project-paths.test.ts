import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProjectInfo } from '@hermit/protocol';
import {
  abbreviateHome,
  hasMergedSources,
  mergePartialProjects,
  mergeTargets,
  projectForPath,
  resolveNewChatTarget,
} from '../../web/src/utils/projectPaths.ts';

const project = (over: Partial<ProjectInfo> & { path: string }): ProjectInfo => ({
  id: over.path,
  name: over.path.split('/').pop() ?? over.path,
  sessionCount: 1,
  lastActiveAt: null,
  exists: true,
  ...over,
});

test('a second spelling is not a merged source', () => {
  const linked = project({ path: '/repo/link', paths: ['/repo/link', '/repo/physical'] });
  assert.equal(hasMergedSources(linked), false);
  assert.equal(projectForPath([linked], '/repo/physical')?.path, '/repo/link');
});

test('a target with sources can still receive another source (multi-to-one)', () => {
  const target = project({
    path: '/repo/main',
    paths: ['/repo/main', '/repo/wt-a'],
    mergedSources: ['/repo/wt-a'],
  });
  assert.equal(hasMergedSources(target), true);
  assert.deepEqual(
    mergeTargets([target], '/repo/wt-b').map((item) => item.path),
    ['/repo/main'],
  );
  assert.deepEqual(mergeTargets([target], '/repo/wt-a'), []);
});

test('a live merged source keeps its real cwd for a new chat', () => {
  const target = project({
    path: '/repo/main',
    paths: ['/repo/main', '/repo/wt'],
    mergedSources: ['/repo/wt'],
  });
  assert.deepEqual(resolveNewChatTarget([target], '/repo/wt'), { path: '/repo/wt' });
  assert.deepEqual(resolveNewChatTarget([target], '/repo/main'), { path: '/repo/main' });
});

test('a deleted source falls back to the target and reports the source', () => {
  const target = project({
    path: '/repo/main',
    paths: ['/repo/main', '/repo/wt', '/repo/wt-link'],
    mergedSources: ['/repo/wt', '/repo/wt-link'],
    missingPaths: ['/repo/wt', '/repo/wt-link'],
  });
  assert.deepEqual(resolveNewChatTarget([target], '/repo/wt-link'), {
    path: '/repo/main',
    fallback: { source: '/repo/wt-link', reason: 'missing' },
  });
});

test('the source keeps its cwd when the transcript spelling differs from merge.from', () => {
  const target = project({
    path: '/repo/main',
    paths: ['/repo/main', '/repo/wt', '/repo/physical'],
    mergedSources: ['/repo/wt', '/repo/physical'],
  });
  assert.deepEqual(resolveNewChatTarget([target], '/repo/physical'), { path: '/repo/physical' });
});

test('a live worktree spelling keeps its real cwd for a new chat', () => {
  const worktree = '/repo/main/.claude/worktrees/feat';
  const target = project({ path: '/repo/main', paths: ['/repo/main', worktree] });
  assert.deepEqual(resolveNewChatTarget([target], worktree), { path: worktree });
});

test('a deleted worktree spelling falls back to the project root and reports it', () => {
  const worktree = '/repo/main/.claude/worktrees/gone';
  const target = project({
    path: '/repo/main',
    paths: ['/repo/main', worktree],
    missingPaths: [worktree],
  });
  assert.deepEqual(resolveNewChatTarget([target], worktree), {
    path: '/repo/main',
    fallback: { source: worktree, reason: 'missing' },
  });
});

test('an unknown cwd falls back to the first usable project and reports it', () => {
  const gone = project({ path: '/repo/gone', exists: false });
  const live = project({ path: '/repo/live' });
  assert.deepEqual(resolveNewChatTarget([gone, live], '/repo/unknown'), {
    path: '/repo/live',
    fallback: { source: '/repo/unknown', reason: 'unlisted' },
  });
});

test('no usable project resolves to an empty target', () => {
  const gone = project({ path: '/repo/gone', exists: false });
  assert.deepEqual(resolveNewChatTarget([gone], '/repo/gone'), {
    path: '',
    fallback: { source: '/repo/gone', reason: 'missing' },
  });
  assert.deepEqual(resolveNewChatTarget([], null), { path: '' });
});

test('a partial list drops a source that an incoming group absorbed', () => {
  const stale = project({ path: '/repo/source' });
  const target = project({
    path: '/repo/main',
    paths: ['/repo/main', '/repo/source'],
    mergedSources: ['/repo/source'],
  });
  // `/repo/source` is absent from the partial response because it is now a
  // member spelling of the target; keeping the old root would make first-wins
  // membership render its sessions under the stale project.
  assert.deepEqual(mergePartialProjects([stale], [target]), [target]);
});

test('a partial list keeps rows the scan has not reached yet', () => {
  const early = project({ path: '/repo/early' });
  const late = project({ path: '/repo/late' });
  assert.equal(mergePartialProjects([early, late], [early]).length, 2);
});

test('abbreviateHome shortens only POSIX descendants of the home directory', () => {
  assert.equal(abbreviateHome('/Users/u', '/Users/u'), '~');
  assert.equal(abbreviateHome('/Users/u/', '/Users/u'), '~');
  assert.equal(abbreviateHome('/Users/u/Documents/project', '/Users/u'), '~/Documents/project');
  assert.equal(abbreviateHome('/Users/u/Documents/project', '/Users/u/'), '~/Documents/project');
  assert.equal(abbreviateHome('/Users/u2/a.ts', '/Users/u'), '/Users/u2/a.ts');
  assert.equal(abbreviateHome('/Users/ux', '/Users/u'), '/Users/ux');
  assert.equal(abbreviateHome('/etc/hosts', '/'), '/etc/hosts');
  assert.equal(abbreviateHome('/Users/u/a.ts', ''), '/Users/u/a.ts');
  assert.equal(abbreviateHome('/Users/u/a.ts', null), '/Users/u/a.ts');
  assert.equal(abbreviateHome('/Users/u/a.ts', undefined), '/Users/u/a.ts');
  assert.equal(abbreviateHome('relative/path', '/Users/u'), 'relative/path');
  assert.equal(abbreviateHome('C:\\Users\\u\\project', 'C:\\Users\\u'), 'C:\\Users\\u\\project');
  assert.equal(abbreviateHome('C:/Users/u/project', 'C:/Users/u'), 'C:/Users/u/project');
});
