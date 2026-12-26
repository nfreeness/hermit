import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { SessionControl, SessionSummary } from '@hermit/protocol';
import {
  controlAction,
  controlAutoToast,
  controlChanged,
  controlFailureToast,
  controlForkAvailable,
  controlForkMode,
  controlForkPlan,
  controlForkTooltip,
  controlGoalTitle,
  controlIdentity,
  controlPhaseKey,
  controlShowsRunning,
  controlSuccessToast,
  deriveSessionControl,
  goalBarActivityFor,
  holdConfirmCopy,
  holdProcessingCopy,
  pendingControlSettled,
  sessionHoldView,
} from '../../web/src/utils/sessionControl.ts';

const fullFork = { mode: 'full' as const, token: 'tok-full' };
const lastFork = { mode: 'last-completed-turn' as const, token: 'tok-last' };

function bg(phase: 'running' | 'blocked' | 'finished', extra: Partial<SessionControl> = {}): SessionControl {
  return {
    holder: 'background',
    phase,
    action: phase === 'finished' ? 'release' : 'stop',
    revision: `rev-${phase}`,
    ...extra,
  } as SessionControl;
}

function ext(
  phase: 'running' | 'waiting' | 'idle' | 'background',
  extra: Partial<SessionControl> = {},
): SessionControl {
  return { holder: 'external', phase, revision: `rev-${phase}`, ...extra } as SessionControl;
}

test('phase keys and goal titles cover every control state', () => {
  assert.equal(controlPhaseKey(bg('running')), 'background-running');
  assert.equal(controlPhaseKey(bg('blocked')), 'background-blocked');
  assert.equal(controlPhaseKey(bg('finished')), 'background-finished');
  assert.equal(controlPhaseKey(ext('running')), 'external-running');
  assert.equal(controlPhaseKey(ext('waiting')), 'external-waiting');
  assert.equal(controlPhaseKey(ext('background')), 'external-background');
  assert.equal(controlPhaseKey(ext('idle')), 'external-idle');

  assert.equal(controlGoalTitle(bg('running')), '后台任务正在运行');
  assert.equal(controlGoalTitle(bg('blocked')), '后台任务在等你处理');
  assert.equal(controlGoalTitle(bg('finished')), '后台任务已结束');
  assert.equal(controlGoalTitle(ext('running')), '外部会话运行中');
  assert.equal(controlGoalTitle(ext('waiting')), '外部会话等你处理');
  assert.equal(controlGoalTitle(ext('background')), '外部会话有后台任务在运行');
  assert.equal(controlGoalTitle(ext('idle')), '外部会话占用中');
});

test('fork plans only exist for full/last-completed-turn with a non-empty token', () => {
  assert.deepEqual(controlForkPlan(bg('running', { fork: fullFork })), fullFork);
  assert.deepEqual(controlForkPlan(bg('running', { fork: lastFork })), lastFork);
  assert.equal(controlForkMode(ext('idle', { fork: lastFork })), 'last-completed-turn');
  assert.equal(controlForkAvailable(ext('idle', { fork: fullFork })), true);

  // Missing plan, pending/error omission, `none`, and empty token all disable.
  assert.equal(controlForkPlan(bg('running')), null);
  assert.equal(controlForkPlan(ext('running', { fork: { mode: 'none', token: 'tok' } })), null);
  assert.equal(controlForkPlan(ext('running', { fork: { mode: 'full', token: '' } })), null);
  assert.equal(controlForkAvailable(ext('running', { fork: { mode: 'none', token: 'x' } })), false);
  assert.equal(controlForkMode(ext('running')), null);

  assert.equal(controlForkTooltip('full'), '复制完整对话创建新会话。');
  assert.equal(
    controlForkTooltip('last-completed-turn'),
    '从上一轮已完成对话创建新会话；当前未结束的一轮、未回答的问题和未批准的权限不会带入。',
  );
  assert.equal(controlAction(bg('running')), 'stop');
  assert.equal(controlAction(bg('blocked')), 'stop');
  assert.equal(controlAction(bg('finished')), 'release');
  assert.equal(controlAction(ext('running')), null);
});

