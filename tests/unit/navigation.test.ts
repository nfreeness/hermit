import assert from 'node:assert/strict';
import test from 'node:test';
import {
  commitNavigation,
  initNavigation,
  moveNavigation,
  readNavigationStatus,
  reconcileNavigation,
  registerNavigationTab,
  replaceNavigation,
  resetNavigationForTests,
} from '../../web/src/state/navigation.ts';

interface ChatState {
  sessionId: string | null;
}

let activated: (string | null)[] = [];

function useChatTab() {
  resetNavigationForTests('chat');
  activated = [];
  registerNavigationTab<ChatState>('chat', {
    keyOf: (state) => state.sessionId ?? '',
    activate: (state) => activated.push(state.sessionId),
  });
}

function chat(sessionId: string | null): ChatState {
  return { sessionId };
}

test('a fresh tab has nowhere to go', () => {
  useChatTab();
  initNavigation('chat', chat('a'));
  assert.deepEqual(readNavigationStatus('chat'), { canBack: false, canForward: false });
});

test('commits stack, back/forward walks the stack and activates the target', () => {
  useChatTab();
  initNavigation('chat', chat('a'));
  commitNavigation('chat', chat('b'));
  commitNavigation('chat', chat('c'));
  assert.deepEqual(readNavigationStatus('chat'), { canBack: true, canForward: false });

  assert.equal(moveNavigation('chat', 'back'), true);
  assert.deepEqual(activated, ['b']);
  assert.deepEqual(readNavigationStatus('chat'), { canBack: true, canForward: true });

  assert.equal(moveNavigation('chat', 'forward'), true);
  assert.deepEqual(activated, ['b', 'c']);
  assert.equal(moveNavigation('chat', 'forward'), false);
});

test('the trailing ends stop the walk', () => {
  useChatTab();
  initNavigation('chat', chat('a'));
  assert.equal(moveNavigation('chat', 'back'), false);
  assert.equal(moveNavigation('chat', 'forward'), false);
  assert.deepEqual(activated, []);
});

test('recording the place already on screen adds no step', () => {
  useChatTab();
  initNavigation('chat', chat('a'));
  commitNavigation('chat', chat('a'));
  commitNavigation('chat', chat('a'));
  assert.deepEqual(readNavigationStatus('chat'), { canBack: false, canForward: false });
});

test('a new commit after going back drops the forward trail', () => {
  useChatTab();
  initNavigation('chat', chat('a'));
  commitNavigation('chat', chat('b'));
  commitNavigation('chat', chat('c'));
  moveNavigation('chat', 'back');
  commitNavigation('chat', chat('d'));
  assert.deepEqual(readNavigationStatus('chat'), { canBack: true, canForward: false });
  moveNavigation('chat', 'back');
  assert.deepEqual(activated, ['b', 'b']);
  moveNavigation('chat', 'forward');
  assert.deepEqual(activated, ['b', 'b', 'd']);
});

test('replace keeps the step and moves the cursor with it', () => {
  useChatTab();
  initNavigation('chat', chat(null));
  replaceNavigation('chat', chat('fresh'));
  assert.deepEqual(readNavigationStatus('chat'), { canBack: false, canForward: false });
  commitNavigation('chat', chat('next'));
  moveNavigation('chat', 'back');
  assert.deepEqual(activated, ['fresh']);
});

test('the draft is its own state', () => {
  useChatTab();
  initNavigation('chat', chat(null));
  commitNavigation('chat', chat('a'));
  moveNavigation('chat', 'back');
  assert.deepEqual(activated, [null]);
  assert.deepEqual(readNavigationStatus('chat'), { canBack: false, canForward: true });
});

test('reconcile follows a browser step between repeated states', () => {
  useChatTab();
  initNavigation('chat', chat('a'));
  commitNavigation('chat', chat('b'));
  commitNavigation('chat', chat('a'));
  // The browser went back one step from the second "a"; that step is "b".
  reconcileNavigation('chat', chat('b'));
  assert.deepEqual(readNavigationStatus('chat'), { canBack: true, canForward: true });
  assert.deepEqual(activated, []);
  moveNavigation('chat', 'forward');
  assert.deepEqual(activated, ['a']);
});

test('reconcile records a state the trail never saw', () => {
  useChatTab();
  initNavigation('chat', chat('a'));
  reconcileNavigation('chat', chat('stranger'));
  assert.deepEqual(readNavigationStatus('chat'), { canBack: true, canForward: false });
  moveNavigation('chat', 'back');
  assert.deepEqual(activated, ['a']);
});

test('the trail stops growing at its cap', () => {
  useChatTab();
  initNavigation('chat', chat('s0'));
  for (let index = 1; index <= 45; index += 1) commitNavigation('chat', chat(`s${index}`));
  let steps = 0;
  while (moveNavigation('chat', 'back')) steps += 1;
  assert.equal(steps, 39);
  // The oldest steps were dropped, the newest 40 remain.
  assert.equal(activated[0], 's44');
  assert.equal(activated.at(-1), 's6');
});
