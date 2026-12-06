import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentBackend, AgentBackendInfo } from '@hermit/protocol';
import { hasAvailableBackend, pinnedAfterToggle, visibleBackendTabs } from '../../web/src/utils/backend-tabs.ts';

const info = (backend: string, available = true): AgentBackendInfo => ({
  backend: backend as AgentBackend,
  available,
  permissionModes: [],
  features: [],
  builtinPromptIds: [],
});

const five = ['a', 'b', 'c', 'd', 'e'].map((backend) => info(backend));
const asBackend = (value: string) => value as AgentBackend;
const pins = (...values: string[]): AgentBackend[] => values.map(asBackend);

test('up to four runtimes are all listed, in the server order', () => {
  assert.deepEqual(visibleBackendTabs(five.slice(0, 4), [], asBackend('a')), ['a', 'b', 'c', 'd']);
  // Unavailable runtimes take no tab: a draft cannot start on them.
  assert.deepEqual(visibleBackendTabs([info('a'), info('b', false), info('c')], [], asBackend('a')), ['a', 'c']);
});

test('beyond four, the pinned pair is the shortcut', () => {
  assert.deepEqual(visibleBackendTabs(five, pins('d', 'b'), asBackend('d')), ['d', 'b']);
  // Nothing pinned yet: the first two available runtimes stand in.
  assert.deepEqual(visibleBackendTabs(five, [], asBackend('a')), ['a', 'b']);
});

test('a pin that is no longer available does not keep a tab', () => {
  const backends = [info('a'), info('b', false), info('c'), info('d'), info('e'), info('f')];
  // A pinned runtime that is no longer installed gives its slot to the first
  // available one; the current runtime is then appended as usual.
  assert.deepEqual(visibleBackendTabs(backends, pins('b'), asBackend('c')), ['a', 'c']);
  assert.deepEqual(visibleBackendTabs(backends, pins('b', 'a'), asBackend('c')), ['a', 'c']);
});

test('the current runtime is always shown without rewriting the pins', () => {
  const pinned = pins('a', 'b');
  assert.deepEqual(visibleBackendTabs(five, pinned, asBackend('e')), ['a', 'b', 'e']);
  // The input array is not mutated, so the account's pins stay as stored.
  assert.deepEqual(pinned, ['a', 'b']);
});

test('pinning adds to the pair and replaces the earliest when full', () => {
  assert.deepEqual(pinnedAfterToggle(pins('a', 'b'), asBackend('a')), ['b']);
  assert.deepEqual(pinnedAfterToggle(pins('a'), asBackend('b')), ['a', 'b']);
  assert.deepEqual(pinnedAfterToggle(pins('a', 'b'), asBackend('c')), ['b', 'c']);
  assert.deepEqual(pinnedAfterToggle(null, asBackend('a')), ['a']);
  assert.deepEqual(pinnedAfterToggle(pins('a', 'a'), asBackend('b')), ['a', 'b']);
});

test('hasAvailableBackend tells a registered runtime from a startable one', () => {
  assert.equal(hasAvailableBackend([info('codex')], asBackend('codex')), true);
  assert.equal(hasAvailableBackend([info('codex', false)], asBackend('codex')), false);
  // A runtime the server does not report, or before the list arrives, is not
  // startable: an entry must not appear on a guess.
  assert.equal(hasAvailableBackend([info('a')], asBackend('codex')), false);
  assert.equal(hasAvailableBackend(null, asBackend('codex')), false);
  assert.equal(hasAvailableBackend(undefined, asBackend('codex')), false);
});
