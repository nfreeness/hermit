import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionControl, SessionSummary } from '@hermit/protocol';
import { mergeSummaryFromSnapshot, stripStateDerivedFields, type TranscriptDynamicSnapshot } from './detail-merge.js';

const control: SessionControl = {
  holder: 'external',
  phase: 'running',
  revision: 'external:running:1',
};

function summary(withControl: boolean): SessionSummary {
  return {
    id: 'sess-1',
    backend: 'claude-code',
    projectId: 'project-1',
    projectPath: '/repo',
    title: 'Session',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 10,
    ...(withControl ? { control } : {}),
  };
}

function snapshot(
  controlValue: SessionControl | null | undefined,
  state: TranscriptDynamicSnapshot['state'] = {},
): TranscriptDynamicSnapshot {
  return {
    state,
    external: null,
    run: { isWorking: false, isRunning: false, runStartedAt: null, sessionActivity: null, taskSnapshot: null },
    promptBinding: null,
    liveActivity: null,
    taskInventory: null,
    projectionListed: true,
    originSummary: null,
    live: false,
    ownerStartedAt: null,
    recordedBackend: null,
    ...(controlValue !== undefined ? { control: controlValue } : {}),
  };
}

test('mergeSummaryFromSnapshot overlays live control and clears a stale one', () => {
  const base = summary(false);
  const withControl = mergeSummaryFromSnapshot(base, snapshot(control), false);
  assert.deepEqual(withControl.control, control);
  assert.equal('control' in base, false, 'base summary is not mutated');

  const cleared = mergeSummaryFromSnapshot(withControl, snapshot(null), false);
  assert.equal('control' in cleared, false);
  const omitted = mergeSummaryFromSnapshot(withControl, snapshot(undefined), false);
  assert.equal('control' in omitted, false);
});

test('mergeSummaryFromSnapshot overlays originRunId from state and strips a stale base value', () => {
  const base = summary(false);
  const withOrigin = mergeSummaryFromSnapshot(base, snapshot(undefined, { originRunId: 'run-9' }), false);
  assert.equal(withOrigin.originRunId, 'run-9');
  assert.equal('originRunId' in base, false);

  const cleared = mergeSummaryFromSnapshot(withOrigin, snapshot(undefined, {}), false);
  assert.equal('originRunId' in cleared, false);
  assert.equal('originRunId' in withOrigin, true, 'base summary is not mutated');

  const stale = { ...base, originRunId: 'run-old' } as SessionSummary;
  assert.equal('originRunId' in stripStateDerivedFields(stale), false);
  assert.equal('originRunId' in mergeSummaryFromSnapshot(stale, snapshot(undefined, {}), false), false);
});
