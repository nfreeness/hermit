import assert from 'node:assert/strict';
import test from 'node:test';
import {
  closingAnswerKey,
  defaultGroupBodyOpen,
  defaultTurnOpen,
  foldableGroup,
  groupBodyOpen,
  isProcessGroup,
  turnPresentation,
} from '../../web/src/state/turnFold.ts';
import type { FoldableGroupFacts } from '../../web/src/state/turnFold.ts';

/**
 * The settings copy is the contract: the three levels are one axis of default
 * expansion. 简洁 folds the running turn to its status line and keeps group
 * bodies closed; 标准 opens only the live group's body while running, opens
 * every body with a reading cap once the turn is open for reading, and folds
 * the finished turn; 详细 opens the group bodies without a cap and keeps the
 * finished turn open. Every level can be folded by hand. Manual folding is the
 * component's state, not this rule.
 */

test('concise folds a running turn and keeps group bodies closed', () => {
  const policy = turnPresentation('concise');
  assert.equal(policy.liveOpen, false);
  assert.equal(policy.finishedOpen, false);
  assert.equal(policy.groupBodiesOpen, false);
  assert.equal(policy.liveGroupBodiesOnly, false);
  assert.equal(policy.groupBodiesCapped, true);
  assert.equal(policy.thinkingPreview, false);
  assert.equal(policy.liveDetail, false);
});

test('standard opens only the live group while running and folds it when finished', () => {
  const policy = turnPresentation('standard');
  assert.equal(policy.liveOpen, true);
  assert.equal(policy.finishedOpen, false);
  assert.equal(policy.groupBodiesOpen, true);
  assert.equal(policy.liveGroupBodiesOnly, true);
  assert.equal(policy.groupBodiesCapped, true);
  assert.equal(policy.thinkingPreview, true);
  assert.equal(policy.liveDetail, true);
});

test('detailed keeps the group bodies and the finished turn open without a cap', () => {
  const policy = turnPresentation('detailed');
  assert.equal(policy.liveOpen, true);
  assert.equal(policy.finishedOpen, true);
  assert.equal(policy.groupBodiesOpen, true);
  assert.equal(policy.liveGroupBodiesOnly, false);
  assert.equal(policy.groupBodiesCapped, false);
  assert.equal(policy.thinkingPreview, true);
  assert.equal(policy.liveDetail, true);
});

test('a group body defaults open by level, turn state and whether it is live', () => {
  const standard = turnPresentation('standard');
  // While the turn runs, only the live group opens; older ones fold.
  assert.equal(defaultGroupBodyOpen(standard, true, true), true);
  assert.equal(defaultGroupBodyOpen(standard, true, false), false);
  // A finished turn opens every body: the reader opened the whole turn.
  assert.equal(defaultGroupBodyOpen(standard, false, false), true);
  // Detailed opens every body live too; concise opens none.
  const detailed = turnPresentation('detailed');
  assert.equal(defaultGroupBodyOpen(detailed, true, false), true);
  const concise = turnPresentation('concise');
  assert.equal(defaultGroupBodyOpen(concise, true, true), false);
  assert.equal(defaultGroupBodyOpen(concise, false, true), false);
});

test('a finished turn follows its level', () => {
  // Standard and concise fold a finished turn; detailed keeps it open.
  assert.equal(defaultTurnOpen(false, true, false), false);
  assert.equal(defaultTurnOpen(false, false, false), false);
  assert.equal(defaultTurnOpen(false, true, true), true);
  // A running turn follows `liveOpen`, not the finished-turn flag.
  assert.equal(defaultTurnOpen(true, true, false), true);
  assert.equal(defaultTurnOpen(true, false, true), false);
});

