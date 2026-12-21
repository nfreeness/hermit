import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { GoalState } from '@hermit/protocol';
import { applyGoalEditEvent, planGoalStart } from '../../web/src/utils/goalEditing.ts';
import { formatTokenProgress, goalBarView } from '../../web/src/utils/goalBar.ts';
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

test('send hint follows the runtime state: active goal loops send now, paused/blocked/limited goals queue', () => {
  const activeGoal = { condition: '所有测试通过', active: true, setAt: 1 };
  const pausedGoal = { ...activeGoal, paused: true };
  const blockedGoal = { ...activeGoal, paused: true, blocked: true };
  const usageLimitedGoal = { ...activeGoal, paused: true, limited: 'usage' as const };
  const budgetLimitedGoal = { ...activeGoal, paused: true, limited: 'budget' as const };
  const base = { running: true, paused: false, goal: null };

  // An ordinary running turn queues.
  assert.equal(composerSendMode(base), 'queue');
  // Codex native and confirmed Claude slash goals both steer immediately.
  assert.equal(goalLoopTakesInputNow(activeGoal), true);
  assert.equal(composerSendMode({ ...base, goal: activeGoal }), 'now');
  // Paused, blocked or limited goals are not loops: the ordinary queue rules return.
  assert.equal(goalLoopTakesInputNow(pausedGoal), false);
  assert.equal(goalLoopTakesInputNow(blockedGoal), false);
  assert.equal(goalLoopTakesInputNow(usageLimitedGoal), false);
  assert.equal(goalLoopTakesInputNow(budgetLimitedGoal), false);
  // A limited flag alone is enough to stop treating the goal as taking input.
  assert.equal(goalLoopTakesInputNow({ ...activeGoal, limited: 'usage' }), false);
  assert.equal(goalLoopTakesInputNow({ ...activeGoal, limited: 'budget' }), false);
  assert.equal(composerSendMode({ ...base, goal: pausedGoal }), 'queue');
  assert.equal(composerSendMode({ ...base, goal: blockedGoal }), 'queue');
  assert.equal(composerSendMode({ ...base, goal: usageLimitedGoal }), 'queue');
  assert.equal(composerSendMode({ ...base, goal: budgetLimitedGoal }), 'queue');
  // A pending goal is hidden from the composer (goal null), so it queues too.
  assert.equal(composerSendMode({ ...base, goal: null }), 'queue');

  // A paused run opens the next turn inside the live process; an idle
  // composer sends. Another writer's control replaces the composer entirely,
  // so there is no external-busy send mode to decide here.
  assert.equal(composerSendMode({ ...base, running: false, paused: true, goal: activeGoal }), 'now');
  assert.equal(composerSendMode({ ...base, running: false }), 'send');
});

