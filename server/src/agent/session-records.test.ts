import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';
import type { SessionState } from '../state/app-state.js';
import { sessionOriginSummary, withOriginRecords } from './session-records.js';

function transcriptSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's1',
    projectId: 'p1',
    projectPath: '/repo',
    backend: 'claude-code',
    title: '真实标题',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 100,
    ...overrides,
  };
}

function originState(overrides: Partial<SessionState> = {}): SessionState {
  return {
    origin: 'run',
    backend: 'claude-code',
    projectPath: '/repo',
    titleSeed: '  修一下 <tag>标题</tag>  ',
    createdAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

test('a run origin record supplies a summary before any transcript exists', () => {
  const summary = sessionOriginSummary('s-new', originState());
  assert.ok(summary);
  assert.equal(summary.id, 's-new');
  assert.equal(summary.projectPath, '/repo');
  assert.equal(summary.title, '修一下 标题');
  assert.equal(summary.createdAt, '2026-01-02T00:00:00.000Z');
  assert.equal(summary.updatedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(summary.messageCount, 0);
  assert.equal(summary.backend, 'claude-code');
  assert.equal(summary.size, 0);
  // An empty seed is allowed: the client supplies its localized placeholder.
  assert.equal(sessionOriginSummary('s-empty', originState({ titleSeed: '' }))?.title, '');
});

test('a record without a project directory cannot become a summary', () => {
  assert.equal(sessionOriginSummary('s-bad', originState({ projectPath: undefined })), null);
});

test('an origin summary carries the adopting run id only when the record has one', () => {
  assert.equal(sessionOriginSummary('s-no-run', originState())?.originRunId, undefined);
  const summary = sessionOriginSummary('s-run', originState({ originRunId: 'run-42' } as Partial<SessionState>));
  assert.equal(summary?.originRunId, 'run-42');
  const merged = withOriginRecords([], {
    's-run': originState({ originRunId: 'run-42' } as Partial<SessionState>),
  });
  assert.equal(merged[0]?.originRunId, 'run-42');
});

test('origin records are merged in, but a transcript with the same id wins', () => {
  const states: Record<string, SessionState> = {
    s1: originState({ titleSeed: '旧种子' }),
    s2: originState({ projectPath: '/other', titleSeed: '第二条' }),
    // Unrelated Hermit state (pin, mode) is not a session record.
    s3: { backend: 'codex' },
  };
  const merged = withOriginRecords([transcriptSummary()], states);
  assert.deepEqual(
    merged.map((session) => session.id),
    ['s1', 's2'],
  );
  assert.equal(merged[0].title, '真实标题');
  assert.equal(merged[1].title, '第二条');
  assert.equal(merged[1].projectPath, '/other');
});

test('project filtering applies only to origin records', () => {
  const states: Record<string, SessionState> = {
    s1: originState({ projectPath: '/repo' }),
    s2: originState({ projectPath: '/repo-merged' }),
    s3: originState({ projectPath: '/elsewhere' }),
  };
  const allowed = new Set(['/repo', '/repo-merged']);
  const merged = withOriginRecords([], states, (projectPath) => allowed.has(projectPath));
  assert.deepEqual(
    merged.map((session) => session.id),
    ['s1', 's2'],
  );
});

test('a long seed follows the shared title rule', () => {
  const long = '长'.repeat(70);
  const title = sessionOriginSummary('s-long', originState({ titleSeed: long }))?.title ?? '';
  assert.equal(title, `${'长'.repeat(60)}…`);
});

test('title truncation counts code points so emoji are never split', () => {
  const emoji = '😀';
  const title = sessionOriginSummary('s-emoji', originState({ titleSeed: emoji.repeat(61) }))?.title ?? '';
  assert.equal(title, `${emoji.repeat(60)}…`);
  assert.equal(title.includes('�'), false);
});
