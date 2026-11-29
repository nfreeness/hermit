import assert from 'node:assert/strict';
import test from 'node:test';
import { suppressTooltips, tooltipsSuppressed } from '../../web/src/components/ui/tooltipRegistry.ts';

test('a click mutes only the spot it landed on', () => {
  suppressTooltips({ x: 100, y: 50 });
  // The trigger that the click replaced re-sends `pointerenter` under the
  // parked pointer; a different control is not muted.
  assert.equal(tooltipsSuppressed({ x: 102, y: 51 }), true);
  assert.equal(tooltipsSuppressed({ x: 160, y: 50 }), false);
  // No coordinates (window blur) has nothing to compare, so it stays muted.
  assert.equal(tooltipsSuppressed(), true);
});

test('the mute expires', () => {
  suppressTooltips({ x: 1, y: 1 }, 0);
  assert.equal(tooltipsSuppressed({ x: 1, y: 1 }), false);
});