test('desktop blocked goal uses the warning icon and keeps the resume control', () => {
  const blocked = goalBarView({
    goal: { ...goal, paused: true, blocked: true, reason: '审批被拒绝' },
    activity: 'idle',
    editing: false,
    canCancelEdit: true,
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.limited, null);
  assert.equal(blocked.titleKey, 'blocked');
  assert.match(blocked.className, /\bgoal-blocked\b/);
  assert.match(blocked.className, /\bgoal-paused\b/);
  assert.match(blocked.icon.className, /\bgoal-warning-icon\b/);
  assert.doesNotMatch(blocked.icon.className, /\bgoal-blocked-icon\b/);
  assert.equal(blocked.icon.role, 'img');
  assert.equal(blocked.icon.ariaLabelKey, 'blocked');
  assert.equal(blocked.showContinue, true);
  assert.equal(blocked.showEdit, true);
  assert.equal(blocked.showReason, true);
  assert.equal(blocked.showTokenProgress, false);
});

test('an ordinary paused goal stays distinct from a blocked one and shows its reason', () => {
  const paused = goalBarView({
    goal: { ...goal, paused: true },
    activity: 'idle',
    editing: false,
    canCancelEdit: true,
  });
  assert.equal(paused.blocked, false);
  assert.equal(paused.limited, null);
  assert.equal(paused.titleKey, 'idle');
  assert.doesNotMatch(paused.className, /\bgoal-blocked\b/);
  assert.doesNotMatch(paused.className, /\bgoal-limited\b/);
  assert.doesNotMatch(paused.icon.className, /\bgoal-warning-icon\b/);
  assert.equal(paused.icon.ariaHidden, true);
  assert.equal(paused.icon.role, undefined);
  assert.equal(paused.icon.ariaLabelKey, undefined);
  assert.equal(paused.showContinue, true);
  assert.equal(paused.showReason, false);

  const withReason = goalBarView({
    goal: { ...goal, paused: true, reason: '等待依赖安装' },
    activity: 'idle',
    editing: false,
    canCancelEdit: true,
  });
  assert.equal(withReason.showReason, true);
});

test('usage-limited goal warns and can still resume', () => {
  const view = goalBarView({
    goal: { ...goal, paused: true, limited: 'usage', reason: '本时段额度已用完' },
    activity: 'idle',
    editing: false,
    canCancelEdit: true,
  });
  assert.equal(view.limited, 'usage');
  assert.equal(view.titleKey, 'limited-usage');
  assert.match(view.className, /\bgoal-limited\b/);
  assert.match(view.className, /\bgoal-limited-usage\b/);
  assert.doesNotMatch(view.className, /\bgoal-blocked\b/);
  assert.match(view.icon.className, /\bgoal-warning-icon\b/);
  assert.equal(view.icon.role, 'img');
  assert.equal(view.icon.ariaLabelKey, 'usageLimited');
  assert.equal(view.showContinue, true);
  assert.equal(view.showEdit, true);
  assert.equal(view.showClear, true);
  assert.equal(view.showReason, true);
  assert.equal(view.showTokenProgress, false);
});

test('budget-limited goal warns, hides resume and shows token progress', () => {
  const view = goalBarView({
    goal: { ...goal, paused: true, limited: 'budget', tokenBudget: 250_000, tokens: 302_562 },
    activity: 'idle',
    editing: false,
    canCancelEdit: true,
  });
  assert.equal(view.limited, 'budget');
  assert.equal(view.titleKey, 'limited-budget');
  assert.match(view.className, /\bgoal-limited\b/);
  assert.match(view.className, /\bgoal-limited-budget\b/);
  assert.doesNotMatch(view.className, /\bgoal-blocked\b/);
  assert.match(view.icon.className, /\bgoal-warning-icon\b/);
  assert.equal(view.icon.role, 'img');
  assert.equal(view.icon.ariaLabelKey, 'budgetLimited');
  assert.equal(view.showContinue, false);
  assert.equal(view.showEdit, true);
  assert.equal(view.showClear, true);
  assert.equal(view.showTokenProgress, true);
  assert.equal(view.showReason, false);
});

test('token progress only appears for active or budget-limited goals with a budget', () => {
  const active = goalBarView({
    goal: { ...goal, tokenBudget: 250_000, tokens: 12_345 },
    activity: 'generating',
    editing: false,
    canCancelEdit: true,
  });
  assert.equal(active.titleKey, 'generating');
  assert.equal(active.showTokenProgress, true);

  const activeNoBudget = goalBarView({
    goal,
    activity: 'generating',
    editing: false,
    canCancelEdit: true,
  });
  assert.equal(activeNoBudget.showTokenProgress, false);

  for (const state of [
    { paused: true, tokenBudget: 250_000 },
    { paused: true, blocked: true, tokenBudget: 250_000 },
    { paused: true, limited: 'usage' as const, tokenBudget: 250_000 },
  ]) {
    const view = goalBarView({
      goal: { ...goal, ...state },
      activity: 'idle',
      editing: false,
      canCancelEdit: true,
    });
    assert.equal(view.showTokenProgress, false, JSON.stringify(state));
  }

  const budgetNoAmount = goalBarView({
    goal: { ...goal, paused: true, limited: 'budget' },
    activity: 'idle',
    editing: false,
    canCancelEdit: true,
  });
  assert.equal(budgetNoAmount.showTokenProgress, false);
});

test('an active running goal does not inline its reason', () => {
  const view = goalBarView({
    goal: { ...goal, reason: '运行时给出的说明' },
    activity: 'generating',
    editing: false,
    canCancelEdit: true,
  });
  assert.equal(view.showReason, false);
});

test('token progress abbreviates in the active locale', () => {
  assert.equal(formatTokenProgress(302_562, 250_000, 'zh-CN'), '30.3万 / 25万');
  assert.equal(formatTokenProgress(302_562, 250_000, 'zh-TW'), '30.3萬 / 25萬');
  assert.equal(formatTokenProgress(302_562, 250_000, 'en'), '302.6K / 250K');
  // Missing usage counts as zero rather than blanking the bar.
  assert.equal(formatTokenProgress(undefined, 250_000, 'zh-CN'), '0 / 25万');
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

test('the phone layout keeps the status title and reason visible and wraps the condition to a second row', () => {
  const root = join(import.meta.dirname, '../..');
  const mobile = readFileSync(join(root, 'web/src/styles/mobile.css'), 'utf8');
  const block = /@media\s*\(max-width:\s*560px\)\s*\{([\s\S]*?)\n\}/.exec(mobile)?.[1] ?? '';
  assert.match(block, /\.goal-bar\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.doesNotMatch(block, /\.goal-bar\s+\.interaction-title[^}]*display:\s*none/);
  assert.match(block, /\.goal-bar\s+\.interaction-title\s*\{[^}]*text-overflow:\s*ellipsis/);
  assert.doesNotMatch(block, /\.goal-bar\s+\.goal-reason[^}]*display:\s*none/);
  assert.match(block, /\.goal-bar\s+\.goal-reason\s*\{[^}]*flex:\s*1 1 0/);
  assert.match(block, /\.goal-bar\s+\.goal-line\s*\{[^}]*order:\s*5[^}]*flex:\s*1 1 100%/);
  assert.match(block, /\.goal-bar\s+\.goal-clock\s*\{[^}]*display:\s*none/);
  const workspace = readFileSync(join(root, 'web/src/styles/workspace.css'), 'utf8');
  assert.match(workspace, /\.interaction-icon\s*\{[^}]*flex:\s*0 0 16px/);
  assert.match(workspace, /\.goal-warning-icon\s*\{[^}]*color:\s*var\(--warning\)/);
  assert.doesNotMatch(workspace, /\.goal-blocked-icon/);
  assert.match(workspace, /\.goal-reason\s*\{[^}]*min-width:\s*0[^}]*text-overflow:\s*ellipsis/s);
  assert.match(workspace, /\.goal-reason\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(
    workspace,
    /\.goal-tokens\s*\{[^}]*flex:\s*0 0 auto[^}]*display:\s*inline-flex[^}]*white-space:\s*nowrap/s,
  );
  assert.match(workspace, /\.goal-progress\s*\{[^}]*flex:\s*0 0 auto[^}]*white-space:\s*nowrap/s);
});
