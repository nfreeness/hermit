import assert from 'node:assert/strict';
import test from 'node:test';

import type { ProjectInfo, SidebarSection } from '@hermit/protocol';
import {
  arrivalStateMatches,
  newSessionIds,
  planSidebarAction,
  resolveArrivalTarget,
} from '../../web/src/components/sidebar/motion.ts';

function project(id: string, projectPath: string, extra: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    id,
    path: projectPath,
    name: id,
    sessionCount: 0,
    lastActiveAt: null,
    exists: true,
    ...extra,
  };
}

function section(id: string, sessionIds: string[]): SidebarSection {
  return { id, name: id, sessionIds };
}

test('action precheck skips no-ops and keeps activity pinning still', () => {
  const idle = { id: 's1', projectPath: '/p', pinnedAt: undefined, archivedAt: undefined };
  const pinned = { ...idle, pinnedAt: '2026-12-01T00:00:00.000Z' };
  const archived = { ...idle, archivedAt: '2026-12-02T00:00:00.000Z' };

  assert.deepEqual(planSidebarAction(idle, 'pin', 'projects'), { valid: true, leave: true, arrival: true });
  assert.deepEqual(planSidebarAction(pinned, 'unpin', 'projects'), { valid: true, leave: true, arrival: true });
  assert.deepEqual(planSidebarAction(idle, 'archive', 'projects'), { valid: true, leave: true, arrival: false });

  // Repeated or contradictory clicks are no-ops: no ghost, no arrival target.
  assert.deepEqual(planSidebarAction(pinned, 'pin', 'projects'), { valid: false, leave: false, arrival: false });
  assert.deepEqual(planSidebarAction(idle, 'unpin', 'projects'), { valid: false, leave: false, arrival: false });
  assert.deepEqual(planSidebarAction(archived, 'pin', 'projects'), { valid: false, leave: false, arrival: false });
  assert.deepEqual(planSidebarAction(archived, 'unpin', 'projects'), { valid: false, leave: false, arrival: false });
  assert.deepEqual(planSidebarAction(archived, 'archive', 'projects'), { valid: false, leave: false, arrival: false });

  // Activity keeps a pinned row in its time bucket; only archiving removes it.
  assert.deepEqual(planSidebarAction(idle, 'pin', 'activity'), { valid: true, leave: false, arrival: false });
  assert.deepEqual(planSidebarAction(pinned, 'unpin', 'activity'), { valid: true, leave: false, arrival: false });
  assert.deepEqual(planSidebarAction(idle, 'archive', 'activity'), { valid: true, leave: true, arrival: false });
});

test('expected arrival state matches the committed snapshot and clears rollbacks', () => {
  const pinned = { pinnedAt: '2026-12-01T00:00:00.000Z', archivedAt: undefined };
  const idle = { pinnedAt: undefined, archivedAt: undefined };
  const archived = { pinnedAt: '2026-12-01T00:00:00.000Z', archivedAt: '2026-12-02T00:00:00.000Z' };

  assert.equal(arrivalStateMatches(pinned, 'pin'), true);
  assert.equal(arrivalStateMatches(idle, 'unpin'), true);
  // A pin that failed and rolled back no longer matches; an unpin that did not
  // commit yet still carries pinnedAt.
  assert.equal(arrivalStateMatches(idle, 'pin'), false);
  assert.equal(arrivalStateMatches(pinned, 'unpin'), false);
  assert.equal(arrivalStateMatches(archived, 'pin'), false);
  assert.equal(arrivalStateMatches(archived, 'unpin'), false);
  assert.equal(arrivalStateMatches(null, 'pin'), false);
  assert.equal(arrivalStateMatches(undefined, 'unpin'), false);
});

test('arrival targets describe the destination section without building selectors', () => {
  const projects = [
    project('p1', '/work/app'),
    project('p2', '/work/hermit', { paths: ['/work/hermit', '/work/hermit-member'] }),
  ];
  const sections = [section('sec-1', ['s1', 's2'])];
  const base = { mode: 'projects' as const, sections, projects };
  const idle = { id: 's9', projectPath: '/work/app', pinnedAt: undefined, archivedAt: undefined };
  const pinned = { ...idle, pinnedAt: '2026-12-01T00:00:00.000Z' };

  assert.deepEqual(resolveArrivalTarget({ ...base, action: 'pin', session: pinned }), { kind: 'pinned' });

  const inSection = { ...idle, id: 's2' };
  assert.deepEqual(resolveArrivalTarget({ ...base, action: 'unpin', session: inSection }), {
    kind: 'section',
    id: 'sec-1',
  });

  assert.deepEqual(resolveArrivalTarget({ ...base, action: 'unpin', session: idle }), {
    kind: 'project',
    path: '/work/app',
  });

  // A merged source resolves to its project root group.
  const member = { ...idle, projectPath: '/work/hermit-member' };
  assert.deepEqual(resolveArrivalTarget({ ...base, action: 'unpin', session: member }), {
    kind: 'project',
    path: '/work/hermit',
  });

  // A closed projects block unmounts its groups; the visible fallback is the
  // projects section head.
  assert.deepEqual(resolveArrivalTarget({ ...base, action: 'unpin', session: idle, projectsMounted: false }), {
    kind: 'projects',
  });

  // No reachable target: activity hides the entry, archived rows leave the
  // list, an unknown project is not in the view, and a stale action state does
  // not match.
  assert.equal(resolveArrivalTarget({ ...base, mode: 'activity', action: 'unpin', session: idle }), null);
  assert.equal(
    resolveArrivalTarget({ ...base, action: 'pin', session: { ...pinned, archivedAt: '2026-12-02T00:00:00.000Z' } }),
    null,
  );
  assert.equal(
    resolveArrivalTarget({ ...base, action: 'unpin', session: { ...idle, projectPath: '/work/unknown' } }),
    null,
  );
  assert.equal(resolveArrivalTarget({ ...base, action: 'pin', session: idle }), null);
  assert.equal(resolveArrivalTarget({ ...base, action: 'unpin', session: pinned }), null);
  assert.equal(resolveArrivalTarget({ ...base, action: 'unpin', session: null }), null);
  assert.equal(
    resolveArrivalTarget({
      ...base,
      action: 'unpin',
      session: { ...idle, projectPath: undefined as unknown as string },
    }),
    null,
  );
});

test('show-all only animates rows that were not part of the compact preview', () => {
  const previous = new Set(['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(newSessionIds(previous, ['a', 'b', 'c', 'd', 'e', 'f', 'g']), ['f', 'g']);
  assert.deepEqual(newSessionIds(previous, ['a', 'b', 'c', 'd', 'e']), []);
  // Rendered order is kept and duplicate or empty ids are ignored.
  assert.deepEqual(newSessionIds(new Set(['a']), ['b', '', 'a', 'b', 'c', 'c']), ['b', 'c']);
  assert.deepEqual(newSessionIds(new Set(), ['x', 'y']), ['x', 'y']);
});
