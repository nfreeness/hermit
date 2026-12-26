import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createHoverCardController,
  createHoverCardGroupHost,
  type HoverCardGroupApi,
  type HoverCardPhase,
  type TimerScheduler,
} from '../../web/src/components/ui/hoverCardMachine.ts';

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const scheduler: TimerScheduler = {
    setTimeout(callback, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };
  return {
    scheduler,
    advance(ms: number) {
      now += ms;
      for (;;) {
        const next = [...timers.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        timers.delete(next[0]);
        next[1].callback();
      }
    },
    pending: () => timers.size,
  };
}

function setup(options: { group?: HoverCardGroupApi | null; reduced?: boolean } = {}) {
  const clock = fakeClock();
  const phases: HoverCardPhase[] = [];
  const events: { phase: HoverCardPhase; instant: boolean }[] = [];
  const controller = createHoverCardController({
    scheduler: clock.scheduler,
    reducedMotion: () => options.reduced ?? false,
    group: () => options.group ?? null,
    onPhase: (phase, instant) => {
      phases.push(phase);
      events.push({ phase, instant });
    },
  });
  return { clock, phases, events, controller };
}

test('first card waits 800ms and leaving before it cancels the dwell', () => {
  const { clock, events, controller } = setup();
  controller.pointerEnter();
  clock.advance(799);
  assert.equal(controller.phase(), 'closed');
  clock.advance(1);
  assert.equal(controller.phase(), 'open');
  // A cold first card fades in; only handoffs skip the enter fade.
  assert.deepEqual(events, [{ phase: 'open', instant: false }]);

  const second = setup();
  second.controller.pointerEnter();
  second.clock.advance(300);
  second.controller.pointerLeave();
  second.clock.advance(5_000);
  assert.equal(second.controller.phase(), 'closed');
  assert.equal(second.clock.pending(), 0);
});

test('a warm group opens immediately; replacement dismisses the old card at once', () => {
  let warm = false;
  const group: HoverCardGroupApi = {
    isWarm: () => warm,
    shown: () => undefined,
    release: () => undefined,
    containsCard: () => false,
  };
  const { clock, events, controller } = setup({ group });
  warm = true;
  controller.pointerEnter();
  assert.equal(controller.phase(), 'open');
  assert.equal(clock.pending(), 0);
  assert.deepEqual(events, [{ phase: 'open', instant: true }]);
});

test('leaving an open card waits 200ms, then fades 100ms before unmounting', () => {
  const { clock, phases, controller } = setup();
  controller.pointerEnter();
  clock.advance(800);
  controller.pointerLeave();
  clock.advance(199);
  assert.equal(controller.phase(), 'open');
  clock.advance(1);
  assert.equal(controller.phase(), 'closing');
  clock.advance(99);
  assert.equal(controller.phase(), 'closing');
  clock.advance(1);
  assert.equal(controller.phase(), 'closed');
  assert.deepEqual(phases, ['open', 'closing', 'closed']);
});

test('re-entering the row or card cancels grace and an in-flight fade', () => {
  const { clock, events, controller } = setup();
  controller.pointerEnter();
  clock.advance(800);
  controller.pointerLeave();
  clock.advance(150);
  controller.pointerEnter();
  clock.advance(1_000);
  assert.equal(controller.phase(), 'open');

  controller.pointerLeave();
  clock.advance(200);
  assert.equal(controller.phase(), 'closing');
  controller.cardEnter();
  assert.equal(controller.phase(), 'open');
  // Resuming the fading card keeps it opaque instead of restarting the fade.
  assert.deepEqual(events.at(-1), { phase: 'open', instant: true });
  clock.advance(500);
  assert.equal(controller.phase(), 'open');
});

test('leaving the card arms the same 200ms grace', () => {
  const { clock, controller } = setup();
  controller.pointerEnter();
  clock.advance(800);
  controller.cardEnter();
  controller.cardLeave();
  clock.advance(199);
  assert.equal(controller.phase(), 'open');
  clock.advance(1);
  assert.equal(controller.phase(), 'closing');
});

test('reduced motion skips the fade and unmounts immediately', () => {
  const { clock, controller } = setup({ reduced: true });
  controller.pointerEnter();
  clock.advance(800);
  controller.pointerLeave();
  clock.advance(200);
  assert.equal(controller.phase(), 'closed');
  assert.equal(clock.pending(), 0);
});

test('keyboard focus opens immediately and blur closes unless the pointer is hovering', () => {
  const { clock, controller } = setup();
  controller.focusVisible();
  assert.equal(controller.phase(), 'open');
  controller.focusLeave();
  assert.equal(controller.phase(), 'closing');
  clock.advance(100);
  assert.equal(controller.phase(), 'closed');

  controller.pointerEnter();
  clock.advance(800);
  controller.focusVisible();
  controller.focusLeave();
  assert.equal(controller.phase(), 'open');
  controller.pointerLeave();
  clock.advance(200);
  assert.equal(controller.phase(), 'closing');
});

test('disabling dismisses immediately and re-enabling while hovered restarts the dwell', () => {
  const { clock, controller } = setup();
  controller.pointerEnter();
  clock.advance(800);
  controller.setDisabled(true);
  assert.equal(controller.phase(), 'closed');
  assert.equal(clock.pending(), 0);

  controller.setDisabled(false);
  clock.advance(799);
  assert.equal(controller.phase(), 'closed');
  clock.advance(1);
  assert.equal(controller.phase(), 'open');
});

test('hovering a disabled row does not arm the dwell until it is re-enabled', () => {
  const { clock, controller } = setup();
  controller.setDisabled(true);
  controller.pointerEnter();
  clock.advance(5_000);
  assert.equal(controller.phase(), 'closed');
  controller.setDisabled(false);
  clock.advance(800);
  assert.equal(controller.phase(), 'open');
});

test('pointerdown/click and Escape unmount immediately and clear hover state', () => {
  for (const dismiss of ['dismiss', 'escape'] as const) {
    const { clock, controller } = setup();
    controller.pointerEnter();
    clock.advance(800);
    controller[dismiss]();
    assert.equal(controller.phase(), 'closed');
    assert.equal(clock.pending(), 0);
    // The pointer is still physically over the row; a disable/enable cycle
    // must not treat that as a fresh hover and reopen the card.
    controller.setDisabled(true);
    controller.setDisabled(false);
    clock.advance(5_000);
    assert.equal(controller.phase(), 'closed');
  }
});

test('group handoff keeps dwell warm in the list and resets after leaving both', () => {
  class FakeNode {
    readonly name: string;
    constructor(name: string) {
      this.name = name;
    }
    contains(target: unknown): boolean {
      return target === this || (target instanceof FakeNode && target.name.startsWith(`${this.name}/`));
    }
  }
  const previousNode = (globalThis as { Node?: unknown }).Node;
  Object.defineProperty(globalThis, 'Node', { value: FakeNode, configurable: true, writable: true });
  try {
    const host = createHoverCardGroupHost();
    const list = new FakeNode('list') as unknown as HTMLElement;
    const row = new FakeNode('list/row') as unknown as EventTarget;
    const outside = new FakeNode('outside') as unknown as EventTarget;
    const card = new FakeNode('card') as unknown as HTMLElement;

    const enter = () => host.onPointerOverCapture({ currentTarget: list, target: row, relatedTarget: null });
    const leaveTo = (relatedTarget: EventTarget | null) =>
      host.onPointerOutCapture({ currentTarget: list, target: row, relatedTarget });

    enter();
    assert.equal(host.api.isWarm(), false);
    let dismissedFirst = 0;
    let dismissedSecond = 0;
    const first = Symbol('first');
    const second = Symbol('second');
    host.api.shown(
      first,
      () => {
        dismissedFirst += 1;
      },
      card,
    );
    assert.equal(host.api.isWarm(), true);

    // Moving from the row to the portaled card stays inside the interaction.
    leaveTo(card);
    assert.equal(host.api.isWarm(), true);
    host.onPointerOverCapture({ currentTarget: list, target: card, relatedTarget: row });
    assert.equal(host.api.isWarm(), true);

    // Moving back to a neighboring row keeps the list warm and replaces the
    // first card immediately.
    host.onPointerOverCapture({ currentTarget: list, target: row, relatedTarget: card });
    host.api.shown(
      second,
      () => {
        dismissedSecond += 1;
      },
      card,
    );
    assert.equal(dismissedFirst, 1);
    assert.equal(dismissedSecond, 0);
    assert.equal(host.api.isWarm(), true);

    // Leaving the card to outside keeps warm while the card is still open;
    // releasing the active card then resets the visit.
    host.onPointerOutCapture({ currentTarget: list, target: card, relatedTarget: outside });
    host.api.release(first);
    assert.equal(host.api.isWarm(), true);
    host.api.release(second);
    assert.equal(host.api.isWarm(), false);

    // Leaving a list with no active card resets immediately.
    enter();
    leaveTo(outside);
    assert.equal(host.api.isWarm(), false);
  } finally {
    if (previousNode === undefined) {
      delete (globalThis as { Node?: unknown }).Node;
    } else {
      Object.defineProperty(globalThis, 'Node', { value: previousNode, configurable: true, writable: true });
    }
  }
});
