import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { NOTICE_CONNECTING_DELAY_MS } from '../../web/src/state/connectionRecovery.ts';
import { useConnectionNoticeVisible } from '../../web/src/state/useConnectionNoticeVisible.ts';

/**
 * Minimal hook renderer for the notice-visibility hook. It drives React's
 * client dispatcher with the three hooks the hook uses (state/ref/effect), so
 * the mount path and timer transitions are exercised without a DOM.
 */
function createHookHarness<A, R>(hook: (arg: A) => R) {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const cells: unknown[] = [];
  let cursor = 0;
  let pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }> = [];
  let value: R;
  let arg: A;
  let rendering = false;
  let mounted = true;

  const render = (nextArg: A): R => {
    arg = nextArg;
    cursor = 0;
    pendingEffects = [];
    rendering = true;
    const dispatcher = {
      useState(initial: unknown) {
        const index = cursor++;
        if (!(index in cells)) {
          cells[index] = { state: typeof initial === 'function' ? (initial as () => unknown)() : initial };
        }
        const cell = cells[index] as { state: unknown };
        const setState = (next: unknown) => {
          const resolved = typeof next === 'function' ? (next as (prev: unknown) => unknown)(cell.state) : next;
          if (Object.is(resolved, cell.state)) return;
          cell.state = resolved;
          if (mounted && !rendering) render(arg);
        };
        return [cell.state, setState];
      },
      useRef(initial: unknown) {
        const index = cursor++;
        if (!(index in cells)) cells[index] = { current: initial };
        return cells[index];
      },
      useEffect(create: () => void | (() => void), deps?: unknown[]) {
        const index = cursor++;
        pendingEffects.push({ index, create, deps });
      },
    };
    internals.H = dispatcher;
    try {
      value = hook(arg);
    } finally {
      rendering = false;
      internals.H = null;
    }
    for (const effect of pendingEffects) {
      const previous = cells[effect.index] as { deps?: unknown[]; cleanup?: () => void } | undefined;
      const changed =
        !previous?.deps ||
        !effect.deps ||
        previous.deps.length !== effect.deps.length ||
        effect.deps.some((dep, index) => !Object.is(dep, previous.deps?.[index]));
      if (!changed) continue;
      previous?.cleanup?.();
      const cleanup = effect.create();
      cells[effect.index] = { deps: effect.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
    return value;
  };

  return {
    render,
    get value() {
      return value;
    },
    unmount() {
      mounted = false;
      for (const cell of cells) {
        const cleanup = (cell as { cleanup?: () => void } | undefined)?.cleanup;
        cleanup?.();
      }
    },
  };
}

function installWindowTimers(): () => void {
  const host = globalThis as unknown as { window?: unknown };
  const previous = host.window;
  host.window = globalThis;
  return () => {
    host.window = previous;
  };
}

test('mounting while connecting shows the delayed connection notice after 1500ms', async () => {
  const restore = installWindowTimers();
  const harness = createHookHarness(useConnectionNoticeVisible);
  try {
    assert.equal(harness.render('connecting'), false);
    assert.equal(harness.render('connecting'), false);
    await new Promise((resolve) => setTimeout(resolve, NOTICE_CONNECTING_DELAY_MS + 100));
    assert.equal(harness.value, true, 'connecting notice becomes visible after its delay');
  } finally {
    harness.unmount();
    restore();
  }
});

test('reconnecting is immediate and recovering stays silent across transitions', async () => {
  const restore = installWindowTimers();
  const reconnecting = createHookHarness(useConnectionNoticeVisible);
  const recovering = createHookHarness(useConnectionNoticeVisible);
  const transition = createHookHarness(useConnectionNoticeVisible);
  try {
    assert.equal(reconnecting.render('reconnecting'), true);
    assert.equal(recovering.render('recovering'), false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(recovering.value, false);
    assert.equal(recovering.render('online'), false);
    assert.equal(transition.render('connecting'), false);
    await new Promise((resolve) => setTimeout(resolve, NOTICE_CONNECTING_DELAY_MS + 100));
    assert.equal(transition.value, true);
    assert.equal(transition.render('recovering'), false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(transition.value, false);
  } finally {
    reconnecting.unmount();
    recovering.unmount();
    transition.unmount();
    restore();
  }
});
