import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DRAFT_SESSION_KEY,
  MAX_SESSIONS,
  MAX_TABS_PER_SESSION,
  activeTabOfPanel,
  adoptDraftSession,
  findSessionOf,
  legacyTabs,
  moveTabsToPanel,
  parseLive,
  parseSessionTabs,
  pruneSessions,
  selectedTabOfPanel,
  withoutSession,
  withoutTab,
  withSession,
  type TabsBySession,
} from '../../web/src/state/terminalTabsCore.ts';

function tab(id: string, panel: 'bottom' | 'right' = 'bottom') {
  return { id, title: id, cwd: '/tmp', panel };
}

test('a stored list repairs its active tabs and caps its length', () => {
  const tabs = Array.from({ length: MAX_TABS_PER_SESSION + 3 }, (_, i) => tab(`t${i}`));
  const parsed = parseSessionTabs({
    tabs,
    activeIds: { bottom: 'gone', right: 'missing' },
  });
  assert.equal(parsed?.tabs.length, MAX_TABS_PER_SESSION);
  assert.deepEqual(parsed?.activeIds, { bottom: null, right: null });
  assert.equal(parseSessionTabs({ tabs: 'nope' }), null);
  assert.deepEqual(parseSessionTabs({ tabs: [] }), {
    tabs: [],
    activeIds: { bottom: null, right: null },
  });
});

test('the old single active id lands on the tab panel', () => {
  const parsed = parseSessionTabs({
    tabs: [tab('bottom-1'), tab('right-1', 'right')],
    activeId: 'right-1',
  });
  assert.deepEqual(parsed?.activeIds, { bottom: 'bottom-1', right: 'right-1' });
  // Lists from before panels existed were bottom tabs.
  assert.equal(parsed?.tabs[0]?.panel, 'bottom');
});

test('each panel keeps its own selection, and a panel may select nothing', () => {
  const session = parseSessionTabs({
    tabs: [tab('b1'), tab('r1', 'right'), tab('r2', 'right')],
    activeIds: { bottom: 'b1', right: 'r2' },
  })!;
  assert.equal(selectedTabOfPanel(session, 'right')?.id, 'r2');
  assert.equal(activeTabOfPanel(session, 'bottom')?.id, 'b1');
  const none = parseSessionTabs({
    tabs: [tab('r1', 'right')],
    activeIds: { bottom: null, right: null },
  })!;
  assert.equal(selectedTabOfPanel(none, 'right'), null);
});

test('a live map keeps empty conversations and drops corrupt entries', () => {
  const live = parseLive({
    sessions: {
      a: {
        tabs: [{ id: 'x', title: '终端', cwd: '/p', panel: 'right' }],
        activeIds: { bottom: null, right: 'x' },
      },
      b: { tabs: [], activeIds: { bottom: null, right: null } },
      c: { tabs: 'bad' },
    },
  });
  assert.deepEqual(Object.keys(live).sort(), ['a', 'b']);
});

test('adopting a draft moves it only when the session has nothing', () => {
  const draft: TabsBySession = {
    [DRAFT_SESSION_KEY]: {
      tabs: [tab('d')],
      activeIds: { bottom: 'd', right: null },
    },
  };
  const adopted = adoptDraftSession(draft, 's1');
  assert.equal(adopted[DRAFT_SESSION_KEY], undefined);
  assert.equal(adopted.s1?.tabs[0]?.id, 'd');
  assert.equal(adoptDraftSession(adopted, 's1'), adopted);
  assert.equal(adoptDraftSession(draft, DRAFT_SESSION_KEY), draft);
  const empty: TabsBySession = {
    [DRAFT_SESSION_KEY]: { tabs: [], activeIds: { bottom: null, right: null } },
  };
  assert.equal(adoptDraftSession(empty, 's2'), empty);
});

test('a changed session moves to the end so pruning keeps it', () => {
  const state: TabsBySession = {
    a: { tabs: [], activeIds: { bottom: null, right: null } },
    b: { tabs: [], activeIds: { bottom: null, right: null } },
  };
  const next = withSession(state, 'a', (current) => ({
    tabs: [tab('x')],
    activeIds: { ...current.activeIds, bottom: 'x' },
  }));
  assert.deepEqual(Object.keys(next), ['b', 'a']);
  assert.equal(next.a?.activeIds.bottom, 'x');
  assert.equal(
    withSession(next, 'a', (current) => current),
    next,
  );
});

test('removing a tab repairs only its own panel selection', () => {
  const state: TabsBySession = {
    s: {
      tabs: [tab('a'), tab('b'), tab('r1', 'right'), tab('r2', 'right')],
      activeIds: { bottom: 'a', right: 'r1' },
    },
  };
  assert.deepEqual(withoutTab(state, 'a').s?.activeIds, { bottom: 'b', right: 'r1' });
  assert.deepEqual(withoutTab(state, 'b').s?.activeIds, { bottom: 'a', right: 'r1' });
  assert.deepEqual(withoutTab(state, 'r1').s?.activeIds, { bottom: 'a', right: 'r2' });
  assert.equal(withoutTab(state, 'missing'), state);
  assert.equal(withoutSession(state, 's').s, undefined);
  assert.equal(findSessionOf(state, 'b'), 's');
  assert.equal(findSessionOf(state, 'nope'), null);
});

test('moving tabs to a panel keeps a reachable selection', () => {
  const state: TabsBySession = {
    s: {
      tabs: [tab('a'), tab('b'), tab('r1', 'right')],
      activeIds: { bottom: 'b', right: 'r1' },
    },
  };
  const moved = moveTabsToPanel(state, 's', 'right');
  assert.deepEqual(
    moved.s?.tabs.map((item) => item.panel),
    ['right', 'right', 'right'],
  );
  assert.equal(moved.s?.activeIds.right, 'r1');
  assert.equal(moved.s?.activeIds.bottom, null);
  assert.equal(moveTabsToPanel(moved, 's', 'right'), moved);
});

test('the live map is bounded', () => {
  const state: TabsBySession = {};
  for (let index = 0; index < MAX_SESSIONS + 5; index += 1) {
    state[`s${index}`] = { tabs: [], activeIds: { bottom: null, right: null } };
  }
  const pruned = pruneSessions(state);
  assert.equal(Object.keys(pruned).length, MAX_SESSIONS);
  assert.equal(pruned[`s${MAX_SESSIONS + 4}`] !== undefined, true);
  assert.equal(pruned.s0, undefined);
});

test('the old global list migrates only when it has tabs', () => {
  assert.deepEqual(legacyTabs({ tabs: [], activeId: null }), null);
  assert.deepEqual(legacyTabs({ tabs: [{ id: 'x', title: '终端', cwd: '/x' }], activeId: 'x' })?.tabs[0]?.id, 'x');
});