test('background dock copy, actions and fork variants follow the state table', () => {
  const running = sessionHoldView(bg('running', { fork: lastFork }));
  assert.equal(running.title, '后台任务正在运行，这里不能续聊');
  assert.equal(running.description, '停止任务后就能在这里继续输入；或从上一轮已完成对话分叉。');
  assert.deepEqual(
    running.actions.map((a) => [a.id, a.label, a.variant, Boolean(a.danger)]),
    [
      ['stop', '停止任务', 'ghost', true],
      ['fork', '分叉继续', 'primary', false],
    ],
  );
  assert.equal(running.forkTooltip, controlForkTooltip('last-completed-turn'));

  const blocked = sessionHoldView(bg('blocked', { fork: lastFork }));
  assert.equal(blocked.title, '后台任务在等你处理');
  assert.equal(blocked.description, running.description);
  // blocked is stoppable regardless of action text; action=stop in the fixture.
  assert.deepEqual(
    blocked.actions.map((a) => a.id),
    ['stop', 'fork'],
  );

  const blockedNoFork = sessionHoldView(bg('blocked'));
  assert.equal(blockedNoFork.description, '停止任务后就能在这里继续输入。');
  assert.deepEqual(
    blockedNoFork.actions.map((a) => a.id),
    ['stop'],
  );
  assert.equal(blockedNoFork.forkTooltip, null);

  const finished = sessionHoldView(bg('finished', { fork: fullFork }));
  assert.equal(finished.title, '后台任务已结束，但还在占用会话');
  assert.equal(finished.description, '释放只解除占用，不会删除对话；释放后就能在这里继续输入，也可以分叉一份。');
  assert.deepEqual(
    finished.actions.map((a) => [a.id, a.variant]),
    [
      ['fork', 'ghost'],
      ['release', 'primary'],
    ],
  );
  assert.equal(finished.forkTooltip, controlForkTooltip('full'));

  const finishedNoFork = sessionHoldView(bg('finished'));
  assert.equal(finishedNoFork.description, '释放只解除占用，不会删除对话；释放后就能在这里继续输入。');
  assert.deepEqual(
    finishedNoFork.actions.map((a) => a.id),
    ['release'],
  );
});

test('external dock copy, actions and no-fork variants follow the state table', () => {
  const cases: Array<{
    phase: 'running' | 'waiting' | 'idle' | 'background';
    title: string;
    base: string;
  }> = [
    {
      phase: 'running',
      title: '暂时不能在这里续聊',
      base: '等外部会话这一轮结束后，就能在这里继续输入。',
    },
    {
      phase: 'waiting',
      title: '外部会话正在等你处理',
      base: '请到外部会话中回答或批准。',
    },
    {
      phase: 'background',
      title: '暂时不能在这里续聊',
      base: '等外部会话的后台任务结束后，就能在这里继续输入。',
    },
    {
      phase: 'idle',
      title: '外部会话占用中',
      base: '等外部会话释放这个会话后，才能在这里继续输入。',
    },
  ];
  for (const entry of cases) {
    const withFork = sessionHoldView(ext(entry.phase, { fork: lastFork }));
    assert.equal(withFork.title, entry.title);
    assert.equal(withFork.description, `${entry.base.slice(0, -1)}；或从上一轮已完成对话分叉。`);
    assert.deepEqual(
      withFork.actions.map((a) => [a.id, a.variant]),
      [['fork', 'primary']],
    );
    assert.equal(withFork.forkTooltip, controlForkTooltip('last-completed-turn'));

    const noFork = sessionHoldView(ext(entry.phase));
    assert.equal(noFork.description, entry.base);
    assert.deepEqual(noFork.actions, []);
    assert.equal(noFork.forkTooltip, null);

    const none = sessionHoldView(ext(entry.phase, { fork: { mode: 'none', token: 'tok' } }));
    assert.equal(none.description, entry.base);
    assert.deepEqual(none.actions, []);
  }
});

test('confirm and processing steps use the exact copy and disabled spinner button', () => {
  const stop = holdConfirmCopy('stop');
  assert.deepEqual(stop, {
    action: 'stop',
    title: '停止这个后台任务？',
    description: '会中断它正在做的事，会话内容保留；停止后就能在这里继续输入。',
    cancelLabel: '取消',
    confirmLabel: '停止任务',
    danger: true,
  });
  const release = holdConfirmCopy('release');
  assert.deepEqual(release, {
    action: 'release',
    title: '释放这个会话？',
    description: '只解除占用，不会删除对话；可能清理已无改动的任务工作区。释放后就能在这里继续输入。',
    cancelLabel: '取消',
    confirmLabel: '释放会话',
    danger: false,
  });

  const confirmingStop = sessionHoldView(bg('running', { fork: lastFork }), { confirming: 'stop' });
  assert.equal(confirmingStop.title, stop.title);
  assert.equal(confirmingStop.description, stop.description);
  assert.deepEqual(
    confirmingStop.actions.map((a) => [a.id, a.label, a.variant, Boolean(a.danger)]),
    [
      ['cancel', '取消', 'ghost', false],
      ['confirm-stop', '停止任务', 'primary', true],
    ],
  );
  assert.equal(confirmingStop.fork, null);

  const confirmingRelease = sessionHoldView(bg('finished'), { confirming: 'release' });
  assert.deepEqual(
    confirmingRelease.actions.map((a) => [a.id, a.label, a.danger]),
    [
      ['cancel', '取消', undefined],
      ['confirm-release', '释放会话', undefined],
    ],
  );

  assert.deepEqual(holdProcessingCopy('stop'), {
    action: 'stop',
    title: '正在停止后台任务…',
    description: '会话内容会保留，完成后就能在这里继续输入。',
    buttonLabel: '处理中',
  });
  assert.deepEqual(holdProcessingCopy('release'), {
    action: 'release',
    title: '正在释放会话…',
    description: '只解除占用，不会删除对话；完成后就能在这里继续输入。',
    buttonLabel: '释放中',
  });

  for (const [control, pending] of [
    [bg('running', { fork: lastFork }), 'stop'],
    [bg('finished', { fork: fullFork }), 'release'],
  ] as const) {
    const view = sessionHoldView(control, { pending });
    const copy = holdProcessingCopy(pending);
    assert.equal(view.title, copy.title);
    assert.equal(view.description, copy.description);
    assert.deepEqual(view.actions, [
      {
        id: 'processing',
        label: copy.buttonLabel,
        variant: 'primary',
        disabled: true,
        spinner: true,
      },
    ]);
    assert.equal(view.fork, null);
  }
});

