import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveVisibleProjects } from './project-visibility.js';

const claimed = ['/work/a'];
const discovered = ['/work/a', '/work/b', '/work/c'];

test('the claimed-only view hides discovered projects', () => {
  const visible = resolveVisibleProjects({
    claimed,
    discovered,
    hidden: [],
    visibility: 'manual',
  });
  assert.deepEqual([...visible], ['/work/a']);
});

test('discovery adds projects beside the claimed ones', () => {
  const visible = resolveVisibleProjects({
    claimed,
    discovered,
    hidden: [],
    visibility: 'all',
  });
  assert.deepEqual([...visible].sort(), ['/work/a', '/work/b', '/work/c']);
});

test('a tombstone outranks discovery in both modes', () => {
  for (const visibility of ['manual', 'all'] as const) {
    const visible = resolveVisibleProjects({
      claimed: ['/work/a', '/work/b'],
      discovered,
      hidden: ['/work/a', '/work/b'],
      visibility,
    });
    assert.deepEqual([...visible].sort(), visibility === 'all' ? ['/work/c'] : []);
  }
});

test('switching modes never rewrites the claimed set', () => {
  const before = [...claimed];
  for (const visibility of ['manual', 'all'] as const) {
    resolveVisibleProjects({ claimed, discovered, hidden: [], visibility });
  }
  // The user's worry in the design: discovery must not be materialized into
  // the claimed list. The function is pure, so the input is untouched.
  assert.deepEqual(claimed, before);
});

test('a removed claimed project stays removed after switching modes', () => {
  // Removed: dropped from the claim and tombstoned. Discovery still knows the
  // directory, but the tombstone wins in `all` too — it must not come back.
  for (const visibility of ['manual', 'all'] as const) {
    const visible = resolveVisibleProjects({
      claimed: [],
      discovered: ['/work/a'],
      hidden: ['/work/a'],
      visibility,
    });
    assert.equal(visible.has('/work/a'), false);
  }
});

test('duplicates across the two sources collapse', () => {
  const visible = resolveVisibleProjects({
    claimed: ['/work/a'],
    discovered: ['/work/a', '/work/a'],
    hidden: [],
    visibility: 'all',
  });
  assert.deepEqual([...visible], ['/work/a']);
});