test('a row the reader opened keeps its group open while the live-only rule applies', () => {
  // Header choices win over both the default and a held row.
  assert.equal(groupBodyOpen({ defaultOpen: true, choice: 'folded', holdRows: true, heldRow: true }), false);
  assert.equal(groupBodyOpen({ defaultOpen: false, choice: 'open', holdRows: false, heldRow: false }), true);
  // Standard while running: a group the reader has a row open in is placed,
  // so it does not fold when the next group starts.
  assert.equal(groupBodyOpen({ defaultOpen: false, choice: null, holdRows: true, heldRow: true }), true);
  assert.equal(groupBodyOpen({ defaultOpen: false, choice: null, holdRows: true, heldRow: false }), false);
  // Outside the live-only rule it only ever keeps a body open, never opens
  // a group the level keeps closed (concise) or changes a finished turn.
  assert.equal(groupBodyOpen({ defaultOpen: false, choice: null, holdRows: false, heldRow: true }), false);
  assert.equal(groupBodyOpen({ defaultOpen: true, choice: null, holdRows: false, heldRow: false }), true);
});

const text = (key: string, phase?: 'commentary' | 'final_answer'): FoldableGroupFacts => ({
  kind: 'node',
  key,
  node: { kind: 'text', key, ...(phase ? { phase } : {}) },
});
const divider = (kind: string, trigger?: string): FoldableGroupFacts => ({
  kind: 'node',
  key: 'd1',
  node: { kind: 'divider', key: 'd1', item: { kind, ...(trigger ? { trigger } : {}) } },
});
const nodeOf = (kind: string): FoldableGroupFacts => ({ kind: 'node', key: 'n1', node: { kind, key: 'n1' } });

test('process and bookkeeping rows fold at every level and state', () => {
  const process: FoldableGroupFacts = { kind: 'process', key: 'p1' };
  const internal: FoldableGroupFacts = { kind: 'internal', key: 'i1' };
  for (const live of [true, false]) {
    assert.equal(foldableGroup(process, 'all', null, live), true);
    assert.equal(foldableGroup(internal, 'all', null, live), true);
  }
});

test('a running turn folds process only, never prose', () => {
  // Even with intermediate prose hidden in finished turns, a live fold keeps
  // every paragraph: it is still being written and read.
  assert.equal(foldableGroup(text('t1'), 'final', 't2', true), false);
  assert.equal(foldableGroup(text('t1'), 'all', 't1', true), false);
  assert.equal(foldableGroup(divider('plan'), 'final', null, true), true);
});

test('a finished turn hides intermediate prose only when keeping the final answer', () => {
  assert.equal(foldableGroup(text('t1'), 'final', 't2', false), true);
  assert.equal(foldableGroup(text('t2'), 'final', 't2', false), false);
  assert.equal(foldableGroup(text('t1'), 'all', 't2', false), false);
});

test('runtime-labelled commentary folds as work, not as the closing answer', () => {
  // Codex names the mid-turn progress row itself; it folds even when another
  // answer follows it.
  assert.equal(foldableGroup(text('c1', 'commentary'), 'final', 't2', false), true);
  assert.equal(foldableGroup(text('c1', 'commentary'), 'all', 't2', false), false);
  // A running turn still keeps every paragraph, labelled or not.
  assert.equal(foldableGroup(text('c1', 'commentary'), 'final', 't2', true), false);
  // The final answer is never folded, even when it is also the last row.
  assert.equal(foldableGroup(text('t2', 'final_answer'), 'final', 't2', false), false);
});

test('the closing answer skips a runtime commentary row', () => {
  assert.equal(
    closingAnswerKey([
      { kind: 'text', key: 'c1', phase: 'commentary' },
      { kind: 'text', key: 't2', phase: 'final_answer' },
    ]),
    't2',
  );
  assert.equal(
    closingAnswerKey([
      { kind: 'text', key: 't2', phase: 'final_answer' },
      { kind: 'text', key: 'c1', phase: 'commentary' },
    ]),
    't2',
  );
  // A turn that only narrated progress has no closing answer to keep.
  assert.equal(closingAnswerKey([{ kind: 'text', key: 'c1', phase: 'commentary' }]), null);
  // Prose without a label keeps the old rule: the last text row is the answer.
  assert.equal(
    closingAnswerKey([
      { kind: 'text', key: 't1' },
      { kind: 'text', key: 't2' },
    ]),
    't2',
  );
});