test('derived occupancy reads control only and a local run wins', () => {
  const summary = (control?: SessionControl) => ({ id: 's', control }) as unknown as Pick<SessionSummary, 'control'>;

  const none = deriveSessionControl(null);
  assert.equal(none.control, null);
  assert.equal(none.controlled, false);
  assert.equal(none.externalBusy, false);
  assert.equal(none.externalHeld, false);
  assert.equal(none.externalWaiting, false);

  const bgRunning = deriveSessionControl(summary(bg('running')));
  assert.equal(bgRunning.controlled, true);
  assert.equal(bgRunning.backgroundOwned, true);
  assert.equal(bgRunning.externalControlled, false);
  assert.equal(bgRunning.externalBusy, true);
  assert.equal(bgRunning.externalHeld, true);
  assert.equal(bgRunning.externalWaiting, false);

  const bgBlocked = deriveSessionControl(summary(bg('blocked')));
  assert.equal(bgBlocked.externalHeld, true);
  assert.equal(bgBlocked.externalWaiting, false);
  assert.equal(bgBlocked.externalBusy, false);

  const bgFinished = deriveSessionControl(summary(bg('finished')));
  assert.equal(bgFinished.controlled, true);
  assert.equal(bgFinished.externalHeld, false);
  assert.equal(bgFinished.externalBusy, false);

  const extRunning = deriveSessionControl(summary(ext('running')));
  assert.equal(extRunning.externalControlled, true);
  assert.equal(extRunning.externalBusy, true);
  assert.equal(extRunning.externalHeld, true);
  assert.equal(extRunning.externalWaiting, false);

  const extWaiting = deriveSessionControl(summary(ext('waiting')));
  assert.equal(extWaiting.externalWaiting, true);
  assert.equal(extWaiting.externalHeld, true);
  assert.equal(extWaiting.externalBusy, false);

  const extBackground = deriveSessionControl(summary(ext('background')));
  assert.equal(extBackground.externalBusy, false);
  assert.equal(extBackground.externalHeld, true);

  const extIdle = deriveSessionControl(summary(ext('idle')));
  assert.equal(extIdle.controlled, true);
  assert.equal(extIdle.externalHeld, false);
  assert.equal(extIdle.externalBusy, false);
  assert.equal(extIdle.externalWaiting, false);

  // A local run always wins, even if a stale cached summary still has control.
  const local = deriveSessionControl(summary(ext('waiting')), true);
  assert.equal(local.control, null);
  assert.equal(local.controlled, false);
  assert.equal(local.externalWaiting, false);
});

test('goal bar activity is read-only under control and otherwise keeps pause rules', () => {
  const active = { paused: false };
  const paused = { paused: true };
  for (const control of [bg('running'), bg('finished'), ext('idle')]) {
    const derived = deriveSessionControl({ control } as unknown as Pick<SessionSummary, 'control'>);
    assert.equal(goalBarActivityFor(active, 'generating', derived.controlled), 'external');
    assert.equal(goalBarActivityFor(paused, 'generating', derived.controlled), 'external');
    assert.equal(goalBarActivityFor(paused, 'idle', derived.controlled), 'external');
  }
  assert.equal(goalBarActivityFor(active, 'generating', false), 'generating');
  assert.equal(goalBarActivityFor(paused, 'generating', false), 'idle');
  assert.equal(goalBarActivityFor(paused, 'waiting-background', false), 'idle');
  assert.equal(goalBarActivityFor(active, 'waiting-background', false), 'waiting-background');
  assert.equal(goalBarActivityFor(active, 'external', false), 'external');
});

