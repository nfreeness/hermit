import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { GoalState } from '@hermit/protocol';
import { applyGoalEditEvent, planGoalStart } from '../../web/src/utils/goalEditing.ts';
import { goalBarView } from '../../web/src/utils/goalBar.ts';
import { composerSendMode, goalLoopTakesInputNow } from '../../web/src/utils/sendMode.ts';

const goal: GoalState = { condition: '所有测试通过', active: true, setAt: 1 };

test('a non-goal draft is not overwritten when clicking edit', () => {
  const plan = planGoalStart('正在写的普通消息', '所有测试通过');
  assert.deepEqual(plan, { kind: 'toast', message: 'clear_input' });
  // Another goal condition already in the box is protected too.
  assert.deepEqual(planGoalStart('/goal 另一个目标', '所有测试通过'), {
    kind: 'toast',
    message: 'goal_draft_conflict',
  });
  // A matching `/goal <condition>` draft is accepted and kept in edit mode.
  assert.deepEqual(planGoalStart('/goal 所有测试通过', '所有测试通过'), {
    kind: 'fill',
    rest: ' 所有测试通过',
    editing: true,
  });
});

test('clicking edit pre-fills the composer with /goal <condition>', () => {
  const plan = planGoalStart('', '所有测试通过');
  assert.deepEqual(plan, { kind: 'fill', rest: ' 所有测试通过', editing: true });
});

test('starting a new goal keeps the existing new-goal behaviour', () => {
  assert.deepEqual(planGoalStart('', undefined), { kind: 'fill', rest: ' ', editing: false });
  assert.deepEqual(planGoalStart('让测试通过', undefined), {
    kind: 'fill',
    rest: ' 让测试通过',
    editing: false,
  });
  assert.deepEqual(planGoalStart('/goal 旧目标', undefined), { kind: 'focus' });
  assert.deepEqual(planGoalStart('/compact', undefined), {
    kind: 'toast',
    message: 'clear_for_command',
  });
});

test('cancel and clearing the draft only exit editing and never send or clear the goal', () => {
  const cancelled = applyGoalEditEvent(true, { type: 'cancel' });
  assert.deepEqual(cancelled, { editing: false, fill: '' });
  assert.equal(Object.hasOwn(cancelled, 'send'), false);
  assert.equal(Object.hasOwn(cancelled, 'clearGoal'), false);

  // Clearing the draft through typing (text becomes empty/whitespace) exits.
  assert.deepEqual(applyGoalEditEvent(true, { type: 'input', text: '' }), { editing: false });
  assert.deepEqual(applyGoalEditEvent(true, { type: 'input', text: '   ' }), { editing: false });
  // Editing text inside the goal condition stays in editing mode.
  assert.deepEqual(applyGoalEditEvent(true, { type: 'input', text: '/goal 新条件' }), { editing: true });
  assert.deepEqual(applyGoalEditEvent(false, { type: 'input', text: '/goal 新条件' }), { editing: false });
});

test('send and switching conversations exit goal editing', () => {
  assert.deepEqual(applyGoalEditEvent(true, { type: 'submit' }), { editing: false });
  assert.deepEqual(applyGoalEditEvent(true, { type: 'session-change' }), { editing: false });
  assert.deepEqual(applyGoalEditEvent(true, { type: 'goal-inactive' }), { editing: false });
  assert.deepEqual(applyGoalEditEvent(false, { type: 'edit-condition' }), { editing: true });
});

test('send hint follows the runtime state: active goal loops send now, paused/blocked goals queue', () => {
  const activeGoal = { condition: '所有测试通过', active: true, setAt: 1 };
  const pausedGoal = { ...activeGoal, paused: true };
  const blockedGoal = { ...activeGoal, paused: true, blocked: true };
  const base = { running: true, paused: false, goal: null };

  // An ordinary running turn queues.
  assert.equal(composerSendMode(base), 'queue');
  // Codex native and confirmed Claude slash goals both steer immediately.
  assert.equal(goalLoopTakesInputNow(activeGoal), true);
  assert.equal(composerSendMode({ ...base, goal: activeGoal }), 'now');
  // Paused or blocked goals are not loops: the ordinary queue rules return.
  assert.equal(goalLoopTakesInputNow(pausedGoal), false);
  assert.equal(goalLoopTakesInputNow(blockedGoal), false);
  assert.equal(composerSendMode({ ...base, goal: pausedGoal }), 'queue');
  assert.equal(composerSendMode({ ...base, goal: blockedGoal }), 'queue');
  // A pending goal is hidden from the composer (goal null), so it queues too.
  assert.equal(composerSendMode({ ...base, goal: null }), 'queue');

  // A paused run opens the next turn inside the live process; an idle
  // composer sends. Another writer's control replaces the composer entirely,
  // so there is no external-busy send mode to decide here.
  assert.equal(composerSendMode({ ...base, running: false, paused: true, goal: activeGoal }), 'now');
  assert.equal(composerSendMode({ ...base, running: false }), 'send');
});

