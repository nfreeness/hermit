import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExtensionModuleView } from '@hermit/protocol';
import {
  adoptCompleteViews,
  resolveExtensionViews,
  type LazyReadRequests,
  type LazyViews,
} from '../../web/src/components/extensions/lazyViews.ts';

/**
 * A plugin toggle answers with the complete plugin module, then a background
 * overview scan lands with the lazy stub (and no rows). These rules are what
 * keep that landing from replacing the rows on screen, which would unmount the
 * plugin page and close its detail dialog.
 */

const stub = (): ExtensionModuleView => ({
  id: 'plugins',
  label: 'plugins',
  kind: 'plugins',
  items: [],
  actions: [],
  source: 'runtime',
  generatedAt: '2026-12-02T00:00:00.000Z',
  groups: [],
  lazy: true,
});

const complete = (enabled: boolean): ExtensionModuleView => ({
  id: 'plugins',
  label: 'plugins',
  kind: 'plugins',
  items: [
    {
      kind: 'plugin',
      id: 'marketplace:bundled\u0000github@bundled',
      groupId: 'marketplace:bundled',
      title: 'GitHub',
      enabled,
      pluginId: 'github@bundled',
    },
  ],
  actions: [
    { id: 'toggle', target: 'item', writes: true },
    { id: 'read-plugin', target: 'item' },
  ],
  source: 'runtime',
  generatedAt: '2026-12-02T00:00:00.000Z',
  groups: [{ id: 'marketplace:bundled', label: 'bundled', path: null }],
});

test('an unread lazy module renders its stub; a read one renders its rows', () => {
  const declared = stub();
  assert.deepEqual(resolveExtensionViews([declared], {}), [declared]);

  const rows = complete(true);
  assert.deepEqual(resolveExtensionViews([declared], { plugins: rows }), [rows]);
});

test('a module the runtime dropped stays dropped after its read', () => {
  const declared = stub();
  // `extension_action_unsupported` caches an explicit null.
  assert.deepEqual(resolveExtensionViews([declared], { plugins: null }), []);
});

test('a complete declaration wins over the cached rows, so a write shows its new value', () => {
  const oldRows = complete(true);
  const toggled = complete(false);
  const cached: LazyViews = { plugins: oldRows };

  const resolved = resolveExtensionViews([toggled], cached);
  assert.equal(resolved[0], toggled);
  assert.equal((resolved[0]?.items[0] as { enabled?: boolean } | undefined)?.enabled, false);
  // The declaration is not lazy, so nothing is cached implicitly by resolving.
  assert.equal(cached.plugins, oldRows);
});

test('the toggle answer is cached, so a later background stub cannot roll it back', () => {
  const oldRows = complete(true);
  const toggled = complete(false);
  const requests: LazyReadRequests = {};
  // The tab was read before the write: rows are cached.
  let cached: LazyViews = { plugins: oldRows };

  // 1. The toggle response carries the complete module with the new switch.
  assert.equal(resolveExtensionViews([toggled], cached)[0], toggled);
  cached = adoptCompleteViews(cached, [toggled], requests);
  assert.equal(cached.plugins, toggled);

  // 2. The background overview scan lands with the lazy stub and no rows.
  const resolved = resolveExtensionViews([stub()], cached);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0], toggled);
  assert.equal((resolved[0]?.items[0] as { enabled?: boolean } | undefined)?.enabled, false);

  // 3. A stale stub never overwrites the cached rows.
  assert.equal(adoptCompleteViews(cached, [stub()], requests), cached);
});

test('a lazy read issued before the write is discarded when it lands afterwards', () => {
  const oldRows = complete(true);
  const toggled = complete(false);
  const requests: LazyReadRequests = {};
  let cached: LazyViews = { plugins: oldRows };

  // The tab refresh is already on the wire; it captured this request id.
  const issued = (requests.plugins ?? 0) + 1;
  requests.plugins = issued;
  const stillCurrent = () => requests.plugins === issued;

  // The write answers with the complete module before the refresh lands.
  cached = adoptCompleteViews(cached, [toggled], requests);
  assert.equal(cached.plugins, toggled);
  // Its request id was bumped, so the late answer is dropped instead of
  // restoring the pre-write rows.
  assert.equal(stillCurrent(), false);

  // A later stub still resolves to the write's rows.
  assert.equal(resolveExtensionViews([stub()], cached)[0], toggled);
});

test('adopting the same complete declaration twice is idempotent', () => {
  const toggled = complete(false);
  const requests: LazyReadRequests = {};
  let cached: LazyViews = { plugins: complete(true) };

  cached = adoptCompleteViews(cached, [toggled], requests);
  const bumped = requests.plugins;
  const again = adoptCompleteViews(cached, [toggled], requests);
  assert.equal(again, cached);
  assert.equal(requests.plugins, bumped);
});

test('a complete module never read lazily is left out of the cache', () => {
  const skills: ExtensionModuleView = {
    id: 'skills',
    label: 'skills',
    kind: 'skills',
    items: [],
    actions: [],
    source: 'runtime',
    generatedAt: '2026-12-02T00:00:00.000Z',
    groups: [],
  };
  const requests: LazyReadRequests = {};
  assert.deepEqual(adoptCompleteViews({}, [skills], requests), {});
  assert.deepEqual(requests, {});
});
