import assert from 'node:assert/strict';
import test from 'node:test';
import {
  commitNavigation,
  initNavigation,
  moveNavigation,
  navigationKey,
  readCurrentNavigation,
  readNavigationStatus,
  reconcileNavigation,
  registerNavigationAdapter,
  replaceNavigation,
  resetNavigationForTests,
  type WorkspaceNavigationState,
} from '../../web/src/state/navigation.ts';

let activated: WorkspaceNavigationState[] = [];

function useTrail() {
  resetNavigationForTests();
  activated = [];
  registerNavigationAdapter({
    keyOf: navigationKey,
    activate: (state) => activated.push(state),
  });
}

function chat(sessionId: string | null): WorkspaceNavigationState {
  return { kind: 'chat', sessionId };
}

function view(name: 'extensions' | 'costs' | 'remote'): WorkspaceNavigationState {
  return { kind: 'view', view: name };
}

test('a fresh trail has nowhere to go', () => {
  useTrail();
  initNavigation(chat('a'));
  assert.deepEqual(readNavigationStatus(), { canBack: false, canForward: false });
  assert.deepEqual(readCurrentNavigation(), chat('a'));
});

test('commits stack, back/forward walks the stack and activates the target', () => {
  useTrail();
  initNavigation(chat('a'));
  commitNavigation(chat('b'));
  commitNavigation(chat('c'));
  assert.deepEqual(readNavigationStatus(), { canBack: true, canForward: false });

  assert.equal(moveNavigation('back'), true);
  assert.deepEqual(activated, [chat('b')]);
  assert.deepEqual(readNavigationStatus(), { canBack: true, canForward: true });

  assert.equal(moveNavigation('forward'), true);
  assert.deepEqual(activated, [chat('b'), chat('c')]);
  assert.equal(moveNavigation('forward'), false);
});

test('destinations share the conversation trail', () => {
  useTrail();
  initNavigation(chat('a'));
  commitNavigation(view('extensions'));
  commitNavigation(view('costs'));
  commitNavigation(chat('b'));
  assert.equal(navigationKey(view('extensions')), 'view:extensions');
  assert.notEqual(navigationKey(view('extensions')), navigationKey(chat(null)));

  moveNavigation('back');
  moveNavigation('back');
  assert.deepEqual(
    activated.map((state) => (state.kind === 'view' ? state.view : state.sessionId)),
    ['costs', 'extensions'],
  );
  assert.deepEqual(readCurrentNavigation(), view('extensions'));
  assert.deepEqual(readNavigationStatus(), { canBack: true, canForward: true });
});

test('recording the place already on screen adds no step', () => {
  useTrail();
  initNavigation(chat('a'));
  commitNavigation(chat('a'));
  commitNavigation(chat('a'));
  assert.deepEqual(readNavigationStatus(), { canBack: false, canForward: false });

  commitNavigation(view('extensions'));
  commitNavigation(view('extensions'));
  assert.deepEqual(readNavigationStatus(), { canBack: true, canForward: false });
});

test('a new commit after going back drops the forward trail', () => {
  useTrail();
  initNavigation(chat('a'));
  commitNavigation(chat('b'));
  commitNavigation(chat('c'));
  moveNavigation('back');
  commitNavigation(chat('d'));
  assert.deepEqual(readNavigationStatus(), { canBack: true, canForward: false });
  moveNavigation('back');
  assert.deepEqual(activated, [chat('b'), chat('b')]);
  moveNavigation('forward');
  assert.deepEqual(activated, [chat('b'), chat('b'), chat('d')]);
});

test('replace keeps the step and moves the cursor with it', () => {
  useTrail();
  initNavigation(chat(null));
  replaceNavigation(chat('fresh'));
  assert.deepEqual(readNavigationStatus(), { canBack: false, canForward: false });
  commitNavigation(chat('next'));
  moveNavigation('back');
  assert.deepEqual(activated, [chat('fresh')]);
});

test('replacing a view entry does not require it to be a conversation', () => {
  useTrail();
  initNavigation(view('remote'));
  commitNavigation(chat('a'));
  moveNavigation('back');
  replaceNavigation(view('extensions'));
  assert.deepEqual(readCurrentNavigation(), view('extensions'));
  assert.deepEqual(readNavigationStatus(), { canBack: false, canForward: true });
  moveNavigation('forward');
  assert.deepEqual(activated.at(-1), chat('a'));
});

test('the draft is its own state', () => {
  useTrail();
  initNavigation(chat(null));
  commitNavigation(chat('a'));
  moveNavigation('back');
  assert.deepEqual(activated, [chat(null)]);
  assert.deepEqual(readNavigationStatus(), { canBack: false, canForward: true });
});

test('reconcile follows a browser step between repeated states', () => {
  useTrail();
  initNavigation(chat('a'));
  commitNavigation(chat('b'));
  commitNavigation(chat('a'));
  // The browser went back one step from the second "a"; that step is "b".
  reconcileNavigation(chat('b'));
  assert.deepEqual(readNavigationStatus(), { canBack: true, canForward: true });
  assert.deepEqual(activated, []);
  moveNavigation('forward');
  assert.deepEqual(activated, [chat('a')]);
});

test('reconcile aligns a browser step that landed on a destination', () => {
  useTrail();
  initNavigation(chat('a'));
  commitNavigation(view('costs'));
  moveNavigation('back');
  activated = [];
  reconcileNavigation(view('costs'));
  assert.deepEqual(readCurrentNavigation(), view('costs'));
  assert.deepEqual(readNavigationStatus(), { canBack: true, canForward: false });
  assert.deepEqual(activated, []);
});

test('reconcile records a state the trail never saw', () => {
  useTrail();
  initNavigation(chat('a'));
  reconcileNavigation(chat('stranger'));
  assert.deepEqual(readNavigationStatus(), { canBack: true, canForward: false });
  moveNavigation('back');
  assert.deepEqual(activated, [chat('a')]);
});

test('the trail stops growing at its cap', () => {
  useTrail();
  initNavigation(chat('s0'));
  for (let index = 1; index <= 45; index += 1) commitNavigation(chat(`s${index}`));
  let steps = 0;
  while (moveNavigation('back')) steps += 1;
  assert.equal(steps, 39);
  // The oldest steps were dropped, the newest 40 remain.
  const first = activated[0];
  const last = activated.at(-1);
  assert.equal(first?.kind === 'chat' ? first.sessionId : null, 's44');
  assert.equal(last?.kind === 'chat' ? last.sessionId : null, 's6');
});