test('the plan and automatic compaction fold with the process', () => {
  assert.equal(foldableGroup(divider('plan'), 'all', null, false), true);
  assert.equal(foldableGroup(divider('internal'), 'all', null, false), false);
  // Automatic compaction happens inside the turn, so it is process; a manual
  // `/compact` stays visible with the bubble the reader sent.
  for (const live of [true, false]) {
    assert.equal(foldableGroup(divider('compact', 'auto'), 'all', null, live), true);
    assert.equal(foldableGroup(divider('compact', 'manual'), 'all', null, live), false);
  }
  // Activity rows are participants, not process detail.
  assert.equal(foldableGroup(nodeOf('activity'), 'all', null, false), false);
  assert.equal(foldableGroup(nodeOf('tool'), 'all', null, false), false);
});

test('a folded turn keeps the last non-process text even when work follows', () => {
  assert.equal(
    closingAnswerKey([
      { kind: 'text', key: 't1' },
      { kind: 'tool', key: 'tool1' },
      { kind: 'text', key: 't2' },
    ]),
    't2',
  );
  // Trailing process rows do not cancel the answer the turn already wrote.
  assert.equal(
    closingAnswerKey([
      { kind: 'text', key: 't1' },
      { kind: 'thinking', key: 'h1' },
      { kind: 'tool', key: 'tool1' },
    ]),
    't1',
  );
  // A divider after the answer does not cancel it.
  assert.equal(
    closingAnswerKey([
      { kind: 'tool', key: 'tool1' },
      { kind: 'text', key: 't1' },
      { kind: 'divider', key: 'd1' },
    ]),
    't1',
  );
  // Background work is process too and is skipped.
  assert.equal(
    closingAnswerKey([
      { kind: 'text', key: 't1' },
      { kind: 'activity', key: 'a1' },
    ]),
    't1',
  );
  // Only process/commentary rows: no recognizable answer, so no fold.
  assert.equal(
    closingAnswerKey([
      { kind: 'text', key: 'c1', phase: 'commentary' },
      { kind: 'tool', key: 'tool1' },
      { kind: 'activity', key: 'a1' },
    ]),
    null,
  );
  assert.equal(closingAnswerKey([]), null);
});

test('a finished turn with no recognizable answer does not fold', () => {
  const process: FoldableGroupFacts = { kind: 'process', key: 'p1' };
  assert.equal(foldableGroup(process, 'final', null, false), false);
  assert.equal(foldableGroup(text('c1', 'commentary'), 'final', null, false), false);
  // While the turn is still running its process still folds.
  assert.equal(foldableGroup(process, 'final', null, true), true);
  // Other reply preferences keep their existing fold behavior.
  assert.equal(foldableGroup(process, 'all', null, false), true);
});

test('process-only turns keep their header while a plain reply stays plain', () => {
  // Even when folding is suppressed for a no-answer turn, process rows still
  // justify the static digest that follows the running header.
  assert.equal(isProcessGroup({ kind: 'process', key: 'p1' }), true);
  assert.equal(isProcessGroup({ kind: 'internal', key: 'i1' }), true);
  assert.equal(isProcessGroup(text('c1', 'commentary')), true);
  assert.equal(isProcessGroup(divider('plan')), true);
  assert.equal(isProcessGroup(divider('compact', 'auto')), true);
  // A plain final answer, a manual compact command or non-process nodes do not.
  assert.equal(isProcessGroup(text('t1', 'final_answer')), false);
  assert.equal(isProcessGroup(text('t1')), false);
  assert.equal(isProcessGroup(divider('compact', 'manual')), false);
  assert.equal(isProcessGroup(nodeOf('activity')), false);
});
