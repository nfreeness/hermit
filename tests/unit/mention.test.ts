import assert from 'node:assert/strict';
import test from 'node:test';

import type { SessionSummary } from '@hermit/protocol';
import { activeMentionQuery, matchSessionsForMention, projectLabel } from '../../web/src/utils/mention.ts';

test('the trailing @token is active', () => {
  assert.deepEqual(activeMentionQuery('看 @子代理'), { start: 2, query: '子代理' });
  assert.deepEqual(activeMentionQuery('@'), { start: 0, query: '' });
  assert.deepEqual(activeMentionQuery(''), null);
  assert.deepEqual(activeMentionQuery('没有引用'), null);
});

test('spaces belong to the query until a candidate is picked', () => {
  assert.deepEqual(activeMentionQuery('@web src ind'), { start: 0, query: 'web src ind' });
  assert.deepEqual(activeMentionQuery('看 @子代理 说了什么'), { start: 2, query: '子代理 说了什么' });
  assert.equal(activeMentionQuery('@ 子代理'), null);
  assert.equal(activeMentionQuery('@a@b'), null);
});

test('an email-like @ does not open the panel', () => {
  assert.equal(activeMentionQuery('me@example.com'), null);
  assert.equal(activeMentionQuery('mail: user.name+tag@host'), null);
  assert.deepEqual(activeMentionQuery('你好@会话'), { start: 2, query: '会话' });
});

function session(partial: Partial<SessionSummary> & Pick<SessionSummary, 'id' | 'title'>): SessionSummary {
  const defaults: SessionSummary = {
    id: '',
    title: '',
    projectId: 'p1',
    projectPath: '/work/hermit',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 0,
  };
  return { ...defaults, ...partial };
}

test('session candidates exclude self and archived sessions', () => {
  const sessions = [
    session({ id: 'self', title: '当前' }),
    session({ id: 'archived', title: '旧会话', archivedAt: '2026-11-01T00:00:00.000Z' }),
    session({ id: 'other', title: '子代理样式' }),
  ];
  assert.deepEqual(
    matchSessionsForMention(sessions, '', { currentSessionId: 'self', currentProjectPath: '/work/hermit' }).map(
      (entry) => entry.id,
    ),
    ['other'],
  );
});

test('ranking prefers this project, then title match, then recency', () => {
  const sessions = [
    session({
      id: 'elsewhere',
      title: '子代理样式',
      projectPath: '/work/other',
      updatedAt: '2026-11-20T00:00:00.000Z',
    }),
    session({ id: 'local-old', title: '子代理与后台任务', updatedAt: '2026-11-02T00:00:00.000Z' }),
    session({ id: 'local-new', title: '后台任务', updatedAt: '2026-11-10T00:00:00.000Z' }),
  ];
  assert.deepEqual(
    matchSessionsForMention(sessions, '后台', {
      currentSessionId: null,
      currentProjectPath: '/work/hermit',
    }).map((entry) => entry.id),
    ['local-new', 'local-old'],
  );
  assert.deepEqual(
    matchSessionsForMention(sessions, '子代理', {
      currentSessionId: null,
      currentProjectPath: '/work/hermit',
    }).map((entry) => entry.id),
    ['local-old', 'elsewhere'],
  );
});

test('project labels use the last path segment', () => {
  assert.equal(projectLabel('/Users/kks/Projects/Hermit'), 'Hermit');
  assert.equal(projectLabel('/'), '/');
});

test('spaced session queries match the title', () => {
  const sessions = [session({ id: 'a', title: '会话引用功能与样式实作' })];
  assert.deepEqual(
    matchSessionsForMention(sessions, '引用 实作', { currentSessionId: null, currentProjectPath: null }).map(
      (entry) => entry.id,
    ),
    ['a'],
  );
});
