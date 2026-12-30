import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveSidebarNavHidden, resolveSidebarNavOrder } from '../../web/src/components/sidebar/navigation.ts';

test('stored order keeps known destinations and appends new ones', () => {
  assert.deepEqual(resolveSidebarNavOrder(undefined), ['extensions', 'costs', 'remote']);
  assert.deepEqual(resolveSidebarNavOrder(['remote', 'ghost', 'extensions']), ['remote', 'extensions', 'costs']);
  assert.deepEqual(resolveSidebarNavOrder(['costs', 'costs']), ['costs', 'extensions', 'remote']);
});

test('hidden defaults to remote under More, while an explicit empty list shows everything', () => {
  assert.deepEqual([...resolveSidebarNavHidden(undefined)], ['remote']);
  assert.deepEqual([...resolveSidebarNavHidden([])], []);
  assert.deepEqual([...resolveSidebarNavHidden(['remote', 'ghost', 'extensions'])], ['remote', 'extensions']);
});
