import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RESIZE_REOPEN_HYSTERESIS,
  startResizeDrag,
  stepResizeDrag,
  type ResizeDragBounds,
} from '../../web/src/components/layout/resizeDragCore.ts';

const LEFT: ResizeDragBounds = {
  min: 220,
  max: 360,
  invert: false,
  underflow: 80,
  overflow: 240,
  hysteresis: RESIZE_REOPEN_HYSTERESIS,
  canCollapse: true,
  canMaximize: true,
};

const RIGHT: ResizeDragBounds = {
  min: 280,
  max: 680,
  invert: true,
  underflow: 80,
  overflow: 240,
  hysteresis: RESIZE_REOPEN_HYSTERESIS,
  canCollapse: true,
  canMaximize: true,
};

test('a drag past the collapse floor parks once and stays there', () => {
  let state = startResizeDrag(300, 260);
  let step = stepResizeDrag(state, 170, LEFT);
  assert.equal(step.transition, 'collapse');
  assert.equal(step.size, 220);
  assert.equal(step.state.zone, 'under');
  state = step.state;

  step = stepResizeDrag(state, 150, LEFT);
  assert.equal(step.transition, 'none');
  assert.equal(step.size, null);
  assert.equal(step.state.zone, 'under');
});

test('the hysteresis holds the collapsed panel until the pointer reverses past it', () => {
  const collapsed = stepResizeDrag(startResizeDrag(300, 260), 170, LEFT).state;

  let step = stepResizeDrag(collapsed, 187, LEFT);
  assert.equal(step.transition, 'none');
  assert.equal(step.state.zone, 'under');

  step = stepResizeDrag(collapsed, 189, LEFT);
  assert.equal(step.transition, 'expand');
  assert.equal(step.size, 220);
  assert.equal(step.state.zone, 'open');
  assert.deepEqual({ pointer: step.state.pointer, size: step.state.size }, { pointer: 189, size: 220 });
});

test('reopening re-anchors so the panel follows the pointer one to one', () => {
  const reopened = stepResizeDrag(stepResizeDrag(startResizeDrag(300, 260), 170, LEFT).state, 189, LEFT).state;

  const step = stepResizeDrag(reopened, 199, LEFT);
  assert.equal(step.transition, 'none');
  assert.equal(step.size, 230);
  assert.equal(step.state.zone, 'open');

  assert.equal(stepResizeDrag(reopened, 329, LEFT).size, 360);
  // Past the ceiling the panel clamps; the maximize zone needs much more travel.
  assert.equal(stepResizeDrag(reopened, 340, LEFT).size, 360);
});

test('dragging the right panel past the ceiling maximizes, and reversing restores the ceiling', () => {
  let step = stepResizeDrag(startResizeDrag(600, 380), 50, RIGHT);
  assert.equal(step.transition, 'maximize');
  assert.equal(step.size, 680);
  assert.equal(step.state.zone, 'over');
  let state = step.state;

  step = stepResizeDrag(state, 20, RIGHT);
  assert.equal(step.transition, 'none');
  assert.equal(step.size, null);

  // Still inside the hysteresis band: stay maximized.
  step = stepResizeDrag(state, 55, RIGHT);
  assert.equal(step.transition, 'none');
  assert.equal(step.state.zone, 'over');

  step = stepResizeDrag(state, 70, RIGHT);
  assert.equal(step.transition, 'restore');
  assert.equal(step.size, 680);
  assert.deepEqual(
    { pointer: step.state.pointer, size: step.state.size, zone: step.state.zone },
    { pointer: 70, size: 680, zone: 'open' },
  );

  // One pixel closer to the chat now shrinks the restored column.
  state = step.state;
  step = stepResizeDrag(state, 80, RIGHT);
  assert.equal(step.size, 670);
});

test('the same right-panel drag can continue from restoration into collapse', () => {
  const restored = stepResizeDrag(stepResizeDrag(startResizeDrag(600, 380), 50, RIGHT).state, 70, RIGHT).state;

  let step = stepResizeDrag(restored, 560, RIGHT);
  assert.equal(step.transition, 'collapse');
  assert.equal(step.size, 280);
  assert.equal(step.state.zone, 'under');

  step = stepResizeDrag(step.state, 545, RIGHT);
  assert.equal(step.transition, 'none');
  assert.equal(step.state.zone, 'under');

  step = stepResizeDrag(step.state, 540, RIGHT);
  assert.equal(step.transition, 'expand');
  assert.equal(step.size, 280);
});

test('a boundary without its reverse callback is inert', () => {
  const noCollapse = { ...LEFT, canCollapse: false };
  const step = stepResizeDrag(startResizeDrag(300, 260), 100, noCollapse);
  assert.equal(step.transition, 'none');
  assert.equal(step.size, 220);
  assert.equal(step.state.zone, 'open');

  const noMaximize = { ...LEFT, canMaximize: false };
  const other = stepResizeDrag(startResizeDrag(300, 260), 700, noMaximize);
  assert.equal(other.transition, 'none');
  assert.equal(other.size, 360);
});

test('a fast pointer jump still lands in the boundary it crosses', () => {
  const maximized = stepResizeDrag(startResizeDrag(300, 260), 700, LEFT);
  assert.equal(maximized.transition, 'maximize');
  assert.equal(maximized.state.zone, 'over');

  // Jumping from a parked collapse all the way past the ceiling switches
  // zones instead of staying stuck in the first one.
  const crossed = stepResizeDrag({ pointer: 300, size: 260, zone: 'under' }, 700, LEFT);
  assert.equal(crossed.transition, 'maximize');
  assert.equal(crossed.state.zone, 'over');
});