test('desktop blocked goal uses the blocked title state and marker', () => {
  const blocked = goalBarView({
    goal: { ...goal, paused: true, blocked: true },
    activity: 'idle',
    editing: false,
    canCancelEdit: true,
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.titleKey, 'blocked');
  assert.match(blocked.className, /\bgoal-blocked\b/);
  assert.match(blocked.className, /\bgoal-paused\b/);
  assert.match(blocked.icon.className, /\bgoal-blocked-icon\b/);
  assert.equal(blocked.icon.role, 'img');
  assert.equal(blocked.icon.ariaLabelKey, 'blocked');
  assert.equal(blocked.showEdit, true);
});

test('an ordinary paused goal stays distinct from a blocked one', () => {
  const paused = goalBarView({
    goal: { ...goal, paused: true },
    activity: 'idle',
    editing: false,
    canCancelEdit: true,
  });
  assert.equal(paused.blocked, false);
  assert.equal(paused.titleKey, 'idle');
  assert.doesNotMatch(paused.className, /\bgoal-blocked\b/);
  assert.doesNotMatch(paused.icon.className, /\bgoal-blocked-icon\b/);
  assert.equal(paused.icon.ariaHidden, true);
  assert.equal(paused.icon.role, undefined);
  assert.equal(paused.icon.ariaLabelKey, undefined);
  assert.equal(paused.showContinue, true);
});

test('a goal waiting on background work has no continue control', () => {
  const waiting = goalBarView({
    goal,
    activity: 'waiting-background',
    editing: false,
    canCancelEdit: true,
  });
  assert.equal(waiting.titleKey, 'waiting-background');
  assert.doesNotMatch(waiting.className, /\bgoal-paused\b/);
  assert.equal(waiting.showStop, false);
  assert.equal(waiting.showContinue, false);
  assert.equal(waiting.showEdit, true);
  assert.equal(waiting.showClear, true);
});

test('editing state shows cancel instead of edit and keeps the goal controls', () => {
  const editing = goalBarView({
    goal,
    activity: 'generating',
    editing: true,
    canCancelEdit: true,
  });
  assert.match(editing.className, /\bgoal-editing\b/);
  assert.equal(editing.showEditMark, true);
  assert.equal(editing.showCancel, true);
  assert.equal(editing.showEdit, false);
  assert.equal(editing.showStop, true);
  assert.equal(editing.showClear, true);
});

test('external sessions stay read-only except a local edit cancel', () => {
  const external = goalBarView({
    goal,
    activity: 'external',
    editing: false,
    canCancelEdit: true,
  });
  assert.equal(external.titleKey, 'external');
  assert.equal(external.showEdit, false);
  assert.equal(external.showStop, false);
  assert.equal(external.showContinue, false);
  assert.equal(external.showClear, false);

  const cancelling = goalBarView({
    goal,
    activity: 'external',
    editing: true,
    canCancelEdit: true,
  });
  assert.equal(cancelling.showCancel, true);
  assert.equal(cancelling.showClear, false);
});

test('a session control makes the goal bar read-only and keeps the editing mark', () => {
  const control = {
    holder: 'background' as const,
    phase: 'running' as const,
    action: 'stop' as const,
    revision: 'rev',
    fork: { mode: 'last-completed-turn' as const, token: 'tok' },
  };
  for (const [phaseControl, titleKey] of [
    [control, 'background-running'],
    [{ ...control, phase: 'blocked' as const }, 'background-blocked'],
    [{ ...control, phase: 'finished' as const, action: 'release' as const }, 'background-finished'],
    [{ holder: 'external' as const, phase: 'running' as const, revision: 'r' }, 'external-running'],
    [{ holder: 'external' as const, phase: 'waiting' as const, revision: 'r' }, 'external-waiting'],
    [{ holder: 'external' as const, phase: 'background' as const, revision: 'r' }, 'external-background'],
    [{ holder: 'external' as const, phase: 'idle' as const, revision: 'r' }, 'external-idle'],
  ] as const) {
    const view = goalBarView({
      goal: { ...goal, paused: true, blocked: true },
      activity: 'external',
      editing: true,
      canCancelEdit: true,
      control: phaseControl,
    });
    assert.equal(view.controlled, true);
    assert.equal(view.blocked, false);
    assert.equal(view.titleKey, titleKey);
    assert.equal(view.showCancel, false);
    assert.equal(view.showEdit, false);
    assert.equal(view.showStop, false);
    assert.equal(view.showContinue, false);
    assert.equal(view.showClear, false);
    assert.equal(view.showEditMark, true);
    assert.match(view.className, /\bgoal-controlled\b/);
  }

  // Without control the same editing goal keeps its local cancel action.
  const local = goalBarView({
    goal,
    activity: 'generating',
    editing: true,
    canCancelEdit: true,
  });
  assert.equal(local.controlled, false);
  assert.equal(local.showCancel, true);
});

test('the phone layout keeps the blocked icon visible while hiding the title', () => {
  const root = join(import.meta.dirname, '../..');
  const mobile = readFileSync(join(root, 'web/src/styles/mobile.css'), 'utf8');
  const block = /@media\s*\(max-width:\s*560px\)\s*\{([\s\S]*?)\n\}/.exec(mobile)?.[1] ?? '';
  assert.match(block, /\.goal-bar\s+\.interaction-title[\s\S]*?display:\s*none/);
  assert.match(block, /\.goal-bar\s+\.goal-clock/);
  const workspace = readFileSync(join(root, 'web/src/styles/workspace.css'), 'utf8');
  // The accessible icon is a normal fixed-width slot, so hiding the title
  // cannot let the blocked marker squeeze the condition out of the chip.
  assert.match(workspace, /\.interaction-icon\s*\{[^}]*flex:\s*0 0 16px/);
  assert.match(workspace, /\.goal-blocked-icon\s*\{[^}]*color:\s*var\(--warning\)/);
});
