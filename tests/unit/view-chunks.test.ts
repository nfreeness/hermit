import assert from 'node:assert/strict';
import test from 'node:test';
import { isLoopbackHost, shouldPreloadViewChunks } from '../../web/src/viewPreloadPolicy.ts';

/**
 * The warmup must not spend a phone's bandwidth: the lazy split exists for
 * Funnel and other non-loopback origins, and saveData / 2G are an explicit
 * request to stay cheap. The policy is pure so these cases do not need a
 * browser.
 */
test('preload policy skips saveData and 2G', () => {
  assert.equal(shouldPreloadViewChunks(null), true);
  assert.equal(shouldPreloadViewChunks({}), true);
  assert.equal(shouldPreloadViewChunks({ effectiveType: '3g' }), true);
  assert.equal(shouldPreloadViewChunks({ effectiveType: '4g' }), true);
  assert.equal(shouldPreloadViewChunks({ saveData: true }), false);
  assert.equal(shouldPreloadViewChunks({ effectiveType: '2g' }), false);
  assert.equal(shouldPreloadViewChunks({ effectiveType: 'slow-2g' }), false);
});

test('the idle warmup only runs on loopback', () => {
  for (const host of ['localhost', '127.0.0.1', '::1', '[::1]']) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of ['192.168.1.5', 'my-machine.tailnet.ts.net', 'example.com', '']) {
    assert.equal(isLoopbackHost(host), false, host);
  }
});
