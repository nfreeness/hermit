import assert from 'node:assert/strict';
import test from 'node:test';

import type { ProjectInfo, SessionSummary } from '@hermit/protocol';
import {
  activityBucket,
  activitySessionOrder,
  buildActivitySections,
} from '../../web/src/components/sidebar/grouping.ts';

const NOW = Date.parse('2026-11-14T12:00:00.000Z');
const ZONE = 'UTC';

const project: ProjectInfo = {
  id: 'p1',
  path: '/work/hermit',
  name: 'Hermit',
  sessionCount: 4,
  lastActiveAt: null,
  exists: true,
};

function session(id: string, updatedAt: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    projectId: project.id,
    projectPath: project.path,
    title: id,
    createdAt: updatedAt,
    updatedAt,
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 0,
    ...extra,
  };
}

test('activity buckets follow calendar days in the given zone', () => {
  assert.equal(activityBucket('2026-11-14T08:00:00.000Z', NOW, ZONE), 'today');
  assert.equal(activityBucket('2026-11-13T08:00:00.000Z', NOW, ZONE), 'yesterday');
  assert.equal(activityBucket('2026-11-10T08:00:00.000Z', NOW, ZONE), 'week');
  // Seven days back is still inside the window; eight is hidden.
  assert.equal(activityBucket('2026-11-07T08:00:00.000Z', NOW, ZONE), 'week');
  assert.equal(activityBucket('2026-11-06T08:00:00.000Z', NOW, ZONE), null);
  // A clock-skewed future row reads as today instead of inventing a group.
  assert.equal(activityBucket('2026-11-16T08:00:00.000Z', NOW, ZONE), 'today');
});

test('the zone decides which calendar day a timestamp belongs to', () => {
  // 16:30 UTC is already the next day in Shanghai.
  const shanghaiNow = Date.parse('2026-11-14T16:30:00.000Z');
  assert.equal(activityBucket('2026-11-14T17:00:00.000Z', shanghaiNow, 'Asia/Shanghai'), 'today');
  assert.equal(activityBucket('2026-11-14T15:00:00.000Z', shanghaiNow, 'Asia/Shanghai'), 'yesterday');
});

test('missing and invalid timestamps fall out of the activity view', () => {
  assert.equal(activityBucket(null, NOW, ZONE), null);
  assert.equal(activityBucket(undefined, NOW, ZONE), null);
  assert.equal(activityBucket('not a date', NOW, ZONE), null);
});

test('a running conversation appears only under running, even when updated today', () => {
  const sections = buildActivitySections({
    projects: [project],
    sessions: [session('live', '2026-11-14T08:00:00.000Z'), session('idle', '2026-11-14T09:00:00.000Z')],
    runningSessionIds: new Set(['live']),
    nowMs: NOW,
    timeZone: ZONE,
  });

  assert.deepEqual(
    sections.map((section) => [section.bucket, section.sessions.map((item) => item.id)]),
    [
      ['running', ['live']],
      ['today', ['idle']],
      ['yesterday', []],
      ['week', []],
    ],
  );
});

test('the running bucket reads only the resolved running set, not the legacy summary flag', () => {
  const sections = buildActivitySections({
    projects: [project],
    sessions: [
      session('legacy-flag', '2026-11-14T08:00:00.000Z', { running: true }),
      session('resolved-running', '2026-11-14T07:00:00.000Z', {
        control: { holder: 'background', phase: 'running', action: 'stop', revision: 'r1' },
      }),
    ],
    // `legacy-flag` is not in the set even though its own flag is true; the
    // resolved control member is.
    runningSessionIds: new Set(['resolved-running']),
    nowMs: NOW,
    timeZone: ZONE,
  });

  assert.deepEqual(
    sections.map((section) => [section.bucket, section.sessions.map((item) => item.id)]),
    [
      ['running', ['resolved-running']],
      ['today', ['legacy-flag']],
      ['yesterday', []],
      ['week', []],
    ],
  );
});

test('archived and out-of-range sessions stay out; pinning does not make a group', () => {
  const sections = buildActivitySections({
    projects: [project],
    sessions: [
      session('pinned', '2026-11-14T08:00:00.000Z', { pinnedAt: '2026-11-01T00:00:00.000Z' }),
      session('archived', '2026-11-14T09:00:00.000Z', { archivedAt: '2026-11-14T09:30:00.000Z' }),
      session('old', '2026-10-01T09:00:00.000Z'),
    ],
    runningSessionIds: new Set(),
    nowMs: NOW,
    timeZone: ZONE,
  });

  const today = sections.find((section) => section.bucket === 'today');
  assert.deepEqual(
    today?.sessions.map((item) => item.id),
    ['pinned'],
  );
  assert.equal(
    sections.some((section) => section.sessions.some((item) => item.id === 'archived')),
    false,
  );
  assert.equal(
    sections.some((section) => section.sessions.some((item) => item.id === 'old')),
    false,
  );
});

test('rows are newest first inside a bucket and duplicate ids collapse', () => {
  const sections = buildActivitySections({
    projects: [project],
    sessions: [
      session('a', '2026-11-14T07:00:00.000Z'),
      session('b', '2026-11-14T10:00:00.000Z'),
      session('a', '2026-11-14T09:00:00.000Z'),
    ],
    runningSessionIds: new Set(),
    nowMs: NOW,
    timeZone: ZONE,
  });

  const today = sections.find((section) => section.bucket === 'today');
  assert.deepEqual(
    today?.sessions.map((item) => item.id),
    ['b', 'a'],
  );
  assert.equal(today?.sessions.find((item) => item.id === 'a')?.updatedAt, '2026-11-14T09:00:00.000Z');
});

test('a transcript from a project the sidebar does not list is dropped', () => {
  const sections = buildActivitySections({
    projects: [project],
    sessions: [
      session('known', '2026-11-14T08:00:00.000Z'),
      session('elsewhere', '2026-11-14T09:00:00.000Z', { projectPath: '/tmp/other' }),
    ],
    runningSessionIds: new Set(),
    nowMs: NOW,
    timeZone: ZONE,
  });

  const today = sections.find((section) => section.bucket === 'today');
  assert.deepEqual(
    today?.sessions.map((item) => item.id),
    ['known'],
  );
});

test('the flattened order follows the rendered sections', () => {
  const sections = buildActivitySections({
    projects: [project],
    sessions: [
      session('live', '2026-11-10T08:00:00.000Z'),
      session('today-new', '2026-11-14T10:00:00.000Z'),
      session('today-old', '2026-11-14T07:00:00.000Z'),
      session('yesterday', '2026-11-13T08:00:00.000Z'),
      session('week', '2026-11-10T08:00:00.000Z'),
    ],
    runningSessionIds: new Set(['live']),
    nowMs: NOW,
    timeZone: ZONE,
  });

  assert.deepEqual(
    activitySessionOrder(sections).map((item) => item.id),
    ['live', 'today-new', 'today-old', 'yesterday', 'week'],
  );
});