test('pending actions settle only on a new server control identity', () => {
  const running = bg('running', { fork: lastFork });
  const nextRevision = bg('running', { fork: lastFork, revision: 'rev-2' });
  const nextFork = bg('running', { fork: { mode: 'full', token: 'tok-2' }, revision: 'rev-running' });

  assert.equal(controlChanged(running, running), false);
  assert.equal(pendingControlSettled(running, running), false);
  assert.equal(controlChanged(running, nextRevision), true);
  assert.equal(pendingControlSettled(running, nextRevision), true);
  assert.equal(controlChanged(running, nextFork), true);
  assert.equal(pendingControlSettled(running, nextFork), true);
  assert.equal(pendingControlSettled(running, bg('finished')), true);
  assert.equal(pendingControlSettled(running, null), true);
  assert.notEqual(controlIdentity(running), controlIdentity(nextFork));
  assert.equal(controlIdentity(null), 'none');
});

test('the sidebar running signal follows the unified control table', () => {
  const summary = (extra: Partial<Pick<SessionSummary, 'control' | 'turnEnded' | 'runningSource'>> = {}) => ({
    control: undefined,
    ...extra,
  });
  // No control: nothing is known to be running.
  assert.equal(controlShowsRunning(summary()), false);
  assert.equal(controlShowsRunning(summary({ control: bg('running') })), true);
  assert.equal(controlShowsRunning(summary({ control: bg('blocked') })), false);
  assert.equal(controlShowsRunning(summary({ control: bg('finished') })), false);
  assert.equal(controlShowsRunning(summary({ control: ext('running') })), true);
  assert.equal(controlShowsRunning(summary({ control: ext('waiting') })), false);
  assert.equal(controlShowsRunning(summary({ control: ext('background') })), true);
  assert.equal(controlShowsRunning(summary({ control: ext('idle') })), false);
});

test('the SDK busy correction only drops a finished external SDK turn', () => {
  const sdkFinished = { control: ext('running'), turnEnded: true, runningSource: 'external' as const };
  assert.equal(controlShowsRunning(sdkFinished), false);
  // Still generating, or the process reports busy before the turn closes.
  assert.equal(controlShowsRunning({ ...sdkFinished, turnEnded: false }), true);
  assert.equal(controlShowsRunning({ ...sdkFinished, turnEnded: undefined }), true);
  // Interactive writers keep their own semantics.
  assert.equal(controlShowsRunning({ ...sdkFinished, runningSource: 'terminal' }), true);
  assert.equal(controlShowsRunning({ ...sdkFinished, runningSource: 'desktop' }), true);
  assert.equal(controlShowsRunning({ ...sdkFinished, runningSource: undefined }), true);
  // The correction is scoped to external/running; background work stays live.
  assert.equal(controlShowsRunning({ control: ext('background'), turnEnded: true, runningSource: 'external' }), true);
  assert.equal(controlShowsRunning({ control: bg('running'), turnEnded: true, runningSource: 'external' }), true);
});

test('raw control stays out of the sidebar structure-fields lock', () => {
  const source = readFileSync(join(import.meta.dirname, '../../web/src/state/sessionStore.ts'), 'utf8');
  const fields = /const STRUCTURE_FIELDS = \[([\s\S]*?)\] as const;/.exec(source)?.[1] ?? '';
  assert.ok(fields.length > 0);
  assert.doesNotMatch(fields, /'control'/);
  assert.doesNotMatch(fields, /"control"/);
  // Only the derived running signal is compared outside the field list.
  assert.match(source, /controlShowsRunning\(a\) === controlShowsRunning\(b\)/);
});

test('toasts match success, auto-transition and failure copy', () => {
  assert.equal(controlSuccessToast('stop'), '已停止后台任务，可以继续输入了');
  assert.equal(controlSuccessToast('release'), '会话已释放，可以继续输入了');
  assert.equal(controlFailureToast(), '操作没有完成，请稍后重试。');

  // Background running -> finished only swaps the dock copy, no "continue" toast.
  assert.equal(controlAutoToast(bg('running'), bg('finished')), null);
  // An explicit release or external disappearance does announce it.
  assert.equal(controlAutoToast(bg('finished'), null), '会话已释放，可以继续输入了');
  assert.equal(controlAutoToast(ext('background'), null), '后台任务已结束，可以继续输入了');
  assert.equal(controlAutoToast(ext('running'), null), '外部会话已结束，可以继续输入了');
  assert.equal(controlAutoToast(ext('waiting'), null), '外部会话已结束，可以继续输入了');
  assert.equal(controlAutoToast(ext('idle'), null), '外部会话已结束，可以继续输入了');
  // No previous control means no transition to announce.
  assert.equal(controlAutoToast(null, null), null);
  assert.equal(controlAutoToast(null, ext('running')), null);
});
